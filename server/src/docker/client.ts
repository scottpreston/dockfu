import fs from 'node:fs';
import Docker from 'dockerode';

/**
 * Docker host abstraction. Phase 1 only has the local host (Docker socket);
 * remote hosts slot in here later.
 */
export type DockerHost = {
  id: string;
  docker: Docker;
  /** ID of the container DockFu itself runs in; null when DockFu is not running in a container (e.g. local dev). */
  selfContainerId: string | null;
};

export function createLocalHost(socketPath: string): DockerHost {
  return { id: 'local', docker: new Docker({ socketPath }), selfContainerId: detectSelfContainerId() };
}

function detectSelfContainerId(): string | null {
  const file = '/proc/self/mountinfo';
  if (!fs.existsSync(file)) return null;
  const match = fs.readFileSync(file, 'utf8').match(/\/(?:docker\/)?containers\/([0-9a-f]{64})\//);
  return match?.[1] ?? null;
}

export type ProgressEvent = {
  status?: string;
  progress?: string;
  id?: string;
  stream?: string;
  error?: string;
  errorDetail?: { message?: string };
  aux?: { ID?: string };
};

/** Consumes a Docker JSON progress stream (pull/build); rejects if any event carries an error. */
export function followProgress(
  docker: Docker,
  stream: NodeJS.ReadableStream,
  onEvent: (e: ProgressEvent) => void,
): Promise<ProgressEvent[]> {
  return new Promise((resolve, reject) => {
    docker.modem.followProgress(
      stream,
      (err: Error | null, output: ProgressEvent[]) => {
        if (err) return reject(err);
        const failed = output.find((e) => e.error);
        if (failed) return reject(new Error(failed.errorDetail?.message ?? failed.error));
        resolve(output);
      },
      onEvent,
    );
  });
}

/**
 * Docker multiplexes stdout/stderr in non-TTY log streams (8-byte header per frame).
 * TTY containers return the raw stream.
 */
export function demuxLogBuffer(buf: Buffer, tty: boolean): string {
  if (tty) return buf.toString('utf8');
  const out: string[] = [];
  let offset = 0;
  while (offset < buf.length) {
    if (offset + 8 > buf.length) throw new Error('Truncated Docker log frame header');
    const type = buf[offset];
    if (type !== 0 && type !== 1 && type !== 2) throw new Error(`Unexpected Docker log stream type ${type}`);
    const size = buf.readUInt32BE(offset + 4);
    out.push(buf.subarray(offset + 8, offset + 8 + size).toString('utf8'));
    offset += 8 + size;
  }
  return out.join('');
}

export function isDockerNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { statusCode?: number }).statusCode === 404;
}
