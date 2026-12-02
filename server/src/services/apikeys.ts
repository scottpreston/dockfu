import type { Ctx } from '../context.js';
import { randomToken, sha256 } from '../crypto.js';
import { now } from '../db/index.js';
import { conflict, notFound, unauthorized } from '../errors.js';

export type ApiKeyScope = 'read' | 'write';

type Row = {
  id: number;
  name: string;
  prefix: string;
  scope: ApiKeyScope;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

export type ApiKey = {
  id: number;
  name: string;
  prefix: string;
  scope: ApiKeyScope;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

const toApiKey = (r: Row): ApiKey => ({
  id: r.id,
  name: r.name,
  prefix: r.prefix,
  scope: r.scope,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
  revokedAt: r.revoked_at,
});

const COLS = 'id, name, prefix, scope, created_at, last_used_at, revoked_at';

function generate() {
  const key = `dfk_${randomToken(32)}`;
  return { key, prefix: key.slice(0, 12), hash: sha256(key) };
}

export function listApiKeys(ctx: Ctx): ApiKey[] {
  return (ctx.db.prepare(`SELECT ${COLS} FROM api_keys ORDER BY id`).all() as Row[]).map(toApiKey);
}

function getRow(ctx: Ctx, id: number): Row {
  const row = ctx.db.prepare(`SELECT ${COLS} FROM api_keys WHERE id = ?`).get(id) as Row | undefined;
  if (!row) throw notFound(`API key ${id} not found`);
  return row;
}

/** Creates a key. The plaintext key is returned once and never stored. */
export function createApiKey(ctx: Ctx, name: string, scope: ApiKeyScope): { key: string; apiKey: ApiKey } {
  const exists = ctx.db.prepare('SELECT 1 FROM api_keys WHERE name = ?').get(name);
  if (exists) throw conflict(`An API key named "${name}" already exists`);
  const g = generate();
  const info = ctx.db
    .prepare('INSERT INTO api_keys (name, prefix, key_hash, scope, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(name, g.prefix, g.hash, scope, now());
  return { key: g.key, apiKey: toApiKey(getRow(ctx, Number(info.lastInsertRowid))) };
}

/** Replaces the secret of an existing key (and un-revokes it); the old key stops working immediately. */
export function regenerateApiKey(ctx: Ctx, id: number): { key: string; apiKey: ApiKey } {
  getRow(ctx, id);
  const g = generate();
  ctx.db.prepare('UPDATE api_keys SET prefix = ?, key_hash = ?, revoked_at = NULL, last_used_at = NULL WHERE id = ?').run(g.prefix, g.hash, id);
  return { key: g.key, apiKey: toApiKey(getRow(ctx, id)) };
}

export function revokeApiKey(ctx: Ctx, id: number): ApiKey {
  const row = getRow(ctx, id);
  if (row.revoked_at) throw conflict(`API key "${row.name}" is already revoked`);
  ctx.db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').run(now(), id);
  return toApiKey(getRow(ctx, id));
}

export function authenticateApiKey(ctx: Ctx, rawKey: string): ApiKey {
  const row = ctx.db.prepare(`SELECT ${COLS} FROM api_keys WHERE key_hash = ?`).get(sha256(rawKey)) as Row | undefined;
  if (!row) throw unauthorized('Invalid API key');
  if (row.revoked_at) throw unauthorized('API key has been revoked');
  ctx.db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(now(), row.id);
  return toApiKey(row);
}
