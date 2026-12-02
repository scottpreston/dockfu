import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { create as tarCreate } from 'tar';
import { z } from 'zod';
import type { Ctx, Principal } from '../context.js';
import { principalLabel } from '../context.js';
import { now } from '../db/index.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { ResourceName } from './appSpec.js';
import { exportApp, importAppSpec } from './apps.js';
import { imageExists, pullImage } from './images.js';
import { exportStack, importStack } from './stacks.js';
import { assertVolumeExists, runningUsersOfVolume } from './volumes.js';

const Selection = z.union([z.literal('all'), z.array(ResourceName)]);

export const BackupRequest = z.object({
  apps: Selection.default([]),
  stacks: Selection.default([]),
  volumes: Selection.default([]),
  db: z.boolean().default(false),
});
export type BackupRequest = z.infer<typeof BackupRequest>;

export const RestoreRequest = z.object({
  apps: Selection.default([]),
  stacks: Selection.default([]),
  volumes: Selection.default([]),
  db: z.boolean().default(false),
});
export type RestoreRequest = z.infer<typeof RestoreRequest>;

const Manifest = z.object({
  version: z.literal(1),
  id: z.string(),
  status: z.enum(['running', 'succeeded', 'failed']),
  error: z.string().nullable(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
  createdBy: z.string(),
  includes: z.object({ apps: z.array(z.string()), stacks: z.array(z.string()), volumes: z.array(z.string()), db: z.boolean() }),
  sizeBytes: z.number().nullable(),
});
export type Backup = z.infer<typeof Manifest>;

const ConfigFile = z.object({
  apps: z.array(
    z.object({
      name: z.string(),
      currentRevision: z.number(),
      revisions: z.array(z.object({ revision: z.number(), spec: z.unknown(), created_at: z.string(), created_by: z.string() })),
    }),
  ),
  stacks: z.array(z.object({ name: z.string(), compose: z.string(), envEnc: z.string() })),
});

const ID_RE = /^bk-\d{8}-\d{6}-[0-9a-f]{6}$/;
export const PENDING_DB_RESTORE = 'restore-pending.db';

function backupDir(ctx: Ctx, id: string) {
  if (!ID_RE.test(id)) throw badRequest(`Invalid backup id "${id}"`);
  return path.join(ctx.config.backupsDir, id);
}

function readManifest(dir: string): Backup {
  return Manifest.parse(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')));
}

function writeManifest(dir: string, m: Backup) {
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2));
}

function dirSize(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) total += fs.statSync(path.join(entry.parentPath, entry.name)).size;
  }
  return total;
}

