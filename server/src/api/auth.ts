import '@fastify/cookie';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Ctx, Principal } from '../context.js';
import { forbidden, unauthorized } from '../errors.js';
import { authenticateApiKey } from '../services/apikeys.js';
import { validateSession } from '../services/auth.js';

export const SESSION_COOKIE = 'dockfu_session';
export const CSRF_HEADER = 'x-dockfu-client';

/** public: no auth · read: any key/session · write: write keys or admin · admin: admin session only */
export type AuthLevel = 'public' | 'read' | 'write' | 'admin';

declare module 'fastify' {
  interface FastifyRequest {
    principal: Principal;
  }
  interface FastifyContextConfig {
    auth?: AuthLevel;
  }
}

function extractApiKey(req: FastifyRequest): string | null {
  const header = req.headers['x-api-key'];
  if (typeof header === 'string' && header.length > 0) return header;
  const authz = req.headers.authorization;
  if (typeof authz === 'string' && authz.startsWith('Bearer ')) return authz.slice(7).trim();
  return null;
}

export function authenticate(ctx: Ctx, req: FastifyRequest, via: 'api' | 'mcp'): Principal {
  const key = extractApiKey(req);
  if (key) {
    const k = authenticateApiKey(ctx, key);
    return { kind: 'apikey', via, keyId: k.id, name: k.name, scope: k.scope };
  }
  const session = req.cookies[SESSION_COOKIE];
  if (via === 'api' && session) {
    validateSession(ctx, session);
    const safe = req.method === 'GET' || req.method === 'HEAD';
    if (!safe && req.headers[CSRF_HEADER] !== 'web') throw forbidden(`Missing ${CSRF_HEADER} header`);
    return { kind: 'admin', via: 'ui' };
  }
  throw unauthorized('Provide an API key in the X-API-Key header');
}

export function authorize(p: Principal, level: Exclude<AuthLevel, 'public'>) {
  if (p.kind === 'admin') return;
  if (level === 'admin') throw forbidden('This action requires the admin user (API keys cannot perform it)');
  if (level === 'write' && p.scope !== 'write') throw forbidden(`API key "${p.name}" is read-only`);
}

/** True when the principal may perform write actions (used to decide what read-only callers see). */
export function canWrite(p: Principal): boolean {
  return p.kind === 'admin' || p.scope === 'write';
}

export function registerAuth(ctx: Ctx, app: FastifyInstance) {
  app.decorateRequest('principal', null as never);
  app.addHook('preHandler', async (req) => {
    // Decide by the route pattern that matched, never by the raw URL: the router decodes
    // percent-escapes (/%61pi/... matches /api/...) while req.url keeps them.
    const route = req.routeOptions.url;
    // No route matched (404 / SPA fallback), or a non-API route: the web UI files and /mcp,
    // which authenticates every request itself.
    if (route === undefined || !route.startsWith('/api/')) return;
    const level = req.routeOptions.config.auth ?? (req.method === 'GET' || req.method === 'HEAD' ? 'read' : 'write');
    if (level === 'public') return;
    req.principal = authenticate(ctx, req, 'api');
    authorize(req.principal, level);
  });
}
