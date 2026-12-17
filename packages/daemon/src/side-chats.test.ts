import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { silentLogger, type AgentAdapter, type AgentEvent, type AgentSpawnSpec, type ControlEvent } from '@boss/protocol';
import { validateConfig } from './config.js';
import { EventLog } from './eventlog.js';
import { readHistory } from './history.js';
import { SessionManager, type SessionManagerDeps } from './session-manager.js';
import { SIDE_CHAT_BOUNDARY } from './side-chats.js';

/** An agent that does what each test tells it to, recording how it was started. */
class Agent implements AgentAdapter {
  static made: Agent[] = [];
  agentSessionId: string | null;
  running = false;
  queueDepth = 0;
  submitted: string[] = [];
  requestParkCapMs = null;
  private handlers = new Set<(event: AgentEvent) => void>();
  constructor(readonly spec: AgentSpawnSpec) {
    this.agentSessionId = spec.resumeSessionId;
    Agent.made.push(this);
  }
  async start(): Promise<void> { this.running = true; }
  submit(text: string): void { this.submitted.push(text); }
  onEvent(handler: (event: AgentEvent) => void): () => void { this.handlers.add(handler); return () => this.handlers.delete(handler); }
  answer(): void {}
  handBack(): void {}
  interrupt(): boolean { return this.running; }
  async stop(): Promise<void> { this.running = false; this.emit({ type: 'agent.exited', code: 0, signal: null }); }
  findRecentToolUse(): string | null { return null; }
  emit(event: AgentEvent): void { for (const handler of [...this.handlers]) handler(event); }
  ready(id: string): void { this.agentSessionId = id; this.emit({ type: 'agent.ready', agent_session_id: id, transcript_path: `/conf/projects/app/${id}.jsonl` }); }
  accept(): void { this.emit({ type: 'agent.turn_accepted', native_turn_id: null }); }
  finish(text = 'done'): void {
    this.emit({ type: 'agent.text', text });
    this.emit({ type: 'agent.turn_completed', is_error: false, interrupted: false, result: text, duration_ms: 1, cost_usd: null });
  }
}

async function until<T>(probe: () => T | undefined | false, timeoutMs = 2_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((done) => setTimeout(done, 5));
  }
}

const MODES = { claude: ['acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'], codex: ['read-only', 'auto', 'full-access'] };

function setup(deps: Partial<SessionManagerDeps> = {}, path = ':memory:') {
  Agent.made = [];
  const config = validateConfig({ maxWarmSessions: 3, projects: [{ name: 'app', cwd: '/srv/app' }], connector: { kind: 'some-chat-platform' } }, {});
  const log = new EventLog(path);
  const events: ControlEvent[] = [];
  const manager = new SessionManager({
    config, log, logger: silentLogger, createAdapter: (spec) => new Agent(spec), emit: (event) => events.push(event),
    hookCommand: 'node hook.js --owner=boss', modes: MODES, ...deps,
  });
  return { manager, log, events };
}

/** A task whose agent has taken a Turn in conversation `agent-task`, now at rest. */
async function task(manager: SessionManager, options: { agent?: string; mode?: string; model?: string; title?: string } = {}): Promise<Agent> {
  manager.create({ sessionId: 's_task', projectName: 'app', agent: options.agent ?? 'claude', mode: options.mode ?? 'acceptEdits', model: options.model ?? 'opus' });
  await manager.submit('s_task', 'Refactor the parser');
  const agent = Agent.made.at(-1)!;
  agent.ready('agent-task');
  agent.accept();
  if (options.title) agent.emit({ type: 'agent.titled', title: options.title });
  agent.finish('Refactored.');
  return agent;
}

