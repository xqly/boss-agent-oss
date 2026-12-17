import { AGENT_MODES } from './start.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  command,
  createLinkPair,
  silentLogger,
  splitUpstream,
  type AgentAdapter,
  type AgentAnswer,
  type AgentEvent,
  type AgentSpawnSpec,
  type ControlEvent,
  type UpstreamSideLink,
} from '@boss/protocol';
import { Daemon, validateConfig } from '@boss/daemon';
import {
  HubClient,
  HubServer,
  HubStore,
  generateToken,
  hashToken,
  parseHubLinkConfig,
  parseHubServerConfig,
  type HubApproval,
  type StreamFrame,
} from '@boss/hub';

/**
 * The Hub, end to end: a real HubServer, a real Daemon, and the HubClient between
 * them, sharing the Daemon's link with a stand-in for the Node's own IM Connector.
 *
 * What is under test is the whole path an Operator's click takes — page → Client API
 * → Node link → Daemon → agent — and back, and that "first answer wins" holds when two
 * surfaces hold the same Approval. The agent is scripted; nothing real is spawned.
 */

// The CLI does not depend on `ws`; the Hub does, so borrow its copy for the stream client.
const requireFromHub = createRequire(fileURLToPath(import.meta.resolve('@boss/hub')));
interface StreamSocket {
  on(event: 'open', listener: () => void): void;
  on(event: 'message', listener: (data: Buffer) => void): void;
  send(data: string): void;
  close(): void;
}
const { WebSocket } = requireFromHub('ws') as { WebSocket: new (url: string) => StreamSocket };

class ScriptedAdapter implements AgentAdapter {
  static last: ScriptedAdapter | null = null;
  agentSessionId: string | null = null;
  running = false;
  queueDepth = 0;
  answers: Array<{ requestId: string; answer: AgentAnswer }> = [];
  handedBack: string[] = [];
  private handlers = new Set<(event: AgentEvent) => void>();

  readonly requestParkCapMs = null;

  constructor(readonly spec: AgentSpawnSpec) {
    ScriptedAdapter.last = this;
  }

