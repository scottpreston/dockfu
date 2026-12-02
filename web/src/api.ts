export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: unknown,
  ) {
    super(message);
  }
}

/** JSON fetch against the DockFu API using the session cookie. Throws ApiError on non-2xx. */
export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: {
      'x-dockfu-client': 'web',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const data: unknown = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const message =
      typeof data === 'object' && data !== null && 'message' in data ? String((data as { message: unknown }).message) : `${res.status} ${res.statusText}`;
    throw new ApiError(res.status, message, data);
  }
  return data as T;
}

export const get = <T>(path: string) => api<T>('GET', path);
export const post = <T>(path: string, body?: unknown) => api<T>('POST', path, body ?? {});
export const put = <T>(path: string, body: unknown) => api<T>('PUT', path, body);
export const patch = <T>(path: string, body: unknown) => api<T>('PATCH', path, body);
export const del = <T>(path: string) => api<T>('DELETE', path);

// --- types (mirror the server responses) --------------------------------------------

export type ContainerSummary = {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  health: 'healthy' | 'unhealthy' | 'starting' | null;
  createdAt: string;
  ports: { privatePort: number; publicPort: number | null; ip: string | null; type: string }[];
  labels: Record<string, string>;
  app: string | null;
  stack: string | null;
  isSelf: boolean;
};

export type EnvVar = { key: string; value: string | null; secret: boolean };
export type Port = { container: number; host: number; hostIp?: string; protocol: 'tcp' | 'udp' };
export type Mount = { type: 'volume' | 'bind'; source: string; target: string; readOnly: boolean };

export type AppSpec = {
  image: string;
  registry?: string;
  build?: { context: string; dockerfile: string; args: Record<string, string> };
  command?: string[];
  entrypoint?: string[];
  env: EnvVar[];
  ports: Port[];
  mounts: Mount[];
  networks: string[];
  restartPolicy: 'no' | 'always' | 'unless-stopped' | 'on-failure';
  labels: Record<string, string>;
  [key: string]: unknown;
};

export type App = {
  name: string;
  currentRevision: number;
  deployedRevision: number | null;
  createdAt: string;
  updatedAt: string;
  spec: AppSpec;
  container: { id: string; state: string; health: string | null; image: string } | null;
};

export type Revision = { revision: number; createdAt: string; createdBy: string };

export type Stack = {
  name: string;
  currentRevision: number;
  deployedRevision: number | null;
  createdAt: string;
  updatedAt: string;
  compose: string;
  containers: ContainerSummary[];
};

export type Deployment = {
  id: number;
  targetType: 'app' | 'stack';
  targetName: string;
  action: string;
  revision: number | null;
  imageRef: string | null;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  triggeredBy: string;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

export type DeploymentLog = { id: number; ts: string; line: string };

export type ImageSummary = { id: string; tags: string[]; digests: string[]; sizeBytes: number; createdAt: string; containers: number };
export type VolumeSummary = { name: string; driver: string; mountpoint: string; createdAt: string | null; labels: Record<string, string>; usedBy: string[] };
export type NetworkSummary = { id: string; name: string; driver: string; scope: string; internal: boolean; subnets: string[]; createdAt: string };
export type ApiKey = { id: number; name: string; prefix: string; scope: 'read' | 'write'; createdAt: string; lastUsedAt: string | null; revokedAt: string | null };
export type Registry = { id: number; name: string; server: string; username: string; createdAt: string };
export type Backup = {
  id: string;
  status: 'running' | 'succeeded' | 'failed';
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  createdBy: string;
  includes: { apps: string[]; stacks: string[]; volumes: string[]; db: boolean };
  sizeBytes: number | null;
};
export type ContainerStats = {
  cpuPercent: number;
  memoryUsageBytes: number;
  memoryLimitBytes: number;
  memoryPercent: number;
  networkRxBytes: number;
  networkTxBytes: number;
  blockReadBytes: number;
  blockWriteBytes: number;
  pids: number;
};
export type AuthStatus = { setup: boolean; loggedIn: boolean; username: string | null; version: string };

export function formatBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
}

export function timeAgo(iso: string): string {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
