import { codexPromptInput } from './skills.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import WebSocket from 'ws';
import { silentLogger, type AgentAnswer, type AgentSkill, type KeyValueStore, type Logger, type TerminalRequestObserver, type TerminalSessionController } from '@boss/protocol';
import { requestFor, responseFor } from './adapter.js';
import { METHOD, type ThreadItem, type ThreadResponse } from './app-server.js';
import { JsonRpcError, JsonRpcPeer } from './jsonrpc.js';
import { completedPlanText, finalAnswerText } from './turn-output.js';

export interface CodexTerminalRequestsOptions {
  bin?: string;
  home?: string;
  socketPath?: string;
  logger?: Logger;
  /** Internal timings and environment, also used by the isolated protocol fixtures. */
  pollMs?: number;
  rpcTimeoutMs?: number;
  /** How long a finished Turn waits for its Stop hook, which carries the closing message. */
  stopHookGraceMs?: number;
  env?: Record<string, string>;
  /**
   * Where messages sent to a terminal thread are journaled before they are written
   * (ADR-0025). Without one the observer takes no messages, as before.
   */
  journal?: KeyValueStore;
}

/** One message sent to a terminal thread, journaled before it is written. */
interface CodexDelivery {
  thread: string;
  text: string;
  phase: 'dispatching' | 'accepted' | 'completed' | 'uncertain' | 'refused';
  at: number;
  /** The native Turn that took it. */
  turn?: string;
}

/**
 * A message the shared server did not take. `refused` means it said no, so nothing
 * was sent; otherwise it may have been.
 */
export class CodexTerminalInputError extends Error {
  constructor(readonly key: string, message: string, readonly refused: boolean) {
    super(message);
    this.name = 'CodexTerminalInputError';
  }
}

interface NativeRequest {
  id: number | string;
  method: string;
  threadId: string;
  identity: string;
  params: Record<string, unknown>;
  questionIds: string[];
}

interface Connection {
  child: ChildProcessWithoutNullStreams;
  websocket: WebSocket;
  peer: JsonRpcPeer;
  generation: number;
  closed: boolean;
  joined: Set<string>;
  joining: Set<string>;
  pending: Map<string, NativeRequest>;
  seen: Map<string, { threadId: string; identity: string; requestId: string | null }>;
  turnsSeen: Map<string, string>;
  items: Map<string, { threadId: string; turnId: string | null; completed: boolean; item: ThreadItem }>;
}

/**
 * Joins loaded native threads through the already-running shared server. The proxy
 * owns only a connection: it never starts a server or a thread and never changes a
 * native thread's settings. Observing starts no model Turn; only an explicit Operator
 * action does, a plan response or a message (ADR-0020, ADR-0025). A message may load
 * a thread whose terminal has closed, on that same server, its only writer. A
 * connected observer also takes over permission requests so a blocking hook cannot
 * hide the native approval dialog.
 *
 * Measured against Codex 0.166.0: joining replays outstanding requests, and a native
 * answer broadcasts serverRequest/resolved to every subscriber. That makes both
 * reconnecting and answering from either UI possible without transcript scraping.
 * Measured against the 0.171.0 server (codex-app-server.md §10): `turn/start` answers
 * before `turn/started`, steers a Turn already in progress, and stamps the message's
 * item with the `clientUserMessageId` it was sent under.
 */
