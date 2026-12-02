import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { ResourceName } from '../../services/appSpec.js';
import { createStack, deleteStack, getStack, getStackEnv, listStackRevisions, listStacks, stackAction, updateStack } from '../../services/stacks.js';
import { boolQuery, respondJob, WaitQuery, type ZApp } from '../util.js';

const NameParam = z.object({ name: ResourceName });

export function stackRoutes(app: ZApp, ctx: Ctx) {
  app.get('/api/stacks', { schema: { tags: ['stacks'] } }, async () => ({ stacks: await listStacks(ctx) }));

  app.post(
    '/api/stacks',
    { schema: { tags: ['stacks'], body: z.object({ name: ResourceName, compose: z.string().min(1), env: z.string().default('') }) } },
    async (req, reply) => reply.status(201).send({ stack: await createStack(ctx, req.body, req.principal) }),
  );

  app.get('/api/stacks/:name', { schema: { tags: ['stacks'], params: NameParam } }, async (req) => ({ stack: await getStack(ctx, req.params.name) }));

  app.get(
    '/api/stacks/:name/env',
    { config: { auth: 'write' }, schema: { tags: ['stacks'], params: NameParam, description: 'The stack .env file (requires write access)' } },
    async (req) => ({ env: getStackEnv(ctx, req.params.name) }),
  );

  app.put(
    '/api/stacks/:name',
    { schema: { tags: ['stacks'], params: NameParam, body: z.object({ compose: z.string().min(1).optional(), env: z.string().optional() }) } },
    async (req) => {
      const { compose, env } = req.body;
      return { stack: await updateStack(ctx, req.params.name, { ...(compose !== undefined ? { compose } : {}), ...(env !== undefined ? { env } : {}) }, req.principal) };
    },
  );

  app.delete(
    '/api/stacks/:name',
    { schema: { tags: ['stacks'], params: NameParam, querystring: z.object({ down: boolQuery.default(true).describe('Run compose down first') }) } },
    async (req) => {
      await deleteStack(ctx, req.params.name, req.principal, req.query.down);
      return { ok: true };
    },
  );

  app.get('/api/stacks/:name/revisions', { schema: { tags: ['stacks'], params: NameParam } }, async (req) => ({
    revisions: listStackRevisions(ctx, req.params.name),
  }));

  app.post(
    '/api/stacks/:name/down',
    { schema: { tags: ['stacks'], params: NameParam, querystring: WaitQuery } },
    async (req, reply) => respondJob(ctx, reply, stackAction(ctx, req.params.name, 'down', {}, req.principal), req.query.wait),
  );

  // ?service=a (repeatable) limits the action to those services; up then pulls and recreates only them.
  const ServiceQuery = WaitQuery.extend({
    service: z
      .union([z.string().min(1), z.array(z.string().min(1))])
      .optional()
      .describe('Only these services (repeat for several)'),
  });
  for (const action of ['up', 'pull', 'restart'] as const) {
    app.post(
      `/api/stacks/:name/${action}`,
      { schema: { tags: ['stacks'], params: NameParam, querystring: ServiceQuery } },
      async (req, reply) => {
        const s = req.query.service;
        const services = s === undefined ? [] : Array.isArray(s) ? s : [s];
        return respondJob(ctx, reply, stackAction(ctx, req.params.name, action, { services }, req.principal), req.query.wait);
      },
    );
  }

  app.post(
    '/api/stacks/:name/rollback',
    {
      schema: {
        tags: ['stacks'],
        params: NameParam,
        querystring: WaitQuery,
        body: z.object({ revision: z.number().int().positive().optional() }).default({}),
      },
    },
    async (req, reply) =>
      respondJob(
        ctx,
        reply,
        stackAction(ctx, req.params.name, 'rollback', req.body.revision !== undefined ? { revision: req.body.revision } : {}, req.principal),
        req.query.wait,
      ),
  );
}
