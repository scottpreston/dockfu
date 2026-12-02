import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { Cipher, hashPassword, verifyPassword } from '../src/crypto.js';
import { migrate, openDatabase } from '../src/db/index.js';
import { computeStats } from '../src/services/containers.js';
import { withDefaultTag } from '../src/services/images.js';
import { normalizeServer, registryHostOf } from '../src/services/registries.js';
import { TEST_KEY } from './helpers.js';

describe('config', () => {
  it('requires a 32-byte secret key', () => {
    expect(() => loadConfig({})).toThrow(/DOCKFU_SECRET_KEY/);
    expect(() => loadConfig({ DOCKFU_SECRET_KEY: Buffer.alloc(16).toString('base64') })).toThrow(/32 bytes/);
    expect(loadConfig({ DOCKFU_SECRET_KEY: TEST_KEY }).port).toBe(8080);
  });
});

describe('crypto', () => {
  it('round-trips and rejects a different key', () => {
    const a = new Cipher(Buffer.alloc(32, 1));
    const b = new Cipher(Buffer.alloc(32, 2));
    const enc = a.encrypt('hunter2');
    expect(enc).not.toContain('hunter2');
    expect(a.decrypt(enc)).toBe('hunter2');
    expect(() => b.decrypt(enc)).toThrow(/DOCKFU_SECRET_KEY/);
    expect(() => a.decrypt('plain')).toThrow();
  });

  it('hashes and verifies passwords', async () => {
    const h = await hashPassword('correct horse');
    expect(await verifyPassword('correct horse', h)).toBe(true);
    expect(await verifyPassword('wrong horse!', h)).toBe(false);
  });
});

describe('migrator', () => {
  it('applies migrations once', () => {
    const db = openDatabase(':memory:');
    expect(migrate(db).length).toBeGreaterThan(0);
    expect(migrate(db)).toEqual([]);
  });

  it('rejects badly named migration files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-'));
    fs.writeFileSync(path.join(dir, 'oops.sql'), 'SELECT 1;');
    expect(() => migrate(openDatabase(':memory:'), dir)).toThrow(/001_name/);
  });
});

describe('image references', () => {
  it('finds the registry host', () => {
    expect(registryHostOf('nginx')).toBe('docker.io');
    expect(registryHostOf('library/nginx:1')).toBe('docker.io');
    expect(registryHostOf('ghcr.io/me/app:1')).toBe('ghcr.io');
    expect(registryHostOf('registry.lan:5000/app')).toBe('registry.lan:5000');
    expect(registryHostOf('localhost/app')).toBe('localhost');
    expect(normalizeServer('https://index.docker.io/v1/')).toBe('docker.io');
  });

  it('adds :latest only when no tag or digest', () => {
    expect(withDefaultTag('nginx')).toBe('nginx:latest');
    expect(withDefaultTag('nginx:1.27')).toBe('nginx:1.27');
    expect(withDefaultTag('registry.lan:5000/app')).toBe('registry.lan:5000/app:latest');
    expect(withDefaultTag('nginx@sha256:abc')).toBe('nginx@sha256:abc');
  });
});

describe('stats', () => {
  it('computes cpu and memory', () => {
    const s = computeStats({
      cpu_stats: { cpu_usage: { total_usage: 2_000 }, system_cpu_usage: 20_000, online_cpus: 2 },
      precpu_stats: { cpu_usage: { total_usage: 1_000 }, system_cpu_usage: 10_000 },
      memory_stats: { usage: 600, limit: 1000, stats: { inactive_file: 100 } },
      networks: { eth0: { rx_bytes: 5, tx_bytes: 7 } },
    });
    expect(s.cpuPercent).toBe(20);
    expect(s.memoryUsageBytes).toBe(500);
    expect(s.memoryPercent).toBe(50);
    expect(s.networkRxBytes).toBe(5);
  });
});
