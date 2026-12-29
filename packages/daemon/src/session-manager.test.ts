import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  silentLogger,
  type AgentAdapter,
  type AgentEvent,
  type AgentSpawnSpec,
  type ControlEvent,
  type Logger,
  type SessionSettingsUpdateCommand,
  type SessionSettingsPatch,
  type NativeHolding,
  type NativeHoldingCandidate,
  type NativeSessionHolders,
} from '@boss/protocol';
import { validateConfig, type DaemonConfig } from './config.js';
import { EventLog } from './eventlog.js';
import { SessionArchiveError, SessionModeBusyError, SessionManager, type SessionManagerDeps } from './session-manager.js';

let settingsCommandCount = 0;
function settingsCommand(changes: SessionSettingsPatch, revision = 0, interrupt?: string): SessionSettingsUpdateCommand {
  return { type: 'session.settings.update', ts: 1, session_id: 's_settings', command_id: `settings-${++settingsCommandCount}`, request_id: 'settings-request',
    expected_revision: revision, changes, ...(interrupt ? { interrupt_turn_id: interrupt } : {}) };
}

describe('conversation settings', () => {
  it('keeps a request receipt addressable after newer settings, including a failed stale request', async (t) => {
    const { manager } = setup(); t.after(() => manager.shutdown());
    manager.create({ sessionId: 's_settings', projectName: 'app', model: 'old' });
    const first = { ...settingsCommand({ model: 'one' }), operation_id: 'browser-one' };
    await manager.updateSettings(first);
    await manager.updateSettings({ ...settingsCommand({ model: 'two' }, 1), operation_id: 'browser-two' });
    const original = await manager.settingsSnapshot('s_settings', false, 'browser-one');
    assert.equal(original.operation?.phase, 'saved'); assert.equal(original.operation?.operation_id, 'browser-one');
    assert.equal(original.session.configured_model, 'two', 'a receipt must not roll back newer configuration');
    await manager.updateSettings(first);
    assert.equal(manager.describe('s_settings')?.configured_model, 'two');
    await assert.rejects(manager.updateSettings({ ...settingsCommand({ model: 'stale' }), operation_id: 'browser-stale' }), { key: 'settings.conflict' });
    const failed = await manager.settingsSnapshot('s_settings', false, 'browser-stale');
    assert.equal(failed.operation?.phase, 'failed'); assert.equal(failed.operation?.error, 'settings.conflict');
    assert.equal(FakeAdapter.made.length, 0);
  });

  it('saves without an agent turn and applies all choices on manual continuation', async (t) => {
    const { manager, log } = setup({}, { workModes: { codex: ['default', 'plan'] } });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: 's_settings', projectName: 'app', agent: 'codex' });
    const request = settingsCommand({ model: 'custom-model', reasoning_effort: 'high', work_mode: 'plan', mode: 'read-only' });
    const result = await manager.updateSettings(request);
    assert.equal(result.revision, 1);
    assert.equal(result.session.model, null, 'a configured model is not a native report');
    assert.equal(FakeAdapter.made.length, 0, 'saving spends no model turn');
    assert.deepEqual(await manager.updateSettings(request), result, 'redelivery returns its original result');
    await assert.rejects(manager.updateSettings({ ...request, changes: { model: 'other' } }), { key: 'settings.conflict' });
    await manager.submit('s_settings', 'Continue');
    const spec = FakeAdapter.made[0]!.spec;
    assert.deepEqual([spec.model, spec.reasoningEffort, spec.workMode, spec.mode], ['custom-model', 'high', 'plan', 'read-only']);
    assert.equal(log.getSession('s_settings')?.settings_revision, 1);
  });

  it('waits for native completion, serializes submissions, and resumes the same history', async (t) => {
    const { manager, log } = setup({}, { durable: true });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: 's_settings', projectName: 'app', model: 'old' });
    await manager.submit('s_settings', 'Work');
    const adapter = FakeAdapter.made[0]!;
    adapter.emit({ type: 'agent.ready', agent_session_id: 'native-existing' });
    const active = (await manager.settingsSnapshot('s_settings')).active_turn_id!;
    await assert.rejects(manager.updateSettings(settingsCommand({ model: 'new' })), { key: 'settings.interruptRequired' });
    const updating = manager.updateSettings(settingsCommand({ model: 'new', reasoning_effort: 'high' }, 0, active));
    await new Promise((done) => setImmediate(done));
    assert.equal(adapter.interrupts, 1);
    assert.equal(log.getSession('s_settings')?.model, 'old', 'an interrupt request is not evidence of completion');
    await assert.rejects(manager.submit('s_settings', 'Must not slip through'), { key: 'settings.busy' });
    adapter.emit({ type: 'agent.turn_completed', interrupted: true, is_error: false, result: null, duration_ms: 1, cost_usd: null });
    const saved = await updating;
    assert.equal(saved.session.configured_model, 'new');
    assert.equal(saved.session.residency, 'cold');
    assert.equal(FakeAdapter.made.length, 1, 'no automatic continuation');
    await manager.submit('s_settings', 'Continue manually');
    assert.equal(FakeAdapter.made[1]!.spec.resumeSessionId, 'native-existing');
    assert.equal(FakeAdapter.made[1]!.spec.requireResume, true);
    assert.equal(FakeAdapter.made[1]!.spec.model, 'new');
  });

  it('refuses queues, stale versions and unsupported efforts before side effects', async (t) => {
    const { manager, log } = setup({}, { durable: true,
      readAgentOptions: async () => ({ models: [{ id: 'small', label: 'Small', reasoning_efforts: ['low'], default_reasoning_effort: 'low' }], reasoning_efforts: ['low'], work_modes: [], default_model: 'small', default_reasoning_effort: 'low' }),
    });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: 's_settings', projectName: 'app' });
    await assert.rejects(manager.updateSettings(settingsCommand({ model: 'small', reasoning_effort: 'high' })), { key: 'settings.effortUnsupported' });
    await assert.rejects(manager.updateSettings(settingsCommand({ model: 'small' }, 4)), { key: 'settings.conflict' });
    await manager.submit('s_settings', 'First');
    await manager.submit('s_settings', 'Second');
    const active = (await manager.settingsSnapshot('s_settings')).active_turn_id!;
    await assert.rejects(manager.updateSettings(settingsCommand({ model: 'small' }, 0, active)), { key: 'settings.queued' });
    assert.equal(FakeAdapter.made[0]!.interrupts, 0);
    assert.equal(log.getSession('s_settings')?.settings_revision, 0);
  });

  it('keeps old settings on stop timeout and never recovers the deliberately cancelled turn', async (t) => {
    const { manager, log, config } = setup({}, { durable: true, settingsTimeoutMs: 5 });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: 's_settings', projectName: 'app', model: 'old' });
    await manager.submit('s_settings', 'Work');
    const active = (await manager.settingsSnapshot('s_settings')).active_turn_id!;
    await assert.rejects(manager.updateSettings(settingsCommand({ model: 'new' }, 0, active)), { key: 'settings.stopTimeout' });
    assert.equal(log.getSession('s_settings')?.model, 'old');
    assert.equal(log.execution.pending('s_settings').length, 0);
    await manager.shutdown();
    const restored = new SessionManager({ config, log, durable: true, logger: silentLogger, modes: MODES, hookCommand: 'hook',
      createAdapter: (spec) => new FakeAdapter(spec), emit: () => {} });
    t.after(() => restored.shutdown());
    restored.restore();
    const count = FakeAdapter.made.length;
    await restored.recoverPending();
    assert.equal(FakeAdapter.made.length, count);
    assert.equal((await restored.settingsSnapshot('s_settings')).operation?.phase, 'failed');
  });

  it('recovers a cut-off change as failed before turn recovery, and fences replay', async (t) => {
    const { manager, log } = setup({}, { durable: true });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: 's_settings', projectName: 'app', model: 'old' });
    const request = settingsCommand({ model: 'new' });
    const hash = JSON.stringify({ session_id: request.session_id, changes: request.changes, expected_revision: 0, interrupt_turn_id: undefined });
    const store = log.keyValueStore('settings_updates');
    store.set('pending', JSON.stringify(['s_settings']));
    store.set('s_settings', JSON.stringify({ command_id: request.command_id, phase: 'stopping', hash, target_turn_id: null }));
    manager.restore();
    await manager.recoverPending();
    await assert.rejects(manager.updateSettings(request), { key: 'settings.restarted' });
    assert.equal(log.getSession('s_settings')?.model, 'old');
    assert.equal(FakeAdapter.made.length, 0);
  });

  it('honors an interrupted settings intent even if the service dies during metadata validation', async (t) => {
    const { manager, log } = setup({}, { durable: true });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: 's_settings', projectName: 'app', model: 'old' });
    const turn = log.execution.acceptTurn('t_waiting', 's_settings', 'work-command', 'Work', {});
    log.execution.accepted(turn.id, 'native-turn');
    const store = log.keyValueStore('settings_updates');
    store.set('pending', JSON.stringify(['s_settings']));
    store.set('s_settings', JSON.stringify({ command_id: 'interrupted-settings', phase: 'validating', hash: 'request', target_turn_id: turn.id }));
    manager.restore();
    await manager.recoverPending();
    assert.equal(log.execution.pending('s_settings').length, 0);
    assert.equal(FakeAdapter.made.length, 0, 'the interrupted task must await manual continuation');
    assert.equal(log.getSession('s_settings')?.model, 'old');
  });
});

/** A stand-in agent, so the pool logic can be tested without spawning anything. */
class FakeAdapter implements AgentAdapter {
  static made: FakeAdapter[] = [];
  agentSessionId: string | null;
  running = false;
  queueDepth = 0;
  stopped = false;
  submitted: string[] = [];
  waitForTitle?: (signal: AbortSignal) => Promise<void>;
  private handlers = new Set<(event: AgentEvent) => void>();

  constructor(readonly spec: AgentSpawnSpec) {
    this.agentSessionId = spec.resumeSessionId;
    FakeAdapter.made.push(this);
  }

  async start(): Promise<void> {
    this.running = true;
  }

  submit(text: string): void {
    this.submitted.push(text);
  }