  async start(): Promise<void> {
    this.running = true;
    this.agentSessionId = 'thread-1';
    this.emit({ type: 'agent.ready', agent_session_id: 'thread-1' });
  }
  submit(): void {}
  onEvent(handler: (event: AgentEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
  answer(requestId: string, answer: AgentAnswer): void {
    this.answers.push({ requestId, answer });
  }
  handBack(requestId: string): void {
    this.handedBack.push(requestId);
  }
  interrupt(): boolean {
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
  ask(requestId: string, commandLine: string): void {
    this.emit({
      type: 'agent.request',
      request_id: requestId,
      kind: 'approval',
      tool_name: 'Bash',
      tool_input: { command: commandLine },
      session_scope: true,
      suggestions: [],
      questions: null,
    });
  }
}

const NODE = 'node-a';

interface Rig {
  hub: HubServer;
  store: HubStore;
  base: string;
  operator: string;
  daemon: Daemon;
  client: HubClient;
  /** The Node's other upstream, standing in for its IM Connector. */
  local: UpstreamSideLink;
  localEvents: ControlEvent[];
  frames: StreamFrame[];
  stream: StreamSocket;
  socketPath: string;
}

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup().catch(() => {});
});

async function rig(): Promise<Rig> {
  const home = mkdtempSync(join(tmpdir(), 'boss-hq-rt-'));
  const operator = generateToken('user');
  const nodeToken = generateToken('node');

  const store = new HubStore(':memory:');
  // The User whose Node it is, signed in on the page.
  const owner = store.addUser({ username: 'operator', role: 'user', passwordHash: 'unset' });
  store.addSignIn(hashToken(operator), owner.id, Date.now() + 60 * 60_000);
  store.addNode(NODE, owner.id, hashToken(nodeToken));
  const hub = new HubServer({
    config: parseHubServerConfig({ listen: '127.0.0.1:0' }, { configPath: join(home, 'hub.json'), env: { BOSS_HOME: home } }),
    store,
    logger: silentLogger,
    version: 'test',
    queryTimeoutMs: 2_000,
    decideWaitMs: 2_000,
    createWaitMs: 2_000,
    pingIntervalMs: 60_000,
  });
  const { url } = await hub.start();
  cleanups.push(async () => {
    await hub.stop();
    store.close();
  });

  const config = validateConfig(
    {
      socketPath: join(home, 'daemon.sock'),
      databasePath: join(home, 'boss.db'),
      auditLogPath: join(home, 'audit.log'),
      projects: [{ name: 'app', cwd: home, agent: 'codex' }],
      hub: { url },
    },
    {},
  );
  const { daemon: daemonSide, upstream } = createLinkPair();
  const [toHub, local] = splitUpstream(upstream, 2) as [UpstreamSideLink, UpstreamSideLink];
  const localEvents: ControlEvent[] = [];
  local.onMessage((event) => localEvents.push(event));

  const daemon = new Daemon({
    config,
    logger: silentLogger,
    createAdapter: (spec) => new ScriptedAdapter(spec),
    link: daemonSide,
    hookCommand: 'hook',
    modes: AGENT_MODES,
    workModes: { codex: ['default', 'plan'] },
    readAgentOptions: async (agent) => agent === 'claude' ? ({
      models: [
        { id: 'native-alias', label: 'Native', resolved_model: 'native-claude-model', reasoning_efforts: ['low', 'max'], default_reasoning_effort: null, supports_auto_mode: true },
      ],
      reasoning_efforts: ['low', 'max'], work_modes: [],
      default_model: 'native-alias', default_reasoning_effort: 'low', default_permission_mode: 'acceptEdits',
    }) : ({
      models: [{ id: 'catalog-model', label: 'Catalog', reasoning_efforts: ['low', 'high'], default_reasoning_effort: 'high' }],
      reasoning_efforts: ['low', 'high'], work_modes: ['default', 'plan'],
      default_model: 'catalog-model', default_reasoning_effort: 'high',
    }),
    tickMs: 60_000,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());

  const client = new HubClient({
    link: toHub,
    config: parseHubLinkConfig(config.hub!, { logger: silentLogger, env: { BOSS_HUB_TOKEN: nodeToken }, baseDir: home }),
    logger: silentLogger,
    version: 'test',
    // Long enough that a dropped Node is observably offline before it redials.
    minBackoffMs: 400,
    maxBackoffMs: 800,
    flushTimeoutMs: 200,
  });
  await client.start();
  cleanups.push(() => client.stop());

  const frames: StreamFrame[] = [];
  const stream = new WebSocket(`${url.replace(/^http/, 'ws')}/api/v1/stream`);
  stream.on('open', () => stream.send(JSON.stringify({ t: 'auth', token: operator })));
  stream.on('message', (data) => frames.push(JSON.parse(data.toString()) as StreamFrame));
  cleanups.push(async () => stream.close());
  await waitFor(() => frames.find((frame) => frame.t === 'hello'), 'the stream hello');

  const result: Rig = { hub, store, base: url, operator, daemon, client, local, localEvents, frames, stream, socketPath: config.socketPath };
  // Connected, and the Hub has read the Node's inventory.
  await waitFor(() => statusFrames(result).find((frame) => frame.online && frame.resynced), 'the Node to join');
  return result;
}

async function call(r: Rig, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${r.base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${r.operator}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function eventFrames(r: Rig): Array<Extract<StreamFrame, { t: 'event' }>> {
  return r.frames.filter((frame): frame is Extract<StreamFrame, { t: 'event' }> => frame.t === 'event');
}

function statusFrames(r: Rig): Array<Extract<StreamFrame, { t: 'node.status' }>> {
  return r.frames.filter((frame): frame is Extract<StreamFrame, { t: 'node.status' }> => frame.t === 'node.status');
}

function streamed<T extends ControlEvent['type']>(r: Rig, type: T, match: (e: Extract<ControlEvent, { type: T }>) => boolean = () => true) {
  return eventFrames(r)
    .map((frame) => frame.event)
    .find((e): e is Extract<ControlEvent, { type: T }> => e.type === type && match(e as Extract<ControlEvent, { type: T }>));
}

async function pending(r: Rig): Promise<HubApproval[]> {
  const { status, body } = await call(r, 'GET', '/api/v1/approvals');
  assert.equal(status, 200);
  return body.approvals as HubApproval[];
}

/** Starts a task through the Client API and returns its agent. */
async function startTask(r: Rig): Promise<{ sessionId: string; adapter: ScriptedAdapter }> {
  ScriptedAdapter.last = null;
  const created = await call(r, 'POST', `/api/v1/nodes/${NODE}/sessions`, { project: 'app', prompt: 'do it' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const sessionId = created.body.session_id as string;
  const adapter = await waitFor(() => (ScriptedAdapter.last?.running ? ScriptedAdapter.last : undefined), 'the agent to start');
  return { sessionId, adapter };
}

/** Has the agent ask, and waits for the Approval to reach the Hub's stream. */
async function raise(r: Rig, adapter: ScriptedAdapter, requestId: string, commandLine: string) {
  adapter.ask(requestId, commandLine);
  return waitFor(
    () => streamed(r, 'approval.requested', (e) => e.tool_input.command === commandLine),
    `the Approval for "${commandLine}" on the stream`,
  );
}

describe('the Hub round-trip', () => {
  it('archives completed work through the real Node link, keeps its record, and reopens it for a follow-up', async () => {
    const r = await rig();
    const { sessionId, adapter } = await startTask(r);
    const path = `/api/v1/nodes/${NODE}/sessions/${sessionId}`;
    const running = await call(r, 'POST', `${path}/archive`, {});
    assert.equal(running.status, 409);
    assert.equal(running.body.error.key, 'notice.sessionArchiveBusy');
    const approval = await raise(r, adapter, 'archive-test', 'echo safe');
    assert.equal((await call(r, 'POST', `${path}/archive`, {})).status, 409);
    assert.equal((await pending(r))[0]?.approval_id, approval.approval_id);
    await call(r, 'POST', `/api/v1/nodes/${NODE}/approvals/${approval.approval_id}/decide`, { decision: 'allow_once' });
    adapter.emit({ type: 'agent.turn_completed', is_error: false, interrupted: false, result: 'Finished answer.', duration_ms: 1, cost_usd: null });
    await waitFor(() => streamed(r, 'session.exited', (e) => e.session_id === sessionId && e.reason === 'evicted'), 'the task to rest cold');
    const before = await call(r, 'GET', `${path}/history`);

    const archived = await call(r, 'POST', `${path}/archive`, {});
    assert.equal(archived.status, 200, JSON.stringify(archived.body));
    assert.equal(typeof archived.body.archived_at, 'number');
    const repeated = await call(r, 'POST', `${path}/archive`, {});
    assert.equal(repeated.body.archived_at, archived.body.archived_at);
    const inventory = await call(r, 'GET', '/api/v1/inventory?include=exited');
    assert.deepEqual(inventory.body.nodes[0].sessions, []);
    assert.deepEqual((await call(r, 'GET', '/api/v1/sessions')).body.sessions, []);
    assert.deepEqual((await call(r, 'GET', `/api/v1/nodes/${NODE}/history`)).body.sessions, []);
    const archives = await call(r, 'GET', `/api/v1/nodes/${NODE}/history?archive=archived&limit=1`);
    assert.equal(archives.body.sessions[0].session_id, sessionId);
    const opened = await call(r, 'GET', `${path}/history`);
    assert.deepEqual(opened.body.entries, before.body.entries);
    assert.equal(opened.body.session.agent_session_id, 'thread-1');
    assert.equal(opened.body.session.state, 'settled', 'completion never replaces the agent lifecycle');
    assert.equal(opened.body.session.archived_at, archived.body.archived_at);
    assert.equal(ScriptedAdapter.last, adapter, 'reading and archiving start no agent');

    const restored = await call(r, 'POST', `${path}/unarchive`, {});
    assert.equal(restored.status, 200);
    assert.equal(restored.body.archived_at, null);
    assert.equal(ScriptedAdapter.last, adapter, 'restoring starts no agent either');
    assert.equal((await call(r, 'GET', `/api/v1/nodes/${NODE}/history`)).body.sessions[0].session_id, sessionId);
    await call(r, 'POST', `${path}/archive`, {});
    const prompt = await call(r, 'POST', `${path}/prompt`, { text: 'continue the same work' });
    assert.equal(prompt.status, 200);
    assert.notEqual(ScriptedAdapter.last, adapter);
    assert.equal(ScriptedAdapter.last?.spec.resumeSessionId, 'thread-1');
    assert.equal((await call(r, 'GET', `${path}/history`)).body.session.archived_at, null);
    assert.deepEqual((await call(r, 'GET', `/api/v1/nodes/${NODE}/history?archive=archived`)).body.sessions, []);
    assert.ok(streamed(r, 'session.unarchived', (e) => e.session_id === sessionId));
  });

  it('opens an observed terminal task and ends its verified process through the Hub API', async (t) => {
    const r = await rig();
    const script = join(mkdtempSync(join(tmpdir(), 'terminal-agent-')), 'claude.js');
    writeFileSync(script, 'setTimeout(() => {}, 30_000)');
    const agent = spawn(process.execPath, [script], { stdio: 'ignore' });
    await once(agent, 'spawn');
    t.after(async () => {
      if (agent.exitCode === null && agent.signalCode === null) {
        const exited = once(agent, 'exit');
        agent.kill('SIGKILL');
        await exited;
      }
    });
    async function hook(kind: string, fields = {}) {
      const socket = createConnection(r.socketPath);
      try {
        await once(socket, 'connect');
        const reply = once(socket, 'data');
        socket.write(JSON.stringify({
          v: 1, owner: 'boss', kind, pid: process.pid, ppid: agent.pid, agent: 'claude',
          agent_session_id: 'terminal-roundtrip', cwd: '/srv/app', transcript_path: null,
          source: 'startup', turns: true, ...fields,
        }) + '\n');
        await reply;
      } finally {
        socket.destroy();
      }
    }
    await hook('hook.session.started');
    assert.equal(streamed(r, 'session.created', (e) => e.agent_session_id === 'terminal-roundtrip'), undefined);
    await hook('hook.turn.started');
    const created = await waitFor(() => streamed(r, 'session.created', (e) => e.agent_session_id === 'terminal-roundtrip'), 'the terminal Session');
    const sessionId = created.session_id;
    await hook('hook.session.settled', { last_message: 'Terminal work completed.' });
    await waitFor(() => streamed(r, 'session.settled', (e) => e.session_id === sessionId), 'the terminal result');
    assert.equal(created.controls?.kill, true, 'the first publication includes already verified control availability');

    const opened = await call(r, 'GET', `/api/v1/nodes/${NODE}/sessions/${sessionId}/history`);
    assert.equal(opened.status, 200);
    assert.equal(opened.body.session.origin, 'terminal');
    assert.deepEqual(opened.body.session.controls, { interrupt: false, kill: true, prompt: false });
    assert.deepEqual(opened.body.entries.map((entry: { kind: string }) => entry.kind), ['output', 'turn_end']);
    assert.equal(opened.body.entries[0].text, 'Terminal work completed.');
    const history = await call(r, 'GET', `/api/v1/nodes/${NODE}/history`);
    assert.ok(history.body.sessions.some((s: { session_id: string }) => s.session_id === sessionId));
    const archived = await call(r, 'POST', `/api/v1/nodes/${NODE}/sessions/${sessionId}/archive`, {});
    assert.equal(archived.status, 200);
    assert.equal(agent.exitCode, null, 'archiving keeps the terminal agent running');
    assert.equal(agent.signalCode, null);
    const prompt = await call(r, 'POST', `/api/v1/nodes/${NODE}/sessions/${sessionId}/prompt`, { text: 'a follow-up' });
    assert.equal(prompt.status, 422, 'new prompts still belong to the original terminal');
    assert.equal((await call(r, 'GET', `/api/v1/nodes/${NODE}/sessions/${sessionId}/history`)).body.session.archived_at, archived.body.archived_at);
    assert.equal((await call(r, 'POST', `/api/v1/nodes/${NODE}/sessions/${sessionId}/unarchive`, {})).status, 200);

    const exited = once(agent, 'exit');
    const killed = await call(r, 'POST', `/api/v1/nodes/${NODE}/sessions/${sessionId}/kill`, {});
    assert.equal(killed.status, 202);
    await exited;
    await waitFor(() => streamed(r, 'session.exited', (e) => e.session_id === sessionId && e.reason === 'killed'), 'the verified exit on the stream');
    const closed = await call(r, 'GET', `/api/v1/nodes/${NODE}/sessions/${sessionId}/history`);
    assert.equal(closed.body.session.state, 'exited');
    assert.equal(closed.body.entries.at(-1).reason, 'killed');
  });

  it('previews actual Node files through the real Daemon and Hub link without starting an agent', async () => {
    const r = await rig();
    const projects = await call(r, 'GET', `/api/v1/nodes/${NODE}/projects`);
    const path = join(projects.body.projects[0].cwd, 'preview 代码.ts');
    const source = 'const value = "汉字 <script>";';
    writeFileSync(path, source);
    ScriptedAdapter.last = null;
    const preview = await call(r, 'GET', `/api/v1/nodes/${NODE}/files/preview?path=${encodeURIComponent(path)}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.body.text, source);
    assert.equal(preview.body.file.language, 'typescript');
    const response = await fetch(`${r.base}/api/v1/nodes/${NODE}/files/content?path=${encodeURIComponent(path)}`, { headers: { Authorization: `Bearer ${r.operator}` } });
    assert.equal(await response.text(), source);
    assert.equal(ScriptedAdapter.last, null);
    assert.equal(streamed(r, 'files.result'), undefined);
  });

  it('creates a real folder on the Node through the Hub without adding a Project', async () => {
    const r = await rig();
    const projects = await call(r, 'GET', `/api/v1/nodes/${NODE}/projects`);
    const root = projects.body.projects[0].cwd as string;
    const before = projects.body.projects.length;
    const made = await call(r, 'POST', `/api/v1/nodes/${NODE}/directories`, { parent: root, name: 'made on web 项目' });
    assert.equal(made.status, 201, 'the real Node link advertises folder creation');
    assert.equal(made.body.path, join(realpathSync(root), 'made on web 项目'));
    assert.ok(statSync(made.body.path).isDirectory());
    const listing = await call(r, 'GET', `/api/v1/nodes/${NODE}/directories?path=${encodeURIComponent(root)}`);
    assert.equal(listing.body.directory_create, true);
    assert.ok(listing.body.directories.some((entry: { path: string }) => entry.path === made.body.path));
    const again = await call(r, 'POST', `/api/v1/nodes/${NODE}/directories`, { parent: root, name: 'made on web 项目' });
    assert.equal(again.status, 200);
    assert.equal(again.body.created, false);
    const refused = await call(r, 'POST', `/api/v1/nodes/${NODE}/directories`, { parent: root, name: '../escape' });
    assert.equal(refused.status, 422);
    assert.equal(refused.body.error.key, 'notice.directoryNameInvalid');
    assert.equal(existsSync(join(root, '..', 'escape')), false);
    assert.equal((await call(r, 'GET', `/api/v1/nodes/${NODE}/projects`)).body.projects.length, before);
    assert.equal(streamed(r, 'directory.created'), undefined, 'folder replies never enter Activity');
  });

  it('browses real Node folders and opens a new conversation there without a configured Project', async () => {
    const r = await rig();
    const projects = await call(r, 'GET', `/api/v1/nodes/${NODE}/projects`);
    const root = projects.body.projects[0].cwd as string;
    const folder = join(root, 'from web 项目');
    mkdirSync(folder);
    const listing = await call(r, 'GET', `/api/v1/nodes/${NODE}/directories?path=${encodeURIComponent(root)}`);
    assert.equal(listing.status, 200, 'the real Node link advertises directory browsing');
    assert.ok(listing.body.directories.some((entry: { path: string }) => entry.path === folder));
    assert.equal(streamed(r, 'directories.result'), undefined, 'folder replies never enter Activity');

    ScriptedAdapter.last = null;
    const options = await call(r, 'GET', `/api/v1/nodes/${NODE}/agent-options?agent=codex&cwd=${encodeURIComponent(folder)}`);
    assert.equal(options.status, 200);
    assert.deepEqual(options.body.options.models[0].reasoning_efforts, ['low', 'high']);
    assert.equal(streamed(r, 'agent.options.result'), undefined, 'metadata discovery stays out of Activity');
    const created = await call(r, 'POST', `/api/v1/nodes/${NODE}/sessions`, {
      cwd: folder, agent: 'codex', mode: 'read-only', model: 'custom-model', reasoning_effort: 'high', work_mode: 'plan',
    });
    assert.equal(created.status, 201);
    assert.equal(ScriptedAdapter.last, null, 'creating an empty conversation spends no model tokens');
    const session = r.daemon.log.getSession(created.body.session_id);
    assert.equal(session?.cwd, realpathSync(folder));
    assert.equal(session?.project, realpathSync(folder));
    const history = await call(r, 'GET', `/api/v1/nodes/${NODE}/sessions/${created.body.session_id}/history`);
    assert.equal(history.status, 200, 'the created conversation can be opened immediately');
    assert.deepEqual(history.body.entries, []);
    assert.deepEqual([history.body.session.configured_model, history.body.session.reasoning_effort, history.body.session.work_mode],
      ['custom-model', 'high', 'plan']);

    const turn = await call(r, 'POST', `/api/v1/nodes/${NODE}/sessions/${created.body.session_id}/prompt`, { text: 'hello' });
    assert.equal(turn.status, 200);
    const adapter = await waitFor<ScriptedAdapter>(() => ScriptedAdapter.last ?? undefined, 'the scripted agent to start');
    assert.equal(adapter.spec.cwd, realpathSync(folder));
    assert.equal(adapter.spec.agentKind, 'codex');
    assert.equal(adapter.spec.mode, 'read-only');
    assert.deepEqual([adapter.spec.model, adapter.spec.reasoningEffort, adapter.spec.workMode], ['custom-model', 'high', 'plan']);
  });

  it('carries Claude native metadata and conversation choices through the real Hub and Node link', async () => {
    const r = await rig();
    const projects = await call(r, 'GET', `/api/v1/nodes/${NODE}/projects`);
    const cwd = projects.body.projects[0].cwd as string;
    const options = await call(r, 'GET', `/api/v1/nodes/${NODE}/agent-options?agent=claude&cwd=${encodeURIComponent(cwd)}`);
    assert.equal(options.status, 200);
    assert.equal(options.body.options.models[0].resolved_model, 'native-claude-model');
    assert.equal(options.body.options.models[0].supports_auto_mode, true);
    assert.equal(options.body.options.default_permission_mode, 'acceptEdits');
    assert.deepEqual(options.body.options.work_modes, []);
    ScriptedAdapter.last = null;
    const created = await call(r, 'POST', `/api/v1/nodes/${NODE}/sessions`, {
      cwd, agent: 'claude', model: 'native-alias', reasoning_effort: 'max', mode: 'plan',
    });
    assert.equal(created.status, 201);
    assert.equal(ScriptedAdapter.last, null, 'metadata and an empty conversation start no model Turn');
    const history = await call(r, 'GET', `/api/v1/nodes/${NODE}/sessions/${created.body.session_id}/history`);
    assert.equal(history.status, 200);
    assert.deepEqual([
      history.body.session.configured_model, history.body.session.reasoning_effort,
      history.body.session.mode, history.body.session.work_mode,
    ], ['native-alias', 'max', 'plan', null]);
    const turn = await call(r, 'POST', `/api/v1/nodes/${NODE}/sessions/${created.body.session_id}/prompt`, { text: 'hello' });
    assert.equal(turn.status, 200);
    const adapter = await waitFor<ScriptedAdapter>(() => ScriptedAdapter.last ?? undefined, 'the Claude stand-in to start');
    assert.deepEqual([adapter.spec.agentKind, adapter.spec.model, adapter.spec.reasoningEffort, adapter.spec.mode, adapter.spec.workMode],
      ['claude', 'native-alias', 'max', 'plan', null]);
  });

  it('starts a task, carries its Approval to the page, and the answer back to the agent', async () => {
    const r = await rig();
    const { sessionId, adapter } = await startTask(r);
    assert.ok(streamed(r, 'session.created', (e) => e.session_id === sessionId) ?? (await waitFor(() => streamed(r, 'session.created'), 'session.created')));

    const requested = await raise(r, adapter, 'r1', 'touch one');
    assert.equal(requested.session_id, sessionId);
    const envelope = eventFrames(r).find((frame) => frame.event === requested)!;
    assert.equal(envelope.node, NODE, 'the Hub says which Node an event came from');
    assert.equal(typeof envelope.seq, 'number');

    const listed = (await pending(r)).find((approval) => approval.approval_id === requested.approval_id);
    assert.ok(listed, 'GET /approvals lists it');
    assert.equal(listed.node, NODE);
    assert.equal(listed.origin, 'daemon');
    assert.equal(listed.stale, false);

    const decided = await call(r, 'POST', `/api/v1/nodes/${NODE}/approvals/${requested.approval_id}/decide`, { decision: 'allow_once' });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.outcome, 'allow_once');
    assert.equal(decided.body.decided_by, 'hub:operator');

    assert.deepEqual(adapter.answers, [{ requestId: 'r1', answer: { decision: 'allow_once', message: null, answers: null } }]);
    const onStream = await waitFor(() => streamed(r, 'approval.decided', (e) => e.approval_id === requested.approval_id), 'approval.decided');
    assert.equal(onStream.decided_by, 'hub:operator');
    // The Node's own upstream heard every word of it too.
    assert.ok(r.localEvents.some((e) => e.type === 'approval.decided' && e.approval_id === requested.approval_id));
    assert.equal((await pending(r)).length, 0);
  });

  it('answers 409 when another surface on the Node answered first', async () => {
    const r = await rig();
    const { adapter } = await startTask(r);
    const requested = await raise(r, adapter, 'r2', 'touch two');

    r.local.send(
      command({
        type: 'approval.decide',
        session_id: requested.session_id,
        approval_id: requested.approval_id,
        decision: 'deny',
        message: 'no',
        answers: null,
        decided_by: 'local:test',
      }),
    );
    await waitFor(() => streamed(r, 'approval.decided', (e) => e.approval_id === requested.approval_id), 'the local decision to reach the Hub');

    const late = await call(r, 'POST', `/api/v1/nodes/${NODE}/approvals/${requested.approval_id}/decide`, { decision: 'allow_once' });
    assert.equal(late.status, 409, JSON.stringify(late.body));
    assert.equal(late.body.error.code, 'already_resolved');
    assert.equal(late.body.outcome, 'deny');
    assert.equal(late.body.decided_by, 'local:test');
    assert.equal(adapter.answers.length, 1, 'the agent got one answer: the first');
    assert.equal(adapter.answers[0]!.answer.decision, 'deny');
  });

  it('refuses commands while the Node is away, and still shows its parked Approval when it returns', async () => {
    const r = await rig();
    const { sessionId, adapter } = await startTask(r);
    const requested = await raise(r, adapter, 'r3', 'touch three');
    const joined = statusFrames(r).length;

    // The network drops. An ordinary close, not a refusal, so the Node redials promptly.
    r.hub.registry.disconnect(NODE, 1001, 'test drop');
    await waitFor(() => statusFrames(r).slice(joined).find((frame) => !frame.online), 'node.status offline');

    // Refused outright, not queued for later.
    const whileAway = await call(r, 'POST', `/api/v1/nodes/${NODE}/sessions/${sessionId}/interrupt`, {});
    assert.equal(whileAway.status, 503, JSON.stringify(whileAway.body));
    assert.equal(whileAway.body.error.code, 'node_offline');

    const back = await waitFor(
      () => statusFrames(r).slice(joined).find((frame) => frame.online && frame.resynced),
      'the Node to reconnect and be re-read',
    );
    assert.equal(back.node, NODE);
    const listed = (await pending(r)).find((approval) => approval.approval_id === requested.approval_id);
    assert.ok(listed, 'the Daemon kept it parked through the drop, and the re-inventory found it');
    assert.equal(listed.stale, false);

    // And it is still answerable.
    const decided = await call(r, 'POST', `/api/v1/nodes/${NODE}/approvals/${requested.approval_id}/decide`, { decision: 'deny', message: 'later' });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.deepEqual(adapter.answers.at(-1), { requestId: 'r3', answer: { decision: 'deny', message: 'later', answers: null } });
  });

  it('marks a disconnected Node\'s Approvals stale rather than dropping them', async () => {
    const r = await rig();
    const { adapter } = await startTask(r);
    const requested = await raise(r, adapter, 'r4', 'touch four');
    // Stop the Node's side so it cannot come straight back.
    await r.client.stop();
    await waitFor(() => (r.hub.registry.isOnline(NODE) ? undefined : true), 'the Hub to notice');
    const listed = (await pending(r)).find((approval) => approval.approval_id === requested.approval_id);
    assert.ok(listed);
    assert.equal(listed.stale, true);
    const refused = await call(r, 'POST', `/api/v1/nodes/${NODE}/approvals/${requested.approval_id}/decide`, { decision: 'allow_once' });
    assert.equal(refused.status, 503);
  });
});
