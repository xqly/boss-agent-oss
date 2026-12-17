import assert from 'node:assert/strict';
import { request } from 'node:http';
import { describe, it } from 'node:test';
import { english } from '@boss/i18n';
import type { NodeUpdate } from '@boss/protocol';
import { HubUpdateError, type HubSelfUpdate, type HubUpdateCheck, type HubUpdateStarted, type HubUpdateStatus, type HubUpdateView } from './self-update.js';
import { HubStore } from './store.js';
import { call, enrol, FakeNode, signIn, startHub, until } from './test-harness.js';

const old = 'a'.repeat(40);
const target = 'b'.repeat(40);
const build = { commit: old, dirty: false };
const job: HubUpdateView = {
  update_id: '2c9b3a1e-7d4f-4b8a-9c1d-5e6f7a8b9c0d', from_commit: old, target_commit: target, stage: 'preparing', error_key: null,
  requested_by: 'boss', shared_node: true, created_at: 1, updated_at: 1,
};
const checked: HubUpdateCheck = {
  build, branch: 'main', target: { commit: target, subject: 'the newest' }, behind: 1, commits: [{ commit: target, subject: 'the newest' }],
  current: false, shared_node: true, checked_at: 1,
};

/** Stands in for the composer's updater: the API only routes, authorises and maps refusals. */
class FakeUpdater implements HubSelfUpdate {
  active = false;
  failure: Error | null = null;
  result: HubUpdateStarted = { update: job };
  readonly started: Array<[string, string]> = [];
  async status(): Promise<HubUpdateStatus> {
    return { build, supported: true, reason_key: null, update: this.active ? job : null };
  }
  async check(): Promise<HubUpdateCheck> {
    if (this.failure) throw this.failure;
    return checked;
  }
  async start(commit: string, requestedBy: string): Promise<HubUpdateStarted> {
    this.started.push([commit, requestedBy]);
    if (this.failure) throw this.failure;
    return this.result;
  }
}

