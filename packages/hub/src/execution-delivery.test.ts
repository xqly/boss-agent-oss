import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { command, event, createLinkPair, silentLogger, type ControlEvent } from '@boss/protocol';
import { HubStore } from './store.js';
import { EventFeed } from './feed.js';
import { HubClient } from './node-client.js';
import { parseHubLinkConfig } from './config.js';
import { NODE_FEATURES } from './wire.js';
import { startHub, enrol, until, connectNode, call } from './test-harness.js';

it('persists command identities, detects payload reuse and acknowledges only the owning Node', () => {
  const store = new HubStore(':memory:');
  try {
    const owner = store.addUser({ username: 'operator', role: 'user', passwordHash: 'fixture' });
    store.addNode('node', owner.id, 'fixture-node');
    const input = command({ type: 'prompt.submit', session_id: 's1', command_id: 'stable-id', text: 'work', request_id: 'request1' });
    const first = store.queueCommand('node', owner.id, input);
    assert.equal(store.pendingCommands('node', owner.id).length, 1);
    assert.equal(store.queueCommand('node', owner.id, { ...input, ts: 1 }).command.command_id, first.command.command_id);
    if (input.type !== 'prompt.submit') throw new Error('fixture');
    assert.throws(() => store.queueCommand('node', owner.id, { ...input, text: 'another task' }), /idempotency_conflict/);
    const acknowledgement = event({ type: 'command.ack', command_id: 'stable-id', turn_id: 't1' });
    if (acknowledgement.type !== 'command.ack') throw new Error('fixture');
    store.acknowledgeCommand('node', 'another-owner', acknowledgement);
    assert.equal(store.pendingCommands('node', owner.id).length, 1);
    store.acknowledgeCommand('node', owner.id, acknowledgement);
    assert.equal(store.pendingCommands('node', owner.id).length, 0);
    assert.equal(store.queueCommand('node', owner.id, input).acknowledgement?.turn_id, 't1');
  } finally { store.close(); }
});

it('atomically retains event receipts with the feed and deduplicates after a Hub restart', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'hub-delivery-')), 'hub.db');
  let store = new HubStore(path);
  const owner = store.addUser({ username: 'operator', role: 'user', passwordHash: 'fixture' });
  store.addNode('node', owner.id, 'fixture-node');
  const input = event({ type: 'turn.output', session_id: 's1', turn_id: 't1', text: 'once', delivery: { source: 'database-one', seq: 1 } });
  let feed = new EventFeed(100, undefined, store);
  feed.publishEvent('node', owner.id, input);
  store.close(); store = new HubStore(path);
  try {
    feed = new EventFeed(100, undefined, store);
    assert.equal(store.deliveryCursor('node', owner.id, 'database-one'), 1);
    assert.equal(feed.publishEvent('node', owner.id, input), null);
    assert.equal(feed.recent(owner.id).frames.length, 1);
    assert.notEqual(feed.publishEvent('node', owner.id, { ...input, delivery: { source: 'new-database', seq: 1 } }), null);
  } finally { store.close(); }
});

it('correlates a queued HTTP prompt and its retries with their own durable receipt', async (t) => {
  const hub = await startHub();
  t.after(() => hub.stop());
  const node = await connectNode(hub, 'node', enrol(hub.store, 'node'), { features: ['durable.execution'], onCommand(c, fake) {
    if (c.type !== 'prompt.submit') return;
    fake.send(event({ type: 'turn.started', session_id: c.session_id, turn_id: 'another-queued-turn', request_id: 'another-request' }));
    fake.send(event({ type: 'session.exited', session_id: c.session_id, reason: 'crashed', detail: 'a recovering startup attempt' }));
    fake.send(event({ type: 'command.ack', command_id: c.command_id!, turn_id: 'this-logical-turn' }));
  } });
  t.after(() => node.close());
  const input = { body: { text: 'queued follow up' }, headers: { 'Idempotency-Key': 'retry-the-same-message' } };
  const path = '/api/v1/nodes/node/sessions/s1/prompt';
  const first = await call(hub, 'POST', path, input);
  assert.equal(first.status, 200); assert.equal(first.json.turn_id, 'this-logical-turn');
  const again = await call(hub, 'POST', path, input);
  assert.equal(again.status, 200); assert.equal(again.json.turn_id, 'this-logical-turn');
  assert.equal(node.of('prompt.submit').length, 1);
  assert.equal((await call(hub, 'POST', path, { ...input, body: { text: 'different message' } })).status, 409);
});


it('replays a backlog larger than the memory buffer from the durable cursor, behind its replay barrier', async (t) => {
  const hub = await startHub({ eventBufferSize: 3000 });
  const token = enrol(hub.store, 'node');
  const pair = createLinkPair();
  let client: HubClient | null = null;
  t.after(async () => { await client?.stop(); pair.daemon.close(); await hub.stop(); });
  const delivered: number[] = [];
  const historical: boolean[] = [];
  hub.server.feed.subscribe((frame) => { if (frame.t === 'event' && frame.event.delivery) { delivered.push(frame.event.delivery.seq); historical.push(frame.historical === true); } });
  pair.daemon.onMessage((c) => {
    if (c.type === 'inventory.query') pair.daemon.send(event({ type: 'inventory.result', request_id: c.request_id, sessions: [], approvals: [], snapshot_cursor: { source: 'persistent-log', seq: 1200 } }));
    else if (c.type === 'projects.query') pair.daemon.send(event({ type: 'projects.result', request_id: c.request_id, projects: [] }));
  });
  const retained: ControlEvent[] = Array.from({ length: 1200 }, (_, index) => event({ type: 'turn.output', session_id: 's1', turn_id: 't1', text: String(index), delivery: { source: 'persistent-log', seq: index + 1 } }));
  client = new HubClient({ link: pair.upstream, config: parseHubLinkConfig({ url: hub.base }, { logger: silentLogger, env: { BOSS_HUB_TOKEN: token } }), logger: silentLogger, version: 'fixture', execution: {
    source: () => 'persistent-log', features: () => [...NODE_FEATURES, 'durable.execution'], acknowledge: () => {},
    replay: (_cursor, ready) => {
      // An old in-flight batch may arrive before replay.begin. It must not move
      // the Hub cursor past events that have not yet been replayed.
      pair.daemon.send(retained.at(-1)!);
      ready();
      for (const frame of retained) pair.daemon.send(frame);
    },
  } });
  for (const frame of retained) pair.daemon.send(frame);
  await client.start();
  await until(() => delivered.length === retained.length, 'durable backlog', 5000);
  assert.deepEqual(delivered, retained.map((frame) => frame.delivery!.seq));
  assert.ok(historical.every(Boolean), 'no old reply may be announced before the initial inventory is installed');
});
