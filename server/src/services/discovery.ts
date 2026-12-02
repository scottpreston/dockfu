import path from 'node:path';
import type Docker from 'dockerode';
import { isMap, isScalar, isSeq, parseDocument, stringify as stringifyYaml, type Document } from 'yaml';
import type { Ctx, Principal } from '../context.js';
import { badRequest, notFound } from '../errors.js';
import { NAME_RE, type AppSpec } from './appSpec.js';
import { adoptContainer, appExists, specFromContainer } from './apps.js';
import { ensureHelperImage } from './backups.js';
import { inspectContainer, listContainers, type ContainerSummary } from './containers.js';
import { createStack, stackExists } from './stacks.js';

/*
 * Discovery finds what is running on the host but not managed by DockFu: compose projects
 * (including Portainer stacks) and plain containers. Import turns compose projects into stacks
 * and plain containers into apps. Nothing is started, stopped or recreated by import.
 *
 * Compose files are read through Docker, not DockFu's own filesystem: a short-lived helper
 * container mounts the folder (or Portainer's data volume) read-only and DockFu copies the
 * file out. When the files can't be read, the compose file is generated from the running
 * containers instead, and flagged for review.
 */

const L = {
  project: 'com.docker.compose.project',
  service: 'com.docker.compose.service',
  oneoff: 'com.docker.compose.oneoff',
  workingDir: 'com.docker.compose.project.working_dir',
  configFiles: 'com.docker.compose.project.config_files',
  envFile: 'com.docker.compose.project.environment_file',
};

const PORTAINER_IMAGE = /(^|\/)portainer\/(portainer-ce|portainer-ee|portainer|agent)(:|@|$)/;
const isPortainer = (image: string) => PORTAINER_IMAGE.test(image);

export type ProjectStatus = 'importable' | 'managed' | 'portainer' | 'dockfu' | 'invalid_name';
export type ContainerStatus = 'adoptable' | 'portainer' | 'invalid_name';

export type DiscoveredProject = {
  name: string;
  /** Where the compose files live: Portainer's data volume or a folder on the host. */
  origin: 'portainer' | 'host';
  workingDir: string | null;
  configFiles: string[];
  services: { service: string; container: string; state: string }[];
  status: ProjectStatus;
  reason: string | null;
};

export type DiscoveredContainer = {
  id: string;
  name: string;
  image: string;
  state: string;
  status: ContainerStatus;
  reason: string | null;
};

export type ProjectPreview = {
  name: string;
  /** files: read from the project's compose files · generated: rebuilt from the running containers */
  source: 'files' | 'generated';
  compose: string;
  env: string;
  /** Files actually read (as the compose labels name them). */
  filesRead: string[];
  warnings: string[];
};

// --- discovery ---------------------------------------------------------------------------

type PortainerMount = { destination: string; type: 'volume' | 'bind'; source: string };

/** Mounts of Portainer containers, used to find stack files that live in Portainer's data volume. */
async function portainerMounts(ctx: Ctx, all: ContainerSummary[]): Promise<PortainerMount[]> {
  const mounts: PortainerMount[] = [];
  for (const c of all.filter((x) => isPortainer(x.image))) {
    const info = await inspectContainer(ctx, c.id);
    for (const m of info.Mounts) {
      if (m.Type !== 'volume' && m.Type !== 'bind') continue; // tmpfs/npipe hold no stack files
      const source = m.Type === 'volume' ? m.Name : m.Source;
      if (!source) throw new Error(`Portainer container "${c.name}" has a ${m.Type} mount at ${m.Destination} without a source`);
      mounts.push({ destination: m.Destination.replace(/\/+$/, ''), type: m.Type, source });
    }
  }
  return mounts;
}

function portainerMountFor(mounts: PortainerMount[], file: string): PortainerMount | undefined {
  return mounts.find((m) => file.startsWith(`${m.destination}/`));
}

function splitList(value: string | undefined): string[] {
  if (value === undefined || value === '') return [];
  return value.split(',').map((s) => s.trim());
}