export function listBackups(ctx: Ctx): Backup[] {
  if (!fs.existsSync(ctx.config.backupsDir)) return [];
  return fs
    .readdirSync(ctx.config.backupsDir)
    .filter((d) => ID_RE.test(d) && fs.existsSync(path.join(ctx.config.backupsDir, d, 'manifest.json')))
    .map((d) => readManifest(path.join(ctx.config.backupsDir, d)))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function getBackup(ctx: Ctx, id: string): Backup {
  const dir = backupDir(ctx, id);
  if (!fs.existsSync(path.join(dir, 'manifest.json'))) throw notFound(`Backup "${id}" not found`);
  return readManifest(dir);
}

export function deleteBackup(ctx: Ctx, id: string) {
  const b = getBackup(ctx, id);
  if (b.status === 'running') throw conflict(`Backup "${id}" is still running`);
  fs.rmSync(backupDir(ctx, id), { recursive: true });
}

/** A gzipped tar stream of the backup directory. */
export function downloadBackup(ctx: Ctx, id: string): NodeJS.ReadableStream {
  const b = getBackup(ctx, id);
  if (b.status !== 'succeeded') throw conflict(`Backup "${id}" is ${b.status}; only completed backups can be downloaded`);
  return tarCreate({ gzip: true, cwd: ctx.config.backupsDir }, [id]) as unknown as NodeJS.ReadableStream;
}

// --- helper containers for volume data -------------------------------------------

export async function ensureHelperImage(ctx: Ctx) {
  if (!(await imageExists(ctx, ctx.config.helperImage))) await pullImage(ctx, ctx.config.helperImage);
}

async function withHelper<T>(ctx: Ctx, volume: string, readOnly: boolean, cmd: string[], fn: (id: string) => Promise<T>): Promise<T> {
  await ensureHelperImage(ctx);
  const c = await ctx.host.docker.createContainer({
    Image: ctx.config.helperImage,
    Cmd: cmd,
    Labels: { 'dockfu.helper': 'true' },
    HostConfig: { Mounts: [{ Type: 'volume', Source: volume, Target: '/volume', ReadOnly: readOnly }] },
  });
  try {
    return await fn(c.id);
  } finally {
    await c.remove({ force: true });
  }
}

async function backupVolume(ctx: Ctx, volume: string, file: string) {
  await withHelper(ctx, volume, true, ['true'], async (id) => {
    const stream = await ctx.host.docker.getContainer(id).getArchive({ path: '/volume' });
    await pipeline(stream, fs.createWriteStream(file));
  });
}

async function restoreVolume(ctx: Ctx, volume: string, file: string) {
  const exists = await ctx.host.docker.listVolumes({ filters: { name: [volume] } });
  if (!(exists.Volumes ?? []).some((v) => v.Name === volume)) await ctx.host.docker.createVolume({ Name: volume });
  // Empty the volume, then copy the archive into it.
  await withHelper(ctx, volume, false, ['sh', '-c', 'find /volume -mindepth 1 -delete'], async (id) => {
    const c = ctx.host.docker.getContainer(id);
    await c.start();
    const res = (await c.wait()) as { StatusCode: number };
    if (res.StatusCode !== 0) throw new Error(`Clearing volume "${volume}" failed with exit code ${res.StatusCode}`);
  });
  await withHelper(ctx, volume, false, ['true'], async (id) => {
    await ctx.host.docker.getContainer(id).putArchive(fs.createReadStream(file), { path: '/' });
  });
}

// --- create -----------------------------------------------------------------------

async function resolveSelection(ctx: Ctx, req: BackupRequest) {
  const allApps = (ctx.db.prepare('SELECT name FROM apps ORDER BY name').all() as { name: string }[]).map((r) => r.name);
  const allStacks = (ctx.db.prepare('SELECT name FROM stacks ORDER BY name').all() as { name: string }[]).map((r) => r.name);
  const apps = req.apps === 'all' ? allApps : req.apps;
  const stacks = req.stacks === 'all' ? allStacks : req.stacks;
  for (const a of apps) if (!allApps.includes(a)) throw notFound(`App "${a}" not found`);
  for (const s of stacks) if (!allStacks.includes(s)) throw notFound(`Stack "${s}" not found`);
  let volumes: string[];
  if (req.volumes === 'all') {
    volumes = ((await ctx.host.docker.listVolumes()).Volumes ?? []).map((v) => v.Name).sort();
  } else {
    volumes = req.volumes;
    for (const v of volumes) await assertVolumeExists(ctx, v);
  }
  if (apps.length + stacks.length + volumes.length === 0 && !req.db) throw badRequest('Backup must include at least one app, stack, volume or the database');
  return { apps, stacks, volumes, db: req.db };
}

export async function createBackup(ctx: Ctx, req: BackupRequest, by: Principal): Promise<{ backup: Backup; done: Promise<void> }> {
  const includes = await resolveSelection(ctx, req);
  const ts = new Date();
  const stamp = ts.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const id = `bk-${stamp}-${randomBytes(3).toString('hex')}`;
  const dir = backupDir(ctx, id);
  fs.mkdirSync(path.join(dir, 'volumes'), { recursive: true });
  const manifest: Backup = {
    version: 1,
    id,
    status: 'running',
    error: null,
    createdAt: ts.toISOString(),
    finishedAt: null,
    createdBy: principalLabel(by),
    includes,
    sizeBytes: null,
  };
  writeManifest(dir, manifest);

  const done = (async () => {
    try {
      const config = {
        apps: includes.apps.map((a) => exportApp(ctx, a)),
        stacks: includes.stacks.map((s) => exportStack(ctx, s)),
      };
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config, null, 2));
      for (const v of includes.volumes) await backupVolume(ctx, v, path.join(dir, 'volumes', `${v}.tar`));
      if (includes.db) await ctx.db.backup(path.join(dir, 'dockfu.db'));
      writeManifest(dir, { ...manifest, status: 'succeeded', finishedAt: now(), sizeBytes: dirSize(dir) });
    } catch (err) {
      ctx.log.error({ err, backupId: id }, 'backup failed');
      writeManifest(dir, { ...manifest, status: 'failed', finishedAt: now(), error: err instanceof Error ? err.message : String(err) });
    }
  })();
  return { backup: manifest, done };
}

