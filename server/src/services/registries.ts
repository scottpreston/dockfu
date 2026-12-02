import type { Ctx } from '../context.js';
import { now } from '../db/index.js';
import { conflict, notFound } from '../errors.js';

export type Registry = { id: number; name: string; server: string; username: string; createdAt: string };
type Row = { id: number; name: string; server: string; username: string; password_enc: string; created_at: string };

export type AuthConfig = { username: string; password: string; serveraddress: string };

const toRegistry = (r: Row): Registry => ({ id: r.id, name: r.name, server: r.server, username: r.username, createdAt: r.created_at });

/** "https://ghcr.io/" -> "ghcr.io"; Docker Hub aliases -> "docker.io". */
export function normalizeServer(server: string): string {
  const s = server.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
  if (s === 'index.docker.io' || s === 'registry-1.docker.io' || s === 'hub.docker.com') return 'docker.io';
  return s;
}

/** Registry host of an image reference ("ghcr.io/me/app:1" -> "ghcr.io", "nginx" -> "docker.io"). */
export function registryHostOf(imageRef: string): string {
  const [first, ...rest] = imageRef.split('/');
  if (first && rest.length > 0 && (first.includes('.') || first.includes(':') || first === 'localhost')) {
    return normalizeServer(first);
  }
  return 'docker.io';
}

export function listRegistries(ctx: Ctx): Registry[] {
  return (ctx.db.prepare('SELECT * FROM registries ORDER BY name').all() as Row[]).map(toRegistry);
}

export function createRegistry(ctx: Ctx, input: { name: string; server: string; username: string; password: string }): Registry {
  const server = normalizeServer(input.server);
  const dup = ctx.db.prepare('SELECT name FROM registries WHERE name = ? OR server = ?').get(input.name, server) as { name: string } | undefined;
  if (dup) throw conflict(`Registry "${dup.name}" already uses that name or server`);
  const info = ctx.db
    .prepare('INSERT INTO registries (name, server, username, password_enc, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(input.name, server, input.username, ctx.cipher.encrypt(input.password), now());
  return toRegistry(ctx.db.prepare('SELECT * FROM registries WHERE id = ?').get(info.lastInsertRowid) as Row);
}

export function deleteRegistry(ctx: Ctx, id: number) {
  const info = ctx.db.prepare('DELETE FROM registries WHERE id = ?').run(id);
  if (info.changes === 0) throw notFound(`Registry ${id} not found`);
}

function toAuth(ctx: Ctx, row: Row): AuthConfig {
  return {
    username: row.username,
    password: ctx.cipher.decrypt(row.password_enc),
    serveraddress: row.server === 'docker.io' ? 'https://index.docker.io/v1/' : row.server,
  };
}

/**
 * Credentials for pulling `imageRef`. With `registryName`, that registry must exist.
 * Without it, the registry is matched by the image's host; undefined means an anonymous pull.
 */
export function authFor(ctx: Ctx, imageRef: string, registryName?: string): AuthConfig | undefined {
  if (registryName) {
    const row = ctx.db.prepare('SELECT * FROM registries WHERE name = ?').get(registryName) as Row | undefined;
    if (!row) throw notFound(`Registry "${registryName}" not found`);
    return toAuth(ctx, row);
  }
  const row = ctx.db.prepare('SELECT * FROM registries WHERE server = ?').get(registryHostOf(imageRef)) as Row | undefined;
  return row ? toAuth(ctx, row) : undefined;
}
