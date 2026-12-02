import { z } from 'zod';
import type { Ctx } from '../../context.js';
import {
  containerAction,
  containerLogs,
  containerStats,
  followContainerLogs,
  inspectContainer,
  listContainers,
  removeContainer,
  redactInspectEnv,
} from '../../services/containers.js';
import { listImages, pruneImages, pullImage, removeImage } from '../../services/images.js';
import { createNetwork, listNetworks, removeNetwork } from '../../services/networks.js';
import { createVolume, listVolumes, removeVolume } from '../../services/volumes.js';
import { ResourceName } from '../../services/appSpec.js';
import { ContainerSettings, getContainerSettings, updateContainerSettings } from '../../services/containerSettings.js';
import { canWrite } from '../auth.js';
import { boolQuery, startSse, type ZApp } from '../util.js';

const IdParam = z.object({ id: z.string().min(1) });
const NameParam = z.object({ name: z.string().min(1) });

export function dockerRoutes(app: ZApp, ctx: Ctx) {
  // --- containers
  app.get('/api/containers', { schema: { tags: ['containers'] } }, async () => ({ containers: await listContainers(ctx) }));

  app.get('/api/containers/:id', { schema: { tags: ['containers'], params: IdParam } }, async (req) => {
    const info = await inspectContainer(ctx, req.params.id);
    return canWrite(req.principal) ? info : redactInspectEnv(info);
  });

  app.get('/api/containers/:id/settings', { schema: { tags: ['containers'], params: IdParam } }, async (req) =>
    getContainerSettings(ctx, req.params.id),
  );

  app.put(
    '/api/containers/:id/settings',
    {
      schema: {
        tags: ['containers'],
        params: IdParam,
        body: ContainerSettings,
        description:
          'Change restart policy, memory and CPU limits on the running container (no recreate). For an app container the settings are also saved to the app.',
      },
    },
    async (req) => updateContainerSettings(ctx, req.params.id, req.body, req.principal),
  );

  app.post(
    '/api/containers/:id/:action',
    { schema: { tags: ['containers'], params: z.object({ id: z.string().min(1), action: z.enum(['start', 'stop', 'restart']) }) } },
    async (req) => {
      const info = await containerAction(ctx, req.params.id, req.params.action);
      return { id: info.Id, state: info.State.Status };
    },
  );

  app.delete(
    '/api/containers/:id',
    { schema: { tags: ['containers'], params: IdParam, querystring: z.object({ force: boolQuery.default(false) }) } },
    async (req) => {
      await removeContainer(ctx, req.params.id, req.query.force);
      return { ok: true };
    },
  );

  app.get(
    '/api/containers/:id/logs',
    {
      schema: {
        tags: ['containers'],
        params: IdParam,
        querystring: z.object({
          tail: z.coerce.number().int().min(0).max(10000).default(200),
          timestamps: boolQuery.default(false),
          since: z.coerce.number().int().min(0).optional().describe('Unix timestamp (seconds)'),
          follow: boolQuery.default(false).describe('Stream as Server-Sent Events'),
        }),
      },
    },
    async (req, reply) => {
      const { tail, timestamps, since, follow } = req.query;
      if (!follow) {
        return { logs: await containerLogs(ctx, req.params.id, { tail, timestamps, ...(since !== undefined ? { since } : {}) }) };
      }
      const sse = startSse(req, reply);
      const stop = await followContainerLogs(
        ctx,
        req.params.id,
        { tail, timestamps },
        (text) => sse.send('log', { text }),
        () => {
          sse.send('end', {});
          sse.close();
        },
      );
      sse.onClose(stop);
      return reply;
    },
  );

  app.get('/api/containers/:id/stats', { schema: { tags: ['containers'], params: IdParam } }, async (req) =>
    containerStats(ctx, req.params.id),
  );

  // --- images
  app.get('/api/images', { schema: { tags: ['images'] } }, async () => ({ images: await listImages(ctx) }));

  app.post(
    '/api/images/pull',
    { schema: { tags: ['images'], body: z.object({ image: z.string().min(1), registry: z.string().min(1).optional() }) } },
    async (req) => pullImage(ctx, req.body.image, req.body.registry ? { registry: req.body.registry } : {}),
  );

  app.post(
    '/api/images/prune',
    { schema: { tags: ['images'], body: z.object({ all: z.boolean().default(false).describe('Also remove unused tagged images') }) } },
    async (req) => pruneImages(ctx, req.body.all),
  );

  app.delete(
    '/api/images/:id',
    { schema: { tags: ['images'], params: IdParam, querystring: z.object({ force: boolQuery.default(false) }) } },
    async (req) => ({ removed: await removeImage(ctx, req.params.id, req.query.force) }),
  );

  // --- volumes
  app.get('/api/volumes', { schema: { tags: ['volumes'] } }, async () => ({ volumes: await listVolumes(ctx) }));

  app.post(
    '/api/volumes',
    {
      schema: {
        tags: ['volumes'],
        body: z.object({ name: ResourceName, driver: z.string().min(1).default('local'), labels: z.record(z.string(), z.string()).default({}) }),
      },
    },
    async (req, reply) => {
      await createVolume(ctx, req.body);
      return reply.status(201).send({ name: req.body.name });
    },
  );

  app.delete(
    '/api/volumes/:name',
    { schema: { tags: ['volumes'], params: NameParam, querystring: z.object({ force: boolQuery.default(false) }) } },
    async (req) => {
      await removeVolume(ctx, req.params.name, req.query.force);
      return { ok: true };
    },
  );

  // --- networks
  app.get('/api/networks', { schema: { tags: ['networks'] } }, async () => ({ networks: await listNetworks(ctx) }));

  app.post(
    '/api/networks',
    {
      schema: {
        tags: ['networks'],
        body: z.object({
          name: ResourceName,
          driver: z.string().min(1).default('bridge'),
          internal: z.boolean().default(false),
          labels: z.record(z.string(), z.string()).default({}),
        }),
      },
    },
    async (req, reply) => reply.status(201).send(await createNetwork(ctx, req.body)),
  );

  app.delete('/api/networks/:id', { schema: { tags: ['networks'], params: IdParam } }, async (req) => {
    await removeNetwork(ctx, req.params.id);
    return { ok: true };
  });
}
