import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createApiKey } from '../src/services/apikeys.js';
import { makeCtx } from './helpers.js';

describe('web UI serving', () => {
  it('serves the SPA for client routes and JSON 404s for API paths', async () => {
    const ctx = makeCtx();
    const webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dockfu-web-'));
    fs.writeFileSync(path.join(webDir, 'index.html'), '<html>dockfu</html>');
    const app = await buildApp({ ...ctx, config: { ...ctx.config, webDir } }, { version: 'test', serveWeb: true });
    const page = await app.inject({ method: 'GET', url: '/apps/whoami' });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('dockfu');
    const { key } = createApiKey(ctx, 'k', 'read');
    const api = await app.inject({ method: 'GET', url: '/api/nope', headers: { 'x-api-key': key } });
    expect(api.statusCode).toBe(404);
    expect(api.json().error).toBe('not_found');
  });

  it('fails loudly when the UI build is missing', async () => {
    const ctx = makeCtx();
    await expect(buildApp({ ...ctx, config: { ...ctx.config, webDir: '/nonexistent' } }, { version: 't', serveWeb: true })).rejects.toThrow(/Web UI not found/);
  });
});
