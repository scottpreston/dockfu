import type { Ctx } from '../context.js';
import { isDockerNotFound } from '../docker/client.js';
import { conflict, notFound } from '../errors.js';

export type VolumeSummary = {
  name: string;
  driver: string;
  mountpoint: string;
  createdAt: string | null;
  labels: Record<string, string>;
  usedBy: string[];
};

export async function listVolumes(ctx: Ctx): Promise<VolumeSummary[]> {
  const [vols, containers] = await Promise.all([
    ctx.host.docker.listVolumes(),
    ctx.host.docker.listContainers({ all: true }),
  ]);
  const usage = new Map<string, string[]>();
  for (const c of containers) {
    for (const m of c.Mounts) {
      if (m.Type !== 'volume' || !m.Name) continue;
      const list = usage.get(m.Name) ?? [];
      list.push((c.Names[0] ?? c.Id).replace(/^\//, ''));
      usage.set(m.Name, list);
    }
  }
  return (vols.Volumes ?? [])
    .map((v) => ({
      name: v.Name,
      driver: v.Driver,
      mountpoint: v.Mountpoint,
      createdAt: (v as { CreatedAt?: string }).CreatedAt ?? null,
      labels: v.Labels ?? {},
      usedBy: usage.get(v.Name) ?? [],
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function assertVolumeExists(ctx: Ctx, name: string) {
  try {
    await ctx.host.docker.getVolume(name).inspect();
  } catch (err) {
    if (isDockerNotFound(err)) throw notFound(`Volume "${name}" not found`);
    throw err;
  }
}

export async function createVolume(ctx: Ctx, input: { name: string; driver: string; labels: Record<string, string> }) {
  const existing = (await ctx.host.docker.listVolumes({ filters: { name: [input.name] } })).Volumes ?? [];
  if (existing.some((v) => v.Name === input.name)) throw conflict(`Volume "${input.name}" already exists`);
  return ctx.host.docker.createVolume({ Name: input.name, Driver: input.driver, Labels: input.labels });
}

export async function removeVolume(ctx: Ctx, name: string, force: boolean) {
  await assertVolumeExists(ctx, name);
  await ctx.host.docker.getVolume(name).remove({ force });
}

/** Names of running containers that mount the volume. */
export async function runningUsersOfVolume(ctx: Ctx, name: string): Promise<string[]> {
  const list = await ctx.host.docker.listContainers({ filters: { volume: [name], status: ['running'] } });
  return list.map((c) => (c.Names[0] ?? c.Id).replace(/^\//, ''));
}
