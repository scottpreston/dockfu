import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { Ctx, Principal } from '../context.js';
import { principalLabel } from '../context.js';
import { now } from '../db/index.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { listContainers, type ContainerSummary } from './containers.js';
import { enqueueDeployment, type JobLogger } from './jobs.js';

export type StackAction = 'up' | 'down' | 'pull' | 'restart' | 'rollback';

type StackRow = { id: number; name: string; current_revision: number; deployed_revision: number | null; created_at: string; updated_at: string };
type RevRow = { revision: number; compose: string; env_enc: string; created_at: string; created_by: string };

export type Stack = {
  name: string;
  currentRevision: number;
  deployedRevision: number | null;
  createdAt: string;
  updatedAt: string;
  compose: string;
  containers: ContainerSummary[];
};

export type StackRevision = { revision: number; createdAt: string; createdBy: string; compose: string };

/** Validates compose YAML enough to catch obvious mistakes; `docker compose config` validates fully at deploy. */
export function validateCompose(compose: string) {
  let doc: unknown;
  try {
    doc = parseYaml(compose);
  } catch (err) {
    throw badRequest(`compose.yaml is not valid YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof doc !== 'object' || doc === null || !('services' in doc)) throw badRequest('compose.yaml must define "services"');
  const services = (doc as { services: unknown }).services;
  if (typeof services !== 'object' || services === null || Object.keys(services).length === 0) {
    throw badRequest('compose.yaml must define at least one service');
  }
}

function getRow(ctx: Ctx, name: string): StackRow {
  const row = ctx.db.prepare('SELECT * FROM stacks WHERE name = ?').get(name) as StackRow | undefined;
  if (!row) throw notFound(`Stack "${name}" not found`);
  return row;
}

function getRev(ctx: Ctx, name: string, revision?: number): RevRow & { stackId: number } {
  const stack = getRow(ctx, name);
  const rev = revision ?? stack.current_revision;
  const row = ctx.db
    .prepare('SELECT revision, compose, env_enc, created_at, created_by FROM stack_revisions WHERE stack_id = ? AND revision = ?')
    .get(stack.id, rev) as RevRow | undefined;
  if (!row) throw notFound(`Stack "${name}" has no revision ${rev}`);
  return { ...row, stackId: stack.id };
}

async function toStack(ctx: Ctx, row: StackRow, all?: ContainerSummary[]): Promise<Stack> {
  const containers = (all ?? (await listContainers(ctx))).filter((c) => c.stack === row.name);
  return {
    name: row.name,
    currentRevision: row.current_revision,
    deployedRevision: row.deployed_revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    compose: getRev(ctx, row.name).compose,
    containers,
  };
}

export async function listStacks(ctx: Ctx): Promise<Stack[]> {
  const rows = ctx.db.prepare('SELECT * FROM stacks ORDER BY name').all() as StackRow[];
  const all = await listContainers(ctx);
  return Promise.all(rows.map((r) => toStack(ctx, r, all)));
}

export async function getStack(ctx: Ctx, name: string): Promise<Stack> {
  return toStack(ctx, getRow(ctx, name));
}

/** The stack's .env content (plaintext). Callers must require write access. */
export function getStackEnv(ctx: Ctx, name: string): string {
  return ctx.cipher.decrypt(getRev(ctx, name).env_enc);
}

export function stackExists(ctx: Ctx, name: string) {
  return ctx.db.prepare('SELECT 1 FROM stacks WHERE name = ?').get(name) !== undefined;
}

function insertStack(ctx: Ctx, name: string, compose: string, env: string, by: string) {
  ctx.db.transaction(() => {
    const ts = now();
    const info = ctx.db.prepare('INSERT INTO stacks (name, current_revision, created_at, updated_at) VALUES (?, 1, ?, ?)').run(name, ts, ts);
    ctx.db
      .prepare('INSERT INTO stack_revisions (stack_id, revision, compose, env_enc, created_at, created_by) VALUES (?, 1, ?, ?, ?, ?)')
      .run(info.lastInsertRowid, compose, ctx.cipher.encrypt(env), ts, by);
  })();
}

function saveRevision(ctx: Ctx, name: string, compose: string, env: string, by: string): boolean {
  const stack = getRow(ctx, name);
  const cur = getRev(ctx, name);
  if (cur.compose === compose && ctx.cipher.decrypt(cur.env_enc) === env) return false;
  const next = stack.current_revision + 1;
  ctx.db.transaction(() => {
    const ts = now();
    ctx.db
      .prepare('INSERT INTO stack_revisions (stack_id, revision, compose, env_enc, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)')
      .run(stack.id, next, compose, ctx.cipher.encrypt(env), ts, by);
    ctx.db.prepare('UPDATE stacks SET current_revision = ?, updated_at = ? WHERE id = ?').run(next, ts, stack.id);
  })();
  return true;
}

export async function createStack(ctx: Ctx, input: { name: string; compose: string; env: string }, by: Principal): Promise<Stack> {
  if (stackExists(ctx, input.name)) throw conflict(`Stack "${input.name}" already exists`);
  validateCompose(input.compose);
  insertStack(ctx, input.name, input.compose, input.env, principalLabel(by));
  return getStack(ctx, input.name);
}

/** Updates compose and/or env; an omitted field keeps its current value. */
export async function updateStack(ctx: Ctx, name: string, input: { compose?: string; env?: string }, by: Principal): Promise<Stack> {
  const cur = getRev(ctx, name);
  const compose = input.compose ?? cur.compose;
  validateCompose(compose);
  saveRevision(ctx, name, compose, input.env ?? ctx.cipher.decrypt(cur.env_enc), principalLabel(by));
  return getStack(ctx, name);
}

export function listStackRevisions(ctx: Ctx, name: string): StackRevision[] {
  const stack = getRow(ctx, name);
  return (
    ctx.db
      .prepare('SELECT revision, compose, created_at, created_by FROM stack_revisions WHERE stack_id = ? ORDER BY revision DESC')
      .all(stack.id) as RevRow[]
  ).map((r) => ({ revision: r.revision, compose: r.compose, createdAt: r.created_at, createdBy: r.created_by }));
}

export function exportStack(ctx: Ctx, name: string) {
  const rev = getRev(ctx, name);
  return { name, compose: rev.compose, envEnc: rev.env_enc };
}

export function importStack(ctx: Ctx, name: string, compose: string, envEnc: string, by: string): 'created' | 'updated' | 'unchanged' {
  const env = ctx.cipher.decrypt(envEnc);
  if (!stackExists(ctx, name)) {
    insertStack(ctx, name, compose, env, by);
    return 'created';
  }
  return saveRevision(ctx, name, compose, env, by) ? 'updated' : 'unchanged';
}

// --- compose execution ----------------------------------------------------------

function stackDir(ctx: Ctx, name: string) {
  return path.join(ctx.config.stacksDir, name);
}

function writeFiles(ctx: Ctx, name: string, revision?: number) {
  const rev = getRev(ctx, name, revision);
  const dir = stackDir(ctx, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'compose.yaml'), rev.compose);
  fs.writeFileSync(path.join(dir, '.env'), ctx.cipher.decrypt(rev.env_enc), { mode: 0o600 });
}

export function runCompose(ctx: Ctx, name: string, args: string[], log: JobLogger): Promise<void> {
  const dir = stackDir(ctx, name);
  return new Promise((resolve, reject) => {
    log(`$ docker compose ${args.join(' ')}`);
    const child = spawn('docker', ['compose', '-p', name, '-f', 'compose.yaml', '--env-file', '.env', ...args], {
      cwd: dir,
      env: { ...process.env, DOCKER_HOST: `unix://${ctx.config.dockerSocket}` },
    });
    const pipe = (stream: NodeJS.ReadableStream) => {
      let buf = '';
      stream.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? '';
        for (const l of lines) if (l.trim()) log(l);
      });
      stream.on('end', () => {
        if (buf.trim()) log(buf);
      });
    };
    pipe(child.stdout);
    pipe(child.stderr);
    child.on('error', (err) => reject(new Error(`Could not run docker compose: ${err.message}`)));
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`docker compose ${args[0]} exited with code ${code}`))));
  });
}