  onEvent(handler: (event: AgentEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  answered: Array<{ requestId: string; decision: string; answers: string[][] | null }> = [];
  requestParkCapMs: number | null = null;
  answer(requestId: string, answer: { decision: string; answers: string[][] | null }): void {
    this.answered.push({ requestId, decision: answer.decision, answers: answer.answers });
  }

  handedBack: string[] = [];
  handBack(requestId: string): void {
    this.handedBack.push(requestId);
  }

  interrupts = 0;
  interrupt(): boolean {
    this.interrupts++;
    return this.running;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.running = false;
    this.emit({ type: 'agent.exited', code: 0, signal: null });
  }

  findRecentToolUse(): string | null {
    return null;
  }

  emit(event: AgentEvent): void {
    for (const handler of [...this.handlers]) handler(event);
  }

  /** Drives a whole Turn: reports an id, says something, comes to rest. */
  completeTurn(sessionId = 'agent-1'): void {
    if (!this.agentSessionId) this.emit({ type: 'agent.ready', agent_session_id: sessionId });
    this.emit({ type: 'agent.text', text: 'sure' });
    this.emit({ type: 'agent.turn_completed', is_error: false, interrupted: false, result: 'sure', duration_ms: 5, cost_usd: null });
  }
}

function setup(overrides: Partial<Record<string, unknown>> = {}, deps: Partial<SessionManagerDeps> = {}): {
  manager: SessionManager;
  events: ControlEvent[];
  config: DaemonConfig;
  log: EventLog;
} {
  FakeAdapter.made = [];
  const config = validateConfig(
    {
      maxWarmSessions: 2,
      idleTimeoutMs: 1_000,
      projects: [
        { name: 'app', cwd: '/srv/app' },
        { name: 'web', cwd: '/srv/web' },
        { name: 'api', cwd: '/srv/api' },
      ],
      connector: { kind: 'some-chat-platform' },
      ...overrides,
    },
    {},
  );
  const log = new EventLog(':memory:');
  const events: ControlEvent[] = [];
  const manager = new SessionManager({
    config,
    log,
    logger: silentLogger,
    createAdapter: (spec) => new FakeAdapter(spec),
    emit: (event) => events.push(event),
    hookCommand: 'node hook.js --owner=boss',
    modes: MODES,
    ...deps,
  });
  return { manager, events, config, log };
}

/** Each agent's own Modes, as the composer hands them over. */
const MODES = { claude: ['acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'], codex: ['read-only', 'auto', 'approve-for-me', 'full-access'] };

const ids = { app: 's_app000000', web: 's_web000000', api: 's_api000000' };

describe('SessionManager follow-up modes', () => {
  it('applies model, effort and permissions with one durable message in the same conversation and retains them for follow-ups', async (t) => {
    const deps = { durable: true, workModes: { codex: ['default', 'plan'] } };
    const { manager, log, config, events } = setup({}, deps);
    t.after(() => manager.shutdown());
    manager.create({ sessionId: ids.app, projectName: 'app', agent: 'codex', model: 'old', reasoning_effort: 'low', mode: 'auto' });
    await manager.submit(ids.app, 'Remember this conversation');
    FakeAdapter.made.at(-1)!.completeTurn('same-native-thread');
    const choices = { model: 'new', reasoning_effort: 'high', work_mode: 'plan', mode: 'read-only' };
    await manager.submit(ids.app, 'Use these choices', choices, 'request', 'message-with-settings');
    const adapter = FakeAdapter.made.at(-1)!;
    assert.equal(adapter.spec.resumeSessionId, 'same-native-thread');
    assert.deepEqual([adapter.spec.model, adapter.spec.reasoningEffort, adapter.spec.workMode, adapter.spec.mode], ['new', 'high', 'plan', 'read-only']);
    assert.deepEqual(adapter.submitted, ['Use these choices']);
    assert.ok(events.some((e) => e.type === 'turn.started' && e.request_id === 'request' && e.configured_model === 'new' && e.reasoning_effort === 'high'));
    adapter.completeTurn();
    await manager.submit(ids.app, 'Use these choices', choices, 'retry', 'message-with-settings');
    assert.deepEqual(adapter.submitted, ['Use these choices'], 'a lost receipt cannot execute twice');
    assert.equal(log.getSession(ids.app)?.settings_revision, 1);
    await manager.shutdown();
    const restored = new SessionManager({ config, log, ...deps, logger: silentLogger, hookCommand: 'hook', modes: MODES,
      createAdapter: (spec) => new FakeAdapter(spec), emit() {} });
    t.after(() => restored.shutdown());
    await restored.submit(ids.app, 'Continue');
    assert.deepEqual([FakeAdapter.made.at(-1)!.spec.model, FakeAdapter.made.at(-1)!.spec.reasoningEffort, FakeAdapter.made.at(-1)!.spec.resumeSessionId], ['new', 'high', 'same-native-thread']);
  });

  it('rejects incompatible effort before accepting a message, and uses the new model default for inherited effort', async (t) => {
    const { manager, log } = setup({}, { durable: true,
      readAgentOptions: async () => ({ models: [{ id: 'small', label: 'Small', reasoning_efforts: ['low'], default_reasoning_effort: 'low' }],
        reasoning_efforts: ['low'], work_modes: [], default_model: 'small', default_reasoning_effort: 'low' }),
    });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: ids.app, projectName: 'app', model: 'old', reasoning_effort: 'high' });
    await assert.rejects(manager.submit(ids.app, 'Do not run', { model: 'small', reasoning_effort: 'high' }), { key: 'settings.effortUnsupported' });
    assert.equal(log.execution.pending(ids.app).length, 0);
    assert.equal(log.getSession(ids.app)?.model, 'old');
    assert.equal(FakeAdapter.made.length, 0);
    await manager.submit(ids.app, 'Use the default effort', { model: 'small' });
    assert.equal(FakeAdapter.made[0]!.spec.reasoningEffort, 'low');
  });

  it('blocks concurrent settings and messages during validation, and refuses a model change during active or queued work', async (t) => {
    let release!: () => void;
    const { manager, log } = setup({}, { durable: true, readAgentOptions: () => new Promise((resolve) => {
      release = () => resolve({ models: [], reasoning_efforts: [], work_modes: [], default_model: null, default_reasoning_effort: null });
    }) });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: 's_settings', projectName: 'app', model: 'old' });
    const sending = manager.submit('s_settings', 'First', { model: 'new' });
    await new Promise((done) => setImmediate(done));
    await assert.rejects(manager.submit('s_settings', 'Must not slip through'), SessionModeBusyError);
    await assert.rejects(manager.updateSettings(settingsCommand({ model: 'other' })), SessionModeBusyError);
    assert.equal(log.getSession('s_settings')?.model, 'old');
    release(); await sending;
    await assert.rejects(manager.submit('s_settings', 'Must not interrupt', { model: 'other' }), SessionModeBusyError);
    await manager.submit('s_settings', 'Queued');
    await assert.rejects(manager.submit('s_settings', 'Must not replace queued settings', { model: 'other' }), SessionModeBusyError);
    assert.equal(log.getSession('s_settings')?.model, 'new');
    assert.equal(log.execution.pending('s_settings').length, 2);
  });

  it('leaves a Codex plan in the same thread and preserves permissions, model and effort after a restart', async (t) => {
    const workModes = { codex: ['default', 'plan'] };
    const { manager, log, config, events } = setup({}, { workModes });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: ids.app, projectName: 'app', agent: 'codex', model: 'selected', reasoning_effort: 'high', work_mode: 'plan', mode: 'read-only' });
    await manager.submit(ids.app, 'Make a plan');
    FakeAdapter.made.at(-1)!.completeTurn('saved-plan-thread');
    await manager.submit(ids.app, 'Implement the plan', { work_mode: 'default' }, 'execute-request');
    const execution = FakeAdapter.made.at(-1)!;
    assert.equal(execution.spec.resumeSessionId, 'saved-plan-thread');
    assert.deepEqual([execution.spec.workMode, execution.spec.mode, execution.spec.model, execution.spec.reasoningEffort],
      ['default', 'read-only', 'selected', 'high']);
    assert.deepEqual(execution.submitted, ['Implement the plan']);
    assert.ok(events.some((entry) => entry.type === 'turn.started' && entry.request_id === 'execute-request'
      && entry.work_mode === 'default' && entry.mode === 'read-only'));
    execution.completeTurn();
    await manager.shutdown();
    const resumed = new SessionManager({ config, log, logger: silentLogger, hookCommand: 'hook', modes: MODES, workModes,
      createAdapter: (spec) => new FakeAdapter(spec), emit: () => {} });
    t.after(() => resumed.shutdown());
    await resumed.submit(ids.app, 'Continue execution');
    assert.equal(resumed.describe(ids.app)?.work_mode, 'default');
    assert.equal(FakeAdapter.made.at(-1)!.spec.workMode, 'default');
    assert.equal(FakeAdapter.made.at(-1)!.spec.resumeSessionId, 'saved-plan-thread');
  });

  it('changes a warm Claude plan to the effective managed execution permissions', async (t) => {
    const { manager, log } = setup({}, {
      modeDefaults: { claude: 'auto' },
      resolveSessionMode: async ({ mode }) => mode === 'auto' ? 'acceptEdits' : mode,
      createAdapter: (spec) => {
        const adapter = new FakeAdapter(spec);
        adapter.waitForTitle = (signal) => new Promise<void>((done) => signal.addEventListener('abort', () => done(), { once: true }));
        return adapter;
      },
    });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: ids.app, projectName: 'app', mode: 'plan', model: 'chosen', reasoning_effort: 'max' });
    await manager.submit(ids.app, 'Plan');
    const planning = FakeAdapter.made.at(-1)!;
    planning.completeTurn('claude-plan');
    assert.equal(planning.running, true, 'the adapter is still waiting for its title');
    await manager.submit(ids.app, 'Execute', { mode: 'auto' });
    assert.equal(planning.stopped, true);
    const execution = FakeAdapter.made.at(-1)!;
    assert.equal(execution.spec.resumeSessionId, 'claude-plan');
    assert.deepEqual([execution.spec.mode, execution.spec.workMode, execution.spec.model, execution.spec.reasoningEffort],
      ['acceptEdits', null, 'chosen', 'max']);
    assert.equal(log.getSession(ids.app)?.mode, 'acceptEdits');
  });

  it('rejects invalid, active and parked changes without submitting text or altering modes', async (t) => {
    const { manager, log } = setup({}, { workModes: { codex: ['default', 'plan'] } });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: ids.app, projectName: 'app', agent: 'codex', work_mode: 'plan', mode: 'read-only' });
    for (const values of [{ mode: 'invented' }, { work_mode: 'invalid' }, { work_mode: '' }, { work_mode: 'bad\nmode' }]) {
      await assert.rejects(manager.submit(ids.app, 'should not run', values));
    }
    assert.equal(FakeAdapter.made.length, 0);
    await manager.submit(ids.app, 'Plan');
    await assert.rejects(manager.submit(ids.app, 'Execute', { work_mode: 'default' }), SessionModeBusyError);
    const planning = FakeAdapter.made.at(-1)!;
    planning.completeTurn();
    manager.park(ids.app, 'a_pending');
    await assert.rejects(manager.submit(ids.app, 'Execute', { work_mode: 'default' }), SessionModeBusyError);
    assert.equal(log.getSession(ids.app)?.work_mode, 'plan');
    assert.deepEqual(planning.submitted, ['Plan']);
  });

  it('serializes a mode change with cold startup and later prompts, and rejects a duplicate execution', async (t) => {
    let started!: () => void;
    const { manager } = setup({}, { workModes: { codex: ['default', 'plan'] }, createAdapter: (spec) => {
      const adapter = new FakeAdapter(spec);
      adapter.start = () => new Promise<void>((done) => { started = () => { adapter.running = true; done(); }; });
      return adapter;
    } });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: ids.app, projectName: 'app', agent: 'codex', work_mode: 'plan' });
    const execution = manager.submit(ids.app, 'Execute', { work_mode: 'default' });
    await new Promise((done) => setImmediate(done));
    await assert.rejects(manager.submit(ids.app, 'Execute again', { work_mode: 'default' }), SessionModeBusyError);
    const followup = manager.submit(ids.app, 'Then verify');
    assert.equal(FakeAdapter.made.length, 1);
    started();
    await Promise.all([execution, followup]);
    assert.equal(FakeAdapter.made.length, 1);
    assert.deepEqual(FakeAdapter.made[0]!.submitted, ['Execute', 'Then verify']);
    assert.equal(FakeAdapter.made[0]!.spec.workMode, 'default');
  });
});

describe('SessionManager archiving', () => {
  it('keeps completed work and its history while hiding it from current work, durably and idempotently', async (t) => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-archive-')), 'boss.db');
    let log = new EventLog(path);
    const { config, log: template } = setup();
    template.close();
    const events: ControlEvent[] = [];
    const make = () => new SessionManager({
      config, log, logger: silentLogger, createAdapter: (spec) => new FakeAdapter(spec),
      emit: (entry) => events.push(entry), hookCommand: 'hook', modes: MODES,
    });
    let manager = make();
    t.after(async () => { await manager.shutdown(); log.close(); });
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'finish this');
    FakeAdapter.made.at(-1)!.completeTurn('saved-transcript');
    await new Promise((done) => setImmediate(done));
    const before = manager.describe(ids.app)!;
    const archived = manager.setArchived(ids.app, true, 'archive-1');
    assert.equal(typeof archived.archived_at, 'number');
    assert.deepEqual({ ...archived, archived_at: null, archive_reason: null }, before, 'the state, last Turn and activity remain intact');
    assert.deepEqual(manager.inventory(), []);
    assert.deepEqual(manager.tasks(10), []);
    assert.equal(manager.tasks(10, 'archived')[0]?.session_id, ids.app);
    assert.equal(manager.tasks(10, 'all')[0]?.session_id, ids.app);
    assert.equal(manager.setArchived(ids.app, true, 'archive-2').archived_at, archived.archived_at);
    assert.equal(log.recentEvents(ids.app).filter((entry) => entry.kind === 'session.archived').length, 1);
    assert.ok(events.some((entry) => entry.type === 'session.archived' && entry.request_id === 'archive-2'));
    assert.equal(FakeAdapter.made.length, 1, 'archiving starts no agent');
    const prompt = log.recentEvents(ids.app).find((entry) => entry.kind === 'turn.started')!;
    assert.equal((prompt.payload as { text: string }).text, 'finish this');

    await manager.shutdown();
    log.close();
    log = new EventLog(path);
    manager = make();
    manager.restore();
    assert.equal(manager.describe(ids.app)?.archived_at, archived.archived_at);
    assert.deepEqual(manager.inventory(), []);
    manager.setArchived(ids.app, false, 'restore-1');
    assert.equal(manager.inventory()[0]?.archived_at, null);
    assert.equal(FakeAdapter.made.length, 1, 'restoring also starts no agent');
    assert.equal(manager.describe(ids.app)?.agent_session_id, 'saved-transcript');
  });

  it('refuses running, parked and starting work, including a prompt still in its cold start', async (t) => {
    let releaseStart: (() => void) | undefined;
    const { manager, log } = setup({}, {
      createAdapter: (spec) => {
        const adapter = new FakeAdapter(spec);
        adapter.start = () => new Promise<void>((done) => { releaseStart = () => { adapter.running = true; done(); }; });
        return adapter;
      },
    });
    t.after(async () => { await manager.shutdown(); log.close(); });
    manager.create({ sessionId: ids.web, projectName: 'web' });
    assert.throws(() => manager.setArchived(ids.web, true), SessionArchiveError);
    // A restored task stays settled while ensureAdapter is starting it.
    log.insertSession({ id: ids.app, project: 'app', origin: 'daemon', cwd: '/srv/app', agentSessionId: 'saved', model: null, state: 'settled' });
    manager.restore();
    const idle = manager.adoptTerminalSession('idle-terminal', '/srv/web', 'settled');
    const submit = manager.submit(ids.app, 'do work');
    await new Promise((done) => setImmediate(done));
    assert.equal(manager.get(ids.app)?.state, 'settled');
    assert.throws(() => manager.setArchived(ids.app, true), SessionArchiveError);
    releaseStart!();
    await submit;
    assert.throws(() => manager.setArchived(ids.app, true), SessionArchiveError);
    manager.markTurnStarted(idle.id);
    manager.park(idle.id, 'approval-1');
    assert.throws(() => manager.setArchived(idle.id, true), SessionArchiveError);
    assert.deepEqual(manager.describe(idle.id)?.parked_on, ['approval-1']);
    assert.equal(manager.describe(idle.id)?.archived_at, null);
    assert.throws(() => manager.setArchived('unknown', true), /No Session/);
  });

  it('automatically reopens a managed task for a follow-up in the same transcript', async (t) => {
    const { manager, log, events } = setup();
    t.after(async () => { await manager.shutdown(); log.close(); });
    manager.create({ sessionId: ids.app, projectName: 'app', agent: 'codex', mode: 'read-only' });
    await manager.submit(ids.app, 'first');
    FakeAdapter.made[0]!.completeTurn('saved-transcript');
    await new Promise((done) => setImmediate(done));
    manager.setArchived(ids.app, true);
    await manager.submit(ids.app, 'continue');
    const resumed = FakeAdapter.made.at(-1)!;
    assert.equal(resumed.spec.resumeSessionId, 'saved-transcript');
    assert.equal(resumed.spec.mode, 'read-only');
    assert.equal(manager.describe(ids.app)?.archived_at, null);
    assert.equal(manager.inventory()[0]?.state, 'working');
    const unarchive = events.findIndex((entry) => entry.type === 'session.unarchived');
    const start = events.findIndex((entry, index) => index > unarchive && entry.type === 'turn.started');
    assert.ok(unarchive >= 0 && start > unarchive);
  });

  it('keeps terminal work archived until actual activity, then exposes new Turns and requests', async (t) => {
    const { manager, log } = setup({}, { readSessionTitle: async () => 'A late name' });
    t.after(async () => { await manager.shutdown(); log.close(); });
    const terminal = manager.adoptTerminalSession('terminal-archived', '/srv/web', 'settled', 'claude');
    manager.setArchived(terminal.id, true);
    await manager.checkSessionTitles(Date.now() + 10_000);
    assert.equal(manager.tasks(10, 'archived')[0]?.title, 'A late name');
    assert.deepEqual(manager.inventory(), []);
    manager.markTurnStarted(terminal.id, 'new-turn');
    assert.equal(manager.inventory()[0]?.state, 'working');
    assert.equal(log.getSession(terminal.id)?.archived_at, null);
    await manager.markSettled(terminal.id, null, 'done', 'completed', 'new-turn');
    manager.setArchived(terminal.id, true);
    manager.park(terminal.id, 'new-request');
    assert.equal(manager.inventory()[0]?.state, 'parked');
    assert.equal(manager.describe(terminal.id)?.archived_at, null);
    assert.deepEqual(manager.describe(terminal.id)?.parked_on, ['new-request']);
    assert.equal(FakeAdapter.made.length, 0);
  });

  it('keeps a terminal Session archived when an old completion hook arrives again', async (t) => {
    const { manager, log, events } = setup();
    t.after(async () => { await manager.shutdown(); log.close(); });
    const terminal = manager.adoptTerminalSession('late-completion', '/srv/web', 'settled', 'claude');
    manager.markTurnStarted(terminal.id);
    await manager.markSettled(terminal.id, null, 'Finished.');
    const archived = manager.setArchived(terminal.id, true);
    await manager.markSettled(terminal.id, null, 'Finished.');
    assert.equal(manager.describe(terminal.id)?.archived_at, archived.archived_at);
    assert.deepEqual(manager.inventory(), []);
    assert.equal(events.filter((entry) => entry.type === 'session.unarchived').length, 0);
    manager.markTurnStarted(terminal.id);
    assert.equal(manager.describe(terminal.id)?.archived_at, null, 'a new prompt still reopens the work');
  });

  it('archives exited Sessions without reviving them, and filters before limiting history', async (t) => {
    const { manager, log } = setup();
    t.after(async () => { await manager.shutdown(); log.close(); });
    for (let i = 0; i < 6; i++) {
      log.insertSession({ id: `s_old${i}`, project: 'app', origin: 'terminal', cwd: '/srv/app', agentSessionId: `old-${i}`, model: null, state: 'settled' });
      log.setSessionState(`s_old${i}`, 'exited');
      manager.setArchived(`s_old${i}`, i < 5);
      assert.equal(manager.get(`s_old${i}`), undefined);
    }
    assert.deepEqual(manager.tasks(1).map((entry) => entry.session_id), ['s_old5']);
    assert.equal(manager.tasks(2, 'archived').length, 2);
    assert.equal(manager.tasks(10, 'all').length, 6);
    assert.deepEqual(manager.inventory({ includeExited: true }).map((entry) => entry.session_id), ['s_old5']);
    manager.setArchived('s_old0', false);
    assert.equal(manager.describe('s_old0')?.state, 'exited');
    assert.equal(manager.get('s_old0'), undefined);
    assert.equal(FakeAdapter.made.length, 0);
  });
});

