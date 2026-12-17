import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { createLogger, silentLogger } from '@boss/protocol';
import { LarkApi } from './api.js';
import { safeSdkLogger, sdkHttp } from './sdk.js';

describe('SDK request boundaries', () => {
  it('does not forward raw request/error objects into the application log', async () => {
    const lines: string[] = [];
    const logger = safeSdkLogger(createLogger({ write: (line) => lines.push(line) }));
    await logger.error({ config: { data: { app_secret: 'private-test-marker' } } });
    await logger.warn('private-test-marker');
    assert.ok(lines.length > 0);
    assert.equal(lines.join('').includes('private-test-marker'), false);
  });

  it('uses the safe logger during a real failed credential HTTP exchange', async (t) => {
    const lines: string[] = [];
    for (const method of ['log', 'warn', 'error', 'info', 'debug', 'trace'] as const) {
      t.mock.method(console, method, (...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    }
    const server = createServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 1, msg: 'request refused' }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    t.after(() => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }));
    const port = (server.address() as AddressInfo).port;
    const api = new LarkApi({
      appId: 'cli_sdk_log_test', appSecret: 'private-test-marker', domain: 'feishu',
      apiBaseUrl: `http://127.0.0.1:${port}`, logger: silentLogger,
    });
    await api.botName().catch(() => null);
    assert.equal(lines.join('').includes('private-test-marker'), false);
    assert.equal(lines.length, 0, 'the SDK must not bypass the provided logger');
  });

  it('retains SDK response decoding and supports bounded requests without changing shared defaults', async (t) => {
    const server = createServer((req, res) => {
      if (req.url === '/hang') return;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    t.after(() => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    assert.deepEqual(await sdkHttp.get(`${base}/ok`), { ok: true });
    await assert.rejects(sdkHttp.get(`${base}/hang`, { timeout: 30 }), /timeout/);
  });
});
