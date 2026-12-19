import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { event, type ControlCommand } from '@boss/protocol';
import type { ChannelSetup, ChannelView } from './channels.js';
import { metricSample } from './metrics.js';
import { call, connectNode, enrol, nodeReport, signIn, sleep, startHub, until } from './test-harness.js';

describe('system status API', () => {
  it('shows only the signed-in User’s machines and safe channel status; Hub resources stay private', async (t) => {
    const listed: string[] = [];
    const view: ChannelView = {
      definition: { kind: 'one', nameKey: 'web.channels.title', consoleUrl: 'https://example.com', bindingField: 'recipient', fields: [], before: [], after: [] },
      configured: true, enabled: true, running: true, secretSet: true, values: { privateSetting: 'not-for-overview' },
      identity: 'Example app', operator: 'operator-id', pinned: true, checked_at: 1, error: null,
    };
    const channels: ChannelSetup = {
      list(user) { listed.push(user); return [view]; },
      async save() { throw new Error('unused'); }, async test() { throw new Error('unused'); },
      async reconnect() { throw new Error('unused'); }, async remove() { throw new Error('unused'); },
    };
    const hub = await startHub({ channels });
    t.after(() => hub.stop());
    const bob = signIn(hub.store, 'bob');
    const admin = signIn(hub.store, 'admin', 'admin');
    const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
      features: ['node.query'], report: nodeReport('private-host'),
    });
    t.after(() => node.close());
    enrol(hub.store, 'bobbox', bob.user.id);
    await until(() => hub.store.nodeStatus('alpha')?.report != null);
    const res = await call(hub, 'GET', '/api/v1/status');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(res.json.hub, { ok: true, version: 'test-version' });
    assert.deepEqual(res.json.nodes.map((entry: { name: string }) => entry.name), ['alpha']);
    assert.equal(res.json.nodes[0].report.host.hostname, 'private-host');
    assert.deepEqual(res.json.channels, [{
      kind: 'one', name_key: 'web.channels.title', configured: true, enabled: true, running: true,
      starting: false, secret_set: true, identity: 'Example app', operator: 'operator-id',
      pinned: true, checked_at: 1, error: null,
    }]);
    assert.doesNotMatch(res.text, /privateSetting|not-for-overview|token_hash|secretPath/);
    assert.deepEqual(listed, [hub.user.id]);

    const another = await call(hub, 'GET', '/api/v1/status', { token: bob.token });
    assert.deepEqual(another.json.nodes.map((entry: { name: string }) => entry.name), ['bobbox']);
    const adminRes = await call(hub, 'GET', '/api/v1/status', { token: admin.token });
    assert.equal(adminRes.status, 200);
    assert.deepEqual(adminRes.json.hub.counts, { accounts: 3, nodes: 2, online_nodes: 1 });
    assert.equal(adminRes.json.hub.report.service.pid, process.pid);
    assert.ok(adminRes.json.hub.report.resources.memory.total > 0);
    assert.equal(adminRes.json.hub.collection_failed, false);
    assert.equal('nodes' in adminRes.json, false);
    assert.equal('channels' in adminRes.json, false);
    assert.doesNotMatch(adminRes.text, /private-host|privateSetting|operator-id/);
    assert.deepEqual(listed, [hub.user.id, bob.user.id], 'the Admin never reads another account’s channels');
  });

  it('requires the correct sign-in role, validates ranges and keeps public health minimal', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const nodeToken = enrol(hub.store, 'alpha');
    const bob = signIn(hub.store, 'bob');
    const admin = signIn(hub.store, 'admin', 'admin');
    for (const path of ['/api/v1/status', '/api/v1/nodes/alpha/metrics', '/api/v1/hub/metrics']) {
      assert.equal((await call(hub, 'GET', path, { token: null })).status, 401);
      assert.equal((await call(hub, 'GET', path, { token: nodeToken })).status, 403);
    }
    assert.equal((await call(hub, 'GET', '/api/v1/hub/metrics')).status, 403);
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/metrics', { token: bob.token })).status, 404);
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/missing/metrics', { token: bob.token })).status, 404);
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/metrics', { token: admin.token })).status, 403);
    assert.equal((await call(hub, 'POST', '/api/v1/status', { body: {} })).status, 405);
    assert.equal((await call(hub, 'POST', '/api/v1/hub/metrics', { token: admin.token, body: {} })).status, 405);
    for (const range of ['1h', '24h', '7d']) {
      const history = await call(hub, 'GET', `/api/v1/nodes/alpha/metrics?range=${range}`);
      assert.equal(history.status, 200);
      assert.equal(history.json.range, range);
      assert.deepEqual(history.json.points, []);
    }
    const bad = await call(hub, 'GET', '/api/v1/nodes/alpha/metrics?range=30d');
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.key, 'web.status.invalidRange');
    assert.equal((await call(hub, 'GET', '/api/v1/hub/metrics?range=', { token: admin.token })).status, 400);
    const health = await call(hub, 'GET', '/api/v1/health', { token: null });
    // The page's version is no secret: the page itself, served to anyone, carries it.
    assert.deepEqual(Object.keys(health.json).sort(), ['api', 'now', 'ok', 'page', 'version']);
    const status = await call(hub, 'GET', '/api/v1/status');
    assert.equal(status.json.channels_available, false);
    assert.deepEqual(status.json.channels, []);
    hub.store.setDisabled(bob.user.id, true);
    assert.equal((await call(hub, 'GET', '/api/v1/status', { token: bob.token })).status, 401);
  });

  it('serves persisted history for offline Nodes and keeps the Hub history separate', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const admin = signIn(hub.store, 'admin', 'admin');
    enrol(hub.store, 'alpha');
    const row = hub.store.node('alpha')!;
    const report = nodeReport('alpha-host');
    report.resources.cpu = { model: null, speed_mhz: null, usage: 0, sample_ms: 60_000 };
    const now = Date.now();
    hub.store.saveNodeMetric(row, metricSample(report, now - 60_000));
    const history = await call(hub, 'GET', '/api/v1/nodes/alpha/metrics');
    assert.equal(history.status, 200);
    assert.equal(history.json.range, '24h');
    assert.deepEqual(history.json.points[0].cpu, { mean: 0, peak: 0 });
    assert.equal(history.json.points[0].at, now - 60_000);
    const hubHistory = await call(hub, 'GET', '/api/v1/hub/metrics', { token: admin.token });
    assert.equal(hubHistory.status, 200);
    assert.equal(hubHistory.json.points.length, 1);
    assert.equal(hubHistory.json.node, null);
    assert.equal(hubHistory.json.points[0].cpu, null, 'first CPU reading has no baseline');
    hub.store.removeNode('alpha');
    enrol(hub.store, 'alpha');
    assert.deepEqual((await call(hub, 'GET', '/api/v1/nodes/alpha/metrics')).json.points, []);
  });
});