type ProjectGroup = { name: string; containers: ContainerSummary[] };

function groupProjects(all: ContainerSummary[]): ProjectGroup[] {
  const groups = new Map<string, ContainerSummary[]>();
  for (const c of all) {
    const project = c.labels[L.project];
    if (project === undefined || c.labels[L.oneoff] === 'True') continue; // `compose run` one-offs aren't part of the project
    groups.set(project, [...(groups.get(project) ?? []), c]);
  }
  return [...groups.entries()].map(([name, containers]) => ({ name, containers })).sort((a, b) => a.name.localeCompare(b.name));
}

function projectStatus(ctx: Ctx, g: ProjectGroup): { status: ProjectStatus; reason: string | null } {
  if (stackExists(ctx, g.name)) return { status: 'managed', reason: 'Already a DockFu stack' };
  if (g.containers.some((c) => c.isSelf)) return { status: 'dockfu', reason: 'This project runs DockFu itself' };
  if (g.containers.some((c) => isPortainer(c.image))) return { status: 'portainer', reason: 'This project runs Portainer' };
  if (!NAME_RE.test(g.name)) return { status: 'invalid_name', reason: `"${g.name}" is not a valid stack name` };
  return { status: 'importable', reason: null };
}

function describeProject(ctx: Ctx, g: ProjectGroup, mounts: PortainerMount[]): DiscoveredProject {
  const labels = g.containers[0]?.labels;
  if (!labels) throw new Error(`Compose project "${g.name}" has no containers`);
  const configFiles = splitList(labels[L.configFiles]);
  const first = configFiles[0];
  return {
    name: g.name,
    origin: first !== undefined && portainerMountFor(mounts, first) ? 'portainer' : 'host',
    workingDir: labels[L.workingDir] ?? null,
    configFiles,
    services: g.containers.map((c) => ({ service: c.labels[L.service] ?? '?', container: c.name, state: c.state })),
    ...projectStatus(ctx, g),
  };
}

function describeContainer(ctx: Ctx, c: ContainerSummary): DiscoveredContainer | null {
  // Not candidates at all: compose containers (listed under projects), DockFu itself,
  // its apps (and their -dockfu-prev copies) and its helper containers.
  if (c.labels[L.project] !== undefined || c.isSelf || c.labels['dockfu.app'] !== undefined || c.labels['dockfu.helper'] !== undefined) {
    return null;
  }
  const base = { id: c.id, name: c.name, image: c.image, state: c.state };
  if (isPortainer(c.image)) return { ...base, status: 'portainer', reason: 'This is Portainer' };
  if (!NAME_RE.test(c.name) || appExists(ctx, c.name)) {
    return { ...base, status: 'invalid_name', reason: appExists(ctx, c.name) ? `An app named "${c.name}" already exists` : `"${c.name}" is not a valid app name` };
  }
  return { ...base, status: 'adoptable', reason: null };
}

export async function discover(ctx: Ctx): Promise<{ projects: DiscoveredProject[]; containers: DiscoveredContainer[] }> {
  const all = await listContainers(ctx);
  const mounts = await portainerMounts(ctx, all);
  const projects = groupProjects(all).map((g) => describeProject(ctx, g, mounts));
  const containers = all.map((c) => describeContainer(ctx, c)).filter((c): c is DiscoveredContainer => c !== null);
  return { projects, containers };
}

// --- reading files through a helper container ---------------------------------------------

const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** Returns the content of the single regular file in a tar archive (as produced by `docker cp` of one file). */
export function extractSingleFile(tar: Buffer, what: string): Buffer {
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const sizeField = header.toString('ascii', 124, 136).replace(/\0.*$/s, '').trim();
    const size = parseInt(sizeField, 8);
    if (Number.isNaN(size)) throw new Error(`Malformed tar header while reading ${what}`);
    const type = String.fromCharCode(header[156] as number);
    const start = offset + 512;
    if (type === '0' || type === '\0') return tar.subarray(start, start + size);
    if (type === '2' || type === '1') throw new Error(`${what} is a link; DockFu can't follow links outside the folder it reads`);
    if (type === '5') throw new Error(`${what} is a directory, not a file`);
    offset = start + Math.ceil(size / 512) * 512; // PAX/GNU extension headers precede the real entry
  }
  throw new Error(`No file found in the archive for ${what}`);
}

