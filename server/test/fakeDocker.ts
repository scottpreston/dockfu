import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import type Docker from 'dockerode';

type FakeContainer = {
  id: string;
  name: string;
  image: string;
  running: boolean;
  exitCode: number;
  env: string[];
  labels: Record<string, string>;
  hostConfig: Record<string, unknown>;
};

const notFound = (what: string) => Object.assign(new Error(`No such ${what}`), { statusCode: 404, json: { message: `No such ${what}` } });

/**
 * Minimal in-memory stand-in for the parts of dockerode DockFu uses.
 * `onStart` decides whether a started container keeps running (default) or exits.
 */
export class FakeDocker {
  containers = new Map<string, FakeContainer>();
  images = new Map<string, string>(); // ref -> id
  imageIds = new Set<string>(); // ids survive re-tagging, like dangling images in Docker
  failPull = new Set<string>();
  onStart: (c: FakeContainer) => 'running' | 'exit' = () => 'running';
  calls: string[] = [];

  modem = {
    followProgress: (stream: Readable, onFinished: (err: Error | null, out: unknown[]) => void, onProgress: (e: unknown) => void) => {
      const out: unknown[] = [];
      stream.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString().split('\n').filter(Boolean)) {
          const obj = JSON.parse(line) as unknown;
          out.push(obj);
          onProgress(obj);
        }
      });
      stream.on('end', () => onFinished(null, out));
    },
  };

  addContainer(name: string, image: string, running = true): FakeContainer {
    const c: FakeContainer = { id: randomBytes(32).toString('hex'), name, image, running, exitCode: 0, env: [], labels: {}, hostConfig: {} };
    this.containers.set(c.id, c);
    return c;
  }

  byName(name: string): FakeContainer | undefined {
    return [...this.containers.values()].find((c) => c.name === name);
  }

  private find(idOrName: string): FakeContainer {
    const c = this.containers.get(idOrName) ?? this.byName(idOrName);
    if (!c) throw notFound(`container: ${idOrName}`);
    return c;
  }

  async ping() {
    return 'OK';
  }

  async listContainers() {
    return [...this.containers.values()].map((c) => ({
      Id: c.id,
      Names: [`/${c.name}`],
      Image: c.image,
      State: c.running ? 'running' : 'exited',
      Status: c.running ? 'Up 1 minute' : 'Exited (0)',
      Created: 1_700_000_000,
      Ports: [],
      Labels: c.labels,
      Mounts: [],
    }));
  }

  async listVolumes() {
    return { Volumes: [] };
  }

  getContainer(idOrName: string) {
    return {
      id: idOrName,
      inspect: async () => {
        const c = this.find(idOrName);
        return {
          Id: c.id,
          Name: `/${c.name}`,
          Image: c.image,
          State: { Status: c.running ? 'running' : 'exited', Running: c.running, Restarting: false, ExitCode: c.exitCode, Error: '' },
          Config: { Image: c.image, Tty: false, Env: c.env, Labels: c.labels },
          HostConfig: c.hostConfig,
          Mounts: [],
          NetworkSettings: { Networks: {} },
        };
      },
      rename: async ({ name }: { name: string }) => {
        const c = this.find(idOrName);
        this.calls.push(`rename ${c.name} -> ${name}`);
        c.name = name;
      },
      stop: async () => {
        const c = this.find(idOrName);
        this.calls.push(`stop ${c.name}`);
        c.running = false;
      },
      start: async () => {
        const c = this.find(idOrName);
        this.calls.push(`start ${c.name}`);
        if (this.onStart(c) === 'running') c.running = true;
        else {
          c.running = false;
          c.exitCode = 1;
        }
      },
      restart: async () => {
        this.find(idOrName).running = true;
      },
      remove: async () => {
        const c = this.find(idOrName);
        this.calls.push(`remove ${c.name}`);
        this.containers.delete(c.id);
      },
      logs: async () => Buffer.alloc(0),
    };
  }

  async createContainer(opts: Docker.ContainerCreateOptions) {
    if (!opts.name) throw new Error('fake requires a name');
    if (this.byName(opts.name)) throw Object.assign(new Error('Conflict'), { statusCode: 409, json: { message: 'name in use' } });
    const c = this.addContainer(opts.name, opts.Image as string, false);
    c.env = opts.Env ?? [];
    c.labels = (opts.Labels as Record<string, string>) ?? {};
    c.hostConfig = (opts.HostConfig as Record<string, unknown>) ?? {};
    this.calls.push(`create ${opts.name} ${String(opts.Image)}`);
    return { id: c.id, start: this.getContainer(c.id).start };
  }

  getImage(ref: string) {
    return {
      inspect: async () => {
        const id = this.images.get(ref) ?? (this.imageIds.has(ref) ? ref : undefined);
        if (!id) throw notFound(`image: ${ref}`);
        return { Id: id, Config: { Env: [], Labels: {} } };
      },
    };
  }

  async pull(ref: string) {
    this.calls.push(`pull ${ref}`);
    if (this.failPull.has(ref)) {
      return Readable.from([JSON.stringify({ error: `manifest for ${ref} not found`, errorDetail: { message: `manifest for ${ref} not found` } }) + '\n']);
    }
    const id = `sha256:${randomBytes(32).toString('hex')}`;
    this.images.set(ref, id);
    this.imageIds.add(id);
    return Readable.from([JSON.stringify({ status: 'Pulling from library' }) + '\n', JSON.stringify({ status: 'Download complete' }) + '\n']);
  }

  getNetwork() {
    return { connect: async () => undefined };
  }
}
