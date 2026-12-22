import { request as httpRequest } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { createLogger, event } from '@boss/protocol';
import type { ApprovalSummary, ControlCommand, ControlEvent, Logger, NodeReport, ProjectSummary, SessionSummary } from '@boss/protocol';
import { parseHubServerConfig } from './config.js';
import { rawText } from './registry.js';
import { HubServer } from './server.js';
import { SIGNIN_TTL_MS } from './accounts.js';
import { HubStore } from './store.js';
import type { UserRole, UserRow } from './store.js';
import type { ChannelSetup } from './channels.js';
import type { HubSelfUpdate } from './self-update.js';
import { generateToken, hashToken } from './tokens.js';
import type { FeedFrame } from './wire.js';
import { ModelError } from '@boss/assistant';
import type { ContentBlock, ModelClient, ModelReply, ModelRequest } from '@boss/assistant';

/**
 * A real Hub on a loopback port, and the peers that talk to it — a fake Node on the
 * Node link and a stream client — for the tests of the Hub's networked parts. Not
 * exported from the package.
 */

export type Frame = Record<string, any>;

export const silent: Logger = createLogger({ write: () => {} });

/** `web/` beside `dist/`, where the compiled tests run from. */
export const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');

export const TIMING = {
  // Long enough that a busy test process (fetch loads lazily) still answers a ping in time.
  pingIntervalMs: 500,
  queryTimeoutMs: 400,
  decideWaitMs: 300,
  createWaitMs: 300,
  authTimeoutMs: 200,
  closeGraceMs: 300,
};

export interface TestHub {
  server: HubServer;
  store: HubStore;
  /** The User the tests act as unless they say otherwise: `operator`, a plain User. */
  user: UserRow;
  /** `user`'s sign-in token, which `call` and `StreamClient` send by default. */
  token: string;
  port: number;
  base: string;
  wsBase: string;
  stop(): Promise<void>;
}

export interface StartHubOptions {
  /** Shared with an earlier Hub, to restart one. Not closed by stop(). */
  store?: HubStore;
  port?: number;
  allowedOrigins?: string[];
  eventBufferSize?: number;
  logger?: Logger;
  version?: string;
  build?: import('@boss/protocol').BuildInfo;
  sourceRepository?: string;
  /** The page's files; the package's own `web/` unless a test changes them. */
  webRoot?: string;
  channels?: ChannelSetup;
  reportIntervalMs?: number;
  logDirectory?: string;
  selfUpdate?: HubSelfUpdate;
  shellAttachTimeoutMs?: number;
  shellBacklogBytes?: number;
  /** The Assistant's model, scripted. Without one the Assistant needs a key file and reads as unavailable. */
  assistantClient?: import('@boss/assistant').ModelClient;
  /** Where files sent to the Secretary are kept; a fresh folder under TMPDIR when a model is scripted. */
  assistantFilesDir?: string;
  /** The Android app HQ offers; none by default. */
  android?: import('./android-app.js').AndroidOffer;
  /**
   * Each account on its own key (ADR-0049), with every request to DeepSeek — the model, the
   * balance, the model list and the price page — answered by `fetch`, so none leaves the
   * test. Keys go in `keysDir`, a fresh folder under TMPDIR by default.
   */
  deepseek?: { fetch: typeof fetch; keysDir?: string; sharedKeyPath?: string };
}

