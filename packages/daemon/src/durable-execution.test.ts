import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { command, createLinkPair, silentLogger, type AgentAdapter, type AgentSkill, type AgentSkillsReader, type AgentEvent, type AgentSpawnSpec, type ControlEvent } from '@boss/protocol';
import { validateConfig } from './config.js';
import { Daemon, type DaemonOptions } from './daemon.js';
import type { RecoveryInspector } from './execution-store.js';

class Agent implements AgentAdapter {
  background?: import('@boss/protocol').SessionBackground;
  exportForHandover?: () => unknown;
  agentSessionId: string | null;
  running = false;
  queueDepth = 0;
  requestParkCapMs = null;
  inputs: string[] = [];
  skills: Array<AgentSkill | undefined> = [];
  active = false;
  stops = 0;
  answers: Array<[string, string]> = [];
  handlers = new Set<(e: AgentEvent) => void>();
  constructor(readonly spec: AgentSpawnSpec) { this.agentSessionId = spec.resumeSessionId ?? 'native-original'; }
  emit(e: AgentEvent): void { for (const handler of this.handlers) handler(e); }
  resources(tasks: number, scheduled = 0, known = true, reportPending = false): void {
    this.background = { tasks, scheduled, known, ...(reportPending ? { report_pending: true } : {}), observed_at: Date.now() };
    this.emit({ type: 'agent.background_changed', background: this.background });
  }
  async start(): Promise<void> { this.running = true; this.emit({ type: 'agent.ready', agent_session_id: this.agentSessionId! }); }
  /** How many coming submissions no agent confirms, as a terminal that never took the message. */
  static unconfirmed = 0;
  submit(text: string, skill?: AgentSkill): void {
    this.active = true; this.inputs.push(text); this.skills.push(skill);
    if (Agent.unconfirmed > 0) { Agent.unconfirmed--; return; }
    this.emit({ type: 'agent.turn_accepted', native_turn_id: 'native-' + this.inputs.length });
  }
  complete(): void { this.active = false; this.emit({ type: 'agent.turn_completed', is_error: false, interrupted: false, result: 'done', duration_ms: 1, cost_usd: null }); }
  async stop(): Promise<void> {
    this.stops++;
    this.running = false;
    // Native adapters finalize an in-flight Turn on process death. A Runtime stop
    // must not turn this synthetic failure into the task's terminal result.
    if (this.active) this.emit({ type: 'agent.turn_completed', is_error: true, interrupted: false, result: null, duration_ms: 1, cost_usd: null });
    this.emit({ type: 'agent.exited', code: null, signal: 'SIGTERM' });
  }
  interrupt(): boolean { return true; }
  answer(id: string, result: import('@boss/protocol').AgentAnswer): void { this.answers.push([id, result.decision]); }
  handBack(): void {}
  findRecentToolUse(): null { return null; }
  onEvent(handler: (e: AgentEvent) => void): () => void { this.handlers.add(handler); return () => this.handlers.delete(handler); }
}

async function until(test: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!test()) { if (Date.now() > deadline) throw new Error('condition not reached'); await new Promise((resolve) => setTimeout(resolve, 10)); }
}
function rig(home = mkdtempSync(join(tmpdir(), 'durable-core-')), inspectRecovery: RecoveryInspector = async () => ({ status: 'continue' }), failStarts: boolean | number = false, startGate?: Promise<void>, readAgentSkills?: AgentSkillsReader, extra: Partial<DaemonOptions> = {}) {
  const config = validateConfig({ socketPath: join(home, 'h.sock'), databasePath: join(home, 'node.db'), connector: { kind: 'none' }, projects: [{ name: 'app', cwd: home }] }, {});
  const pair = createLinkPair();
  const agents: Agent[] = [], events: ControlEvent[] = [];
  pair.upstream.onMessage((e) => events.push(e));
  const daemon = new Daemon({ config, durable: true, readAgentSkills, inspectRecovery, recoveryDelays: [0, 0, 0], logger: silentLogger, link: pair.daemon,
    createAdapter: (spec) => {
      const agent = new Agent(spec);
      const start = agent.start.bind(agent);
      if (startGate) agent.start = async () => { await startGate; await start(); };
      if (failStarts === true || (typeof failStarts === 'number' && failStarts-- > 0)) agent.start = async () => { throw new Error('fixture unavailable'); };
      agents.push(agent); return agent;
    }, hookCommand: 'fixture', modes: {}, ...extra });
  return { home, daemon, agents, events, send: pair.upstream.send.bind(pair.upstream) };
}

