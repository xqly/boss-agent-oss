import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createLogger, createServiceLog, event, sessionDebugId, type LogEntry } from '@boss/protocol';
import { NODE_FEATURES, parseHubFrame, parseNodeFrame } from './wire.js';
import { call, connectNode, enrol, signIn, startHub, until, sessionSummary, type TestHub } from './test-harness.js';

describe('service logs through the Hub', () => {
  const hubs: TestHub[] = [];
  afterEach(async () => { for (const hub of hubs.splice(0)) await hub.stop(); });
  const entry: LogEntry = { ts: 1790000000000, level: 'warn', source: 'runtime', msg: 'agent exited', fields: { session_id: 's1' } };

  it('preserves debug IDs in snapshots and live state and finds the same ID in Hub service logs', async (t) => {
    const logDirectory = join(mkdtempSync(join(tmpdir(), 'debug-hub-')), 'logs');
    const logger = createLogger({ write: () => {}, sink: createServiceLog(logDirectory, 'hub').write });
    const hub = await startHub({ logger, logDirectory }); hubs.push(hub);
    const debugId = sessionDebugId('node-a', '/work/app', 's1');
    const historicalId = sessionDebugId('node-a', '/work/app', 'past');
    const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
      inventory: { sessions: [sessionSummary('s1', { debug_id: debugId })] },
      onCommand(c, node) {
        if (c.type === 'history.query') node.send(event({ type: 'history.result', request_id: c.request_id, session_id: c.session_id,
          session: sessionSummary('past', { debug_id: historicalId, state: 'exited', archived_at: 1 }), entries: [], truncated: false }));
      },
    });
    try {
      assert.equal(hub.server.state.session('alpha', 's1')?.debug_id, debugId);
      node.send(event({ type: 'session.created', session_id: 's1', debug_id: debugId, project: 'app', cwd: '/work/app', origin: 'daemon', observed: false, agent_session_id: null }));
      node.send(event({ type: 'turn.started', session_id: 's1', debug_id: debugId, turn_id: 't-debug', trigger: 'user' }));
      await until(() => hub.server.state.session('alpha', 's1')?.state === 'working');
      const sessions = await call(hub, 'GET', '/api/v1/sessions');
      assert.equal(sessions.json.sessions.find((s: { session_id: string }) => s.session_id === 's1').debug_id, debugId);
      const admin = signIn(hub.store, 'admin', 'admin');
      const logs = await call(hub, 'GET', `/api/v1/hub/logs?contains=${debugId}`, { token: admin.token });
      assert.equal(logs.status, 200, logs.text);
      assert.deepEqual(logs.json.entries.map((e: LogEntry) => e.fields.event), ['session.created', 'turn.started']);
      assert.ok(logs.json.entries.every((e: LogEntry) => e.fields.debug_id === debugId && e.fields.node === 'alpha' && e.fields.session_id === 's1'));
      const history = await call(hub, 'GET', '/api/v1/nodes/alpha/sessions/past/history');
      assert.equal(history.json.session.debug_id, historicalId);
      assert.equal(hub.server.state.session('alpha', 'past'), null, 'historical work is not added to the live inventory');
      t.mock.method(hub.server.registry, 'query', async () => { throw new Error('history read failed'); });
      assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/sessions/s1/history')).status, 500);
      const failed = await call(hub, 'GET', `/api/v1/hub/logs?contains=${debugId}&level=error`, { token: admin.token });
      assert.equal(failed.json.entries[0]?.msg, 'API request failed');
      assert.equal(failed.json.entries[0]?.fields.debug_id, debugId);
      assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/sessions/past/history')).status, 500);
      const historicalLogs = await call(hub, 'GET', `/api/v1/hub/logs?contains=${historicalId}&level=error`, { token: admin.token });
      assert.equal(historicalLogs.json.entries[0]?.fields.debug_id, historicalId);
    } finally { await node.close(); }
  });

  it('asks the Node for what the query says and returns its answer to the owner alone', async () => {
    const hub = await startHub(); hubs.push(hub);
    const token = enrol(hub.store, 'alpha');
    const node = await connectNode(hub, 'alpha', token, { features: ['logs.query'], onCommand(c, node) {
      if (c.type === 'logs.query') node.send(event({ type: 'logs.result', request_id: c.request_id, result: { entries: [entry], truncated: true, sources: ['node', 'runtime'] } }));
    } });
    const reply = await call(hub, 'GET', '/api/v1/nodes/alpha/logs?level=debug&limit=5&source=runtime,node&since=1000&until=2000&contains=exited');
    assert.equal(reply.status, 200, reply.text);
    assert.deepEqual(reply.json.entries, [entry]);
    assert.equal(reply.json.node, 'alpha');
    assert.equal(reply.json.truncated, true);
    assert.deepEqual(reply.json.sources, ['node', 'runtime']);
    assert.equal(typeof reply.json.now, 'number');
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    assert.deepEqual(node.of('logs.query')[0]!.query, { level: 'debug', limit: 5, sources: ['runtime', 'node'], since: 1000, until: 2000, contains: 'exited' });

    await call(hub, 'GET', '/api/v1/nodes/alpha/logs');
    assert.deepEqual(node.of('logs.query')[1]!.query, { level: 'info', limit: 200, sources: null, since: null, until: null, contains: null });
    // A query's answer belongs to whoever asked, never to the feed.
    assert.equal(JSON.stringify((await call(hub, 'GET', '/api/v1/events')).json).includes('agent exited'), false);

    const other = signIn(hub.store, 'other'); const admin = signIn(hub.store, 'admin', 'admin');
    const before = node.of('logs.query').length;
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/logs', { token: null })).status, 401);
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/logs', { token: other.token })).json.error.code, 'unknown_node');
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/logs', { token: admin.token })).json.error.code, 'users_only');
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/logs', { token })).status, 403);
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/logs')).status, 405);
    for (const bad of ['level=trace', 'limit=0', 'limit=5000', 'source=../x', 'since=soon', `contains=${'x'.repeat(201)}`]) {
      assert.equal((await call(hub, 'GET', `/api/v1/nodes/alpha/logs?${bad}`)).json.error.code, 'bad_request', bad);
    }
    assert.equal(node.of('logs.query').length, before, 'a refused request reached the Node');
    await node.close();
  });

  it('says why when the Node is away, too old, silent or unable to read', async () => {
    const hub = await startHub(); hubs.push(hub);
    const token = enrol(hub.store, 'alpha');
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/logs')).json.error.code, 'node_offline');

    const old = await connectNode(hub, 'alpha', token, { features: [...NODE_FEATURES] });
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/logs')).json.error.code, 'logs_unsupported');
    assert.equal(old.of('logs.query').length, 0);
    await old.close();

    const silent = await connectNode(hub, 'alpha', token, { features: ['logs.query'] });
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/logs')).json.error.code, 'node_timeout');
    await silent.close();

    const broken = await connectNode(hub, 'alpha', token, { features: ['logs.query'], onCommand(c, node) {
      if (c.type === 'logs.query') node.send(event({ type: 'logs.result', request_id: c.request_id, result: { error: 'unavailable' } }));
    } });
    const reply = await call(hub, 'GET', '/api/v1/nodes/alpha/logs');
    assert.equal(reply.status, 422);
    assert.equal(reply.json.error.code, 'logs_unavailable');
    await broken.close();
  });

  it('does not disclose a pending answer after the Node changes hands', async () => {
    const hub = await startHub(); hubs.push(hub);
    const token = enrol(hub.store, 'alpha');
    const other = signIn(hub.store, 'other');
    const node = await connectNode(hub, 'alpha', token, { features: ['logs.query'], onCommand(c, node) {
      if (c.type !== 'logs.query') return;
      hub.store.removeNode('alpha');
      enrol(hub.store, 'alpha', other.user.id);
      node.send(event({ type: 'logs.result', request_id: c.request_id, result: { entries: [entry], truncated: false, sources: ['runtime'] } }));
    } });
    const reply = await call(hub, 'GET', '/api/v1/nodes/alpha/logs');
    assert.notEqual(reply.status, 200);
    assert.equal(reply.text.includes('agent exited'), false);
    await node.close();
  });

  it('gives the Hub\'s own log to the Admin, and to nobody else', async () => {
    const logDirectory = join(mkdtempSync(join(tmpdir(), 'hub-logs-')), 'logs');
    const logger = createLogger({ level: 'error', write: () => {}, component: 'boss-hq', sink: createServiceLog(logDirectory, 'hub').write });
    const hub = await startHub({ logger, logDirectory }); hubs.push(hub);
    const admin = signIn(hub.store, 'admin', 'admin');
    logger.info('Node connected', { node: 'alpha' });
    logger.debug('could not sample Node resources', { node: 'alpha' });

    assert.equal((await call(hub, 'GET', '/api/v1/hub/logs')).json.error.code, 'admin_only');
    assert.equal((await call(hub, 'GET', '/api/v1/hub/logs', { token: null })).status, 401);
    assert.equal((await call(hub, 'POST', '/api/v1/hub/logs', { token: admin.token })).status, 405);
    assert.equal((await call(hub, 'GET', '/api/v1/hub/logs?level=loud', { token: admin.token })).json.error.code, 'bad_request');

    const info = await call(hub, 'GET', '/api/v1/hub/logs?contains=alpha', { token: admin.token });
    assert.equal(info.status, 200, info.text);
    assert.deepEqual(info.json.entries.map((e: LogEntry) => [e.level, e.source, e.msg]), [['info', 'hub', 'Node connected']]);
    assert.deepEqual(info.json.sources, ['hub']);
    const debug = await call(hub, 'GET', '/api/v1/hub/logs?level=debug&contains=alpha', { token: admin.token });
    assert.deepEqual(debug.json.entries.map((e: LogEntry) => e.msg), ['Node connected', 'could not sample Node resources']);
    // Reading is itself recorded, at debug, with who read.
    const reads = await call(hub, 'GET', '/api/v1/hub/logs?level=debug&contains=service%20logs%20read', { token: admin.token });
    assert.ok(reads.json.entries.length >= 2);
    assert.equal(reads.json.entries[0].fields.user, 'admin');
  });

  it('drops a malformed query or answer at the link', () => {
    const query = { level: 'info', limit: 10, sources: null, since: null, until: null, contains: null };
    const frame = (command: unknown) => JSON.stringify({ t: 'command', command });
    assert.ok(parseHubFrame(frame({ type: 'logs.query', ts: 1, request_id: 'r', query })));
    assert.equal(parseHubFrame(frame({ type: 'logs.query', ts: 1, request_id: 'r', query: { ...query, limit: 100000 } })), null);
    assert.equal(parseHubFrame(frame({ type: 'logs.query', ts: 1, request_id: 'r', query: { ...query, sources: ['../x'] } })), null);
    assert.equal(parseHubFrame(frame({ type: 'logs.query', ts: 1, query })), null);
    const answer = (result: unknown) => JSON.stringify({ t: 'event', event: { type: 'logs.result', ts: 1, request_id: 'r', result } });
    assert.ok(parseNodeFrame(answer({ entries: [entry], truncated: false, sources: ['runtime'] })));
    assert.ok(parseNodeFrame(answer({ error: 'unavailable' })));
    assert.equal(parseNodeFrame(answer({ entries: [{ ...entry, level: 'loud' }], truncated: false, sources: [] })), null);
    assert.equal(parseNodeFrame(answer({ entries: 'all of them' })), null);
  });
});
