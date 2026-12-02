import type Docker from 'dockerode';
import type { Ctx, Principal } from '../context.js';
import { principalLabel } from '../context.js';
import { now } from '../db/index.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { AppSpec, type AppSpecInput, type AppSpecPublic } from './appSpec.js';
import type { ContainerSettings } from './containerSettings.js';
import { REDACTED, assertNotSelf, findContainer, inspectContainer } from './containers.js';

type AppRow = { id: number; name: string; current_revision: number; deployed_revision: number | null; created_at: string; updated_at: string };
type RevRow = { revision: number; spec: string; created_at: string; created_by: string };

export type AppContainerState = { id: string; state: string; health: string | null; image: string } | null;

export type App = {
  name: string;
  currentRevision: number;
  deployedRevision: number | null;
  createdAt: string;
  updatedAt: string;
  spec: AppSpecPublic;
  container: AppContainerState;
};

export type AppRevision = { revision: number; createdAt: string; createdBy: string; spec: AppSpecPublic };

// --- secret handling -------------------------------------------------------

/** Stored form: secret env values are encrypted. */
function encryptSpec(ctx: Ctx, spec: AppSpec): AppSpec {
  return { ...spec, env: spec.env.map((e) => (e.secret ? { ...e, value: ctx.cipher.encrypt(e.value) } : e)) };
}

function decryptSpec(ctx: Ctx, stored: AppSpec): AppSpec {
  return { ...stored, env: stored.env.map((e) => (e.secret ? { ...e, value: ctx.cipher.decrypt(e.value) } : e)) };
}

function maskSpec(spec: AppSpec): AppSpecPublic {
  return { ...spec, env: spec.env.map((e) => (e.secret ? { ...e, value: null } : e)) };
}

/**
 * Hides build arg values (often registry/npm tokens) from read-only callers. Apps without a
 * build config have nothing to hide.
 */
export function redactBuildArgs<T extends { spec: AppSpecPublic }>(item: T): T {
  const build = item.spec.build;
  if (build === undefined) return item;
  const args = Object.fromEntries(Object.keys(build.args).map((k) => [k, REDACTED]));
  return { ...item, spec: { ...item.spec, build: { ...build, args } } };
}

/** Resolves null secret values against the previous spec; throws when there is nothing to keep. */
function resolveInput(input: AppSpecInput, previous: AppSpec | null): AppSpec {
  const keys = new Set<string>();
  const env = input.env.map((e) => {
    if (keys.has(e.key)) throw badRequest(`Duplicate environment variable "${e.key}"`);
    keys.add(e.key);
    if (e.value !== null) return { key: e.key, value: e.value, secret: e.secret };
    if (!e.secret) throw badRequest(`Environment variable "${e.key}" needs a value (null is only allowed for existing secrets)`);
    const prev = previous?.env.find((p) => p.key === e.key && p.secret);
    if (!prev) throw badRequest(`Secret "${e.key}" has no stored value to keep; provide a value`);
    return { key: e.key, value: prev.value, secret: true };
  });
  return AppSpec.parse({ ...input, env });
}

// --- persistence ------------------------------------------------------------

function getRow(ctx: Ctx, name: string): AppRow {
  const row = ctx.db.prepare('SELECT * FROM apps WHERE name = ?').get(name) as AppRow | undefined;
  if (!row) throw notFound(`App "${name}" not found`);
  return row;
}

function getRevRow(ctx: Ctx, appId: number, revision: number, appName: string): RevRow {
  const row = ctx.db
    .prepare('SELECT revision, spec, created_at, created_by FROM app_revisions WHERE app_id = ? AND revision = ?')
    .get(appId, revision) as RevRow | undefined;
  if (!row) throw notFound(`App "${appName}" has no revision ${revision}`);
  return row;
}

/** Decrypted spec of a revision (current revision when omitted). For deploy use only — never return to clients. */
export function getDeploySpec(ctx: Ctx, name: string, revision?: number): { spec: AppSpec; revision: number } {
  const app = getRow(ctx, name);
  const rev = revision ?? app.current_revision;
  const row = getRevRow(ctx, app.id, rev, name);
  return { spec: decryptSpec(ctx, AppSpec.parse(JSON.parse(row.spec))), revision: rev };
}

async function containerState(ctx: Ctx, name: string): Promise<AppContainerState> {
  const info = await findContainer(ctx, name);
  if (!info) return null;
  return { id: info.Id, state: info.State.Status, health: info.State.Health?.Status ?? null, image: info.Config.Image };
}

