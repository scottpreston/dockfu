import { describe, expect, it } from 'vitest';
import { createApiKey, authenticateApiKey, regenerateApiKey, revokeApiKey } from '../src/services/apikeys.js';
import { createApp, getApp, getDeploySpec, listRevisions, updateApp, updateAppEnv } from '../src/services/apps.js';
import { AppSpecInput } from '../src/services/appSpec.js';
import { admin, makeCtx } from './helpers.js';

const spec = (extra: Record<string, unknown> = {}) =>
  AppSpecInput.parse({
    image: 'traefik/whoami',
    ports: [{ container: 80, host: 8081 }],
    env: [
      { key: 'MODE', value: 'prod' },
      { key: 'TOKEN', value: 's3cret', secret: true },
    ],
    ...extra,
  });

describe('apps', () => {
  it('encrypts secrets at rest and masks them in responses', async () => {
    const ctx = makeCtx();
    const app = await createApp(ctx, 'whoami', spec(), admin);
    expect(app.spec.env).toEqual([
      { key: 'MODE', value: 'prod', secret: false },
      { key: 'TOKEN', value: null, secret: true },
    ]);
    const raw = (ctx.db.prepare('SELECT spec FROM app_revisions').get() as { spec: string }).spec;
    expect(raw).not.toContain('s3cret');
    expect(getDeploySpec(ctx, 'whoami').spec.env[1]?.value).toBe('s3cret');
  });

  it('keeps a secret when updated with null, and only bumps the revision on change', async () => {
    const ctx = makeCtx();
    await createApp(ctx, 'whoami', spec(), admin);
    const same = spec({ env: [{ key: 'MODE', value: 'prod' }, { key: 'TOKEN', value: null, secret: true }] });
    expect((await updateApp(ctx, 'whoami', same, admin)).currentRevision).toBe(1);
    const changed = spec({ env: [{ key: 'MODE', value: 'dev' }, { key: 'TOKEN', value: null, secret: true }] });
    expect((await updateApp(ctx, 'whoami', changed, admin)).currentRevision).toBe(2);
    expect(getDeploySpec(ctx, 'whoami').spec.env[1]?.value).toBe('s3cret');
    expect(listRevisions(ctx, 'whoami').map((r) => r.revision)).toEqual([2, 1]);
  });

  it('rejects null for a non-secret or unknown secret', async () => {
    const ctx = makeCtx();
    await expect(createApp(ctx, 'a', spec({ env: [{ key: 'X', value: null }] }), admin)).rejects.toThrow(/needs a value/);
    await expect(createApp(ctx, 'b', spec({ env: [{ key: 'X', value: null, secret: true }] }), admin)).rejects.toThrow(/no stored value/);
  });

  it('sets and unsets single env vars', async () => {
    const ctx = makeCtx();
    await createApp(ctx, 'whoami', spec(), admin);
    await updateAppEnv(ctx, 'whoami', { set: { MODE: { value: 'dev' }, NEW: { value: '1' } }, unset: ['TOKEN'] }, admin);
    const app = await getApp(ctx, 'whoami');
    expect(app.currentRevision).toBe(2);
    expect(app.spec.env).toEqual([
      { key: 'MODE', value: 'dev', secret: false },
      { key: 'NEW', value: '1', secret: false },
    ]);
    await expect(updateAppEnv(ctx, 'whoami', { set: {}, unset: ['NOPE'] }, admin)).rejects.toThrow(/no environment variable/);
  });
});

describe('api keys', () => {
  it('authenticates, regenerates and revokes', () => {
    const ctx = makeCtx();
    const { key, apiKey } = createApiKey(ctx, 'jenkins', 'write');
    expect(key.startsWith('dfk_')).toBe(true);
    expect(JSON.stringify(ctx.db.prepare('SELECT * FROM api_keys').all())).not.toContain(key);
    expect(authenticateApiKey(ctx, key).name).toBe('jenkins');
    const regen = regenerateApiKey(ctx, apiKey.id);
    expect(() => authenticateApiKey(ctx, key)).toThrow(/Invalid/);
    expect(authenticateApiKey(ctx, regen.key).id).toBe(apiKey.id);
    revokeApiKey(ctx, apiKey.id);
    expect(() => authenticateApiKey(ctx, regen.key)).toThrow(/revoked/);
    expect(() => createApiKey(ctx, 'jenkins', 'read')).toThrow(/already exists/);
  });
});
