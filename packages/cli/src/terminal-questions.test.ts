import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, type TestContext } from 'node:test';
import { CodexTerminalRequests, type JsonRpcMessage } from '@boss/agent-codex';
import { Daemon, validateConfig } from '@boss/daemon';
import { FeishuConnector, type FeishuApi, type GatewayHandlers } from '@boss/connector-feishu';
import { HubState } from '@boss/hub';
import { command, createLinkPair, silentLogger, type ApprovalRequestedEvent, type ControlEvent } from '@boss/protocol';
import { AGENT_MODES } from './start.js';

/** A shared native server's proxy, with state that outlives any one connection. */
const PROXY = `#!/usr/bin/env node
const fs = require('node:fs');
const { Duplex } = require('node:stream');
const http = require('node:http');
const { WebSocketServer } = require(process.env.NATIVE_WS_MODULE);
const transport = Duplex.from({ readable: process.stdin, writable: process.stdout });
const server = http.createServer();
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (request, socket, head) => {
  if (!read().handshakeStall) wss.handleUpgrade(request, socket, head, ws => wss.emit('connection', ws));
});
server.emit('connection', transport);
let client = null;
const statePath = process.env.NATIVE_STATE;
const trace = (value) => fs.appendFileSync(process.env.NATIVE_TRACE, JSON.stringify(value) + '\\n');
const read = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
const write = (state) => { fs.writeFileSync(statePath + '.proxy', JSON.stringify(state)); fs.renameSync(statePath + '.proxy', statePath); };
const say = (message) => { if (client) client.send(JSON.stringify(message)); };
const joined = new Set();
const sent = new Map();
const notifications = new Map();
trace({ args: process.argv.slice(2), pid: process.pid });
function flush() {
  const state = read();
  if (state.disconnect) { trace({ disconnected: process.pid }); process.exit(0); }
  for (const [key, request] of sent) {
    if (state.requests.some((m) => JSON.stringify([m.params.threadId, m.id]) === key)) continue;
    sent.delete(key);
    say({ method: 'serverRequest/resolved', params: { threadId: request.params.threadId, requestId: request.id } });
  }
  for (const request of state.requests) {
    if (!joined.has(request.params.threadId) && !state.broadcastForeign) continue;
    const key = JSON.stringify([request.params.threadId, request.id]);
    if (sent.has(key)) continue;
    sent.set(key, request);
    if (request.method === 'item/fileChange/requestApproval') say({
      method: 'item/started', params: { threadId: request.params.threadId,
        item: { id: request.params.itemId, type: 'fileChange', changes: [{ path: '/srv/app/example.ts', kind: 'update' }] } },
    });
    say(request);
    if (state.duplicate) say(request);
  }
  for (const notification of state.notifications || []) {
    if (!joined.has(notification.params.threadId) && !state.broadcastForeign) continue;
    const key = JSON.stringify(notification);
    if (notifications.has(key)) continue;
    notifications.set(key, notification);
    say(notification);
    if (state.duplicate) say(notification);
    trace({ method: 'fixture/sent', params: notification });
  }
}
wss.on('connection', (ws) => {
client = ws;
ws.on('message', (data) => {
  const line = data.toString();
  const m = JSON.parse(line);
  trace(m);
  if (m.method === undefined) {
    const state = read();
    state.requests = state.requests.filter((r) => r.id !== m.id);
    fs.writeFileSync(statePath + '.reply', JSON.stringify(state));
    fs.renameSync(statePath + '.reply', statePath);
    fs.appendFileSync(process.env.NATIVE_REPLIES, line + '\\n');
    flush();
  } else if (m.method === 'initialize') {
    if (!read().stall) say({ id: m.id, result: {} });
  } else if (m.method === 'thread/loaded/list') {
    const state = read();
    if (state.unsupported) return say({ id: m.id, error: { code: -32601, message: 'not supported' } });
    const start = Number(m.params.cursor || 0);
    const size = state.pageSize || 100;
    const data = state.loaded.slice(start, start + size);
    say({ id: m.id, result: { data, nextCursor: start + size < state.loaded.length ? String(start + size) : null } });
  } else if (m.method === 'thread/resume') {
    const state = read();
    if ((state.archived || []).includes(m.params.threadId)) return say({ id: m.id, error: { code: -32600, message: 'thread archived' } });
    if (!state.loaded.includes(m.params.threadId)) {
      // A stored thread loads on resume, as the shared server does once its terminal has gone.
      if (!(state.stored || []).includes(m.params.threadId)) return say({ id: m.id, error: { code: -32600, message: 'thread unloaded' } });
      state.loaded = [...state.loaded, m.params.threadId];
      state.loadedByResume = [...(state.loadedByResume || []), m.params.threadId];
      write(state);
    }
    joined.add(m.params.threadId);
    // Joining replays pending requests even if a foreign broadcast delivered
    // them before this client subscribed.
    for (const [key, request] of sent) if (request.params.threadId === m.params.threadId) sent.delete(key);
    for (const [key, notification] of notifications) if (notification.params.threadId === m.params.threadId) notifications.delete(key);
    flush(); // Replay before the join response: the observer must already be ready.
    say({ id: m.id, result: { thread: { id: m.params.threadId }, model: 'native-model', reasoningEffort: 'high' } });
  } else if (m.method === 'thread/unsubscribe') {
    joined.delete(m.params.threadId);
    say({ id: m.id, result: {} });
  } else if (m.method === 'thread/turns/list') {
    say({ id: m.id, result: { data: read().turns?.[m.params.threadId] || [], nextCursor: null } });
  } else if (m.method === 'thread/unarchive') {
    const state = read();
    if (!(state.archived || []).includes(m.params.threadId)) return say({ id: m.id, error: { code: -32600, message: 'not archived' } });
    state.archived = state.archived.filter((id) => id !== m.params.threadId);
    state.stored = [...(state.stored || []), m.params.threadId];
    write(state);
    say({ id: m.id, result: { thread: { id: m.params.threadId, status: { type: 'notLoaded' } } } });
  } else if (m.method === 'turn/start') {
    const state = read();
    const threadId = m.params.threadId;
    if (!joined.has(threadId)) return say({ id: m.id, error: { code: -32600, message: 'not joined' } });
    if (state.rejectTurnStart) return say({ id: m.id, error: { code: -32600, message: 'turn rejected' } });
    const clientId = m.params.clientUserMessageId;
    const message = (turnId) => ({ method: 'item/started', params: { threadId, turnId, item: { type: 'userMessage', id: 'msg-' + clientId, clientId } } });
    // Measured on the 0.171 server: a Turn in progress takes the input as a steer.
    const active = (state.turns[threadId] || []).find((turn) => turn.status === 'inProgress');
    if (active) {
      state.steered = [...(state.steered || []), { threadId, turnId: active.id, clientId: clientId ?? null }];
      if (clientId) state.notifications = [...(state.notifications || []), message(active.id)];
      write(state);
      return say({ id: m.id, result: { turn: { id: active.id, status: 'inProgress' } } });
    }
    const id = state.nextTurnId || 'executing-turn';
    state.started = [...(state.started || []), { threadId, turnId: id, clientId: clientId ?? null, params: m.params }];
    state.turns[threadId] = [{ id, status: 'inProgress', items: [] }];
    if (!state.dropTurnStart) state.notifications = [
      { method: 'turn/started', params: { threadId, turn: { id, status: 'inProgress' } } },
      ...(clientId ? [message(id)] : []),
    ];
    write(state);
    if (state.dropTurnStart) return;
    // Measured: the answer comes before the turn/started notification.
    say({ id: m.id, result: { turn: { id, status: 'inProgress' } } });
    flush();
  } else if (m.method === 'turn/interrupt' || m.method === 'thread/archive') {
    const state = read();
    if (state.disconnectOnControl) process.exit(0);
    if (state.rejectControls) return say({ id: m.id, error: { code: -32600, message: 'control rejected' } });
    const threadId = m.params.threadId;
    if (!joined.has(threadId)) return say({ id: m.id, error: { code: -32600, message: 'not joined' } });
    state.requests = state.requests.filter((r) => r.params.threadId !== threadId);
    if (m.method === 'turn/interrupt') {
      const turn = state.turns[threadId].find((turn) => turn.id === m.params.turnId && turn.status === 'inProgress');
      if (!turn) return say({ id: m.id, error: { code: -32600, message: 'no such active Turn' } });
      turn.status = 'interrupted';
      state.notifications = [...(state.notifications || []), { method: 'turn/completed', params: {
        threadId, turn: { id: turn.id, status: 'interrupted', items: [], error: null },
      } }];
    } else {
      state.loaded = state.loaded.filter((id) => id !== threadId);
      state.archived = [...(state.archived || []), threadId];
      state.notifications = [...(state.notifications || []), { method: 'thread/closed', params: { threadId } }];
    }
    fs.writeFileSync(statePath + '.control', JSON.stringify(state));
    fs.renameSync(statePath + '.control', statePath);
    say({ id: m.id, result: {} });
    flush();
  } else if (m.id !== undefined) {
    say({ id: m.id, error: { code: -32601, message: 'unexpected method' } });
  }
});
});
setInterval(flush, 10);
process.on('SIGTERM', () => { trace({ stopped: process.pid }); process.exit(0); });
`;

