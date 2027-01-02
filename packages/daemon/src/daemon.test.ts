import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  command,
  createLinkPair,
  silentLogger,
  type AgentAdapter,
  type AgentAnswer,
  type AgentEvent,
  type AgentSpawnSpec,
  type ControlEvent,
  type Logger,
} from '@boss/protocol';
import { loadConfig, validateConfig } from './config.js';
import { Daemon } from './daemon.js';

/**
 * The in-band request path, end to end through a real Daemon: an agent that asks on
 * its own stream rather than through a hook (ADR-0007). Parking, answering and
 * retiring must be indistinguishable from the hook path to anything upstream.
 */
class ScriptedAdapter implements AgentAdapter {
  static last: ScriptedAdapter | null = null;
  agentSessionId: string | null = null;
  running = false;
  queueDepth = 0;
  background?: AgentAdapter['background'];
  answers: Array<{ requestId: string; answer: AgentAnswer }> = [];
  handedBack: Array<{ requestId: string; reason: string }> = [];
  interrupts = 0;
  private handlers = new Set<(event: AgentEvent) => void>();

  constructor(
    readonly spec: AgentSpawnSpec,
    readonly requestParkCapMs: number | null,
  ) {
    ScriptedAdapter.last = this;
  }

  get approvalRequestSource(): 'hook' | 'adapter' {
    return this.spec.agentKind === 'codex' ? 'adapter' : 'hook';
  }