export class CodexTerminalRequests implements TerminalRequestObserver {
  readonly agentKind = 'codex';
  readonly requestParkCapMs = null;
  readonly sessionControl: TerminalSessionController = {
    planAvailable: (threadId) => this.controlConnection(threadId) !== null,
    respondPlan: async (threadId, turnId, text, workMode, skill) => {
      const connection = this.controlConnection(threadId);
      if (!connection) return false;
      const page = await this.rpc<{ data?: unknown }>(connection, 'thread/turns/list', {
        threadId, limit: 1, sortDirection: 'desc', itemsView: 'full',
      });
      const turn = Array.isArray(page.data) ? page.data[0] : null;
      if (!isRecord(turn) || turn.id !== turnId || turn.status !== 'completed' || !completedPlanText(turn.items)) return false;
      const settings = await this.rpc<ThreadResponse>(connection, METHOD.threadResume, { threadId, excludeTurns: true });
      if (this.controlConnection(threadId) !== connection || !settings.model) return false;
      // Reading native settings yields to the terminal too. Check again so a
      // newer local Turn cannot turn this input into an accidental steer.
      const latest = await this.rpc<{ data?: unknown }>(connection, 'thread/turns/list', {
        threadId, limit: 1, sortDirection: 'desc', itemsView: 'full',
      });
      const current = Array.isArray(latest.data) ? latest.data[0] : null;
      const seen = connection.turnsSeen.get(threadId);
      if (this.controlConnection(threadId) !== connection || !isRecord(current) || current.id !== turnId || current.status !== 'completed'
        || (seen && seen !== JSON.stringify([turnId, 'completed']))) return false;
      await this.rpc(connection, METHOD.turnStart, {
        threadId, input: codexPromptInput(text, skill),
        collaborationMode: { mode: workMode, settings: { model: settings.model, reasoning_effort: settings.reasoningEffort ?? null, developer_instructions: null } },
      });
      return true;
    },
    controls: (threadId) => {
      const ready = this.controlConnection(threadId) !== null;
      if (!this.options.journal) return { interrupt: ready, kill: ready };
      // A message can reach the thread whenever its shared server runs, its terminal
      // open or not: the server loads the thread for it (ADR-0025).
      const server = !this.stopped && existsSync(this.socketPath);
      return { interrupt: ready, kill: ready, prompt: server, ...(server ? {} : { prompt_reason: 'native_server' }) };
    },
    submit: (threadId, text, commandId, skill) => this.submitInput(threadId, text, commandId, skill),
    delivery: (_threadId, commandId) => {
      const entry = this.deliveryOf(commandId);
      if (!entry) return null;
      // A write begun by a process that is gone may or may not have arrived.
      if (entry.phase === 'dispatching') return this.dispatching.has(commandId) ? 'dispatching' : 'uncertain';
      return entry.phase === 'refused' ? null : entry.phase;
    },
    deliveredTurn: (_threadId, commandId) => this.deliveryOf(commandId)?.turn ?? null,
    completed: async (_threadId, commandId) => {
      const entry = this.deliveryOf(commandId);
      if (entry?.turn) this.acceptedTurns.delete(entry.turn);
      this.options.journal?.delete(commandId);
    },
    interrupt: async (threadId) => {
      const connection = this.controlConnection(threadId);
      if (!connection) return false;
      // Read only the latest Turn. A reconnect may have missed turn/started, and
      // a stale id must never interrupt a different Turn the Operator began later.
      const page = await this.rpc<{ data?: unknown }>(connection, 'thread/turns/list', {
        threadId, limit: 1, sortDirection: 'desc',
      });
      if (!Array.isArray(page.data)) throw new Error('invalid native Turn list');
      const turn = page.data[0];
      if (!isRecord(turn) || typeof turn.id !== 'string' || turn.status !== 'inProgress') {
        // Nothing to stop. A Session still recorded as working missed this Turn's end.
        if (isRecord(turn) && typeof turn.id === 'string' && atRest(turn.status)) this.handlers?.onAtRest?.(threadId, turn.id);
        return false;
      }
      if (this.controlConnection(threadId) !== connection) return false;
      await this.rpc(connection, METHOD.turnInterrupt, { threadId, turnId: turn.id });
      return true;
    },
    kill: async (threadId) => {
      const connection = this.controlConnection(threadId);
      if (!connection) return false;
      // Archiving closes this native thread, preserving its transcript. The shared
      // server and every other native thread remain the native client's own.
      await this.rpc(connection, 'thread/archive', { threadId });
      connection.joined.delete(threadId);
      this.handlers?.onControlsChanged?.(threadId);
      this.withdrawThread(connection, threadId);
      return true;
    },
  };
  private readonly watched = new Set<string>();
  /** Command ids this process is writing now, and the thread each is for. */
  private readonly dispatching = new Map<string, string>();
  /** Native Turns that delivered messages started, to the command that started each. */
  private readonly acceptedTurns = new Map<string, string>();
  private readonly suppressed = new Map<string, string>();
  /** Finished Turns waiting out their Stop hook, by thread and Turn. */
  private readonly finishing = new Map<string, { threadId: string; timer: NodeJS.Timeout }>();
  private readonly children = new Set<ChildProcessWithoutNullStreams>();
  private readonly logger: Logger;
  private readonly socketPath: string;
  private handlers: Parameters<TerminalRequestObserver['start']>[0] | null = null;
  private connection: Connection | null = null;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private urgent = false;
  private stopped = true;
  private generation = 0;
  private sequence = 0;
  private lastError: string | null = null;