interface NativeState {
  loaded: string[];
  requests: JsonRpcMessage[];
  notifications?: JsonRpcMessage[];
  disconnect?: boolean;
  duplicate?: boolean;
  broadcastForeign?: boolean;
  pageSize?: number;
  stall?: boolean;
  unsupported?: boolean;
  handshakeStall?: boolean;
  rejectControls?: boolean;
  disconnectOnControl?: boolean;
  turns?: Record<string, Array<{ id: string; status: string; items?: unknown[] }>>;
  /** Threads the server keeps on disk without having them loaded. */
  stored?: string[];
  archived?: string[];
  loadedByResume?: string[];
  rejectTurnStart?: boolean;
  /** Takes a turn/start and never says so: no answer, no notification. */
  dropTurnStart?: boolean;
  nextTurnId?: string;
  started?: Array<{ threadId: string; turnId: string; clientId: string | null; params: Record<string, unknown> }>;
  steered?: Array<{ threadId: string; turnId: string; clientId: string | null }>;
}

function jsonLines(path: string): JsonRpcMessage[] {
  try { return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
}

function nativeFixture() {
  const home = mkdtempSync(join(tmpdir(), 'native-questions-'));
  const bin = join(home, 'codex.cjs');
  const statePath = join(home, 'state.json');
  const trace = join(home, 'trace.jsonl');
  const replies = join(home, 'replies.jsonl');
  const socketPath = join(home, 'native.sock');
  writeFileSync(bin, PROXY, { mode: 0o755 });
  writeFileSync(socketPath, 'fixture socket marker');
  let state: NativeState = {
    loaded: ['native-thread'], requests: [], duplicate: true,
    turns: { 'native-thread': [{ id: 'turn-1', status: 'inProgress' }] },
  };
  function update(patch: Partial<NativeState>) {
    // The proxy writes what it records here too; keep that.
    try { state = JSON.parse(readFileSync(statePath, 'utf8')) as NativeState; } catch {}
    state = { ...state, ...patch };
    writeFileSync(statePath + '.next', JSON.stringify(state));
    renameSync(statePath + '.next', statePath);
  }
  update({});
  return {
    home, bin, socketPath, update, state: () => JSON.parse(readFileSync(statePath, 'utf8')) as NativeState,
    env: { NATIVE_STATE: statePath, NATIVE_TRACE: trace, NATIVE_REPLIES: replies,
      NATIVE_WS_MODULE: fileURLToPath(new URL('../../agent-codex/node_modules/ws/index.js', import.meta.url)) },
    trace: () => jsonLines(trace), replies: () => jsonLines(replies),
  };
}

const question = (id = 900, threadId = 'native-thread', count = 1): JsonRpcMessage => ({
  id, method: 'item/tool/requestUserInput',
  params: {
    threadId, turnId: 'turn-1', itemId: `call-${id}`, questions: Array.from({ length: count }, (_, at) => ({
      id: `question-${at}`, header: `Choice ${at + 1}`, question: `Which option for ${at + 1}?`, isOther: true, isSecret: false,
      options: [{ label: `Red ${at + 1}`, description: 'First option' }, { label: `Blue ${at + 1}`, description: 'Second option' }],
    })),
  },
});

const permission = (id = 910, method = 'item/commandExecution/requestApproval'): JsonRpcMessage => ({
  id, method, params: {
    threadId: 'native-thread', turnId: 'turn-1', itemId: `call-${id}`,
    command: 'pwd', reason: 'Read the working directory', availableDecisions: ['accept', 'acceptForSession', 'decline'],
  },
});

async function waitFor<T>(probe: () => T | undefined, what: string, timeout = 4_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function harness(t: TestContext, native = nativeFixture(), home = mkdtempSync(join(tmpdir(), 'questions-daemon-')), stopHookGraceMs = 60,
  options: { durable?: boolean; journal?: boolean; rpcTimeoutMs?: number } = {}) {
  const config = validateConfig({
    socketPath: join(home, 'daemon.sock'), databasePath: join(home, 'boss.db'), auditLogPath: join(home, 'audit.log'),
    projects: [{ name: 'app', cwd: '/srv/app', agent: 'codex' }], connector: { kind: 'feishu' },
  }, {});
  const { daemon: daemonSide, upstream } = createLinkPair();
  const events: ControlEvent[] = [];
  const hubState = new HubState();
  upstream.onMessage((event) => { events.push(event); hubState.apply('fixture', event); });
  // Messages are journaled in the Daemon's own store, as the Runtime wires it (ADR-0025).
  let deliveries: ReturnType<Daemon['keyValueStore']> | null = null;
  const journal = options.journal ? {
    get: (key: string) => deliveries!.get(key), set: (key: string, value: string) => deliveries!.set(key, value), delete: (key: string) => deliveries!.delete(key),
  } : undefined;
  const observer = new CodexTerminalRequests({
    bin: native.bin, socketPath: native.socketPath, env: native.env, pollMs: 50, rpcTimeoutMs: options.rpcTimeoutMs ?? 2_000, stopHookGraceMs,
    ...(journal ? { journal } : {}),
  });
  const daemon = new Daemon({
    config, logger: silentLogger, link: daemonSide, modes: AGENT_MODES, hookCommand: 'unused', tickMs: 60_000, durable: options.durable ?? false,
    createAdapter: () => { throw new Error('must not spawn a terminal agent'); }, terminalRequestObservers: [observer],
  });
  deliveries = daemon.keyValueStore('codex_deliveries');
  const cards: unknown[] = [];
  const updates: unknown[] = [];
  const api: FeishuApi = {
    async sendCard(_openId, card) { cards.push(card); return { messageId: `om_${cards.length}` }; },
    async updateCard(_messageId, card) { updates.push(card); },
    async sendFile() {}, async botName() { return 'fixture'; },
  };
  let gateway!: GatewayHandlers;
  const connector = new FeishuConnector({
    link: upstream, store: daemon.keyValueStore('feishu'), logger: silentLogger, api,
    config: {
      appId: 'cli_fixture', appSecret: 'fixture', appSecretPath: null, operatorOpenId: 'ou_operator', domain: 'feishu', apiBaseUrl: null,
      bootstrapWindowMs: 60_000, documentThresholdChars: 8_000, minSendIntervalMs: 1, nodeName: 'fixture', defaultProject: null,
    },
    createGateway(handlers) { gateway = handlers; return { async start() {}, async stop() {} }; },
  });
  await daemon.start();
  await connector.start();
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    await daemon.stop();
    await connector.stop();
  }
  t.after(stop);
  async function hook(kind: string, agentSessionId = 'native-thread', agent: string | null = 'codex', fields: Record<string, unknown> = {}) {
    const socket = createConnection(config.socketPath);
    await once(socket, 'connect');
    socket.write(JSON.stringify({
      v: 1, owner: 'boss', kind, pid: process.pid, ppid: process.pid, agent_session_id: agentSessionId,
      cwd: '/srv/app', transcript_path: null, source: 'startup', turns: true, ...(agent ? { agent } : {}), reason: 'ended',
      ...fields,
    }) + '\n');
    await once(socket, 'data');
    socket.destroy();
  }
  const requested = () => events.filter((e): e is ApprovalRequestedEvent => e.type === 'approval.requested');
  function permissionHook(agent = 'codex', toolName = 'Bash', toolInput: Record<string, unknown> = { command: 'pwd' }) {
    const child = spawn(process.execPath, [
      fileURLToPath(new URL('../../hook/dist/main.js', import.meta.url)), `--agent=${agent}`,
      `--socket=${config.socketPath}`, `--audit=${join(home, 'hook-audit.log')}`,
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.resume();
    const finished = once(child, 'close').then(([code]) => {
      assert.equal(code, 0);
      return stdout;
    });
    child.stdin.end(JSON.stringify({
      hook_event_name: 'PermissionRequest', session_id: 'native-thread', cwd: '/srv/app',
      tool_name: toolName, tool_input: toolInput,
    }));
    return finished;
  }
  return {
    native, home, observer, daemon, cards, updates, events, hubState, requested, hook, stop, permissionHook,
    send: (message: Parameters<typeof command>[0]) => upstream.send(command(message)),
    tap: (id: string, qi = 0, choice: number | string = 1, openId = 'ou_operator') =>
      gateway.onCardAction({ openId, messageId: 'om_1', value: { t: 'q', id, qi, c: choice } }),
    type: (text: string) => gateway.onMessage({ openId: 'ou_operator', text, messageId: `text_${Math.random()}` }),
    nextCard: (index = 0) => waitFor(() => requested()[index], 'the forwarded question'),
  };
}

describe('native Codex completed plans on the Hub', () => {
  const plan = '# Delivery plan\n\n1. Keep the original request.\n2. Verify the completed result.';
  const item = (turnId: string, text = plan, threadId = 'native-thread'): JsonRpcMessage => ({
    method: 'item/completed', params: { threadId, turnId, item: { type: 'plan', id: `plan-${turnId}`, text } },
  });
  const completed = (turnId: string, status = 'completed', threadId = 'native-thread'): JsonRpcMessage => ({
    method: 'turn/completed', params: { threadId, turn: { id: turnId, status, items: [], error: null } },
  });
  const settlements = (h: Awaited<ReturnType<typeof harness>>) => h.events.filter((event) => event.type === 'session.settled');

  it('notifies once with the final plan when no Stop hook fires, without forwarding progress or starting implementation', async (t) => {
    const h = await harness(t);
    await h.hook('hook.turn.started', 'native-thread', 'codex', { agent_turn_id: 'plan-turn' });
    h.native.update({ notifications: [
      { method: 'turn/plan/updated', params: { threadId: 'native-thread', turnId: 'plan-turn', plan: [{ step: 'Investigating', status: 'inProgress' }] } },
      { method: 'item/started', params: { threadId: 'native-thread', turnId: 'plan-turn', item: { type: 'plan', id: 'plan-plan-turn', text: '' } } },
      { method: 'item/plan/delta', params: { threadId: 'native-thread', turnId: 'plan-turn', itemId: 'plan-plan-turn', delta: 'An unfinished draft' } },
      item('plan-turn'),
    ] });
    await waitFor(() => h.native.trace().find((message) => message.method === 'fixture/sent' &&
      (message.params as JsonRpcMessage).method === 'item/completed'), 'the completed plan item');
    assert.equal(settlements(h).length, 0, 'a plan item alone does not complete its Turn');
    h.native.update({ notifications: [completed('plan-turn')] });
    const settled = await waitFor(() => settlements(h)[0], 'the plan completion notification');
    assert.equal(settled.summary, plan, 'use the completed text, never concatenated draft deltas');
    await waitFor(() => h.cards.find((card) => JSON.stringify(card).includes('Delivery plan')), 'the completion card');
    assert.equal(h.hubState.sessions('fixture')[0]?.last_turn?.text, plan);
    assert.equal(h.hubState.sessions('fixture')[0]?.state, 'parked');
    assert.equal(h.hubState.sessions('fixture')[0]?.runtime_state, 'settled');
    assert.equal(h.hubState.sessions('fixture')[0]?.unread_result, settled.result_id);
    assert.equal(h.cards.filter((card) => JSON.stringify(card).includes('Delivery plan')).length, 1);
    assert.equal(settlements(h).length, 1, 'duplicate native events do not notify twice');
    assert.equal(h.native.trace().some((message) => /^(turn\/|thread\/start)/.test(message.method ?? '')), false);
    assert.deepEqual(h.native.replies(), [], 'completion never answers a question or accepts implementation');
  });

  it('does not repeat a native plan notification when its Stop hook also arrives', async (t) => {
    const h = await harness(t);
    await h.hook('hook.turn.started', 'native-thread', 'codex', { agent_turn_id: 'plan-turn' });
    h.native.update({ notifications: [item('plan-turn'), completed('plan-turn')] });
    const first = await waitFor(() => settlements(h)[0], 'the completed plan');
    await h.hook('hook.session.settled', 'native-thread', 'codex', { agent_turn_id: 'plan-turn', last_message: plan });
    await h.hook('hook.session.settled', 'native-thread', 'codex', { last_message: plan });
    assert.deepEqual(settlements(h), [first], 'new and older Stop hooks must not repeat an observed completion');

    await h.hook('hook.turn.started', 'native-thread', 'codex', { agent_turn_id: 'next-turn' });
    h.native.update({ notifications: [item('next-turn'), completed('next-turn')] });
    await waitFor(() => settlements(h)[1], 'the next plan, even when its text is unchanged');
    assert.equal(settlements(h).length, 2);
  });

  it('keeps Stop-first and replayed native completions to one notification across reconnects', async (t) => {
    const h = await harness(t);
    await h.hook('hook.turn.started', 'native-thread', 'codex', { agent_turn_id: 'plan-turn' });
    await h.hook('hook.session.settled', 'native-thread', 'codex', { agent_turn_id: 'plan-turn', last_message: plan });
    await waitFor(() => settlements(h)[0], 'the Stop notification');
    h.native.update({ notifications: [item('plan-turn'), completed('plan-turn')] });
    await waitFor(() => h.native.trace().find((message) => message.method === 'fixture/sent' &&
      (message.params as JsonRpcMessage).method === 'turn/completed'), 'the native completion');
    h.native.update({ disconnect: true });
    await waitFor(() => h.native.trace().some((message) => 'disconnected' in message) ? true : undefined, 'the old proxy closing');
    h.native.update({ disconnect: false });
    await waitFor(() => h.native.trace().filter((message) => message.method === 'fixture/sent' &&
      (message.params as JsonRpcMessage).method === 'turn/completed').length >= 2 ? true : undefined, 'the replayed completion');
    assert.equal(settlements(h).length, 1);
  });

  it('reads a completed plan from the Turn snapshot and remembers it across a Daemon restart', async (t) => {
    const h = await harness(t);
    await h.hook('hook.turn.started', 'native-thread', 'codex', { agent_turn_id: 'plan-turn' });
    const snapshot: JsonRpcMessage = {
      method: 'turn/completed', params: { threadId: 'native-thread', turn: {
        id: 'plan-turn', status: 'completed', items: [{ type: 'plan', id: 'plan', text: plan }],
      } },
    };
    h.native.update({ notifications: [snapshot] });
    assert.equal((await waitFor(() => settlements(h)[0], 'the snapshot plan')).summary, plan);
    await h.stop();
    const resumed = await harness(t, h.native, h.home);
    await waitFor(() => h.native.trace().filter((message) => message.method === 'fixture/sent' &&
      (message.params as JsonRpcMessage).method === 'turn/completed').length >= 2 ? true : undefined, 'the replay after restart');
    assert.equal(settlements(resumed).length, 0, 'an already recorded Turn is not announced again');
    h.native.update({ notifications: [
      { method: 'turn/started', params: { threadId: 'native-thread', turn: { id: 'next-turn', status: 'inProgress' } } },
      item('next-turn'), completed('next-turn'),
    ] });
    assert.equal((await waitFor(() => settlements(resumed)[0], 'the next native planning Turn')).summary, plan);
    assert.equal(settlements(resumed).length, 1);
  });

  it('ignores foreign, unfinished, interrupted and failed plans', async (t) => {
    const h = await harness(t);
    await h.hook('hook.turn.started');
    await waitFor(() => h.native.trace().find((message) => message.method === 'thread/resume'), 'the watched native subscription');
    h.native.update({ broadcastForeign: true, notifications: [
      item('private-turn', plan, 'private-thread'), completed('private-turn', 'completed', 'private-thread'),
      item('interrupted-turn'), completed('interrupted-turn', 'interrupted'),
      item('failed-turn'), completed('failed-turn', 'failed'),
      item('unfinished-turn'), completed('different-turn'),
      item('empty-turn', '   '), completed('empty-turn'),
    ] });
    await waitFor(() => h.native.trace().find((message) => message.method === 'fixture/sent' &&
      ((message.params as JsonRpcMessage).params as { turn?: { id?: string } }).turn?.id === 'empty-turn'), 'the ignored completions');
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(settlements(h).length, 1, 'the interrupted Turn is reported without forwarding its unfinished plan');
    assert.equal(settlements(h)[0]?.outcome, 'interrupted');
    assert.equal(settlements(h)[0]?.summary, null);
    assert.equal(h.events.some((event) => event.type === 'plan.ready'), false);
    assert.equal(h.cards.some((card) => JSON.stringify(card).includes('Delivery plan')), false, 'no unfinished or failed plan is forwarded');
    assert.deepEqual(h.native.replies(), []);
  });
});

describe('native Codex Turns that end without a Stop hook', () => {
  const said = (turnId: string, text: string, phase = 'final_answer'): JsonRpcMessage => ({
    method: 'item/completed', params: { threadId: 'native-thread', turnId, item: { type: 'agentMessage', id: `message-${turnId}-${phase}`, text, phase } },
  });
  const completed = (turnId: string, status = 'completed'): JsonRpcMessage => ({
    method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: turnId, status, items: [], error: null } },
  });
  const settlements = (h: Awaited<ReturnType<typeof harness>>) => h.events.filter((event) => event.type === 'session.settled');
  const sent = (h: Awaited<ReturnType<typeof harness>>, turnId: string) => waitFor(() => h.native.trace().find((message) => message.method === 'fixture/sent' &&
    (message.params as JsonRpcMessage).method === 'turn/completed' &&
    ((message.params as JsonRpcMessage).params as { turn: { id: string } }).turn.id === turnId), `the native completion of ${turnId}`);
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('reports an ordinary and a failed Turn once each, with the closing answer', async (t) => {
    const h = await harness(t);
    await h.hook('hook.turn.started', 'native-thread', 'codex', { agent_turn_id: 'turn-1' });
    h.native.update({ notifications: [said('turn-1', 'Looking into it.', 'commentary'), said('turn-1', 'All done.'), said('turn-1', 'An aside.', 'commentary'), completed('turn-1')] });
    const first = await waitFor(() => settlements(h)[0], 'the completion no hook reported');
    assert.equal(first.summary, 'All done.');
    assert.equal(first.completion, true);
    assert.equal(first.outcome, undefined);
    assert.equal(h.hubState.sessions('fixture')[0]?.state, 'parked');
    assert.equal(h.hubState.sessions('fixture')[0]?.runtime_state, 'settled');
    assert.equal(h.hubState.sessions('fixture')[0]?.unread_result, first.result_id);
    assert.equal(h.hubState.sessions('fixture')[0]?.last_turn?.text, 'All done.');

    await h.hook('hook.session.settled', 'native-thread', 'codex', { agent_turn_id: 'turn-1', last_message: 'All done.' });
    assert.deepEqual(settlements(h), [first], 'a Stop hook that arrives late does not say it again');

    await h.hook('hook.turn.started', 'native-thread', 'codex', { agent_turn_id: 'turn-2' });
    assert.equal(h.hubState.sessions('fixture')[0]?.state, 'working');
    h.native.update({ notifications: [completed('turn-2', 'failed')] });
    const second = await waitFor(() => settlements(h)[1], 'the failed Turn');
    assert.equal(second.outcome, 'failed');
    assert.equal(second.summary, null);
    await pause(200);
    assert.equal(settlements(h).length, 2, 'duplicate native events do not notify twice');
    assert.equal(h.native.trace().some((message) => /^(turn\/start|turn\/interrupt|thread\/start|thread\/archive)/.test(message.method ?? '')), false);
  });

  it('lets the Stop hook speak first, and stays silent afterwards', async (t) => {
    const h = await harness(t, undefined, undefined, 400);
    await h.hook('hook.turn.started', 'native-thread', 'codex', { agent_turn_id: 'turn-1' });
    h.native.update({ notifications: [said('turn-1', 'The native copy.'), completed('turn-1')] });
    await sent(h, 'turn-1');
    assert.equal(settlements(h).length, 0, 'the hook is given time to arrive');
    await h.hook('hook.session.settled', 'native-thread', 'codex', { agent_turn_id: 'turn-1', last_message: 'The words of the hook.' });
    const first = await waitFor(() => settlements(h)[0], 'the Stop hook');
    assert.equal(first.summary, 'The words of the hook.');
    await pause(700);
    assert.deepEqual(settlements(h), [first]);
  });

  it('settles a Session whose Turn ended unseen when it is joined, without a notification', async (t) => {
    const native = nativeFixture();
    native.update({ turns: { 'native-thread': [{ id: 'old-turn', status: 'completed', items: [{ type: 'agentMessage', id: 'old', text: 'Said days ago.', phase: 'final_answer' }] }] } });
    const h = await harness(t, native);
    // Hooks installed without Turn signals register a Session as working.
    await h.hook('hook.session.started', 'native-thread', 'codex', { turns: false });
    assert.equal(h.hubState.sessions('fixture')[0]?.state, 'working');
    const rest = await waitFor(() => settlements(h)[0], 'the state correction');
    assert.equal(rest.completion, false);
    assert.equal(rest.summary, null);
    assert.equal(h.hubState.sessions('fixture')[0]?.state, 'settled');
    assert.equal(h.hubState.sessions('fixture')[0]?.last_turn ?? null, null, 'an unobserved result is not invented');
    assert.deepEqual(h.cards.filter((card) => !JSON.stringify(card).includes('is up on fixture')), [], 'nothing but the bot greeting is sent to the phone');

    h.native.update({ disconnect: true });
    await waitFor(() => h.native.trace().some((message) => 'disconnected' in message) ? true : undefined, 'the old proxy closing');
    h.native.update({ disconnect: false });
    await waitFor(() => h.native.trace().filter((message) => message.method === 'thread/resume').length >= 2 ? true : undefined, 'the second join');
    await pause(200);
    assert.equal(settlements(h).length, 1, 'a Session already at rest is left alone');
    assert.equal(h.events.some((event) => event.type === 'session.exited'), false);
  });

  it('settles a working Session on Stop when its native Turn has already ended', async (t) => {
    const h = await harness(t);
    await h.hook('hook.turn.started', 'native-thread', 'codex', { agent_turn_id: 'turn-1' });
    await waitFor(() => h.observer.sessionControl.controls('native-thread').interrupt || undefined, 'the verified native control path');
    const session = h.hubState.sessions('fixture')[0]!;
    assert.equal(session.state, 'working');
    // The Turn ends with neither a hook nor a notification reaching the Node.
    h.native.update({ turns: { 'native-thread': [{ id: 'turn-1', status: 'completed', items: [] }] } });
    h.send({ type: 'turn.interrupt', session_id: session.session_id, decided_by: 'test' });
    const notice = await waitFor(() => h.events.find((event) => event.type === 'notice' && event.key === 'notice.nothingRunning'), 'the nothing-running notice');
    assert.equal(notice.type === 'notice' && notice.session_id, session.session_id);
    assert.equal(h.hubState.session('fixture', session.session_id)?.state, 'settled');
    assert.deepEqual(settlements(h).map((event) => event.completion), [false]);
    assert.equal(h.native.trace().some((message) => message.method === 'turn/interrupt' || message.method === 'thread/archive'), false);
    assert.equal(h.events.some((event) => event.type === 'session.exited'), false);
  });
});

describe('native Codex plan decisions', () => {
  for (const action of ['execute', 'revise'] as const) {
    it(`delivers ${action} once to the same native thread with inherited settings`, async (t) => {
      const h = await harness(t);
      h.native.update({ turns: { 'native-thread': [{ id: 'plan-turn', status: 'completed', items: [{ type: 'plan', id: 'plan', text: '# Native plan' }] }] } });
      await h.hook('hook.session.started');
      const ready = await waitFor(() => h.events.find((e) => e.type === 'plan.ready'), 'the recovered native plan');
      if (ready.type !== 'plan.ready') return assert.fail('missing plan');
      assert.equal(h.native.trace().some((m) => m.method === 'turn/start'), false);
      if (action === 'revise') {
        h.send({ type: 'plan.respond', session_id: ready.session_id, plan_id: ready.plan.plan_id, action: 'continue_planning', decided_by: 'web', request_id: 'continue' });
        await waitFor(() => h.events.find((e) => e.type === 'plan.updated' && e.plan.state === 'editing'), 'the shared editing state');
        assert.equal(h.native.trace().some((m) => m.method === 'turn/start'), false);
      }
      const response = { type: 'plan.respond' as const, session_id: ready.session_id, plan_id: ready.plan.plan_id, action, text: 'Refine step two', decided_by: 'phone', request_id: 'first' };
      h.send(response);
      await waitFor(() => h.events.find((e) => e.type === 'plan.resolved' && e.request_id === 'first'), 'the confirmed response');
      const starts = () => h.native.trace().filter((m) => m.method === 'turn/start');
      assert.equal(starts().length, 1);
      const params = starts()[0]!.params as any;
      assert.equal(params.threadId, 'native-thread');
      assert.deepEqual(params.collaborationMode, { mode: action === 'execute' ? 'default' : 'plan', settings: { model: 'native-model', reasoning_effort: 'high', developer_instructions: null } });
      assert.equal('approvalPolicy' in params, false);
      assert.equal('sandboxPolicy' in params, false);
      h.send({ ...response, request_id: 'retry' });
      await waitFor(() => h.events.find((e) => e.type === 'plan.resolved' && e.request_id === 'retry'), 'the duplicate response');
      assert.equal(starts().length, 1);
    });
  }
});

describe('native Codex terminal lifecycle controls', () => {
  const ready = (h: Awaited<ReturnType<typeof harness>>) =>
    waitFor(() => h.observer.sessionControl.controls('native-thread').kill || undefined, 'the verified native control path');

  it('stops the current native Turn, retires its card, and keeps the Session for the next Turn', async (t) => {
    const h = await harness(t);
    await h.hook('hook.turn.started', 'native-thread', 'codex', { agent_turn_id: 'turn-1' });
    h.native.update({ requests: [question()] });
    const card = await h.nextCard();
    await ready(h);
    assert.deepEqual(h.hubState.session('fixture', card.session_id)?.controls, { interrupt: true, kill: true, prompt: false });
    h.send({ type: 'turn.interrupt', session_id: card.session_id, decided_by: 'test' });
    const settled = await waitFor(() => h.events.find((e) => e.type === 'session.settled' && e.outcome === 'interrupted'), 'the native interrupted outcome');
    assert.equal(settled.type === 'session.settled' && settled.summary, null);
    assert.equal(h.hubState.session('fixture', card.session_id)?.state, 'parked');
    assert.equal(h.hubState.session('fixture', card.session_id)?.runtime_state, 'settled');
    assert.ok(h.hubState.session('fixture', card.session_id)?.unread_result);
    const retired = h.events.find((e) => e.type === 'approval.decided' && e.approval_id === card.approval_id);
    assert.equal(retired?.type === 'approval.decided' && retired.reason, 'interrupted');
    assert.deepEqual(h.native.trace().find((m) => m.method === 'turn/interrupt')?.params, { threadId: 'native-thread', turnId: 'turn-1' });
    assert.deepEqual(h.native.replies(), [], 'stopping does not answer an approval for the Operator');
    assert.equal(h.events.some((e) => e.type === 'session.exited'), false);

    await h.hook('hook.turn.started', 'native-thread', 'codex', { agent_turn_id: 'turn-2' });
    h.native.update({ requests: [], notifications: [], turns: { 'native-thread': [{ id: 'turn-2', status: 'inProgress' }] } });
    h.send({ type: 'turn.interrupt', session_id: card.session_id, decided_by: 'test' });
    await waitFor(() => h.native.trace().find((m) => m.method === 'turn/interrupt' && (m.params as { turnId: string }).turnId === 'turn-2'), 'the next Turn on the same connection');
    assert.equal(h.native.trace().some((m) => m.method === 'thread/start' || m.method === 'turn/start'), false);
  });

  it('closes only the selected native conversation and keeps another Session and the shared proxy alive', async (t) => {
    const h = await harness(t);
    h.native.update({ loaded: ['native-thread', 'other-thread'], requests: [question()] });
    await h.hook('hook.turn.started', 'other-thread', 'codex');
    await h.hook('hook.turn.started');
    const card = await h.nextCard();
    await ready(h);
    await waitFor(() => h.observer.sessionControl.controls('other-thread').kill || undefined, 'the other subscription');
    h.send({ type: 'session.kill', session_id: card.session_id });
    const exited = await waitFor(() => h.events.find((e) => e.type === 'session.exited' && e.session_id === card.session_id), 'the native Session closing');
    assert.equal(exited.type === 'session.exited' && exited.reason, 'killed');
    const retired = h.events.find((e) => e.type === 'approval.decided' && e.approval_id === card.approval_id);
    assert.equal(retired?.type === 'approval.decided' && retired.reason, 'session_killed');
    assert.deepEqual(h.native.trace().filter((m) => m.method === 'thread/archive').map((m) => m.params), [{ threadId: 'native-thread' }]);
    assert.equal(h.hubState.sessions('fixture').find((s) => s.agent_session_id === 'other-thread')?.state, 'working');
    assert.deepEqual(h.observer.sessionControl.controls('other-thread'), { interrupt: true, kill: true });
    assert.equal(h.native.trace().some((m) => 'stopped' in m), false);
    assert.deepEqual(h.native.replies(), []);
  });

  it('preserves pending cards and the Session on native control failures, then permits retry', async (t) => {
    const h = await harness(t);
    await h.hook('hook.turn.started');
    h.native.update({ requests: [question()], rejectControls: true });
    const card = await h.nextCard();
    await ready(h);
    const failures = () => h.events.filter((e) => e.type === 'notice' && e.key === 'notice.terminalControlFailed');
    h.send({ type: 'turn.interrupt', session_id: card.session_id, decided_by: 'test' });
    await waitFor(() => failures()[0], 'the refused interrupt');
    h.send({ type: 'session.kill', session_id: card.session_id });
    await waitFor(() => failures()[1], 'the refused close');
    assert.equal(h.hubState.approvals('fixture').some((a) => a.approval_id === card.approval_id), true);
    assert.equal(h.hubState.session('fixture', card.session_id)?.state, 'parked');
    assert.equal(h.events.some((e) => e.type === 'approval.decided' || e.type === 'session.exited'), false);
    h.native.update({ rejectControls: false });
    h.send({ type: 'session.kill', session_id: card.session_id });
    await waitFor(() => h.events.find((e) => e.type === 'session.exited' && e.reason === 'killed'), 'a successful retry');
  });

  it('honours Kill sent while Stop is still in flight', async (t) => {
    const h = await harness(t);
    await h.hook('hook.turn.started');
    h.native.update({ requests: [question()] });
    const card = await h.nextCard();
    await ready(h);
    h.send({ type: 'turn.interrupt', session_id: card.session_id, decided_by: 'test' });
    h.send({ type: 'session.kill', session_id: card.session_id });
    await waitFor(() => h.events.find((e) => e.type === 'session.exited' && e.reason === 'killed'), 'the queued Kill');
    assert.deepEqual(h.native.trace().filter((m) => m.method === 'turn/interrupt' || m.method === 'thread/archive').map((m) => m.method),
      ['turn/interrupt', 'thread/archive']);
  });

  it('does not report a successful control when the connection drops before acknowledgement', async (t) => {
    const h = await harness(t);
    await h.hook('hook.turn.started');
    h.native.update({ requests: [question()], disconnectOnControl: true });
    const card = await h.nextCard();
    await ready(h);
    h.send({ type: 'session.kill', session_id: card.session_id });
    await waitFor(() => h.events.find((e) => e.type === 'notice' && e.key === 'notice.terminalControlFailed'), 'the unconfirmed control');
    const retired = h.events.find((e) => e.type === 'approval.decided' && e.approval_id === card.approval_id);
    assert.equal(retired?.type === 'approval.decided' && retired.reason, 'hook_lost', 'a lost connection is not a confirmed Kill');
    assert.equal(h.events.some((e) => e.type === 'session.exited'), false);
    h.native.update({ disconnectOnControl: false });
    await h.nextCard(1);
    assert.equal(h.hubState.session('fixture', card.session_id)?.state, 'parked');
  });

  it('never controls an unregistered or disconnected native thread', async (t) => {
    const h = await harness(t);
    assert.deepEqual(h.observer.sessionControl.controls('native-thread'), { interrupt: false, kill: false });
    assert.equal(await h.observer.sessionControl.interrupt('native-thread'), false);
    assert.equal(await h.observer.sessionControl.kill('native-thread'), false);
    await h.hook('hook.turn.started');
    await waitFor(() => h.observer.sessionControl.controls('native-thread').kill || undefined, 'the verified control path');
    assert.equal(await h.observer.sessionControl.kill('private-thread'), false);
    h.native.update({ disconnect: true });
    await waitFor(() => h.events.find((e) => e.type === 'session.controls' && !e.controls.kill), 'the lost control path');
    assert.deepEqual(h.observer.sessionControl.controls('native-thread'), { interrupt: false, kill: false });
    assert.equal(await h.observer.sessionControl.interrupt('native-thread'), false);
    assert.equal(h.native.trace().some((m) => m.method === 'turn/interrupt' || m.method === 'thread/archive'), false);
  });
});

describe('native Codex planning questions on the phone', () => {
  it('forwards three sequential planning dialogs and returns each exact choice to its original request', async (t) => {
    const h = await harness(t);
    await h.hook('hook.turn.started');
    for (let at = 0; at < 3; at++) {
      h.native.update({ requests: [question(900 + at)] });
      const card = await h.nextCard(at);
      assert.equal(card.kind, 'clarification');
      assert.equal(card.origin, 'terminal');
      assert.equal(card.questions?.[0]?.options[1]?.label, 'Blue 1');
      await waitFor(() => h.cards.find((c) => JSON.stringify(c).includes('Blue 1')), 'Feishu buttons');
      await h.tap(card.approval_id);
      const reply = await waitFor(() => h.native.replies()[at], 'the native answer');
      assert.deepEqual(reply, { id: 900 + at, result: { answers: { 'question-0': { answers: ['Blue 1'] } } } });
    }
    assert.equal(h.requested().length, 3, 'duplicate native deliveries produce no duplicate cards');
    const calls = h.native.trace().filter((m) => m.method);
    assert.equal(calls.some((m) => /^(turn\/|thread\/start)/.test(m.method!)), false, 'no model turn or permission change');
    assert.deepEqual(calls.find((m) => m.method === 'thread/resume')?.params, { threadId: 'native-thread', excludeTurns: true });
    assert.deepEqual((h.native.trace()[0] as { args?: unknown }).args, ['app-server', 'proxy', '--sock', h.native.socketPath]);
  });

  it('keeps all three questions in one dialog and accepts typed answers as well as buttons', async (t) => {
    const h = await harness(t);
    h.native.update({ requests: [question(0, 'native-thread', 3)] });
    await h.hook('hook.turn.started');
    const card = await h.nextCard();
    await waitFor(() => h.cards.length ? true : undefined, 'the Feishu card');
    await h.tap(card.approval_id, 0, 0);
    assert.equal(h.native.replies().length, 0);
    await h.type(`/answer ${card.approval_id} My own answer`);
    assert.equal(h.native.replies().length, 0);
    await h.tap(card.approval_id, 2, 1);
    const reply = await waitFor(() => h.native.replies()[0], 'all three answers');
    assert.deepEqual(reply, { id: 0, result: { answers: {
      'question-0': { answers: ['Red 1'] }, 'question-1': { answers: ['My own answer'] }, 'question-2': { answers: ['Blue 3'] },
    } } });
  });

  it('retires a card when the native UI answers first and ignores a late phone tap', async (t) => {
    const h = await harness(t);
    h.native.update({ requests: [question()] });
    await h.hook('hook.turn.started');
    const card = await h.nextCard();
    await waitFor(() => h.cards.length ? true : undefined, 'the card');
    h.native.update({ requests: [] });
    await waitFor(() => h.events.find((e) => e.type === 'approval.decided' && e.approval_id === card.approval_id), 'the withdrawal');
    await h.tap(card.approval_id);
    assert.deepEqual(h.native.replies(), []);
    assert.ok(h.updates.length, 'the obsolete card is edited');
  });

  it('forwards only hooked, loaded Sessions; joins paginated lists without loading old transcripts', async (t) => {
    const h = await harness(t);
    h.native.update({ loaded: ['private-thread', 'native-thread'], pageSize: 1, broadcastForeign: true,
      requests: [question(901, 'private-thread'), question(902, 'native-thread')] });
    await h.hook('hook.turn.started', 'unloaded-thread');
    await h.hook('hook.turn.started');
    const card = await h.nextCard();
    assert.equal(h.daemon.log.getSession(card.session_id)?.agent_session_id, 'native-thread');
    assert.equal(h.requested().length, 1);
    const resumed = h.native.trace().filter((m) => m.method === 'thread/resume');
    assert.deepEqual(resumed.map((m) => m.params), [{ threadId: 'native-thread', excludeTurns: true }]);
  });

  it('does not answer malformed permissions, secret prompts, malformed questions or foreign Sessions', async (t) => {
    const h = await harness(t);
    const secret = question(902);
    (secret.params as { questions: Array<{ isSecret: boolean }> }).questions[0]!.isSecret = true;
    const malformed = question(903);
    (malformed.params as { questions: unknown }).questions = [{ id: 'bad', question: 'Broken', options: {} }];
    h.native.update({ requests: [
      { id: 901, method: 'item/commandExecution/requestApproval', params: { threadId: 'native-thread', command: 'touch x' } },
      secret, malformed, question(904),
    ] });
    await h.hook('hook.turn.started');
    const card = await h.nextCard();
    await waitFor(() => h.cards.length ? true : undefined, 'the supported question');
    await h.tap(card.approval_id);
    await waitFor(() => h.native.replies()[0], 'the supported answer');
    assert.deepEqual(h.native.replies().map((r) => r.id), [904]);
    assert.equal(h.requested().length, 1);
  });

  it('rejects unauthorized taps and sends no default answer', async (t) => {
    const h = await harness(t);
    h.native.update({ requests: [question()] });
    await h.hook('hook.turn.started');
    const card = await h.nextCard();
    await waitFor(() => h.cards.length ? true : undefined, 'the card');
    await h.tap(card.approval_id, 0, 0, 'ou_intruder');
    assert.deepEqual(h.native.replies(), []);
    await h.tap(card.approval_id, 0, 1);
    await waitFor(() => h.native.replies()[0], 'the authorized answer');
    await h.tap(card.approval_id, 0, 0);
    assert.equal(h.native.replies().length, 1);
  });

  it('leaves the native prompt unanswered when the phone dismisses it', async (t) => {
    const h = await harness(t);
    h.native.update({ requests: [question()] });
    await h.hook('hook.turn.started');
    const card = await h.nextCard();
    await h.type(`/cancel ${card.approval_id}`);
    await waitFor(() => h.events.find((e) => e.type === 'approval.decided'), 'the dismissal');
    assert.deepEqual(h.native.replies(), [], 'no error response that would cancel the native request');
    h.native.update({ disconnect: true });
    await waitFor(() => h.native.trace().some((m) => 'disconnected' in m) ? true : undefined, 'the old proxy closing');
    h.native.update({ disconnect: false });
    await waitFor(() => h.native.trace().filter((m) => m.method === 'thread/resume').length >= 2 ? true : undefined, 'rejoining');
    assert.equal(h.requested().length, 1, 'dismissed requests stay dismissed across reconnects');
    assert.deepEqual(h.native.replies(), []);
  });

  it('withdraws stale cards on connection loss, replays the waiting question, and accepts only the new card', async (t) => {
    const h = await harness(t);
    h.native.update({ requests: [question()] });
    await h.hook('hook.turn.started');
    const first = await h.nextCard();
    h.native.update({ disconnect: true });
    await waitFor(() => h.events.find((e) => e.type === 'approval.decided' && e.approval_id === first.approval_id), 'connection loss');
    h.native.update({ disconnect: false });
    const replayed = await h.nextCard(1);
    assert.notEqual(first.approval_id, replayed.approval_id);
    await h.tap(first.approval_id);
    assert.deepEqual(h.native.replies(), []);
    await waitFor(() => h.cards.filter((c) => JSON.stringify(c).includes('Blue 1')).length >= 2 ? true : undefined, 'the replacement card');
    await h.tap(replayed.approval_id);
    await waitFor(() => h.native.replies()[0], 'the reconnected native answer');
    assert.equal(h.native.replies().length, 1);
  });

  it('recovers a pending native question after a Daemon restart, including pre-identity hook records', async (t) => {
    const h = await harness(t);
    h.native.update({ requests: [question()] });
    await h.hook('hook.turn.started', 'native-thread', null);
    const old = await h.nextCard();
    await h.stop();
    assert.deepEqual(h.native.replies(), [], 'stopping closes only the observer, without deciding');
    const resumed = await harness(t, h.native, h.home);
    const card = await resumed.nextCard();
    assert.equal(card.session_id, old.session_id);
    assert.notEqual(card.approval_id, old.approval_id);
    await waitFor(() => resumed.cards.some((c) => JSON.stringify(c).includes('Blue 1')) ? true : undefined, 'the recovered card');
    await resumed.tap(card.approval_id);
    await waitFor(() => h.native.replies()[0], 'the recovered answer');
  });

  it('stops observing an ended Session without answering its native request', async (t) => {
    const h = await harness(t);
    h.native.update({ requests: [question()] });
    await h.hook('hook.turn.started');
    const card = await h.nextCard();
    await h.hook('hook.session.ended');
    await waitFor(() => h.events.find((e) => e.type === 'session.exited'), 'the ended Session');
    assert.equal(h.daemon.log.getApproval(card.approval_id)?.outcome, 'abandoned');
    assert.deepEqual(h.native.replies(), []);
    await h.stop();
    assert.ok(h.native.trace().some((m) => 'stopped' in m), 'the observer proxy is reaped');
  });

  it('keeps the Daemon available when the native server is incompatible, and recovers after it becomes available', async (t) => {
    const h = await harness(t);
    h.native.update({ unsupported: true, requests: [question()] });
    await h.hook('hook.turn.started');
    await waitFor(() => h.native.trace().some((m) => m.method === 'thread/loaded/list') ? true : undefined, 'the unsupported method');
    assert.deepEqual(h.native.replies(), []);
    h.native.update({ unsupported: false });
    await h.nextCard();
  });

  it('bounds an unresponsive proxy and can stop while initialization is still pending', async (t) => {
    const h = await harness(t);
    h.native.update({ stall: true });
    await h.hook('hook.turn.started');
    await waitFor(() => h.native.trace().some((m) => m.method === 'initialize') ? true : undefined, 'initialization');
    const start = Date.now();
    await h.stop();
    assert.ok(Date.now() - start < 1_500);
    assert.deepEqual(h.native.replies(), []);
  });

  it('can stop while the native WebSocket handshake is still pending', async (t) => {
    const h = await harness(t);
    h.native.update({ handshakeStall: true });
    await h.hook('hook.turn.started');
    await waitFor(() => h.native.trace()[0], 'proxy startup');
    const start = Date.now();
    await h.stop();
    assert.ok(Date.now() - start < 1_500);
    assert.deepEqual(h.native.replies(), []);
  });
});

describe('native Codex approvals in both the terminal and remote UI', () => {
  it('releases the blocking hook without a decision, then forwards and answers the native approval exactly once', async (t) => {
    const h = await harness(t);
    // The first hook can arrive before the observer has joined.
    assert.equal(await h.permissionHook(), '', 'abstain: let Codex draw the local approval dialog');
    assert.equal(h.requested().length, 0, 'the hook does not create a duplicate remote approval');
    h.native.update({ requests: [permission()] });
    const card = await h.nextCard();
    assert.equal(card.kind, 'approval');
    assert.equal(card.terminal_prompt, true);
    assert.equal(card.session_scope, true);
    h.send({ type: 'inventory.query', request_id: 'approval-inventory' });
    const inventory = await waitFor(() => h.events.find((e) => e.type === 'inventory.result'), 'approval inventory');
    assert.equal(inventory.type === 'inventory.result' && inventory.approvals[0]?.terminal_prompt, true);
    await h.type(`/approve ${card.approval_id}`);
    const reply = await waitFor(() => h.native.replies()[0], 'native approval answer');
    assert.deepEqual(reply, { id: 910, result: { decision: 'accept' } });
    await h.type(`/deny ${card.approval_id}`);
    assert.equal(h.native.replies().length, 1);
  });

  it('retires a locally answered approval and does not send a late remote decision', async (t) => {
    const h = await harness(t);
    await h.hook('hook.turn.started');
    h.native.update({ requests: [permission()] });
    const card = await h.nextCard();
    h.native.update({ requests: [] });
    await waitFor(() => h.events.find((e) => e.type === 'approval.decided' && e.approval_id === card.approval_id), 'local answer');
    await h.type(`/approve ${card.approval_id}`);
    assert.deepEqual(h.native.replies(), []);
  });

  it('represents session approval and denial for both commands and file changes', async (t) => {
    const h = await harness(t);
    await h.hook('hook.turn.started');
    const cases = [
      { method: 'item/commandExecution/requestApproval', decision: 'allow_session' as const, expected: 'acceptForSession' },
      { method: 'item/commandExecution/requestApproval', decision: 'deny' as const, expected: 'decline' },
      { method: 'item/fileChange/requestApproval', decision: 'allow_once' as const, expected: 'accept' },
      { method: 'item/fileChange/requestApproval', decision: 'allow_session' as const, expected: 'acceptForSession' },
      { method: 'item/fileChange/requestApproval', decision: 'deny' as const, expected: 'decline' },
    ];
    for (const [index, entry] of cases.entries()) {
      h.native.update({ requests: [permission(920 + index, entry.method)] });
      const card = await h.nextCard(index);
      if (entry.method === 'item/fileChange/requestApproval') assert.deepEqual(card.tool_input.files, ['/srv/app/example.ts']);
      h.send({
        type: 'approval.decide', approval_id: card.approval_id, session_id: card.session_id,
        decision: entry.decision, message: null, decided_by: 'hub:test', answers: null,
      });
      assert.deepEqual(await waitFor(() => h.native.replies()[index], 'native decision'), {
        id: 920 + index, result: { decision: entry.expected },
      });
    }
  });

  it('keeps remote hook approval when no native connection is available, without claiming a local prompt', async (t) => {
    const h = await harness(t);
    unlinkSync(h.native.socketPath);
    const finished = h.permissionHook();
    const card = await h.nextCard();
    assert.equal(card.terminal_prompt, false);
    await h.type(`/approve ${card.approval_id}`);
    assert.deepEqual(JSON.parse(await finished), {
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
    });
    assert.deepEqual(h.native.replies(), []);
  });

  it('keeps Claude on its existing hook path with a simultaneous terminal prompt', async (t) => {
    const h = await harness(t);
    const finished = h.permissionHook('claude');
    const card = await h.nextCard();
    assert.equal(card.terminal_prompt, true);
    await h.type(`/deny ${card.approval_id}`);
    assert.equal(JSON.parse(await finished).hookSpecificOutput.decision.behavior, 'deny');
    assert.deepEqual(h.native.replies(), []);
  });

  it('does not hand an unsupported tool to the native observer', async (t) => {
    const h = await harness(t);
    const finished = h.permissionHook('codex', 'mcp__custom__tool');
    const card = await h.nextCard();
    assert.equal(card.terminal_prompt, false);
    await h.type(`/approve ${card.approval_id}`);
    assert.equal(JSON.parse(await finished).hookSpecificOutput.decision.behavior, 'allow');
  });

  it('falls back to the hook when the native server cannot join the Session', async (t) => {
    const h = await harness(t);
    h.native.update({ unsupported: true });
    const finished = h.permissionHook();
    const card = await h.nextCard();
    assert.equal(card.terminal_prompt, false);
    await h.type(`/deny ${card.approval_id}`);
    assert.equal(JSON.parse(await finished).hookSpecificOutput.decision.behavior, 'deny');
    assert.deepEqual(h.native.replies(), []);
  });

  it('recovers a pending native approval on reconnect and leaves it local when dismissed remotely', async (t) => {
    const h = await harness(t);
    await h.hook('hook.turn.started');
    h.native.update({ requests: [permission()] });
    const old = await h.nextCard();
    h.native.update({ disconnect: true });
    await waitFor(() => h.events.find((e) => e.type === 'approval.decided' && e.approval_id === old.approval_id), 'approval withdrawal');
    h.native.update({ disconnect: false });
    const replayed = await h.nextCard(1);
    assert.equal(replayed.terminal_prompt, true);
    await h.type(`/approve ${old.approval_id}`);
    assert.deepEqual(h.native.replies(), []);
    await h.type(`/cancel ${replayed.approval_id}`);
    assert.deepEqual(h.native.replies(), [], 'dismissing the remote copy does not decide the native approval');
    h.native.update({ disconnect: true });
    await waitFor(() => h.native.trace().filter((m) => 'disconnected' in m).length >= 2 ? true : undefined, 'second disconnect');
    h.native.update({ disconnect: false });
    await waitFor(() => h.native.trace().filter((m) => m.method === 'thread/resume').length >= 3 ? true : undefined, 'third join');
    assert.equal(h.requested().length, 2, 'dismissed approval stays local across reconnects');
  });
});


describe('native Claude plan hook responses', () => {
  for (const action of ['execute', 'revise'] as const) {
    it(`returns ${action} through the real plan hook process`, async (t) => {
      const h = await harness(t);
      const input = { plan: '# Native Claude plan', planFilePath: '/unused/plan.md' };
      const finished = h.permissionHook('claude', 'ExitPlanMode', input);
      const ready = await waitFor(() => h.events.find((e) => e.type === 'plan.ready'), 'the normalized native plan request');
      if (ready.type !== 'plan.ready') return assert.fail('missing plan');
      assert.equal(h.requested().length, 0);
      h.send({ type: 'plan.respond', session_id: ready.session_id, plan_id: ready.plan.plan_id, action, text: 'Revise step two\nPreserve context', decided_by: 'phone', request_id: action });
      const result = JSON.parse(await finished).hookSpecificOutput.decision;
      // Claude Code's terminal ignores an allow for its plan dialog unless the call is
      // restated; a terminal Session keeps its own mode, so none is set.
      assert.deepEqual(result, action === 'execute' ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'Revise step two\nPreserve context' });
      await waitFor(() => h.events.find((e) => e.type === 'plan.resolved'), 'the plan outcome');
    });
  }
});

