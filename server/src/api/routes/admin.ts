import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { createApiKey, listApiKeys, regenerateApiKey, revokeApiKey } from '../../services/apikeys.js';
import { createRegistry, deleteRegistry, listRegistries } from '../../services/registries.js';
import type { ZApp } from '../util.js';

const NumId = z.object({ id: z.coerce.number().int().positive() });

export function adminRoutes(app: ZApp, ctx: Ctx) {
  // --- API keys (admin session only: a key can never mint or revoke keys)
  app.get('/api/apikeys', { config: { auth: 'admin' }, schema: { tags: ['apikeys'] } }, async () => ({ apiKeys: listApiKeys(ctx) }));

  app.post(
    '/api/apikeys',
    {
      config: { auth: 'admin' },
      schema: { tags: ['apikeys'], body: z.object({ name: z.string().min(1).max(64), scope: z.enum(['read', 'write']).default('write') }) },
    },
    async (req, reply) => reply.status(201).send(createApiKey(ctx, req.body.name, req.body.scope)),
  );

  app.post('/api/apikeys/:id/regenerate', { config: { auth: 'admin' }, schema: { tags: ['apikeys'], params: NumId } }, async (req) =>
    regenerateApiKey(ctx, req.params.id),
  );

  app.delete('/api/apikeys/:id', { config: { auth: 'admin' }, schema: { tags: ['apikeys'], params: NumId } }, async (req) => ({
    apiKey: revokeApiKey(ctx, req.params.id),
  }));

  // --- registries
  app.get('/api/registries', { schema: { tags: ['registries'] } }, async () => ({ registries: listRegistries(ctx) }));

  app.post(
    '/api/registries',
    {
      schema: {
        tags: ['registries'],
        body: z.object({
          name: z.string().min(1).max(64),
          server: z.string().min(1).describe('e.g. ghcr.io, registry.lan:5000, docker.io'),
          username: z.string().min(1),
          password: z.string().min(1).describe('Password or access token'),
        }),
      },
    },
    async (req, reply) => reply.status(201).send({ registry: createRegistry(ctx, req.body) }),
  );

  app.delete('/api/registries/:id', { schema: { tags: ['registries'], params: NumId } }, async (req) => {
    deleteRegistry(ctx, req.params.id);
    return { ok: true };
  });
}
