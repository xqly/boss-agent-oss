import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createCodexSessionHistoryReader } from '@boss/agent-codex';
import { createClaudeSessionHistoryReader } from '@boss/agent-claude';
import { Daemon, validateConfig } from '@boss/daemon';
import { command, createLinkPair, silentLogger, type ControlEvent, type HistoryResultEvent, type SessionHistoryReader } from '@boss/protocol';

const sid = 's_nativehistory';
const native = 'native-thread';
async function until<T>(probe: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for recorded history');
}

function fixture(t: TestContext, agent: string, read: SessionHistoryReader, state: 'working' | 'settled' | 'exited' = 'exited') {
  const home = mkdtempSync(join(tmpdir(), 'terminal-history-'));
  const transcriptPath = join(home, 'session.jsonl');
  const config = validateConfig({ socketPath: join(home, 'daemon.sock'), databasePath: join(home, 'boss.db'), auditLogPath: join(home, 'audit.log'),
    projects: [{ name: 'app', cwd: home, agent }], connector: { kind: 'none' } }, {});
  function instance() {
    const link = createLinkPair();
    const events: ControlEvent[] = [];
    link.upstream.onMessage((e) => events.push(e));
    const daemon = new Daemon({ config, logger: silentLogger, link: link.daemon, hookCommand: 'unused', modes: {},
      createAdapter: () => { throw new Error('reading native messages must never start an agent'); },
      readSessionHistory: read, historyPollMs: 25, tickMs: 60_000 });
    t.after(() => daemon.stop());
    return { daemon, events, async history(sessionId = sid) {
      const requestId = `history-${events.length}`;
      link.upstream.send(command({ type: 'history.query', request_id: requestId, session_id: sessionId }));
      return until(() => events.find((e): e is HistoryResultEvent => e.type === 'history.result' && e.request_id === requestId));
    } };
  }
  const h = instance();
  h.daemon.log.insertSession({ id: sid, project: 'app', origin: 'terminal', cwd: home, agentSessionId: native, agentKind: agent, model: null, state });
  h.daemon.keyValueStore('session_transcripts').set(sid, transcriptPath);
  return { ...h, transcriptPath, restart: instance };
}

function codexLine(id: string, role: string, text: string, at: number) {
  return JSON.stringify({ type: 'response_item', timestamp: new Date(at).toISOString(), payload: { type: 'message', id, role,
    content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
    internal_chat_message_metadata_passthrough: { turn_id: 'native-turn' } } }) + '\n';
}
function claudeLine(id: string, role: string, text: string, at: number) {
  return JSON.stringify({ type: role, uuid: id, sessionId: native, timestamp: new Date(at).toISOString(), message: { role, content: [{ type: 'text', text }] } }) + '\n';
}

describe('terminal history through the Control Protocol', () => {
  for (const [agent, read, line] of [
    ['codex', createCodexSessionHistoryReader(), codexLine],
    ['claude', createClaudeSessionHistoryReader(), claudeLine],
  ] as const) {
    it(`backfills existing ${agent} history once, including after restart and losing the source file`, async (t) => {
      const h = fixture(t, agent, read);
      const at = Date.now() - 1_000;
      writeFileSync(h.transcriptPath, line('p1', 'user', 'fix this', at) + line('a1', 'assistant', 'Checking', at + 1) + line('a2', 'assistant', 'Done', at + 2));
      h.daemon.log.append('session.settled', sid, { summary: 'Done', agent_turn_id: 'native-turn', completion: true });
      await h.daemon.start();
      const first = await h.history();
      assert.deepEqual(first.entries.map((e) => e.kind), ['prompt', 'output', 'output', 'turn_end']);
      const final = first.entries.find((e) => e.kind === 'output' && e.text === 'Done');
      assert.ok(final?.kind === 'output');
      assert.equal(final.turn_id, 'native-turn', 'backfill preserves final-answer correlation used by plan controls');
      assert.equal(first.session?.state, 'exited');
      assert.equal((await h.history()).entries.length, first.entries.length);
      assert.equal(h.daemon.log.recentEvents(sid, 100, ['session.message']).length, 3);
      assert.equal((await h.history('not-a-session')).session, null);
      assert.ok(h.events.filter((e) => e.type !== 'history.result').every((e) => e.type === 'session.history.updated'), 'opening history replays no work or completion notifications');
      await h.daemon.stop();
      unlinkSync(h.transcriptPath);
      const restarted = h.restart();
      await restarted.daemon.start();
      assert.deepEqual((await restarted.history()).entries, first.entries);
    });

    it(`updates live ${agent} text and picks up a final message written after its completion hook`, async (t) => {
      const h = fixture(t, agent, read, 'settled');
      const at = Date.now();
      writeFileSync(h.transcriptPath, line('p1', 'user', 'fix this', at - 2) + line('a1', 'assistant', 'Checking', at - 1));
      h.daemon.log.append('session.settled', sid, { summary: 'Done', agent_turn_id: 'native-turn', completion: true });
      await h.daemon.start();
      await until(() => h.events.find((e) => e.type === 'session.history.updated'));
      const before = h.events.length;
      appendFileSync(h.transcriptPath, line('a2', 'assistant', 'Done', Date.now() + 1));
      await until(() => h.events.slice(before).find((e) => e.type === 'session.history.updated'));
      const history = await h.history();
      assert.deepEqual(history.entries.map((e) => e.kind), ['prompt', 'output', 'output', 'turn_end']);
      assert.equal(history.entries.filter((e) => e.kind === 'output' && e.text === 'Done').length, 1);
      assert.equal(history.session?.state, 'settled');
      assert.equal(h.events.some((e) => e.type === 'turn.output' || e.type === 'turn.completed' || e.type === 'turn.started' || e.type === 'session.settled'), false,
        'message synchronization sends no new work or completion notification');
    });
  }

  it('keeps recorded evidence when a reader fails and propagates source truncation', async (t) => {
    let fail = true;
    const h = fixture(t, 'codex', async () => {
      if (fail) throw new Error('unreadable native record');
      return { messages: [], truncated: true };
    });
    h.daemon.log.append('session.settled', sid, { summary: 'Recorded answer', completion: true });
    await h.daemon.start();
    assert.equal((await h.history()).entries[0]?.kind, 'output');
    fail = false;
    assert.equal((await h.history()).truncated, true);
  });
});
