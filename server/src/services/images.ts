import type { Ctx } from '../context.js';
import { followProgress, isDockerNotFound, type ProgressEvent } from '../docker/client.js';
import { notFound } from '../errors.js';
import { authFor } from './registries.js';

export type ImageSummary = {
  id: string;
  tags: string[];
  digests: string[];
  sizeBytes: number;
  createdAt: string;
  containers: number;
};

export async function listImages(ctx: Ctx): Promise<ImageSummary[]> {
  const images = await ctx.host.docker.listImages({ all: false });
  return images.map((i) => ({
    id: i.Id,
    tags: (i.RepoTags ?? []).filter((t) => t !== '<none>:<none>'),
    digests: (i.RepoDigests ?? []).filter((d) => d !== '<none>@<none>'),
    sizeBytes: i.Size,
    createdAt: new Date(i.Created * 1000).toISOString(),
    containers: i.Containers,
  }));
}

/** Adds ":latest" when the reference has neither tag nor digest. */
export function withDefaultTag(ref: string): string {
  if (ref.includes('@')) return ref;
  const lastSlash = ref.lastIndexOf('/');
  return ref.slice(lastSlash + 1).includes(':') ? ref : `${ref}:latest`;
}

export async function pullImage(
  ctx: Ctx,
  ref: string,
  opts: { registry?: string; onLine?: (line: string) => void } = {},
): Promise<{ ref: string; id: string }> {
  const full = withDefaultTag(ref);
  const authconfig = authFor(ctx, full, opts.registry);
  const stream = await ctx.host.docker.pull(full, authconfig ? { authconfig } : {});
  const seen = new Set<string>();
  await followProgress(ctx.host.docker, stream, (e: ProgressEvent) => {
    if (!opts.onLine || !e.status) return;
    // Skip noisy per-layer progress bars; report each distinct status once per layer.
    const key = `${e.id ?? ''}:${e.status}`;
    if (e.progress || seen.has(key)) return;
    seen.add(key);
    opts.onLine(e.id ? `${e.id}: ${e.status}` : e.status);
  });
  const info = await ctx.host.docker.getImage(full).inspect();
  return { ref: full, id: info.Id };
}

export async function removeImage(ctx: Ctx, id: string, force: boolean) {
  try {
    return await ctx.host.docker.getImage(id).remove({ force });
  } catch (err) {
    if (isDockerNotFound(err)) throw notFound(`Image "${id}" not found`);
    throw err;
  }
}

export async function pruneImages(ctx: Ctx, all: boolean) {
  const res = await ctx.host.docker.pruneImages({ filters: { dangling: [all ? 'false' : 'true'] } });
  return { deleted: (res.ImagesDeleted ?? []).length, spaceReclaimedBytes: res.SpaceReclaimed };
}

export async function imageExists(ctx: Ctx, ref: string): Promise<boolean> {
  try {
    await ctx.host.docker.getImage(ref).inspect();
    return true;
  } catch (err) {
    if (isDockerNotFound(err)) return false;
    throw err;
  }
}