// A message no agent took, by its own records, goes to a fresh process once; a second
// miss is a failed Turn, never a third delivery.
it('delivers a message the agent never took once more, to a fresh process, and fails a second miss', async (t) => {
  const r = rig(); await r.daemon.start();
  t.after(async () => { Agent.unconfirmed = 0; await r.daemon.stop(); });
  Agent.unconfirmed = 2;
  const miss = (agent: Agent) => {
    agent.running = false; agent.active = false;
    agent.emit({ type: 'agent.input_undelivered' });
    agent.emit({ type: 'agent.exited', code: 143, signal: null, stop_reason: 'input_unconfirmed' });
  };
  r.send(command({ type: 'session.create', request_id: 'create-one', session_id: 's1', project: 'app', prompt: 'first', command_id: 'c1' }));
  await until(() => r.agents[0]?.inputs.length === 1);
  miss(r.agents[0]!);
  await until(() => r.agents[1]?.inputs.length === 1);
  assert.deepEqual(r.agents[1]!.inputs, ['first']);
  assert.equal(r.events.some((e) => e.type === 'turn.completed'), false, 'the first miss is not a failed Turn');
  miss(r.agents[1]!);
  await until(() => r.events.some((e) => e.type === 'turn.completed'));
  const done = r.events.find((e): e is Extract<ControlEvent, { type: 'turn.completed' }> => e.type === 'turn.completed');
  assert.equal(done?.is_error, true);
  assert.ok(r.events.some((e) => e.type === 'notice' && e.key === 'notice.terminalInputUnconfirmed'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(r.agents.length, 2, 'never a third delivery');
  assert.equal(r.daemon.log.execution.pending('s1').length, 0);
});

it('persists a FIFO queue and continues it on one native writer', async (t) => {
  const r = rig(); await r.daemon.start(); t.after(() => r.daemon.stop());
  r.send(command({ type: 'session.create', request_id: 'create-one', session_id: 's1', project: 'app', prompt: 'first', command_id: 'c1' }));
  await until(() => r.agents[0]?.inputs.length === 1);
  r.send(command({ type: 'prompt.submit', session_id: 's1', text: 'second', command_id: 'c2' }));
  await until(() => r.daemon.log.execution.pending('s1').length === 2);
  assert.deepEqual(r.agents[0]!.inputs, ['first']);
  const before = r.events.length;
  r.agents[0]!.complete();
  await until(() => r.agents[0]?.inputs.length === 2);
  assert.equal(r.agents.length, 1);
  assert.deepEqual(r.agents[0]!.inputs, ['first', 'second']);
  assert.equal(r.events.slice(before).find((e) => e.type === 'turn.completed')?.pending_turns, 1);
  assert.ok(!r.events.slice(before).some((e) => e.type === 'session.settled'), 'queued work must not appear finished between Turns');
});

it('retains background resources across foreground completion, idle sweeps and updates', async (t) => {
  const r = rig(); await r.daemon.start(); t.after(() => r.daemon.stop());
  r.send(command({ type: 'session.create', session_id: 's1', project: 'app', prompt: 'login', request_id: null, command_id: 'c1' }));
  await until(() => r.agents[0]?.inputs.length === 1);
  const agent = r.agents[0]!;
  agent.resources(1); agent.complete();
  assert.equal(r.daemon.log.getSession('s1')?.state, 'settled');
  assert.equal(r.daemon.updateBusy(), true);
  await r.daemon['sessions'].sweep(Date.now() + 3_600_000);
  assert.equal(agent.running, true);
  r.send(command({ type: 'prompt.submit', session_id: 's1', text: 'reply', command_id: 'c2' }));
  await until(() => agent.inputs.length === 2);
  assert.equal(r.agents.length, 1);
  agent.resources(0); agent.complete();
  await until(() => !agent.running);
  assert.equal(r.daemon.updateBusy(), false);
});

it('keeps the process for a stopped child\'s report without counting the child as running', async (t) => {
  const r = rig(); await r.daemon.start(); t.after(() => r.daemon.stop());
  r.send(command({ type: 'session.create', session_id: 's1', project: 'app', prompt: 'research', request_id: null, command_id: 'c1' }));
  await until(() => r.agents[0]?.inputs.length === 1);
  const agent = r.agents[0]!;
  agent.resources(1); agent.complete();
  // The child stops before its report has woken the parent.
  agent.resources(0, 0, true, true);
  const shown = r.events.filter((e) => e.type === 'session.background').at(-1);
  assert.deepEqual(shown?.type === 'session.background' && { tasks: shown.background.tasks, report_pending: shown.background.report_pending }, { tasks: 0, report_pending: true });
  assert.equal(r.daemon.updateBusy(), true);
  await r.daemon['sessions'].sweep(Date.now() + 3_600_000);
  assert.equal(agent.running, true);
  // The report wakes the parent, and its Stop registry has nothing left.
  agent.active = true;
  agent.emit({ type: 'agent.native_turn_started', native_turn_id: 'report' });
  agent.resources(0); agent.complete();
  await until(() => !agent.running);
  assert.equal(r.daemon.updateBusy(), false);
});

it('keeps a native wakeup separate from the user queue and does not acknowledge it as user input', async (t) => {
  const r = rig(); await r.daemon.start(); t.after(() => r.daemon.stop());
  r.send(command({ type: 'session.create', session_id: 's1', project: 'app', prompt: 'first', request_id: null, command_id: 'c1' }));
  await until(() => r.agents[0]?.inputs.length === 1);
  const agent = r.agents[0]!;
  agent.resources(1); agent.complete();
  agent.active = true;
  agent.emit({ type: 'agent.native_turn_started', native_turn_id: 'wakeup-1' });
  const native = r.daemon.log.execution.pending('s1')[0]!;
  assert.equal(native.source, 'native');
  assert.equal(r.daemon['sessions'].canInterrupt('s1'), true);
  assert.equal((await r.daemon['sessions'].settingsSnapshot('s1', false)).active_turn_id, native.id);
  r.send(command({ type: 'prompt.submit', session_id: 's1', text: 'second', command_id: 'c2' }));
  await until(() => r.daemon.log.execution.pending('s1').length === 2);
  assert.deepEqual(agent.inputs, ['first']);
  agent.emit({ type: 'agent.text', text: 'background report' });
  agent.complete();
  await until(() => agent.inputs.length === 2);
  assert.equal(r.daemon.log.execution.turn(native.id)?.phase, 'completed');
  assert.equal(r.daemon.log.execution.turnForCommand('c2')?.phase, 'accepted');
  assert.ok(r.events.some((e) => e.type === 'turn.output' && e.turn_id === native.id && e.text === 'background report'));
  agent.emit({ type: 'agent.native_turn_started', native_turn_id: 'wakeup-1' });
  agent.resources(0); agent.complete();
  assert.equal(r.daemon.log.execution.turnForCommand('c2')?.phase, 'completed');
  assert.deepEqual(agent.inputs, ['first', 'second']);
});

// The Operator sees which interns hold a staged release (ADR-0021). Naming background work
// that a live switch would carry, or missing one that waits on them, sends them to stop
// work that need not stop, or leaves the update waiting with nobody named.
it('names the interns that hold a staged release, background work only when no live switch can carry it', async (t) => {
  let pending = false, live = true;
  const r = rig(undefined, undefined, false, undefined, undefined, { runtimeUpdatePending: () => pending, runtimeLiveSwitch: () => live });
  await r.daemon.start(); t.after(() => r.daemon.stop());
  r.send(command({ type: 'session.create', session_id: 's1', project: 'app', prompt: 'start service', request_id: null, command_id: 'c1' }));
  await until(() => r.agents[0]?.inputs.length === 1);
  const agent = r.agents[0]!;
  assert.deepEqual(r.daemon.updateHolders(), [], 'nothing is staged');
  pending = true;
  assert.deepEqual(r.daemon.updateHolders(), [{ session_id: 's1', reason: 'working' }]);
  agent.emit({ type: 'agent.request', request_id: 'ask', kind: 'approval', tool_name: 'Bash', tool_input: {}, suggestions: [], questions: null, session_scope: false });
  await until(() => r.daemon.updateHolders()[0]?.reason === 'waiting');
  r.send(command({ type: 'approval.decide', session_id: 's1', approval_id: r.daemon['approvals'].pending()[0]!.approval_id, decision: 'allow_once', message: null, answers: null, decided_by: 'test' }));
  await until(() => r.daemon['approvals'].pending().length === 0);
  agent.resources(1); agent.complete();
  await until(() => r.daemon.log.getSession('s1')?.state === 'settled');
  assert.deepEqual(r.daemon.updateHolders(), [], 'a live switch carries confirmed background work');
  live = false;
  assert.deepEqual(r.daemon.updateHolders(), [{ session_id: 's1', reason: 'background' }]);
  agent.resources(1, 0, false);
  live = true;
  assert.deepEqual(r.daemon.updateHolders(), [{ session_id: 's1', reason: 'unconfirmed' }]);
  r.send(command({ type: 'node.query', request_id: 'q1' }));
  await until(() => r.events.some((e) => e.type === 'node.result'));
  const report = r.events.find((e) => e.type === 'node.result') as Extract<ControlEvent, { type: 'node.result' }>;
  assert.deepEqual(report.report?.execution?.update_holders, [{ session_id: 's1', reason: 'unconfirmed' }]);
});

// A live switch carries an agent with background work over to the new generation. Its
// code should take the agent over (ADR-0021), and when it cannot, the old adapter must
// keep the agent and its work, and the intern must say which older build still runs it.
it('has the new generation take over a handed-over agent, or keeps the old adapter and names its build', async (t) => {
  for (const exportable of [true, false]) {
    const first = rig(undefined, undefined, false, undefined, undefined, { build: { commit: 'a'.repeat(40), dirty: false } });
    await first.daemon.start(); t.after(() => first.daemon.stop());
    first.send(command({ type: 'session.create', session_id: 's1', project: 'app', prompt: 'start service', request_id: null, command_id: 'c1' }));
    await until(() => first.agents[0]?.inputs.length === 1);
    const agent = first.agents[0]!;
    agent.exportForHandover = () => exportable ? { handover: true } : null;
    agent.resources(1); agent.complete();
    await until(() => first.daemon.canTakeRuntimeHandoff());
    const transfer = first.daemon.takeRuntimeHandoff()!;
    await first.daemon.stop();
    const fresh: Agent[] = [];
    const createAdapter = Object.assign((spec: AgentSpawnSpec) => new Agent(spec), {
      takeOver: (from: AgentAdapter) => {
        if (!from.exportForHandover?.()) return null;
        const next = new Agent((from as Agent).spec);
        next.running = true; next.background = from.background;
        fresh.push(next);
        return next;
      },
    });
    const next = rig(first.home, undefined, false, undefined, undefined, { runtimeHandoff: transfer, createAdapter, build: { commit: 'b'.repeat(40), dirty: false } });
    await next.daemon.start(); t.after(() => next.daemon.stop());
    next.daemon.adoptRuntimeHandoff({ commit: 'a'.repeat(40), dirty: false });
    const summary = next.daemon['sessions'].inventory().find((s: { session_id: string }) => s.session_id === 's1');
    assert.equal(summary?.residency, 'warm');
    assert.equal(summary?.desk_build?.commit, exportable ? undefined : 'a'.repeat(40));
    next.send(command({ type: 'prompt.submit', session_id: 's1', text: 'after', command_id: 'c2' }));
    const target = exportable ? fresh[0]! : agent;
    await until(() => target.inputs.includes('after'));
    assert.equal(agent.stops, 0, 'the agent was never stopped');
    if (exportable) assert.equal(agent.inputs.includes('after'), false, 'the old code no longer drives the agent');
    else assert.equal(fresh.length, 0);
  }
});

it('delivers a resident agent wakeup and approval arriving between Runtime generations to exactly one successor', async (t) => {
  const first = rig(); await first.daemon.start(); t.after(() => first.daemon.stop());
  first.send(command({ type: 'session.create', session_id: 's1', project: 'app', prompt: 'start service', request_id: null, command_id: 'c1' }));
  await until(() => first.agents[0]?.inputs.length === 1);
  const agent = first.agents[0]!;
  agent.resources(1);
  assert.equal(first.daemon.takeRuntimeHandoff(), null, 'foreground is still running');
  agent.complete();
  agent.resources(1, 0, false);
  assert.equal(first.daemon.takeRuntimeHandoff(), null, 'snapshot is unconfirmed');
  agent.resources(1);
  await until(() => first.daemon.canTakeRuntimeHandoff());
  const transfer = first.daemon.takeRuntimeHandoff();
  assert.ok(transfer);
  await first.daemon.stop();
  agent.emit({ type: 'agent.native_turn_started', native_turn_id: 'service-update' });
  agent.emit({ type: 'agent.request', request_id: 'service-request', kind: 'approval', tool_name: 'service', tool_input: {},
    suggestions: [], questions: null, session_scope: false });
  const mismatched = rig(undefined, undefined, false, undefined, undefined, { runtimeHandoff: transfer });
  await assert.rejects(mismatched.daemon.start());
  await mismatched.daemon.stop();
  const messages = createLinkPair().daemon;
  const broken = rig(first.home, undefined, false, undefined, undefined, { runtimeHandoff: transfer, link: {
    close: () => messages.close(), get closed() { return messages.closed; }, onClose: messages.onClose.bind(messages),
    onMessage: messages.onMessage.bind(messages), send: (frame) => {
      if (frame.type === 'approval.requested') throw new Error('cannot journal the approval');
      messages.send(frame);
    },
  } });
  await broken.daemon.start();
  assert.throws(() => broken.daemon.adoptRuntimeHandoff(), /cannot journal/);
  await broken.daemon.stop();
  const next = rig(first.home, undefined, false, undefined, undefined, { runtimeHandoff: transfer });
  await next.daemon.start(); t.after(() => next.daemon.stop());
  next.daemon.adoptRuntimeHandoff();
  const native = next.daemon.log.execution.pending('s1')[0]!;
  assert.equal(native.source, 'native');
  assert.equal(next.daemon.log.getSession('s1')?.state, 'parked');
  assert.equal(next.daemon.takeRuntimeHandoff(), null, 'a new approval now blocks handoff');
  await until(() => next.events.some((e) => e.type === 'approval.requested'));
  const cards = next.events.filter((e) => e.type === 'approval.requested');
  assert.equal(cards.length, 1);
  const card = cards[0]!;
  next.send(command({ type: 'approval.decide', session_id: 's1', approval_id: card.approval_id, decision: 'deny', message: null, answers: null, decided_by: 'test' }));
  await until(() => next.events.some((e) => e.type === 'approval.decided'));
  assert.deepEqual(agent.answers, [['service-request', 'deny']]);
  agent.complete();
  assert.equal(next.daemon.log.execution.turn(native.id)?.phase, 'completed');
  next.send(command({ type: 'prompt.submit', session_id: 's1', text: 'check service', command_id: 'c2' }));
  await until(() => agent.inputs.length === 2);
  assert.deepEqual(agent.inputs, ['start service', 'check service']);
  assert.equal(agent.stops, 0);
  assert.equal(next.agents.length, 0);
});

it('does not replay an interrupted native wakeup after restarting the Runtime', async () => {
  const first = rig(); await first.daemon.start();
  first.send(command({ type: 'session.create', session_id: 's1', project: 'app', prompt: 'first', request_id: null, command_id: 'c1' }));
  await until(() => first.agents[0]?.inputs.length === 1);
  const agent = first.agents[0]!;
  agent.resources(1); agent.complete();
  agent.emit({ type: 'agent.native_turn_started', native_turn_id: 'native-report' });
  await first.daemon.stop();
  const next = rig(first.home); await next.daemon.start();
  try {
    await until(() => next.daemon.log.execution.recovery('s1')?.reason === 'native_turn_interrupted');
    assert.equal(next.agents.length, 0);
    assert.equal(next.daemon['sessions'].describe('s1')?.background?.known, false);
  } finally { await next.daemon.stop(); }
});

it('advances a saved FIFO even when the native agent finishes before submit returns', async () => {
  let ready!: () => void;
  const r = rig(undefined, undefined, false, new Promise((resolve) => { ready = resolve; }));
  try {
    await r.daemon.start();
    r.send(command({ type: 'session.create', request_id: 'create-one', session_id: 's1', project: 'app', prompt: 'first', command_id: 'c1' }));
    await until(() => r.agents.length === 1);
    const agent = r.agents[0]!;
    const submit = agent.submit.bind(agent);
    agent.submit = (text) => { submit(text); if (text === 'first') agent.complete(); };
    r.send(command({ type: 'prompt.submit', session_id: 's1', text: 'second', command_id: 'c2' }));
    await until(() => r.daemon.log.execution.pending('s1').length === 2);
    ready(); await until(() => agent.inputs.length === 2);
    assert.deepEqual(agent.inputs, ['first', 'second']);
    assert.equal(r.agents.length, 1);
  } finally { ready(); await r.daemon.stop(); }
});

it('preserves logical and native IDs across a Runtime shutdown without a false failed result', async () => {
  const first = rig(); await first.daemon.start();
  first.send(command({ type: 'session.create', request_id: 'create-one', session_id: 's1', project: 'app', prompt: 'work', command_id: 'c1' }));
  await until(() => first.agents[0]?.inputs.length === 1);
  const turnId = first.daemon.log.execution.pending('s1')[0]!.id;
  await first.daemon.stop();
  const next = rig(first.home);
  try {
    await next.daemon.start(); await until(() => next.agents[0]?.inputs.length === 1);
    assert.equal(next.agents[0]!.spec.resumeSessionId, 'native-original');
    assert.equal(next.agents[0]!.spec.requireResume, true);
    assert.equal(next.daemon.log.execution.pending('s1')[0]!.id, turnId);
    assert.equal(next.daemon.log.lastTurn('s1'), null);
    assert.match(next.agents[0]!.inputs[0]!, /Original request: work/);
    next.agents[0]!.complete();
    assert.equal(next.daemon.log.lastTurn('s1')?.outcome, 'completed');
  } finally { await next.daemon.stop(); }
});

it('waits for an explicit, current recovery confirmation when a write outcome is uncertain', async () => {
  const first = rig(); await first.daemon.start();
  first.send(command({ type: 'session.create', request_id: 'create-one', session_id: 's1', project: 'app', prompt: 'deploy', command_id: 'c1' }));
  await until(() => first.agents[0]?.inputs.length === 1); await first.daemon.stop();
  const next = rig(first.home, async () => ({ status: 'confirmation', reason: 'write_outcome_uncertain' }));
  try {
    await next.daemon.start();
    await until(() => next.daemon.log.execution.recovery('s1')?.status === 'needs_confirmation');
    assert.equal(next.agents.length, 0);
    const recovery = next.daemon.log.execution.recovery('s1')!;
    next.send(command({ type: 'session.recover', session_id: 's1', recovery_id: 'stale', action: 'continue' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(next.agents.length, 0);
    next.send(command({ type: 'session.recover', session_id: 's1', recovery_id: recovery.recovery_id, action: 'continue' }));
    await until(() => next.agents[0]?.inputs.length === 1);
    next.send(command({ type: 'session.kill', session_id: 's1' }));
    await until(() => next.daemon.log.execution.pending('s1').length === 0);
  } finally { await next.daemon.stop(); }
});

it('retains the recovery instruction through a failed native resume and drains the saved FIFO', async () => {
  const first = rig(); await first.daemon.start();
  first.send(command({ type: 'session.create', request_id: 'create-one', session_id: 's1', project: 'app', prompt: 'work', command_id: 'c1' }));
  await until(() => first.agents[0]?.inputs.length === 1);
  first.send(command({ type: 'prompt.submit', session_id: 's1', text: 'follow up', command_id: 'c2' }));
  await until(() => first.daemon.log.execution.pending('s1').length === 2); await first.daemon.stop();
  const next = rig(first.home, undefined, 1);
  try {
    await next.daemon.start(); await until(() => next.agents[1]?.inputs.length === 1);
    assert.match(next.agents[1]!.inputs[0]!, /First verify current files.*Original request: work/);
    next.agents[1]!.complete();
    await until(() => next.agents[1]?.inputs.length === 2);
    assert.equal(next.agents[1]!.inputs[1], 'follow up');
    assert.equal(next.daemon.log.execution.pending('s1').length, 1);
  } finally { await next.daemon.stop(); }
});

it('does not resurrect a completed task when the execution service returns', async () => {
  const first = rig(); await first.daemon.start();
  first.send(command({ type: 'session.create', request_id: 'create-one', session_id: 's1', project: 'app', prompt: 'work', command_id: 'c1' }));
  await until(() => first.agents[0]?.inputs.length === 1);
  first.agents[0]!.complete(); await first.daemon.stop();
  const next = rig(first.home);
  try { await next.daemon.start(); assert.equal(next.agents.length, 0); assert.equal(next.daemon.log.execution.pending().length, 0); }
  finally { await next.daemon.stop(); }
});

it('accepts a retransmitted prompt during recovery without starting a second Turn', async () => {
  const first = rig(); await first.daemon.start();
  first.send(command({ type: 'session.create', request_id: 'create-one', session_id: 's1', project: 'app', prompt: 'work', command_id: 'c1' }));
  await until(() => first.agents[0]?.inputs.length === 1); await first.daemon.stop();
  const next = rig(first.home, async () => ({ status: 'confirmation', reason: 'write_outcome_uncertain' }));
  try {
    await next.daemon.start();
    await until(() => next.daemon.log.execution.recovery('s1')?.status === 'needs_confirmation');
    next.send(command({ type: 'prompt.submit', session_id: 's1', text: 'work', command_id: 'c1' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(next.daemon.log.execution.pending('s1').length, 1);
    assert.equal(next.agents.length, 0);
    assert.ok(!next.events.some((e) => e.type === 'notice' && e.key === 'recovery.conflict'));
  } finally { await next.daemon.stop(); }
});

it('fences a late inspection result after the Operator ends the recovering task', async () => {
  const first = rig(); await first.daemon.start();
  first.send(command({ type: 'session.create', request_id: 'create-one', session_id: 's1', project: 'app', prompt: 'work', command_id: 'c1' }));
  await until(() => first.agents[0]?.inputs.length === 1); await first.daemon.stop();
  let finish!: (result: { status: 'continue' }) => void;
  const next = rig(first.home, () => new Promise((resolve) => { finish = resolve; }));
  try {
    await next.daemon.start(); await until(() => !!finish);
    next.send(command({ type: 'session.kill', session_id: 's1' }));
    await until(() => next.daemon.log.execution.pending('s1').length === 0);
    finish({ status: 'continue' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(next.agents.length, 0);
    assert.equal(next.daemon.log.execution.pending('s1').length, 0);
  } finally { finish?.({ status: 'continue' }); await next.daemon.stop(); }
});

it('does not submit or leak a native process when cancellation wins a slow agent startup', async () => {
  let ready!: () => void;
  const r = rig(undefined, undefined, false, new Promise((resolve) => { ready = resolve; }));
  try {
    await r.daemon.start();
    r.send(command({ type: 'session.create', request_id: 'create-one', session_id: 's1', project: 'app', prompt: 'work', command_id: 'c1' }));
    await until(() => r.agents.length === 1);
    r.send(command({ type: 'session.kill', session_id: 's1' }));
    await until(() => r.daemon.log.execution.pending('s1').length === 0);
    ready();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(r.agents[0]!.running, false);
    assert.equal(r.agents[0]!.inputs.length, 0);
  } finally { ready(); await r.daemon.stop(); }
});

type Published = Extract<ControlEvent, { type: 'session.recovery' }>;
type Ended = Extract<ControlEvent, { type: 'turn.completed' }>;

it('ends a first prompt stopped while its agent starts, stops that agent and leaves the task at rest', async () => {
  let ready!: () => void;
  const r = rig(undefined, undefined, false, new Promise((resolve) => { ready = resolve; }));
  const published = () => r.events.filter((e): e is Published => e.type === 'session.recovery' && e.session_id === 's1');
  try {
    await r.daemon.start();
    r.send(command({ type: 'session.create', request_id: 'create-one', session_id: 's1', project: 'app', prompt: 'work', command_id: 'c1' }));
    await until(() => r.agents.length === 1);
    assert.equal(r.daemon.log.getSession('s1')?.state, 'working', 'preparing the first prompt is already working');
    assert.ok(!r.events.some((e) => e.type === 'turn.started'), 'working does not claim the prompt has reached the agent');
    r.send(command({ type: 'turn.interrupt', session_id: 's1', decided_by: 'test' }));
    // The agent being started for it is stopped at once, not when its start finishes.
    await until(() => r.agents[0]!.stops > 0 && published().length > 0);
    const ended = r.events.filter((e): e is Ended => e.type === 'turn.completed');
    assert.equal(ended.length, 1);
    assert.equal(ended[0]!.interrupted, true);
    assert.equal(ended[0]!.pending_turns, 0);
    assert.equal(r.daemon.log.getSession('s1')?.state, 'settled');
    assert.equal(r.daemon.log.lastTurn('s1')?.outcome, 'interrupted');
    assert.equal(r.daemon.log.execution.pending('s1').length, 0);
    assert.ok(!r.events.some((e) => e.type === 'notice' && e.key === 'notice.nothingRunning'), 'the Stop did stop something');
    assert.equal(published().at(-1)!.session.state, 'settled');
    const before = published().length;
    ready();
    await until(() => published().length > before);
    assert.equal(r.agents[0]!.running, false, 'no agent is left running for the stopped prompt');
    assert.deepEqual(r.agents[0]!.inputs, []);
    assert.equal(published().at(-1)!.session.state, 'settled');
    assert.equal(r.daemon.log.getSession('s1')?.agent_session_id, null, 'nothing the abandoned agent said reached the task');
    r.send(command({ type: 'prompt.submit', session_id: 's1', text: 'again', command_id: 'c2' }));
    await until(() => r.agents[1]?.inputs.length === 1);
    assert.deepEqual(r.agents[1]!.inputs, ['again']);
    assert.equal(r.daemon.log.getSession('s1')?.state, 'working');
  } finally { ready(); await r.daemon.stop(); }
});

it('starts no agent for a first prompt stopped before its agent was created', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let resolving = false;
  const r = rig(undefined, undefined, false, undefined, undefined, {
    modes: { claude: ['acceptEdits', 'auto'] }, modeDefaults: { claude: 'auto' },
    resolveSessionMode: async ({ mode }) => { resolving = true; await held; return mode; },
  });
  const published = () => r.events.filter((e): e is Published => e.type === 'session.recovery' && e.session_id === 's1');
  try {
    await r.daemon.start();
    r.send(command({ type: 'session.create', request_id: 'create-one', session_id: 's1', project: 'app', prompt: 'work', command_id: 'c1' }));
    await until(() => resolving);
    r.send(command({ type: 'turn.interrupt', session_id: 's1', decided_by: 'test' }));
    await until(() => r.events.some((e) => e.type === 'turn.completed'));
    assert.equal(r.daemon.log.getSession('s1')?.state, 'settled');
    const before = published().length;
    release();
    await until(() => published().length > before);
    assert.equal(r.agents.length, 0, 'no agent was started for the stopped prompt');
    assert.equal(r.daemon.log.getSession('s1')?.state, 'settled');
  } finally { release(); await r.daemon.stop(); }
});

it('starts a fresh agent for a task whose agent never took a Turn, rather than resuming nothing', async () => {
  const r = rig();
  // What an agent stopped during its start leaves behind: an id, and no conversation.
  r.daemon.log.insertSession({ id: 's1', project: 'app', origin: 'daemon', cwd: r.home, agentSessionId: 'never-prompted', model: null, state: 'settled' });
  r.daemon.log.keyValueStore('session_transcripts').set('s1', join(r.home, 'never-prompted.jsonl'));
  try {
    await r.daemon.start();
    r.send(command({ type: 'prompt.submit', session_id: 's1', text: 'hello', command_id: 'c1' }));
    await until(() => r.agents[0]?.inputs.length === 1);
    assert.equal(r.agents[0]!.spec.resumeSessionId, null);
    assert.equal(r.agents[0]!.spec.requireResume, false);
    assert.equal(r.daemon.log.keyValueStore('session_transcripts').get('s1'), undefined);
    assert.equal(r.daemon.log.getSession('s1')?.agent_session_id, 'native-original', 'the fresh agent records its own id');
  } finally { await r.daemon.stop(); }
});

it('creates a task without a prompt at rest, and starts its agent with the first message', async (t) => {
  const r = rig(); await r.daemon.start(); t.after(() => r.daemon.stop());
  r.send(command({ type: 'session.create', request_id: 'create-one', session_id: 's1', project: 'app', prompt: null, command_id: 'c1' }));
  await until(() => r.events.some((e) => e.type === 'session.created'));
  const created = r.events.find((e): e is Extract<ControlEvent, { type: 'session.created' }> => e.type === 'session.created')!;
  assert.equal(created.state, 'settled');
  assert.equal(r.daemon.log.getSession('s1')?.state, 'settled');
  assert.equal(r.agents.length, 0);
  r.send(command({ type: 'prompt.submit', session_id: 's1', text: 'first', command_id: 'c2' }));
  await until(() => r.agents[0]?.inputs.length === 1);
  assert.equal(r.daemon.log.getSession('s1')?.state, 'working');
});

it('leaves a task at rest when its first prompt cannot start an agent, and after that recovery is cancelled', async (t) => {
  const r = rig(undefined, undefined, false, undefined, undefined, { createAdapter: () => { throw new Error('no agent binary'); } });
  await r.daemon.start(); t.after(() => r.daemon.stop());
  r.send(command({ type: 'session.create', request_id: 'create-one', session_id: 's1', project: 'app', prompt: 'work', command_id: 'c1' }));
  await until(() => r.daemon.log.execution.recovery('s1')?.status === 'blocked');
  assert.equal(r.daemon.log.getSession('s1')?.state, 'settled');
  const published = r.events.filter((e): e is Published => e.type === 'session.recovery' && e.session_id === 's1');
  assert.equal(published.at(-1)!.session.state, 'settled');
  const recovery = r.daemon.log.execution.recovery('s1')!;
  r.send(command({ type: 'session.recover', session_id: 's1', recovery_id: recovery.recovery_id, action: 'cancel' }));
  await until(() => r.daemon.log.execution.pending('s1').length === 0);
  assert.equal(r.daemon.log.getSession('s1')?.state, 'settled');
  assert.equal(r.daemon.log.lastTurn('s1')?.outcome, 'interrupted');
});


it('bounds automatic startup retries and leaves an exhausted recovery blocked after another restart', async () => {
  const first = rig(undefined, undefined, true); await first.daemon.start();
  first.send(command({ type: 'session.create', request_id: 'create-one', session_id: 's1', project: 'app', prompt: 'work', command_id: 'c1' }));
  await until(() => first.daemon.log.execution.recovery('s1')?.status === 'blocked');
  assert.equal(first.agents.length, 4, 'one initial start and three recovery retries');
  await first.daemon.stop();
  const reasons = first.events.flatMap((e) => e.type === 'session.recovery' && e.session.recovery ? [e.session.recovery.reason] : []);
  assert.deepEqual([...new Set(reasons)], ['start_failed'], 'a start tried again is not a Desk that restarted');
  const next = rig(first.home);
  try {
    await next.daemon.start();
    assert.equal(next.agents.length, 0);
    const recovery = next.daemon.log.execution.recovery('s1')!;
    assert.equal(recovery.status, 'blocked');
    next.send(command({ type: 'session.recover', session_id: 's1', recovery_id: recovery.recovery_id, action: 'continue' }));
    await until(() => next.agents[0]?.inputs.length === 1);
    assert.deepEqual(next.agents[0]!.inputs, ['work'], 'an agent that never started is told of no work to pick up');
  } finally { await next.daemon.stop(); }
});

const reviewSkill: AgentSkill = { id: 'review', name: 'review', description: 'Review', invocation: '/review' };
it('keeps a selected skill across durable restart and revalidates its actual directory', async () => {
  const queries: string[] = [];
  const reader: AgentSkillsReader = async (agent, cwd) => { assert.equal(agent, 'claude'); queries.push(cwd); return { skills: [reviewSkill] }; };
  const first = rig(undefined, undefined, false, undefined, reader);
  await first.daemon.start();
  try {
    first.send(command({ type: 'session.create', request_id: 'create', session_id: 's_skill', project: 'app', prompt: '/review changes', skill: { id: 'review' }, command_id: 'skill-one' }));
    await until(() => first.agents[0]?.skills[0]?.id === 'review');
    assert.deepEqual(first.daemon.log.execution.pending('s_skill')[0]?.options.skill, { id: 'review' });
  } finally { await first.daemon.stop(); }
  const next = rig(first.home, undefined, false, undefined, reader);
  try {
    await next.daemon.start(); await until(() => next.agents[0]?.skills[0]?.id === 'review');
    assert.match(next.agents[0]!.inputs[0]!, /^\/review .*Original request: \/review changes/);
    assert.ok(queries.every((cwd) => cwd === first.home));
    next.agents[0]!.complete();
  } finally { await next.daemon.stop(); }
});

it('refuses an invalid first skill before creating a session and blocks a removed queued skill', async (t) => {
  let available = true;
  const r = rig(undefined, undefined, false, undefined, async () => ({ skills: available ? [reviewSkill] : [] }));
  await r.daemon.start(); t.after(() => r.daemon.stop());
  r.send(command({ type: 'session.create', session_id: 'bad', project: 'app', prompt: '/compact', skill: { id: 'review' }, request_id: 'bad-create', command_id: 'bad-create' }));
  await until(() => r.events.some((e) => e.type === 'notice' && e.key === 'skills.changed'));
  assert.equal(r.daemon.log.getSession('bad'), undefined);
  assert.equal(r.agents.length, 0);
  r.send(command({ type: 'session.create', session_id: 's1', project: 'app', prompt: 'first', request_id: 'create', command_id: 'create' }));
  await until(() => r.agents[0]?.inputs.length === 1);
  r.send(command({ type: 'prompt.submit', session_id: 's1', text: '/review changes', skill: { id: 'review' }, command_id: 'queued-skill' }));
  await until(() => r.daemon.log.execution.pending('s1').length === 2);
  available = false; r.agents[0]!.complete();
  await until(() => r.daemon.log.execution.recovery('s1')?.status === 'blocked');
  assert.equal(r.daemon.log.execution.recovery('s1')?.reason, 'skills.changed');
  assert.deepEqual(r.agents[0]!.inputs, ['first']);
});

it('leaves a created task at rest when its first prompt is refused after creation', async (t) => {
  // The skill is there when the create is checked and gone when the prompt is taken.
  let lookups = 0;
  const r = rig(undefined, undefined, false, undefined, async () => ({ skills: lookups++ === 0 ? [reviewSkill] : [] }));
  await r.daemon.start(); t.after(() => r.daemon.stop());
  r.send(command({ type: 'session.create', session_id: 's1', project: 'app', prompt: '/review changes', skill: { id: 'review' }, request_id: 'create', command_id: 'create' }));
  await until(() => r.events.some((e) => e.type === 'notice' && e.key === 'skills.changed'));
  assert.equal(r.daemon.log.getSession('s1')?.state, 'settled');
  assert.ok(r.events.some((e) => e.type === 'session.settled' && e.session_id === 's1' && e.completion === false));
  assert.equal(r.agents.length, 0);
});

it('leaves a resident agent and its background work alone when a Stop ends a prompt before delivery', async (t) => {
  // The second lookup is the one made while the prompt is on its way to the agent.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let lookups = 0;
  const r = rig(undefined, undefined, false, undefined, async () => { if (++lookups === 2) await held; return { skills: [reviewSkill] }; });
  await r.daemon.start(); t.after(() => { release(); return r.daemon.stop(); });
  r.send(command({ type: 'session.create', session_id: 's1', project: 'app', prompt: 'first', request_id: null, command_id: 'c1' }));
  await until(() => r.agents[0]?.inputs.length === 1);
  const agent = r.agents[0]!;
  agent.resources(1); agent.complete();
  r.send(command({ type: 'prompt.submit', session_id: 's1', text: '/review changes', skill: { id: 'review' }, command_id: 'c2' }));
  await until(() => lookups === 2);
  r.send(command({ type: 'turn.interrupt', session_id: 's1', decided_by: 'test' }));
  await until(() => r.events.some((e) => e.type === 'turn.completed' && e.interrupted));
  release();
  await until(() => r.daemon.log.execution.pending('s1').length === 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(agent.stops, 0, 'the resident agent holding background work is not stopped');
  assert.equal(agent.running, true);
  assert.deepEqual(agent.inputs, ['first']);
  assert.equal(r.daemon.log.getSession('s1')?.state, 'settled');
});

/** A hook frame on the Node's own socket, as a terminal agent's hook sends one. */
async function hookFrame(socketPath: string, frame: Record<string, unknown>): Promise<void> {
  const socket = createConnection(socketPath);
  await once(socket, 'connect');
  socket.write(JSON.stringify({ v: 1, owner: 'boss', pid: process.pid, ppid: process.pid, turns: true, ...frame }) + '\n');
  await once(socket, 'data');
  socket.destroy();
}

it('takes over an ended terminal Claude conversation durably, and resumes the same transcript after a restart (ADR-0025)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'durable-takeover-'));
  const free = { agentKind: 'claude', check: () => ({ status: 'free' as const }) };
  const transcript = join(home, 'config', 'projects', '-app', 'term-1.jsonl');
  const terminal = { agent_session_id: 'term-1', cwd: home, agent: 'claude', transcript_path: transcript };
  const r = rig(home, undefined, false, undefined, undefined, { nativeSessionHolders: [free] });
  await r.daemon.start();
  await hookFrame(join(home, 'h.sock'), { ...terminal, kind: 'hook.session.started', source: 'startup', model: 'claude-sonnet-5-5' });
  await hookFrame(join(home, 'h.sock'), { ...terminal, kind: 'hook.turn.started', agent_turn_id: 't1', permission_mode: 'acceptEdits' });
  await hookFrame(join(home, 'h.sock'), { ...terminal, kind: 'hook.session.ended', reason: 'prompt_input_exit' });
  r.send(command({ type: 'prompt.submit', session_id: 's_tterm1', text: 'carry on', command_id: 'c1' }));
  await until(() => r.agents[0]?.inputs.length === 1);
  const first = r.agents[0]!;
  assert.deepEqual([first.spec.resumeSessionId, first.spec.requireResume, first.spec.mode, first.spec.model], ['term-1', true, 'acceptEdits', 'claude-sonnet-5-5']);
  // The Runtime stops mid-Turn; the next one finds the same conversation and resumes it, not a new one.
  await r.daemon.stop();
  const again = rig(home, undefined, false, undefined, undefined, { nativeSessionHolders: [free] });
  await again.daemon.start();
  t.after(() => again.daemon.stop());
  await until(() => again.agents[0]?.inputs.length === 1);
  assert.equal(again.agents[0]!.spec.resumeSessionId, 'term-1');
  assert.equal(again.agents[0]!.spec.mode, 'acceptEdits');
  assert.match(again.agents[0]!.inputs[0]!, /Original request: carry on/);
});
