import type Docker from 'dockerode';
import type { Ctx } from '../context.js';
import { demuxLogBuffer, isDockerNotFound } from '../docker/client.js';
import { forbidden, notFound } from '../errors.js';

export type ContainerSummary = {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  health: 'healthy' | 'unhealthy' | 'starting' | null;
  createdAt: string;
  ports: { privatePort: number; publicPort: number | null; ip: string | null; type: string }[];
  labels: Record<string, string>;
  app: string | null;
  stack: string | null;
  isSelf: boolean;
};

function healthFromStatus(status: string): ContainerSummary['health'] {
  if (status.includes('(healthy)')) return 'healthy';
  if (status.includes('(unhealthy)')) return 'unhealthy';
  if (status.includes('(health: starting)')) return 'starting';
  return null;
}

function containerName(names: string[]): string {
  const first = names[0];
  if (!first) throw new Error('Docker returned a container without a name');
  return first.replace(/^\//, '');
}

export async function listContainers(ctx: Ctx): Promise<ContainerSummary[]> {
  const list = await ctx.host.docker.listContainers({ all: true });
  return list
    .map((c) => ({
      id: c.Id,
      name: containerName(c.Names),
      image: c.Image,
      state: c.State,
      status: c.Status,
      health: healthFromStatus(c.Status),
      createdAt: new Date(c.Created * 1000).toISOString(),
      ports: c.Ports.map((p) => ({
        privatePort: p.PrivatePort,
        publicPort: p.PublicPort ?? null,
        ip: p.IP ?? null,
        type: p.Type,
      })),
      labels: c.Labels,
      app: c.Labels['dockfu.app'] ?? null,
      stack: c.Labels['com.docker.compose.project'] ?? null,
      isSelf: c.Id === ctx.host.selfContainerId,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export const REDACTED = '<redacted>';

/**
 * Inspect output with environment values hidden, for read-only callers. Env holds decrypted
 * secrets (and DOCKFU_SECRET_KEY on DockFu's own container). Docker reports Env as null when a
 * container has none; that is kept as is.
 */
export function redactInspectEnv(info: Docker.ContainerInspectInfo): Docker.ContainerInspectInfo {
  const env = info.Config.Env as string[] | null;
  if (env === null) return info;
  const redacted = env.map((kv) => {
    const eq = kv.indexOf('=');
    return eq === -1 ? kv : `${kv.slice(0, eq)}=${REDACTED}`;
  });
  return { ...info, Config: { ...info.Config, Env: redacted } };
}

export async function inspectContainer(ctx: Ctx, idOrName: string): Promise<Docker.ContainerInspectInfo> {
  try {
    return await ctx.host.docker.getContainer(idOrName).inspect();
  } catch (err) {
    if (isDockerNotFound(err)) throw notFound(`Container "${idOrName}" not found`);
    throw err;
  }
}

/** Returns the container's inspect info, or null when no container has this name (an expected state). */
export async function findContainer(ctx: Ctx, name: string): Promise<Docker.ContainerInspectInfo | null> {
  try {
    return await ctx.host.docker.getContainer(name).inspect();
  } catch (err) {
    if (isDockerNotFound(err)) return null;
    throw err;
  }
}

export function assertNotSelf(ctx: Ctx, containerId: string, action: string) {
  if (ctx.host.selfContainerId && containerId === ctx.host.selfContainerId) {
    throw forbidden(`Refusing to ${action} the DockFu container itself`);
  }
}

export type ContainerAction = 'start' | 'stop' | 'restart';

export async function containerAction(ctx: Ctx, idOrName: string, action: ContainerAction) {
  const info = await inspectContainer(ctx, idOrName);
  if (action === 'stop') assertNotSelf(ctx, info.Id, action);
  const c = ctx.host.docker.getContainer(info.Id);
  if (action === 'start') await c.start();
  else if (action === 'stop') await c.stop();
  else await c.restart();
  return inspectContainer(ctx, info.Id);
}

export async function removeContainer(ctx: Ctx, idOrName: string, force: boolean) {
  const info = await inspectContainer(ctx, idOrName);
  assertNotSelf(ctx, info.Id, 'remove');
  await ctx.host.docker.getContainer(info.Id).remove({ force });
}

export async function containerLogs(
  ctx: Ctx,
  idOrName: string,
  opts: { tail: number; timestamps: boolean; since?: number },
): Promise<string> {
  const info = await inspectContainer(ctx, idOrName);
  const buf = (await ctx.host.docker.getContainer(info.Id).logs({
    stdout: true,
    stderr: true,
    tail: opts.tail,
    timestamps: opts.timestamps,
    since: opts.since,
    follow: false,
  })) as unknown as Buffer;
  return demuxLogBuffer(buf, info.Config.Tty);
}

/** Streams log text chunks until the returned stop function is called or the container stops. */
export async function followContainerLogs(
  ctx: Ctx,
  idOrName: string,
  opts: { tail: number; timestamps: boolean },
  onText: (text: string) => void,
  onEnd: () => void,
): Promise<() => void> {
  const info = await inspectContainer(ctx, idOrName);
  const stream = (await ctx.host.docker.getContainer(info.Id).logs({
    stdout: true,
    stderr: true,
    tail: opts.tail,
    timestamps: opts.timestamps,
    follow: true,
  })) as NodeJS.ReadableStream & { destroy: () => void };

  if (info.Config.Tty) {
    stream.on('data', (chunk: Buffer) => onText(chunk.toString('utf8')));
  } else {
    let pending = Buffer.alloc(0);
    stream.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      let offset = 0;
      while (pending.length - offset >= 8) {
        const size = pending.readUInt32BE(offset + 4);
        if (pending.length - offset < 8 + size) break;
        onText(pending.subarray(offset + 8, offset + 8 + size).toString('utf8'));
        offset += 8 + size;
      }
      pending = pending.subarray(offset);
    });
  }
  stream.on('end', onEnd);
  stream.on('error', onEnd);
  return () => stream.destroy();
}

export type ContainerStats = {
  cpuPercent: number;
  memoryUsageBytes: number;
  memoryLimitBytes: number;
  memoryPercent: number;
  networkRxBytes: number;
  networkTxBytes: number;
  blockReadBytes: number;
  blockWriteBytes: number;
  pids: number;
};

type RawStats = {
  cpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number; online_cpus?: number };
  precpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number };
  memory_stats: { usage?: number; limit?: number; stats?: { inactive_file?: number; cache?: number } };
  networks?: Record<string, { rx_bytes: number; tx_bytes: number }>;
  blkio_stats?: { io_service_bytes_recursive?: { op: string; value: number }[] | null };
  pids_stats?: { current?: number };
};

export function computeStats(s: RawStats): ContainerStats {
  const cpuDelta = s.cpu_stats.cpu_usage.total_usage - s.precpu_stats.cpu_usage.total_usage;
  const sysDelta = (s.cpu_stats.system_cpu_usage ?? 0) - (s.precpu_stats.system_cpu_usage ?? 0);
  const cpus = s.cpu_stats.online_cpus ?? 1;
  const cpuPercent = sysDelta > 0 && cpuDelta > 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0;
  const cache = s.memory_stats.stats?.inactive_file ?? s.memory_stats.stats?.cache ?? 0;
  const memUsage = Math.max((s.memory_stats.usage ?? 0) - cache, 0);
  const memLimit = s.memory_stats.limit ?? 0;
  let rx = 0;
  let tx = 0;
  for (const n of Object.values(s.networks ?? {})) {
    rx += n.rx_bytes;
    tx += n.tx_bytes;
  }
  let read = 0;
  let write = 0;
  for (const e of s.blkio_stats?.io_service_bytes_recursive ?? []) {
    if (e.op.toLowerCase() === 'read') read += e.value;
    if (e.op.toLowerCase() === 'write') write += e.value;
  }
  return {
    cpuPercent: Math.round(cpuPercent * 100) / 100,
    memoryUsageBytes: memUsage,
    memoryLimitBytes: memLimit,
    memoryPercent: memLimit > 0 ? Math.round((memUsage / memLimit) * 10000) / 100 : 0,
    networkRxBytes: rx,
    networkTxBytes: tx,
    blockReadBytes: read,
    blockWriteBytes: write,
    pids: s.pids_stats?.current ?? 0,
  };
}

export async function containerStats(ctx: Ctx, idOrName: string): Promise<ContainerStats> {
  const info = await inspectContainer(ctx, idOrName);
  if (!info.State.Running) throw notFound(`Container "${idOrName}" is not running; no stats available`);
  const raw = (await ctx.host.docker.getContainer(info.Id).stats({ stream: false })) as unknown as RawStats;
  return computeStats(raw);
}