async function streamToBuffer(stream: NodeJS.ReadableStream, what: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += b.length;
    if (total > MAX_FILE_BYTES + 4096) throw new Error(`${what} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`);
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

type FileLocation = { mount: Docker.MountSettings; inner: string };

/** Where a file named in compose labels can be read from: inside Portainer's data mount, or the host folder. */
function locate(file: string, mounts: PortainerMount[]): FileLocation {
  const pm = portainerMountFor(mounts, file);
  if (pm) {
    return { mount: { Type: pm.type, Source: pm.source, Target: '/src', ReadOnly: true }, inner: path.posix.join('/src', file.slice(pm.destination.length + 1)) };
  }
  // Bind type (not Binds) so Docker refuses a missing folder instead of creating an empty one on the host.
  return { mount: { Type: 'bind', Source: path.posix.dirname(file), Target: '/src', ReadOnly: true }, inner: path.posix.join('/src', path.posix.basename(file)) };
}

/** Reads one file through a helper container. Returns null when the file or its folder doesn't exist (documented absence). */
async function readHostFile(ctx: Ctx, file: string, mounts: PortainerMount[]): Promise<string | null> {
  const loc = locate(file, mounts);
  await ensureHelperImage(ctx);
  let helper: Docker.Container;
  try {
    helper = await ctx.host.docker.createContainer({
      Image: ctx.config.helperImage,
      Cmd: ['true'],
      Labels: { 'dockfu.helper': 'true' },
      HostConfig: { Mounts: [loc.mount] },
    });
  } catch (err) {
    if (isMissingSource(err)) return null;
    throw err;
  }
  try {
    const stream = await helper.getArchive({ path: loc.inner });
    const content = extractSingleFile(await streamToBuffer(stream, file), file);
    if (content.length > MAX_FILE_BYTES) throw new Error(`${file} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`);
    return content.toString('utf8');
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return null;
    throw err;
  } finally {
    await helper.remove({ force: true });
  }
}

function isMissingSource(err: unknown): boolean {
  const e = err as { statusCode?: number; json?: { message?: string } | null; message?: string };
  const message = e.json?.message ?? e.message ?? '';
  return e.statusCode === 400 && /does not exist|no such file/i.test(message);
}

// --- rewriting a compose file for its new home --------------------------------------------

const isRelative = (p: string) => p === '.' || p === '..' || p.startsWith('./') || p.startsWith('../');
const isRemoteContext = (p: string) => /^(https?:\/\/|git@|git:\/\/|ssh:\/\/|github\.com\/)/.test(p);

/**
 * Compose resolves relative paths against the project folder. After import that folder is
 * DockFu's stack folder, so:
 * - relative bind mounts are rewritten to the absolute path they resolved to when the project
 *   was deployed (keeps the running containers' data and their config hash);
 * - anything compose itself must read (env_file, local build contexts, configs/secrets files)
 *   is reported, because DockFu's compose can't see the original folder.
 */
function adaptCompose(doc: Document, workingDir: string | null, warnings: string[]) {
  const services = doc.get('services');
  if (!isMap(services)) throw badRequest('compose file has no "services" map');
  for (const pair of services.items) {
    const svcName = String(isScalar(pair.key) ? pair.key.value : pair.key);
    const svc = pair.value;
    if (!isMap(svc)) throw badRequest(`Service "${svcName}" in the compose file is not a map`);

    const volumes = svc.get('volumes');
    if (isSeq(volumes)) {
      for (const item of volumes.items) {
        if (isScalar(item) && typeof item.value === 'string') {
          const [source, ...rest] = item.value.split(':');
          if (source === undefined || rest.length === 0) continue; // anonymous volume ("/data"): no host path
          if (source.startsWith('~')) warnings.push(`Service "${svcName}": volume "${item.value}" uses ~, which now means DockFu's home directory; use an absolute path.`);
          if (!isRelative(source)) continue;
          if (workingDir === null) {
            warnings.push(`Service "${svcName}": relative volume "${item.value}" can't be resolved because the project folder is unknown; make it absolute.`);
            continue;
          }
          item.value = [path.posix.resolve(workingDir, source), ...rest].join(':');
        } else if (isMap(item) && item.get('type') === 'bind') {
          const source = item.get('source');
          if (typeof source !== 'string' || !isRelative(source)) continue;
          if (workingDir === null) {
            warnings.push(`Service "${svcName}": relative bind source "${source}" can't be resolved because the project folder is unknown; make it absolute.`);
            continue;
          }
          item.set('source', path.posix.resolve(workingDir, source));
        }
      }
    }

    const envFile = svc.get('env_file');
    if (envFile !== undefined) {
      warnings.push(
        `Service "${svcName}" uses env_file, which DockFu's compose can't read from the original folder. Move those variables into "environment:" (or the stack .env with \${VAR} references) before Up.`,
      );
    }

    const build = svc.get('build');
    const context = isMap(build) ? build.get('context') : build;
    if (typeof context === 'string' && !isRemoteContext(context)) {
      warnings.push(`Service "${svcName}" builds from the local folder "${context}", which DockFu can't see. Use a git URL as the build context, or build and push the image elsewhere.`);
    }
  }

  for (const section of ['configs', 'secrets'] as const) {
    const top = doc.get(section);
    if (!isMap(top)) continue;
    for (const pair of top.items) {
      if (isMap(pair.value) && pair.value.get('file') !== undefined) {
        warnings.push(`Top-level ${section} "${String(isScalar(pair.key) ? pair.key.value : pair.key)}" reads a file DockFu can't see; inline it or mount it as a volume.`);
      }
    }
  }
}

/** Variables referenced as ${VAR} or $VAR without a default. */
function referencedVariables(compose: string): Set<string> {
  const vars = new Set<string>();
  const unescaped = compose.replace(/\$\$/g, '');
  for (const m of unescaped.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)([^}]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = m[1] ?? m[3];
    const modifier = m[2] ?? '';
    if (name === undefined) continue; // the regex always captures one of the two groups
    if (modifier.startsWith(':-') || modifier.startsWith('-')) continue; // has a default
    vars.add(name);
  }
  return vars;
}

