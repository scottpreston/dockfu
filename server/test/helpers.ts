import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Docker from 'dockerode';
import { pino } from 'pino';
import { loadConfig } from '../src/config.js';
import type { Ctx, Principal } from '../src/context.js';
import { Cipher } from '../src/crypto.js';
import { migrate, openDatabase } from '../src/db/index.js';
import { FakeDocker } from './fakeDocker.js';

export const TEST_KEY = Buffer.alloc(32, 7).toString('base64');

export function makeCtx(): Ctx & { fake: FakeDocker } {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dockfu-test-'));
  const config = loadConfig({
    DOCKFU_SECRET_KEY: TEST_KEY,
    DOCKFU_DATA_DIR: dataDir,
    DOCKFU_STABILIZE_SECONDS: '0',
    DOCKFU_DEPLOY_TIMEOUT_SECONDS: '5',
  });
  const db = openDatabase(':memory:');
  migrate(db);
  const fake = new FakeDocker();
  return {
    config,
    db,
    host: { id: 'local', docker: fake as unknown as Docker, selfContainerId: null },
    cipher: new Cipher(config.secretKey),
    log: pino({ level: 'silent' }),
    fake,
  };
}

export const admin: Principal = { kind: 'admin', via: 'ui' };
