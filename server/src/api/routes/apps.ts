import { z } from 'zod';
import type { Ctx, Principal } from '../../context.js';
import { AppSpecInput, type AppSpecPublic, ResourceName } from '../../services/appSpec.js';
import {
  adoptContainer,
  createApp,
  deleteApp,
  getApp,
  listApps,
  listRevisions,
  redactBuildArgs,
  updateApp,
  updateAppEnv,
} from '../../services/apps.js';
import { canWrite } from '../auth.js';
import { containerAction } from '../../services/containers.js';
import { deployApp } from '../../services/deploy.js';
import { boolQuery, respondJob, WaitQuery, type ZApp } from '../util.js';

const NameParam = z.object({ name: ResourceName });

export const EnvChange = z.object({
  set: z.record(z.string(), z.object({ value: z.string(), secret: z.boolean().optional() })).default({}),
  unset: z.array(z.string()).default([]),
});

export function appRoutes(app: ZApp, ctx: Ctx) {
  // Read-only callers get build arg values redacted (see redactBuildArgs).
  const view = <T extends { spec: AppSpecPublic }>(req: { principal: Principal }, item: T): T =>
    canWrite(req.principal) ? item : redactBuildArgs(item);

  app.get('/api/apps', { schema: { tags: ['apps'] } }, async (req) => ({ apps: (await listApps(ctx)).map((a) => view(req, a)) }));

  app.post(
    '/api/apps',
    { schema: { tags: ['apps'], body: z.object({ name: ResourceName, spec: AppSpecInput }) } },
    async (req, reply) => reply.status(201).send({ app: await createApp(ctx, req.body.name, req.body.spec, req.principal) }),
  );

  app.post(
    '/api/apps/adopt/:containerId',
    { schema: { tags: ['apps'], params: z.object({ containerId: z.string().min(1) }) } },
    async (req, reply) => reply.status(201).send({ app: await adoptContainer(ctx, req.params.containerId, req.principal) }),
  );

  app.get('/api/apps/:name', { schema: { tags: ['apps'], params: NameParam } }, async (req) => ({ app: view(req, await getApp(ctx, req.params.name)) }));

  app.put(
    '/api/apps/:name',
    { schema: { tags: ['apps'], params: NameParam, body: z.object({ spec: AppSpecInput }) } },
    async (req) => ({ app: await updateApp(ctx, req.params.name, req.body.spec, req.principal) }),
  );

  app.patch(
    '/api/apps/:name/env',
    { schema: { tags: ['apps'], params: NameParam, body: EnvChange, description: 'Set or unset individual environment variables (creates a new revision; redeploy to apply)' } },
    async (req) => ({ app: await updateAppEnv(ctx, req.params.name, req.body, req.principal) }),
  );

  app.delete(
    '/api/apps/:name',
    { schema: { tags: ['apps'], params: NameParam, querystring: z.object({ removeContainer: boolQuery.default(false) }) } },
    async (req) => {
      await deleteApp(ctx, req.params.name, req.query.removeContainer);
      return { ok: true };
    },
  );

  app.get('/api/apps/:name/revisions', { schema: { tags: ['apps'], params: NameParam } }, async (req) => ({
    revisions: listRevisions(ctx, req.params.name).map((r) => view(req, r)),
  }));

  for (const action of ['deploy', 'redeploy', 'rebuild'] as const) {
    app.post(
      `/api/apps/:name/${action}`,
      { schema: { tags: ['apps'], params: NameParam, querystring: WaitQuery } },
      async (req, reply) => respondJob(ctx, reply, deployApp(ctx, req.params.name, action, {}, req.principal), req.query.wait),
    );
  }

  app.post(
    '/api/apps/:name/rollback',
    {
      schema: {
        tags: ['apps'],
        params: NameParam,
        querystring: WaitQuery,
        body: z
          .object({ revision: z.number().int().positive().optional().describe('Defaults to the previous successful deployment') })
          .default({}),
      },
    },
    async (req, reply) =>
      respondJob(
        ctx,
        reply,
        deployApp(ctx, req.params.name, 'rollback', req.body.revision !== undefined ? { revision: req.body.revision } : {}, req.principal),
        req.query.wait,
      ),
  );

  for (const action of ['start', 'stop', 'restart'] as const) {
    app.post(`/api/apps/:name/${action}`, { schema: { tags: ['apps'], params: NameParam } }, async (req) => {
      await getApp(ctx, req.params.name);
      const info = await containerAction(ctx, req.params.name, action);
      return { name: req.params.name, state: info.State.Status };
    });
  }
}
