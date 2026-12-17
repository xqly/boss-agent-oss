import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import Database from 'better-sqlite3';
import { command, event, silentLogger, type ControlEvent } from '@boss/protocol';
import { EventLog } from './eventlog.js';
import { UpstreamStore } from './upstream-store.js';
import { RuntimeClient, RuntimeServer } from './runtime-link.js';
import { ExecutionStore } from './execution-store.js';

it('reads a legacy journal without migration on the gateway and preserves its queue when Runtime migrates', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'legacy-execution-')), 'node.db');
  new EventLog(path).close();
  const db = new Database(path);
  try {
    new ExecutionStore(db).acceptTurn('user', 's1', 'c1', 'original', {});
    db.exec('ALTER TABLE execution_turns DROP COLUMN source');
    assert.equal(new ExecutionStore(db, false).pending('s1')[0]?.text, 'original');
    const store = new ExecutionStore(db);
    assert.equal(store.turn('user')?.source, 'user');
    const native = store.acceptNativeTurn('native', 's1', 'wakeup');
    assert.equal(native.source, 'native');
    assert.equal(store.acceptNativeTurn('duplicate', 's1', 'wakeup').id, native.id);
    assert.deepEqual(store.pending('s1').map((turn) => turn.id), ['native', 'user']);
    store.update(native.id, 'completed');
    assert.deepEqual(store.pending('s1').map((turn) => turn.id), ['user']);
    assert.equal(store.acceptNativeTurn('late', 's1', 'wakeup').phase, 'completed');
  } finally { db.close(); }
});

async function until(test: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!test()) { if (Date.now() > deadline) throw new Error('condition not reached'); await new Promise((resolve) => setTimeout(resolve, 10)); }
}

it('keeps accepted messages, ordering, native evidence and receipts across process lifetimes', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'execution-store-')), 'node.db');
  let log = new EventLog(path);
  const source = log.execution.source;
  const first = log.execution.acceptTurn('t1', 's1', 'c1', 'first', { mode: 'auto' });
  log.execution.acceptTurn('t2', 's1', 'c2', 'second', {});
  assert.equal(log.execution.acceptTurn('ignored', 's1', 'c1', 'first', { mode: 'auto' }).id, first.id);
  assert.throws(() => log.execution.acceptTurn('ignored', 's1', 'c1', 'different', {}), /idempotency_conflict/);
  log.execution.attempt('t1'); log.execution.accepted('t1', 'native-turn');
  log.execution.tool('t1', 'tool1', 'Bash', { command: 'deploy' });
  const frame = log.execution.publish(event({ type: 'turn.output', session_id: 's1', turn_id: 't1', text: 'progress' }));
  log.close();
  log = new EventLog(path);
  try {
    assert.equal(log.execution.source, source);
    assert.deepEqual(log.execution.pending('s1').map((turn) => turn.id), ['t1', 't2']);
    assert.equal(log.execution.turn('t1')?.native_turn_id, 'native-turn');
    assert.equal(log.execution.tools('t1')[0]?.completed, false);
    assert.equal(log.execution.eventsAfter(0)[0]?.delivery?.seq, frame.delivery?.seq);
    log.execution.acknowledge({ source: 'another-database', seq: frame.delivery!.seq });
    assert.equal(log.execution.eventsAfter(0).length, 1);
    log.execution.acknowledge(frame.delivery!);
    assert.equal(log.execution.eventsAfter(0).length, 0);
  } finally { log.close(); }
});

it('deduplicates execution commands despite changed transport timestamps and request correlation', () => {
  const log = new EventLog(':memory:');
  try {
    const input = command({ type: 'prompt.submit', session_id: 's1', text: 'work', command_id: 'command1', request_id: 'request1' });
    if (input.type !== 'prompt.submit') throw new Error('fixture command');
    assert.equal(log.execution.acceptCommand(input), 'new');
    assert.equal(log.execution.acceptCommand({ ...input, ts: 1, request_id: 'request2' }), 'pending');
    assert.throws(() => log.execution.acceptCommand({ ...input, text: 'another task' }), /idempotency_conflict/);
    log.execution.finishCommand('command1');
    assert.equal(log.execution.acceptCommand(input), 'done');
  } finally { log.close(); }
});

it('reconnects a gateway and replays events without re-executing an accepted command', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'runtime-link-'));
  const log = new EventLog(join(home, 'node.db'));
  const server = new RuntimeServer({ path: join(home, 'r.sock'), store: log.execution, logger: silentLogger });
  let executions = 0;
  server.onMessage((input) => { executions++; if ('session_id' in input) server.send(event({ type: 'turn.output', session_id: input.session_id!, turn_id: 't1', text: 'still running' })); });
  let client = new RuntimeClient({ path: join(home, 'r.sock'), logger: silentLogger });
  t.after(async () => { client.close(); await server.stop(); log.close(); });
  await server.start();
  assert.equal(statSync(join(home, 'r.sock')).mode & 0o777, 0o600);
  const seen: ControlEvent[] = [];
  client.onMessage((e) => seen.push(e));
  await client.start();
  const input = command({ type: 'prompt.submit', command_id: 'one', session_id: 's1', text: 'work' });
  client.send(input);
  await until(() => seen.some((e) => e.type === 'command.ack'));
  client.close();
  server.send(event({ type: 'turn.output', session_id: 's1', turn_id: 't1', text: 'finished while away' }));
  client = new RuntimeClient({ path: join(home, 'r.sock'), logger: silentLogger });
  const replay: ControlEvent[] = [];
  client.onMessage((e) => replay.push(e));
  await client.start();
  await until(() => replay.some((e) => e.type === 'turn.output' && e.text === 'finished while away'));
  const acknowledgements = replay.filter((e) => e.type === 'command.ack').length;
  client.send(input);
  await until(() => replay.filter((e) => e.type === 'command.ack').length > acknowledgements);
  assert.equal(executions, 1);
});

