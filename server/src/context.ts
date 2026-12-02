import type { FastifyBaseLogger } from 'fastify';
import type { Config } from './config.js';
import type { Cipher } from './crypto.js';
import type { DB } from './db/index.js';
import type { DockerHost } from './docker/client.js';

export type Ctx = {
  config: Config;
  db: DB;
  host: DockerHost;
  cipher: Cipher;
  log: FastifyBaseLogger;
};

/** Who is performing an action. Recorded on revisions and deployments. */
export type Principal =
  | { kind: 'admin'; via: 'ui' }
  | { kind: 'apikey'; via: 'api' | 'mcp'; keyId: number; name: string; scope: 'read' | 'write' };

export const principalLabel = (p: Principal) =>
  p.kind === 'admin' ? 'admin' : `${p.via === 'mcp' ? 'mcp' : 'apikey'}:${p.name}`;
