import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { command, createLinkPair, silentLogger, type ControlEvent, type SessionHistoryReader, type TranscriptHistory } from '@boss/protocol';
import { validateConfig } from './config.js';
import { Daemon } from './daemon.js';

const empty: TranscriptHistory = { messages: [], truncated: false };
const text: TranscriptHistory = { messages: [{ id: 'u1', at: 1, turn_id: '', role: 'user', text: 'Fix this' }], truncated: false };
async function until(probe: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((done) => setTimeout(done, 5));
  }
}
const settle = () => new Promise((done) => setTimeout(done, 50));

function fixture(t: TestContext, read: SessionHistoryReader = async () => empty, home = mkdtempSync(join(tmpdir(), 'empty-'))) {
  const config = validateConfig({ socketPath: join(home, 'd.sock'), databasePath: join(home, 'db'), auditLogPath: join(home, 'audit'),
    projects: [{ name: 'app', cwd: home }], connector: { kind: 'none' } }, {});
  const link = createLinkPair();
  const events: ControlEvent[] = [];
  link.upstream.onMessage((event) => events.push(event));
  const daemon = new Daemon({ config, link: link.daemon, logger: silentLogger, modes: {}, hookCommand: 'unused',
    createAdapter: () => { throw new Error('inspection must never start an agent'); }, readSessionHistory: read,
    emptySessionGraceMs: 10, historyReadTimeoutMs: 100, historyPollMs: 60_000, tickMs: 60_000 });
  t.after(() => daemon.stop());
  const send = (c: Parameters<typeof command>[0]) => link.upstream.send(command(c));
  const row = () => daemon.log.findSessionByAgentId('native-one')!;
  async function hook(kind: string, extra: Record<string, unknown> = {}) {
    const socket = createConnection(config.socketPath);
    socket.setTimeout(2_000, () => socket.destroy(new Error('hook timeout')));
    await once(socket, 'connect');
    socket.write(JSON.stringify({ v: 1, owner: 'boss', pid: process.pid, ppid: process.pid, agent: 'claude', turns: true,
      agent_session_id: 'native-one', cwd: home, transcript_path: join(home, 'native.jsonl'), source: 'startup', reason: 'resume', kind, ...extra }) + '\n');
    let buffer = '';
    for await (const chunk of socket) {
      buffer += chunk;
      if (buffer.includes('\n')) { socket.destroy(); return JSON.parse(buffer.split('\n')[0]!); }
    }
    throw new Error('hook closed');
  }
  function stored(id: string, listed = true, native = id) {
    daemon.log.insertSession({ id, project: 'app', origin: 'terminal', cwd: home, agentSessionId: native,
      agentKind: 'claude', model: null, state: 'exited', listed });
    daemon.log.append('session.exited', id, { reason: 'ended', detail: 'resume' });
  }
  return { daemon, events, send, row, hook, stored, home };
}