describe('SessionManager creation and Turns', () => {
  it('creates a Daemon-origin Session and announces it', () => {
    const { manager, events, log } = setup();
    const summary = manager.create({ sessionId: ids.app, projectName: 'app' });
    assert.equal(summary.origin, 'daemon');
    assert.equal(summary.state, 'working');
    assert.equal(summary.residency, 'cold');
    assert.equal(log.getSession(ids.app)?.cwd, '/srv/app');
    const created = events.find((event) => event.type === 'session.created');
    assert.ok(created);
    assert.equal(created.state, 'working', 'older Hubs receive an explicit state during startup');
  });

  it('creates independent conversations in an unconfigured folder and resumes from its saved path', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'boss-conversation-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { manager, config, log, events } = setup({ agent: { kind: 'codex', bin: 'codex', model: 'node-model' } });
    t.after(() => manager.shutdown());
    const cwd = realpathSync(root);
    manager.create({ sessionId: ids.app, cwd, agent: 'codex', mode: 'read-only' });
    manager.create({ sessionId: ids.web, cwd, agent: 'claude' });
    assert.equal(log.getSession(ids.app)?.cwd, cwd);
    assert.equal(log.getSession(ids.app)?.project, cwd);
    assert.equal(log.getSession(ids.app)?.model, 'node-model');
    assert.equal(log.getSession(ids.web)?.agent_kind, 'claude');
    assert.equal(FakeAdapter.made.length, 0, 'empty conversations start no agent');
    await manager.submit(ids.app, 'hello');
    const first = FakeAdapter.made[0]!;
    assert.equal(first.spec.cwd, cwd);
    assert.equal(first.spec.mode, 'read-only');
    assert.deepEqual(first.submitted, ['hello']);
    assert.equal(log.recentEvents(ids.web).length, 1, 'the other conversation has only its creation event');
    first.completeTurn('saved-agent');
    await manager.shutdown();
    const resumed = new SessionManager({
      config, log, logger: silentLogger, emit: (entry) => events.push(entry),
      createAdapter: (spec) => new FakeAdapter(spec), hookCommand: 'hook', modes: MODES,
    });
    t.after(() => resumed.shutdown());
    await resumed.submit(ids.app, 'continue');
    const next = FakeAdapter.made.at(-1)!;
    assert.equal(next.spec.cwd, cwd);
    assert.equal(next.spec.agentKind, 'codex');
    assert.equal(next.spec.mode, 'read-only');
    assert.equal(next.spec.resumeSessionId, 'saved-agent');
  });

  it('uses configured folder defaults and validates an explicit directory before recording a conversation', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'boss-folder-create-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const configured = join(root, 'configured');
    mkdirSync(configured);
    writeFileSync(join(root, 'file'), 'x');
    const { manager, log } = setup({
      projects: [{ name: 'app', cwd: configured, agent: 'codex', model: 'project-model' }],
    });
    const selected = manager.create({ sessionId: ids.app, cwd: configured });
    assert.equal(selected.project, 'app');
    assert.equal(selected.agent, 'codex');
    assert.equal(log.getSession(ids.app)?.model, 'project-model');
    for (const cwd of [join(root, 'missing'), join(root, 'file'), 'relative']) {
      assert.throws(() => manager.create({ sessionId: ids.web, cwd }), /Cannot access folder/);
      assert.equal(log.getSession(ids.web), undefined);
    }
    assert.throws(() => manager.create({ sessionId: ids.web, projectName: 'app', cwd: root }), /Cannot access folder/);
  });

  it('persists conversation overrides and restores them after shutdown, independently of later defaults', async (t) => {
    const workModes = { codex: ['default', 'plan'] };
    const { manager, log, config, events } = setup({
      agent: { kind: 'codex', bin: 'codex', model: 'node-model' },
      projects: [{ name: 'app', cwd: '/srv/app', model: 'project-model' }],
    }, { workModes });
    t.after(() => manager.shutdown());
    const session = manager.create({
      sessionId: ids.app, projectName: 'app', model: 'selected-model',
      reasoning_effort: 'ultra', work_mode: 'plan', mode: 'approve-for-me',
    });
    assert.equal(session.model, null, 'a configured model is not evidence of the actual model');
    assert.equal(session.configured_model, 'selected-model');
    assert.equal(session.reasoning_effort, 'ultra');
    assert.equal(session.work_mode, 'plan');
    assert.equal(log.getSession(ids.app)?.mode, 'approve-for-me');
    assert.equal(FakeAdapter.made.length, 0, 'configuration creates no model Turn');
    await manager.submit(ids.app, 'first');
    const first = FakeAdapter.made.at(-1)!;
    assert.deepEqual([first.spec.model, first.spec.reasoningEffort, first.spec.workMode, first.spec.mode],
      ['selected-model', 'ultra', 'plan', 'approve-for-me']);
    first.completeTurn('saved-thread');
    await manager.shutdown();
    config.agent.model = 'new-default';
    const resumed = new SessionManager({
      config, log, logger: silentLogger, createAdapter: (spec) => new FakeAdapter(spec),
      emit: (entry) => events.push(entry), hookCommand: 'hook', modes: MODES, workModes,
    });
    t.after(() => resumed.shutdown());
    await resumed.submit(ids.app, 'continue');
    const next = FakeAdapter.made.at(-1)!;
    assert.equal(next.spec.resumeSessionId, 'saved-thread');
    assert.deepEqual([next.spec.model, next.spec.reasoningEffort, next.spec.workMode, next.spec.mode],
      ['selected-model', 'ultra', 'plan', 'approve-for-me']);
    assert.equal(resumed.tasks(10)[0]?.configured_model, 'selected-model');
  });

  it('restores Claude model, effort and native plan permissions after eviction and a restart', async (t) => {
    const { manager, log, config } = setup();
    t.after(() => manager.shutdown());
    const created = manager.create({
      sessionId: ids.app, projectName: 'app', agent: 'claude',
      model: 'provider/claude', reasoning_effort: 'max', mode: 'plan',
    });
    assert.equal(created.work_mode, null);
    assert.equal(created.configured_model, 'provider/claude');
    assert.equal(FakeAdapter.made.length, 0);
    await manager.submit(ids.app, 'first');
    FakeAdapter.made.at(-1)!.completeTurn('claude-saved');
    await manager.sweep(Date.now() + 2_000);
    await manager.submit(ids.app, 'follow-up');
    const warm = FakeAdapter.made.at(-1)!;
    assert.equal(warm.spec.resumeSessionId, 'claude-saved');
    assert.deepEqual([warm.spec.model, warm.spec.reasoningEffort, warm.spec.mode, warm.spec.workMode],
      ['provider/claude', 'max', 'plan', null]);
    warm.completeTurn();
    await manager.shutdown();
    const resumed = new SessionManager({
      config, log, logger: silentLogger, createAdapter: (spec) => new FakeAdapter(spec),
      emit: () => {}, hookCommand: 'hook', modes: MODES,
    });
    t.after(() => resumed.shutdown());
    await resumed.submit(ids.app, 'after restart');
    const next = FakeAdapter.made.at(-1)!;
    assert.equal(next.spec.resumeSessionId, 'claude-saved');
    assert.deepEqual([next.spec.model, next.spec.reasoningEffort, next.spec.mode, next.spec.workMode],
      ['provider/claude', 'max', 'plan', null]);
  });

  it('refuses malformed overrides and unsupported work modes before recording a conversation', () => {
    const { manager, log } = setup({}, { workModes: { codex: ['default', 'plan'] } });
    for (const options of [
      { model: ' ' }, { model: 'bad\nmodel' }, { reasoning_effort: 3 },
      { work_mode: 'plan' }, { agent: 'codex', work_mode: 'invented' },
    ]) {
      assert.throws(() => manager.create({ sessionId: ids.app, projectName: 'app', ...options } as any), /Invalid session option/);
      assert.equal(log.getSession(ids.app), undefined);
    }
  });

  it('spawns on first Turn, with the hook and no rules of its own, and records the agent id', async () => {
    const { manager, log } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'hello');

    const adapter = FakeAdapter.made[0]!;
    assert.equal(adapter.running, true);
    assert.deepEqual(adapter.submitted, ['hello']);
    assert.equal(adapter.spec.cwd, '/srv/app');
    // What stops for a human is the agent's to decide (ADR-0011).
    assert.equal('ask' in adapter.spec, false);
    assert.match(adapter.spec.hookCommand, /--owner=boss/);

    adapter.completeTurn();
    assert.equal(log.getSession(ids.app)?.agent_session_id, 'agent-1');
    assert.equal(manager.get(ids.app)?.state, 'settled');
  });

  it('resumes a cold Session instead of starting a new transcript', async () => {
    const { manager } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'first');
    const first = FakeAdapter.made[0]!;
    first.completeTurn();
    await first.stop();

    await manager.submit(ids.app, 'second');
    const second = FakeAdapter.made[1]!;
    assert.equal(second.spec.resumeSessionId, 'agent-1');
  });

  it('will not steer a Terminal-origin Session it has no path to, and says why', async () => {
    // ADR-0002: injection into a live terminal Session is possible and rejected.
    const { manager } = setup();
    const session = manager.adoptTerminalSession('agent-term', '/srv/web/src');
    assert.equal(session.origin, 'terminal');
    assert.equal(session.project, 'web');

    await assert.rejects(manager.submit(session.id, 'do a thing'), (error: Error & { key?: string }) =>
      error.key === 'notice.promptUnavailable' && /remote input connection/.test(error.message));
    assert.equal(FakeAdapter.made.length, 0, 'nothing should be spawned for a terminal Session');
  });

  it('passes prose deltas on as a preview without recording them', async () => {
    const { manager, events, log } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'hello');
    const adapter = FakeAdapter.made[0]!;
    adapter.emit({ type: 'agent.text_delta', text: 'hel' });
    adapter.emit({ type: 'agent.text_delta', text: 'lo' });
    const deltas = events.filter((event): event is Extract<ControlEvent, { type: 'turn.delta' }> => event.type === 'turn.delta');
    assert.deepEqual(deltas.map((event) => event.text), ['hel', 'lo']);
    const started = events.find((event): event is Extract<ControlEvent, { type: 'turn.started' }> => event.type === 'turn.started');
    assert.equal(deltas[0]!.turn_id, started?.turn_id);
    // The whole text follows on agent.text; storing fragments would store it twice.
    assert.ok(!log.recentEvents(ids.app).some((event) => event.kind === 'turn.delta'));
  });

  it('says what a tool call acts on, cut down, live and on the record', async () => {
    const { manager, events, log } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'hello');
    const adapter = FakeAdapter.made[0]!;
    const content = 'line\n'.repeat(10_000);
    adapter.emit({ type: 'agent.tool_use', tool_name: 'Write', tool_use_id: 'tu_1', input: { file_path: '/srv/app/a.ts', content } });
    adapter.emit({ type: 'agent.tool_use', tool_name: 'TodoWrite', tool_use_id: 'tu_2', input: { todos: [{ content: 'x' }] } });
    const activity = events.filter((event): event is Extract<ControlEvent, { type: 'turn.activity' }> => event.type === 'turn.activity');
    assert.equal(activity[0]!.tool_input!.file_path, '/srv/app/a.ts');
    assert.ok((activity[0]!.tool_input!.content as string).length < 300, 'never the file itself');
    assert.equal('tool_input' in activity[1]!, false, 'nothing short was left');
    const recorded = log.recentEvents(ids.app, 10, ['turn.activity']).map((row) => row.payload as Record<string, unknown>);
    assert.deepEqual(recorded.map((p) => [p.tool_name, (p.tool_input as Record<string, unknown> | undefined)?.file_path ?? null]), [['Write', '/srv/app/a.ts'], ['TodoWrite', null]]);
    assert.ok(recorded.every((p) => JSON.stringify(p).length < 1_024));
  });

  it('interrupts a managed Turn in flight, and refuses an unsupported terminal control', async () => {
    const { manager, events } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    assert.equal(await manager.interrupt(ids.app), false, 'nothing is running yet');
    await manager.submit(ids.app, 'long job');
    const adapter = FakeAdapter.made[0]!;
    assert.equal(manager.canInterrupt(ids.app), true);
    assert.equal(await manager.interrupt(ids.app), true);
    assert.equal(adapter.interrupts, 1);

    adapter.emit({ type: 'agent.turn_completed', is_error: true, interrupted: true, result: null, duration_ms: 5, cost_usd: null });
    const completed = events.find((event): event is Extract<ControlEvent, { type: 'turn.completed' }> => event.type === 'turn.completed');
    assert.equal(completed?.interrupted, true);

    const terminal = manager.adoptTerminalSession('agent-term', '/srv/web');
    assert.equal(manager.canInterrupt(terminal.id), false);
    assert.equal(await manager.interrupt(terminal.id), false);
    const notices = events.filter((event): event is Extract<ControlEvent, { type: 'notice' }> => event.type === 'notice');
    assert.match(notices.at(-1)!.text, /remote Turn control/);
  });
});

