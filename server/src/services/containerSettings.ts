import type Docker from 'dockerode';
import { z } from 'zod';
import type { Ctx, Principal } from '../context.js';
import { badRequest, conflict } from '../errors.js';
import { saveAppSettings } from './apps.js';
import { inspectContainer } from './containers.js';

/*
 * Settings Docker can change on a running container without recreating it (`docker update`):
 * restart policy, memory/swap limits and CPU limits. Zero means "no limit" / "Docker's default".
 */

export const ContainerSettings = z
  .object({
    restartPolicy: z.enum(['no', 'always', 'unless-stopped', 'on-failure']),
    /** on-failure only: give up after this many restarts; 0 = keep retrying. */
    maxRetries: z.number().int().min(0).default(0),
    /** 0 = no memory limit. */
    memoryMb: z.number().int().min(0),
    /** Memory + swap. 0 = Docker's default (twice the memory limit), -1 = unlimited swap. */
    memorySwapMb: z.number().int().min(-1).default(0),
    /** 0 = no CPU limit. */
    cpus: z.number().min(0),
    /** Relative CPU weight when CPUs are contended; 0 = Docker's default (1024). */
    cpuShares: z.number().int().min(0).default(0),
  })
  .superRefine((s, issue) => {
    if (s.memoryMb !== 0 && s.memoryMb < 6) issue.addIssue({ code: 'custom', path: ['memoryMb'], message: 'Docker needs at least 6 MB' });
    if (s.memorySwapMb > 0 && s.memorySwapMb < s.memoryMb) {
      issue.addIssue({ code: 'custom', path: ['memorySwapMb'], message: 'Memory + swap must be at least the memory limit' });
    }
    if (s.memorySwapMb !== 0 && s.memoryMb === 0) {
      issue.addIssue({ code: 'custom', path: ['memorySwapMb'], message: 'A swap limit needs a memory limit' });
    }
    if (s.maxRetries !== 0 && s.restartPolicy !== 'on-failure') {
      issue.addIssue({ code: 'custom', path: ['maxRetries'], message: 'Max retries only applies to the on-failure policy' });
    }
  });
export type ContainerSettings = z.infer<typeof ContainerSettings>;

const MB = 1048576;

export function settingsFromInspect(info: Docker.ContainerInspectInfo): ContainerSettings {
  const hc = info.HostConfig;
  const name = hc.RestartPolicy?.Name;
  const memory = hc.Memory ?? 0;
  const swap = hc.MemorySwap ?? 0;
  return {
    restartPolicy: name === 'always' || name === 'unless-stopped' || name === 'on-failure' ? name : 'no',
    maxRetries: name === 'on-failure' ? (hc.RestartPolicy?.MaximumRetryCount ?? 0) : 0,
    memoryMb: Math.round(memory / MB),
    // Docker reports its default swap as 2× memory; show that as "default" (0).
    memorySwapMb: memory === 0 || swap === 0 || swap === memory * 2 ? 0 : swap === -1 ? -1 : Math.round(swap / MB),
    cpus: (hc.NanoCpus ?? 0) / 1e9,
    cpuShares: hc.CpuShares === 1024 ? 0 : (hc.CpuShares ?? 0),
  };
}

export type SettingsOwner = { kind: 'app' | 'stack'; name: string } | null;

function ownerOf(info: Docker.ContainerInspectInfo): SettingsOwner {
  const labels = info.Config.Labels ?? {};
  const app = labels['dockfu.app'];
  if (app !== undefined) return { kind: 'app', name: app };
  const stack = labels['com.docker.compose.project'];
  if (stack !== undefined) return { kind: 'stack', name: stack };
  return null;
}

export async function getContainerSettings(ctx: Ctx, idOrName: string): Promise<{ settings: ContainerSettings; owner: SettingsOwner }> {
  const info = await inspectContainer(ctx, idOrName);
  return { settings: settingsFromInspect(info), owner: ownerOf(info) };
}

/** Fields Docker didn't take. Docker treats 0 as "leave unchanged", so an existing limit can't be removed live. */
function notApplied(wanted: ContainerSettings, actual: ContainerSettings): string[] {
  const fields: string[] = [];
  if (wanted.restartPolicy !== actual.restartPolicy || wanted.maxRetries !== actual.maxRetries) fields.push('restart policy');
  if (wanted.memoryMb !== actual.memoryMb) fields.push('memory limit');
  if (wanted.memorySwapMb !== actual.memorySwapMb) fields.push('swap limit');
  if (Math.abs(wanted.cpus - actual.cpus) > 0.001) fields.push('CPU limit');
  if (wanted.cpuShares !== actual.cpuShares) fields.push('CPU shares');
  return fields;
}

export type SettingsUpdate = { settings: ContainerSettings; owner: SettingsOwner; appRevision: number | null; warnings: string[] };

/**
 * Applies settings to the running container. For an app's container the settings are also saved
 * to the app (new revision), so the next deploy keeps them. For a stack's container they apply
 * live only; the stack's compose file still decides on the next Up.
 */
export async function updateContainerSettings(ctx: Ctx, idOrName: string, wanted: ContainerSettings, by: Principal): Promise<SettingsUpdate> {
  const info = await inspectContainer(ctx, idOrName);
  const owner = ownerOf(info);
  if (info.HostConfig.AutoRemove && wanted.restartPolicy !== 'no') {
    throw badRequest('This container was started with --rm (auto-remove), which Docker does not allow together with a restart policy');
  }
  const warnings: string[] = [];

  if (owner?.kind === 'app' && info.Name.endsWith('-dockfu-prev')) {
    throw conflict('This is the previous container kept during a deployment; change the app instead');
  }

  const memory = wanted.memoryMb * MB;
  await ctx.host.docker.getContainer(info.Id).update({
    RestartPolicy: { Name: wanted.restartPolicy === 'no' ? '' : wanted.restartPolicy, MaximumRetryCount: wanted.maxRetries },
    Memory: memory,
    MemorySwap: wanted.memoryMb === 0 ? 0 : wanted.memorySwapMb === 0 ? memory * 2 : wanted.memorySwapMb === -1 ? -1 : wanted.memorySwapMb * MB,
    NanoCpus: Math.round(wanted.cpus * 1e9),
    CpuShares: wanted.cpuShares,
  });

  const actual = settingsFromInspect(await inspectContainer(ctx, info.Id));
  const missing = notApplied(wanted, actual);
  // Saved after the live update succeeded, so a refused update leaves the app unchanged.
  const appRevision = owner?.kind === 'app' ? saveAppSettings(ctx, owner.name, wanted, by) : null;
  if (missing.length) {
    const what = missing.join(', ');
    if (owner?.kind !== 'app') {
      throw conflict(`Docker did not apply: ${what} (the other settings were applied). Removing a limit can't be done on a running container; it needs the container recreated (adopt it as an app, or change the stack's compose file).`);
    }
    warnings.push(`Saved to app "${owner.name}", but Docker did not apply ${what} to the running container (removing a limit needs a recreate). Redeploy the app to apply it.`);
  }
  if (owner?.kind === 'app') {
    warnings.push(`Saved as revision ${appRevision} of app "${owner.name}", so the next deploy keeps these settings.`);
  }
  if (owner?.kind === 'stack') {
    warnings.push(`Applied to the running container only. Stack "${owner.name}" still has its own settings in compose.yaml; the next Up may put them back unless you change them there too.`);
  }
  return { settings: actual, owner, appRevision, warnings };
}
