import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type ChannelScan, type ChannelSetup, type ChannelView } from './channels.js';
import { call, enrol, signIn, startHub } from './test-harness.js';

describe('account-scoped channel settings API', () => {
  it('authenticates every action, supplies the calling User, and refuses Admin and Node credentials', async (t) => {
    const calls: Array<{ action: string; user: string; kind?: string }> = [];
    const view: ChannelView = {
      definition: { kind: 'one', nameKey: 'web.channels.title', consoleUrl: 'https://example.com', bindingField: 'recipient', fields: [], before: [], after: [] },
      configured: false, enabled: false, running: false, secretSet: false, values: {},
      identity: null, operator: null, pinned: false, checked_at: null, error: null,
    };
    const channels: ChannelSetup = {
      list(user) { calls.push({ action: 'list', user }); return [view]; },
      async save(user, kind) { calls.push({ action: 'save', user, kind }); return view; },
      async test(user, kind) { calls.push({ action: 'test', user, kind }); return { identity: 'Test app', checked_at: 1 }; },
      async reconnect(user, kind) { calls.push({ action: 'reconnect', user, kind }); return view; },
      async remove(user, kind) { calls.push({ action: 'remove', user, kind }); },
      async beginScan(user, kind) { calls.push({ action: 'beginScan', user, kind }); return scan; },
      scan(user, kind) { calls.push({ action: 'scan', user, kind }); return scan; },
      async cancelScan(user, kind) { calls.push({ action: 'cancelScan', user, kind }); return null; },
    };
    const scan: ChannelScan = {
      id: 'attempt', status: 'waiting', expires_at: 1000,
      verification_url: 'https://example.com/confirm', qr: ['1'], error: null,
    };
    const hub = await startHub({ channels });
    t.after(() => hub.stop());
    const bob = signIn(hub.store, 'bob');
    const admin = signIn(hub.store, 'admin', 'admin');
    const nodeToken = enrol(hub.store, 'alpha');
    const routes: Array<[string, string]> = [
      ['GET', '/api/v1/channels'], ['PUT', '/api/v1/channels/one'],
      ['POST', '/api/v1/channels/one/test'], ['POST', '/api/v1/channels/one/reconnect'],
      ['DELETE', '/api/v1/channels/one'],
      ['GET', '/api/v1/channels/one/scan'], ['POST', '/api/v1/channels/one/scan'],
      ['DELETE', '/api/v1/channels/one/scan'],
    ];
    for (const [method, path] of routes) {
      assert.equal((await call(hub, method, path, { token: null })).status, 401);
      assert.equal((await call(hub, method, path, { token: admin.token })).status, 403);
      assert.equal((await call(hub, method, path, { token: nodeToken })).status, 403);
    }
    assert.equal(calls.length, 0);
    for (const [method, path] of routes) {
      const result = await call(hub, method, path, {
        token: bob.token,
        ...(method === 'GET' ? {} : { body: path.endsWith('/scan') ? {} : { user: hub.user.id } }),
      });
      assert.equal(result.status, method === 'DELETE' && !path.endsWith('/scan') ? 204 : 200);
      if (method === 'GET') assert.match(result.headers.get('cache-control') ?? '', /no-store/);
    }
    assert.ok(calls.every((entry) => entry.user === bob.user.id));
    assert.deepEqual(calls.map((entry) => entry.action), [
      'list', 'save', 'test', 'reconnect', 'remove',
      'scan', 'list', 'beginScan', 'list', 'cancelScan', 'list',
    ]);
    assert.equal((await call(hub, 'POST', '/api/v1/channels/one/scan', { token: bob.token, body: { user: hub.user.id } })).status, 400);
    assert.equal((await call(hub, 'GET', '/api/v1/channels/one')).status, 405);
    assert.equal((await call(hub, 'POST', '/api/v1/channels/one/unknown')).status, 404);
    hub.store.setDisabled(bob.user.id, true);
    assert.equal((await call(hub, 'GET', '/api/v1/channels', { token: bob.token })).status, 401);
  });
});