function definedVariables(env: string): Set<string> {
  const keys = new Set<string>();
  for (const line of env.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m?.[1]) keys.add(m[1]);
  }
  return keys;
}

// --- generating a compose file from running containers ------------------------------------

/** Escapes "$" so compose doesn't treat literal values from the running container as variables. */
const lit = (s: string) => s.replace(/\$/g, '$$$$');
const litAll = (list: string[]) => list.map(lit);

function serviceFromSpec(spec: AppSpec, project: string, info: Docker.ContainerInspectInfo, top: { volumes: Record<string, unknown>; networks: Record<string, unknown> }) {
  const svc: Record<string, unknown> = { image: spec.image };
  const service = info.Config.Labels?.[L.service];
  const name = info.Name.replace(/^\//, '');
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (service === undefined || !new RegExp(`^${esc(project)}[-_]${esc(service)}[-_]\\d+$`).test(name)) svc.container_name = name;
  if (spec.command) svc.command = litAll(spec.command);
  if (spec.entrypoint) svc.entrypoint = litAll(spec.entrypoint);
  if (spec.env.length) svc.environment = Object.fromEntries(spec.env.map((e) => [e.key, lit(e.value)]));
  if (spec.ports.length) {
    svc.ports = spec.ports.map((p) => `${p.hostIp ? `${p.hostIp}:` : ''}${p.host}:${p.container}${p.protocol === 'udp' ? '/udp' : ''}`);
  }
  if (spec.mounts.length) {
    svc.volumes = spec.mounts.map((m) => {
      if (m.type === 'volume') top.volumes[m.source] = { external: true };
      return `${m.source}:${m.target}${m.readOnly ? ':ro' : ''}`;
    });
  }
  const defaultNet = `${project}_default`;
  const nets = spec.networks.map((n) => (n === defaultNet ? 'default' : n));
  for (const n of nets) if (n !== 'default') top.networks[n] = { external: true };
  if (nets.length && !(nets.length === 1 && nets[0] === 'default')) svc.networks = nets;
  if (spec.restartPolicy !== 'no') svc.restart = spec.restartPolicy;
  if (Object.keys(spec.labels).length) svc.labels = Object.fromEntries(Object.entries(spec.labels).map(([k, v]) => [k, lit(v)]));
  if (spec.user) svc.user = spec.user;
  if (spec.workingDir) svc.working_dir = spec.workingDir;
  if (spec.privileged) svc.privileged = true;
  if (spec.capAdd.length) svc.cap_add = spec.capAdd;
  if (spec.devices.length) svc.devices = spec.devices;
  if (spec.extraHosts.length) svc.extra_hosts = spec.extraHosts;
  if (spec.memoryMb) svc.mem_limit = `${spec.memoryMb}m`;
  if (spec.cpus) svc.cpus = spec.cpus;
  if (spec.healthcheck) {
    const h = spec.healthcheck;
    svc.healthcheck = { test: litAll(h.test), interval: `${h.intervalSeconds}s`, timeout: `${h.timeoutSeconds}s`, retries: h.retries, start_period: `${h.startPeriodSeconds}s` };
  }
  return svc;
}

async function generateCompose(ctx: Ctx, g: ProjectGroup, warnings: string[]): Promise<string> {
  const services: Record<string, unknown> = {};
  const top = { volumes: {} as Record<string, unknown>, networks: {} as Record<string, unknown> };
  for (const c of g.containers) {
    const service = c.labels[L.service];
    if (service === undefined) throw new Error(`Container "${c.name}" in project "${g.name}" has no compose service label`);
    if (services[service] !== undefined) {
      warnings.push(`Service "${service}" has more than one container; "${c.name}" was left out. Set deploy.replicas if you need several.`);
      continue;
    }
    const info = await inspectContainer(ctx, c.id);
    const image = await ctx.host.docker.getImage(info.Image).inspect();
    services[service] = serviceFromSpec(specFromContainer(info, image), g.name, info, top);
  }
  const doc: Record<string, unknown> = { services };
  if (Object.keys(top.volumes).length) doc.volumes = top.volumes;
  if (Object.keys(top.networks).length) doc.networks = top.networks;
  warnings.unshift(
    'Generated from the running containers because the compose files could not be read. Not recovered: depends_on, build, profiles, network aliases, logging, ulimits and other less common settings. Environment values are written into compose.yaml in plain text; move secrets into the stack .env. Review before Up: Up will recreate these containers (volumes and bind mounts keep their data).',
  );
  return `# Generated by DockFu from the running containers of "${g.name}"\n${stringifyYaml(doc)}`;
}

// --- preview & import ----------------------------------------------------------------------

async function findGroup(ctx: Ctx, name: string): Promise<{ group: ProjectGroup; all: ContainerSummary[] }> {
  const all = await listContainers(ctx);
  const group = groupProjects(all).find((g) => g.name === name);
  if (!group) throw notFound(`No running compose project "${name}"`);
  return { group, all };
}

/** Reads (or generates) the compose file and .env a project would be imported with. */
export async function previewProject(ctx: Ctx, name: string): Promise<ProjectPreview> {
  const { group, all } = await findGroup(ctx, name);
  const { status, reason } = projectStatus(ctx, group);
  if (status !== 'importable') throw badRequest(`Project "${name}" can't be imported: ${reason}`);
  const mounts = await portainerMounts(ctx, all);
  const project = describeProject(ctx, group, mounts);
  const warnings: string[] = [];
  const filesRead: string[] = [];

  let compose: string | null = null;
  if (project.configFiles.length > 1) {
    warnings.push(`The project was deployed from ${project.configFiles.length} compose files (${project.configFiles.join(', ')}); DockFu stacks have one, so it was generated instead.`);
  } else if (project.configFiles.length === 0) {
    warnings.push('The containers do not record which compose file created them.');
  } else {
    const file = project.configFiles[0] as string;
    try {
      compose = await readHostFile(ctx, file, mounts);
      if (compose === null) warnings.push(`Compose file ${file} no longer exists.`);
      else filesRead.push(file);
    } catch (err) {
      warnings.push(`Could not read ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let source: ProjectPreview['source'] = 'files';
  if (compose === null) {
    source = 'generated';
    compose = await generateCompose(ctx, group, warnings);
  } else {
    const doc = parseDocument(compose);
    if (doc.errors.length) throw badRequest(`${filesRead[0]} is not valid YAML: ${doc.errors[0]?.message}`);
    adaptCompose(doc, project.workingDir, warnings);
    compose = doc.toString();
  }

  // Variables for ${VAR} interpolation: the env files compose recorded, else the project's .env
  // (and Portainer's stack.env, where Portainer writes stack variables).
  const first = group.containers[0];
  if (!first) throw new Error(`Compose project "${name}" has no containers`);
  let envFiles = splitList(first.labels[L.envFile]);
  if (envFiles.length === 0 && project.workingDir !== null) {
    envFiles = [path.posix.join(project.workingDir, '.env')];
    if (project.origin === 'portainer') envFiles.push(path.posix.join(project.workingDir, 'stack.env'));
  }
  const envParts: string[] = [];
  for (const file of envFiles) {
    const content = await readHostFile(ctx, file, mounts);
    if (content === null) continue; // a project without a .env is normal
    filesRead.push(file);
    envParts.push(`# from ${file}\n${content.trimEnd()}\n`);
  }
  const env = envParts.join('\n');

  const missing = [...referencedVariables(compose)].filter((v) => !definedVariables(env).has(v));
  if (missing.length) {
    warnings.push(
      `compose.yaml uses ${missing.map((v) => `\${${v}}`).join(', ')} but the imported .env doesn't define ${missing.length === 1 ? 'it' : 'them'}. If ${missing.length === 1 ? 'it was' : 'they were'} set another way (for example as Portainer stack variables), add ${missing.length === 1 ? 'it' : 'them'} to the stack's .env before Up, or the containers will be recreated with ${missing.length === 1 ? 'an empty value' : 'empty values'}.`,
    );
  }
  return { name, source, compose, env, filesRead, warnings };
}

export type ImportResult = { name: string; ok: true; warnings: string[]; source?: ProjectPreview['source'] } | { name: string; ok: false; error: string };

/** Imports each project as a stack and each container as an app. Failures are reported per item; nothing is deployed. */
export async function importDiscovered(ctx: Ctx, req: { projects: string[]; containers: string[] }, by: Principal) {
  const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
  const projects: ImportResult[] = [];
  for (const name of req.projects) {
    try {
      const p = await previewProject(ctx, name);
      await createStack(ctx, { name, compose: p.compose, env: p.env }, by);
      projects.push({ name, ok: true, source: p.source, warnings: p.warnings });
    } catch (err) {
      projects.push({ name, ok: false, error: message(err) });
    }
  }
  const containers: ImportResult[] = [];
  for (const name of req.containers) {
    try {
      if (isPortainer((await inspectContainer(ctx, name)).Config.Image)) throw badRequest('Portainer itself is not imported');
      const app = await adoptContainer(ctx, name, by);
      containers.push({ name: app.name, ok: true, warnings: [] });
    } catch (err) {
      containers.push({ name, ok: false, error: message(err) });
    }
  }
  return { projects, containers };
}