export async function startHub(options: StartHubOptions = {}): Promise<TestHub> {
  const ownStore = !options.store;
  const store = options.store ?? new HubStore(':memory:');
  const { user, token } = signIn(store, 'operator');
  const config = parseHubServerConfig(
    {
      listen: `127.0.0.1:${options.port ?? 0}`,
      allowedOrigins: options.allowedOrigins ?? [],
      ...(options.eventBufferSize !== undefined ? { eventBufferSize: options.eventBufferSize } : {}),
      // Never the machine's own key: a test that reached DeepSeek would spend tokens.
      assistant: options.assistantClient || options.deepseek
        ? { keyPath: options.deepseek?.sharedKeyPath ?? '/nonexistent/boss-test/deepseek.key', baseUrl: 'https://api.deepseek.com/anthropic' }
        : false,
    },
    { configPath: null },
  );
  const server = new HubServer({
    config,
    store,
    logger: options.logger ?? silent,
    version: options.version ?? 'test-version',
    build: options.build,
    sourceRepository: options.sourceRepository,
    webRoot: options.webRoot ?? WEB_ROOT,
    ...TIMING,
    channels: options.channels,
    reportIntervalMs: options.reportIntervalMs,
    logDirectory: options.logDirectory,
    selfUpdate: options.selfUpdate,
    ...(options.shellAttachTimeoutMs !== undefined ? { shellAttachTimeoutMs: options.shellAttachTimeoutMs } : {}),
    ...(options.shellBacklogBytes !== undefined ? { shellBacklogBytes: options.shellBacklogBytes } : {}),
    ...(options.assistantClient ? { assistantClient: options.assistantClient } : {}),
    ...(options.android ? { android: options.android } : {}),
    ...(options.assistantFilesDir || options.assistantClient ? { assistantFilesDir: options.assistantFilesDir ?? mkdtempSync(join(tmpdir(), 'boss-secretary-files-')) } : {}),
    ...(options.deepseek ? { deepseekFetch: options.deepseek.fetch, assistantKeysDir: options.deepseek.keysDir ?? mkdtempSync(join(tmpdir(), 'boss-secretary-keys-')) } : {}),
  });
  const { port } = await server.start();
  let stopped = false;
  return {
    server,
    store,
    user,
    token,
    port,
    base: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    async stop() {
      if (stopped) return;
      stopped = true;
      await server.stop();
      if (ownStore) store.close();
    },
  };
}

/**
 * A User, created if need be, and a fresh sign-in token for them. The password is
 * unset — no password matches it — since hashing one is slow and most tests sign in
 * this way instead; the tests of signing in give theirs a real one.
 */
export function signIn(store: HubStore, username: string, role: UserRole = 'user'): { user: UserRow; token: string } {
  const user = store.userByName(username) ?? store.addUser({ username, role, passwordHash: 'unset' });
  const token = generateToken('user');
  store.addSignIn(hashToken(token), user.id, Date.now() + SIGNIN_TTL_MS);
  return { user, token };
}

/** Enrols a Node, `operator`'s unless another owner is named, and returns its token. */
export function enrol(store: HubStore, name: string, ownerId?: string): string {
  const owner = ownerId ?? store.userByName('operator')?.id ?? signIn(store, 'operator').user.id;
  const token = generateToken('node');
  store.addNode(name, owner, hashToken(token));
  return token;
}

/* ── waiting ───────────────────────────────────────────────────────────── */

export async function until(condition: () => boolean, what = 'condition', timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

export function withTimeout<T>(promise: Promise<T>, what: string, timeoutMs = 3_000): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

/* ── HTTP ──────────────────────────────────────────────────────────────── */

export interface CallOptions {
  /** Defaults to the hub's `operator` User's sign-in; null sends none. */
  token?: string | null;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface CallResult {
  status: number;
  headers: Headers;
  json: Frame;
  text: string;
}

export async function call(hub: TestHub, method: string, path: string, options: CallOptions = {}): Promise<CallResult> {
  const token = options.token === undefined ? hub.token : options.token;
  const headers: Record<string, string> = { ...options.headers };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  }
  const res = await fetch(`${hub.base}${path}`, { method, headers, ...(body !== undefined ? { body } : {}) });
  const text = await res.text();
  let json: Frame = {};
  try {
    json = JSON.parse(text) as Frame;
  } catch {
    // Not JSON: a static file.
  }
  return { status: res.status, headers: res.headers, json, text };
}

/** A GET whose path is sent exactly as written; fetch would normalise `..` away. */
export function rawGet(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((done, fail) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', fail);
    req.end();
  });
}

/** Opens a WebSocket expected to be refused at the upgrade, and returns the status. */
export function refusedUpgrade(url: string, options: { token?: string; origin?: string } = {}): Promise<number> {
  return new Promise((done, fail) => {
    const socket = new WebSocket(url, {
      ...(options.token ? { headers: { Authorization: `Bearer ${options.token}` } } : {}),
      ...(options.origin ? { origin: options.origin } : {}),
    });
    socket.on('open', () => {
      socket.terminate();
      fail(new Error(`${url} was accepted`));
    });
    socket.on('error', (error) => {
      const status = /Unexpected server response: (\d+)/.exec(error.message)?.[1];
      if (status) done(Number(status));
      else fail(error);
    });
  });
}

/* ── A fake Node ───────────────────────────────────────────────────────── */

