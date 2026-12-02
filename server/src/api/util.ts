import type {
  FastifyBaseLogger,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RawReplyDefaultExpression,
  RawRequestDefaultExpression,
  RawServerDefault,
} from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Ctx } from '../context.js';
import { deploymentLogs, getDeployment } from '../services/jobs.js';

export type ZApp = FastifyInstance<RawServerDefault, RawRequestDefaultExpression, RawReplyDefaultExpression, FastifyBaseLogger, ZodTypeProvider>;

export const boolQuery = z.enum(['true', 'false']).transform((v) => v === 'true');
export const WaitQuery = z.object({ wait: boolQuery.default(false).describe('Block until the deployment finishes') });

/**
 * Response for a queued deployment. Without wait: 202 + deployment.
 * With wait: 200 on success, 422 on failure (so `curl --fail` fails the CI build), with the deployment log.
 */
export async function respondJob(ctx: Ctx, reply: FastifyReply, job: { id: number; done: Promise<void> }, wait: boolean) {
  if (!wait) return reply.status(202).send({ deployment: getDeployment(ctx, job.id) });
  await job.done;
  const deployment = getDeployment(ctx, job.id);
  return reply
    .status(deployment.status === 'succeeded' ? 200 : 422)
    .send({ deployment, logs: deploymentLogs(ctx, job.id).map((l) => `${l.ts} ${l.line}`) });
}

/** Switches the reply to a Server-Sent Events stream. */
export function startSse(req: FastifyRequest, reply: FastifyReply) {
  reply.hijack();
  reply.raw.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const keepAlive = setInterval(() => reply.raw.write(': ping\n\n'), 15000);
  const closeHandlers: (() => void)[] = [];
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(keepAlive);
    for (const h of closeHandlers) h();
    reply.raw.end();
  };
  req.raw.on('close', close);
  return {
    send: (event: string, data: unknown) => {
      if (!closed) reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    onClose: (h: () => void) => closeHandlers.push(h),
    close,
  };
}
