import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { createApiKey } from '../src/services/apikeys.js';
import { setupToken } from '../src/services/auth.js';
import { makeCtx } from './helpers.js';

let ctx: ReturnType<typeof makeCtx>;
let app: FastifyInstance;
let writeKey: string;
let readKey: string;

const appBody = { name: 'whoami', spec: { image: 'traefik/whoami', ports: [{ container: 80, host: 8081 }] } };

beforeEach(async () => {
  ctx = makeCtx();
  app = await buildApp(ctx, { version: 'test', serveWeb: false });
  writeKey = createApiKey(ctx, 'jenkins', 'write').key;
  readKey = createApiKey(ctx, 'grafana', 'read').key;
});

describe('auth', () => {
  it('requires credentials', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/containers' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
    const bad = await app.inject({ method: 'GET', url: '/api/containers', headers: { 'x-api-key': 'dfk_nope' } });
    expect(bad.statusCode).toBe(401);
  });

  it('enforces key scopes', async () => {
    const get = await app.inject({ method: 'GET', url: '/api/containers', headers: { 'x-api-key': readKey } });
    expect(get.statusCode).toBe(200);
    const post = await app.inject({ method: 'POST', url: '/api/apps', headers: { 'x-api-key': readKey }, payload: appBody });
    expect(post.statusCode).toBe(403);
    const keys = await app.inject({ method: 'POST', url: '/api/apikeys', headers: { 'x-api-key': writeKey }, payload: { name: 'x' } });
    expect(keys.statusCode).toBe(403);
    const bearer = await app.inject({ method: 'GET', url: '/api/apps', headers: { authorization: `Bearer ${writeKey}` } });
    expect(bearer.statusCode).toBe(200);
  });

  it('runs first-time setup, login and requires the CSRF header for cookie mutations', async () => {
    let status = await app.inject({ method: 'GET', url: '/api/auth/status' });
    expect(status.json()).toMatchObject({ setup: false, loggedIn: false });

    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'a-long-password', setupToken: setupToken(ctx) } });
    expect(setup.statusCode).toBe(200);
    const again = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'x', password: 'a-long-password', setupToken: setupToken(ctx) } });
    expect(again.statusCode).toBe(409);

    const cookie = setup.cookies.find((c) => c.name === 'dockfu_session');
    expect(cookie?.httpOnly).toBe(true);
    const cookies = { dockfu_session: cookie?.value ?? '' };
    status = await app.inject({ method: 'GET', url: '/api/auth/status', cookies });
    expect(status.json()).toMatchObject({ setup: true, loggedIn: true, username: 'admin' });

    const noCsrf = await app.inject({ method: 'POST', url: '/api/apikeys', cookies, payload: { name: 'ci' } });
    expect(noCsrf.statusCode).toBe(403);
    const created = await app.inject({ method: 'POST', url: '/api/apikeys', cookies, headers: { 'x-dockfu-client': 'web' }, payload: { name: 'ci' } });
    expect(created.statusCode).toBe(201);
    expect(created.json().key).toMatch(/^dfk_/);

    const badLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'wrong-password' } });
    expect(badLogin.statusCode).toBe(401);
  });
});

describe('Jenkins flow', () => {
  it('redeploys with a single request and reports failure with a non-2xx status', async () => {
    const h = { 'x-api-key': writeKey };
    expect((await app.inject({ method: 'POST', url: '/api/apps', headers: h, payload: appBody })).statusCode).toBe(201);

    const ok = await app.inject({ method: 'POST', url: '/api/apps/whoami/redeploy?wait=true', headers: h });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().deployment).toMatchObject({ status: 'succeeded', triggeredBy: 'apikey:jenkins' });
    expect(ok.json().logs.length).toBeGreaterThan(0);

    ctx.fake.failPull.add('traefik/whoami:latest');
    const failed = await app.inject({ method: 'POST', url: '/api/apps/whoami/redeploy?wait=true', headers: h });
    expect(failed.statusCode).toBe(422);
    expect(failed.json().deployment.status).toBe('failed');

    const queued = await app.inject({ method: 'POST', url: '/api/apps/whoami/redeploy', headers: h });
    expect(queued.statusCode).toBe(202);

    const missing = await app.inject({ method: 'POST', url: '/api/apps/nope/redeploy', headers: h });
    expect(missing.statusCode).toBe(404);
  });

  it('validates request bodies', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/apps',
      headers: { 'x-api-key': writeKey },
      payload: { name: 'bad name!', spec: { image: '' } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_failed');
  });

  it('serves an OpenAPI document', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/openapi.json' });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json().paths)).toContain('/api/apps/{name}/redeploy');
  });
});

describe('MCP', () => {
  const rpc = (key: string, method: string, params: unknown) =>
    app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { 'x-api-key': key, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    });

  it('requires an API key', async () => {
    const res = await app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    expect(res.statusCode).toBe(401);
  });

  it('lists tools and runs them with scope checks', async () => {
    const list = await rpc(writeKey, 'tools/list', {});
    expect(list.statusCode).toBe(200);
    const names = (list.json().result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['list_containers', 'redeploy_app', 'rollback_app', 'update_app_env']));

    await app.inject({ method: 'POST', url: '/api/apps', headers: { 'x-api-key': writeKey }, payload: appBody });
    const deploy = await rpc(writeKey, 'tools/call', { name: 'redeploy_app', arguments: { name: 'whoami' } });
    const result = deploy.json().result;
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text).deployment.triggeredBy).toBe('mcp:jenkins');

    const denied = await rpc(readKey, 'tools/call', { name: 'redeploy_app', arguments: { name: 'whoami' } });
    expect(denied.json().result.isError).toBe(true);
    expect(denied.json().result.content[0].text).toMatch(/read-only/);
  });
});
