import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Ctx } from '../context.js';
import { hashPassword, randomToken, sha256, verifyPassword } from '../crypto.js';
import { now } from '../db/index.js';
import { conflict, forbidden, unauthorized } from '../errors.js';

type AdminRow = { username: string; password_hash: string };

export function isSetup(ctx: Ctx): boolean {
  return ctx.db.prepare('SELECT 1 FROM admin_user WHERE id = 1').get() !== undefined;
}

/**
 * One-time token required to create the admin user, so whoever first reaches a fresh install
 * can't claim it. Derived from DOCKFU_SECRET_KEY (stable across restarts) and printed in the
 * DockFu log at startup while no admin exists.
 */
export function setupToken(ctx: Ctx): string {
  return createHmac('sha256', ctx.config.secretKey).update('dockfu-admin-setup').digest('base64url').slice(0, 24);
}

export async function setupAdmin(ctx: Ctx, username: string, password: string, token: string) {
  if (isSetup(ctx)) throw conflict('Admin user already exists');
  const expected = Buffer.from(setupToken(ctx));
  const given = Buffer.from(token);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw forbidden('Invalid setup token; it is printed in the DockFu log (docker logs dockfu)');
  }
  const hash = await hashPassword(password);
  ctx.db
    .prepare('INSERT INTO admin_user (id, username, password_hash, created_at) VALUES (1, ?, ?, ?)')
    .run(username, hash, now());
}

function getAdmin(ctx: Ctx): AdminRow {
  const row = ctx.db.prepare('SELECT username, password_hash FROM admin_user WHERE id = 1').get() as AdminRow | undefined;
  if (!row) throw unauthorized('DockFu has not been set up yet');
  return row;
}

/** Returns a new session token (only its hash is stored). */
export async function login(ctx: Ctx, username: string, password: string): Promise<{ token: string; expiresAt: string }> {
  const admin = getAdmin(ctx);
  // Always run the password check so response time doesn't reveal whether the username was right.
  const passwordOk = await verifyPassword(password, admin.password_hash);
  if (!passwordOk || admin.username !== username) throw unauthorized('Invalid username or password');
  const token = randomToken();
  const expiresAt = new Date(Date.now() + ctx.config.sessionDays * 86_400_000).toISOString();
  ctx.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now());
  ctx.db.prepare('INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)').run(sha256(token), now(), expiresAt);
  return { token, expiresAt };
}

/** True when the token belongs to an unexpired session. */
export function sessionIsValid(ctx: Ctx, token: string): boolean {
  const row = ctx.db.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').get(sha256(token)) as
    | { expires_at: string }
    | undefined;
  return row !== undefined && row.expires_at >= now();
}

export function validateSession(ctx: Ctx, token: string): void {
  const row = ctx.db.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').get(sha256(token)) as
    | { expires_at: string }
    | undefined;
  if (!row) throw unauthorized('Session is invalid; please log in again');
  if (row.expires_at < now()) throw unauthorized('Session expired; please log in again');
}

export function logout(ctx: Ctx, token: string) {
  ctx.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export async function changePassword(ctx: Ctx, currentPassword: string, newPassword: string) {
  const admin = getAdmin(ctx);
  if (!(await verifyPassword(currentPassword, admin.password_hash))) throw unauthorized('Current password is incorrect');
  const hash = await hashPassword(newPassword);
  ctx.db.transaction(() => {
    ctx.db.prepare('UPDATE admin_user SET password_hash = ? WHERE id = 1').run(hash);
    ctx.db.prepare('DELETE FROM sessions').run();
  })();
}

export function adminUsername(ctx: Ctx): string {
  return getAdmin(ctx).username;
}