describe('SessionManager agent and mode', () => {
  it('defaults managed Claude to Auto, persists capability fallback and rejects Manual', async () => {
    const { manager, events, log } = setup({}, {
      modeDefaults: { claude: 'auto' },
      resolveSessionMode: async ({ mode, model }) => mode === 'auto' && model === 'quick' ? 'acceptEdits' : mode,
    });
    const summary = manager.create({ sessionId: ids.app, projectName: 'app', model: 'quick' });
    assert.equal(summary.mode, 'auto');
    assert.equal(events.find((entry) => entry.type === 'session.created')?.mode, 'auto');
    await manager.submit(ids.app, 'go');
    assert.equal(FakeAdapter.made[0]!.spec.mode, 'acceptEdits');
    assert.equal(log.getSession(ids.app)?.mode, 'acceptEdits');
    assert.throws(() => manager.create({ sessionId: ids.web, projectName: 'app', mode: 'manual' }), /no mode "manual"/i);
    manager.create({ sessionId: ids.web, projectName: 'app' });
    await assert.rejects(manager.submit(ids.web, 'go', { mode: 'manual' }), /no mode "manual"/i);
    assert.equal(FakeAdapter.made.length, 1, 'a refused Manual follow-up starts no process');
  });

  it('runs a task on the Project\'s agent, in the agent\'s own default, unless told otherwise', async () => {
    const { manager, events, log } = setup();
    const summary = manager.create({ sessionId: ids.app, projectName: 'app' });
    assert.equal(summary.agent, 'claude');
    // None picked is none passed: Boss Agent does not fill one in (ADR-0011).
    assert.equal(summary.mode, null);
    assert.equal(log.getSession(ids.app)?.mode, null);
    const created = events.find((event) => event.type === 'session.created');
    assert.equal(created?.type === 'session.created' && created.agent, 'claude');
    await manager.submit(ids.app, 'go');
    assert.equal(FakeAdapter.made[0]!.spec.agentKind, 'claude');
    assert.equal(FakeAdapter.made[0]!.spec.mode, null);
  });

  it('does not hand a Project\'s model to a different agent', async () => {
    const { manager } = setup({
      projects: [{ name: 'app', cwd: '/srv/app', model: 'opus' }],
    });
    manager.create({ sessionId: ids.app, projectName: 'app', agent: 'codex' });
    manager.create({ sessionId: ids.web, projectName: 'app' });
    await manager.submit(ids.app, 'go');
    await manager.submit(ids.web, 'go');
    assert.equal(FakeAdapter.made[0]!.spec.model, null);
    assert.equal(FakeAdapter.made[1]!.spec.model, 'opus');
  });

  it('reads a Mode however the Operator typed it, and keeps it as the agent names it', async () => {
    const { manager, log } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app', mode: 'accept-edits' });
    manager.create({ sessionId: ids.web, projectName: 'app', agent: 'codex', mode: 'Read_Only' });
    assert.equal(log.getSession(ids.app)?.mode, 'acceptEdits');
    assert.equal(log.getSession(ids.web)?.mode, 'read-only');
    await manager.submit(ids.app, 'go');
    assert.equal(FakeAdapter.made[0]!.spec.mode, 'acceptEdits');
  });
});

describe('SessionManager finished tasks', () => {
  it('brings a killed task back on a new prompt, resuming its transcript in its mode', async () => {
    const { manager, events } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app', mode: 'acceptEdits' });
    await manager.submit(ids.app, 'first');
    FakeAdapter.made[0]!.completeTurn();
    await manager.kill(ids.app);
    assert.equal(manager.get(ids.app), undefined);

    events.length = 0;
    await manager.submit(ids.app, 'again');
    const resumed = events.find((event) => event.type === 'session.created');
    assert.ok(resumed?.type === 'session.created' && resumed.resumed === true);
    assert.equal(resumed.mode, 'acceptEdits');
    const adapter = FakeAdapter.made[1]!;
    assert.equal(adapter.spec.resumeSessionId, 'agent-1');
    assert.equal(adapter.spec.mode, 'acceptEdits');
    assert.deepEqual(adapter.submitted, ['again']);
    assert.equal(manager.get(ids.app)?.state, 'working');
  });

  it('brings back a task left behind by a restart', async () => {
    const { manager, config, log } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'go');
    FakeAdapter.made[0]!.completeTurn();
    await manager.kill(ids.app);

    const events: ControlEvent[] = [];
    const later = new SessionManager({
      config,
      log,
      logger: silentLogger,
      createAdapter: (spec) => new FakeAdapter(spec),
      emit: (event) => events.push(event),
      hookCommand: 'node hook.js --owner=boss',
      modes: MODES,
    });
    later.restore();
    assert.equal(later.get(ids.app), undefined, 'a killed task is not restored as live');
    await later.submit(ids.app, 'more');
    assert.equal(FakeAdapter.made.at(-1)!.spec.resumeSessionId, 'agent-1');
  });

  it('does not bring back an ended terminal conversation it cannot check is free', async () => {
    // Without a way to see who else has it open, a resume could give it two writers.
    const { manager } = setup();
    const session = manager.adoptTerminalSession('agent-term', '/srv/web', 'settled', 'claude');
    manager.markEnded(session.id, null);
    await assert.rejects(manager.submit(session.id, 'hi'), (error: Error & { key?: string }) => error.key === 'notice.promptUnavailable');
    assert.equal(manager.get(session.id), undefined);
    assert.equal(FakeAdapter.made.length, 0);
  });

  it('lists both task origins, finished ones included', async () => {
    const { manager } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app', agent: 'codex', mode: 'full-access' });
    manager.create({ sessionId: ids.web, projectName: 'web' });
    await manager.kill(ids.web);
    const terminal = manager.adoptTerminalSession('agent-term', '/srv/api');

    const tasks = manager.tasks(10);
    assert.deepEqual(tasks.map((task) => task.session_id).sort(), [ids.app, ids.web, terminal.id].sort());
    const killed = tasks.find((task) => task.session_id === ids.web)!;
    assert.equal(killed.state, 'exited');
    assert.equal(killed.residency, 'cold');
    const live = tasks.find((task) => task.session_id === ids.app)!;
    assert.equal(live.agent, 'codex');
    assert.equal(live.mode, 'full-access');
    assert.equal(manager.describe(ids.web)?.state, 'exited');
    assert.equal(manager.describe('s_nope000000'), undefined);
  });
});

describe('SessionManager hook resolution', () => {
  it('finds a Session by the agent id it already knows', async () => {
    const { manager } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'hi');
    FakeAdapter.made[0]!.completeTurn();
    assert.equal(manager.resolveForHook('agent-1', '/srv/app').id, ids.app);
  });

  it('claims its own Session when the hook beats the agent stream', async () => {
    // The agent reports its id on stdout, but a hook can reach us first if that
    // output is still buffered. Treating our own Session as a stranger would make
    // it un-steerable for the rest of its life.
    const { manager } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'hi');
    const resolved = manager.resolveForHook('agent-unseen', '/srv/app');
    assert.equal(resolved.id, ids.app);
    assert.equal(resolved.origin, 'daemon');
    assert.equal(manager.get(ids.app)?.agentSessionId, 'agent-unseen');
  });

  it('adopts anything else as Terminal-origin', () => {
    const { manager } = setup();
    const resolved = manager.resolveForHook('agent-foreign', '/srv/api');
    assert.equal(resolved.origin, 'terminal');
    assert.equal(resolved.project, 'api');
    // A second hook from the same Session must not create a second record.
    assert.equal(manager.resolveForHook('agent-foreign', '/srv/api').id, resolved.id);
  });

  it('reopens a terminal Session that ended and was resumed, under the id it had', () => {
    // `claude --resume` in a terminal: the same transcript, so the same Session. It
    // used to be inserted again under its old id, and every hook it sent was lost.
    const { manager, events, log } = setup();
    const agentId = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
    const first = manager.resolveForHook(agentId, '/srv/api');
    manager.markEnded(first.id, 'prompt_input_exit');
    events.length = 0;

    const again = manager.resolveForHook(agentId, '/srv/web');

    assert.equal(again.id, first.id);
    assert.equal(again.origin, 'terminal');
    assert.equal(again.state, 'working');
    assert.equal(again.project, 'web');
    assert.equal(log.getSession(first.id)?.closed_at, null);
    assert.deepEqual(manager.inventory().map((session) => session.session_id), [first.id]);
    const created = events.find((event) => event.type === 'session.created');
    assert.equal(created?.type === 'session.created' && created.session_id, first.id);
  });

  it('gives a terminal Session the agent\'s whole id when its short form is taken', () => {
    const { manager } = setup();
    const one = manager.resolveForHook('aaaaaaaaa-1111', '/srv/api');
    const other = manager.resolveForHook('aaaaaaaaa-2222', '/srv/api');
    assert.equal(one.id, 's_taaaaaaaaa');
    assert.equal(other.id, 's_taaaaaaaaa2222');
    assert.equal(manager.inventory().length, 2);
  });

  it('does not grow a terminal twin when a Session we spawned announces itself', async () => {
    // With hooks installed globally, SessionStart fires for Sessions *we* started
    // too. Adopting one of those would leave the Operator looking at the same work
    // twice, one copy of it steerable and one not.
    const { manager } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'hi');
    const announced = manager.resolveForHook('agent-1', '/srv/app');
    assert.equal(announced.id, ids.app);
    assert.equal(announced.origin, 'daemon');
    assert.equal(manager.inventory().length, 1);
  });
});