  constructor(private readonly options: CodexTerminalRequestsOptions = {}) {
    const home = options.home ?? (process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'));
    this.socketPath = options.socketPath ?? join(home, 'app-server-control', 'app-server-control.sock');
    this.logger = (options.logger ?? silentLogger).child({ component: 'codex-terminal-requests' });
  }

  start(handlers: Parameters<TerminalRequestObserver['start']>[0]): void {
    if (!this.stopped) return;
    this.handlers = handlers;
    this.stopped = false;
    this.schedule(0);
  }

  watch(agentSessionId: string): void {
    if (this.watched.has(agentSessionId)) return;
    this.watched.add(agentSessionId);
    this.schedule(0);
  }

  unwatch(agentSessionId: string): void {
    this.watched.delete(agentSessionId);
    const connection = this.connection;
    if (connection) this.withdrawThread(connection, agentSessionId);
    this.handlers?.onControlsChanged?.(agentSessionId);
    for (const [identity, threadId] of this.suppressed) if (threadId === agentSessionId) this.suppressed.delete(identity);
    for (const [key, entry] of this.finishing) {
      if (entry.threadId !== agentSessionId) continue;
      clearTimeout(entry.timer);
      this.finishing.delete(key);
    }
    this.schedule(0);
  }

  async prepareApproval(agentSessionId: string, toolName: string): Promise<boolean> {
    if (this.stopped || !this.watched.has(agentSessionId) ||
        !['Bash', 'apply_patch'].includes(toolName) || !existsSync(this.socketPath)) return false;
    // A first permission can arrive immediately after its Session announces
    // itself. Give the existing native connection a bounded chance to join.
    this.schedule(0);
    const deadline = Date.now() + Math.min(this.options.rpcTimeoutMs ?? 5_000, 1_000);
    do {
      if (this.stopped || !this.watched.has(agentSessionId)) return false;
      if (this.connection?.joined.has(agentSessionId) && !this.connection.closed) return true;
      await new Promise((resolve) => setTimeout(resolve, 10));
    } while (Date.now() < deadline);
    return false;
  }

  answer(requestId: string, answer: AgentAnswer): void {
    const connection = this.connection;
    const request = connection?.pending.get(requestId);
    if (!connection || !request) return;
    const response = responseFor({ method: request.method, params: request.params, questionIds: request.questionIds }, answer);
    if (response === null) return this.handBack(requestId, 'the answer cannot be represented');
    connection.pending.delete(requestId);
    connection.peer.respond(request.id, response);
  }

  handBack(requestId: string, _reason: string): void {
    const connection = this.connection;
    const request = connection?.pending.get(requestId);
    if (!connection || !request) return;
    connection.pending.delete(requestId);
    this.suppressed.set(request.identity, request.threadId);
    // A second client owns the original prompt. An error response would cancel it
    // there too, so dismiss only our copy and leave the native answer UI available.
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const entry of this.finishing.values()) clearTimeout(entry.timer);
    this.finishing.clear();
    if (this.connection) this.disconnect(this.connection, new Error('observer stopped'));
    await Promise.all([...this.children].map((child) => new Promise<void>((resolve) => child.once('close', () => resolve()))));
    this.handlers = null;
    this.suppressed.clear();
  }

