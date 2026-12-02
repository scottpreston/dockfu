import { EventEmitter } from 'node:events';
import type { Ctx } from '../context.js';
import { now } from '../db/index.js';
import { notFound } from '../errors.js';

export type DeploymentStatus = 'queued' | 'running' | 'succeeded' | 'failed';
export type TargetType = 'app' | 'stack';

export type Deployment = {
  id: number;
  targetType: TargetType;
  targetName: string;
  action: string;
  revision: number | null;
  imageRef: string | null;
  status: DeploymentStatus;
  triggeredBy: string;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

type Row = {
  id: number;
  target_type: TargetType;
  target_name: string;
  action: string;
  revision: number | null;
  image_ref: string | null;
  status: DeploymentStatus;
  triggered_by: string;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

const toDeployment = (r: Row): Deployment => ({
  id: r.id,
  targetType: r.target_type,
  targetName: r.target_name,
  action: r.action,
  revision: r.revision,
  imageRef: r.image_ref,
  status: r.status,
  triggeredBy: r.triggered_by,
  error: r.error,
  createdAt: r.created_at,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
});

export type DeploymentLog = { id: number; ts: string; line: string };
export type JobLogger = (line: string) => void;
export type JobResult = { imageRef?: string };

/** Live log/finish events for SSE followers: `log:<id>` (DeploymentLog) and `done:<id>` (Deployment). */
export const deploymentEvents = new EventEmitter();
deploymentEvents.setMaxListeners(0);

/** Per-target serial queues: one job at a time per app/stack, different targets run concurrently. */
const chains = new Map<string, Promise<unknown>>();

export function getDeployment(ctx: Ctx, id: number): Deployment {
  const row = ctx.db.prepare('SELECT * FROM deployments WHERE id = ?').get(id) as Row | undefined;
  if (!row) throw notFound(`Deployment ${id} not found`);
  return toDeployment(row);
}

export function listDeployments(
  ctx: Ctx,
  filter: { targetType?: TargetType; targetName?: string; limit: number },
): Deployment[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.targetType) {
    where.push('target_type = ?');
    params.push(filter.targetType);
  }
  if (filter.targetName) {
    where.push('target_name = ?');
    params.push(filter.targetName);
  }
  const sql = `SELECT * FROM deployments ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
  return (ctx.db.prepare(sql).all(...params, filter.limit) as Row[]).map(toDeployment);
}

export function deploymentLogs(ctx: Ctx, id: number, afterId = 0): DeploymentLog[] {
  getDeployment(ctx, id);
  return ctx.db
    .prepare('SELECT id, ts, line FROM deployment_logs WHERE deployment_id = ? AND id > ? ORDER BY id')
    .all(id, afterId) as DeploymentLog[];
}

/** Last successful deployment of a target, optionally for a specific revision. Null when there is none. */
export function lastSuccessful(
  ctx: Ctx,
  targetType: TargetType,
  targetName: string,
  opts: { revision?: number; beforeId?: number } = {},
): Deployment | null {
  const row = ctx.db
    .prepare(
      `SELECT * FROM deployments WHERE target_type = ? AND target_name = ? AND status = 'succeeded'
       AND (? IS NULL OR revision = ?) AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT 1`,
    )
    .get(targetType, targetName, opts.revision ?? null, opts.revision ?? null, opts.beforeId ?? null, opts.beforeId ?? null) as
    | Row
    | undefined;
  return row ? toDeployment(row) : null;
}

/** Marks deployments left queued/running by a previous process as failed. Called at startup. */
export function failInterruptedDeployments(ctx: Ctx): number {
  return ctx.db
    .prepare(`UPDATE deployments SET status = 'failed', error = ?, finished_at = ? WHERE status IN ('queued', 'running')`)
    .run('DockFu restarted while this deployment was in progress', now()).changes;
}

/**
 * Records a deployment and queues `run`. Returns the deployment id immediately and a promise
 * that settles (never rejects) when the job has finished; read the final state with getDeployment.
 */
export function enqueueDeployment(
  ctx: Ctx,
  input: { targetType: TargetType; targetName: string; action: string; revision: number | null; triggeredBy: string },
  run: (log: JobLogger) => Promise<JobResult>,
  onSuccess?: (result: JobResult) => void,
): { id: number; done: Promise<void> } {
  const info = ctx.db
    .prepare(
      `INSERT INTO deployments (target_type, target_name, action, revision, status, triggered_by, created_at)
       VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
    )
    .run(input.targetType, input.targetName, input.action, input.revision, input.triggeredBy, now());
  const id = Number(info.lastInsertRowid);

  const insertLog = ctx.db.prepare('INSERT INTO deployment_logs (deployment_id, ts, line) VALUES (?, ?, ?)');
  const log: JobLogger = (line) => {
    const ts = now();
    const r = insertLog.run(id, ts, line);
    deploymentEvents.emit(`log:${id}`, { id: Number(r.lastInsertRowid), ts, line } satisfies DeploymentLog);
  };

  const key = `${input.targetType}:${input.targetName}`;
  const previous = chains.get(key) ?? Promise.resolve();
  const done = previous.then(async () => {
    ctx.db.prepare(`UPDATE deployments SET status = 'running', started_at = ? WHERE id = ?`).run(now(), id);
    log(`${input.action} ${input.targetType} "${input.targetName}" started by ${input.triggeredBy}`);
    try {
      const result = await run(log);
      onSuccess?.(result);
      log('Finished successfully');
      ctx.db
        .prepare(`UPDATE deployments SET status = 'succeeded', image_ref = ?, finished_at = ? WHERE id = ?`)
        .run(result.imageRef ?? null, now(), id);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.error({ err, deploymentId: id }, 'deployment failed');
      log(`FAILED: ${message}`);
      ctx.db.prepare(`UPDATE deployments SET status = 'failed', error = ?, finished_at = ? WHERE id = ?`).run(message, now(), id);
    }
    deploymentEvents.emit(`done:${id}`, getDeployment(ctx, id));
  });
  chains.set(key, done);
  void done.finally(() => {
    if (chains.get(key) === done) chains.delete(key);
  });
  return { id, done };
}
