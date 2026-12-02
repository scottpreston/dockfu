import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { SESSION_COOKIE } from '../auth.js';
import type { FastifyReply } from 'fastify';
import { adminUsername, changePassword, isSetup, login, logout, sessionIsValid, setupAdmin } from '../../services/auth.js';
import type { ZApp } from '../util.js';

const Credentials = z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(256) });

export function systemRoutes(app: ZApp, ctx: Ctx, version: string) {
  const setCookie = (reply: FastifyReply, token: string, expiresAt: string) =>
    reply.setCookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: ctx.config.secureCookies,
      path: '/',
      expires: new Date(expiresAt),
    });

  app.get('/api/health', { config: { auth: 'public' }, schema: { tags: ['system'] } }, async () => {
    await ctx.host.docker.ping();
    return { status: 'ok', version };
  });

  app.get('/api/auth/status', { config: { auth: 'public' }, schema: { tags: ['auth'] } }, async (req) => {
    const setup = isSetup(ctx);
    const token = req.cookies[SESSION_COOKIE];
    const loggedIn = setup && token !== undefined && sessionIsValid(ctx, token);
    return { setup, loggedIn, username: setup && loggedIn ? adminUsername(ctx) : null, version };
  });

  app.post(
    '/api/auth/setup',
    {
      config: { auth: 'public', rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: { tags: ['auth'], body: Credentials.extend({ setupToken: z.string().min(1).max(64) }) },
    },
    async (req, reply) => {
      await setupAdmin(ctx, req.body.username, req.body.password, req.body.setupToken);
      const s = await login(ctx, req.body.username, req.body.password);
      setCookie(reply, s.token, s.expiresAt);
      return { ok: true };
    },
  );

  app.post(
    '/api/auth/login',
    { config: { auth: 'public', rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { tags: ['auth'], body: Credentials } },
    async (req, reply) => {
      const s = await login(ctx, req.body.username, req.body.password);
      setCookie(reply, s.token, s.expiresAt);
      return { ok: true };
    },
  );

  app.post('/api/auth/logout', { config: { auth: 'admin' }, schema: { tags: ['auth'] } }, async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) logout(ctx, token);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.post(
    '/api/auth/password',
    {
      config: { auth: 'admin' },
      schema: { tags: ['auth'], body: z.object({ currentPassword: z.string(), newPassword: z.string().min(1).max(256) }) },
    },
    async (req, reply) => {
      await changePassword(ctx, req.body.currentPassword, req.body.newPassword);
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      return { ok: true, message: 'Password changed; please log in again' };
    },
  );

  app.get('/api/system/info', { schema: { tags: ['system'] } }, async () => {
    const info = await ctx.host.docker.info();
    const ver = await ctx.host.docker.version();
    return {
      dockfuVersion: version,
      dockerVersion: ver.Version,
      apiVersion: ver.ApiVersion,
      os: info.OperatingSystem,
      kernel: info.KernelVersion,
      cpus: info.NCPU,
      memoryBytes: info.MemTotal,
      containers: { total: info.Containers, running: info.ContainersRunning, stopped: info.ContainersStopped, paused: info.ContainersPaused },
      images: info.Images,
      selfContainerId: ctx.host.selfContainerId,
    };
  });
}