async function toApp(ctx: Ctx, row: AppRow): Promise<App> {
  const { spec } = getDeploySpec(ctx, row.name);
  return {
    name: row.name,
    currentRevision: row.current_revision,
    deployedRevision: row.deployed_revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    spec: maskSpec(spec),
    container: await containerState(ctx, row.name),
  };
}

export async function listApps(ctx: Ctx): Promise<App[]> {
  const rows = ctx.db.prepare('SELECT * FROM apps ORDER BY name').all() as AppRow[];
  return Promise.all(rows.map((r) => toApp(ctx, r)));
}

export async function getApp(ctx: Ctx, name: string): Promise<App> {
  return toApp(ctx, getRow(ctx, name));
}

export function appExists(ctx: Ctx, name: string): boolean {
  return ctx.db.prepare('SELECT 1 FROM apps WHERE name = ?').get(name) !== undefined;
}

export async function createApp(ctx: Ctx, name: string, input: AppSpecInput, by: Principal): Promise<App> {
  if (appExists(ctx, name)) throw conflict(`App "${name}" already exists`);
  const spec = resolveInput(input, null);
  insertApp(ctx, name, spec, principalLabel(by));
  return getApp(ctx, name);
}

function insertApp(ctx: Ctx, name: string, spec: AppSpec, createdBy: string) {
  ctx.db.transaction(() => {
    const ts = now();
    const info = ctx.db
      .prepare('INSERT INTO apps (name, current_revision, created_at, updated_at) VALUES (?, 1, ?, ?)')
      .run(name, ts, ts);
    ctx.db
      .prepare('INSERT INTO app_revisions (app_id, revision, spec, created_at, created_by) VALUES (?, 1, ?, ?, ?)')
      .run(info.lastInsertRowid, JSON.stringify(encryptSpec(ctx, spec)), ts, createdBy);
  })();
}

/** Stores a new revision when the spec changed. Returns the app either way. */
export function saveRevision(ctx: Ctx, name: string, spec: AppSpec, createdBy: string): boolean {
  const app = getRow(ctx, name);
  const current = getDeploySpec(ctx, name).spec;
  if (JSON.stringify(current) === JSON.stringify(spec)) return false;
  const next = app.current_revision + 1;
  ctx.db.transaction(() => {
    const ts = now();
    ctx.db
      .prepare('INSERT INTO app_revisions (app_id, revision, spec, created_at, created_by) VALUES (?, ?, ?, ?, ?)')
      .run(app.id, next, JSON.stringify(encryptSpec(ctx, spec)), ts, createdBy);
    ctx.db.prepare('UPDATE apps SET current_revision = ?, updated_at = ? WHERE id = ?').run(next, ts, app.id);
  })();
  return true;
}

export async function updateApp(ctx: Ctx, name: string, input: AppSpecInput, by: Principal): Promise<App> {
  const previous = getDeploySpec(ctx, name).spec;
  saveRevision(ctx, name, resolveInput(input, previous), principalLabel(by));
  return getApp(ctx, name);
}

/**
 * Saves live-changeable container settings (restart policy, memory, CPU) to an app as a new
 * revision, so the next deploy keeps them. Returns the app's current revision afterwards.
 */
export function saveAppSettings(ctx: Ctx, name: string, s: ContainerSettings, by: Principal): number {
  const spec = getDeploySpec(ctx, name).spec;
  // 0 means "no limit / Docker default", which the spec expresses by leaving the field out.
  const next = AppSpec.parse({
    ...spec,
    restartPolicy: s.restartPolicy,
    restartMaxRetries: s.restartPolicy === 'on-failure' && s.maxRetries > 0 ? s.maxRetries : undefined,
    memoryMb: s.memoryMb > 0 ? s.memoryMb : undefined,
    memorySwapMb: s.memoryMb > 0 && s.memorySwapMb !== 0 ? s.memorySwapMb : undefined,
    cpus: s.cpus > 0 ? s.cpus : undefined,
    cpuShares: s.cpuShares > 0 ? s.cpuShares : undefined,
  });
  saveRevision(ctx, name, next, principalLabel(by));
  return getRow(ctx, name).current_revision;
}

/** Sets/unsets individual env vars, creating a new revision. Secret flag of existing vars is kept unless given. */
export async function updateAppEnv(
  ctx: Ctx,
  name: string,
  change: { set: Record<string, { value: string; secret?: boolean }>; unset: string[] },
  by: Principal,
): Promise<App> {
  const spec = getDeploySpec(ctx, name).spec;
  for (const key of change.unset) {
    if (!spec.env.some((e) => e.key === key)) throw notFound(`App "${name}" has no environment variable "${key}"`);
  }
  let env = spec.env.filter((e) => !change.unset.includes(e.key));
  for (const [key, v] of Object.entries(change.set)) {
    const existing = env.find((e) => e.key === key);
    const secret = v.secret ?? existing?.secret ?? false;
    env = existing ? env.map((e) => (e.key === key ? { key, value: v.value, secret } : e)) : [...env, { key, value: v.value, secret }];
  }
  saveRevision(ctx, name, AppSpec.parse({ ...spec, env }), principalLabel(by));
  return getApp(ctx, name);
}