it('takes an exclusive OS-backed Runtime lease and never removes another owner’s socket', async () => {
  const home = mkdtempSync(join(tmpdir(), 'runtime-lease-'));
  const log = new EventLog(join(home, 'node.db'));
  const options = { path: join(home, 'r.sock'), store: log.execution, logger: silentLogger };
  const first = new RuntimeServer(options), second = new RuntimeServer(options);
  first.onMessage(() => {});
  try {
    await first.start();
    await assert.rejects(second.start(), /already owns/);
    await second.stop();
    const client = new RuntimeClient(options);
    await client.start(1000); client.close();
  } finally { await first.stop(); log.close(); }
});

it('finishes the lost command receipt of a journaled Turn without dispatching it again', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'runtime-receipt-'));
  const log = new EventLog(join(home, 'node.db'));
  const input = command({ type: 'prompt.submit', command_id: 'lost-receipt', session_id: 's1', text: 'work' });
  log.execution.acceptCommand(input);
  log.execution.acceptTurn('t1', 's1', 'lost-receipt', 'work', {});
  log.execution.recover('t1', 'confirmation', 'write_outcome_uncertain');
  const server = new RuntimeServer({ path: join(home, 'r.sock'), store: log.execution, logger: silentLogger });
  server.onMessage(() => assert.fail('the committed Turn must not be dispatched twice'));
  const client = new RuntimeClient({ path: join(home, 'r.sock'), logger: silentLogger });
  t.after(async () => { client.close(); await server.stop(); log.close(); });
  await server.start();
  const events: ControlEvent[] = []; client.onMessage((e) => events.push(e));
  await client.start(); await server.replayCommands();
  await until(() => events.some((e) => e.type === 'command.ack' && e.turn_id === 't1' && !e.error));
  assert.equal(log.execution.pendingCommands().length, 0);
  assert.equal(log.execution.recovery('s1')?.status, 'needs_confirmation');
});

it('passes a file\'s chunk through without journaling it, so its bytes never enter the database (ADR-0035)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'runtime-attachment-'));
  const log = new EventLog(join(home, 'node.db'));
  const server = new RuntimeServer({ path: join(home, 'r.sock'), store: log.execution, logger: silentLogger });
  const received: string[] = [];
  server.onMessage((c) => { received.push(c.type); });
  const client = new RuntimeClient({ path: join(home, 'r.sock'), logger: silentLogger });
  t.after(async () => { client.close(); await server.stop(); log.close(); });
  await server.start(); await client.start();
  client.send(command({ type: 'attachment.put', request_id: 'r1', chunk: { upload: null, name: 'a.bin', size: 3, offset: 0, data: 'YWJj' } }));
  await until(() => received.includes('attachment.put'));
  const db = new Database(join(home, 'node.db'), { readonly: true });
  try { assert.equal((db.prepare('SELECT count(*) AS n FROM execution_commands').get() as { n: number }).n, 0); } finally { db.close(); }
});

it('bounds unacknowledged delivery and resumes the ordered stream as receipts arrive', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'runtime-window-'));
  const log = new EventLog(join(home, 'node.db'));
  const server = new RuntimeServer({ path: join(home, 'r.sock'), store: log.execution, logger: silentLogger });
  server.onMessage(() => {});
  const client = new RuntimeClient({ path: join(home, 'r.sock'), logger: silentLogger });
  t.after(async () => { client.close(); await server.stop(); log.close(); });
  for (let at = 0; at < 64; at++) server.send(event({ type: 'turn.output', session_id: 's1', turn_id: 't1', text: String(at) }));
  const events: ControlEvent[] = []; client.onMessage((e) => events.push(e));
  await server.start(); await client.start();
  await until(() => events.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(events.length < 64, 'a slow upstream must not buffer the whole durable backlog');
  while (events.length < 64) {
    const count = events.length;
    client.acknowledge(events.at(-1)!.delivery!);
    await until(() => events.length > count);
  }
  assert.deepEqual(events.map((e) => e.delivery!.seq), Array.from({ length: 64 }, (_, at) => at + 1));
  client.acknowledge(events.at(-1)!.delivery!);
  await until(() => log.execution.eventsAfter(0).length === 0);
});


it('retains standalone Connector namespaces without a gateway migrating Runtime tables', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'upstream-store-')), 'node.db');
  const runtime = new EventLog(path);
  runtime.keyValueStore('platform').set('operator', 'existing-binding');
  const gateway = new UpstreamStore(path);
  try {
    assert.equal(gateway.keyValueStore('platform').get('operator'), 'existing-binding');
    gateway.keyValueStore('platform').set('cursor', 'latest');
    assert.equal(runtime.keyValueStore('platform').get('cursor'), 'latest');
  } finally { gateway.close(); runtime.close(); }
});
