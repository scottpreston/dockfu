import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { authenticate, authorize, canWrite } from '../api/auth.js';
import type { ZApp } from '../api/util.js';
import type { Ctx, Principal } from '../context.js';
import type { AppSpecPublic } from '../services/appSpec.js';
import { getApp, listApps, redactBuildArgs, updateAppEnv } from '../services/apps.js';
import { BackupRequest, createBackup, listBackups } from '../services/backups.js';
import { containerAction, containerLogs, containerStats, inspectContainer, listContainers, redactInspectEnv } from '../services/containers.js';
import { deployApp } from '../services/deploy.js';
import { listImages, pullImage } from '../services/images.js';
import { deploymentLogs, getDeployment, listDeployments } from '../services/jobs.js';
import { listStacks, stackAction } from '../services/stacks.js';

const text = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] });

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

/**
 * Builds an MCP server bound to one authenticated principal. Every tool calls the same
 * service layer as the REST API; write tools require a write-scoped key.
 */
export function buildMcpServer(ctx: Ctx, principal: Principal, version: string): McpServer {
  const server = new McpServer(
    { name: 'dockfu', version },
    {
      instructions:
        'DockFu manages Docker on a home-lab host. "Apps" are DockFu-managed single containers with a stored spec and revisions; ' +
        '"stacks" are Docker Compose projects. Use redeploy_app to pull the latest image and recreate an app (it rolls back automatically ' +
        'if the new container fails), update_app_env then redeploy_app to change configuration, and rollback_app to return to an earlier deployment.',
    },
  );
  const write = () => authorize(principal, 'write');
  // Read-only keys get secrets in container env and app build args redacted.
  const appView = <T extends { spec: AppSpecPublic }>(item: T): T => (canWrite(principal) ? item : redactBuildArgs(item));

  async function finishJob(job: { id: number; done: Promise<void> }, wait: boolean) {
    if (!wait) return text({ deployment: getDeployment(ctx, job.id), note: 'Queued; poll get_deployment for the result' });
    await job.done;
    const logs = deploymentLogs(ctx, job.id).map((l) => l.line);
    return text({ deployment: getDeployment(ctx, job.id), logTail: logs.slice(-40) });
  }

  const waitArg = z.boolean().default(true).describe('Wait for the deployment to finish (default true)');

  // --- containers
  server.registerTool(
    'list_containers',
    { description: 'List all containers on the host (running and stopped) with state, health, ports, owning app/stack.', annotations: READ },
    async () => text(await listContainers(ctx)),
  );

  server.registerTool(
    'inspect_container',
    { description: 'Full Docker inspect output for a container.', inputSchema: { container: z.string().describe('Container name or ID') }, annotations: READ },
    async ({ container }) => {
      const info = await inspectContainer(ctx, container);
      return text(canWrite(principal) ? info : redactInspectEnv(info));
    },
  );

  server.registerTool(
    'container_logs',
    {
      description: 'Recent log output of a container.',
      inputSchema: { container: z.string(), tail: z.number().int().min(1).max(2000).default(100) },
      annotations: READ,
    },
    async ({ container, tail }) => ({ content: [{ type: 'text' as const, text: await containerLogs(ctx, container, { tail, timestamps: true }) }] }),
  );

  server.registerTool(
    'container_stats',
    { description: 'CPU, memory, network and disk usage of a running container.', inputSchema: { container: z.string() }, annotations: READ },
    async ({ container }) => text(await containerStats(ctx, container)),
  );

  server.registerTool(
    'container_action',
    {
      description: 'Start, stop or restart a container.',
      inputSchema: { container: z.string(), action: z.enum(['start', 'stop', 'restart']) },
      annotations: WRITE,
    },
    async ({ container, action }) => {
      write();
      const info = await containerAction(ctx, container, action);
      return text({ container: info.Name.replace(/^\//, ''), state: info.State.Status });
    },
  );

  // --- apps
  server.registerTool(
    'list_apps',
    { description: 'List DockFu-managed apps with their current/deployed revision and container state.', annotations: READ },
    async () => text((await listApps(ctx)).map(appView)),
  );

  server.registerTool(
    'get_app',
    { description: 'Get an app, including its spec (secret env values are masked).', inputSchema: { name: z.string() }, annotations: READ },
    async ({ name }) => text(appView(await getApp(ctx, name))),
  );

  server.registerTool(
    'update_app_env',
    {
      description: 'Set and/or remove environment variables of an app. Creates a new revision; call redeploy_app to apply it.',
      inputSchema: {
        name: z.string(),
        set: z.record(z.string(), z.object({ value: z.string(), secret: z.boolean().optional() })).default({}),
        unset: z.array(z.string()).default([]),
      },
      annotations: WRITE,
    },
    async ({ name, set, unset }) => {
      write();
      return text(await updateAppEnv(ctx, name, { set, unset }, principal));
    },
  );

  for (const action of ['deploy', 'redeploy'] as const) {
    server.registerTool(
      `${action}_app`,
      {
        description:
          action === 'redeploy'
            ? 'Pull the latest image (or rebuild from the app build config) and recreate the app container. Automatically restores the previous container if the new one fails.'
            : "Deploy the app's current revision (pulls/builds the image and recreates the container).",
        inputSchema: { name: z.string(), wait: waitArg },
        annotations: WRITE,
      },
      async ({ name, wait }) => {
        write();
        return finishJob(deployApp(ctx, name, action, {}, principal), wait);
      },
    );
  }

  server.registerTool(
    'rollback_app',
    {
      description: 'Roll an app back to an earlier successful deployment (the previous one by default), using the exact image it ran.',
      inputSchema: { name: z.string(), revision: z.number().int().positive().optional(), wait: waitArg },
      annotations: WRITE,
    },
    async ({ name, revision, wait }) => {
      write();
      return finishJob(deployApp(ctx, name, 'rollback', revision !== undefined ? { revision } : {}, principal), wait);
    },
  );

  // --- stacks
  server.registerTool(
    'list_stacks',
    { description: 'List Docker Compose stacks managed by DockFu with their containers.', annotations: READ },
    async () => text((await listStacks(ctx)).map(({ compose: _compose, ...s }) => s)),
  );

  server.registerTool(
    'stack_action',
    {
      description: 'Run a compose action on a stack: up (pull + up -d), down, pull, or restart.',
      inputSchema: { name: z.string(), action: z.enum(['up', 'down', 'pull', 'restart']), wait: waitArg },
      annotations: WRITE,
    },
    async ({ name, action, wait }) => {
      write();
      return finishJob(stackAction(ctx, name, action, {}, principal), wait);
    },
  );

  // --- deployments
  server.registerTool(
    'list_deployments',
    {
      description: 'Recent deployments (newest first), optionally for one app or stack.',
      inputSchema: { targetName: z.string().optional(), limit: z.number().int().min(1).max(100).default(20) },
      annotations: READ,
    },
    async ({ targetName, limit }) => text(listDeployments(ctx, { limit, ...(targetName ? { targetName } : {}) })),
  );

  server.registerTool(
    'get_deployment',
    { description: 'A deployment with its full log.', inputSchema: { id: z.number().int().positive() }, annotations: READ },
    async ({ id }) => text({ deployment: getDeployment(ctx, id), logs: deploymentLogs(ctx, id).map((l) => `${l.ts} ${l.line}`) }),
  );

  // --- images
  server.registerTool('list_images', { description: 'List local images.', annotations: READ }, async () => text(await listImages(ctx)));

  server.registerTool(
    'pull_image',
    { description: 'Pull an image (uses stored registry credentials when they match).', inputSchema: { image: z.string() }, annotations: WRITE },
    async ({ image }) => {
      write();
      return text(await pullImage(ctx, image));
    },
  );

  // --- backups
  server.registerTool(
    'create_backup',
    {
      description: 'Back up app/stack configuration, named volume data and/or the DockFu database. Use "all" or a list of names.',
      inputSchema: BackupRequest.shape,
      annotations: WRITE,
    },
    async (args) => {
      write();
      const { backup, done } = await createBackup(ctx, BackupRequest.parse(args), principal);
      await done;
      return text(listBackups(ctx).find((b) => b.id === backup.id));
    },
  );

  server.registerTool('list_backups', { description: 'List backups, newest first.', annotations: READ }, async () => text(listBackups(ctx)));

  return server;
}

/** Streamable HTTP MCP endpoint (stateless: one server per request), authenticated with an API key. */
export function mcpRoutes(app: ZApp, ctx: Ctx, version: string) {
  app.post('/mcp', async (req, reply) => {
    const principal = authenticate(ctx, req, 'mcp');
    const server = buildMcpServer(ctx, principal, version);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });

  const notAllowed = async (_req: unknown, reply: { status: (n: number) => { send: (b: unknown) => unknown } }) =>
    reply.status(405).send({ error: 'method_not_allowed', message: 'DockFu MCP is stateless; use POST' });
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);
}