describe('SessionManager titles', () => {
  const titled = (events: ControlEvent[]) =>
    events.filter((event): event is Extract<ControlEvent, { type: 'session.titled' }> => event.type === 'session.titled');

  function holdTitle(adapter: FakeAdapter): () => void {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    adapter.waitForTitle = (signal) => new Promise<void>((resolve) => {
      const done = () => { signal.removeEventListener('abort', done); resolve(); };
      if (signal.aborted) return done();
      signal.addEventListener('abort', done, { once: true });
      void pending.then(done);
    });
    return finish;
  }

  it('publishes completion immediately and releases the process only after its delayed Title', async (t) => {
    const { manager, events, log } = setup();
    t.after(() => manager.shutdown());
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'fix the login bug');
    const adapter = FakeAdapter.made[0]!;
    const finish = holdTitle(adapter);
    adapter.completeTurn();
    assert.equal(manager.describe(ids.app)?.state, 'settled');
    assert.ok(events.some((e) => e.type === 'turn.completed'));
    assert.equal(adapter.stopped, false);
    adapter.emit({ type: 'agent.titled', title: 'Late title' });
    finish();
    await new Promise(setImmediate);
    assert.equal(log.getSession(ids.app)?.title, 'Late title');
    assert.equal(adapter.stopped, true);
    assert.equal(events.filter((e) => e.type === 'turn.completed').length, 1);
  });

  it('cancels automatic release when a follow-up arrives during the Title wait', async (t) => {
    const { manager } = setup();
    t.after(() => manager.shutdown());
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'first');
    const adapter = FakeAdapter.made[0]!;
    const finish = holdTitle(adapter);
    adapter.completeTurn();
    await manager.submit(ids.app, 'follow up');
    finish();
    await new Promise(setImmediate);
    assert.equal(adapter.stopped, false);
    assert.equal(FakeAdapter.made.length, 1);
    assert.deepEqual(adapter.submitted, ['first', 'follow up']);
    assert.equal(manager.describe(ids.app)?.state, 'working');
  });

  it('bounds the Title wait, preserving an untitled Session for the next resume', async (t) => {
    const { manager } = setup({}, { titleGraceMs: 5 });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'first');
    const adapter = FakeAdapter.made[0]!;
    holdTitle(adapter);
    adapter.completeTurn();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(adapter.stopped, true);
    assert.equal(manager.describe(ids.app)?.title, null);
    await manager.submit(ids.app, 'try again');
    assert.equal(FakeAdapter.made[1]?.spec.titled, false);
  });

  for (const action of ['kill', 'shutdown'] as const) it(`${action} does not wait for a stuck Title`, async () => {
    const { manager } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'first');
    const adapter = FakeAdapter.made[0]!;
    holdTitle(adapter);
    adapter.completeTurn();
    await (action === 'kill' ? manager.kill(ids.app) : manager.shutdown());
    assert.equal(adapter.stopped, true);
  });

  it('polls terminal names after settling and on a rename, without announcing another Turn', async () => {
    let name: string | null = null;
    const sources: Array<{ agent: string | null; agentSessionId: string; transcriptPath: string | null }> = [];
    const { manager, events, log } = setup({}, { readSessionTitle: async (source) => { sources.push(source); return name; } });
    const session = manager.adoptTerminalSession('codex-native', '/srv/web', 'working', 'codex');
    await manager.markSettled(session.id, '/native/rollout.jsonl', 'Done');
    const completion = events.find((e) => e.type === 'session.settled');
    assert.ok(completion?.type === 'session.settled' && completion.result_id);
    assert.equal(manager.describe(session.id)?.last_turn?.result_id, completion.result_id);
    const activity = manager.describe(session.id)!.last_activity_at;
    name = 'Late Codex title';
    await manager.checkSessionTitles(10_000);
    await manager.checkSessionTitles(12_000);
    name = 'Renamed';
    await manager.checkSessionTitles(15_000);
    assert.deepEqual(titled(events).map((e) => e.title), ['Late Codex title', 'Renamed']);
    assert.equal(events.filter((e) => e.type === 'session.settled').length, 1);
    assert.equal(manager.describe(session.id)!.last_activity_at, activity);
    assert.equal(log.getSession(session.id)?.agent_kind, 'codex');
    assert.deepEqual(sources.map((s) => s.agent), ['codex', 'codex', 'codex']);
    assert.ok(sources.every((s) => s.agentSessionId === 'codex-native' && s.transcriptPath === '/native/rollout.jsonl'));
  });

  it('recovers a terminal agent kind from a later hook and retains it on restart', () => {
    const { manager, log } = setup();
    const session = manager.adoptTerminalSession('codex-native', '/srv/web');
    manager.resolveForHook('codex-native', '/srv/web', 'working', 'codex');
    assert.equal(log.getSession(session.id)?.agent_kind, 'codex');
    manager.restore();
    assert.equal(manager.describe(session.id)?.agent, 'codex');
  });

  it('keeps the Title the agent gives a task, and announces only a change', async () => {
    const { manager, events, log } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'fix the login bug');
    const adapter = FakeAdapter.made[0]!;
    adapter.emit({ type: 'agent.titled', title: '  Fix the\nlogin bug ' });
    adapter.emit({ type: 'agent.titled', title: 'Fix the login bug' });
    adapter.emit({ type: 'agent.titled', title: '   ' });
    adapter.emit({ type: 'agent.titled', title: 'An older first-message preview', source: 'preview' });
    assert.deepEqual(
      titled(events).map((event) => [event.session_id, event.project, event.title]),
      [[ids.app, 'app', 'Fix the login bug']],
    );
    assert.equal(manager.describe(ids.app)?.title, 'Fix the login bug');
    assert.equal(manager.get(ids.app)?.label, 'app · Fix the login bug');
    assert.equal(log.getSession(ids.app)?.title, 'Fix the login bug');
    adapter.emit({ type: 'agent.titled', title: 'Renamed' });
    assert.equal(titled(events).length, 2);
  });

  it('synchronizes a managed Session name after its process was released without repeating completion', async (t) => {
    let name: string | null = null;
    const { manager, log, events } = setup({ agent: { kind: 'codex' } }, {
      readSessionTitle: async () => name,
    });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'first request');
    const adapter = FakeAdapter.made[0]!;
    adapter.emit({ type: 'agent.ready', agent_session_id: 'native-managed' });
    adapter.emit({ type: 'agent.titled', title: 'first request', source: 'preview' });
    adapter.completeTurn();
    await new Promise(setImmediate);
    assert.equal(adapter.stopped, true);
    const activity = manager.describe(ids.app)!.last_activity_at;
    name = 'Native managed name';
    await manager.checkSessionTitles(10_000);
    name = 'Renamed later';
    await manager.checkSessionTitles(15_000);
    assert.deepEqual(titled(events).map((e) => e.title), ['first request', 'Native managed name', 'Renamed later']);
    assert.equal(log.getSession(ids.app)?.title, 'Renamed later');
    assert.equal(manager.describe(ids.app)?.last_activity_at, activity);
    assert.equal(FakeAdapter.made.length, 1);
    assert.equal(events.filter((e) => e.type === 'turn.completed').length, 1);
  });

  it('backfills restored and ended managed Sessions without reviving them or starting an agent', async (t) => {
    const { manager, config, log } = setup({ agent: { kind: 'codex' } });
    for (const [sessionId, project] of [[ids.app, 'app'], [ids.web, 'web']] as const) {
      manager.create({ sessionId, projectName: project });
      await manager.submit(sessionId, 'first request');
      FakeAdapter.made.at(-1)!.emit({ type: 'agent.ready', agent_session_id: `native-${project}` });
      FakeAdapter.made.at(-1)!.emit({ type: 'agent.titled', title: 'first request', source: 'preview' });
    }
    await manager.kill(ids.app);
    await manager.shutdown();
    const events: ControlEvent[] = [];
    const restored = new SessionManager({
      config, log, logger: silentLogger, hookCommand: 'hook', modes: MODES,
      createAdapter: () => { throw new Error('title backfill must never start an agent'); },
      emit: (event) => events.push(event),
      readSessionTitle: async ({ agentSessionId }) => `Name for ${agentSessionId}`,
    });
    t.after(() => restored.shutdown());
    restored.restore();
    await restored.checkSessionTitles();
    assert.equal(restored.describe(ids.app)?.title, 'Name for native-app');
    assert.equal(restored.describe(ids.web)?.title, 'Name for native-web');
    assert.equal(restored.get(ids.app), undefined, 'ended Sessions remain outside the live map');
    assert.equal(restored.describe(ids.app)?.state, 'exited');
    assert.deepEqual(restored.inventory().map((session) => session.session_id), [ids.web]);
    assert.equal(events.filter((e) => e.type === 'session.created' || e.type === 'turn.completed').length, 0);
  });

  it('protects a native in-band name from an older metadata read and a later preview', async (t) => {
    let finish!: (title: string) => void;
    const { manager, events } = setup({}, { readSessionTitle: () => new Promise<string>((resolve) => { finish = resolve; }) });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'request');
    const adapter = FakeAdapter.made[0]!;
    adapter.emit({ type: 'agent.ready', agent_session_id: 'native-managed' });
    const checking = manager.checkSessionTitles();
    adapter.emit({ type: 'agent.titled', title: 'New native name', source: 'name' });
    finish('Old metadata name');
    await checking;
    adapter.emit({ type: 'agent.titled', title: 'Old preview', source: 'preview' });
    assert.deepEqual(titled(events).map((e) => e.title), ['New native name']);
  });

  it('does not apply a historical read after its Session was revived', async (t) => {
    let finish!: (title: string) => void;
    const { manager } = setup({}, { readSessionTitle: () => new Promise<string>((resolve) => { finish = resolve; }) });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'request');
    FakeAdapter.made[0]!.emit({ type: 'agent.ready', agent_session_id: 'native-managed' });
    await manager.kill(ids.app);
    const checking = manager.checkSessionTitles();
    await manager.submit(ids.app, 'new request');
    FakeAdapter.made[1]!.emit({ type: 'agent.titled', title: 'New native name' });
    finish('Old historical name');
    await checking;
    assert.equal(manager.describe(ids.app)?.title, 'New native name');
    assert.equal(manager.describe(ids.app)?.state, 'working');
  });

  it('labels an untitled task by its id, and carries the Title through a revival', async () => {
    const { manager, events } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    assert.equal(manager.describe(ids.app)?.title, null);
    assert.equal(manager.get(ids.app)?.label, 'app/app000');
    await manager.submit(ids.app, 'fix the login bug');
    assert.equal(FakeAdapter.made[0]!.spec.titled, false);
    FakeAdapter.made[0]!.emit({ type: 'agent.titled', title: 'Fix the login bug' });
    FakeAdapter.made[0]!.completeTurn();
    await manager.kill(ids.app);
    await manager.submit(ids.app, 'and add a test');
    const revived = events.filter((event): event is Extract<ControlEvent, { type: 'session.created' }> => event.type === 'session.created');
    assert.equal(revived.at(-1)?.resumed, true);
    assert.equal(revived.at(-1)?.title, 'Fix the login bug');
    assert.equal(FakeAdapter.made[1]!.spec.titled, true);
  });

  it('reads a Terminal-origin Session\'s Title from its transcript when it comes to rest', async () => {
    const read: string[] = [];
    let title: string | null = 'Hub page session labels';
    const { manager, events } = setup({}, {
      readTranscriptTitle: async (path) => {
        read.push(path);
        return title;
      },
    });
    const session = manager.adoptTerminalSession('agent-term', '/srv/web');
    await manager.markSettled(session.id, '/t/agent-term.jsonl');
    await manager.markSettled(session.id, '/t/agent-term.jsonl');
    title = null;
    await manager.markSettled(session.id, '/t/agent-term.jsonl');
    assert.deepEqual(read, ['/t/agent-term.jsonl', '/t/agent-term.jsonl', '/t/agent-term.jsonl']);
    assert.deepEqual(titled(events).map((event) => event.title), ['Hub page session labels']);
    // Named before the settled notice goes out, so that notice can say which task it was.
    const kinds = events.map((event) => event.type);
    assert.ok(kinds.indexOf('session.titled') < kinds.indexOf('session.settled'));
    assert.equal(manager.describe(session.id)?.title, 'Hub page session labels');
  });
});

describe('SessionManager models', () => {
  const modelled = (events: ControlEvent[]) =>
    events.filter((event): event is Extract<ControlEvent, { type: 'session.model' }> => event.type === 'session.model');

  it('keeps the model the agent says it runs on, and announces only a change', async () => {
    const { manager, events, log } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    assert.equal(manager.describe(ids.app)?.model, null);
    await manager.submit(ids.app, 'fix the login bug');
    const adapter = FakeAdapter.made[0]!;
    adapter.emit({ type: 'agent.model', model: 'claude-opus-5-5' });
    adapter.emit({ type: 'agent.model', model: 'claude-opus-5-5' });
    assert.deepEqual(modelled(events).map((event) => [event.session_id, event.model]), [[ids.app, 'claude-opus-5-5']]);
    assert.equal(manager.describe(ids.app)?.model, 'claude-opus-5-5');
    assert.equal(log.getSession(ids.app)?.agent_model, 'claude-opus-5-5');
    adapter.emit({ type: 'agent.model', model: 'claude-sonnet-5' });
    assert.equal(modelled(events).length, 2);
  });

  it('resumes on the configured model, not the one the agent reported, and says which it was', async () => {
    // A task left to the agent's default stays left to it: what the agent chose is shown, never pinned.
    const { manager, events } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'fix the login bug');
    FakeAdapter.made[0]!.emit({ type: 'agent.model', model: 'claude-opus-5-5' });
    FakeAdapter.made[0]!.completeTurn();
    await manager.kill(ids.app);
    await manager.submit(ids.app, 'and add a test');
    assert.equal(FakeAdapter.made[1]!.spec.model, null);
    const revived = events.filter((event): event is Extract<ControlEvent, { type: 'session.created' }> => event.type === 'session.created');
    assert.equal(revived.at(-1)?.model, 'claude-opus-5-5');
  });
});

describe('SessionManager terminal endings', () => {
  it('retires a Terminal-origin Session that reports its own end', () => {
    const { manager, events } = setup();
    const session = manager.adoptTerminalSession('agent-term', '/srv/web');
    manager.markEnded(session.id, 'prompt_input_exit');
    const exited = events.find(
      (event): event is Extract<ControlEvent, { type: 'session.exited' }> => event.type === 'session.exited',
    );
    assert.equal(exited?.reason, 'ended');
    assert.equal(exited?.detail, 'prompt_input_exit');
    // Gone from the inventory: a closed terminal is not something to show as watchable.
    assert.equal(manager.inventory().length, 0);
  });

  it('says nothing when the same Session reports ending twice', () => {
    const { manager, events } = setup();
    const session = manager.adoptTerminalSession('agent-term', '/srv/web');
    manager.markEnded(session.id, 'other');
    manager.markEnded(session.id, 'other');
    assert.equal(events.filter((event) => event.type === 'session.exited').length, 1);
  });
});