export interface FakeNodeOptions {
  build?: import('@boss/protocol').BuildInfo;
  executionSource?: string;
  inventory?: { sessions?: SessionSummary[]; approvals?: ApprovalSummary[] };
  /** Answer `inventory.query` from `inventory`. Default true. */
  answerInventory?: boolean;
  /** Called for every command after it is recorded. */
  onCommand?: (c: ControlCommand, node: FakeNode) => void;
  /** What the hello says the Node can be asked. None, as an older Node says, by default. */
  features?: string[];
  /** Answer `projects.query` with these. Not answered unless given. */
  projects?: ProjectSummary[];
  /** Answer `node.query` with this. Not answered unless given. */
  report?: NodeReport;
}

/** A raw Node-link client: says hello, answers inventory queries, records commands. */
export class FakeNode {
  readonly commands: ControlCommand[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  name: string | null = null;
  private readonly changed = new Set<() => void>();

  private constructor(
    readonly socket: WebSocket,
    private readonly options: FakeNodeOptions,
  ) {
    this.closed = new Promise((done) => socket.once('close', (code, reason) => done({ code, reason: reason.toString() })));
    socket.on('message', (data) => this.onMessage(rawText(data)));
  }

  static connect(wsBase: string, token: string, options: FakeNodeOptions = {}): Promise<FakeNode> {
    const socket = new WebSocket(`${wsBase}/node/v1`, { headers: { Authorization: `Bearer ${token}` } });
    const node = new FakeNode(socket, options);
    return withTimeout(
      new Promise<FakeNode>((done, fail) => {
        socket.once('error', fail);
        socket.once('open', () =>
          socket.send(JSON.stringify({ t: 'hello', proto: 1, boss_version: 'fake', gap: false, ...(options.executionSource ? { execution_source: options.executionSource } : {}), ...(options.build ? { build: options.build } : {}), ...(options.features ? { features: options.features } : {}) })),
        );
        node.changed.add(function welcomed() {
          if (node.name === null) return;
          node.changed.delete(welcomed);
          done(node);
        });
      }),
      'the Hub to welcome a fake Node',
    );
  }

  get open(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }

  send(e: ControlEvent): void {
    this.socket.send(JSON.stringify({ t: 'event', event: e }));
  }

  of<T extends ControlCommand['type']>(type: T): Extract<ControlCommand, { type: T }>[] {
    return this.commands.filter((c): c is Extract<ControlCommand, { type: T }> => c.type === type);
  }

  /** The first command of this type, now or when it arrives. */
  next<T extends ControlCommand['type']>(type: T, timeoutMs = 2_000): Promise<Extract<ControlCommand, { type: T }>> {
    return withTimeout(
      new Promise((done) => {
        const check = () => {
          const found = this.of(type)[0];
          if (!found) return;
          this.changed.delete(check);
          done(found);
        };
        this.changed.add(check);
        check();
      }),
      `a ${type} command`,
      timeoutMs,
    );
  }

  close(): Promise<{ code: number; reason: string }> {
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) this.socket.close();
    return this.closed;
  }

  private onMessage(raw: string): void {
    const frame = JSON.parse(raw) as Frame;
    if (frame.t === 'welcome') {
      this.name = frame.node as string;
    } else if (frame.t === 'command') {
      const c = frame.command as ControlCommand;
      this.commands.push(c);
      if (c.type === 'inventory.query' && this.options.answerInventory !== false) {
        this.send(
          event({
            type: 'inventory.result',
            request_id: c.request_id,
            sessions: this.options.inventory?.sessions ?? [],
            approvals: this.options.inventory?.approvals ?? [],
          }),
        );
      }
      if (c.type === 'projects.query' && this.options.projects) {
        this.send(event({ type: 'projects.result', request_id: c.request_id, projects: this.options.projects }));
      }
      if (c.type === 'node.query' && this.options.report) {
        this.send(event({ type: 'node.result', request_id: c.request_id, report: this.options.report }));
      }
      this.options.onCommand?.(c, this);
    }
    for (const listener of [...this.changed]) listener();
  }
}

/**
 * Connects a fake Node and waits until the Hub has taken its inventory, so the Hub's
 * picture of it is current when this returns.
 */
export async function connectNode(hub: TestHub, name: string, token: string, options: FakeNodeOptions = {}): Promise<FakeNode> {
  let unsubscribe = () => {};
  const synced = new Promise<void>((done) => {
    unsubscribe = hub.server.feed.subscribe((frame: FeedFrame) => {
      if (frame.t === 'node.status' && frame.node === name && frame.online && frame.resynced) done();
    });
  });
  try {
    const node = await FakeNode.connect(hub.wsBase, token, options);
    if (options.answerInventory !== false) await withTimeout(synced, `${name}'s inventory`);
    return node;
  } finally {
    unsubscribe();
  }
}

