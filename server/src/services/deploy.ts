import type Docker from 'dockerode';
import type { Ctx, Principal } from '../context.js';
import { principalLabel } from '../context.js';
import { demuxLogBuffer, followProgress } from '../docker/client.js';
import { badRequest, notFound } from '../errors.js';
import type { AppSpec } from './appSpec.js';
import { getDeploySpec, markDeployed, saveRevision } from './apps.js';
import { assertNotSelf, findContainer } from './containers.js';
import { imageExists, pullImage, withDefaultTag } from './images.js';
import { enqueueDeployment, type JobLogger } from './jobs.js';
import { authFor } from './registries.js';

export type AppDeployAction = 'deploy' | 'redeploy' | 'rebuild' | 'rollback';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- container options -------------------------------------------------------

export function buildCreateOptions(
  name: string,
  spec: AppSpec,
  image: string,
  meta: { revision: number; deploymentId: number },
): { options: Docker.ContainerCreateOptions; extraNetworks: string[] } {
  const exposed: Record<string, object> = {};
  const bindings: Record<string, { HostPort: string; HostIp?: string }[]> = {};
  for (const p of spec.ports) {
    const key = `${p.container}/${p.protocol}`;
    exposed[key] = {};
    const list = bindings[key] ?? [];
    list.push({ HostPort: String(p.host), ...(p.hostIp ? { HostIp: p.hostIp } : {}) });
    bindings[key] = list;
  }

  const [primaryNetwork, ...extraNetworks] = spec.networks;
  const networkMode = primaryNetwork ?? 'bridge';

  const options: Docker.ContainerCreateOptions = {
    name,
    Image: image,
    Env: spec.env.map((e) => `${e.key}=${e.value}`),
    Labels: {
      ...spec.labels,
      'dockfu.app': name,
      'dockfu.revision': String(meta.revision),
      'dockfu.deployment': String(meta.deploymentId),
    },
    ExposedPorts: exposed,
    ...(spec.command ? { Cmd: spec.command } : {}),
    ...(spec.entrypoint ? { Entrypoint: spec.entrypoint } : {}),
    ...(spec.hostname ? { Hostname: spec.hostname } : {}),
    ...(spec.user ? { User: spec.user } : {}),
    ...(spec.workingDir ? { WorkingDir: spec.workingDir } : {}),
    ...(spec.healthcheck
      ? {
          Healthcheck: {
            Test: spec.healthcheck.test,
            Interval: spec.healthcheck.intervalSeconds * 1e9,
            Timeout: spec.healthcheck.timeoutSeconds * 1e9,
            Retries: spec.healthcheck.retries,
            StartPeriod: spec.healthcheck.startPeriodSeconds * 1e9,
          },
        }
      : {}),
    HostConfig: {
      PortBindings: bindings,
      Mounts: spec.mounts.map((m) => ({ Type: m.type, Source: m.source, Target: m.target, ReadOnly: m.readOnly })),
      RestartPolicy: {
        Name: spec.restartPolicy === 'no' ? '' : spec.restartPolicy,
        ...(spec.restartPolicy === 'on-failure' && spec.restartMaxRetries ? { MaximumRetryCount: spec.restartMaxRetries } : {}),
      },
      NetworkMode: networkMode,
      Privileged: spec.privileged,
      CapAdd: spec.capAdd,
      ExtraHosts: spec.extraHosts,
      Devices: spec.devices.map((d) => {
        const [host, container, perms] = d.split(':');
        if (!host) throw badRequest(`Invalid device mapping "${d}"`);
        return { PathOnHost: host, PathInContainer: container ?? host, CgroupPermissions: perms ?? 'rwm' };
      }),
      ...(spec.memoryMb ? { Memory: spec.memoryMb * 1048576 } : {}),
      ...(spec.memoryMb && spec.memorySwapMb ? { MemorySwap: spec.memorySwapMb === -1 ? -1 : spec.memorySwapMb * 1048576 } : {}),
      ...(spec.cpus ? { NanoCpus: Math.round(spec.cpus * 1e9) } : {}),
      ...(spec.cpuShares ? { CpuShares: spec.cpuShares } : {}),
    },
    ...(primaryNetwork ? { NetworkingConfig: { EndpointsConfig: { [primaryNetwork]: {} } } } : {}),
  };
  return { options, extraNetworks };
}

// --- image acquisition ----------------------------------------------------------

