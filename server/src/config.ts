import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));

const boolString = z.enum(['true', 'false']).transform((v) => v === 'true');

const schema = z.object({
  DOCKFU_SECRET_KEY: z
    .string({ error: 'DOCKFU_SECRET_KEY is required (generate one with: openssl rand -base64 32)' })
    .refine((v) => Buffer.from(v, 'base64').length === 32, {
      message: 'DOCKFU_SECRET_KEY must be 32 bytes, base64 encoded (openssl rand -base64 32)',
    }),
  DOCKFU_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  DOCKFU_HOST: z.string().min(1).default('0.0.0.0'),
  DOCKFU_DATA_DIR: z.string().min(1).default('/data'),
  DOCKFU_DOCKER_SOCKET: z.string().min(1).default('/var/run/docker.sock'),
  DOCKFU_WEB_DIR: z.string().min(1).default(path.resolve(here, '../../web/dist')),
  DOCKFU_SECURE_COOKIES: boolString.default(false),
  DOCKFU_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  DOCKFU_DEPLOY_TIMEOUT_SECONDS: z.coerce.number().int().min(5).default(120),
  DOCKFU_STABILIZE_SECONDS: z.coerce.number().int().min(0).default(5),
  DOCKFU_HELPER_IMAGE: z.string().min(1).default('alpine:3'),
  DOCKFU_SESSION_DAYS: z.coerce.number().int().min(1).default(7),
  /** Unset: no proxy is trusted. "true": trust every hop. Otherwise a comma-separated list of proxy IPs/CIDRs. */
  DOCKFU_TRUST_PROXY: z.string().min(1).optional(),
});

export type Config = {
  secretKey: Buffer;
  port: number;
  host: string;
  dataDir: string;
  dbPath: string;
  stacksDir: string;
  backupsDir: string;
  dockerSocket: string;
  webDir: string;
  secureCookies: boolean;
  logLevel: string;
  deployTimeoutSeconds: number;
  stabilizeSeconds: number;
  helperImage: string;
  sessionDays: number;
  /** Passed to Fastify's trustProxy: false (default), true, or a list of proxy IPs/CIDRs. */
  trustProxy: boolean | string[];
};

function parseTrustProxy(value: string | undefined): boolean | string[] {
  if (value === undefined || value === 'false') return false;
  if (value === 'true') return true;
  const list = value.split(',').map((v) => v.trim());
  if (list.some((v) => v.length === 0)) throw new Error(`Invalid DockFu configuration:\n  DOCKFU_TRUST_PROXY: empty entry in "${value}"`);
  return list;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid DockFu configuration:\n${details}`);
  }
  const e = parsed.data;
  const dataDir = path.resolve(e.DOCKFU_DATA_DIR);
  return {
    secretKey: Buffer.from(e.DOCKFU_SECRET_KEY, 'base64'),
    port: e.DOCKFU_PORT,
    host: e.DOCKFU_HOST,
    dataDir,
    dbPath: path.join(dataDir, 'dockfu.db'),
    stacksDir: path.join(dataDir, 'stacks'),
    backupsDir: path.join(dataDir, 'backups'),
    dockerSocket: e.DOCKFU_DOCKER_SOCKET,
    webDir: path.resolve(e.DOCKFU_WEB_DIR),
    secureCookies: e.DOCKFU_SECURE_COOKIES,
    trustProxy: parseTrustProxy(e.DOCKFU_TRUST_PROXY),
    logLevel: e.DOCKFU_LOG_LEVEL,
    deployTimeoutSeconds: e.DOCKFU_DEPLOY_TIMEOUT_SECONDS,
    stabilizeSeconds: e.DOCKFU_STABILIZE_SECONDS,
    helperImage: e.DOCKFU_HELPER_IMAGE,
    sessionDays: e.DOCKFU_SESSION_DAYS,
  };
}
