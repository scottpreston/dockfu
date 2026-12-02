import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp, deleteApp, getDeploySpec } from '../src/services/apps.js';
import { AppSpecInput } from '../src/services/appSpec.js';
import { applyPendingDbRestore, createBackup, getBackup, listBackups, restoreBackup, RestoreRequest, BackupRequest } from '../src/services/backups.js';
import { createStack, getStackEnv } from '../src/services/stacks.js';
import { admin, makeCtx } from './helpers.js';

describe('backups', () => {
  it('backs up and restores app + stack config including secrets', async () => {
    const ctx = makeCtx();
    await createApp(ctx, 'whoami', AppSpecInput.parse({ image: 'traefik/whoami', env: [{ key: 'T', value: 'tok', secret: true }] }), admin);
    await createStack(ctx, { name: 'mon', compose: 'services:\n  a:\n    image: nginx\n', env: 'PW=x' }, admin);

    const { backup, done } = await createBackup(ctx, BackupRequest.parse({ apps: 'all', stacks: ['mon'], db: true }), admin);
    await done;
    const b = getBackup(ctx, backup.id);
    expect(b.status).toBe('succeeded');
    expect(b.includes).toEqual({ apps: ['whoami'], stacks: ['mon'], volumes: [], db: true });
    expect(listBackups(ctx).map((x) => x.id)).toEqual([backup.id]);
    const configText = fs.readFileSync(path.join(ctx.config.backupsDir, backup.id, 'config.json'), 'utf8');
    expect(configText).not.toContain('tok');

    await deleteApp(ctx, 'whoami', false);
    const res = await restoreBackup(ctx, backup.id, RestoreRequest.parse({ apps: ['whoami'], stacks: 'all', db: true }), admin);
    expect(res.apps).toEqual([{ name: 'whoami', result: 'created' }]);
    expect(res.stacks).toEqual([{ name: 'mon', result: 'unchanged' }]);
    expect(getDeploySpec(ctx, 'whoami').spec.env[0]?.value).toBe('tok');
    expect(getStackEnv(ctx, 'mon')).toBe('PW=x');

    // Staged DB restore is swapped in at the next start.
    const dbPath = path.join(ctx.config.dataDir, 'dockfu.db');
    fs.writeFileSync(dbPath, 'old');
    expect(applyPendingDbRestore(ctx.config.dataDir, dbPath)).toMatch(/before-restore/);
    expect(fs.readFileSync(dbPath).subarray(0, 15).toString()).toBe('SQLite format 3');
  });

  it('rejects empty and unknown selections', async () => {
    const ctx = makeCtx();
    await expect(createBackup(ctx, BackupRequest.parse({}), admin)).rejects.toThrow(/at least one/);
    await expect(createBackup(ctx, BackupRequest.parse({ apps: ['ghost'] }), admin)).rejects.toThrow(/not found/);
    expect(() => getBackup(ctx, '../etc')).toThrow(/Invalid backup id/);
  });
});