describe('the Hub’s own update, through the API', () => {
  it('requires update permission: unknown paths, then permissions, then methods', async (t) => {
    const selfUpdate = new FakeUpdater();
    const hub = await startHub({ build, selfUpdate });
    t.after(() => hub.stop());
    const admin = signIn(hub.store, 'boss', 'admin');
    assert.equal((await call(hub, 'GET', '/api/v1/hub/update', { token: null })).status, 401);
    assert.equal((await call(hub, 'GET', '/api/v1/hub/update/nonsense')).status, 404);
    const user = await call(hub, 'GET', '/api/v1/hub/update');
    assert.deepEqual([user.status, user.json.error.code], [403, 'update_forbidden']);
    assert.equal((await call(hub, 'POST', '/api/v1/hub/update', { body: { commit: target } })).status, 403);
    assert.equal((await call(hub, 'POST', '/api/v1/hub/update/check', { body: {} })).status, 403);
    assert.deepEqual(selfUpdate.started, [], 'an unprivileged User never starts one');
    assert.equal((await call(hub, 'PUT', '/api/v1/hub/update', { token: admin.token, body: {} })).status, 405);
    assert.equal((await call(hub, 'GET', '/api/v1/hub/update/check', { token: admin.token })).status, 405);
    assert.equal((await call(hub, 'POST', '/api/v1/hub/metrics', { token: admin.token, body: {} })).status, 405, 'the other Hub resources stay read-only');
    const status = await call(hub, 'GET', '/api/v1/hub/update', { token: admin.token });
    assert.deepEqual(status.json, { build, supported: true, reason_key: null, update: null });
    assert.equal(status.headers.get('cache-control'), 'no-store');
  });

  it('lets multiple Users update under their own names, without exposing other Hub resources or Nodes', async (t) => {
    const selfUpdate = new FakeUpdater();
    const hub = await startHub({ build, selfUpdate });
    t.after(() => hub.stop());
    const admin = signIn(hub.store, 'boss', 'admin').token;
    const ann = signIn(hub.store, 'ann');
    enrol(hub.store, 'private', ann.user.id);
    for (const [username, token] of [['operator', hub.token], ['ann', ann.token]]) {
      assert.equal((await call(hub, 'PUT', `/api/v1/users/${username}/permissions`, { token: admin, body: { update: true } })).status, 200);
      assert.equal((await call(hub, 'GET', '/api/v1/hub/update', { token })).status, 200);
      assert.equal((await call(hub, 'POST', '/api/v1/hub/update/check', { token, body: {} })).status, 200);
      assert.equal((await call(hub, 'POST', '/api/v1/hub/update', { token, body: { commit: target } })).status, 202);
      for (const path of ['/api/v1/hub/logs', '/api/v1/hub/metrics', '/api/v1/users']) {
        assert.equal((await call(hub, 'GET', path, { token })).status, 403, path);
      }
    }
    assert.deepEqual(selfUpdate.started, [[target, 'operator'], [target, 'ann']]);
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/private/inventory')).status, 404);
    await call(hub, 'PUT', '/api/v1/users/operator/permissions', { token: admin, body: { update: false } });
    for (const [method, path, body] of [
      ['GET', '/api/v1/hub/update', undefined], ['POST', '/api/v1/hub/update/check', {}], ['POST', '/api/v1/hub/update', { commit: target }],
    ] as const) {
      assert.equal((await call(hub, method, path, { body })).status, 403);
    }
    assert.equal((await call(hub, 'GET', '/api/v1/hub/update', { token: ann.token })).status, 200);
    assert.equal(selfUpdate.started.length, 2, 'revocation does not start or cancel a job');
  });

  for (const path of ['/api/v1/hub/update/check', '/api/v1/hub/update']) {
    it(`rechecks permission after waiting for the body of ${path}`, async (t) => {
      const selfUpdate = new FakeUpdater();
      const hub = await startHub({ build, selfUpdate });
      let client: ReturnType<typeof request> | undefined;
      t.after(() => { client?.destroy(); return hub.stop(); });
      const admin = signIn(hub.store, 'boss', 'admin').token;
      hub.store.setUpdatePermission(hub.user.id, true);
      const original = hub.store.signedIn.bind(hub.store);
      let authenticated = false;
      hub.store.signedIn = (...args) => {
        const found = original(...args);
        if (found?.user.id === hub.user.id) authenticated = true;
        return found;
      };
      const body = path.endsWith('/check') ? '{}' : JSON.stringify({ commit: target });
      const response = new Promise<number>((resolve, reject) => {
        client = request(hub.base + path, {
          method: 'POST', headers: { Authorization: `Bearer ${hub.token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode!)); });
        client.on('error', reject);
        client.write(body.slice(0, -1));
      });
      await until(() => authenticated);
      await call(hub, 'PUT', '/api/v1/users/operator/permissions', { token: admin, body: { update: false } });
      client!.end(body.slice(-1));
      assert.equal(await response, 403);
      assert.deepEqual(selfUpdate.started, []);
    });
  }

  it('checks, and starts only a well-formed commit, naming the Admin who asked', async (t) => {
    const selfUpdate = new FakeUpdater();
    const hub = await startHub({ build, selfUpdate });
    t.after(() => hub.stop());
    const { token } = signIn(hub.store, 'boss', 'admin');
    const check = await call(hub, 'POST', '/api/v1/hub/update/check', { token, body: {} });
    // With it, who follows: the Admin learns how many, here none (ADR-0042).
    assert.deepEqual([check.status, check.json.check], [200, { ...checked, follow: { count: 0 } }]);
    for (const body of [{}, { commit: 'main' }, { commit: target.toUpperCase() }, { commit: target, branch: 'main' }, { commit: target, command: 'rm -rf /' }]) {
      assert.equal((await call(hub, 'POST', '/api/v1/hub/update', { token, body })).status, 400, JSON.stringify(body));
    }
    assert.deepEqual(selfUpdate.started, []);
    const started = await call(hub, 'POST', '/api/v1/hub/update', { token, body: { commit: target } });
    assert.deepEqual([started.status, started.json.update], [202, job]);
    assert.deepEqual(selfUpdate.started, [[target, 'boss']]);
    selfUpdate.result = { already_current: true };
    const current = await call(hub, 'POST', '/api/v1/hub/update', { token, body: { commit: target } });
    assert.deepEqual([current.status, current.json], [200, { already_current: true }]);
  });

  it('answers refusals as translated 409s, never as the statuses a watching page reads as a restart', async (t) => {
    const selfUpdate = new FakeUpdater();
    const hub = await startHub({ build, selfUpdate });
    t.after(() => hub.stop());
    const { token } = signIn(hub.store, 'boss', 'admin');
    selfUpdate.failure = new HubUpdateError(409, 'hub_update_refused', 'hubUpdate.dirty');
    const dirty = await call(hub, 'POST', '/api/v1/hub/update/check', { token, body: {} });
    assert.deepEqual([dirty.status, dirty.json.error], [409, { code: 'hub_update_refused', message: english.t('hubUpdate.dirty'), key: 'hubUpdate.dirty' }]);
    selfUpdate.failure = new HubUpdateError(409, 'update_running', 'hubUpdate.running', { update: job });
    const running = await call(hub, 'POST', '/api/v1/hub/update', { token, body: { commit: target } });
    assert.deepEqual([running.status, running.json.error.key, running.json.update], [409, 'hubUpdate.running', job]);
  });

  it('says plainly when this Hub has no updater', async (t) => {
    const hub = await startHub({ build });
    t.after(() => hub.stop());
    const { token } = signIn(hub.store, 'boss', 'admin');
    const status = await call(hub, 'GET', '/api/v1/hub/update', { token });
    assert.deepEqual(status.json, { build, supported: false, reason_key: 'hubUpdate.unsupported', update: null });
    for (const [path, body] of [['/api/v1/hub/update/check', {}], ['/api/v1/hub/update', { commit: target }]] as const) {
      const refused = await call(hub, 'POST', path, { token, body });
      assert.deepEqual([refused.status, refused.json.error.key], [409, 'hubUpdate.unsupported']);
    }
  });

  it('holds Node updates back while the Hub updates itself', async (t) => {
    const selfUpdate = new FakeUpdater();
    const hub = await startHub({ build: { commit: target, dirty: false }, selfUpdate });
    t.after(() => hub.stop());
    const token = enrol(hub.store, 'alpha');
    const node = await FakeNode.connect(hub.wsBase, token, { features: ['node.update'], build });
    t.after(() => node.close());
    await until(() => hub.server.registry.updateReady('alpha'));
    selfUpdate.active = true;
    const refused = await call(hub, 'POST', '/api/v1/nodes/alpha/updates', { body: {} });
    assert.deepEqual([refused.status, refused.json.error.code, refused.json.error.key], [409, 'hub_updating', 'web.updates.hubUpdating']);
    assert.equal(hub.store.nodeUpdate('alpha'), null, 'nothing is recorded or sent');
    selfUpdate.active = false;
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/updates', { body: {} })).status, 202);
    assert.equal((await node.next('node.update')).commit, target);
  });
});

describe('Node updates that hold the Hub’s own back', () => {
  it('counts only jobs under way that reported in the last minute', () => {
    const store = new HubStore(':memory:');
    const now = 10_000_000;
    const begin = (node: string, stage: NodeUpdate['stage'], age: number) => {
      enrol(store, node);
      assert.ok(store.beginNodeUpdate({ node, update_id: `00000000-0000-4000-8000-00000000000${node.length}`, target_commit: target, stage, seq: 1, error_key: null, created_at: now - age, updated_at: now - age }));
    };
    begin('a', 'downloading', 5_000);
    begin('bb', 'installing', 61_000);
    begin('ccc', 'unconfirmed', 1_000);
    begin('dddd', 'succeeded', 1_000);
    begin('eeeee', 'verifying', 59_000);
    assert.deepEqual(store.activeNodeUpdates(now).map(({ node }) => node).sort(), ['a', 'eeeee']);
    store.close();
  });
});