describe('messages to a terminal Codex thread through its shared server (ADR-0025)', () => {
  /** A terminal Codex Session, listed and at rest after its first Turn, on a durable Node that journals messages. */
  async function rested(t: TestContext, options: { rpcTimeoutMs?: number } = {}) {
    const native = nativeFixture();
    native.update({ turns: { 'native-thread': [{ id: 'turn-1', status: 'completed', items: [] }] } });
    const h = await harness(t, native, undefined, 60, { durable: true, journal: true, ...options });
    await h.hook('hook.turn.started', 'native-thread', 'codex', { agent_turn_id: 'turn-1' });
    await h.hook('hook.session.settled', 'native-thread', 'codex', { agent_turn_id: 'turn-1', last_message: 'First answer.' });
    await waitFor(() => h.observer.sessionControl.controls('native-thread').interrupt || undefined, 'the joined native thread');
    const id = h.hubState.sessions('fixture')[0]!.session_id;
    await waitFor(() => rest(h.hubState.session('fixture', id)) === 'settled' || undefined, 'the Session at rest');
    return { ...h, id };
  }
  const started = (h: { native: ReturnType<typeof nativeFixture> }) => h.native.state().started ?? [];
  // An unread result shows as waiting on the Operator; the agent's own state is beneath.
  const rest = (session: { state: string; runtime_state?: string } | null | undefined) => session ? session.runtime_state ?? session.state : undefined;
  const finish = (h: { native: ReturnType<typeof nativeFixture> }, turnId = 'executing-turn') => h.native.update({
    turns: { 'native-thread': [{ id: turnId, status: 'completed', items: [] }] },
    notifications: [{ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: turnId, status: 'completed', items: [], error: null } } }],
  });

  it('offers input whenever the shared server runs, and sends a message once under its own id with no overrides', async (t) => {
    const h = await rested(t);
    assert.deepEqual(h.hubState.session('fixture', h.id)?.controls, { interrupt: true, kill: true, prompt: true });
    h.send({ type: 'prompt.submit', session_id: h.id, text: 'add the missing test', command_id: 'cmd-1', request_id: 'r1' });
    const sent = await waitFor(() => started(h)[0], 'the message on the shared server');
    assert.equal(sent.clientId, 'cmd-1');
    assert.deepEqual(sent.params.input, [{ type: 'text', text: 'add the missing test', text_elements: [] }]);
    // The thread keeps its own model, permissions and work mode.
    for (const key of ['collaborationMode', 'approvalPolicy', 'sandboxPolicy', 'model', 'effort']) assert.equal(key in sent.params, false, key);
    // Recorded once, as the message Boss Agent sent rather than an observed Turn.
    const turn = await waitFor(() => h.events.find((e) => e.type === 'turn.started' && e.session_id === h.id && e.observed === false), 'the delivered Turn');
    assert.equal(turn.type === 'turn.started' && h.events.filter((e) => e.type === 'turn.started' && e.session_id === h.id && e.observed === false).length, 1);
    finish(h);
    await waitFor(() => rest(h.hubState.session('fixture', h.id)) === 'settled' || undefined, 'its end');
    // The same command again sends nothing more.
    h.send({ type: 'prompt.submit', session_id: h.id, text: 'add the missing test', command_id: 'cmd-1', request_id: 'r2' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(started(h).length, 1);
    assert.equal(h.native.state().steered, undefined);
  });

  it('waits for a Turn its terminal is running rather than steering it, then sends the message', async (t) => {
    const h = await rested(t);
    // The terminal has just begun a Turn; the message arrives before the Node has heard of it.
    h.native.update({ turns: { 'native-thread': [{ id: 'turn-2', status: 'inProgress', items: [] }] } });
    h.send({ type: 'prompt.submit', session_id: h.id, text: 'next', command_id: 'cmd-2', request_id: 'r' });
    h.native.update({ notifications: [{ method: 'turn/started', params: { threadId: 'native-thread', turn: { id: 'turn-2', status: 'inProgress' } } }] });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(started(h).length, 0);
    assert.equal(h.native.state().steered, undefined, 'never written into a Turn in progress');
    finish(h, 'turn-2');
    const sent = await waitFor(() => started(h)[0], 'the message after the Turn ended');
    assert.equal(sent.clientId, 'cmd-2');
    assert.equal(h.native.state().steered, undefined);
  });

  it('continues a thread whose terminal has closed, loading it on the same server only for the message', async (t) => {
    const h = await rested(t);
    await h.hook('hook.session.ended');
    await waitFor(() => h.hubState.session('fixture', h.id)?.state === 'exited' || undefined, 'the terminal closing');
    // Its exit says a message can still bring it back.
    assert.equal(h.hubState.session('fixture', h.id)?.controls?.prompt, true);
    // The server unloads the thread once nobody is subscribed.
    h.native.update({ loaded: [], stored: ['native-thread'] });
    const resumes = () => h.native.trace().filter((message) => message.method === 'thread/resume').length;
    const before = resumes();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(resumes(), before, 'observing never loads a thread');
    h.send({ type: 'prompt.submit', session_id: h.id, text: 'pick it up again', command_id: 'cmd-3', request_id: 'r' });
    const sent = await waitFor(() => started(h)[0], 'the message');
    assert.equal(sent.clientId, 'cmd-3');
    assert.deepEqual(h.native.state().loadedByResume, ['native-thread']);
    const created = [...h.events].reverse().find((e) => e.type === 'session.created' && e.session_id === h.id);
    assert.ok(created?.type === 'session.created' && created.resumed === true && created.origin === 'terminal');
    assert.notEqual(h.hubState.session('fixture', h.id)?.state, 'exited');
  });

  it('unarchives a thread Boss Agent killed before continuing it, as a killed task resumes', async (t) => {
    const h = await rested(t);
    h.send({ type: 'session.kill', session_id: h.id });
    await waitFor(() => h.hubState.session('fixture', h.id)?.state === 'exited' || undefined, 'the kill');
    assert.deepEqual(h.native.state().archived, ['native-thread']);
    h.send({ type: 'prompt.submit', session_id: h.id, text: 'one more thing', command_id: 'cmd-4', request_id: 'r' });
    await waitFor(() => started(h)[0], 'the message');
    const methods = h.native.trace().map((message) => message.method).filter(Boolean);
    const unarchive = methods.lastIndexOf('thread/unarchive');
    assert.ok(unarchive > methods.lastIndexOf('thread/archive'));
    assert.ok(methods.lastIndexOf('thread/resume') > unarchive);
  });

  it('says when the shared server is not running, and sends nothing', async (t) => {
    const native = nativeFixture();
    unlinkSync(native.socketPath);
    const h = await harness(t, native, undefined, 60, { durable: true, journal: true });
    await h.hook('hook.turn.started', 'native-thread', 'codex', { agent_turn_id: 'turn-1' });
    await h.hook('hook.session.settled', 'native-thread', 'codex', { agent_turn_id: 'turn-1', last_message: 'Done.' });
    const session = await waitFor(() => h.hubState.sessions('fixture')[0], 'the Session');
    assert.deepEqual(h.hubState.session('fixture', session.session_id)?.controls, { interrupt: false, kill: false, prompt: false, prompt_reason: 'native_server' });
    h.send({ type: 'prompt.submit', session_id: session.session_id, text: 'hello', command_id: 'cmd-5', request_id: 'r' });
    await waitFor(() => h.events.find((e) => e.type === 'notice' && e.key === 'terminal.codexServer'), 'the explanation');
    assert.equal(started(h).length, 0);
  });

  it('never sends a message twice when the server took it without answering, and asks the Operator', async (t) => {
    const h = await rested(t, { rpcTimeoutMs: 300 });
    h.native.update({ dropTurnStart: true });
    h.send({ type: 'prompt.submit', session_id: h.id, text: 'risky', command_id: 'cmd-6', request_id: 'r' });
    await waitFor(() => started(h)[0], 'the write');
    const recovery = await waitFor(() => h.hubState.session('fixture', h.id)?.recovery ?? undefined, 'the confirmation');
    assert.equal(recovery.status, 'needs_confirmation');
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(started(h).length, 1, 'never resent on its own');
  });

  it('holds a message the server refused for the Operator, without retrying it', async (t) => {
    const h = await rested(t);
    h.native.update({ rejectTurnStart: true });
    h.send({ type: 'prompt.submit', session_id: h.id, text: 'refused', command_id: 'cmd-7', request_id: 'r' });
    await waitFor(() => h.events.find((e) => e.type === 'notice' && e.key === 'terminal.codexRejected'), 'the refusal');
    const recovery = await waitFor(() => h.hubState.session('fixture', h.id)?.recovery ?? undefined, 'the held message');
    assert.deepEqual([recovery.status, recovery.reason], ['blocked', 'native_rejected']);
    const attempts = h.native.trace().filter((message) => message.method === 'turn/start').length;
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(h.native.trace().filter((message) => message.method === 'turn/start').length, attempts);
  });
});
