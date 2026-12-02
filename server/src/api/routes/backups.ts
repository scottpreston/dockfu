import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { forbidden } from '../../errors.js';
import { BackupRequest, createBackup, deleteBackup, downloadBackup, getBackup, listBackups, RestoreRequest, restoreBackup } from '../../services/backups.js';
import { WaitQuery, type ZApp } from '../util.js';

const IdParam = z.object({ id: z.string().min(1) });

export function backupRoutes(app: ZApp, ctx: Ctx) {
  app.get('/api/backups', { schema: { tags: ['backups'] } }, async () => ({ backups: listBackups(ctx) }));

  app.post('/api/backups', { schema: { tags: ['backups'], body: BackupRequest, querystring: WaitQuery } }, async (req, reply) => {
    const { backup, done } = await createBackup(ctx, req.body, req.principal);
    if (!req.query.wait) return reply.status(202).send({ backup });
    await done;
    const final = getBackup(ctx, backup.id);
    return reply.status(final.status === 'succeeded' ? 200 : 422).send({ backup: final });
  });

  app.get('/api/backups/:id', { schema: { tags: ['backups'], params: IdParam } }, async (req) => ({ backup: getBackup(ctx, req.params.id) }));

  app.get('/api/backups/:id/download', { config: { auth: 'write' }, schema: { tags: ['backups'], params: IdParam } }, async (req, reply) => {
    const stream = downloadBackup(ctx, req.params.id);
    return reply
      .header('content-type', 'application/gzip')
      .header('content-disposition', `attachment; filename="${req.params.id}.tar.gz"`)
      .send(stream);
  });

  app.post('/api/backups/:id/restore', { schema: { tags: ['backups'], params: IdParam, body: RestoreRequest } }, async (req) => {
    if (req.body.db && req.principal.kind !== 'admin') throw forbidden('Restoring the DockFu database requires the admin user');
    return restoreBackup(ctx, req.params.id, req.body, req.principal);
  });

  app.delete('/api/backups/:id', { schema: { tags: ['backups'], params: IdParam } }, async (req) => {
    deleteBackup(ctx, req.params.id);
    return { ok: true };
  });
}