async function buildImage(ctx: Ctx, spec: AppSpec, noCache: boolean, log: JobLogger): Promise<string> {
  if (!spec.build) throw badRequest('App has no build configuration');
  const tag = withDefaultTag(spec.image);
  log(`Building ${tag} from ${spec.build.context}${noCache ? ' (no cache)' : ''}`);
  const authconfig = authFor(ctx, tag, spec.registry);
  const stream = await ctx.host.docker.buildImage(undefined as unknown as string, {
    remote: spec.build.context,
    t: tag,
    dockerfile: spec.build.dockerfile,
    buildargs: spec.build.args,
    pull: true,
    nocache: noCache,
    rm: true,
    ...(authconfig ? { registryconfig: { [authconfig.serveraddress]: { username: authconfig.username, password: authconfig.password } } } : {}),
  } as Docker.ImageBuildOptions);
  await followProgress(ctx.host.docker, stream, (e) => {
    const text = (e.stream ?? e.status ?? '').trimEnd();
    if (text) log(text);
  });
  return (await ctx.host.docker.getImage(tag).inspect()).Id;
}

// --- health -------------------------------------------------------------------------

export async function waitUntilHealthy(
  ctx: Ctx,
  containerId: string,
  log: JobLogger,
  opts: { pollMs?: number } = {},
): Promise<void> {
  const pollMs = opts.pollMs ?? 1000;
  const started = Date.now();
  const deadline = started + ctx.config.deployTimeoutSeconds * 1000;
  let announcedHealth = false;
  for (;;) {
    const info = await ctx.host.docker.getContainer(containerId).inspect();
    const st = info.State;
    if (st.Restarting) throw new Error(`Container is restarting (last exit code ${st.ExitCode})`);
    if (!st.Running) throw new Error(`Container stopped with exit code ${st.ExitCode}${st.Error ? `: ${st.Error}` : ''}`);
    if (st.Health) {
      if (!announcedHealth) {
        log(`Waiting for healthcheck (timeout ${ctx.config.deployTimeoutSeconds}s)`);
        announcedHealth = true;
      }
      if (st.Health.Status === 'healthy') return log('Container is healthy');
      if (st.Health.Status === 'unhealthy') {
        const last = st.Health.Log?.at(-1)?.Output?.trim();
        throw new Error(`Container is unhealthy${last ? `: ${last}` : ''}`);
      }
    } else if (Date.now() - started >= ctx.config.stabilizeSeconds * 1000) {
      return log(`Container running for ${ctx.config.stabilizeSeconds}s`);
    }
    if (Date.now() > deadline) throw new Error(`Timed out after ${ctx.config.deployTimeoutSeconds}s waiting for the container to become healthy`);
    await sleep(pollMs);
  }
}

async function logTail(ctx: Ctx, containerId: string, log: JobLogger) {
  try {
    const info = await ctx.host.docker.getContainer(containerId).inspect();
    const buf = (await ctx.host.docker.getContainer(containerId).logs({ stdout: true, stderr: true, tail: 30 })) as unknown as Buffer;
    const text = demuxLogBuffer(buf, info.Config.Tty).trimEnd();
    if (text) {
      log('--- last container output ---');
      for (const line of text.split('\n')) log(line);
      log('-----------------------------');
    }
  } catch (err) {
    log(`(could not read container output: ${err instanceof Error ? err.message : String(err)})`);
  }
}

// --- replace ------------------------------------------------------------------------

/**
 * Replaces container `name` with a new one. The previous container is renamed and stopped first,
 * and restored if the new one fails to start or become healthy.
 */
export async function replaceContainer(
  ctx: Ctx,
  name: string,
  create: { options: Docker.ContainerCreateOptions; extraNetworks: string[] },
  log: JobLogger,
  opts: { pollMs?: number } = {},
): Promise<string> {
  const docker = ctx.host.docker;
  const prevName = `${name}-dockfu-prev`;

  // Recover from an interrupted earlier deploy.
  const stalePrev = await findContainer(ctx, prevName);
  let existing = await findContainer(ctx, name);
  if (stalePrev) {
    if (existing) {
      log(`Removing leftover container ${prevName} from an earlier deploy`);
      await docker.getContainer(stalePrev.Id).remove({ force: true });
    } else {
      log(`Restoring name of leftover container ${prevName} from an interrupted deploy`);
      await docker.getContainer(stalePrev.Id).rename({ name });
      existing = await findContainer(ctx, name);
    }
  }

  let wasRunning = false;
  if (existing) {
    assertNotSelf(ctx, existing.Id, 'redeploy');
    wasRunning = existing.State.Running;
    log(`Renaming current container to ${prevName}`);
    await docker.getContainer(existing.Id).rename({ name: prevName });
    if (wasRunning) {
      log('Stopping current container');
      await docker.getContainer(existing.Id).stop();
    }
  }

  let newId: string | null = null;
  try {
    log(`Creating container ${name} from ${create.options.Image}`);
    const container = await docker.createContainer(create.options);
    newId = container.id;
    for (const net of create.extraNetworks) {
      log(`Connecting to network ${net}`);
      await docker.getNetwork(net).connect({ Container: newId });
    }
    log('Starting container');
    await container.start();
    await waitUntilHealthy(ctx, newId, log, opts);
  } catch (err) {
    log(`Deploy failed: ${err instanceof Error ? err.message : String(err)}`);
    if (newId) {
      await logTail(ctx, newId, log);
      log('Removing failed container');
      await docker.getContainer(newId).remove({ force: true });
    }
    if (existing) {
      log('Rolling back to the previous container');
      await docker.getContainer(existing.Id).rename({ name });
      if (wasRunning) await docker.getContainer(existing.Id).start();
      log('Previous container restored');
    }
    throw err;
  }

  if (existing) {
    log('Removing previous container');
    await docker.getContainer(existing.Id).remove({ force: true });
  }
  return newId;
}