export function markDeployed(ctx: Ctx, name: string, revision: number) {
  ctx.db.prepare('UPDATE apps SET deployed_revision = ?, updated_at = ? WHERE name = ?').run(revision, now(), name);
}

export async function deleteApp(ctx: Ctx, name: string, removeContainer: boolean) {
  getRow(ctx, name);
  if (removeContainer) {
    const info = await findContainer(ctx, name);
    if (info) await ctx.host.docker.getContainer(info.Id).remove({ force: true });
  }
  ctx.db.prepare('DELETE FROM apps WHERE name = ?').run(name);
}

export function listRevisions(ctx: Ctx, name: string): AppRevision[] {
  const app = getRow(ctx, name);
  const rows = ctx.db
    .prepare('SELECT revision, spec, created_at, created_by FROM app_revisions WHERE app_id = ? ORDER BY revision DESC')
    .all(app.id) as RevRow[];
  return rows.map((r) => ({
    revision: r.revision,
    createdAt: r.created_at,
    createdBy: r.created_by,
    spec: maskSpec(decryptSpec(ctx, AppSpec.parse(JSON.parse(r.spec)))),
  }));
}

/** Raw stored revisions (secrets still encrypted) for backups. */
export function exportApp(ctx: Ctx, name: string) {
  const app = getRow(ctx, name);
  const revisions = ctx.db
    .prepare('SELECT revision, spec, created_at, created_by FROM app_revisions WHERE app_id = ? ORDER BY revision')
    .all(app.id) as RevRow[];
  return { name, currentRevision: app.current_revision, revisions: revisions.map((r) => ({ ...r, spec: JSON.parse(r.spec) as unknown })) };
}

/** Restores an app from a backup's stored (encrypted) spec: creates it, or adds a new revision. */
export function importAppSpec(ctx: Ctx, name: string, storedSpec: unknown, by: string): 'created' | 'updated' | 'unchanged' {
  const spec = decryptSpec(ctx, AppSpec.parse(storedSpec));
  if (!appExists(ctx, name)) {
    insertApp(ctx, name, spec, by);
    return 'created';
  }
  return saveRevision(ctx, name, spec, by) ? 'updated' : 'unchanged';
}

// --- adopt ------------------------------------------------------------------