describe('warm pool', () => {
  it('lets a finished task go rather than holding it warm', async () => {
    // The warm pool buys a fast follow-up Turn, and a task gets no follow-up: its
    // cards are answered, its result is read, and that is the interaction. Residency
    // past the last Turn costs a resident agent and buys nothing — which is what
    // lets several tasks run at once on a machine with finite memory.
    const { manager } = setup();
    for (const [sessionId, project] of [[ids.app, 'app'], [ids.web, 'web'], [ids.api, 'api']] as const) {
      manager.create({ sessionId, projectName: project });
      await manager.submit(sessionId, 'go');
      FakeAdapter.made[FakeAdapter.made.length - 1]!.completeTurn(`agent-${project}`);
    }
    for (const adapter of FakeAdapter.made) assert.equal(adapter.stopped, true);
    assert.equal(manager.warmCount(), 0, 'nothing stays resident once its task is done');
    // Cold, not gone: the transcript survives and --resume still works. This is the
    // same state an idle sweep would have reached half an hour later.
    assert.equal(manager.get(ids.app)?.state, 'settled');
    assert.equal(manager.inventory().length, 3);
  });

  it('holds on to a Session that is still mid-Turn', async () => {
    const { manager } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'go');
    // No completeTurn: the agent is still working, and stopping it would abandon
    // the Turn rather than release a finished one.
    assert.equal(FakeAdapter.made[0]!.stopped, false);
    assert.equal(manager.warmCount(), 1);
  });

  it('never releases a Terminal-origin Session, which is not ours to stop', async () => {
    const { manager } = setup();
    const session = manager.adoptTerminalSession('agent-term', '/srv/web');
    await manager.markSettled(session.id);
    assert.equal(FakeAdapter.made.length, 0);
    assert.equal(manager.get(session.id)?.state, 'settled');
  });

  it('exempts a Parked Session from the cap and from eviction', async () => {
    // ADR-0004: a Session mid-Turn cannot be resumed into a half-executed tool
    // call, and overnight Approvals must not starve the morning's work.
    const { manager } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'go');
    manager.park(ids.app, 'approval-1');
    assert.equal(manager.get(ids.app)?.state, 'parked');
    assert.equal(manager.warmCount(), 0, 'a Parked Session does not count against the cap');

    for (const [sessionId, project] of [[ids.web, 'web'], [ids.api, 'api']] as const) {
      manager.create({ sessionId, projectName: project });
      await manager.submit(sessionId, 'go');
      FakeAdapter.made[FakeAdapter.made.length - 1]!.completeTurn(`agent-${project}`);
    }

    // Two more Sessions started, filling the cap, and the Parked one was untouched.
    assert.equal(FakeAdapter.made[0]!.stopped, false);
    await manager.sweep(Date.now() + 3_600_000);
    assert.equal(FakeAdapter.made[0]!.stopped, false, 'idle sweep must skip Parked Sessions');
  });

  it('returns a Session to working — not settled — once its last Approval clears', async () => {
    const { manager } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'go');
    manager.park(ids.app, 'a1');
    manager.park(ids.app, 'a2');
    manager.unpark(ids.app, 'a1');
    assert.equal(manager.get(ids.app)?.state, 'parked');
    manager.unpark(ids.app, 'a2');
    // The tool now runs and the Turn carries on.
    assert.equal(manager.get(ids.app)?.state, 'working');
  });

  it('sweeps an idle Session but leaves one mid-Turn alone', async () => {
    const { manager, events } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'go');
    FakeAdapter.made[0]!.completeTurn();

    manager.create({ sessionId: ids.web, projectName: 'web' });
    await manager.submit(ids.web, 'still thinking');

    await manager.sweep(Date.now() + 10_000);
    assert.equal(FakeAdapter.made[0]!.stopped, true);
    assert.equal(FakeAdapter.made[1]!.stopped, false);
    const exited = events.filter(
      (event): event is Extract<ControlEvent, { type: 'session.exited' }> => event.type === 'session.exited',
    );
    assert.equal(exited.at(-1)?.reason, 'evicted');
  });

  // A message to a task idle past the timeout resumed its
  // agent, and the sweep stopped it mid-start, before the Turn had made the Session working.
  for (const durable of [false, true]) it(`leaves an agent starting for a message alone in the idle sweep${durable ? ' (durable)' : ''}`, async (t) => {
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    let hold = false;
    const { manager } = setup({}, {
      durable,
      createAdapter: (spec) => {
        const adapter = new FakeAdapter(spec);
        if (hold) adapter.start = async () => { await gate; adapter.running = true; };
        return adapter;
      },
    });
    t.after(() => manager.shutdown());
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'go');
    FakeAdapter.made[0]!.completeTurn('agent-app');
    await manager.sweep(Date.now() + 10_000);
    assert.equal(FakeAdapter.made[0]!.stopped, true);

    hold = true;
    const submitting = manager.submit(ids.app, 'follow-up');
    while (FakeAdapter.made.length < 2) await new Promise((done) => setImmediate(done));
    await manager.sweep(Date.now() + 3_600_000);
    release();
    await submitting;
    while (FakeAdapter.made[1]!.submitted.length === 0 && !FakeAdapter.made[1]!.stopped) await new Promise((done) => setImmediate(done));
    assert.equal(FakeAdapter.made[1]!.stopped, false, 'the sweep stopped an agent that was starting for a message');
    assert.deepEqual(FakeAdapter.made[1]!.submitted, ['follow-up']);
    assert.equal(manager.get(ids.app)?.state, 'working');
  });

  // The same start, met by another task that needs room: it was stopped as the idle one,
  // and four of those used up the message's retries.
  it('leaves an agent starting for a message alone when another task needs room', async (t) => {
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    let hold = false;
    const { manager } = setup({ maxWarmSessions: 1 }, {
      durable: true,
      createAdapter: (spec) => {
        const adapter = new FakeAdapter(spec);
        // Its process runs from the moment it is started, well before it is ready.
        if (hold) adapter.start = async () => { adapter.running = true; await gate; };
        return adapter;
      },
    });
    t.after(async () => { release(); await manager.shutdown(); });
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'go');
    FakeAdapter.made[0]!.completeTurn('agent-app');
    while (!FakeAdapter.made[0]!.stopped) await new Promise((done) => setImmediate(done));

    hold = true;
    const submitting = manager.submit(ids.app, 'follow-up');
    while (!FakeAdapter.made[1]?.running) await new Promise((done) => setImmediate(done));
    hold = false;
    manager.create({ sessionId: ids.web, projectName: 'web' });
    await manager.submit(ids.web, 'go');
    assert.equal(FakeAdapter.made[1]!.stopped, false, 'an agent that was starting for a message was stopped to make room');
    release();
    await submitting;
    assert.deepEqual(FakeAdapter.made[1]!.submitted, ['follow-up']);
  });

  it('goes over the cap rather than refusing the Operator work', async () => {
    const { manager } = setup();
    for (const [sessionId, project] of [[ids.app, 'app'], [ids.web, 'web'], [ids.api, 'api']] as const) {
      manager.create({ sessionId, projectName: project });
      // Every Session stays mid-Turn, so nothing is evictable.
      await manager.submit(sessionId, 'go');
    }
    assert.equal(FakeAdapter.made.length, 3);
    assert.equal(FakeAdapter.made.some((adapter) => adapter.stopped), false);
  });

  // A safety stop of the adapter's own is Boss Agent letting the process go, not the agent crashing.
  for (const [name, exit, reason, detail] of [
    ['a crash rather than silently going cold', { code: 1, signal: null }, 'crashed', 'exit 1'],
    ['the adapter stopping the agent itself as a release, not a crash', { code: 143, signal: null, stop_reason: 'input_unconfirmed' }, 'evicted', 'input_unconfirmed'],
  ] as const) it(`reports ${name}`, async () => {
    const { manager, events } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'go');
    FakeAdapter.made[0]!.emit({ type: 'agent.exited', ...exit });
    const exited = events.find(
      (event): event is Extract<ControlEvent, { type: 'session.exited' }> => event.type === 'session.exited',
    );
    assert.equal(exited?.reason, reason);
    assert.equal(exited?.detail, detail);
    assert.equal(manager.inventory()[0]!.state, 'settled', 'the Session stays continuable');
  });

  it('reports how the last Turn ended, from the log, so a surface opening later can say', async () => {
    const { manager, log, events } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    assert.equal(manager.inventory()[0]!.last_turn, null, 'no Turn has ended yet');
    await manager.submit(ids.app, 'go');
    FakeAdapter.made[0]!.completeTurn();
    const completion = events.find((e) => e.type === 'turn.completed');
    assert.ok(completion?.type === 'turn.completed' && completion.result_id);
    assert.deepEqual(
      { ...manager.inventory()[0]!.last_turn, at: 0 },
      { result_id: completion.result_id, at: 0, outcome: 'completed', text: 'sure', duration_ms: 5, cost_usd: null },
    );

    await manager.submit(ids.app, 'again');
    FakeAdapter.made.at(-1)!.emit({ type: 'agent.turn_completed', is_error: true, interrupted: true, result: null, duration_ms: 9, cost_usd: 0.02 });
    assert.equal(manager.inventory()[0]!.last_turn?.outcome, 'interrupted');
    assert.equal(manager.inventory()[0]!.last_turn?.text, null);
    assert.notEqual(manager.inventory()[0]!.last_turn?.result_id, completion.result_id);

    const terminal = manager.adoptTerminalSession('agent-term', '/srv/web');
    log.append('session.settled', terminal.id, { has_summary: true, summary: `  ${'x'.repeat(900)}  ` });
    const settled = manager.inventory().find((s) => s.session_id === terminal.id)!.last_turn!;
    assert.equal(settled.outcome, 'completed');
    assert.equal(settled.text?.length, 500, 'cut to what an inventory carries');
    assert.equal(settled.duration_ms, null);
  });

  it('kills on request and stops tracking the Session', async () => {
    const { manager, events } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'go');
    await manager.kill(ids.app);
    assert.equal(FakeAdapter.made[0]!.stopped, true);
    assert.equal(manager.get(ids.app), undefined);
    assert.equal(
      events.filter((event) => event.type === 'session.exited' && event.reason === 'killed').length,
      1,
    );
  });

  it('says what the hook passed on, not what the transcript has caught up to', async () => {
    // At Stop the transcript still ends at the Turn's opening line: the answer is not written yet.
    const read: string[] = [];
    const { manager, events } = setup({}, { readTranscriptTail: async (path) => (read.push(path), 'Let me look at the earlier runs first.') });
    const session = manager.adoptTerminalSession('agent-term', '/srv/web');
    const summaries = () => events.flatMap((event) => (event.type === 'session.settled' ? [event.summary] : []));

    await manager.markSettled(session.id, '/t/agent-term.jsonl', '  In short: Bigtable stays faster.\n');
    assert.deepEqual(summaries(), ['In short: Bigtable stays faster.']);
    assert.deepEqual(read, []);

    // An agent that does not pass it on, or passes on nothing, still gets the tail.
    await manager.markSettled(session.id, '/t/agent-term.jsonl', null);
    await manager.markSettled(session.id, '/t/agent-term.jsonl', '   ');
    assert.deepEqual(summaries().slice(1), ['Let me look at the earlier runs first.', 'Let me look at the earlier runs first.']);

    // And without a transcript, the hook's word alone.
    await manager.markSettled(session.id, null, 'Done.');
    assert.equal(summaries().at(-1), 'Done.');
  });

  it('does not report Settled while the Session is still Parked', async () => {
    const { manager, events } = setup();
    const session = manager.adoptTerminalSession('agent-term', '/srv/web');
    manager.park(session.id, 'a1');
    await manager.markSettled(session.id);
    assert.equal(events.some((event) => event.type === 'session.settled'), false);
    assert.equal(manager.get(session.id)?.state, 'parked');
  });

  it('merges a native final response into an in-flight hook completion without a second notification', async () => {
    let finishTitle!: (title: string | null) => void;
    const { manager, events } = setup({}, {
      readSessionTitle: () => new Promise((resolve) => { finishTitle = resolve; }),
    });
    const session = manager.adoptTerminalSession('agent-term', '/srv/web', 'working', 'codex');
    manager.markTurnStarted(session.id, 'native-turn');
    const hook = manager.markSettled(session.id, null, null, 'completed', 'native-turn');
    await manager.markSettled(session.id, null, 'The complete plan.', 'completed', 'native-turn');
    finishTitle(null);
    await hook;
    const settled = events.filter((event) => event.type === 'session.settled');
    assert.equal(settled.length, 1);
    assert.equal(settled[0]?.summary, 'The complete plan.');
  });

  it('restores Sessions from the EventLog after a restart', async () => {
    const { manager, config, log } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'go');
    FakeAdapter.made[0]!.completeTurn();

    const revived = new SessionManager({
      config,
      log,
      logger: silentLogger,
      createAdapter: (spec) => new FakeAdapter(spec),
      emit: () => {},
      hookCommand: 'node hook.js --owner=boss',
      modes: MODES,
    });
    revived.restore();
    const inventory = revived.inventory();
    assert.equal(inventory.length, 1);
    assert.equal(inventory[0]!.session_id, ids.app);
    // Cold after a restart: no attempt is made to re-adopt a live pipe.
    assert.equal(inventory[0]!.residency, 'cold');
    assert.equal(inventory[0]!.agent_session_id, 'agent-1');
  });
});