// --- public -------------------------------------------------------------------------

type RollbackTarget = { revision: number; imageRef: string };

function findRollbackTarget(ctx: Ctx, name: string, revision?: number): RollbackTarget {
  const rows = ctx.db
    .prepare(
      `SELECT revision, image_ref FROM deployments
       WHERE target_type = 'app' AND target_name = ? AND status = 'succeeded' AND image_ref IS NOT NULL
       ORDER BY id DESC`,
    )
    .all(name) as { revision: number; image_ref: string }[];
  if (revision !== undefined) {
    const hit = rows.find((r) => r.revision === revision);
    if (!hit) throw notFound(`Revision ${revision} of app "${name}" has never been deployed successfully`);
    return { revision: hit.revision, imageRef: hit.image_ref };
  }
  const [latest, ...older] = rows;
  if (!latest) throw notFound(`App "${name}" has no successful deployments to roll back from`);
  const prev = older.find((r) => r.revision !== latest.revision || r.image_ref !== latest.image_ref);
  if (!prev) throw notFound(`App "${name}" has no earlier successful deployment to roll back to`);
  return { revision: prev.revision, imageRef: prev.image_ref };
}

/**
 * Queues a deployment of an app.
 * - deploy / redeploy: apply the current revision; pull the image (or build it when the app has a build config).
 * - rebuild: build without cache (app must have a build config), then deploy.
 * - rollback: deploy an earlier successful revision with the exact image it ran (a new revision copying that spec).
 */
export function deployApp(
  ctx: Ctx,
  name: string,
  action: AppDeployAction,
  opts: { revision?: number },
  by: Principal,
): { id: number; done: Promise<void> } {
  const byLabel = principalLabel(by);
  let rollback: RollbackTarget | null = null;
  let { spec, revision } = getDeploySpec(ctx, name);

  if (action === 'rebuild' && !spec.build) throw badRequest(`App "${name}" has no build configuration; use redeploy to pull its image`);
  if (action === 'rollback') {
    rollback = findRollbackTarget(ctx, name, opts.revision);
    const target = getDeploySpec(ctx, name, rollback.revision).spec;
    saveRevision(ctx, name, target, `${byLabel} (rollback to r${rollback.revision})`);
    ({ spec, revision } = getDeploySpec(ctx, name));
  } else if (opts.revision !== undefined) {
    throw badRequest('"revision" is only valid for rollback');
  }

  const pinned = rollback;
  const job = enqueueDeployment(
    ctx,
    { targetType: 'app', targetName: name, action, revision, triggeredBy: byLabel },
    async (log) => {
      let image: string;
      let imageRef: string;
      if (pinned) {
        if (!(await imageExists(ctx, pinned.imageRef))) {
          throw new Error(`Image ${pinned.imageRef} from revision ${pinned.revision} no longer exists locally (pruned?)`);
        }
        log(`Using image ${pinned.imageRef} from revision ${pinned.revision}`);
        image = imageRef = pinned.imageRef;
      } else if (spec.build) {
        imageRef = await buildImage(ctx, spec, action === 'rebuild', log);
        image = withDefaultTag(spec.image);
      } else {
        log(`Pulling ${withDefaultTag(spec.image)}`);
        const pulled = await pullImage(ctx, spec.image, { registry: spec.registry, onLine: log });
        image = pulled.ref;
        imageRef = pulled.id;
      }
      log(`Image ${imageRef}`);
      await replaceContainer(ctx, name, buildCreateOptions(name, spec, image, { revision, deploymentId: job.id }), log);
      return { imageRef };
    },
    () => markDeployed(ctx, name, revision),
  );
  return job;
}