/* ── A stream client ───────────────────────────────────────────────────── */

export interface StreamOptions {
  /** `?since=…&epoch=…`, with the question mark. */
  query?: string;
  /** Defaults to the hub's `operator` User's sign-in; null sends no auth frame. */
  token?: string | null;
  origin?: string;
}

export class StreamClient {
  readonly frames: Frame[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  private readonly changed = new Set<() => void>();

  private constructor(readonly socket: WebSocket) {
    this.closed = new Promise((done) => socket.once('close', (code, reason) => done({ code, reason: reason.toString() })));
    socket.on('message', (data) => {
      this.frames.push(JSON.parse(rawText(data)) as Frame);
      for (const listener of [...this.changed]) listener();
    });
  }

  static open(hub: TestHub, options: StreamOptions = {}): Promise<StreamClient> {
    const socket = new WebSocket(`${hub.wsBase}/api/v1/stream${options.query ?? ''}`, {
      ...(options.origin ? { origin: options.origin } : {}),
    });
    const client = new StreamClient(socket);
    const token = options.token === undefined ? hub.token : options.token;
    return withTimeout(
      new Promise<StreamClient>((done, fail) => {
        socket.once('error', fail);
        socket.once('open', () => {
          if (token !== null) socket.send(JSON.stringify({ t: 'auth', token }));
          done(client);
        });
      }),
      'the stream to open',
    );
  }

  /** The first frame matching, now or when it arrives. */
  find(match: (frame: Frame) => boolean, what = 'a stream frame', timeoutMs = 2_000): Promise<Frame> {
    return withTimeout(
      new Promise((done) => {
        const check = () => {
          const found = this.frames.find(match);
          if (!found) return;
          this.changed.delete(check);
          done(found);
        };
        this.changed.add(check);
        check();
      }),
      what,
      timeoutMs,
    );
  }

  close(): Promise<{ code: number; reason: string }> {
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) this.socket.close();
    return this.closed;
  }
}

/* ── A Shell client ────────────────────────────────────────────────────── */

export interface ShellClientOptions {
  /** Defaults to the hub's `operator` User's sign-in; null sends no auth frame. */
  token?: string | null;
  origin?: string;
  /** Replaces or adds fields of the auth frame. */
  auth?: Record<string, unknown>;
}

/** A page's connection to one Shell: records text frames, output bytes and how it closed. */
export class ShellClient {
  readonly text: Frame[] = [];
  readonly output: Buffer[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  private readonly changed = new Set<() => void>();

  private constructor(readonly socket: WebSocket) {
    this.closed = new Promise((done) => socket.once('close', (code, reason) => done({ code, reason: reason.toString() })));
    socket.on('message', (data, isBinary) => {
      if (isBinary) this.output.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
      else this.text.push(JSON.parse(rawText(data)) as Frame);
      for (const listener of [...this.changed]) listener();
    });
  }

  static open(hub: TestHub, node: string, shell: string, options: ShellClientOptions = {}): Promise<ShellClient> {
    const socket = new WebSocket(`${hub.wsBase}/api/v1/shell`, { ...(options.origin ? { origin: options.origin } : {}) });
    const client = new ShellClient(socket);
    const token = options.token === undefined ? hub.token : options.token;
    return withTimeout(
      new Promise<ShellClient>((done, fail) => {
        socket.once('error', fail);
        socket.once('open', () => {
          if (token !== null) socket.send(JSON.stringify({ t: 'auth', token, node, shell, cols: 80, rows: 24, history: 100, ...options.auth }));
          done(client);
        });
      }),
      'a Shell connection to open',
    );
  }

  /** Everything printed so far, as text. */
  get printed(): string {
    return Buffer.concat(this.output).toString('utf8');
  }

  /** Resolves once `condition` holds, checked now and on every frame. */
  until(condition: () => boolean, what: string, timeoutMs = 2_000): Promise<void> {
    return withTimeout(
      new Promise((done) => {
        const check = () => {
          if (!condition()) return;
          this.changed.delete(check);
          done();
        };
        this.changed.add(check);
        check();
      }),
      what,
      timeoutMs,
    );
  }

  attached(): Promise<void> {
    return this.until(() => this.text.some((frame) => frame.t === 'attached'), 'the Shell to attach');
  }

  type(bytes: string | Buffer): void {
    this.socket.send(typeof bytes === 'string' ? Buffer.from(bytes) : bytes, { binary: true });
  }

  control(frame: Frame): void {
    this.socket.send(JSON.stringify(frame));
  }

  close(): Promise<{ code: number; reason: string }> {
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) this.socket.close();
    return this.closed;
  }
}

