import fs from 'node:fs';
import path from 'node:path';
import fastifyCookie from '@fastify/cookie';
import fastifyRateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import fastifySwagger from '@fastify/swagger';
import Fastify, { type FastifyInstance } from 'fastify';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { registerAuth } from './api/auth.js';
import { registerErrorHandler } from './api/errors.js';
import { adminRoutes } from './api/routes/admin.js';
import { appRoutes } from './api/routes/apps.js';
import { backupRoutes } from './api/routes/backups.js';
import { deploymentRoutes } from './api/routes/deployments.js';
import { discoveryRoutes } from './api/routes/discovery.js';
import { dockerRoutes } from './api/routes/docker.js';
import { stackRoutes } from './api/routes/stacks.js';
import { systemRoutes } from './api/routes/system.js';
import type { Ctx } from './context.js';
import { mcpRoutes } from './mcp/server.js';

export async function buildApp(ctx: Ctx, opts: { version: string; serveWeb: boolean }): Promise<FastifyInstance> {
  const app = Fastify({ loggerInstance: ctx.log, bodyLimit: 10 * 1024 * 1024, trustProxy: ctx.config.trustProxy });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(fastifyCookie);
  await app.register(fastifyRateLimit, { global: false });
  await app.register(fastifySwagger, {
    openapi: {
      info: { title: 'DockFu API', description: 'Docker management without the bloat.', version: opts.version },
      components: {
        securitySchemes: { apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' } },
      },
      security: [{ apiKey: [] }],
    },
    transform: jsonSchemaTransform,
  });

  registerErrorHandler(app);
  registerAuth(ctx, app);

  const z = app.withTypeProvider<ZodTypeProvider>();
  systemRoutes(z, ctx, opts.version);
  dockerRoutes(z, ctx);
  appRoutes(z, ctx);
  stackRoutes(z, ctx);
  deploymentRoutes(z, ctx);
  discoveryRoutes(z, ctx);
  backupRoutes(z, ctx);
  adminRoutes(z, ctx);
  mcpRoutes(z, ctx, opts.version);

  app.get('/api/openapi.json', { config: { auth: 'public' }, schema: { hide: true } }, async () => app.swagger());

  if (opts.serveWeb) {
    if (!fs.existsSync(path.join(ctx.config.webDir, 'index.html'))) {
      throw new Error(`Web UI not found at ${ctx.config.webDir} (build it with "npm run build -w web" or set DOCKFU_WEB_DIR)`);
    }
    await app.register(fastifyStatic, { root: ctx.config.webDir, wildcard: false });
    // Client-side routes fall through to the SPA entry; unknown API paths stay JSON 404s.
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && req.url !== '/mcp') return reply.sendFile('index.html');
      return reply.status(404).send({ error: 'not_found', message: `Route ${req.method} ${req.url} not found` });
    });
  }
  return app;
}
