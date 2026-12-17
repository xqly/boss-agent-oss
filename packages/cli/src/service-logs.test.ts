import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createServiceLog, serviceLogDirectory, type LogEntry } from '@boss/protocol';
import { ServiceLogsError, runServiceLogs } from './service-logs.js';

function fixture(): { home: string; configPath: string } {
  const home = mkdtempSync(join(tmpdir(), 'boss-service-logs-'));
  const configPath = join(home, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    home, socketPath: join(home, 'daemon.sock'), databasePath: join(home, 'boss.db'), auditLogPath: join(home, 'hook-audit.log'),
    projects: [{ name: 'web', cwd: home }],
    connector: { kind: 'telegram', tokenPath: join(home, 'token'), operatorId: 1 },
  }));
  const node = createServiceLog(serviceLogDirectory(home), 'node');
  const runtime = createServiceLog(serviceLogDirectory(home), 'runtime');
  node.write({ ts: 1_000, level: 'info', msg: 'Node starting', fields: { pid: 7 } });
  runtime.write({ ts: 2_000, level: 'debug', msg: 'agent stderr', fields: { text: 'rate limited' } });
  runtime.write({ ts: 3_000, level: 'error', msg: 'Runtime is crashing', fields: { error: 'boom' } });
  return { home, configPath };
}

const failure = async (run: Promise<unknown>): Promise<ServiceLogsError> => {
  try {
    await run;
  } catch (error) {
    assert.ok(error instanceof ServiceLogsError, String(error));
    return error;
  }
  throw new Error('expected a ServiceLogsError');
};

describe('boss service-logs', () => {
  it('reads this machine\'s logs with every service stopped', async () => {
    const { configPath } = fixture();
    const info = await runServiceLogs({ configPath });
    assert.deepEqual(info.entries.map((entry) => entry.msg), ['Node starting', 'Runtime is crashing']);
    assert.deepEqual(info.sources, ['node', 'runtime']);
    const debug = await runServiceLogs({ configPath, level: 'debug', source: 'runtime', grep: 'rate' });
    assert.deepEqual(debug.entries.map((entry) => entry.msg), ['agent stderr']);
    const recent = await runServiceLogs({ configPath, since: '2s', now: 4_500 });
    assert.deepEqual(recent.entries.map((entry) => entry.ts), [3_000]);
    const last = await runServiceLogs({ configPath, lines: '1' });
    assert.equal(last.truncated, true);
    assert.deepEqual(last.entries.map((entry) => entry.ts), [3_000]);
  });

  it('signs in to a Hub, reads a Node\'s log, and signs out again', async () => {
    const { home, configPath } = fixture();
    const passwordPath = join(home, 'hub-password');
    writeFileSync(passwordPath, 'correct horse\n', { mode: 0o600 });
    const entry: LogEntry = { ts: 5, level: 'warn', source: 'runtime', msg: 'agent exited', fields: {} };
    const seen: Array<{ method: string; url: string; authorization: string | null; body: unknown }> = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      seen.push({ method: init?.method ?? 'GET', url, authorization: headers.get('authorization'), body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith('/signin')) return Response.json({ token: 'bau_signed-in' });
      if (url.endsWith('/signout')) return new Response(null, { status: 204 });
      return Response.json({ node: 'alpha', entries: [entry], truncated: false, sources: ['node', 'runtime'], now: 9 });
    }) as typeof globalThis.fetch;

    const report = await runServiceLogs({ configPath, hub: 'https://hub.example/', user: 'ann', passwordPath, node: 'alpha', level: 'debug', lines: '20', source: 'runtime', since: '10', grep: 'exited', fetch });
    assert.deepEqual(report, { entries: [entry], truncated: false, sources: ['node', 'runtime'] });
    assert.deepEqual(seen.map((request) => `${request.method} ${request.url}`), [
      'POST https://hub.example/api/v1/signin',
      'GET https://hub.example/api/v1/nodes/alpha/logs?level=debug&limit=20&source=runtime&since=10&contains=exited',
      'POST https://hub.example/api/v1/signout',
    ]);
    assert.deepEqual(seen[0]!.body, { username: 'ann', password: 'correct horse' });
    assert.equal(seen[1]!.authorization, 'Bearer bau_signed-in');
    assert.equal(seen[2]!.authorization, 'Bearer bau_signed-in');

    seen.length = 0;
    await runServiceLogs({ configPath, hub: 'http://localhost:7878', user: 'admin', passwordPath, fetch });
    assert.equal(seen[1]!.url, 'http://localhost:7878/api/v1/hub/logs?level=info&limit=200');
  });

  it('says what the Hub said when it refuses, and still signs out', async () => {
    const { home, configPath } = fixture();
    const passwordPath = join(home, 'hub-password');
    writeFileSync(passwordPath, 'pw', { mode: 0o600 });
    let signedOut = false;
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/signin')) return Response.json({ token: 'bau_t' });
      if (url.endsWith('/signout')) { signedOut = true; return new Response(null, { status: 204 }); }
      return Response.json({ error: { code: 'node_offline', message: 'Node "alpha" is not connected' } }, { status: 503 });
    }) as typeof globalThis.fetch;
    const refused = await failure(runServiceLogs({ configPath, hub: 'https://hub.example', user: 'ann', passwordPath, node: 'alpha', fetch }));
    assert.equal(refused.key, 'serviceLogs.hubRefused');
    assert.deepEqual(refused.params, { status: 503, message: 'Node "alpha" is not connected' });
    assert.equal(signedOut, true);

    const wrong = (async () => Response.json({ error: { code: 'wrong_password', message: 'that username and password do not match' } }, { status: 401 })) as typeof globalThis.fetch;
    assert.equal((await failure(runServiceLogs({ configPath, hub: 'https://hub.example', user: 'ann', passwordPath, fetch: wrong }))).params.status, 401);
    const down = (async () => { throw new Error('connect ECONNREFUSED'); }) as typeof globalThis.fetch;
    assert.equal((await failure(runServiceLogs({ configPath, hub: 'https://hub.example', user: 'ann', passwordPath, fetch: down }))).key, 'serviceLogs.hubUnreachable');
  });

  it('keeps a password off plain http to another machine, and off the wire when its file is missing', async () => {
    const { home, configPath } = fixture();
    const passwordPath = join(home, 'hub-password');
    writeFileSync(passwordPath, 'pw', { mode: 0o600 });
    let calls = 0;
    const fetch = (async () => { calls++; return Response.json({ token: 'bau_t', entries: [] }); }) as typeof globalThis.fetch;
    assert.equal((await failure(runServiceLogs({ configPath, hub: 'http://hub.example:7878', user: 'ann', passwordPath, fetch }))).key, 'serviceLogs.insecure');
    assert.equal((await failure(runServiceLogs({ configPath, hub: 'https://hub.example', user: 'ann', passwordPath: join(home, 'absent'), fetch }))).key, 'serviceLogs.passwordUnreadable');
    assert.equal(calls, 0);
    await runServiceLogs({ configPath, hub: 'http://hub.example:7878', user: 'ann', passwordPath, insecure: true, fetch });
    assert.equal(calls, 3);
  });
});