/** Service names defined in a stack's current compose file. */
function composeServices(ctx: Ctx, name: string): string[] {
  const doc = parseYaml(getRev(ctx, name).compose) as { services: Record<string, unknown> };
  return Object.keys(doc.services);
}

/**
 * Queues a compose action. rollback re-applies an earlier revision (as a new revision) and runs up.
 * With `services`, up/pull/restart touch only those services: up pulls their images and recreates
 * just their containers (--no-deps, so services they depend on are left alone).
 */
export function stackAction(
  ctx: Ctx,
  name: string,
  action: StackAction,
  opts: { revision?: number; services?: string[] },
  by: Principal,
): { id: number; done: Promise<void> } {
  const byLabel = principalLabel(by);
  getRow(ctx, name);
  const services = opts.services ?? [];
  if (services.length) {
    if (action === 'down' || action === 'rollback') throw badRequest(`"service" is not supported for ${action}; it always applies to the whole stack`);
    const known = composeServices(ctx, name);
    const unknown = services.filter((s) => !known.includes(s));
    if (unknown.length) throw badRequest(`Stack "${name}" has no service ${unknown.map((s) => `"${s}"`).join(', ')} (services: ${known.join(', ')})`);
  }
  if (action === 'rollback') {
    let target = opts.revision;
    if (target === undefined) {
      const rows = ctx.db
        .prepare(
          `SELECT revision FROM deployments WHERE target_type = 'stack' AND target_name = ? AND status = 'succeeded'
           AND action IN ('up', 'rollback') ORDER BY id DESC`,
        )
        .all(name) as { revision: number }[];
      const [latest, ...older] = rows;
      const prev = latest ? older.find((r) => r.revision !== latest.revision) : undefined;
      if (!prev) throw notFound(`Stack "${name}" has no earlier successful deployment to roll back to`);
      target = prev.revision;
    }
    const rev = getRev(ctx, name, target);
    saveRevision(ctx, name, rev.compose, ctx.cipher.decrypt(rev.env_enc), `${byLabel} (rollback to r${target})`);
  } else if (opts.revision !== undefined) {
    throw badRequest('"revision" is only valid for rollback');
  }
  const revision = getRow(ctx, name).current_revision;
  const deploys = action === 'up' || action === 'rollback';
  // Updating some services doesn't deploy the whole revision, so the stack's deployed revision stays.
  const deploysWholeStack = deploys && services.length === 0;

  return enqueueDeployment(
    ctx,
    { targetType: 'stack', targetName: name, action, revision, triggeredBy: byLabel },
    async (log) => {
      writeFiles(ctx, name);
      if (services.length) log(`Only service${services.length > 1 ? 's' : ''}: ${services.join(', ')}`);
      if (action === 'down') {
        await runCompose(ctx, name, ['down', '--remove-orphans'], log);
      } else if (action === 'restart') {
        await runCompose(ctx, name, ['restart', ...services], log);
      } else {
        await runCompose(ctx, name, ['config', '--quiet'], log);
        await runCompose(ctx, name, ['pull', '--ignore-buildable', ...services], log);
        if (deploys) {
          const up = services.length ? ['up', '-d', '--no-deps', '--build', ...services] : ['up', '-d', '--remove-orphans', '--build'];
          await runCompose(ctx, name, up, log);
        }
      }
      return {};
    },
    () => {
      if (deploysWholeStack) ctx.db.prepare('UPDATE stacks SET deployed_revision = ?, updated_at = ? WHERE name = ?').run(revision, now(), name);
    },
  );
}

export async function deleteStack(ctx: Ctx, name: string, by: Principal, down: boolean) {
  getRow(ctx, name);
  if (down) {
    const job = stackAction(ctx, name, 'down', {}, by);
    await job.done;
    const row = ctx.db.prepare('SELECT status, error FROM deployments WHERE id = ?').get(job.id) as { status: string; error: string | null };
    if (row.status !== 'succeeded') throw conflict(`Could not bring stack down: ${row.error}`);
  }
  ctx.db.prepare('DELETE FROM stacks WHERE name = ?').run(name);
  fs.rmSync(stackDir(ctx, name), { recursive: true, force: true });
}
