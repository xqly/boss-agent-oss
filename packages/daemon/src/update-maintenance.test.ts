import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { command, silentLogger, type ControlEvent } from '@boss/protocol';
import { EventLog } from './eventlog.js';
import { UpdateMaintenance } from './update-maintenance.js';
import { RuntimeClient, RuntimeServer } from './runtime-link.js';

const first = '7d1f7c1e-0a4b-4c1e-9f7a-2b5d8e1c3a90';
const second = '7d1f7c1e-0a4b-4c1e-9f7a-2b5d8e1c3a91';
const { runtimeMaintenance } = await import(new URL('../../../scripts/local-node-update.mjs', import.meta.url).href) as {
  runtimeMaintenance(path: string, action?: string, id?: string): Promise<{ source: string; busy: boolean }>;
};

it('reserves only an idle Runtime, survives its restart, and expires after a lost worker', () => {
  const home = mkdtempSync(join(tmpdir(), 'maintenance-'));
  const path = join(home, 'node.db');
  let log = new EventLog(path);
  let now = 1000;
  let busy = true;
  let maintenance = new UpdateMaintenance(log.execution, () => busy, () => now);
  assert.equal(maintenance.request('acquire', first).error, 'busy');
  busy = false;
  assert.equal(maintenance.request('acquire', first).ok, true);
  assert.equal(maintenance.request('acquire', second).error, 'locked');
  maintenance.request('release', second);
  assert.equal(maintenance.active, true);
  log.close();
  log = new EventLog(path);
  try {
    maintenance = new UpdateMaintenance(log.execution, () => busy, () => now);
    assert.equal(maintenance.active, true);
    now += 30_000;
    assert.equal(maintenance.request('renew', first).ok, true);
    now += 60_001;
    assert.equal(maintenance.active, false);
    assert.equal(maintenance.request('renew', first).error, 'expired');
    assert.equal(maintenance.request('acquire', second).ok, true);
    maintenance.request('release', first);
    assert.equal(maintenance.active, true);
    maintenance.request('release', second);
    assert.equal(maintenance.active, false);
  } finally { log.close(); }
});

it('invalidates an update when native work appears, even if that work finishes before the next guard', () => {
  const log = new EventLog(':memory:');
  try {
    const maintenance = new UpdateMaintenance(log.execution, () => false);
    maintenance.request('acquire', first);
    maintenance.cancel();
    assert.equal(maintenance.request('renew', first).error, 'busy');
    assert.equal(maintenance.request('acquire', first).error, 'busy');
    maintenance.request('release', first);
    assert.equal(maintenance.request('acquire', second).ok, true);
  } finally { log.close(); }
});

it('checks and reserves without displacing the gateway and explicitly rejects new durable work', async (test) => {
  const home = mkdtempSync(join(tmpdir(), 'maintenance-socket-'));
  const path = join(home, 'r.sock');
  const log = new EventLog(join(home, 'node.db'));
  const maintenance = new UpdateMaintenance(log.execution, () => false);
  const server = new RuntimeServer({ path, store: log.execution, logger: silentLogger, features: ['runtime.pinned'], build: { commit: 'a'.repeat(40), dirty: false } });
  server.maintenance = (action, id) => maintenance.request(action, id);
  server.isDraining = () => maintenance.active;
  const handled: string[] = [];
  server.onMessage((input) => { handled.push(input.type); });
  const client = new RuntimeClient({ path, logger: silentLogger });
  const received: ControlEvent[] = [];
  client.onMessage((message) => received.push(message));
  test.after(async () => { client.close(); await server.stop(); log.close(); });
  await server.start();
  await client.start();
  assert.equal((await runtimeMaintenance(path)).source, log.execution.source);
  await runtimeMaintenance(path, 'acquire', first);
  client.send(command({ type: 'prompt.submit', session_id: 'session', text: 'new work', command_id: 'held' }));
  const deadline = Date.now() + 3000;
  while (!received.some((message) => message.type === 'command.ack')) {
    assert.ok(Date.now() < deadline);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const acknowledgement = received.find((message) => message.type === 'command.ack');
  assert.equal(acknowledgement?.error?.key, 'nodeUpdate.maintenance');
  assert.deepEqual(handled, []);
  assert.equal(log.execution.pendingCommands().length, 0);
  await runtimeMaintenance(path, 'release', first);
  client.send(command({ type: 'prompt.submit', session_id: 'session', text: 'retry', command_id: 'retry' }));
  while (!handled.length) {
    assert.ok(Date.now() < deadline);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(handled, ['prompt.submit']);
});
