import type { Ctx } from '../context.js';
import { isDockerNotFound } from '../docker/client.js';
import { conflict, forbidden, notFound } from '../errors.js';

export type NetworkSummary = {
  id: string;
  name: string;
  driver: string;
  scope: string;
  internal: boolean;
  subnets: string[];
  createdAt: string;
  labels: Record<string, string>;
};

const BUILTIN = new Set(['bridge', 'host', 'none']);

export async function listNetworks(ctx: Ctx): Promise<NetworkSummary[]> {
  const nets = await ctx.host.docker.listNetworks();
  return nets
    .map((n) => ({
      id: n.Id,
      name: n.Name,
      driver: n.Driver,
      scope: n.Scope,
      internal: n.Internal,
      subnets: (n.IPAM?.Config ?? []).map((c) => c.Subnet).filter((s): s is string => typeof s === 'string'),
      createdAt: n.Created,
      labels: n.Labels ?? {},
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function createNetwork(ctx: Ctx, input: { name: string; driver: string; internal: boolean; labels: Record<string, string> }) {
  const existing = await ctx.host.docker.listNetworks({ filters: { name: [input.name] } });
  if (existing.some((n) => n.Name === input.name)) throw conflict(`Network "${input.name}" already exists`);
  const net = await ctx.host.docker.createNetwork({
    Name: input.name,
    Driver: input.driver,
    Internal: input.internal,
    Labels: input.labels,
  });
  return { id: net.id };
}

export async function removeNetwork(ctx: Ctx, idOrName: string) {
  if (BUILTIN.has(idOrName)) throw forbidden(`"${idOrName}" is a built-in Docker network`);
  try {
    await ctx.host.docker.getNetwork(idOrName).remove();
  } catch (err) {
    if (isDockerNotFound(err)) throw notFound(`Network "${idOrName}" not found`);
    throw err;
  }
}