describe('SessionManager status', () => {

  it('says how a Session last went away, and lists the ones that ended today when asked', async () => {
    const { manager } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'go');
    FakeAdapter.made[0]!.emit({ type: 'agent.exited', code: 1, signal: null });
    assert.deepEqual({ ...manager.describe(ids.app)?.exit, at: 0 }, { reason: 'crashed', detail: 'exit 1', at: 0 });
    assert.equal(manager.describe(ids.app)?.state, 'settled', 'a crash leaves the task continuable');

    manager.create({ sessionId: ids.web, projectName: 'web' });
    await manager.kill(ids.web);
    assert.deepEqual(manager.inventory().map((s) => s.session_id), [ids.app]);
    const withExited = manager.inventory({ includeExited: true });
    assert.deepEqual(withExited.map((s) => [s.session_id, s.state, s.exit?.reason]), [
      [ids.app, 'settled', 'crashed'],
      [ids.web, 'exited', 'killed'],
    ]);
    assert.deepEqual(manager.inventory({ includeExited: true, now: Date.now() + 25 * 60 * 60 * 1000 }).map((s) => s.session_id), [ids.app]);
  });

  it('keeps a Parked Session Parked when a prompt is queued behind it', async () => {
    const { manager } = setup();
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await manager.submit(ids.app, 'go');
    manager.park(ids.app, 'ap1');
    await manager.submit(ids.app, 'and then this');
    assert.equal(manager.get(ids.app)?.state, 'parked');
  });

  it('rests a task whose agent never started, as a crash, rather than leaving it starting', async () => {
    const { manager, events } = setup(
      {},
      {
        createAdapter: (spec) => {
          const adapter = new FakeAdapter(spec);
          adapter.start = async () => {
            throw new Error('spawn claude ENOENT');
          };
          return adapter;
        },
      },
    );
    manager.create({ sessionId: ids.app, projectName: 'app' });
    await assert.rejects(manager.submit(ids.app, 'go'), (error: Error) => error.name === 'AgentStartError' && /ENOENT/.test(error.message));
    assert.equal(manager.get(ids.app)?.state, 'settled');
    const exited = events.find((event) => event.type === 'session.exited');
    assert.deepEqual(exited?.type === 'session.exited' && [exited.reason, exited.detail], ['crashed', 'spawn claude ENOENT']);
  });

  it('adopts a terminal Session in the state its first hook implies', () => {
    const { manager, events } = setup();
    const resting = manager.adoptTerminalSession('agent-rest', '/srv/web', 'settled');
    assert.equal(manager.get(resting.id)?.state, 'settled');
    const created = events.find((event) => event.type === 'session.created' && event.session_id === resting.id);
    assert.equal(created?.type === 'session.created' && created.state, 'settled');
    assert.equal(events.some((event) => event.type === 'session.settled'), false, 'starting at rest is not a Turn coming to an end');
    assert.equal(manager.get(manager.adoptTerminalSession('agent-busy', '/srv/web').id)?.state, 'working');
  });
});

describe('SessionManager terminal agents', () => {
  function probe(alive: Set<number>) {
    return {
      agentOf: (pid: number) => ({ pid: pid + 1, start: 't0' }),
      isRunning: (agent: { pid: number }) => alive.has(agent.pid),
    };
  }

  it('advertises and uses only the native controls of the selected terminal Session', async () => {
    const calls: string[] = [];
    const { manager } = setup({}, {
      terminalController: () => ({
        controls: () => ({ interrupt: true, kill: true }),
        interrupt: async (id) => (calls.push(`interrupt:${id}`), true),
        kill: async (id) => (calls.push(`kill:${id}`), true),
      }),
    });
    const terminal = manager.adoptTerminalSession('native-1', '/srv/web', 'working', 'codex');
    const other = manager.adoptTerminalSession('native-2', '/srv/web', 'working', 'codex');
    assert.deepEqual(manager.describe(terminal.id)?.controls, { interrupt: true, kill: true, prompt: false });
    assert.equal(manager.canInterrupt(terminal.id), true);
    assert.equal(await manager.interrupt(terminal.id), true);
    assert.equal(manager.get(terminal.id)?.state, 'working', 'wait for the native completion, never invent one');
    await manager.markSettled(terminal.id, null, null, 'interrupted');
    assert.equal(manager.canInterrupt(terminal.id), false);
    assert.equal(manager.describe(terminal.id)?.last_turn?.outcome, 'interrupted');
    assert.equal(await manager.kill(terminal.id), true);
    assert.deepEqual(calls, ['interrupt:native-1', 'kill:native-1']);
    assert.equal(manager.describe(terminal.id)?.state, 'exited');
    assert.equal(manager.get(other.id)?.state, 'working');
    assert.equal(FakeAdapter.made.length, 0);
  });

  it('ends a verified dedicated terminal process and reports the actual exit', async () => {
    const signals: string[] = [];
    const alive = new Set([11]);
    const { manager, events } = setup({}, {
      processes: {
        ...probe(alive),
        signal: (agent, signal) => (signals.push(`${agent.pid}:${signal}`), alive.delete(agent.pid)),
      },
    });
    const terminal = manager.adoptTerminalSession('claude-1', '/srv/web', 'working', 'claude');
    manager.noteAgentProcess(terminal.id, 10);
    assert.deepEqual(manager.describe(terminal.id)?.controls, { interrupt: false, kill: true, prompt: false });
    assert.equal(await manager.interrupt(terminal.id), false, 'SIGINT would exit the agent, not just interrupt a Turn');
    assert.deepEqual(signals, []);
    assert.equal(await manager.kill(terminal.id), true);
    assert.deepEqual(signals, ['11:SIGTERM']);
    assert.equal(manager.describe(terminal.id)?.exit?.reason, 'killed');
    assert.equal(events.filter((e) => e.type === 'session.exited').length, 1);
  });

  it('replaces an old generic Node identity when a fresh hook identifies the dedicated agent', () => {
    let pid = 99;
    const { manager, log } = setup({}, {
      processes: {
        agentOf: () => ({ pid, start: `start-${pid}` }),
        isRunning: () => true,
        canSignal: (agent) => agent.pid === 200,
        signal: () => true,
      },
    });
    const terminal = manager.adoptTerminalSession('claude-wrapper', '/srv/web', 'working', 'claude');
    manager.noteAgentProcess(terminal.id, 1);
    assert.equal(manager.describe(terminal.id)?.controls?.kill, false);
    pid = 200;
    manager.noteAgentProcess(terminal.id, 1);
    assert.equal(log.getSession(terminal.id)?.agent_pid, 200);
    assert.equal(manager.describe(terminal.id)?.controls?.kill, true);
  });

  it('keeps unverified, shared and failed terminal controls from falsely ending a Session', async () => {
    const signals: string[] = [];
    const { manager, events } = setup({}, {
      processes: {
        agentOf: () => ({ pid: 99, start: 'old' }),
        isRunning: () => null,
        signal: (_agent, signal) => (signals.push(signal), true),
      },
      terminalController: (session) => session.agentSessionId === 'native-fails' ? {
        controls: () => ({ interrupt: true, kill: true }),
        interrupt: async () => { throw new Error('disconnected'); },
        kill: async () => { throw new Error('rejected'); },
      } : undefined,
    });
    const unknown = manager.adoptTerminalSession('unknown', '/srv/web');
    const claude = manager.adoptTerminalSession('claude-unverified', '/srv/web', 'working', 'claude');
    const shared = manager.adoptTerminalSession('codex-shared', '/srv/web', 'working', 'codex');
    for (const session of [unknown, claude, shared]) {
      manager.noteAgentProcess(session.id, 1);
      assert.equal(await manager.kill(session.id), false);
      assert.equal(manager.get(session.id)?.state, 'working');
    }
    const failed = manager.adoptTerminalSession('native-fails', '/srv/web', 'working', 'codex');
    manager.park(failed.id, 'a_pending');
    assert.equal(await manager.interrupt(failed.id), false);
    assert.equal(await manager.kill(failed.id), false);
    assert.equal(manager.get(failed.id)?.state, 'parked');
    assert.deepEqual(signals, []);
    assert.equal(events.some((e) => e.type === 'session.exited'), false);
  });

  it('retires a terminal Session whose agent is gone, but never one that is Parked', () => {
    const alive = new Set([11, 21]);
    const { manager, events } = setup({}, { processes: probe(alive) });
    const gone = manager.adoptTerminalSession('agent-gone', '/srv/web');
    const parked = manager.adoptTerminalSession('agent-parked', '/srv/web');
    manager.noteAgentProcess(gone.id, 10);
    manager.noteAgentProcess(parked.id, 20);
    manager.park(parked.id, 'ap1');

    alive.clear();
    manager.checkTerminalProcesses();
    const exits = events.filter((e) => e.type === 'session.exited');
    assert.deepEqual(exits.map((e) => e.type === 'session.exited' && [e.session_id, e.reason, e.detail]), [[gone.id, 'vanished', 'pid 11']]);
    assert.equal(manager.get(gone.id), undefined);
    assert.equal(manager.get(parked.id)?.state, 'parked');
  });

  it('learns a terminal agent once, and never for a Session of its own', async () => {
    const calls: number[] = [];
    const { manager, log } = setup({}, {
      processes: { agentOf: (pid) => (calls.push(pid), { pid: 99, start: 't' }), isRunning: () => true },
    });
    const terminal = manager.adoptTerminalSession('agent-t', '/srv/web');
    manager.noteAgentProcess(terminal.id, 5);
    manager.noteAgentProcess(terminal.id, 6);
    assert.deepEqual(calls, [5]);
    assert.equal(log.getSession(terminal.id)?.agent_pid, 99);

    manager.create({ sessionId: ids.app, projectName: 'app' });
    manager.noteAgentProcess(ids.app, 7);
    assert.deepEqual(calls, [5]);
  });

  it('says a terminal Session is working once its Operator gives it a prompt', () => {
    const { manager, events, log } = setup();
    const terminal = manager.adoptTerminalSession('agent-t', '/srv/web', 'settled');
    manager.markTurnStarted(terminal.id);
    assert.equal(manager.get(terminal.id)?.state, 'working');
    const started = events.find((e) => e.type === 'turn.started');
    assert.equal(started?.type === 'turn.started' && started.observed, true);
    assert.equal(log.recentEvents(terminal.id, 10, ['turn.started']).length, 0, 'no prompt of ours to record');
  });
});

describe('SessionManager terminal Turns that end badly', () => {
  it('says a terminal Turn failed when its agent said so', async () => {
    const { manager, events } = setup();
    const terminal = manager.adoptTerminalSession('agent-t', '/srv/web', 'settled');
    manager.markTurnStarted(terminal.id);
    await manager.markSettled(terminal.id, null, 'API Error: 529 overloaded', 'failed');
    const settled = events.find((e) => e.type === 'session.settled');
    assert.equal(settled?.type === 'session.settled' && settled.outcome, 'failed');
    assert.equal(manager.describe(terminal.id)?.last_turn?.outcome, 'failed');
  });

  it('settles a quiet terminal Turn its transcript says was stopped at the keyboard, and nothing else', async () => {
    const asked: string[] = [];
    const { manager, events } = setup({}, { readTranscriptInterrupted: async (path) => (asked.push(path), path.endsWith('stopped.jsonl')) });
    const stopped = manager.adoptTerminalSession('agent-stopped', '/srv/web', 'settled');
    const busy = manager.adoptTerminalSession('agent-busy', '/srv/web', 'settled');
    const parked = manager.adoptTerminalSession('agent-parked', '/srv/web', 'settled');
    for (const [session, path] of [[stopped, '/t/stopped.jsonl'], [busy, '/t/busy.jsonl'], [parked, '/t/stopped.jsonl']] as const) {
      manager.noteTranscript(session.id, path);
      manager.markTurnStarted(session.id);
    }
    manager.park(parked.id, 'ap1');

    await manager.checkTerminalTurns(Date.now());
    assert.deepEqual(asked, [], 'not while the Turn is fresh');

    await manager.checkTerminalTurns(Date.now() + 21_000);
    assert.deepEqual(asked, ['/t/stopped.jsonl', '/t/busy.jsonl']);
    assert.equal(manager.get(stopped.id)?.state, 'settled');
    assert.equal(manager.get(busy.id)?.state, 'working');
    assert.equal(manager.get(parked.id)?.state, 'parked');
    const settled = events.find((e) => e.type === 'session.settled' && e.session_id === stopped.id);
    assert.equal(settled?.type === 'session.settled' && settled.outcome, 'interrupted');
    assert.equal(manager.describe(stopped.id)?.last_turn?.outcome, 'interrupted');
  });

  it('settles a working terminal Session whose native Turn had already ended, announcing nothing', async () => {
    const { manager, events } = setup();
    const adopted = manager.adoptTerminalSession('agent-adopted', '/srv/web');
    const missed = manager.adoptTerminalSession('agent-missed', '/srv/web', 'settled');
    const answered = manager.adoptTerminalSession('agent-answered', '/srv/web', 'settled');
    manager.markTurnStarted(missed.id, 'turn-1');
    manager.markTurnStarted(answered.id, 'turn-1');
    await manager.markSettled(answered.id, null, 'The answer.', 'completed', 'turn-1');
    manager.park(answered.id, 'ap1');
    manager.unpark(answered.id, 'ap1');
    assert.equal(manager.get(answered.id)?.state, 'working', 'a request retired after its Turn ended');

    for (const session of [adopted, missed, answered]) assert.equal(manager.markAtRest(session.id, 'turn-1'), true);
    for (const session of [adopted, missed, answered]) {
      assert.equal(manager.get(session.id)?.state, 'settled');
      const said = events.filter((e) => e.type === 'session.settled' && e.session_id === session.id).at(-1);
      assert.equal(said?.type === 'session.settled' && said.completion, false);
      assert.equal(manager.markAtRest(session.id, 'turn-1'), false, 'a Session at rest is left alone');
    }
    assert.equal(manager.describe(answered.id)?.last_turn?.text, 'The answer.', 'the last answer stands');
    assert.equal(manager.describe(missed.id)?.last_turn ?? null, null, 'no result is invented');

    // Its own Stop hook, arriving late, still reports that Turn once.
    await manager.markSettled(missed.id, null, 'Late words.', 'completed', 'turn-1');
    assert.equal(manager.describe(missed.id)?.last_turn?.text, 'Late words.');
    manager.markTurnStarted(missed.id, 'turn-1');
    assert.equal(manager.get(missed.id)?.state, 'settled', 'a replayed start does not reopen it');
  });

  it('leaves a parked, ended or freshly started terminal Session as its hooks describe it', () => {
    const { manager } = setup();
    const parked = manager.adoptTerminalSession('agent-parked', '/srv/web');
    const fresh = manager.adoptTerminalSession('agent-fresh', '/srv/web', 'settled');
    const unnamed = manager.adoptTerminalSession('agent-unnamed', '/srv/web', 'settled');
    const ended = manager.adoptTerminalSession('agent-ended', '/srv/web');
    manager.park(parked.id, 'ap1');
    manager.markTurnStarted(fresh.id, 'turn-2');
    manager.markTurnStarted(unnamed.id);
    manager.markEnded(ended.id, 'other');

    for (const session of [parked, fresh, unnamed, ended]) assert.equal(manager.markAtRest(session.id, 'turn-1'), false);
    assert.equal(manager.get(parked.id)?.state, 'parked');
    assert.equal(manager.get(fresh.id)?.state, 'working', 'the native list can trail a Turn a hook just reported');
    assert.equal(manager.get(unnamed.id)?.state, 'working');

    // Quiet for long enough, the native record is the better witness.
    assert.equal(manager.markAtRest(fresh.id, 'turn-1', Date.now() + 21_000), true);
    assert.equal(manager.markAtRest(unnamed.id, 'turn-1', Date.now() + 21_000), true);
    assert.equal(manager.markAtRest('s_missing', 'turn-1'), false);
  });

  it('replaces a terminal agent that has gone with the one now speaking for the Session', () => {
    const alive = new Set<number>();
    let next = 100;
    const { manager, log } = setup({}, {
      processes: { agentOf: () => ({ pid: next, start: `t${next}` }), isRunning: (agent) => alive.has(agent.pid) },
    });
    const terminal = manager.adoptTerminalSession('agent-t', '/srv/web');
    alive.add(100);
    manager.noteAgentProcess(terminal.id, 1);
    // Closed and resumed elsewhere before the sweep looked.
    alive.clear();
    next = 200;
    alive.add(200);
    manager.noteAgentProcess(terminal.id, 2);
    assert.equal(log.getSession(terminal.id)?.agent_pid, 200);
    manager.checkTerminalProcesses();
    assert.equal(manager.get(terminal.id)?.state, 'working');
  });
});

