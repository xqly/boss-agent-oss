import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import Database from 'better-sqlite3';
import { EventLog } from './eventlog.js';

it('reads a legacy starting Session as working without rewriting the running Node database', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'session-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'node.db');
  const original = new EventLog(path);
  original.insertSession({ id: 's_legacy', project: 'app', origin: 'daemon', cwd: '/app', agentSessionId: 'native', model: null, state: 'working' });
  original.close();
  const legacy = new Database(path);
  legacy.prepare("UPDATE sessions SET state = 'starting' WHERE id = 's_legacy'").run();
  legacy.close();

  for (const readonly of [true, false]) {
    const log = new EventLog(path, { readonly });
    try {
      assert.equal(log.getSession('s_legacy')?.state, 'working');
      assert.equal(log.findSessionByAgentId('native')?.state, 'working');
      assert.equal(log.findSessions('legacy')[0]?.state, 'working');
      assert.equal(log.listSessions()[0]?.state, 'working');
      assert.equal(log.listTasks(10)[0]?.state, 'working');
    } finally { log.close(); }
  }
  const unchanged = new Database(path, { readonly: true });
  try {
    assert.deepEqual(unchanged.prepare('SELECT state FROM sessions').get(), { state: 'starting' });
  } finally { unchanged.close(); }
});
