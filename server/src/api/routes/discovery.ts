import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { discover, importDiscovered, previewProject } from '../../services/discovery.js';
import type { ZApp } from '../util.js';

export function discoveryRoutes(app: ZApp, ctx: Ctx) {
  app.get('/api/discovery', { schema: { tags: ['discovery'], description: 'Compose projects and containers on the host that DockFu does not manage yet.' } }, async () =>
    discover(ctx),
  );

  // Write scope: the preview contains the project's .env and compose file, which may hold secrets.
  app.get(
    '/api/discovery/projects/:name',
    {
      config: { auth: 'write' },
      schema: { tags: ['discovery'], params: z.object({ name: z.string().min(1) }), description: 'The compose.yaml and .env a project would be imported with.' },
    },
    async (req) => ({ preview: await previewProject(ctx, req.params.name) }),
  );

  app.post(
    '/api/discovery/import',
    {
      schema: {
        tags: ['discovery'],
        description: 'Imports compose projects as stacks and containers as apps. Nothing is started or recreated; run Up / Deploy afterwards.',
        body: z.object({ projects: z.array(z.string().min(1)).default([]), containers: z.array(z.string().min(1)).default([]) }),
      },
    },
    async (req) => importDiscovered(ctx, req.body, req.principal),
  );
}