describe('empty terminal registrations', () => {
  it('keeps startup private, archives an empty ending and ignores duplicate and unknown endings', async (t) => {
    const h = fixture(t);
    await h.daemon.start();
    await h.hook('hook.session.started');
    assert.equal(h.row().listed, 0);
    assert.equal(h.events.some((e) => e.type === 'session.created'), false);
    // The page's "All tasks" asks for archive=all: a registration with no work is not a task there either.
    for (const archive of [undefined, 'all'] as const) {
      const request = `list-${archive ?? 'unarchived'}`;
      h.send({ type: 'sessions.query', request_id: request, limit: 100, archive });
      const answer = () => h.events.filter((e) => e.type === 'sessions.result').find((e) => e.request_id === request);
      await until(() => answer() !== undefined);
      assert.deepEqual(answer()?.sessions, []);
    }
    await h.hook('hook.session.ended');
    const activity = h.row().last_activity_at;
    await until(() => h.row().archive_reason === 'empty');
    assert.equal(h.row().last_activity_at, activity);
    assert.equal(h.row().state, 'exited');
    assert.equal(h.daemon.keyValueStore('session_transcripts').get(h.row().id), join(h.home, 'native.jsonl'));
    await h.hook('hook.session.ended');
    await h.hook('hook.session.ended', { agent_session_id: 'unknown' });
    assert.equal(h.daemon.log.listSessions({ includeExited: true }).length, 1);
    assert.equal(h.daemon.log.recentEvents(h.row().id).filter((e) => e.kind === 'session.archived').length, 1);
    assert.equal(h.events.some((e) => e.type === 'session.created' || e.type === 'session.exited' || e.type === 'turn.started'), false);
  });

  it('publishes the same identity before its first real Turn and keeps completed work unarchived', async (t) => {
    const h = fixture(t);
    await h.daemon.start();
    await h.hook('hook.session.started');
    const id = h.row().id;
    await h.hook('hook.turn.started');
    const created = h.events.findIndex((e) => e.type === 'session.created');
    const started = h.events.findIndex((e) => e.type === 'turn.started');
    assert.ok(created >= 0 && started > created);
    assert.equal(h.row().id, id);
    await h.hook('hook.session.ended');
    await settle();
    assert.equal(h.row().archived_at, null);
  });

  it('recognizes history without Turn hooks, including tools without displayable messages', async (t) => {
    for (const history of [text, { ...empty, has_work: true }]) {
      const h = fixture(t, async () => history);
      await h.daemon.start();
      await h.hook('hook.session.started');
      await until(() => h.row().listed === 1);
      assert.ok(h.events.some((e) => e.type === 'session.created'));
      assert.equal(h.events.some((e) => e.type === 'turn.started'), false);
      await h.hook('hook.session.ended');
      await settle();
      assert.equal(h.row().archived_at, null);
    }
  });

  it('publishes a first approval even without a Turn hook and keeps its audit after closure', async (t) => {
    const h = fixture(t);
    await h.daemon.start();
    await h.hook('hook.session.started');
    await h.hook('hook.approval.request', { tool_name: 'Bash', tool_input: { command: 'pwd' }, suggestions: [],
      correlation_id: 'request', tool_use_id: null, questions: null });
    await until(() => h.events.some((e) => e.type === 'approval.requested'));
    assert.ok(h.events.findIndex((e) => e.type === 'session.created') < h.events.findIndex((e) => e.type === 'approval.requested'));
    await h.hook('hook.session.ended');
    await settle();
    assert.equal(h.row().archived_at, null);
  });

  it('performs a fresh final read after a pre-exit snapshot still in flight', async (t) => {
    let reads = 0;
    let release!: (history: TranscriptHistory) => void;
    const h = fixture(t, () => ++reads === 1 ? new Promise((done) => { release = done; }) : Promise.resolve(text));
    await h.daemon.start();
    await h.hook('hook.session.started');
    await until(() => reads === 1);
    await h.hook('hook.session.ended');
    await new Promise((done) => setTimeout(done, 20));
    release(empty);
    await until(() => h.daemon.log.hasWorkEvidence(h.row().id));
    assert.ok(reads >= 2);
    assert.equal(h.row().archived_at, null);
  });

  it('backfills old empty records but retains full work evidence outside the history display window', async (t) => {
    const h = fixture(t);
    h.stored('empty');
    for (const [index, kind] of ['turn.observed', 'turn.activity', 'approval.requested', 'plan.ready', 'execution.recovery', 'session.work.observed'].entries()) {
      const id = 'work-' + index;
      h.stored(id);
      h.daemon.log.append(kind, id, {});
      for (let n = 0; n < 510; n++) h.daemon.log.append('session.model', id, { model: 'm' });
    }
    await h.daemon.start();
    await until(() => h.daemon.log.getSession('empty')?.archive_reason === 'empty');
    assert.equal(h.daemon.log.listTasks(20, 'unarchived').length, 6);
    assert.equal(h.daemon.log.listTasks(20, 'archived').length, 1);
    assert.equal(h.daemon.log.listTasks(20, 'all').length, 7);
  });

  it('keeps unavailable, truncated, malformed and timed-out history visible for review', async (t) => {
    for (const read of [async () => null, async () => ({ ...empty, truncated: true }),
      async () => ({ ...empty, status: 'unavailable' as const }), () => new Promise<null>(() => {})]) {
      const h = fixture(t, read);
      await h.daemon.start();
      await h.hook('hook.session.started');
      await h.hook('hook.session.ended');
      await until(() => h.row().listed === 1);
      assert.equal(h.row().archived_at, null);
    }
  });

  it('rechecks the exit generation after asynchronous inspection when a terminal resumes', async (t) => {
    let release!: (history: TranscriptHistory) => void;
    let reading = false;
    const h = fixture(t, () => { reading = true; return new Promise((done) => { release = done; }); });
    h.stored('s_told', false, 'old');
    await h.daemon.start();
    await until(() => reading);
    await h.hook('hook.session.started', { agent_session_id: 'old' });
    release(empty);
    await settle();
    assert.equal(h.daemon.log.getSession('s_told')?.archived_at, null);
    assert.equal(h.daemon.log.getSession('s_told')?.state, 'settled');
  });

  it('undoes an automatic archive for late history but preserves a manual archive', async (t) => {
    let history = empty;
    const h = fixture(t, async () => history);
    h.stored('old');
    await h.daemon.start();
    await until(() => h.daemon.log.getSession('old')?.archive_reason === 'empty');
    history = text;
    h.send({ type: 'history.query', request_id: 'late', session_id: 'old' });
    await until(() => h.events.some((e) => e.type === 'history.result' && e.request_id === 'late'));
    assert.equal(h.daemon.log.getSession('old')?.archived_at, null);
    h.send({ type: 'session.archive', session_id: 'old', request_id: 'manual' });
    await until(() => h.daemon.log.getSession('old')?.archive_reason === 'manual');
    history = { ...text, messages: [...text.messages, { ...text.messages[0]!, id: 'u2', text: 'Later' }] };
    h.send({ type: 'history.query', request_id: 'manual-late', session_id: 'old' });
    await until(() => h.events.some((e) => e.type === 'history.result' && e.request_id === 'manual-late'));
    assert.equal(h.daemon.log.getSession('old')?.archive_reason, 'manual');
    assert.equal(h.events.some((e) => e.type === 'turn.started' || e.type === 'turn.completed'), false);
  });

  it('preserves explicit restoration across restart and never archives managed drafts', async (t) => {
    const h = fixture(t);
    h.stored('old', false);
    h.daemon.log.insertSession({ id: 'draft', project: 'app', origin: 'daemon', cwd: h.home, agentSessionId: null, model: null, state: 'exited' });
    await h.daemon.start();
    await until(() => h.daemon.log.getSession('old')?.archive_reason === 'empty');
    h.send({ type: 'session.unarchive', session_id: 'old', request_id: 'restore' });
    await until(() => h.daemon.log.getSession('old')?.listed === 1);
    await h.daemon.stop();
    const restarted = fixture(t, async () => empty, h.home);
    await restarted.daemon.start();
    await settle();
    assert.equal(restarted.daemon.log.getSession('old')?.archived_at, null);
    assert.equal(restarted.daemon.log.getSession('draft')?.archived_at, null);
    assert.ok(restarted.daemon.log.listTasks(10).some((s) => s.id === 'old'));
  });

  it('bounds concurrent backlog inspection to two reads', async (t) => {
    let active = 0;
    let maximum = 0;
    const h = fixture(t, async () => {
      active++; maximum = Math.max(maximum, active);
      await new Promise((done) => setTimeout(done, 5));
      active--;
      return empty;
    });
    for (let n = 0; n < 8; n++) h.stored('old-' + n);
    await h.daemon.start();
    await until(() => h.daemon.log.listTasks(10, 'archived').length === 8);
    assert.equal(maximum, 2);
  });
});
