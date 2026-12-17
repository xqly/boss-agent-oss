import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import Database from 'better-sqlite3';
import { EventLog, type NewSessionRow } from './eventlog.js';

const row = (id: string, cwd = '/gone/项目'): NewSessionRow => ({ id, cwd, project: 'app', origin: 'terminal', agentSessionId: id, model: null, state: 'settled' });

it('backfills legacy sessions once without requiring their folders, and never writes from a read-only reader', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'session-debug-upgrade-')), 'node.db');
  let log = new EventLog(path);
  log.insertSession(row('old'));
  log.insertSession(row('kept'));
  const kept = log.getSessionDebugId('kept');
  log.keyValueStore('session_debug_ids').delete('old');
  log.close();
  log = new EventLog(path, { readonly: true });
  try { assert.equal(log.getSessionDebugId('old'), undefined); } finally { log.close(); }
  log = new EventLog(path);
  let id: string | undefined;
  try {
    id = log.getSessionDebugId('old');
    assert.ok(id);
    assert.equal(log.getSessionDebugId('kept'), kept);
  } finally { log.close(); }
  log = new EventLog(path);
  try { assert.equal(log.getSessionDebugId('old'), id); } finally { log.close(); }

  // A database copied to a new location represents the same Node identity.
  log = new EventLog(path, { readonly: true });
  const copy = path + '.copy';
  try { log.snapshot(copy); } finally { log.close(); }
  log = new EventLog(copy);
  try { assert.equal(log.getSessionDebugId('old'), id); } finally { log.close(); }
});

it('can inspect a legacy database without an identity table', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'session-debug-readonly-')), 'old.db');
  const db = new Database(path);
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY)');
  db.close();
  const reader = new EventLog(path, { readonly: true });
  try { assert.equal(reader.getSessionDebugId('anything'), undefined); } finally { reader.close(); }
});