/** Builds an App spec from an existing container, leaving out what the image already provides. */
export function specFromContainer(info: Docker.ContainerInspectInfo, image: Docker.ImageInspectInfo): AppSpec {
  const imageEnv = new Set(image.Config.Env ?? []);
  const env = (info.Config.Env ?? [])
    .filter((e) => !imageEnv.has(e))
    .map((e) => {
      const i = e.indexOf('=');
      if (i <= 0) throw badRequest(`Container has a malformed environment entry: "${e}"`);
      return { key: e.slice(0, i), value: e.slice(i + 1), secret: false };
    });

  const ports: AppSpec['ports'] = [];
  for (const [key, bindings] of Object.entries(info.HostConfig.PortBindings ?? {})) {
    const [port, protocol] = key.split('/');
    for (const b of (bindings ?? []) as { HostIp?: string; HostPort?: string }[]) {
      if (!b.HostPort) continue; // random host port: not reproducible, not adopted
      ports.push({
        container: Number(port),
        host: Number(b.HostPort),
        ...(b.HostIp && b.HostIp !== '0.0.0.0' && b.HostIp !== '::' ? { hostIp: b.HostIp } : {}),
        protocol: protocol === 'udp' ? 'udp' : 'tcp',
      });
    }
  }

  const mounts: AppSpec['mounts'] = info.Mounts.filter((m) => m.Type === 'volume' || m.Type === 'bind').map((m) => {
    const source = m.Type === 'volume' ? m.Name : m.Source;
    if (!source) throw badRequest(`Mount at ${m.Destination} has no source`);
    return { type: m.Type as 'volume' | 'bind', source, target: m.Destination, readOnly: !m.RW };
  });

  const imageLabels = image.Config.Labels ?? {};
  const labels = Object.fromEntries(
    Object.entries(info.Config.Labels ?? {}).filter(
      ([k, v]) => imageLabels[k] !== v && !k.startsWith('com.docker.compose.') && !k.startsWith('dockfu.'),
    ),
  );

  const same = (a: string[] | null | undefined, b: string[] | null | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const cmd = info.Config.Cmd as string[] | null;
  const entrypoint = info.Config.Entrypoint as string[] | string | null;
  const hc = info.Config.Healthcheck as { Test?: string[]; Interval?: number; Timeout?: number; Retries?: number; StartPeriod?: number } | undefined;
  const imageHc = image.Config.Healthcheck as unknown;
  const restart = info.HostConfig.RestartPolicy?.Name;
  const networks = Object.keys(info.NetworkSettings.Networks ?? {}).filter((n) => n !== 'bridge');

  return AppSpec.parse({
    image: info.Config.Image,
    ...(cmd && !same(cmd, image.Config.Cmd) ? { command: cmd } : {}),
    ...(entrypoint && !same(Array.isArray(entrypoint) ? entrypoint : [entrypoint], image.Config.Entrypoint as string[] | null)
      ? { entrypoint: Array.isArray(entrypoint) ? entrypoint : [entrypoint] }
      : {}),
    env,
    ports,
    mounts,
    networks,
    restartPolicy: restart === 'always' || restart === 'unless-stopped' || restart === 'on-failure' ? restart : 'no',
    ...(restart === 'on-failure' && info.HostConfig.RestartPolicy?.MaximumRetryCount
      ? { restartMaxRetries: info.HostConfig.RestartPolicy.MaximumRetryCount }
      : {}),
    labels,
    ...(info.Config.User ? { user: info.Config.User } : {}),
    ...(info.Config.WorkingDir && info.Config.WorkingDir !== image.Config.WorkingDir ? { workingDir: info.Config.WorkingDir } : {}),
    privileged: info.HostConfig.Privileged ?? false,
    capAdd: info.HostConfig.CapAdd ?? [],
    devices: ((info.HostConfig.Devices ?? []) as { PathOnHost: string; PathInContainer: string; CgroupPermissions: string }[]).map((d) => `${d.PathOnHost}:${d.PathInContainer}:${d.CgroupPermissions}`),
    extraHosts: info.HostConfig.ExtraHosts ?? [],
    ...(info.HostConfig.Memory ? { memoryMb: Math.round(info.HostConfig.Memory / 1048576) } : {}),
    // Docker's default swap is twice the memory limit; only a different value is worth keeping.
    ...(info.HostConfig.Memory && info.HostConfig.MemorySwap && info.HostConfig.MemorySwap !== info.HostConfig.Memory * 2
      ? { memorySwapMb: info.HostConfig.MemorySwap === -1 ? -1 : Math.round(info.HostConfig.MemorySwap / 1048576) }
      : {}),
    ...(info.HostConfig.NanoCpus ? { cpus: info.HostConfig.NanoCpus / 1e9 } : {}),
    ...(info.HostConfig.CpuShares && info.HostConfig.CpuShares !== 1024 ? { cpuShares: info.HostConfig.CpuShares } : {}),
    ...(hc?.Test && hc.Test[0] !== 'NONE' && JSON.stringify(hc) !== JSON.stringify(imageHc)
      ? {
          healthcheck: {
            test: hc.Test,
            // Docker omits zero values, which mean "Docker's default" (30s / 30s / 3 / 0s).
            intervalSeconds: hc.Interval ? Math.round(hc.Interval / 1e9) : 30,
            timeoutSeconds: hc.Timeout ? Math.round(hc.Timeout / 1e9) : 30,
            retries: hc.Retries ? hc.Retries : 3,
            startPeriodSeconds: hc.StartPeriod ? Math.round(hc.StartPeriod / 1e9) : 0,
          },
        }
      : {}),
  });
}

/**
 * Creates an App from an existing container. The container keeps running; the next deploy replaces it.
 * The app name must equal the container name, because DockFu manages app containers by name.
 */
export async function adoptContainer(ctx: Ctx, idOrName: string, by: Principal): Promise<App> {
  const info = await inspectContainer(ctx, idOrName);
  const name = info.Name.replace(/^\//, '');
  assertNotSelf(ctx, info.Id, 'adopt');
  if (info.Config.Labels?.['com.docker.compose.project']) {
    throw badRequest(`Container "${name}" belongs to compose project "${info.Config.Labels['com.docker.compose.project']}"; manage it as a stack instead`);
  }
  if (appExists(ctx, name)) throw conflict(`App "${name}" already exists`);
  const image = await ctx.host.docker.getImage(info.Image).inspect();
  insertApp(ctx, name, specFromContainer(info, image), principalLabel(by));
  return getApp(ctx, name);
}
