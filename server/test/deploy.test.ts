import { describe, expect, it } from 'vitest';
import { createApp, getApp } from '../src/services/apps.js';
import { AppSpec, AppSpecInput } from '../src/services/appSpec.js';
import { buildCreateOptions, deployApp } from '../src/services/deploy.js';
import { deploymentLogs, getDeployment } from '../src/services/jobs.js';
import { admin, makeCtx } from './helpers.js';

const input = (image = 'traefik/whoami') =>
  AppSpecInput.parse({ image, ports: [{ container: 80, host: 8081 }], env: [{ key: 'A', value: '1' }], networks: ['web', 'db'] });

async function run(ctx: ReturnType<typeof makeCtx>, action: 'deploy' | 'redeploy' | 'rollback', opts: { revision?: number } = {}) {
  const job = deployApp(ctx, 'whoami', action, opts, admin);
  await job.done;
  return getDeployment(ctx, job.id);
}

describe('buildCreateOptions', () => {
  it('maps the spec to Docker create options', () => {
    const spec = AppSpec.parse({
      image: 'x',
      ports: [{ container: 80, host: 8080, hostIp: '127.0.0.1' }],
      mounts: [{ type: 'volume', source: 'data', target: '/data' }],
      networks: ['web', 'db'],
      env: [{ key: 'A', value: 'b=c', secret: true }],
      memoryMb: 256,
    });
    const { options, extraNetworks } = buildCreateOptions('app', spec, 'x:latest', { revision: 3, deploymentId: 9 });
    expect(options.Env).toEqual(['A=b=c']);
    expect(options.HostConfig?.PortBindings).toEqual({ '80/tcp': [{ HostPort: '8080', HostIp: '127.0.0.1' }] });
    expect(options.HostConfig?.NetworkMode).toBe('web');
    expect(options.HostConfig?.Memory).toBe(256 * 1048576);
    expect(options.HostConfig?.RestartPolicy).toEqual({ Name: 'unless-stopped' });
    expect(options.Labels).toMatchObject({ 'dockfu.app': 'app', 'dockfu.revision': '3' });
    expect(extraNetworks).toEqual(['db']);
  });
});

describe('deployApp', () => {
  it('deploys, then redeploys replacing the old container', async () => {
    const ctx = makeCtx();
    await createApp(ctx, 'whoami', input(), admin);
    expect((await run(ctx, 'deploy')).status).toBe('succeeded');
    const first = ctx.fake.byName('whoami');
    expect(first?.running).toBe(true);

    const d = await run(ctx, 'redeploy');
    expect(d.status).toBe('succeeded');
    expect(d.imageRef).toMatch(/^sha256:/);
    const second = ctx.fake.byName('whoami');
    expect(second?.id).not.toBe(first?.id);
    expect(ctx.fake.containers.size).toBe(1);
    expect((await getApp(ctx, 'whoami')).deployedRevision).toBe(1);
  });

  it('restores the previous container when the new one exits', async () => {
    const ctx = makeCtx();
    await createApp(ctx, 'whoami', input(), admin);
    await run(ctx, 'deploy');
    const original = ctx.fake.byName('whoami');

    ctx.fake.onStart = (c) => (c.id === original?.id ? 'running' : 'exit');
    const d = await run(ctx, 'redeploy');
    expect(d.status).toBe('failed');
    expect(d.error).toMatch(/exit code 1/);
    const now = ctx.fake.byName('whoami');
    expect(now?.id).toBe(original?.id);
    expect(now?.running).toBe(true);
    expect(ctx.fake.containers.size).toBe(1);
    expect(deploymentLogs(ctx, d.id).map((l) => l.line)).toContain('Previous container restored');
  });

  it('fails without touching the running container when the pull fails', async () => {
    const ctx = makeCtx();
    await createApp(ctx, 'whoami', input(), admin);
    await run(ctx, 'deploy');
    const original = ctx.fake.byName('whoami');
    ctx.fake.failPull.add('traefik/whoami:latest');
    const d = await run(ctx, 'redeploy');
    expect(d.status).toBe('failed');
    expect(d.error).toMatch(/manifest/);
    expect(ctx.fake.byName('whoami')?.id).toBe(original?.id);
    expect(ctx.fake.calls.filter((c) => c.startsWith('stop')).length).toBe(0);
  });

  it('rolls back to the previous successful deployment with its exact image', async () => {
    const ctx = makeCtx();
    await createApp(ctx, 'whoami', input(), admin);
    const d1 = await run(ctx, 'deploy');
    await run(ctx, 'redeploy'); // new pull -> new image id
    const rb = await run(ctx, 'rollback');
    expect(rb.status).toBe('succeeded');
    expect(rb.imageRef).toBe(d1.imageRef);
    expect(ctx.fake.byName('whoami')?.image).toBe(d1.imageRef);
    expect((await getApp(ctx, 'whoami')).currentRevision).toBe(1); // same spec -> no new revision
  });

  it('rejects rebuild without build config and rollback without history', async () => {
    const ctx = makeCtx();
    await createApp(ctx, 'whoami', input(), admin);
    expect(() => deployApp(ctx, 'whoami', 'rebuild', {}, admin)).toThrow(/no build configuration/);
    expect(() => deployApp(ctx, 'whoami', 'rollback', {}, admin)).toThrow(/no successful deployments/);
  });
});