describe('background Node resource history', () => {
  it('collects without page requests, skips old Nodes, and stops after the Hub closes', async (t) => {
    const hub = await startHub({ reportIntervalMs: 30 });
    t.after(() => hub.stop());
    const token = enrol(hub.store, 'alpha');
    const node = await connectNode(hub, 'alpha', token, { features: ['node.query'], report: nodeReport('alpha-host') });
    t.after(() => node.close());
    const old = await connectNode(hub, 'old', enrol(hub.store, 'old'));
    t.after(() => old.close());
    await until(() => hub.store.metricSamples('alpha', hub.user.id, 0, Date.now()).length >= 2);
    assert.equal(old.of('node.query').length, 0);
    assert.deepEqual(hub.store.metricSamples('old', hub.user.id, 0, Date.now()), []);
    const asked = node.of('node.query').length;
    await hub.stop();
    await sleep(80);
    assert.equal(node.of('node.query').length, asked);
  });

  it('coalesces pending reports across timer ticks and manual refreshes', async (t) => {
    const hub = await startHub({ reportIntervalMs: 20 });
    t.after(() => hub.stop());
    const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['node.query'] });
    t.after(() => node.close());
    const first = await node.next('node.query');
    const a = hub.server.registry.refreshReport('alpha');
    const b = hub.server.registry.refreshReport('alpha');
    await sleep(70);
    assert.equal(node.of('node.query').length, 1, 'no overlapping periodic or manual query');
    node.send(event({ type: 'node.result', request_id: first.request_id, report: nodeReport('alpha-host') }));
    await Promise.all([a, b]);
    await until(() => hub.store.metricSamples('alpha', hub.user.id, 0, Date.now()).length === 1);
  });

  it('drops a pending old connection’s report after a name is removed and re-enrolled', async (t) => {
    const hub = await startHub({ reportIntervalMs: 20 });
    t.after(() => hub.stop());
    const old = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['node.query'] });
    t.after(() => old.close());
    const query = await old.next('node.query');
    await sleep(30);
    hub.store.removeNode('alpha');
    const bob = signIn(hub.store, 'bob');
    enrol(hub.store, 'alpha', bob.user.id);
    old.send(event({ type: 'node.result', request_id: query.request_id, report: nodeReport('private-old-host') }));
    await sleep(50);
    assert.equal(hub.store.nodeStatus('alpha'), null);
    assert.deepEqual(hub.store.metricSamples('alpha', bob.user.id, 0, Date.now()), []);
    // The API reports no inherited machine data even before the revoked socket closes.
    const status = await call(hub, 'GET', '/api/v1/status', { token: bob.token });
    assert.equal(status.json.nodes[0].report, null);
  });

  it('leaves a failed query empty and can recover on the next background tick', async (t) => {
    let pending: Extract<ControlCommand, { type: 'node.query' }> | null = null;
    const hub = await startHub({ reportIntervalMs: 20 });
    t.after(() => hub.stop());
    const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
      features: ['node.query'],
      onCommand(command, fake) {
        if (command.type !== 'node.query') return;
        if (pending) fake.send(event({ type: 'node.result', request_id: command.request_id, report: nodeReport('recovered') }));
        else pending = command;
      },
    });
    t.after(() => node.close());
    await node.next('node.query');
    assert.deepEqual(hub.store.metricSamples('alpha', hub.user.id, 0, Date.now()), []);
    await until(() => hub.store.metricSamples('alpha', hub.user.id, 0, Date.now()).length > 0, 'a sample after the first query times out');
    assert.ok(node.of('node.query').length >= 2);
  });
});
