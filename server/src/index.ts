import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import type { Ctx } from './context.js';
import { Cipher } from './crypto.js';
import { migrate, openDatabase } from './db/index.js';
import { isSetup, setupToken } from './services/auth.js';
import { createLocalHost } from './docker/client.js';
import { applyPendingDbRestore, failInterruptedBackups } from './services/backups.js';
import { failInterruptedDeployments } from './services/jobs.js';

// Works from both src/ (tsx) and dist/ (node): package.json is one level up.
const pkg = JSON.parse(
  fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json'), 'utf8'),
) as { version: string };

async function main() {
  const config = loadConfig();
  const log = pino({ level: config.logLevel });

  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.stacksDir, { recursive: true });
  fs.mkdirSync(config.backupsDir, { recursive: true });

  const replaced = applyPendingDbRestore(config.dataDir, config.dbPath);
  if (replaced) log.warn({ previous: replaced }, 'restored database from backup; previous database kept');

  const db = openDatabase(config.dbPath);
  const ran = migrate(db);
  if (ran.length) log.info({ migrations: ran }, 'applied database migrations');

  const host = createLocalHost(config.dockerSocket);
  await host.docker.ping();
  const ctx: Ctx = { config, db, host, cipher: new Cipher(config.secretKey), log };

  const interrupted = failInterruptedDeployments(ctx);
  if (interrupted) log.warn({ count: interrupted }, 'marked interrupted deployments as failed');
  const interruptedBackups = failInterruptedBackups(ctx);
  if (interruptedBackups) log.warn({ count: interruptedBackups }, 'marked interrupted backups as failed');

  if (!isSetup(ctx)) {
    log.warn(`No admin user yet. Open the web UI and create one with this setup token: ${setupToken(ctx)}`);
  }

  const app = await buildApp(ctx, { version: pkg.version, serveWeb: true });
  await app.listen({ port: config.port, host: config.host });
  log.info({ selfContainerId: host.selfContainerId }, `DockFu ${pkg.version} listening on ${config.host}:${config.port}`);

  const shutdown = async (signal: string) => {
    log.info(`${signal} received, shutting down`);
    await app.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