  private schedule(delay = this.options.pollMs ?? 2_000): void {
    if (this.stopped || (this.watched.size === 0 && !this.connection)) return;
    if (this.polling) {
      if (delay === 0) this.urgent = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll();
    }, delay);
    this.timer.unref();
  }

  private deliveryOf(commandId: string): CodexDelivery | null {
    const raw = this.options.journal?.get(commandId);
    if (!raw) return null;
    try { return JSON.parse(raw) as CodexDelivery; } catch { return null; }
  }

  private record(commandId: string, entry: CodexDelivery): void {
    this.options.journal?.set(commandId, JSON.stringify(entry));
    if (entry.turn && (entry.phase === 'accepted' || entry.phase === 'dispatching')) this.acceptedTurns.set(entry.turn, commandId);
  }

  /** A Turn the shared server started for a message being written now is that message's. */
  private accept(threadId: string, turnId: string): void {
    for (const [commandId, thread] of this.dispatching) {
      if (thread !== threadId) continue;
      const entry = this.deliveryOf(commandId);
      if (entry && (entry.phase === 'dispatching' || entry.phase === 'uncertain')) this.record(commandId, { ...entry, phase: 'accepted', turn: turnId });
    }
  }

  /**
   * Sends one message to a terminal thread through its shared server (ADR-0025). The
   * server is the conversation's only writer, so this neither resumes it elsewhere
   * nor competes with its terminal. False means not now: the thread is busy, or
   * another message to it is on its way. A Turn in progress would take the text as a
   * steer, so the latest Turn is read immediately before the write.
   */
  private async submitInput(threadId: string, text: string, commandId: string, skill?: AgentSkill): Promise<boolean> {
    const journal = this.options.journal;
    if (!journal || this.stopped) throw new CodexTerminalInputError('notice.promptUnavailable', 'This Session currently has no available remote input connection.', true);
    const known = this.deliveryOf(commandId);
    if (known) {
      if (known.text !== text) throw new CodexTerminalInputError('terminal.codexConflict', 'A different message was already sent under this request.', true);
      return true;
    }
    if ([...this.dispatching.values()].includes(threadId)) return false;
    const connection = await this.joinForInput(threadId);
    if (!connection) return false;
    const latest = await this.rpc<{ data?: unknown }>(connection, 'thread/turns/list', { threadId, limit: 1, sortDirection: 'desc' });
    const turn = Array.isArray(latest.data) ? latest.data[0] : null;
    const seen = connection.turnsSeen.get(threadId);
    if ((isRecord(turn) && turn.status === 'inProgress') || (seen && JSON.parse(seen)[1] === 'inProgress')) return false;
    if (this.controlConnection(threadId) !== connection || [...this.dispatching.values()].includes(threadId)) return false;
    this.record(commandId, { thread: threadId, text, phase: 'dispatching', at: Date.now() });
    this.dispatching.set(commandId, threadId);
    try {
      const response = await this.rpc<{ turn?: unknown }>(connection, METHOD.turnStart, {
        threadId, input: codexPromptInput(text, skill), clientUserMessageId: commandId,
      });
      const started = isRecord(response.turn) && typeof response.turn.id === 'string' ? response.turn.id : undefined;
      const current = this.deliveryOf(commandId);
      this.record(commandId, { thread: threadId, text, phase: 'accepted', at: Date.now(), turn: current?.turn ?? started });
      return true;
    } catch (error) {
      // The server already said it took the message; only its answer was lost.
      if (this.deliveryOf(commandId)?.phase === 'accepted') return true;
      if (error instanceof JsonRpcError) {
        this.record(commandId, { thread: threadId, text, phase: 'refused', at: Date.now() });
        throw new CodexTerminalInputError('terminal.codexRejected', `Codex did not accept the message: ${error.message}`, true);
      }
      this.record(commandId, { thread: threadId, text, phase: 'uncertain', at: Date.now() });
      throw new CodexTerminalInputError('terminal.codexUncertain', 'Codex did not confirm the message. Check the conversation before sending it again.', false);
    } finally {
      this.dispatching.delete(commandId);
    }
  }

  /**
   * Joins a thread for a message, loading it on the shared server when its terminal
   * has closed: only for a message the Operator sent, never to observe. A thread Boss Agent
   * archived by an explicit Kill is unarchived first, as a killed task is resumed.
   */
  private async joinForInput(threadId: string): Promise<Connection | null> {
    if (!this.watched.has(threadId)) { this.watched.add(threadId); }
    if (!this.connection) {
      if (!existsSync(this.socketPath)) throw new CodexTerminalInputError('terminal.codexServer', 'The shared Codex server this conversation lives on is not running. Open Codex in a terminal, then send the message again.', true);
      await this.connect();
    }
    const connection = this.connection;
    if (!connection || connection.closed) return null;
    if (connection.joined.has(threadId)) return connection;
    if (connection.joining.has(threadId)) return null;
    connection.joining.add(threadId);
    try {
      try {
        await this.rpc(connection, METHOD.threadResume, { threadId, excludeTurns: true });
      } catch (error) {
        if (!(error instanceof JsonRpcError)) throw error;
        await this.rpc(connection, 'thread/unarchive', { threadId }).catch(() => undefined);
        await this.rpc(connection, METHOD.threadResume, { threadId, excludeTurns: true });
      }
      if (connection.closed) return null;
      connection.joined.add(threadId);
      this.handlers?.onControlsChanged?.(threadId);
      return connection;
    } catch (error) {
      if (error instanceof JsonRpcError) throw new CodexTerminalInputError('terminal.codexRejected', `Codex could not open the conversation: ${error.message}`, true);
      throw error;
    } finally {
      connection.joining.delete(threadId);
    }
  }

  private controlConnection(threadId: string): Connection | null {
    const connection = this.connection;
    return !this.stopped && this.watched.has(threadId) && connection && !connection.closed && connection.joined.has(threadId)
      ? connection : null;
  }

  private async poll(): Promise<void> {
    if (this.stopped) return;
    this.polling = true;
    this.urgent = false;
    try {
      if (this.watched.size === 0) {
        if (this.connection) this.disconnect(this.connection, new Error('no watched threads'));
        return;
      }
      if (!this.connection) {
        if (!existsSync(this.socketPath)) return;
        await this.connect();
      }
      const connection = this.connection;
      if (!connection || this.stopped) return;
      for (const threadId of connection.joined) {
        if (this.watched.has(threadId)) continue;
        connection.joined.delete(threadId);
        connection.turnsSeen.delete(threadId);
        this.handlers?.onControlsChanged?.(threadId);
        await this.rpc(connection, 'thread/unsubscribe', { threadId });
      }
      const loaded = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | null = null;
      do {
        const page: { data?: unknown; nextCursor?: unknown } = await this.rpc(connection, 'thread/loaded/list', { limit: 100, ...(cursor ? { cursor } : {}) });
        if (!Array.isArray(page.data)) throw new Error('invalid loaded thread list');
        for (const id of page.data) if (typeof id === 'string') loaded.add(id);
        cursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : null;
        if (cursor && cursors.has(cursor)) throw new Error('repeated loaded thread cursor');
        if (cursor) cursors.add(cursor);
      } while (cursor && !connection.closed && !this.stopped);
      for (const threadId of connection.joined) {
        if (loaded.has(threadId)) continue;
        connection.joined.delete(threadId);
        connection.turnsSeen.delete(threadId);
        this.handlers?.onControlsChanged?.(threadId);
        this.withdrawThread(connection, threadId);
      }
      for (const threadId of this.watched) {
        if (this.stopped || connection.closed) return;
        if (!loaded.has(threadId) || connection.joined.has(threadId) || connection.joining.has(threadId)) continue;
        connection.joining.add(threadId);
        try {
          // No policy, model, cwd or other overrides: rejoin only an already-loaded
          // thread, rather than resuming an old transcript into a new native session.
          await this.rpc(connection, METHOD.threadResume, { threadId, excludeTurns: true });
          if (!connection.closed) {
            connection.joined.add(threadId);
            this.handlers?.onControlsChanged?.(threadId);
            // A final plan can predate this observer connection. Read only the
            // latest native Turn; observing never starts work.
            if (connection.turnsSeen.has(threadId)) continue;
            const page = await this.rpc<{ data?: unknown }>(connection, 'thread/turns/list', {
              threadId, limit: 1, sortDirection: 'desc', itemsView: 'full',
            });
            if (connection.turnsSeen.has(threadId)) continue;
            const turn = Array.isArray(page.data) ? page.data[0] : null;
            if (isRecord(turn) && typeof turn.id === 'string') this.handlers?.onLatestTurn?.(threadId, turn.id);
            if (!isRecord(turn) || typeof turn.id !== 'string' || connection.closed) continue;
            const plan = turn.status === 'completed' ? completedPlanText(turn.items) : null;
            if (plan) {
              this.handlers?.onTurnStarted?.(threadId, turn.id);
              this.handlers?.onTurnCompleted?.(threadId, { turn_id: turn.id, result: plan, outcome: 'completed', plan: true });
            } else if (atRest(turn.status)) {
              // This Turn ended while nobody was subscribed. Its result was not
              // observed, so only say that the thread is no longer working.
              this.handlers?.onAtRest?.(threadId, turn.id);
            }
          }
        } catch (error) {
          if (!(error instanceof JsonRpcError)) throw error;
          this.withdrawThread(connection, threadId);
          this.logger.debug('could not join a loaded native thread', { thread_id: threadId, error: String(error) });
        } finally {
          connection.joining.delete(threadId);
        }
      }
      if (!connection.closed) {
        if (this.lastError) this.logger.info('native terminal question observation reconnected');
        this.lastError = null;
      }
    } catch (error) {
      if (this.connection) this.disconnect(this.connection, error instanceof Error ? error : new Error(String(error)));
      if (!this.stopped && String(error) !== this.lastError) {
        this.lastError = String(error);
        this.logger.warn('native terminal questions could not be observed; the native UI remains available', { error: String(error) });
      }
    } finally {
      this.polling = false;
      this.schedule(this.urgent ? 0 : (this.options.pollMs ?? 2_000));
    }
  }

  private async connect(): Promise<void> {
    const child = spawn(this.options.bin ?? 'codex', ['app-server', 'proxy', '--sock', this.socketPath], {
      env: { ...process.env, ...this.options.env }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.children.add(child);
    // The proxy relays raw bytes. The control socket speaks WebSocket, even
    // though a standalone agent process speaks JSON lines on its own stdio.
    const transport = Duplex.from({ readable: child.stdout, writable: child.stdin });
    const websocket = new WebSocket('ws://localhost/', {
      createConnection: () => transport,
      perMessageDeflate: false,
      maxPayload: 16 * 1024 * 1024,
    });
    const peer = new JsonRpcPeer((line) => {
      if (!connection.closed && websocket.readyState === WebSocket.OPEN) websocket.send(line);
    }, {
      onRequest: (id, method, params) => this.onRequest(connection, id, method, params),
      onNotification: (method, params) => this.onNotification(connection, method, params),
      onGarbage: () => {},
    });
    const connection: Connection = { child, websocket, peer, generation: ++this.generation, closed: false, joined: new Set(), joining: new Set(), pending: new Map(), seen: new Map(), turnsSeen: new Map(), items: new Map() };
    this.connection = connection;
    websocket.on('message', (data) => {
      try { peer.receive(data.toString()); } catch (error) { this.disconnect(connection, new Error(String(error))); }
    });
    websocket.on('error', (error) => this.disconnect(connection, error));
    websocket.on('close', () => this.disconnect(connection, new Error('native WebSocket closed')));
    transport.on('error', (error) => this.disconnect(connection, error));
    child.stderr.resume();
    child.stdin.on('error', (error) => this.disconnect(connection, error));
    child.once('error', (error) => this.disconnect(connection, error));
    child.stdout.once('end', () => this.disconnect(connection, new Error('proxy output closed')));
    child.once('close', () => {
      this.children.delete(child);
      this.disconnect(connection, new Error('proxy exited'));
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.disconnect(connection, new Error('native WebSocket handshake timed out')), this.options.rpcTimeoutMs ?? 5_000);
      const cleanup = () => {
        clearTimeout(timer);
        websocket.off('open', opened);
        websocket.off('close', closed);
      };
      const opened = () => { cleanup(); resolve(); };
      const closed = () => { cleanup(); reject(new Error('native WebSocket handshake failed')); };
      websocket.once('open', opened);
      websocket.once('close', closed);
    });
    if (this.stopped || connection.closed) return;
    await this.rpc(connection, METHOD.initialize, {
      clientInfo: { name: 'boss_terminal_questions', version: '0.1.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    if (this.stopped || connection.closed) return;
    peer.notify(METHOD.initialized);
  }

  private async rpc<T = unknown>(connection: Connection, method: string, params: unknown): Promise<T> {
    const timer = setTimeout(() => this.disconnect(connection, new Error(`${method} timed out`)), this.options.rpcTimeoutMs ?? 5_000);
    try { return await connection.peer.request<T>(method, params); } finally { clearTimeout(timer); }
  }

  private onRequest(connection: Connection, id: number | string, method: string, params: unknown): void {
    if (this.stopped || connection.closed ||
        ![METHOD.userInput, METHOD.commandApproval, METHOD.fileChangeApproval].some((allowed) => allowed === method) ||
        !isRecord(params)) return;
    const { threadId, turnId, itemId, questions } = params;
    if (typeof threadId !== 'string' || typeof turnId !== 'string' || typeof itemId !== 'string') return;
    if (!this.watched.has(threadId) || (!connection.joined.has(threadId) && !connection.joining.has(threadId))) return;
    // Secret prompts cannot be represented by the ordinary question cards.
    if (method === METHOD.userInput) {
      if (!Array.isArray(questions) || questions.length === 0 || !questions.every(validQuestion)) return;
      if (new Set(questions.map((question) => question.id)).size !== questions.length) return;
    }
    const nativeKey = JSON.stringify([threadId, id]);
    if (connection.seen.has(nativeKey)) return;
    const identity = JSON.stringify([threadId, turnId, itemId]);
    const translated = requestFor(method, params, (itemId) => connection.items.get(JSON.stringify([threadId, itemId]))?.item);
    if (!translated) return;
    const requestId = `native:${connection.generation}:${++this.sequence}`;
    connection.seen.set(nativeKey, { threadId, identity, requestId });
    if (this.suppressed.has(identity)) return;
    connection.pending.set(requestId, { id, method, threadId, identity, params, questionIds: translated.questionIds ?? [] });
    this.handlers?.onRequest(threadId, { ...translated.request, request_id: requestId, terminal_prompt: true });
  }

  private onNotification(connection: Connection, method: string, params: unknown): void {
    if (connection.closed || !isRecord(params) || typeof params.threadId !== 'string') return;
    if (!this.watched.has(params.threadId) ||
        (!connection.joined.has(params.threadId) && !connection.joining.has(params.threadId))) return;
    if ((method === METHOD.turnStarted || method === METHOD.turnCompleted) && isRecord(params.turn) && typeof params.turn.id === 'string') {
      connection.turnsSeen.set(params.threadId, JSON.stringify([params.turn.id, params.turn.status ?? (method === METHOD.turnStarted ? 'inProgress' : null)]));
    }
    if (method === METHOD.itemStarted || method === METHOD.itemCompleted) {
      if (!isRecord(params.item) || typeof params.item.id !== 'string') return;
      const key = JSON.stringify([params.threadId, params.item.id]);
      connection.items.set(key, {
        threadId: params.threadId,
        turnId: typeof params.turnId === 'string' ? params.turnId : null,
        completed: method === METHOD.itemCompleted,
        item: params.item as ThreadItem,
      });
      if (connection.items.size > 1_000) connection.items.delete(connection.items.keys().next().value!);
      // The server stamps the message it took with the id Boss Agent sent it under.
      const clientId = (params.item as { type?: unknown; clientId?: unknown }).clientId;
      if ((params.item as { type?: unknown }).type === 'userMessage' && typeof clientId === 'string' && typeof params.turnId === 'string') {
        const entry = this.deliveryOf(clientId);
        if (entry && entry.thread === params.threadId && (entry.phase === 'dispatching' || entry.phase === 'uncertain')) this.record(clientId, { ...entry, phase: 'accepted', turn: params.turnId });
      }
    } else if (method === METHOD.turnStarted) {
      if (isRecord(params.turn) && typeof params.turn.id === 'string') {
        // Journal before reporting, so the Daemon records the Turn as the message's.
        this.accept(params.threadId, params.turn.id);
        this.handlers?.onTurnStarted?.(params.threadId, params.turn.id);
      }
    } else if (method === METHOD.requestResolved) {
      const key = JSON.stringify([params.threadId, params.requestId]);
      const entry = connection.seen.get(key);
      if (!entry) return;
      connection.seen.delete(key);
      this.suppressed.delete(entry.identity);
      if (entry.requestId) this.withdraw(connection, entry.requestId);
    } else if (method === METHOD.turnCompleted || method === 'thread/closed') {
      const turn = params.turn;
      if (method === METHOD.turnCompleted && isRecord(turn) && typeof turn.id === 'string') {
        const commandId = this.acceptedTurns.get(turn.id);
        const entry = commandId ? this.deliveryOf(commandId) : null;
        if (commandId && entry?.phase === 'accepted') this.record(commandId, { ...entry, phase: 'completed' });
      }
      let plan: string | null = null;
      let said: string | null = null;
      if (method === METHOD.turnCompleted && isRecord(turn) && typeof turn.id === 'string' && turn.status === 'completed') {
        const items = [...connection.items.values()]
          .filter((entry) => entry.threadId === params.threadId && entry.turnId === turn.id && entry.completed)
          .map((entry) => entry.item);
        plan = completedPlanText(turn.items) ?? completedPlanText(items);
        said = finalAnswerText(turn.items) ?? finalAnswerText(items);
      }
      // Retire requests first: a Turn that has ended is no longer parked.
      this.withdrawThread(connection, params.threadId);
      if (isRecord(turn) && typeof turn.id === 'string' && (plan || turn.status === 'interrupted')) {
        this.handlers?.onTurnCompleted?.(params.threadId, {
          turn_id: turn.id, result: plan, ...(plan ? { plan: true } : {}), outcome: turn.status === 'interrupted' ? 'interrupted' : 'completed',
        });
      } else if (method === METHOD.turnCompleted && isRecord(turn) && typeof turn.id === 'string' && (turn.status === 'completed' || turn.status === 'failed')) {
        this.finish(params.threadId, turn.id, said, turn.status);
      }
      if (method === 'thread/closed') {
        connection.joined.delete(params.threadId);
        connection.turnsSeen.delete(params.threadId);
        this.handlers?.onControlsChanged?.(params.threadId);
      }
    }
  }

  /**
   * An ordinary Turn's end normally arrives through its Stop hook, with the closing
   * message. Hooks can be missing, untrusted or lost, and the Session would then stay
   * working for good. Wait briefly for the hook, then report the Turn regardless; the
   * Daemon records each Turn once, whichever report arrives first.
   */
  private finish(threadId: string, turnId: string, result: string | null, outcome: 'completed' | 'failed'): void {
    const key = JSON.stringify([threadId, turnId]);
    if (this.finishing.has(key)) return;
    const timer = setTimeout(() => {
      this.finishing.delete(key);
      if (this.stopped || !this.watched.has(threadId)) return;
      this.handlers?.onTurnCompleted?.(threadId, { turn_id: turnId, result, outcome });
    }, this.options.stopHookGraceMs ?? 3_000);
    timer.unref();
    this.finishing.set(key, { threadId, timer });
  }

  private withdraw(connection: Connection, requestId: string, reason?: 'connection_lost'): void {
    const request = connection.pending.get(requestId);
    if (!request) return;
    connection.pending.delete(requestId);
    this.handlers?.onWithdrawn(request.threadId, requestId, reason);
  }

  private withdrawThread(connection: Connection, threadId: string): void {
    for (const [key, value] of connection.items) if (value.threadId === threadId) connection.items.delete(key);
    for (const [key, entry] of connection.seen) {
      if (entry.threadId !== threadId) continue;
      connection.seen.delete(key);
      this.suppressed.delete(entry.identity);
      if (entry.requestId) this.withdraw(connection, entry.requestId);
    }
  }

  private disconnect(connection: Connection, reason: Error): void {
    if (connection.closed) return;
    connection.closed = true;
    for (const threadId of connection.joined) this.handlers?.onControlsChanged?.(threadId);
    connection.peer.close(reason);
    connection.websocket.terminate();
    for (const requestId of connection.pending.keys()) this.withdraw(connection, requestId, 'connection_lost');
    connection.seen.clear();
    if (this.connection === connection) this.connection = null;
    // Kill only our stdio proxy. Never signal the shared server or native agent.
    if (connection.child.exitCode === null && connection.child.signalCode === null) {
      connection.child.kill('SIGTERM');
      const killer = setTimeout(() => connection.child.kill('SIGKILL'), 1_000);
      killer.unref();
      connection.child.once('close', () => clearTimeout(killer));
    }
    this.schedule();
  }
}

/** Whether a native Turn status says the Turn is over. An unknown status says nothing. */
function atRest(status: unknown): boolean {
  return status === 'completed' || status === 'failed' || status === 'interrupted';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validQuestion(value: unknown): value is Record<string, unknown> & { id: string } {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || typeof value.question !== 'string' || value.isSecret === true) return false;
  if (value.header !== undefined && typeof value.header !== 'string') return false;
  return value.options == null || (Array.isArray(value.options) && value.options.every((option) =>
    isRecord(option) && typeof option.label === 'string' && !!option.label &&
    (option.description == null || typeof option.description === 'string')));
}