// --- restore ----------------------------------------------------------------------

export type RestoreResult = {
  apps: { name: string; result: string }[];
  stacks: { name: string; result: string }[];
  volumes: string[];
  db: boolean;
  notes: string[];
};

function pick(selection: 'all' | string[], available: string[], kind: string): string[] {
  if (selection === 'all') return available;
  for (const s of selection) if (!available.includes(s)) throw notFound(`Backup does not contain ${kind} "${s}"`);
  return selection;
}

/**
 * Restores parts of a backup. Apps/stacks get a new revision (not deployed automatically).
 * Volumes are overwritten and must not be in use by a running container.
 * The database is staged and swapped in on the next DockFu start.
 */
export async function restoreBackup(ctx: Ctx, id: string, req: RestoreRequest, by: Principal): Promise<RestoreResult> {
  const b = getBackup(ctx, id);
  if (b.status !== 'succeeded') throw conflict(`Backup "${id}" is ${b.status}; only completed backups can be restored`);
  const dir = backupDir(ctx, id);
  const config = ConfigFile.parse(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')));
  const apps = pick(req.apps, config.apps.map((a) => a.name), 'app');
  const stacks = pick(req.stacks, config.stacks.map((s) => s.name), 'stack');
  const volumes = pick(req.volumes, b.includes.volumes, 'volume');
  if (req.db && !b.includes.db) throw notFound('Backup does not contain the DockFu database');
  if (apps.length + stacks.length + volumes.length === 0 && !req.db) throw badRequest('Select at least one thing to restore');

  for (const v of volumes) {
    const users = await runningUsersOfVolume(ctx, v);
    if (users.length) throw conflict(`Volume "${v}" is in use by running containers (${users.join(', ')}); stop them first`);
  }

  const label = `${principalLabel(by)} (restore ${id})`;
  const result: RestoreResult = { apps: [], stacks: [], volumes: [], db: false, notes: [] };
  for (const name of apps) {
    const a = config.apps.find((x) => x.name === name);
    if (!a) throw new Error(`App "${name}" vanished from backup config`);
    const rev = a.revisions.find((r) => r.revision === a.currentRevision);
    if (!rev) throw new Error(`Backup of app "${name}" lacks its current revision ${a.currentRevision}`);
    result.apps.push({ name, result: importAppSpec(ctx, name, rev.spec, label) });
  }
  for (const name of stacks) {
    const s = config.stacks.find((x) => x.name === name);
    if (!s) throw new Error(`Stack "${name}" vanished from backup config`);
    result.stacks.push({ name, result: importStack(ctx, name, s.compose, s.envEnc, label) });
  }
  for (const v of volumes) {
    await restoreVolume(ctx, v, path.join(dir, 'volumes', `${v}.tar`));
    result.volumes.push(v);
  }
  if (req.db) {
    fs.copyFileSync(path.join(dir, 'dockfu.db'), path.join(ctx.config.dataDir, PENDING_DB_RESTORE));
    result.db = true;
    result.notes.push('Database restore is staged: restart the DockFu container to complete it.');
  }
  if (apps.length || stacks.length) result.notes.push('Restored apps and stacks are not redeployed automatically; deploy them to apply.');
  return result;
}

/** Called at startup before the DB is opened: swaps in a staged database restore. */
export function applyPendingDbRestore(dataDir: string, dbPath: string): string | null {
  const pending = path.join(dataDir, PENDING_DB_RESTORE);
  if (!fs.existsSync(pending)) return null;
  const keep = `${dbPath}.before-restore-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  if (fs.existsSync(dbPath)) fs.renameSync(dbPath, keep);
  for (const ext of ['-wal', '-shm']) if (fs.existsSync(dbPath + ext)) fs.rmSync(dbPath + ext);
  fs.renameSync(pending, dbPath);
  return keep;
}

/** Marks backups left running by a previous process as failed. Called at startup. */
export function failInterruptedBackups(ctx: Ctx): number {
  let n = 0;
  for (const b of listBackups(ctx)) {
    if (b.status !== 'running') continue;
    writeManifest(backupDir(ctx, b.id), { ...b, status: 'failed', finishedAt: now(), error: 'DockFu restarted while this backup was running' });
    n++;
  }
  return n;
}
