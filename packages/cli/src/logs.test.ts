import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { EventLog } from '@boss/daemon';
import { LogFormatter, LogsSource, followLogs } from './logs.js';
import { collectStatus } from './status.js';

/**
 * `boss logs` reads a database the Daemon is writing, so these tests write through a
 * second EventLog handle on the same file — which is what a running Daemon is, from
 * the command's point of view.
 */
function fixture(): { configPath: string; log: EventLog } {
  const home = mkdtempSync(join(tmpdir(), 'boss-logs-'));
  const configPath = join(home, 'config.json');
  const databasePath = join(home, 'boss.db');
  writeFileSync(
    configPath,
    JSON.stringify({
      socketPath: join(home, 'daemon.sock'),
      databasePath,
      auditLogPath: join(home, 'hook-audit.log'),
      projects: [{ name: 'web', cwd: home }],
      connector: { kind: 'telegram', tokenPath: join(home, 'token'), operatorId: 1 },
    }),
  );
  return { configPath, log: new EventLog(databasePath) };
}

function session(log: EventLog, id: string, project = 'web', agentSessionId: string | null = null): void {
  log.insertSession({ id, project, origin: 'daemon', cwd: '/w', agentSessionId, model: null, state: 'working' });
}

function render(source: LogsSource, limit = 100): string[] {
  const formatter = new LogFormatter((id) => source.label(id));
  return source.tail(limit).flatMap((row) => formatter.format(row).map((line) => line.replace(/^\d\d:\d\d:\d\d {2}/, '')));
}

describe('boss logs', () => {

  it('narrows to one Session by its short id, the agent’s id, or its Project', () => {
    const { configPath, log } = fixture();
    session(log, 's_aaa111zzz', 'web', 'agent-uuid-1');
    session(log, 's_bbb222zzz', 'api');
    log.append('turn.started', 's_aaa111zzz', { turn_id: 't1', text: 'one' });
    log.append('turn.started', 's_bbb222zzz', { turn_id: 't2', text: 'two' });

    for (const target of ['aaa1', 's_aaa111zzz', 'agent-uuid', 'web']) {
      const source = new LogsSource({ configPath, target });
      try {
        assert.deepEqual(render(source), ['w · Unnamed-aaa111  › one'], target);
      } finally {
        source.close();
      }
    }
    const nothing = new LogsSource({ configPath, target: 'zzz' });
    assert.deepEqual(nothing.sessionIds(), []);
    assert.deepEqual(nothing.tail(10), []);
    nothing.close();
    log.close();
  });

  it('does not treat LIKE wildcards in a target as wildcards', () => {
    const { configPath, log } = fixture();
    session(log, 's_aaa111zzz');
    const source = new LogsSource({ configPath, target: '%' });
    assert.deepEqual(source.sessionIds(), []);
    source.close();
    log.close();
  });

  it('omits archived work from local status while keeping its logs readable', async () => {
    const { configPath, log } = fixture();
    log.insertSession({ id: 's_done', project: 'web', origin: 'daemon', cwd: '/w', agentSessionId: 'saved', model: null, state: 'settled' });
    log.append('turn.output', 's_done', { turn_id: 't1', text: 'The finished answer.' });
    log.setSessionArchived('s_done', Date.now());
    const source = new LogsSource({ configPath, target: 's_done' });
    try {
      assert.deepEqual((await collectStatus(configPath)).sessions, []);
      assert.deepEqual(source.sessionIds(), ['s_done']);
      assert.match(render(source).join('\n'), /The finished answer/);
      log.setSessionArchived('s_done', null);
      assert.equal((await collectStatus(configPath)).sessions[0]?.id, 's_done');
    } finally {
      source.close();
      log.close();
    }
  });

  it('follows new events as the Daemon writes them, including Sessions that start later', async () => {
    const { configPath, log } = fixture();
    session(log, 's_aaa111zzz');
    log.append('turn.started', 's_aaa111zzz', { turn_id: 't1', text: 'before' });

    const source = new LogsSource({ configPath, target: 'web' });
    const seen: string[] = [];
    const stop = new AbortController();
    const start = source.tail(1).at(-1)!.seq;
    const following = followLogs(source, start, (rows) => seen.push(...rows.map((row) => row.kind)), stop.signal, 10);

    await new Promise((resolve) => setTimeout(resolve, 30));
    log.append('turn.output', 's_aaa111zzz', { turn_id: 't1', text: 'hello' });
    session(log, 's_ccc333zzz');
    log.append('turn.started', 's_ccc333zzz', { turn_id: 't9', text: 'later task' });
    log.append('turn.started', 's_other', { turn_id: 't8', text: 'not ours' });

    const deadline = Date.now() + 2_000;
    while (seen.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    stop.abort();
    await following;
    assert.deepEqual(seen, ['turn.output', 'turn.started']);
    source.close();
    log.close();
  });
});
