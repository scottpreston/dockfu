import { z } from 'zod';

export const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
export const ResourceName = z.string().regex(NAME_RE, 'Must start with a letter or digit and contain only letters, digits, "_", "." or "-"');

const EnvKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_.]*$/, 'Invalid environment variable name');

const Port = z.object({
  container: z.number().int().min(1).max(65535),
  host: z.number().int().min(1).max(65535),
  hostIp: z.string().min(1).optional(),
  protocol: z.enum(['tcp', 'udp']).default('tcp'),
});

const Mount = z.object({
  type: z.enum(['volume', 'bind']),
  source: z.string().min(1),
  target: z.string().startsWith('/'),
  readOnly: z.boolean().default(false),
});

const Build = z.object({
  context: z.string().min(1).describe('Git URL (e.g. https://github.com/me/app.git#main) or URL of a tar context'),
  dockerfile: z.string().min(1).default('Dockerfile'),
  args: z.record(z.string(), z.string()).default({}),
});

const Healthcheck = z.object({
  test: z.array(z.string()).min(1).describe('e.g. ["CMD-SHELL", "curl -f http://localhost/ || exit 1"]'),
  intervalSeconds: z.number().int().min(1).default(30),
  timeoutSeconds: z.number().int().min(1).default(10),
  retries: z.number().int().min(1).default(3),
  startPeriodSeconds: z.number().int().min(0).default(0),
});

const specShape = {
  image: z.string().min(1).describe('Image to pull, or the tag to build into when "build" is set'),
  registry: z.string().min(1).optional().describe('Registry name to authenticate with; matched by image host when omitted'),
  build: Build.optional(),
  command: z.array(z.string()).optional(),
  entrypoint: z.array(z.string()).optional(),
  ports: z.array(Port).default([]),
  mounts: z.array(Mount).default([]),
  networks: z.array(z.string().min(1)).default([]),
  restartPolicy: z.enum(['no', 'always', 'unless-stopped', 'on-failure']).default('unless-stopped'),
  restartMaxRetries: z.number().int().positive().optional().describe('on-failure only: stop retrying after this many restarts'),
  labels: z.record(z.string(), z.string()).default({}),
  hostname: z.string().min(1).optional(),
  user: z.string().min(1).optional(),
  workingDir: z.string().min(1).optional(),
  privileged: z.boolean().default(false),
  capAdd: z.array(z.string()).default([]),
  devices: z.array(z.string()).default([]).describe('host[:container[:perms]]'),
  extraHosts: z.array(z.string()).default([]).describe('host:ip'),
  memoryMb: z.number().int().min(4).optional(),
  memorySwapMb: z.number().int().min(-1).optional().describe('Memory + swap in MB; -1 = unlimited swap. Default: twice memoryMb'),
  cpus: z.number().positive().optional(),
  cpuShares: z.number().int().positive().optional().describe('Relative CPU weight (Docker default 1024)'),
  healthcheck: Healthcheck.optional(),
};

/** Env var as sent by clients. A null value on a secret var means "keep the stored value". */
export const EnvVarInput = z.object({ key: EnvKey, value: z.string().nullable(), secret: z.boolean().default(false) });
export const EnvVar = z.object({ key: EnvKey, value: z.string(), secret: z.boolean() });

export const AppSpecInput = z.object({ ...specShape, env: z.array(EnvVarInput).default([]) });
export const AppSpec = z.object({ ...specShape, env: z.array(EnvVar).default([]) });

/** Spec as returned to clients: secret values are masked (null). */
export const AppSpecPublic = z.object({
  ...specShape,
  env: z.array(z.object({ key: z.string(), value: z.string().nullable(), secret: z.boolean() })),
});

export type AppSpecInput = z.infer<typeof AppSpecInput>;
export type AppSpec = z.infer<typeof AppSpec>;
export type AppSpecPublic = z.infer<typeof AppSpecPublic>;