describe('SessionManager safety net', () => {
  it('settles a task left busy with nothing in flight, and starts a saved prompt nothing is starting', async (t) => {
    const warnings: string[] = [];
    const logger: Logger = { ...silentLogger, warn: (message) => { warnings.push(message); }, child: () => logger };
    const { manager, events, log } = setup({}, { durable: true, logger });
    t.after(() => manager.shutdown());
    // Mid-Turn: never touched.
    manager.create({ sessionId: ids.api, projectName: 'api' });
    await manager.submit(ids.api, 'busy');
    const busy = FakeAdapter.made[0]!;
    // Left `working` with nothing on its way, as a path that forgot to settle it would.
    manager.create({ sessionId: ids.app, projectName: 'app' });
    // A saved prompt that nothing is starting.
    manager.create({ sessionId: ids.web, projectName: 'web' });
    log.execution.acceptTurn('t_saved', ids.web, 'c_saved', 'saved prompt', {});

    await manager.sweep(Date.now() + 1_000);
    assert.equal(manager.get(ids.app)?.state, 'working', 'nothing is corrected within the grace period');
    assert.equal(FakeAdapter.made.length, 1);
    assert.deepEqual(warnings, []);

    await manager.sweep(Date.now() + 61_000);
    assert.equal(manager.get(ids.app)?.state, 'settled');
    assert.ok(events.some((e) => e.type === 'session.settled' && e.session_id === ids.app && e.completion === false));
    for (let i = 0; i < 100 && !FakeAdapter.made[1]?.submitted.length; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(FakeAdapter.made[1]?.submitted, ['saved prompt']);
    assert.equal(manager.get(ids.api)?.state, 'working');
    assert.equal(busy.stopped, false);
    assert.equal(warnings.filter((message) => /nothing in flight/.test(message)).length, 1);
    assert.equal(warnings.filter((message) => /saved prompt/.test(message)).length, 1);
  });
});

/** Stands in for Claude Code's session register: says who else has a conversation open. */
function holders(initial: NativeHolding = { status: 'free' }): NativeSessionHolders & { status: NativeHolding; checks: Array<{ candidate: NativeHoldingCandidate; fresh: boolean }> } {
  const fake = {
    agentKind: 'claude',
    status: initial,
    checks: [] as Array<{ candidate: NativeHoldingCandidate; fresh: boolean }>,
    check(candidate: NativeHoldingCandidate, options: { fresh?: boolean } = {}) {
      fake.checks.push({ candidate, fresh: options.fresh === true });
      return fake.status;
    },
  };
  return fake;
}

describe('continuing a terminal conversation in the Runtime (ADR-0025)', () => {
  const TRANSCRIPT = '/home/u/.claude/projects/-srv-web/agent-term.jsonl';

  function ended(native: NativeSessionHolders, settings: { permissionMode?: string; model?: string } = {}, deps: Partial<SessionManagerDeps> = {}) {
    const rig = setup({}, { nativeHolders: (kind) => (kind === 'claude' ? native : undefined), ...deps });
    const session = rig.manager.adoptTerminalSession('agent-term', '/srv/web', 'settled', 'claude');
    rig.manager.noteTranscript(session.id, TRANSCRIPT);
    rig.manager.noteNativeSettings(session.id, settings);
    rig.manager.markEnded(session.id, 'prompt_input_exit');
    rig.events.length = 0;
    return { ...rig, id: session.id };
  }

  for (const [mode, model] of [['default', 'claude-opus-5-5'], [null, null]] as const) {
    it(`resumes an ended terminal conversation on its own transcript, in its terminal's mode ${mode ?? '(never reported)'}`, async () => {
      const native = holders();
      const { manager, events, log, id } = ended(native, { ...(mode ? { permissionMode: mode } : {}), ...(model ? { model } : {}) });
      await manager.submit(id, 'carry on');
      const adapter = FakeAdapter.made[0]!;
      assert.equal(adapter.spec.agentKind, 'claude');
      assert.equal(adapter.spec.resumeSessionId, 'agent-term');
      assert.equal(adapter.spec.requireResume, true);
      // The terminal's own last mode, unchecked against Boss Agent's managed modes (ADR-0022).
      assert.equal(adapter.spec.mode, mode);
      assert.equal(adapter.spec.model, model);
      assert.equal(adapter.spec.reasoningEffort, null);
      assert.deepEqual(adapter.submitted, ['carry on']);
      const created = events.find((event): event is Extract<ControlEvent, { type: 'session.created' }> => event.type === 'session.created');
      assert.equal(created?.origin, 'terminal');
      assert.equal(created?.resumed, true);
      const summary = manager.describe(id)!;
      assert.equal(summary.origin, 'terminal');
      assert.equal(summary.execution, 'runtime');
      assert.deepEqual(summary.controls, { interrupt: true, kill: true, prompt: true });
      assert.ok(log.recentEvents(id, 20, ['turn.started']).some((entry) => (entry.payload as { text?: string }).text === 'carry on'));
      assert.ok(native.checks.some((check) => check.fresh), 'checked again right before starting');
      assert.equal(native.checks.at(-1)?.candidate.transcriptPath, TRANSCRIPT);
    });
  }

  it('refuses while another process has the conversation open, and says why on every surface', async () => {
    const native = holders({ status: 'held', pid: 4242 });
    const { manager, id } = ended(native);
    assert.deepEqual(manager.describe(id)?.controls, { interrupt: false, kill: false, prompt: false, prompt_reason: 'terminal_live' });
    await assert.rejects(manager.submit(id, 'hi'), (error: Error & { key?: string }) => error.key === 'notice.terminalHoldsSession');
    assert.equal(FakeAdapter.made.length, 0);
  });

  it('cannot tell is not free: unverified evidence refuses without a reason to show', async () => {
    const native = holders({ status: 'unverified', reason: 'register' });
    const { manager, id } = ended(native);
    assert.deepEqual(manager.describe(id)?.controls, { interrupt: false, kill: false, prompt: false });
    await assert.rejects(manager.submit(id, 'hi'), (error: Error & { key?: string }) => error.key === 'notice.promptUnavailable');
    assert.equal(FakeAdapter.made.length, 0);
  });

  it('starts nothing when a terminal opened the conversation between the offer and the start', async () => {
    const native = holders();
    let checks = 0;
    native.check = (candidate, options = {}) => {
      native.checks.push({ candidate, fresh: options.fresh === true });
      return ++checks < 3 ? { status: 'free' } : { status: 'held', pid: 7 };
    };
    const { manager, id } = ended(native);
    await assert.rejects(manager.submit(id, 'hi'), (error: Error & { key?: string }) => error.key === 'notice.terminalHoldsSession');
    assert.equal(FakeAdapter.made.length, 0);
    assert.equal(manager.describe(id)?.execution, 'observed', 'the conversation is the terminal\'s again');
  });

  it('says a just-ended terminal conversation can now be continued, as the exit does not', () => {
    const native = holders();
    const { manager, events } = setup({}, { nativeHolders: () => native });
    const session = manager.adoptTerminalSession('agent-term', '/srv/web', 'settled', 'claude');
    manager.publishSession(session.id);
    manager.noteTranscript(session.id, TRANSCRIPT);
    events.length = 0;
    manager.markEnded(session.id, 'prompt_input_exit');
    const controls = events.find((event): event is Extract<ControlEvent, { type: 'session.controls' }> => event.type === 'session.controls');
    assert.deepEqual(controls?.controls, { interrupt: false, kill: false, prompt: true });
    assert.equal(controls?.execution, 'runtime');
  });

  it('forgets the terminal\'s dead process once the Runtime runs it, so the sweep never retires it', async () => {
    const native = holders();
    const alive = new Set<number>([5001]);
    const { manager, log } = setup({}, {
      nativeHolders: () => native,
      processes: { agentOf: () => ({ pid: 5001, start: 't0' }), isRunning: (agent) => alive.has(agent.pid) },
    });
    const session = manager.adoptTerminalSession('agent-term', '/srv/web', 'settled', 'claude');
    manager.noteTranscript(session.id, TRANSCRIPT);
    manager.noteAgentProcess(session.id, 5000);
    alive.delete(5001);
    manager.checkTerminalProcesses();
    assert.equal(manager.get(session.id), undefined, 'the terminal\'s own agent is gone');
    await manager.submit(session.id, 'pick it up');
    const adapter = FakeAdapter.made[0]!;
    adapter.emit({ type: 'agent.ready', agent_session_id: 'agent-term' });
    assert.equal(log.getSession(session.id)?.agent_pid, null);
    manager.checkTerminalProcesses();
    assert.notEqual(manager.get(session.id)?.state, 'exited');
  });

  it('stops and kills the Runtime\'s run of a taken-over conversation through its adapter', async () => {
    const native = holders();
    const { manager, id } = ended(native);
    await manager.submit(id, 'long job');
    const adapter = FakeAdapter.made[0]!;
    adapter.running = true;
    assert.equal(manager.canInterrupt(id), true);
    assert.equal(await manager.interrupt(id), true);
    assert.equal(adapter.interrupts, 1);
    assert.equal(await manager.kill(id), true);
    assert.equal(adapter.stopped, true);
  });

  it('stops its own run at once when a terminal opens the conversation again, and gives it back', async () => {
    const native = holders();
    const { manager, events, id } = ended(native);
    await manager.submit(id, 'long job');
    const adapter = FakeAdapter.made[0]!;
    events.length = 0;
    native.status = { status: 'held', pid: 9000 };
    manager.noteForeignWriter(id);
    assert.equal(adapter.stopped, true);
    assert.ok(events.some((event) => event.type === 'turn.completed' && event.interrupted === true));
    assert.ok(events.some((event) => event.type === 'notice' && event.key === 'notice.terminalResumedElsewhere'));
    const summary = manager.describe(id)!;
    assert.equal(summary.execution, 'observed');
    assert.deepEqual(summary.controls, { interrupt: false, kill: false, prompt: false, prompt_reason: 'terminal_live' });
    // Its hooks are the terminal's own again: an observed Turn, not one of the Runtime's.
    manager.markTurnStarted(id, 'native-turn');
    assert.equal(manager.get(id)?.state, 'working');
  });

  it('does not resume a task Boss Agent started while a terminal has that conversation open', async () => {
    const native = holders();
    const { manager } = setup({}, { nativeHolders: () => native });
    manager.create({ sessionId: ids.app, projectName: 'app', agent: 'claude' });
    await manager.submit(ids.app, 'first');
    FakeAdapter.made[0]!.completeTurn('agent-app');
    await new Promise((resolve) => setImmediate(resolve));
    native.status = { status: 'held', pid: 31337 };
    assert.deepEqual(manager.describe(ids.app)?.controls, { interrupt: true, kill: true, prompt: false, prompt_reason: 'terminal_live' });
    await assert.rejects(manager.submit(ids.app, 'second'), (error: Error & { key?: string }) => error.key === 'notice.terminalHoldsSession');
    assert.equal(FakeAdapter.made.length, 1, 'no second process on the same transcript');
  });
});