  async start(): Promise<void> {
    this.running = true;
    this.agentSessionId = 'thread-1';
    this.emit({ type: 'agent.ready', agent_session_id: 'thread-1' });
  }
  submitted: string[] = [];
  attached: Array<readonly import('@boss/protocol').AttachmentInfo[]> = [];
  submit(text: string, _skill?: unknown, _title?: string, attachments: readonly import('@boss/protocol').AttachmentInfo[] = []): void {
    this.submitted.push(text);
    this.attached.push(attachments);
  }
  onEvent(handler: (event: AgentEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
  answer(requestId: string, answer: AgentAnswer): void {
    this.answers.push({ requestId, answer });
  }
  handBack(requestId: string, reason: string): void {
    this.handedBack.push({ requestId, reason });
  }
  interrupt(): boolean {
    this.interrupts++;
    return true;
  }
  async stop(): Promise<void> {
    this.running = false;
    this.emit({ type: 'agent.exited', code: 0, signal: null });
  }
  findRecentToolUse(): string | null {
    return null;
  }
  emit(event: AgentEvent): void {
    for (const handler of [...this.handlers]) handler(event);
  }
  ask(requestId: string): void {
    this.emit({
      type: 'agent.request',
      request_id: requestId,
      kind: 'approval',
      tool_name: 'Bash',
      tool_input: { command: 'touch x' },
      suggestions: [],
      session_scope: false,
      questions: null,
    });
  }
}

const running: Daemon[] = [];
after(async () => {
  for (const daemon of running) await daemon.stop().catch(() => {});
});

async function harness(
  capMs: number | null = null,
  tickMs = 60_000,
  persistProjects = false,
  isUpdating?: () => boolean,
  logger: Logger = silentLogger,
  configured: (home: string) => Record<string, unknown> = () => ({}),
): Promise<{ events: ControlEvent[]; send: (c: Parameters<typeof command>[0]) => void; daemon: Daemon; socketPath: string }> {
  ScriptedAdapter.last = null;
  const home = mkdtempSync(join(tmpdir(), 'boss-daemon-'));
  const config = validateConfig(
    {
      socketPath: join(home, 'daemon.sock'),
      databasePath: join(home, 'boss.db'),
      auditLogPath: join(home, 'audit.log'),
      projects: [{ name: 'app', cwd: home, agent: 'codex' }],
      connector: { kind: 'none' },
      ...configured(home),
    },
    {},
  );
  const { daemon: daemonSide, upstream } = createLinkPair();
  if (persistProjects) {
    config.configPath = join(home, 'config.json');
    writeFileSync(config.configPath, JSON.stringify(config));
  }
  const events: ControlEvent[] = [];
  upstream.onMessage((event) => events.push(event));
  const daemon = new Daemon({
    config,
    logger,
    createAdapter: (spec) => new ScriptedAdapter(spec, capMs),
    link: daemonSide,
    hookCommand: 'hook',
    modes: { claude: ['acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'], codex: ['read-only', 'auto', 'approve-for-me', 'full-access'] },
    modeDefaults: { claude: 'auto' },
    workModes: { codex: ['default', 'plan'] },
    // A hook cap that must *not* leak onto an in-band request whose agent has none.
    hookParkCapMs: 600_000,
    tickMs,
    isUpdating,
  });
  await daemon.start();
  running.push(daemon);
  return { events, daemon, send: (c) => upstream.send(command(c)), socketPath: config.socketPath };
}

/** Speaks for a hook: sends one frame and returns the Daemon's answer. */
async function hook(socketPath: string, frame: Record<string, unknown>): Promise<Record<string, unknown>> {
  const socket = createConnection(socketPath);
  socket.setTimeout(2_000, () => socket.destroy(new Error('hook response timed out')));
  await once(socket, 'connect');
  socket.write(`${JSON.stringify({ v: 1, owner: 'boss', pid: process.pid, ppid: process.pid, ...frame })}\n`);
  let buffered = '';
  for await (const chunk of socket) {
    buffered += String(chunk);
    let at: number;
    while ((at = buffered.indexOf('\n')) !== -1) {
      const reply = JSON.parse(buffered.slice(0, at)) as Record<string, unknown>;
      buffered = buffered.slice(at + 1);
      if (frame.kind === 'hook.approval.request' && reply.kind === 'daemon.ack') continue;
      socket.destroy();
      return reply;
    }
  }
  socket.destroy();
  throw new Error('hook closed without a response');
}

function waitFor<T>(probe: () => T | undefined, timeoutMs = 2_000, description = 'condition'): Promise<T> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      const value = probe();
      if (value !== undefined) return resolve(value);
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${description}`));
      setTimeout(tick, 5);
    };
    tick();
  });
}

const requested = (events: ControlEvent[]) =>
  events.filter((e): e is Extract<ControlEvent, { type: 'approval.requested' }> => e.type === 'approval.requested');
const decided = (events: ControlEvent[]) =>
  events.filter((e): e is Extract<ControlEvent, { type: 'approval.decided' }> => e.type === 'approval.decided');

async function startTask(h: Awaited<ReturnType<typeof harness>>, mode: string | null = null): Promise<ScriptedAdapter> {
  h.send({ type: 'session.create', session_id: 's_task00001', project: 'app', prompt: 'do it', mode, request_id: null });
  return waitFor(() => (ScriptedAdapter.last?.running ? ScriptedAdapter.last : undefined));
}

describe('files attached to a message (ADR-0035)', () => {
  it('keeps a file sent in chunks beside its socket, hands it to the agent with the message, and refuses one that is gone', async () => {
    const h = await harness();
    const adapter = await startTask(h);
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    h.send({ type: 'attachment.put', request_id: 'put-1', chunk: { upload: null, name: 'shot', size: png.length, offset: 0, data: png.subarray(0, 8).toString('base64') } });
    const partial = await waitFor(() => h.events.find((e) => e.type === 'attachment.result' && e.request_id === 'put-1'));
    assert.equal(partial.type === 'attachment.result' && partial.result.status, 'partial');
    const upload = partial.type === 'attachment.result' && partial.result.status === 'partial' ? partial.result.upload : '';
    h.send({ type: 'attachment.put', request_id: 'put-2', chunk: { upload, name: 'shot', size: png.length, offset: 8, data: png.subarray(8).toString('base64') } });
    const stored = await waitFor(() => h.events.find((e) => e.type === 'attachment.result' && e.request_id === 'put-2'));
    assert.ok(stored.type === 'attachment.result' && stored.result.status === 'stored');
    const info = stored.result.attachment;
    assert.deepEqual([info.name, info.image, info.size], ['shot.png', true, png.length]);
    assert.equal(dirname(dirname(info.path)), join(dirname(h.socketPath), 'attachments'));
    await waitFor(() => (adapter.submitted.length === 1 ? true : undefined));
    h.send({ type: 'prompt.submit', session_id: 's_task00001', text: 'What failed?', attachments: [info.id] });
    await waitFor(() => (adapter.submitted.length === 2 ? true : undefined), 2_000, 'the message with its file');
    assert.deepEqual([adapter.submitted[1], adapter.attached[1]], ['What failed?', [info]]);
    h.send({ type: 'prompt.submit', session_id: 's_task00001', text: 'again', attachments: ['a0000000000000000'], request_id: 'gone' });
    const notice = await waitFor(() => h.events.find((e) => e.type === 'notice' && e.request_id === 'gone'));
    assert.equal(notice.type === 'notice' && notice.key, 'attachments.missing');
    assert.equal(adapter.submitted.length, 2);
  });
});

describe('in-band agent requests', () => {

  it('keeps working Sessions and history after deleting the last Project and restarting with an empty list', async () => {
    const h = await harness(null, 60_000, true);
    const adapter = await startTask(h);
    adapter.ask('keep-request');
    const card = await waitFor(() => requested(h.events)[0], 2_000, 'the retained request');
    h.send({ type: 'project.remove', request_id: 'remove-app', project: 'app' });
    await waitFor(() => h.events.find((e) => e.type === 'project.removed' && e.request_id === 'remove-app'), 2_000, 'Project removal');
    const home = dirname(h.socketPath);
    const configPath = join(home, 'config.json');
    assert.deepEqual(loadConfig(configPath).projects, []);
    assert.equal(adapter.running, true);
    assert.equal(h.daemon.log.getSession(card.session_id)?.state, 'parked');
    assert.equal(decided(h.events).length, 0, 'a pending request remains answerable');
    h.send({
      type: 'approval.decide', session_id: card.session_id, approval_id: card.approval_id,
      decision: 'allow_once', message: null, answers: null, decided_by: 'test',
    });
    await waitFor(() => decided(h.events)[0], 2_000, 'the retained decision');
    adapter.emit({ type: 'agent.turn_completed', is_error: false, interrupted: false, result: 'kept', duration_ms: 1, cost_usd: null });
    h.send({ type: 'prompt.submit', session_id: card.session_id, text: 'continue', request_id: 'continue' });
    const continued = await waitFor(() => ScriptedAdapter.last?.submitted.includes('continue') ? ScriptedAdapter.last : undefined, 2_000, 'a continued Turn');
    continued.emit({ type: 'agent.turn_completed', is_error: false, interrupted: false, result: 'continued', duration_ms: 1, cost_usd: null });
    h.send({ type: 'session.create', session_id: 's_removed_project', project: 'app', prompt: null, request_id: 'no-project' });
    const refusal = await waitFor(() => h.events.find((e) => e.type === 'notice' && e.request_id === 'no-project'), 2_000, 'the removed id refusal');
    assert.ok(refusal.type === 'notice');
    assert.equal(refusal.key, 'notice.noSuchProject');
    const history = h.daemon.log.listSessions({ includeExited: true });
    await h.daemon.stop();

    const { daemon: link, upstream } = createLinkPair();
    const events: ControlEvent[] = [];
    upstream.onMessage((e) => events.push(e));
    const resumed = new Daemon({
      config: loadConfig(configPath), logger: silentLogger, link, hookCommand: 'hook',
      createAdapter: (spec) => new ScriptedAdapter(spec, null), modes: { codex: [] }, tickMs: 60_000,
    });
    running.push(resumed);
    await resumed.start();
    assert.deepEqual(resumed.log.listSessions({ includeExited: true }).map((s) => s.id), history.map((s) => s.id));
    upstream.send(command({ type: 'history.query', request_id: 'kept-history', session_id: card.session_id }));
    const saved = await waitFor(() => events.find((e) => e.type === 'history.result' && e.request_id === 'kept-history'), 2_000, 'retained history');
    assert.ok(saved.type === 'history.result');
    assert.equal(saved.session?.cwd, home);
    assert.ok(saved.entries.some((entry) => entry.kind === 'prompt'));
    upstream.send(command({ type: 'prompt.submit', session_id: card.session_id, text: 'after restart', request_id: 'resumed-prompt' }));
    await waitFor(() => ScriptedAdapter.last?.submitted.includes('after restart') || undefined, 2_000, 'a Turn after restart');
    assert.equal(ScriptedAdapter.last?.spec.cwd, home);
    assert.equal(ScriptedAdapter.last?.spec.agentKind, 'codex');

    const folder = join(home, 'app');
    mkdirSync(folder);
    upstream.send(command({ type: 'project.add', request_id: 'add-after-delete', cwd: folder }));
    const added = await waitFor(() => events.find((e) => e.type === 'project.added' && e.request_id === 'add-after-delete'), 2_000, 'adding after removal');
    assert.ok(added.type === 'project.added');
    assert.equal(added.project.name, 'app-2', 'retained Sessions prevent reusing the removed Project id');
  });

  it('adds a saved Project, lists it immediately and creates empty conversations without starting an agent', async () => {
    const h = await harness(null, 60_000, true);
    const folder = join(dirname(h.socketPath), 'saved-project');
    mkdirSync(folder);
    h.send({ type: 'project.add', request_id: 'r_add', cwd: folder });
    const added = await waitFor(() => h.events.find((e) => e.type === 'project.added' && e.request_id === 'r_add'));
    assert.ok(added.type === 'project.added');
    assert.equal(added.created, true);
    assert.equal(added.project.cwd, folder);
    h.send({ type: 'projects.query', request_id: 'r_list' });
    const list = await waitFor(() => h.events.find((e) => e.type === 'projects.result' && e.request_id === 'r_list'));
    assert.ok(list.type === 'projects.result');
    assert.ok(list.projects.some((project) => project.name === added.project.name));
    h.send({ type: 'session.create', session_id: 's_saved001', project: added.project.name, prompt: null, request_id: null });
    const created = await waitFor(() => h.events.find((e) => e.type === 'session.created' && e.session_id === 's_saved001'));
    assert.ok(created.type === 'session.created');
    assert.equal(created.cwd, folder);
    assert.equal(ScriptedAdapter.last, null);
    rmSync(folder, { recursive: true });
    h.send({ type: 'session.create', session_id: 's_saved002', project: added.project.name, prompt: null, request_id: 'r_missing' });
    const refusal = await waitFor(() => h.events.find((e) => e.type === 'notice' && e.request_id === 'r_missing'));
    assert.ok(refusal.type === 'notice');
    assert.equal(refusal.key, 'notice.directoryUnavailable');
    assert.equal(h.daemon.log.getSession('s_saved002'), undefined);
  });

  it('browses this Node’s folders and starts a conversation in an unconfigured child', async () => {
    const h = await harness();
    const root = dirname(h.socketPath);
    const child = join(root, 'new folder 项目');
    mkdirSync(child);
    h.send({ type: 'directories.query', request_id: 'r_folders', path: root });
    const listing = await waitFor(() => h.events.find((entry) => entry.type === 'directories.result' && entry.request_id === 'r_folders'));
    assert.ok(listing.type === 'directories.result');
    assert.equal(listing.path, realpathSync(root));
    assert.ok(listing.directories.some((entry) => entry.path === child));
    assert.equal(listing.agent, 'codex', 'the exact configured folder keeps its default');
    h.send({ type: 'session.create', session_id: 's_folder001', project: null, cwd: child, prompt: 'hello', agent: 'codex', mode: 'read-only', request_id: null });
    const adapter = await waitFor(() => (ScriptedAdapter.last?.running ? ScriptedAdapter.last : undefined));
    assert.equal(adapter.spec.cwd, realpathSync(child));
    assert.equal(adapter.spec.agentKind, 'codex');
    assert.equal(adapter.spec.mode, 'read-only');
    assert.equal(h.daemon.log.getSession('s_folder001')?.cwd, realpathSync(child));
    h.send({ type: 'session.create', session_id: 's_missing01', project: null, cwd: join(root, 'missing'), prompt: null, request_id: null });
    const refusal = await waitFor(() => h.events.find((entry) => entry.type === 'notice' && entry.session_id === 's_missing01'));
    assert.ok(refusal.type === 'notice');
    assert.equal(refusal.key, 'notice.directoryUnavailable');
    assert.equal(h.daemon.log.getSession('s_missing01'), undefined);
  });

  it('creates a folder on request without adding a Project, and refuses with a keyed notice', async () => {
    const h = await harness(null, 60_000, true);
    const root = dirname(h.socketPath);
    const saved = readFileSync(join(root, 'config.json'), 'utf8');
    h.send({ type: 'directory.create', request_id: 'r_mkdir', parent: root, name: '新 folder' });
    const made = await waitFor(() => h.events.find((entry) => entry.type === 'directory.created' && entry.request_id === 'r_mkdir'));
    assert.ok(made.type === 'directory.created');
    assert.equal(made.path, join(realpathSync(root), '新 folder'));
    assert.equal(made.created, true);
    assert.ok(statSync(made.path).isDirectory());
    assert.equal(readFileSync(join(root, 'config.json'), 'utf8'), saved, 'creating a folder registers nothing');
    h.send({ type: 'directory.create', request_id: 'r_again', parent: root, name: '新 folder' });
    const again = await waitFor(() => h.events.find((entry) => entry.type === 'directory.created' && entry.request_id === 'r_again'));
    assert.ok(again.type === 'directory.created');
    assert.equal(again.created, false);
    for (const [requestId, parent, name, key] of [
      ['r_badname', root, '../escape', 'notice.directoryNameInvalid'],
      ['r_noparent', join(root, 'missing'), 'child', 'notice.directoryUnavailable'],
    ] as const) {
      h.send({ type: 'directory.create', request_id: requestId, parent, name });
      const refusal = await waitFor(() => h.events.find((entry) => entry.type === 'notice' && entry.request_id === requestId));
      assert.ok(refusal.type === 'notice');
      assert.equal(refusal.level, 'warn');
      assert.equal(refusal.key, key);
    }
    assert.equal(existsSync(join(root, 'missing')), false);
  });

  it('hands managed permission hooks back before native review, and forwards only native requests', async () => {
    for (const mode of [null, 'read-only', 'auto', 'approve-for-me', 'full-access']) {
      const h = await harness();
      const adapter = await startTask(h, mode);
      assert.equal(adapter.spec.mode, mode);
      for (const tool of ['Bash', 'apply_patch']) {
        const reply = await hook(h.socketPath, {
          kind: 'hook.approval.request',
          agent_session_id: adapter.agentSessionId, cwd: adapter.spec.cwd,
          // An older global hook may omit its agent kind and prompt id.
          ...(tool === 'Bash' ? { agent: 'codex' } : {}),
          tool_name: tool, tool_input: { command: 'touch x' },
          suggestions: [], questions: null, correlation_id: null,
        });
        assert.equal(reply.kind, 'daemon.hand_back', `${mode}: a hook must leave the native permission policy in control`);
      }
      assert.equal(requested(h.events).length, 0, 'the pre-review hook must not create a human approval');
      assert.equal(h.daemon.log.listPendingApprovals().length, 0);
      assert.deepEqual(adapter.answers, [], 'handing back a hook makes no approval decision');

      adapter.ask('native-request');
      const card = await waitFor(() => requested(h.events)[0]);
      assert.equal(requested(h.events).length, 1, 'a subsequent native request produces exactly one card');
      assert.equal(card.expires_at, null, 'the native request retains its own waiting limit');
      h.send({ type: 'approval.decide', session_id: card.session_id, approval_id: card.approval_id, decision: 'deny', message: 'Declined in test.', answers: null, decided_by: 'test' });
      await waitFor(() => decided(h.events)[0]);
      assert.deepEqual(adapter.answers, [{ requestId: 'native-request', answer: { decision: 'deny', message: 'Declined in test.', answers: null } }]);
    }
  });

  it('keeps managed questions, forms and hook-based permissions answerable', async () => {
    for (const kind of ['clarification', 'elicitation', 'approval'] as const) {
      const h = await harness();
      h.send({ type: 'session.create', session_id: 's_task00001', project: 'app', agent: kind === 'approval' ? 'claude' : 'codex', prompt: 'do it', request_id: null });
      const adapter = await waitFor(() => ScriptedAdapter.last?.running ? ScriptedAdapter.last : undefined);
      const questions = kind === 'approval' ? null : [{ header: 'Choice', question: 'Which one?', options: [{ label: 'Blue', description: null }], multiSelect: false }];
      const response = hook(h.socketPath, {
        kind: 'hook.approval.request',
        agent_session_id: adapter.agentSessionId, cwd: adapter.spec.cwd, agent: adapter.spec.agentKind,
        tool_name: kind === 'approval' ? 'Bash' : 'question', tool_input: {},
        suggestions: [], questions, park_kind: kind, correlation_id: null,
      });
      const card = await waitFor(() => requested(h.events)[0]);
      assert.equal(card.kind, kind);
      h.send({ type: 'approval.decide', session_id: card.session_id, approval_id: card.approval_id, decision: kind === 'approval' ? 'allow_once' : 'answer', message: null, answers: questions ? [['Blue']] : null, decided_by: 'test' });
      assert.equal((await response).kind, 'daemon.decision');
      assert.deepEqual(adapter.answers, [], 'a hook-based answer still returns through its hook');
    }
  });

  it('parks like a hook request, with the agent’s own patience rather than the hook cap', async () => {
    const h = await harness();
    const adapter = await startTask(h);
    adapter.ask('900');
    const card = await waitFor(() => requested(h.events)[0]);
    assert.equal(card.tool_name, 'Bash');
    assert.equal(card.expires_at, null, 'Codex was not seen to give up, so nothing is predicted');

    h.send({
      type: 'approval.decide',
      session_id: card.session_id,
      approval_id: card.approval_id,
      decision: 'allow_once',
      message: null,
      answers: null,
      decided_by: 'test',
    });
    await waitFor(() => decided(h.events)[0]);
    assert.deepEqual(adapter.answers, [{ requestId: '900', answer: { decision: 'allow_once', message: null, answers: null } }]);
  });

  it('hands a dismissed card back to the agent, and refuses an allow it never offered', async () => {
    const h = await harness();
    const adapter = await startTask(h);
    adapter.ask('904');
    const card = await waitFor(() => requested(h.events)[0]);
    assert.equal(card.session_scope, false);
    const decide = { type: 'approval.decide', session_id: card.session_id, approval_id: card.approval_id, message: null, answers: null, decided_by: 'test' } as const;
    h.send({ ...decide, decision: 'allow_session' });
    const refused = await waitFor(() => h.events.find((e) => e.type === 'notice' && e.key === 'notice.decisionNotOffered'));
    assert.ok(refused);
    assert.equal(decided(h.events).length, 0, 'still pending: the Operator can answer it another way');

    h.send({ type: 'approval.cancel', session_id: card.session_id, approval_id: card.approval_id, decided_by: 'test' });
    const outcome = await waitFor(() => decided(h.events)[0]);
    assert.equal(outcome.outcome, 'cancelled');
    // No deny in the Operator's name: the agent hears nobody answered (ADR-0011).
    assert.equal(adapter.answers.length, 0);
    assert.deepEqual(adapter.handedBack.map((entry) => entry.requestId), ['904']);
  });

  it('retires the card when the agent withdraws the request', async () => {
    const h = await harness();
    const adapter = await startTask(h);
    adapter.ask('902');
    await waitFor(() => requested(h.events)[0]);
    adapter.emit({ type: 'agent.request_withdrawn', request_id: '902' });
    const outcome = await waitFor(() => decided(h.events)[0]);
    assert.equal(outcome.outcome, 'abandoned');
    assert.equal(adapter.answers.length, 0, 'nothing to answer: the agent already stopped waiting');
  });

  it('attributes an in-band hook closing at its own deadline to the agent park cap', async (t) => {
    const h = await harness(600_000);
    const adapter = await startTask(h);
    adapter.ask('expired-request');
    const card = await waitFor(() => requested(h.events)[0]);
    assert.ok(card.expires_at !== null);
    t.mock.method(Date, 'now', () => card.expires_at!);
    adapter.emit({ type: 'agent.request_withdrawn', request_id: 'expired-request' });
    const outcome = await waitFor(() => decided(h.events)[0]);
    assert.equal(outcome.reason, 'agent_park_cap');
    assert.equal(outcome.outcome, 'abandoned');
    assert.equal(adapter.answers.length, 0);
  });

  it('retires it as interrupted when the Operator stops the Turn', async () => {
    const h = await harness();
    const adapter = await startTask(h);
    adapter.ask('903');
    const card = await waitFor(() => requested(h.events)[0]);
    h.send({ type: 'turn.interrupt', session_id: card.session_id, decided_by: 'test' });
    const outcome = await waitFor(() => decided(h.events)[0]);
    assert.equal(outcome.reason, 'interrupted');
    assert.equal(adapter.interrupts, 1);
    // The agent withdrawing it afterwards, as Codex does, changes nothing.
    adapter.emit({ type: 'agent.request_withdrawn', request_id: '903' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(decided(h.events).length, 1);
  });

  it('keeps a managed request answerable when interruption is unavailable or fails', async () => {
    const h = await harness();
    const adapter = await startTask(h);
    adapter.ask('failed-interrupt');
    const card = await waitFor(() => requested(h.events)[0]);
    adapter.interrupt = () => false;
    h.send({ type: 'turn.interrupt', session_id: card.session_id, decided_by: 'test' });
    await waitFor(() => h.events.find((e) => e.type === 'notice' && e.key === 'notice.nothingRunning'));
    assert.equal(decided(h.events).length, 0);
    adapter.interrupt = () => { throw new Error('control unavailable'); };
    h.send({ type: 'turn.interrupt', session_id: card.session_id, decided_by: 'test' });
    await waitFor(() => h.events.find((e) => e.type === 'notice' && e.key === 'notice.commandFailed'));
    assert.equal(decided(h.events).length, 0);
    h.send({
      type: 'approval.decide', session_id: card.session_id, approval_id: card.approval_id,
      decision: 'deny', message: 'Do not run this.', answers: null, decided_by: 'test',
    });
    assert.equal((await waitFor(() => decided(h.events)[0])).outcome, 'deny');
    assert.equal(adapter.answers[0]?.requestId, 'failed-interrupt');
  });

  it('preserves a managed request on a failed Kill and permits a successful retry', async () => {
    const h = await harness();
    const adapter = await startTask(h);
    adapter.ask('failed-kill');
    const card = await waitFor(() => requested(h.events)[0]);
    const stop = adapter.stop.bind(adapter);
    adapter.stop = async () => { throw new Error('stop unavailable'); };
    h.send({ type: 'session.kill', session_id: card.session_id });
    await waitFor(() => h.events.find((e) => e.type === 'notice' && e.key === 'notice.commandFailed'));
    assert.equal(decided(h.events).length, 0);
    assert.equal(h.daemon.log.getSession(card.session_id)?.state, 'parked');
    adapter.stop = stop;
    h.send({ type: 'session.kill', session_id: card.session_id });
    const outcome = await waitFor(() => decided(h.events)[0]);
    assert.equal(outcome.reason, 'session_killed');
    await waitFor(() => h.events.find((e) => e.type === 'session.exited' && e.session_id === card.session_id && e.reason === 'killed'));
  });
});

describe('task queries', () => {
  it('names the agents a Node runs, and each Project’s own', async () => {
    const h = await harness();
    h.send({ type: 'projects.query', request_id: 'r1' });
    const result = await waitFor(() => h.events.find((e): e is Extract<ControlEvent, { type: 'projects.result' }> => e.type === 'projects.result'));
    assert.deepEqual(result.agents, ['claude', 'codex']);
    // Each agent's own Modes, so a surface offers only the chosen agent's.
    assert.deepEqual(result.modes?.codex, ['read-only', 'auto', 'approve-for-me', 'full-access']);
    assert.deepEqual(result.mode_defaults, { claude: 'auto' });
    assert.equal(result.projects[0]!.agent, 'codex');
  });

  it('says whose the default model is: the Project’s for its own agent, else the Leader’s, else the agent’s', async () => {
    const h = await harness(null, 60_000, false, undefined, silentLogger, (home) => ({
      agent: { claude: { model: 'leader-model' } },
      projects: [{ name: 'app', cwd: home, agent: 'codex', model: 'project-model' }],
    }));
    const home = dirname(h.socketPath);
    mkdirSync(join(home, 'elsewhere'));
    for (const [agent, cwd, model, source] of [
      ['codex', home, 'project-model', 'project'],
      ['claude', home, 'leader-model', 'leader'],
      ['codex', join(home, 'elsewhere'), null, 'agent'],
    ] as const) {
      const id = `r_${agent}_${source}`;
      h.send({ type: 'agent.options.query', request_id: id, agent, cwd });
      const answer = await waitFor(() => h.events.find((e): e is Extract<ControlEvent, { type: 'agent.options.result' }> => e.type === 'agent.options.result' && e.request_id === id));
      assert.deepEqual([answer.options?.default_model, answer.options?.default_model_source], [model, source]);
    }
  });

  it('refuses a task in a mode its agent does not have', async () => {
    const h = await harness();
    h.send({ type: 'session.create', session_id: 's_task00002', project: 'app', prompt: 'do it', request_id: null, agent: 'codex', mode: 'acceptEdits' });
    const notice = await waitFor(() => h.events.find((e): e is Extract<ControlEvent, { type: 'notice' }> => e.type === 'notice' && e.session_id === 's_task00002'));
    assert.equal(notice.key, 'notice.noSuchMode');
    assert.equal(h.daemon.log.getSession('s_task00002'), undefined);
    h.send({ type: 'session.create', session_id: 's_task00003', project: 'app', prompt: 'do it', request_id: null, agent: 'claude', mode: 'manual' });
    const manual = await waitFor(() => h.events.find((e): e is Extract<ControlEvent, { type: 'notice' }> => e.type === 'notice' && e.session_id === 's_task00003'));
    assert.equal(manual.key, 'notice.noSuchMode');
    assert.equal(h.daemon.log.getSession('s_task00003'), undefined);
  });

  it('lists finished tasks, tells one’s history and finds it by its words', async () => {
    const h = await harness();
    h.send({ type: 'session.create', session_id: 's_task00001', project: 'app', prompt: 'do it', request_id: null, agent: 'claude', mode: 'plan' });
    await waitFor(() => (ScriptedAdapter.last?.running ? ScriptedAdapter.last : undefined));
    h.send({ type: 'session.kill', session_id: 's_task00001' });
    await waitFor(() => h.events.find((e) => e.type === 'session.exited'));

    h.send({ type: 'sessions.query', request_id: 'r2', limit: null });
    const list = await waitFor(() => h.events.find((e): e is Extract<ControlEvent, { type: 'sessions.result' }> => e.type === 'sessions.result'));
    assert.equal(list.sessions.length, 1);
    assert.deepEqual([list.sessions[0]!.state, list.sessions[0]!.agent, list.sessions[0]!.mode], ['exited', 'claude', 'plan']);

    h.send({ type: 'history.query', request_id: 'r3', session_id: 's_task00001' });
    const history = await waitFor(() => h.events.find((e): e is Extract<ControlEvent, { type: 'history.result' }> => e.type === 'history.result'));
    assert.equal(history.session?.session_id, 's_task00001');
    assert.deepEqual(
      history.entries.map((entry) => entry.kind),
      ['prompt', 'exited'],
    );

    h.send({ type: 'history.query', request_id: 'r4', session_id: 's_never0001' });
    const none = await waitFor(() => h.events.find((e): e is Extract<ControlEvent, { type: 'history.result' }> => e.type === 'history.result' && e.request_id === 'r4'));
    assert.equal(none.session, null);
    assert.deepEqual(none.entries, []);

    h.send({ type: 'search.query', request_id: 'r5', text: 'IT do', limit: null });
    const found = await waitFor(() => h.events.find((e): e is Extract<ControlEvent, { type: 'search.result' }> => e.type === 'search.result'));
    assert.deepEqual([found.request_id, found.hits.map((hit) => hit.session.session_id), found.more], ['r5', ['s_task00001'], false]);
  });
});

describe('terminal Sessions over their hooks', () => {
  it('takes a hook whose owner is boss as its own, and refuses a stranger', async () => {
    // A Desk that refused its own hooks' owner would drop every terminal intern's Approval.
    const h = await harness();
    const base = { agent_session_id: 'claude-term-boss', cwd: '/srv/elsewhere', transcript_path: null, agent: 'claude', turns: true };
    await hook(h.socketPath, { ...base, owner: 'boss', kind: 'hook.session.started', source: 'startup' });
    assert.ok(h.daemon.log.findSessionByAgentId('claude-term-boss'));
    const stranger = await hook(h.socketPath, { ...base, agent_session_id: 'claude-term-other', owner: 'someone-else', kind: 'hook.session.started', source: 'startup' });
    assert.equal(stranger.reason, 'unknown owner');
  });

  it('starts one at rest when its hooks report each Turn, and follows its Turns after that', async () => {
    const h = await harness();
    const base = { agent_session_id: 'claude-term-1', cwd: '/srv/elsewhere', transcript_path: null, agent: 'claude', turns: true };
    await hook(h.socketPath, { ...base, kind: 'hook.session.started', source: 'startup' });
    const registered = h.daemon.log.findSessionByAgentId('claude-term-1')!;
    assert.equal(registered.state, 'settled');
    assert.equal(registered.listed, 0);
    assert.equal(h.events.some((e) => e.type === 'session.created'), false);

    await hook(h.socketPath, { ...base, kind: 'hook.turn.started' });
    const started = await waitFor(() => h.events.find((e) => e.type === 'turn.started'));
    assert.equal(started.type === 'turn.started' && started.observed, true);
    assert.ok(h.events.findIndex((e) => e.type === 'session.created') < h.events.indexOf(started));

    h.send({ type: 'inventory.query', request_id: 'inv-1' });
    const inventory = await waitFor(() => h.events.find((e) => e.type === 'inventory.result'));
    assert.equal(inventory.type === 'inventory.result' && inventory.sessions[0]?.state, 'working');
  });

  it('starts one working when its hooks do not report each Turn, as before', async () => {
    const h = await harness();
    await hook(h.socketPath, { kind: 'hook.session.started', agent_session_id: 'codex-old', cwd: '/srv/x', transcript_path: null, source: 'startup' });
    const created = await waitFor(() => h.events.find((e) => e.type === 'session.created'));
    assert.equal(created.type === 'session.created' && created.state, 'working');
  });

  it('retires one whose Claude agent has gone without a word', async () => {
    const h = await harness(null, 20);
    const agent = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' });
    await once(agent, 'spawn');
    await hook(h.socketPath, {
      kind: 'hook.session.started',
      agent_session_id: 'claude-term-2',
      cwd: '/srv/elsewhere',
      transcript_path: null,
      source: 'startup',
      agent: 'claude',
      turns: true,
      ppid: agent.pid,
    });
    await waitFor(() => h.daemon.log.findSessionByAgentId('claude-term-2'));
    await hook(h.socketPath, { kind: 'hook.turn.started', agent_session_id: 'claude-term-2', cwd: '/srv/elsewhere', transcript_path: null, agent: 'claude', turns: true, ppid: agent.pid });
    agent.kill('SIGKILL');
    const exited = await waitFor(() => h.events.find((e) => e.type === 'session.exited'));
    assert.equal(exited.type === 'session.exited' && exited.reason, 'vanished');
  });

  it('does not watch a Codex terminal\'s process, whose hooks outlive it', async () => {
    const h = await harness(null, 20);
    const host = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' });
    await once(host, 'spawn');
    await hook(h.socketPath, {
      kind: 'hook.session.started',
      agent_session_id: 'codex-term',
      cwd: '/srv/elsewhere',
      transcript_path: null,
      source: 'startup',
      agent: 'codex',
      turns: true,
      ppid: host.pid,
    });
    await waitFor(() => h.daemon.log.findSessionByAgentId('codex-term'));
    host.kill('SIGKILL');
    await once(host, 'exit');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(h.events.some((e) => e.type === 'session.exited'), false);
  });
});


describe('versioned plan actions through the Daemon', () => {
  for (const agent of ['claude', 'codex'] as const) {
    it(`does not publish ${agent} planning progress as an executable plan`, async () => {
      const h = await harness();
      h.send({ type: 'session.create', session_id: 's_progress01', project: 'app', agent,
        ...(agent === 'claude' ? { mode: 'plan' } : { work_mode: 'plan' }), prompt: 'Plan a change', request_id: null });
      const adapter = await waitFor(() => ScriptedAdapter.last?.running ? ScriptedAdapter.last : undefined);
      const stages = agent === 'claude' ? [
        { tasks: 2, report_pending: false, result: 'I am waiting for the planning agent before submitting the plan.' },
        { tasks: 0, report_pending: true, result: 'The background review has finished; I will combine its findings.' },
        { tasks: 0, report_pending: false, result: 'Which approach should I investigate next?' },
      ] : [{ tasks: 0, report_pending: false, result: 'Which approach should I investigate next?' }];
      for (const [index, stage] of stages.entries()) {
        if (index) adapter.emit({ type: 'agent.native_turn_started', native_turn_id: `wake-${index}` });
        if (agent === 'claude') {
          adapter.background = { tasks: stage.tasks, scheduled: 0, known: true, report_pending: stage.report_pending, observed_at: Date.now() };
          adapter.emit({ type: 'agent.background_changed', background: adapter.background });
        }
        adapter.emit({ type: 'agent.turn_completed', is_error: false, interrupted: false, result: stage.result, duration_ms: 1, cost_usd: null });
        const completion = h.events.filter((e) => e.type === 'turn.completed').at(-1);
        assert.ok(completion?.type === 'turn.completed');
        assert.equal(completion.result, stage.result);
        assert.equal(completion.plan_ready, undefined);
        assert.equal(h.events.some((e) => e.type === 'plan.ready'), false);
        h.send({ type: 'inventory.query', request_id: `progress-${index}` });
        const inventory = await waitFor(() => h.events.find((e) => e.type === 'inventory.result' && e.request_id === `progress-${index}`));
        assert.ok(inventory.type === 'inventory.result');
        assert.equal(inventory.sessions[0]?.plan_confirmation, null);
      }
    });
  }

  it('publishes a managed plan, keeps the real state settled, and executes it once in the original conversation', async () => {
    const h = await harness();
    h.send({ type: 'session.create', session_id: 's_plan00001', project: 'app', work_mode: 'plan', prompt: 'Plan a change', request_id: null });
    const adapter = await waitFor(() => ScriptedAdapter.last?.running ? ScriptedAdapter.last : undefined);
    adapter.emit({ type: 'agent.turn_completed', is_error: false, interrupted: false, result: '# Plan', plan: '# Plan', duration_ms: 1, cost_usd: null });
    const ready = await waitFor(() => h.events.find((e) => e.type === 'plan.ready'));
    assert.equal(ready.type, 'plan.ready');
    if (ready.type !== 'plan.ready') return;
    assert.equal(ready.plan.preview, '# Plan');
    assert.ok(h.events.some((e) => e.type === 'turn.completed' && e.plan_ready === true));
    assert.equal((h.daemon.log.recentEvents('s_plan00001', 1, ['turn.completed'])[0]?.payload as { plan?: string }).plan, '# Plan');
    h.send({ type: 'inventory.query', request_id: 'plan-inventory' });
    const inventory = await waitFor(() => h.events.find((e) => e.type === 'inventory.result' && e.request_id === 'plan-inventory'));
    assert.equal(inventory.type, 'inventory.result');
    if (inventory.type !== 'inventory.result') return;
    assert.equal(inventory.sessions[0]?.state, 'settled');
    assert.equal(inventory.approvals.length, 0);
    assert.equal(inventory.sessions[0]?.plan_confirmation?.plan_id, ready.plan.plan_id);
    const response = { type: 'plan.respond' as const, session_id: 's_plan00001', plan_id: ready.plan.plan_id, action: 'execute' as const, decided_by: 'web', request_id: 'execute-one' };
    h.send(response);
    await waitFor(() => h.events.find((e) => e.type === 'plan.resolved' && e.request_id === 'execute-one'));
    const execution = ScriptedAdapter.last!;
    assert.equal(execution.spec.resumeSessionId, 'thread-1');
    assert.equal(execution.spec.workMode, 'default');
    assert.deepEqual(execution.submitted, ['Implement the plan above.']);
    h.send({ ...response, request_id: 'retry' });
    await waitFor(() => h.events.find((e) => e.type === 'plan.resolved' && e.request_id === 'retry'));
    assert.equal(execution.submitted.length, 1);
  });

  it('turns a native plan request into one card, holds the request while editing, and returns exact feedback', async () => {
    const h = await harness();
    h.send({ type: 'session.create', session_id: 's_task00001', project: 'app', agent: 'claude', mode: 'plan', prompt: 'Plan a change', request_id: null });
    const adapter = await waitFor(() => ScriptedAdapter.last?.running ? ScriptedAdapter.last : undefined);
    adapter.background = { tasks: 2, scheduled: 0, known: true, observed_at: Date.now() };
    adapter.emit({ type: 'agent.background_changed', background: adapter.background });
    adapter.emit({ type: 'agent.request', request_id: 'native-plan', kind: 'approval', tool_name: 'opaque-plan-tool', tool_input: {}, suggestions: [], questions: null, session_scope: false, plan: { text: '# Proposed implementation' } });
    const ready = await waitFor(() => h.events.find((e) => e.type === 'plan.ready'));
    if (ready.type !== 'plan.ready') return assert.fail('missing plan');
    assert.equal(requested(h.events).length, 0);
    h.send({ type: 'plan.respond', session_id: 's_task00001', plan_id: ready.plan.plan_id, action: 'continue_planning', request_id: 'continue', decided_by: 'phone' });
    await waitFor(() => h.events.find((e) => e.type === 'plan.updated' && e.plan.state === 'editing'));
    assert.equal(adapter.answers.length, 0);
    h.send({ type: 'plan.respond', session_id: 's_task00001', plan_id: ready.plan.plan_id, action: 'revise', text: 'Keep the second step\nAdd a rollback', request_id: 'revise', decided_by: 'phone' });
    await waitFor(() => h.events.find((e) => e.type === 'plan.resolved'));
    assert.deepEqual(adapter.answers, [{ requestId: 'native-plan', answer: { decision: 'deny', message: 'Keep the second step\nAdd a rollback', answers: null } }]);
  });
});


describe('Node update maintenance', () => {
  it('refuses new managed work while keeping queries available, then accepts work after maintenance', async () => {
    let updating = true;
    const h = await harness(null, 60_000, false, () => updating);
    h.send({ type: 'session.create', session_id: 's-maintenance', project: 'app', prompt: null, request_id: 'r-new' });
    h.send({ type: 'inventory.query', request_id: 'r-inventory' });
    assert.ok(h.events.some((e) => e.type === 'notice' && e.key === 'nodeUpdate.maintenance' && e.request_id === 'r-new'));
    const inventory = h.events.find((e) => e.type === 'inventory.result');
    assert.ok(inventory && inventory.type === 'inventory.result');
    assert.equal(inventory.sessions.length, 0);
    assert.equal(h.daemon.updateBusy(), false);
    updating = false;
    h.send({ type: 'session.create', session_id: 's-maintenance', project: 'app', prompt: null, request_id: 'r-new' });
    assert.ok(h.events.some((e) => e.type === 'session.created'));
    await h.daemon.stop();
  });
});