describe('side chats', () => {
  // A side chat that resumed its task's conversation would be a second writer of it:
  // the task's transcript would split, and the Operator's question would land in it.
  it('forks the task\'s conversation, with its agent and settings, and never resumes it', async (t) => {
    const { manager, log } = setup();
    t.after(() => manager.shutdown());
    await task(manager, { mode: 'acceptEdits', model: 'opus' });
    manager.create({ sessionId: 's_side', sideOf: 's_task' });
    await manager.submit('s_side', 'Why a recursive descent parser?');
    const side = Agent.made.at(-1)!;
    assert.equal(side.spec.resumeSessionId, null);
    assert.deepEqual(side.spec.forkFrom, { agentSessionId: 'agent-task', transcriptPath: '/conf/projects/app/agent-task.jsonl', sourceLive: false });
    assert.deepEqual([side.spec.agentKind, side.spec.cwd, side.spec.mode, side.spec.model], ['claude', '/srv/app', 'acceptEdits', 'opus']);
    assert.equal(log.getSession('s_side')?.side_of, 's_task');
    assert.equal(manager.describe('s_side')?.side_of, 's_task');
  });

  // Without the boundary the copy carries on the task's own work beside it; with the
  // boundary written into the record, the Operator would read words they never wrote.
  it('gives the first message the boundary and records only the Operator\'s words', async (t) => {
    const { manager, log } = setup();
    t.after(() => manager.shutdown());
    await task(manager);
    manager.create({ sessionId: 's_side', sideOf: 's_task' });
    await manager.submit('s_side', 'Why a recursive descent parser?');
    const side = Agent.made.at(-1)!;
    assert.equal(side.submitted[0], SIDE_CHAT_BOUNDARY + 'Why a recursive descent parser?');
    side.ready('agent-side');
    side.accept();
    side.finish('Because the grammar is small.');
    await manager.submit('s_side', 'And error recovery?');
    // A finished Turn releases the process; the next message resumes the side chat's own copy.
    const next = Agent.made.at(-1)!;
    assert.equal(next.spec.resumeSessionId, 'agent-side');
    assert.equal(next.submitted.at(-1), 'And error recovery?');
    const prompts = readHistory(log, 's_side').entries.filter((entry) => entry.kind === 'prompt').map((entry) => entry.kind === 'prompt' ? entry.text : '');
    assert.deepEqual(prompts, ['Why a recursive descent parser?', 'And error recovery?']);
  });

  // Resuming a fork that never took a message would refuse to start, every time.
  it('forks again until its own conversation took a message, then resumes that', async (t) => {
    const { manager } = setup();
    t.after(() => manager.shutdown());
    await task(manager);
    manager.create({ sessionId: 's_side', sideOf: 's_task' });
    await manager.submit('s_side', 'First try');
    const first = Agent.made.at(-1)!;
    first.ready('agent-side-1');
    first.emit({ type: 'agent.input_undelivered' });
    await first.stop();
    await manager.submit('s_side', 'Second try');
    const second = Agent.made.at(-1)!;
    assert.notEqual(second, first);
    assert.equal(second.spec.forkFrom?.agentSessionId, 'agent-task');
    assert.ok(second.submitted[0]!.startsWith(SIDE_CHAT_BOUNDARY), 'a new fork gets the boundary again');
    second.ready('agent-side-2');
    second.accept();
    second.finish();
    await second.stop();
    await manager.submit('s_side', 'Third');
    const third = Agent.made.at(-1)!;
    assert.equal(third.spec.resumeSessionId, 'agent-side-2');
    assert.equal(third.spec.forkFrom, undefined);
    assert.equal(third.submitted[0], 'Third');
  });

  // A side chat named by its boundary, or by its task's own name, reads as the task.
  it('is titled by neither its boundary nor its task\'s name', async (t) => {
    const { manager } = setup();
    t.after(() => manager.shutdown());
    await task(manager, { title: 'Parser refactor' });
    assert.equal(manager.describe('s_task')?.title, 'Parser refactor');
    manager.create({ sessionId: 's_side', sideOf: 's_task' });
    await manager.submit('s_side', 'Why a recursive descent parser?');
    const side = Agent.made.at(-1)!;
    side.emit({ type: 'agent.titled', title: '<side_chat> This conversation is a copy', source: 'preview' });
    side.emit({ type: 'agent.titled', title: 'Parser refactor' });
    assert.equal(manager.describe('s_side')?.title, null);
    side.emit({ type: 'agent.titled', title: 'Why recursive descent' });
    assert.equal(manager.describe('s_side')?.title, 'Why recursive descent');
  });

  it('forks the same way under durable execution, as a Runtime runs it', async (t) => {
    const { manager, log } = setup({ durable: true });
    t.after(() => manager.shutdown());
    await task(manager);
    await until(() => log.execution.pending('s_task').length === 0);
    manager.create({ sessionId: 's_side', sideOf: 's_task' });
    await manager.submit('s_side', 'Why a recursive descent parser?', {}, undefined, 'command-side');
    const side = await until(() => Agent.made.find((agent) => agent.spec.forkFrom));
    await until(() => side.submitted.length > 0);
    assert.equal(side.spec.resumeSessionId, null);
    assert.equal(side.spec.forkFrom?.agentSessionId, 'agent-task');
    assert.equal(side.submitted[0], SIDE_CHAT_BOUNDARY + 'Why a recursive descent parser?');
  });

  it('copies a task that is still working, saying so', async (t) => {
    const { manager } = setup();
    t.after(() => manager.shutdown());
    await task(manager);
    await manager.submit('s_task', 'Now the lexer');
    manager.create({ sessionId: 's_side', sideOf: 's_task' });
    await manager.submit('s_side', 'Which lexer?');
    assert.equal(Agent.made.at(-1)!.spec.forkFrom?.sourceLive, true);
  });

  it('refuses a task with no conversation yet, and a side chat of a side chat', async (t) => {
    const { manager } = setup();
    t.after(() => manager.shutdown());
    manager.create({ sessionId: 's_empty', projectName: 'app', agent: 'claude', awaitingPrompt: true });
    assert.throws(() => manager.create({ sessionId: 's_side0', sideOf: 's_empty' }), { key: 'notice.sideChatUnavailable' });
    await task(manager);
    manager.create({ sessionId: 's_side', sideOf: 's_task' });
    assert.throws(() => manager.create({ sessionId: 's_side2', sideOf: 's_side' }), { key: 'notice.sideChatNested' });
    assert.throws(() => manager.create({ sessionId: 's_side3', sideOf: 's_missing' }), { key: 'notice.noSuchSession' });
  });

  it('is never a task of its own, but rides on the inventory with its task', async (t) => {
    const { manager, events } = setup();
    t.after(() => manager.shutdown());
    await task(manager);
    manager.create({ sessionId: 's_side', sideOf: 's_task' });
    assert.deepEqual(manager.tasks(50).map((session) => session.session_id), ['s_task']);
    assert.deepEqual(manager.tasks(50, 'all').map((session) => session.session_id), ['s_task']);
    assert.equal(manager.inventory().find((session) => session.session_id === 's_side')?.side_of, 's_task');
    const created = events.find((event) => event.type === 'session.created' && event.session_id === 's_side');
    assert.equal(created?.type === 'session.created' && created.side_of, 's_task');
  });

  // A task archived without its side chats would leave them where nothing lists them,
  // still holding a warm slot each; restored, it would come back without them.
  it('archives a task\'s side chats with it, and restores those archived with it', async (t) => {
    const { manager, log } = setup();
    t.after(() => manager.shutdown());
    await task(manager);
    manager.create({ sessionId: 's_kept', sideOf: 's_task', awaitingPrompt: true });
    manager.create({ sessionId: 's_closed', sideOf: 's_task', awaitingPrompt: true });
    manager.setArchived('s_closed', true);
    await new Promise((done) => setTimeout(done, 5));
    manager.setArchived('s_task', true);
    assert.notEqual(log.getSession('s_kept')?.archived_at, null);
    manager.setArchived('s_task', false);
    assert.equal(log.getSession('s_kept')?.archived_at, null);
    assert.notEqual(log.getSession('s_closed')?.archived_at, null, 'one archived before its task stays archived');
  });

  // An existing Node's database must gain the column, or the first side chat throws.
  it('adds side chats to an existing database', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-side-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'boss.db');
    new EventLog(path).close();
    const db = new Database(path);
    db.exec('DROP INDEX sessions_side_of; ALTER TABLE sessions DROP COLUMN side_of; UPDATE schema_version SET version = 14');
    db.close();
    const log = new EventLog(path);
    t.after(() => log.close());
    log.insertSession({ id: 's_side', project: 'app', origin: 'daemon', cwd: '/srv/app', agentSessionId: null, model: null, state: 'settled', sideOf: 's_task' });
    assert.deepEqual(log.listSideChats('s_task').map((row) => row.id), ['s_side']);
    assert.equal(log.schemaVersion, 15);
  });
});
