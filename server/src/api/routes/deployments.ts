import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { deploymentEvents, deploymentLogs, getDeployment, listDeployments, type Deployment, type DeploymentLog } from '../../services/jobs.js';
import { boolQuery, startSse, type ZApp } from '../util.js';

const IdParam = z.object({ id: z.coerce.number().int().positive() });

export function deploymentRoutes(app: ZApp, ctx: Ctx) {
  app.get(
    '/api/deployments',
    {
      schema: {
        tags: ['deployments'],
        querystring: z.object({
          targetType: z.enum(['app', 'stack']).optional(),
          targetName: z.string().min(1).optional(),
          limit: z.coerce.number().int().min(1).max(500).default(50),
        }),
      },
    },
    async (req) => {
      const { targetType, targetName, limit } = req.query;
      return { deployments: listDeployments(ctx, { limit, ...(targetType ? { targetType } : {}), ...(targetName ? { targetName } : {}) }) };
    },
  );

  app.get('/api/deployments/:id', { schema: { tags: ['deployments'], params: IdParam } }, async (req) => ({
    deployment: getDeployment(ctx, req.params.id),
  }));

  app.get(
    '/api/deployments/:id/logs',
    {
      schema: {
        tags: ['deployments'],
        params: IdParam,
        querystring: z.object({ follow: boolQuery.default(false).describe('Stream as Server-Sent Events until the deployment finishes') }),
      },
    },
    async (req, reply) => {
      const id = req.params.id;
      if (!req.query.follow) return { logs: deploymentLogs(ctx, id) };

      const sse = startSse(req, reply);
      const onLog = (l: DeploymentLog) => sse.send('log', l);
      const onDone = (d: Deployment) => {
        sse.send('done', d);
        sse.close();
      };
      deploymentEvents.on(`log:${id}`, onLog);
      deploymentEvents.once(`done:${id}`, onDone);
      sse.onClose(() => {
        deploymentEvents.off(`log:${id}`, onLog);
        deploymentEvents.off(`done:${id}`, onDone);
      });
      // Replay what is already stored, then finish if the deployment is already over.
      for (const l of deploymentLogs(ctx, id)) sse.send('log', l);
      const d = getDeployment(ctx, id);
      if (d.status === 'succeeded' || d.status === 'failed') onDone(d);
      return reply;
    },
  );
}
