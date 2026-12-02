import type { FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { ZodError } from 'zod';
import { AppError } from '../errors.js';

type DockerError = { statusCode?: number; json?: { message?: string } | null; reason?: string; message: string };

export function registerErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({ error: err.code, message: err.message });
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.status(400).send({
        error: 'validation_failed',
        message: 'Request validation failed',
        issues: err.validation.map((v) => ({ path: v.instancePath, message: v.message })),
      });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: 'validation_failed', message: 'Invalid data', issues: err.issues });
    }
    const e = err as unknown as DockerError & { statusCode?: number };
    // Errors from the Docker Engine API carry its status code and message.
    if (e.json !== undefined && typeof e.statusCode === 'number') {
      const status = e.statusCode >= 400 && e.statusCode < 500 ? e.statusCode : 502;
      return reply.status(status).send({ error: 'docker_error', message: e.json?.message ?? e.reason ?? e.message });
    }
    if (typeof e.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 500) {
      return reply.status(e.statusCode).send({ error: 'bad_request', message: e.message });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: 'internal_error', message: `Internal server error (request ${req.id}); details are in the DockFu log` });
  });
}