/* ── fixtures ──────────────────────────────────────────────────────────── */

export function sessionSummary(sessionId: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  const now = Date.now();
  return {
    session_id: sessionId,
    project: 'demo',
    origin: 'daemon',
    cwd: '/work/demo',
    state: 'parked',
    residency: 'warm',
    agent_session_id: null,
    created_at: now,
    last_activity_at: now,
    parked_on: [],
    ...overrides,
  };
}

export function approvalSummary(approvalId: string, sessionId: string, overrides: Partial<ApprovalSummary> = {}): ApprovalSummary {
  return {
    approval_id: approvalId,
    session_id: sessionId,
    project: 'demo',
    kind: 'approval',
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
    suggestions: [],
    questions: null,
    requested_at: Date.now(),
    expires_at: null,
    reminders_sent: 0,
    ...overrides,
  };
}

export function nodeReport(hostname: string, overrides: Partial<NodeReport> = {}): NodeReport {
  return {
    sampled_at: Date.now(),
    host: { hostname, platform: 'linux', release: '6.12', arch: 'x64', uptime_s: 3600 },
    daemon: { version: '0.1.0', started_at: Date.now() - 60_000, runtime: '20.19.2' },
    agents: [{ kind: 'claude', bin: 'claude', available: true, version: '2.1.283 (Claude Code)', error: null, checked_at: Date.now() }],
    resources: { load: [0.1, 0.2, 0.3], cpus: 2, memory: { total: 2e9, available: 5e8 }, disk: { path: '/root', total: 5e10, free: 2e10 } },
    ...overrides,
  };
}

export function notice(sessionId: string | null, level: 'info' | 'warn' | 'error', text: string): ControlEvent {
  return event({ type: 'notice', session_id: sessionId, level, text, request_id: null });
}

/* ── The Secretary's scripted model ────────────────────────────────────── */

type ModelStep = (request: ModelRequest) => ContentBlock[] | Promise<ContentBlock[]>;

/** The Secretary's model, scripted in DeepSeek's place, so no test spends a token. */
export class ScriptedModel implements ModelClient {
  readonly requests: ModelRequest[] = [];
  readonly script: ModelStep[] = [];

  async send(request: ModelRequest): Promise<ModelReply> {
    this.requests.push(JSON.parse(JSON.stringify({ ...request, signal: undefined, onText: undefined })) as ModelRequest);
    const step = this.script.shift() ?? (() => [{ type: 'text' as const, text: 'ok' }]);
    const aborted = new Promise<never>((_, reject) => {
      if (request.signal?.aborted) reject(new ModelError('aborted', 'stopped'));
      request.signal?.addEventListener('abort', () => reject(new ModelError('aborted', 'stopped')), { once: true });
    });
    const content = await Promise.race([Promise.resolve(step(request)), aborted]);
    for (const block of content) if (block.type === 'text') request.onText?.(block.text);
    return { content, stopReason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn', usage: { input_tokens: 5, output_tokens: 3 } };
  }
}

export const toolUse = (id: string, name: string, input: unknown = {}): ContentBlock => ({ type: 'tool_use', id, name, input });
export const says = (text: string): ContentBlock[] => [{ type: 'text', text }];

/** The text of each tool result the model was handed, by call id. */
export function toolResults(model: ScriptedModel): Map<string, string> {
  const out = new Map<string, string>();
  for (const request of model.requests) {
    for (const message of request.messages) {
      for (const block of message.content) if (block.type === 'tool_result') out.set(block.tool_use_id, block.content);
    }
  }
  return out;
}

/** The window once no turn runs and nothing waits for one: every message answered, every waking event taken. */
export async function assistantIdle(hub: TestHub, token = hub.token): Promise<Record<string, any>> {
  let view: Record<string, any> = {};
  for (let i = 0; i < 200; i++) {
    view = (await call(hub, 'GET', '/api/v1/assistant', { token })).json;
    const waiting = hub.store.usersWithUnansweredAssistantMessages(0).length > 0;
    if (!view.running && !waiting && (view.entries as any[]).every((e) => e.kind !== 'operator' || e.answered)) return view;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`the Assistant never went idle: ${JSON.stringify(view)}`);
}
