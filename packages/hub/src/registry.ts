import type { AgentsChange, AgentsResultEvent, AttachmentChunk, AttachmentResultEvent, FilesResultEvent, FileOperation, LogsQuery, LogsResultEvent, ExecResultEvent, ShellAttachedEvent, ShellDetachedEvent, ShellOutputEvent, ShellsResultEvent } from '@boss/protocol';
import type { WebSocket } from 'ws';
import { QUERY_RESULT_TYPES, UNKNOWN_BUILD, validBuild, command, describeError, isShellCommand, isShellViewerEvent, newRequestId, logSessionLifecycle, SessionDebugIndex } from '@boss/protocol';
import type {
  ControlCommand,
  ControlEvent,
  AgentOptionsResultEvent,
  AgentSkillsResultEvent,
  DirectoriesResultEvent,
  HistoryResultEvent,
  PullRequestsResultEvent,
  InventoryResultEvent,
  Logger,
  NodeReport,
  NodeResultEvent,
  ProjectsResultEvent,
  ProjectSummary,
  SearchResultEvent,
  SessionsResultEvent,
  SessionArchiveFilter,
  StatusCounts,
} from '@boss/protocol';
import { sanitiseProjects, sanitiseReport } from './node-status.js';
import type { EventFeed } from './feed.js';
import type { PushDispatcher } from './push.js';
import type { HubState } from './state.js';
import type { HubStore, NodeRow } from './store.js';
import { METRIC_INTERVAL_MS, metricSample } from './metrics.js';
import { hashToken, tokenScope } from './tokens.js';
import {
  CLOSE_BAD_PROTOCOL,
  CLOSE_SUPERSEDED,
  CLOSE_UNAUTHORISED,
  NODE_PROTOCOL_VERSION,
  parseNodeFrame,
} from './wire.js';
import type { HubToNodeFrame } from './wire.js';

/**
 * Every Node that is dialled in, and the only way to talk to one.
 *
 * Two rules shape it:
 *
 * - **A Node is who its token says.** The name, and the User who owns it, come from
 *   the token lookup; `hello` carries a version and nothing a Node could lie about
 *   usefully.
 * - **Nothing is queued for a Node that is away.** An "allow" that sits in a queue and
 *   is delivered an hour later, when the Node reconnects, approves something the
 *   Operator may no longer want. A command for an offline Node fails at once, and the
 *   caller says so.
 */

export class NodeOfflineError extends Error {
  constructor(readonly node: string) {
    super(`Node "${node}" is not connected`);
    this.name = 'NodeOfflineError';
  }
}

export class QueryTimeoutError extends Error {
  constructor(readonly node: string, kind: string) {
    super(`Node "${node}" did not answer ${kind} in time`);
    this.name = 'QueryTimeoutError';
  }
}

export interface NodeInfo {
  files_supported?: boolean;
  /** Whether it can be asked for Shells (ADR-0024); whether it can open one now is in its list. */
  shell_supported?: boolean;
  /** Whether a Terminal opened here can start an agent's own sign-in (ADR-0050). */
  shell_login?: boolean;
  name: string;
  online: boolean;
  connected_at: number | null;
  last_seen_at: number | null;
  /** The Boss Agent version it runs, or last ran when it is offline. */
  version: string | null;
  pending: number;
  build: import('@boss/protocol').BuildInfo;
  update_supported: boolean;
  update: import('@boss/protocol').NodeUpdate | null;
  /** What it last said about itself (ADR-0014), and when; null if it never has. */
  report: NodeReport | null;
  report_at: number | null;
  /** Its Sessions by state, the ones that ended in the last day included. */
  sessions: StatusCounts;
}

/** A Node's Projects: what it says now, or with `error` saying why, what it last said. */
export interface ProjectsAnswer {
  projects: ProjectSummary[];
  reported_at: number | null;
  error: string | null;
}

export interface NodeRegistryOptions {
  store: HubStore;
  state: HubState;
  feed: EventFeed;
  push: PushDispatcher | null;
  logger: Logger;
  hubVersion: string;
  pingIntervalMs?: number;
  queryTimeoutMs?: number;
  helloTimeoutMs?: number;
  /** How long `close` waits for a Node to answer the close before cutting it off. */
  closeGraceMs?: number;
  /** How often to ask each connected Node for its report. */
  reportIntervalMs?: number;
}

/** What a Shell request asks of a Node; each is answered by `shells.result`. */
export type ShellAction =
  | { op: 'list' }
  | { op: 'open'; shell_id: string; cwd: string | null; cols: number; rows: number; login?: string }
  | { op: 'close'; shell_id: string };

/** What a Node can be asked, and what each question carries. */
export type NodeQuery =
  | { kind: 'shells'; action: ShellAction }
  | { kind: 'files'; operation: FileOperation }
  | { kind: 'attachment'; chunk: AttachmentChunk }
  | { kind: 'logs'; query: LogsQuery }
  | { kind: 'inventory' }
  | { kind: 'projects' }
  | { kind: 'directories'; path: string | null }
  | { kind: 'agent.options'; agent: string; cwd: string }
  | { kind: 'agent.skills'; agent: string; cwd: string; refresh?: boolean }
  | { kind: 'node' }
  /** Read the Leader's agents, or with `change` change them (ADR-0050). */
  | { kind: 'agents'; refresh?: boolean; change?: AgentsChange; automatic?: boolean }
  | { kind: 'sessions'; limit?: number | null; archive?: SessionArchiveFilter }
  /** Needs the Node's `session.search` (ADR-0061). */
  | { kind: 'search'; text: string; archive: SessionArchiveFilter; project?: string | null; repository?: string | null; limit?: number | null }
  | { kind: 'history'; sessionId: string }
  | { kind: 'pull_requests'; sessionId: string; refresh: boolean }
  | { kind: 'exec'; run: { run_id: string; cwd: string; command: string; timeout_ms: number } };
type QueryKind = NodeQuery['kind'];
type QueryResult<K extends QueryKind> = K extends 'exec' ? ExecResultEvent : K extends 'shells' ? ShellsResultEvent : K extends 'agent.skills' ? AgentSkillsResultEvent : K extends 'files' ? FilesResultEvent : K extends 'attachment' ? AttachmentResultEvent : K extends 'logs' ? LogsResultEvent : K extends 'inventory'
  ? InventoryResultEvent
  : K extends 'projects'
    ? ProjectsResultEvent
    : K extends 'directories'
      ? DirectoriesResultEvent
      : K extends 'agent.options'
        ? AgentOptionsResultEvent
        : K extends 'node'
          ? NodeResultEvent
          : K extends 'agents'
          ? AgentsResultEvent
          : K extends 'sessions'
            ? SessionsResultEvent
            : K extends 'search'
            ? SearchResultEvent
            : K extends 'pull_requests'
              ? PullRequestsResultEvent
              : HistoryResultEvent;
type Reply = QueryResult<QueryKind>;

interface PendingQuery {
  kind: QueryKind;
  resolve: (e: ControlEvent) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface Connection {
  report?: NodeReport;
  debugIds: SessionDebugIndex;
  executionSource?: string;
  snapshotCursor?: { source: string; seq: number };
  node: string;
  /** The User whose Node it is, fixed for the life of the connection. */
  owner: string;
  socket: WebSocket;
  tokenHash: string;
  connectedAt: number;
  /** What its Daemon can be asked beyond the basics; see `NODE_FEATURES`. */
  features: Set<string>;
  welcomed: boolean;
  build: import('@boss/protocol').BuildInfo;
  ready: boolean;
  alive: boolean;
  pending: Map<string, PendingQuery>;
  projectRevision: number;
  helloTimer: NodeJS.Timeout | null;
}

type Watcher = (e: ControlEvent) => void;

/** The events that belong to one Shell viewer. */
export type ShellViewerEvent = ShellAttachedEvent | ShellOutputEvent | ShellDetachedEvent;

/**
 * Where one viewer's Shell events go while its page connection is open. Nothing else
 * sees them: not the state, the feed, push, or any waiter (ADR-0024).
 */
export interface ShellRoute {
  deliver(e: ShellViewerEvent): void;
  /** Its Node's connection went away or was replaced; the Node detaches it there. */
  gone(): void;
}

export class NodeRegistry {
  private readonly connections = new Map<string, Connection>();
  private readonly stateOwners = new Map<string, string>();
  private readonly watchers = new Map<string, Set<Watcher>>();
  private readonly offlineWatchers = new Map<string, Set<() => void>>();
  /** Each Shell viewer, by attach id, with the one connection allowed to speak for it. */
  private readonly shellRoutes = new Map<string, { connection: Connection; route: ShellRoute }>();

  /** Every socket taken over and not yet closed, welcomed or not. */
  private readonly sockets = new Set<WebSocket>();
  private readonly logger: Logger;
  private readonly pingTimer: NodeJS.Timeout;
  private readonly reportTimer: NodeJS.Timeout;
  private readonly reports = new Map<Connection, Promise<NodeReport | null>>();
  private readonly reportSamples = new Map<Connection, Promise<void>>();
  private readonly queryTimeoutMs: number;
  private readonly helloTimeoutMs: number;
  private readonly closeGraceMs: number;
  private closed = false;

  constructor(private readonly options: NodeRegistryOptions) {
    this.logger = options.logger.child({ component: 'registry' });
    this.queryTimeoutMs = options.queryTimeoutMs ?? 8_000;
    this.helloTimeoutMs = options.helloTimeoutMs ?? 10_000;
    this.closeGraceMs = options.closeGraceMs ?? 2_000;
    this.pingTimer = setInterval(() => this.sweep(), options.pingIntervalMs ?? 30_000);
    this.pingTimer.unref();
    this.reportTimer = setInterval(() => {
      for (const connection of this.connections.values()) {
        if (connection.welcomed && !this.reportSamples.has(connection)) this.sampleReport(connection);
      }
    }, options.reportIntervalMs ?? METRIC_INTERVAL_MS);
    this.reportTimer.unref();
  }

  /** Includes historical queries, whose Sessions need not be in the live inventory. */
  sessionDebugId(node: string, sessionId: string): string | undefined {
    return this.connections.get(node)?.debugIds.get(sessionId) ?? this.options.state.session(node, sessionId)?.debug_id;
  }

  /** The Node a token belongs to, and its owner, or null. Only ever a Node token. */
  authenticate(token: string | null): { node: string; owner: string; tokenHash: string } | null {
    if (!token || tokenScope(token) !== 'node') return null;
    const tokenHash = hashToken(token);
    const row = this.options.store.nodeByTokenHash(tokenHash);
    return row ? { node: row.name, owner: row.owner_id, tokenHash } : null;
  }

  /** Takes over a socket whose token `authenticate` has already accepted. */
  attach(node: string, owner: string, tokenHash: string, socket: WebSocket): void {
    if (this.closed) {
      socket.close(1001, 'hub shutting down');
      return;
    }
    const connection: Connection = {
      debugIds: new SessionDebugIndex(),
      node,
      owner,
      socket,
      tokenHash,
      connectedAt: Date.now(),
      features: new Set(),
      welcomed: false,
      build: UNKNOWN_BUILD,
      ready: false,
      alive: true,
      pending: new Map(),
      projectRevision: 0,
      helloTimer: null,
    };
    connection.helloTimer = setTimeout(() => {
      this.logger.warn('Node sent no hello; closing', { node });
      socket.close(CLOSE_BAD_PROTOCOL, 'expected hello');
    }, this.helloTimeoutMs);
    connection.helloTimer.unref();

    socket.on('pong', () => {
      connection.alive = true;
    });
    socket.on('message', (data) => this.onFrame(connection, rawText(data)));
    this.sockets.add(socket);
    socket.on('close', () => {
      this.sockets.delete(socket);
      this.onClose(connection);
    });
    socket.on('error', (error) => {
      this.logger.warn('Node socket error', { node, error: describeError(error) });
    });
  }

  isOnline(node: string): boolean {
    const connection = this.connections.get(node);
    return connection?.welcomed === true && this.current(connection);
  }

  /** A removed name re-enrolled by another User must not inherit its old picture. */
  ownsState(node: string, owner: string): boolean {
    return this.stateOwners.get(node) === owner && this.options.store.node(node)?.owner_id === owner;
  }

  /** One User's Nodes: the only ones they may know of. */
  nodes(owner: string): NodeInfo[] {
    return this.options.store.listNodes(owner).map((row) => this.info(row));
  }

  /** One Node, whoever's it is, or null when there is none of that name. */
  node(name: string): NodeInfo | null {
    const row = this.options.store.node(name);
    return row ? this.info(row) : null;
  }

  private info(row: NodeRow): NodeInfo {
    const connection = this.connections.get(row.name);
    const online = connection?.welcomed === true && this.current(connection);
    const status = this.options.store.nodeStatus(row.name);
    return {
      name: row.name,
      files_supported: online && connection!.features.has('files.preview'),
      shell_supported: online && connection!.features.has('shell'),
      shell_login: online && connection!.features.has('shell.login'),
      online,
      connected_at: online ? connection!.connectedAt : null,
      last_seen_at: online ? Date.now() : row.last_seen_at,
      // Saved on every welcome, so it is what a connected Node runs too.
      version: status?.version ?? null,
      pending: this.options.state.pendingCount(row.name),
      build: status?.build && validBuild(safeParse(status.build)) ? safeParse(status.build) as import('@boss/protocol').BuildInfo : UNKNOWN_BUILD,
      update_supported: online && connection!.features.has('node.update'),
      update: this.options.store.nodeUpdate(row.name),
      report: status?.report ? sanitiseReport(safeParse(status.report)) : null,
      report_at: status?.report_at ?? null,
      sessions: this.options.state.counts(row.name),
    };
  }

  /** Whether a connected Node's Daemon can be asked `feature`. */
  supports(node: string, feature: string): boolean {
    return this.connections.get(node)?.features.has(feature) ?? false;
  }

  /**
   * Whether a connected Node has an update staged that its Runtime takes once its tasks
   * finish. Until then the Node offers only the old Runtime's features, and asking the
   * Operator to update it again would change nothing.
   */
  updatePending(node: string): boolean {
    const connection = this.connections.get(node);
    return !!connection && connection.welcomed && this.current(connection) && connection.report?.execution?.update_pending === true;
  }

  /**
   * Asks a Node for its report now and keeps the answer. Null for a Node too old to
   * have one; NodeOfflineError for one that is away.
   */
  async refreshReport(node: string): Promise<NodeReport | null> {
    const connection = this.connections.get(node);
    if (this.closed || !connection?.welcomed || !this.current(connection)) throw new NodeOfflineError(node);
    if (!connection.features.has('node.query')) return null;
    const pending = this.reports.get(connection);
    if (pending) return pending;
    const reading = this.queryOn(connection, { kind: 'node' }, this.queryTimeoutMs).then((result) => {
      if (this.closed || this.connections.get(node) !== connection || !this.current(connection)) throw new NodeOfflineError(node);
      const report = sanitiseReport((result as NodeResultEvent).report);
      if (report) {
        connection.report = report;
        this.options.store.saveNodeReport(node, JSON.stringify(report), Date.now(), connection);
      }
      return report;
    }).finally(() => this.reports.delete(connection));
    this.reports.set(connection, reading);
    return reading;
  }

  /** Only the background cadence records history; page refreshes share pending queries. */
  private sampleReport(connection: Connection): void {
    const sampling = this.refreshReport(connection.node).then((report) => {
      if (!report || this.closed || this.connections.get(connection.node) !== connection || !this.current(connection)) return;
      this.options.store.saveNodeMetric({
        name: connection.node, owner_id: connection.owner, token_hash: connection.tokenHash,
      }, metricSample(report, Date.now()));
    }).catch((error: unknown) => {
      if (!this.closed) this.logger.debug('could not sample Node resources', { node: connection.node, error: describeError(error) });
    }).finally(() => this.reportSamples.delete(connection));
    this.reportSamples.set(connection, sampling);
  }

  /**
   * Asks a Node for its Projects now and keeps them, with the agents and Modes it
   * offers. NodeOfflineError for one that is away.
   */
  async askProjects(node: string, timeoutMs = this.queryTimeoutMs): Promise<ProjectsResultEvent> {
    const connection = this.connections.get(node);
    const revision = connection?.projectRevision;
    const result = await this.query(node, 'projects', timeoutMs);
    // A list requested before an edit must not restore the removed registration,
    // including when multiple socket frames arrive before this continuation runs.
    if (this.connections.get(node) !== connection || connection?.projectRevision !== revision) {
      return { ...result, projects: this.lastProjects(node).projects };
    }
    const projects = sanitiseProjects(result.projects);
    this.options.store.saveNodeProjects(node, JSON.stringify(projects));
    return { ...result, projects };
  }

  /** A Node's Projects: asked of it when it is connected; else what it last said. */
  async projects(node: string): Promise<ProjectsAnswer> {
    if (!this.isOnline(node)) return { ...this.lastProjects(node), error: 'offline' };
    try {
      const { projects } = await this.askProjects(node);
      return { projects, reported_at: Date.now(), error: null };
    } catch (error) {
      return { ...this.lastProjects(node), error: describeError(error) };
    }
  }

  private lastProjects(node: string): Omit<ProjectsAnswer, 'error'> {
    const status = this.options.store.nodeStatus(node);
    return {
      projects: status?.projects ? sanitiseProjects(safeParse(status.projects)) : [],
      reported_at: status?.projects_at ?? null,
    };
  }

  /** Delivers a command now, or throws NodeOfflineError. Never queues. */
  send(node: string, controlCommand: ControlCommand): void {
    const connection = this.connections.get(node);
    if (!connection?.welcomed || !this.current(connection) || connection.socket.readyState !== connection.socket.OPEN) {
      throw new NodeOfflineError(node);
    }
    // A keystroke replayed when a Node reconnects is the late "allow" of a Shell: never queued.
    if (connection.features.has('durable.execution') && !controlCommand.type.endsWith('.query') && controlCommand.type !== 'node.update' && !isShellCommand(controlCommand.type)) {
      const queued = this.options.store.queueCommand(node, connection.owner, controlCommand);
      if (queued.acknowledgement) { this.notifyWatchers(node, queued.acknowledgement); return; }
      controlCommand = queued.command;
    }
    this.write(connection, { t: 'command', command: controlCommand });
  }

  /**
   * Attaches one Shell viewer: its events go to `route` from now on, then the Node is
   * asked. Throws NodeOfflineError when the Node, as this owner's, is not connected.
   */
  attachShell(node: string, owner: string, attach: { attach_id: string; shell_id: string; cols: number; rows: number; history: number }, route: ShellRoute): void {
    const connection = this.connections.get(node);
    if (this.closed || !connection?.welcomed || !this.current(connection) || connection.owner !== owner) throw new NodeOfflineError(node);
    this.shellRoutes.set(attach.attach_id, { connection, route });
    try {
      this.write(connection, { t: 'command', command: command({ type: 'shell.attach', ...attach }) });
    } catch (error) {
      this.shellRoutes.delete(attach.attach_id);
      throw error;
    }
  }

  /** Passes on a viewer's input, size or acknowledgement. False once its Node connection is gone. */
  sendShell(attachId: string, message:
    | { type: 'shell.input'; data: string }
    | { type: 'shell.resize'; cols: number; rows: number }
    | { type: 'shell.ack'; bytes: number }): boolean {
    const entry = this.shellRoutes.get(attachId);
    if (!entry || this.closed || this.connections.get(entry.connection.node) !== entry.connection || !this.current(entry.connection)) return false;
    try {
      this.write(entry.connection, { t: 'command', command: command({ ...message, attach_id: attachId }) });
      return true;
    } catch {
      return false;
    }
  }

  /** Forgets a viewer, and detaches it on its Node if that connection is still there. */
  releaseShell(attachId: string): void {
    const entry = this.shellRoutes.get(attachId);
    if (!entry) return;
    this.shellRoutes.delete(attachId);
    if (this.closed || this.connections.get(entry.connection.node) !== entry.connection || !this.current(entry.connection)) return;
    try {
      this.write(entry.connection, { t: 'command', command: command({ type: 'shell.detach', attach_id: attachId }) });
    } catch {
      // Closing already: the Node detaches every viewer when its link drops.
    }
  }

  /** Asks a Node something, correlating the reply on `request_id`. */
  query<K extends QueryKind>(node: string, query: K | Extract<NodeQuery, { kind: K }>, timeoutMs = this.queryTimeoutMs): Promise<QueryResult<K>> {
    const connection = this.connections.get(node);
    if (!connection?.welcomed || !this.current(connection)) return Promise.reject(new NodeOfflineError(node));
    const asked = (typeof query === 'string' ? { kind: query } : query) as NodeQuery;
    return this.queryOn(connection, asked, timeoutMs) as Promise<QueryResult<K>>;
  }

  /**
   * Resolves with the first value `match` returns for one of this Node's events, or
   * null when `timeoutMs` passes or the Node goes away first.
   *
   * Register before sending the command it waits on: the answer can arrive in the
   * same tick as the send.
   */
  waitFor<T>(node: string, match: (e: ControlEvent) => T | undefined, timeoutMs: number): Promise<T | null> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: T | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.watchers.get(node)?.delete(watcher);
        this.offlineWatchers.get(node)?.delete(offline);
        resolve(value);
      };
      const watcher: Watcher = (e) => {
        const value = match(e);
        if (value !== undefined) finish(value);
      };
      const offline = () => finish(null);
      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref();
      setOf(this.watchers, node).add(watcher);
      setOf(this.offlineWatchers, node).add(offline);
    });
  }

  /** Cuts a Node off, for one removed from the Hub while connected. */
  disconnect(node: string, code = CLOSE_UNAUTHORISED, reason = 'node removed'): void {
    this.connections.get(node)?.socket.close(code, reason);
  }

  /**
   * Closes every Node socket and resolves once all of them have closed. A socket's
   * close handler still writes to the store, so the store must outlive it: resolving
   * as soon as the close frames were sent let a Node's answer arrive after the store
   * had been closed, and crash the Hub on its way out. A Node that has not answered
   * within `closeGraceMs` is cut off.
   */
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.pingTimer);
    clearInterval(this.reportTimer);
    const closing = [...this.sockets].map(
      (socket) =>
        new Promise<void>((resolve) => {
          socket.once('close', () => resolve());
          socket.close(1001, 'hub shutting down');
        }),
    );
    const cutOff = setTimeout(() => {
      for (const socket of this.sockets) socket.terminate();
    }, this.closeGraceMs);
    await Promise.all(closing);
    clearTimeout(cutOff);
    await Promise.allSettled([...this.reports.values(), ...this.reportSamples.values()]);
  }

  /* ── internals ───────────────────────────────────────────────────────── */

  private onFrame(connection: Connection, raw: string): void {
    if (this.connections.get(connection.node) !== connection && connection.welcomed) return;
    const frame = parseNodeFrame(raw);
    if (!frame) {
      this.logger.warn('dropped a malformed frame from a Node', { node: connection.node, bytes: raw.length });
      return;
    }
    if (frame.t === 'hello') {
      if (connection.welcomed) return;
      if (connection.helloTimer) clearTimeout(connection.helloTimer);
      connection.helloTimer = null;
      if (frame.proto !== NODE_PROTOCOL_VERSION) {
        this.logger.error('Node speaks another link version; refusing it', {
          node: connection.node,
          theirs: frame.proto,
          ours: NODE_PROTOCOL_VERSION,
        });
        connection.socket.close(CLOSE_BAD_PROTOCOL, `link version ${NODE_PROTOCOL_VERSION} required`);
        return;
      }
      connection.executionSource = frame.execution_source;
      connection.features = new Set(frame.features);
      connection.build = frame.build ?? UNKNOWN_BUILD;
      this.welcome(connection, frame.boss_version, frame.gap);
      return;
    }
    if (!connection.welcomed) {
      connection.socket.close(CLOSE_BAD_PROTOCOL, 'expected hello');
      return;
    }
    this.onEvent(connection, frame.event);
  }

  private welcome(connection: Connection, version: string, gap: boolean): void {
    const { node } = connection;
    const previous = this.connections.get(node);
    if (previous && previous !== connection) {
      // Two processes holding one Node's token is either a restart racing its own old
      // socket, or a copied token. Both deserve to be loud.
      this.logger.warn('a newer connection replaced this Node\'s existing one', { node });
      this.retire(previous);
      previous.socket.close(CLOSE_SUPERSEDED, 'superseded by a newer connection');
    }
    connection.welcomed = true;
    this.connections.set(node, connection);
    if (this.stateOwners.has(node) && this.stateOwners.get(node) !== connection.owner) this.options.state.forget(node);
    this.stateOwners.set(node, connection.owner);
    this.options.store.touchNode(node);
    this.options.store.saveNodeVersion(node, version);
    this.options.store.saveNodeBuild(node, connection.build);
    this.options.state.setOnline(node, true);
    this.write(connection, { t: 'welcome', node, hub_epoch: this.options.feed.epoch, now: Date.now(), ...(connection.executionSource ? { execution_ack: { source: connection.executionSource, seq: this.options.store.deliveryCursor(node, connection.owner, connection.executionSource) } } : {}) });
    if (connection.features.has('durable.execution')) for (const command of this.options.store.pendingCommands(node, connection.owner)) this.write(connection, { t: 'command', command });
    this.logger.info('Node connected', { node, version, gap });

    // Whatever the Hub believed about this Node may be out of date — it was away, or
    // the Hub was. The Node's own inventory is the truth; take it wholesale.
    this.queryOn(connection, { kind: 'inventory' }, this.queryTimeoutMs).then(
      () => {
        if (this.connections.get(node) !== connection) return;
        connection.ready = true;
        this.confirmUpdate(connection);
        const update = this.options.store.nodeUpdate(node);
        if (update && !['succeeded', 'failed'].includes(update.stage) && connection.features.has('node.update')) this.send(node, command({ type: 'node.update.query', update_id: update.update_id, after_seq: update.seq }));
        this.options.feed.publishStatus(node, connection.owner, true, true);
        // And what it has to say about itself, kept for when it is gone again.
        if (this.connections.get(node) !== connection) return;
        void this.projects(node).catch(() => {});
        void this.refreshReport(node).catch((error: unknown) => {
          this.logger.debug('could not read a connecting Node\'s report', { node, error: describeError(error) });
        });
      },
      (error: unknown) => {
        if (this.connections.get(node) !== connection) return;
        this.logger.warn('could not read a connecting Node\'s inventory', { node, error: describeError(error) });
        this.options.feed.publishStatus(node, connection.owner, true, false);
      },
    );
  }

  private onEvent(connection: Connection, e: ControlEvent): void {
    if (this.closed || !this.current(connection)) return;
    if (e.delivery && e.delivery.source !== connection.executionSource) return;
    if (e.delivery && e.delivery.seq <= this.options.store.deliveryCursor(connection.node, connection.owner, e.delivery.source)) {
      this.write(connection, { t: 'execution.ack', cursor: e.delivery }); return;
    }
    connection.debugIds.observe(e);
    if (e.type === 'command.ack') {
      this.options.store.acknowledgeCommand(connection.node, connection.owner, e);
      if (e.delivery) { this.options.store.acknowledgeDelivery(connection.node, connection.owner, e.delivery); this.write(connection, { t: 'execution.ack', cursor: e.delivery }); }
      this.notifyWatchers(connection.node, e); return;
    }
    if (e.type === 'node.update.status') {
      this.options.store.progressNodeUpdate(connection.node, e);
      this.confirmUpdate(connection);
      return;
    }
    if (isShellViewerEvent(e.type)) {
      // One viewer's, and only through the connection it attached on.
      const viewer = e as ShellViewerEvent;
      const entry = this.shellRoutes.get(viewer.attach_id);
      if (!entry || entry.connection !== connection) return;
      if (viewer.type === 'shell.detached') this.shellRoutes.delete(viewer.attach_id);
      try {
        entry.route.deliver(viewer);
      } catch (error) {
        this.logger.warn('a Shell viewer threw', { node: connection.node, error: describeError(error) });
      }
      return;
    }
    if (QUERY_RESULT_TYPES.has(e.type)) {
      if (e.type === 'session.settings.result') { this.notifyWatchers(connection.node, e); return; }
      if (e.type === 'project.added' || e.type === 'project.removed') {
        connection.projectRevision++;
        const name = e.type === 'project.added' ? e.project.name : e.project;
        const projects = this.lastProjects(connection.node).projects.filter((project) => project.name !== name);
        if (e.type === 'project.added') projects.push(e.project);
        this.options.store.saveNodeProjects(connection.node, JSON.stringify(sanitiseProjects(projects)));
        this.notifyWatchers(connection.node, e);
        return;
      }
      if (e.type === 'directory.created') {
        // Answers the API request waiting on it; nothing is cached or published.
        this.notifyWatchers(connection.node, e);
        return;
      }
      const reply = e as Reply;
      const pending = connection.pending.get(reply.request_id);
      if (pending && reply.type === `${pending.kind}.result`) {
        if (reply.type === 'inventory.result' && !connection.ready) {
          // A single WebSocket read can contain this snapshot and newer events.
          // Install it synchronously, before resolving the query's Promise.
          this.options.state.replace(connection.node, reply);
          connection.snapshotCursor = reply.snapshot_cursor?.source === connection.executionSource ? reply.snapshot_cursor : undefined;
          connection.ready = true;
        }
        connection.pending.delete(reply.request_id);
        clearTimeout(pending.timer);
        pending.resolve(reply);
      }
      // Otherwise it answers another upstream on the same Node — its IM Connector,
      // which shares the Daemon's link with this one.
      return;
    }
    const { node, owner } = connection;
    const oldSnapshotEvent = e.delivery && connection.snapshotCursor?.source === e.delivery.source && e.delivery.seq <= connection.snapshotCursor.seq;
    if (!oldSnapshotEvent) this.options.state.apply(node, e);
    logSessionLifecycle(this.logger, e, node);
    this.options.feed.publishEvent(node, owner, e, Date.now(), !!oldSnapshotEvent);
    if (e.delivery) this.write(connection, { t: 'execution.ack', cursor: e.delivery });
    try {
      if (!oldSnapshotEvent) this.options.push?.handle(node, owner, e);
    } catch (error) {
      this.logger.warn('push dispatch failed', { node, ...('session_id' in e ? { session_id: e.session_id, debug_id: e.debug_id } : {}), error: describeError(error) });
    }
    this.notifyWatchers(node, e);
  }

  /**
   * A fresh connection on the clean target build confirms an update. One left unconfirmed
   * that comes back on another clean build will never be confirmed, and ends as failed.
   */
  private confirmUpdate(connection: Connection): void {
    if (!connection.ready || !connection.build.commit || connection.build.dirty) return;
    this.options.store.confirmNodeUpdate(connection.node, connection.build.commit);
    if (this.options.store.settleStrandedNodeUpdate(connection.node, connection.build)) {
      this.logger.warn('an unconfirmed update ended as failed: the Leader runs another build', { node: connection.node, build: connection.build.commit });
    }
  }

  confirmUpdateIfReady(node: string): void {
    const connection = this.connections.get(node);
    if (connection && this.current(connection)) this.confirmUpdate(connection);
  }

  updateReady(node: string): boolean {
    return this.connections.get(node)?.ready === true && this.isOnline(node);
  }

  localDeployment(tokenHash: string, source: string): { build: import('@boss/protocol').BuildInfo; runtime_build: import('@boss/protocol').BuildInfo | null; ready: boolean; connected_at: number } | null {
    const row = this.options.store.nodeByTokenHash(tokenHash);
    if (!row) return null;
    const connection = this.connections.get(row.name);
    if (!connection || !this.current(connection) || connection.executionSource !== source) return null;
    const node = this.info(row);
    const execution = connection.report?.execution;
    return { build: node.build, ready: connection.ready, connected_at: connection.connectedAt,
      runtime_build: execution?.source === source && execution.pinned ? execution.build : null };
  }

  private notifyWatchers(node: string, e: ControlEvent): void {
    for (const watcher of [...(this.watchers.get(node) ?? [])]) {
      try {
        watcher(e);
      } catch (error) {
        this.logger.warn('a waiter threw', { node, error: describeError(error) });
      }
    }
  }

  private onClose(connection: Connection): void {
    if (connection.helloTimer) clearTimeout(connection.helloTimer);
    this.retire(connection);
    if (this.connections.get(connection.node) !== connection) return;
    this.connections.delete(connection.node);
    const { node } = connection;
    this.options.state.setOnline(node, false);
    if (this.options.store.node(node)) this.options.store.touchNode(node);
    this.options.feed.publishStatus(node, connection.owner, false, false);
    for (const offline of [...(this.offlineWatchers.get(node) ?? [])]) offline();
    this.logger.info('Node disconnected', { node });
  }

  /** Fails everything waiting on a connection that is going away. */
  private retire(connection: Connection): void {
    for (const [requestId, pending] of connection.pending) {
      clearTimeout(pending.timer);
      pending.reject(new NodeOfflineError(connection.node));
      connection.pending.delete(requestId);
    }
    for (const [attachId, entry] of [...this.shellRoutes]) {
      if (entry.connection !== connection) continue;
      this.shellRoutes.delete(attachId);
      try {
        entry.route.gone();
      } catch (error) {
        this.logger.warn('a Shell viewer threw', { node: connection.node, error: describeError(error) });
      }
    }
  }

  private queryOn(connection: Connection, query: NodeQuery, timeoutMs: number): Promise<ControlEvent> {
    const { kind } = query;
    return new Promise((resolve, reject) => {
      const requestId = newRequestId();
      const timer = setTimeout(() => {
        connection.pending.delete(requestId);
        reject(new QueryTimeoutError(connection.node, `${kind}.query`));
      }, timeoutMs);
      timer.unref();
      connection.pending.set(requestId, { kind, resolve, reject, timer });
      const controlCommand = queryCommand(query, requestId, connection.features);
      try {
        this.write(connection, { t: 'command', command: controlCommand });
      } catch (error) {
        clearTimeout(timer);
        connection.pending.delete(requestId);
        reject(error instanceof Error ? error : new Error(describeError(error)));
      }
    });
  }

  /**
   * Every sweep: a Node that did not answer the last ping is gone, however the TCP
   * connection looks; and a Node whose token was removed or rotated since it connected
   * is cut off now rather than whenever it next reconnects.
   */
  private sweep(): void {
    for (const connection of [...this.connections.values()]) {
      const row = this.options.store.nodeByTokenHash(connection.tokenHash);
      if (!row || row.name !== connection.node || row.owner_id !== connection.owner) {
        this.logger.warn('Node\'s token is no longer enrolled; disconnecting it', { node: connection.node });
        connection.socket.close(CLOSE_UNAUTHORISED, 'token revoked');
        if (!row) this.options.state.forget(connection.node);
        continue;
      }
      if (!connection.alive) {
        this.logger.warn('Node missed a ping; dropping it', { node: connection.node });
        connection.socket.terminate();
        continue;
      }
      connection.alive = false;
      try {
        connection.socket.ping();
      } catch {
        // Closing already; the close handler does the rest.
      }
      this.options.store.touchNode(connection.node);
    }
  }

  private write(connection: Connection, frame: HubToNodeFrame): void {
    if (connection.socket.readyState !== connection.socket.OPEN) throw new NodeOfflineError(connection.node);
    connection.socket.send(JSON.stringify(frame));
  }

  /** Do not let a removed, rotated or reassigned enrolment send or receive a command. */
  private current(connection: Connection): boolean {
    const node = this.options.store.nodeByTokenHash(connection.tokenHash);
    return node?.name === connection.node && node.owner_id === connection.owner;
  }
}

function setOf<T>(map: Map<string, Set<T>>, key: string): Set<T> {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  return set;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function rawText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return String(data);
}

function queryCommand(query: NodeQuery, requestId: string, features: ReadonlySet<string>): ControlCommand {
  switch (query.kind) {
    case 'shells': {
      const { action } = query;
      if (action.op === 'open') return command({ type: 'shell.open', request_id: requestId, shell_id: action.shell_id, cwd: action.cwd, cols: action.cols, rows: action.rows, ...(action.login ? { login: action.login } : {}) });
      if (action.op === 'close') return command({ type: 'shell.close', request_id: requestId, shell_id: action.shell_id });
      return command({ type: 'shells.query', request_id: requestId });
    }
    case 'files': return command({ type: 'files.query', request_id: requestId, operation: query.operation });
    case 'attachment': return command({ type: 'attachment.put', request_id: requestId, chunk: query.chunk });
    case 'logs': return command({ type: 'logs.query', request_id: requestId, query: query.query });
    case 'exec': return command({ type: 'exec.run', request_id: requestId, ...query.run });
    case 'inventory':
      // The Hub keeps the Sessions that ended today, so it asks for them wherever it can.
      return command({ type: 'inventory.query', request_id: requestId, ...(features.has('inventory.exited') ? { include_exited: true } : {}) });
    case 'projects':
      return command({ type: 'projects.query', request_id: requestId });
    case 'directories':
      return command({ type: 'directories.query', request_id: requestId, path: query.path });
    case 'agent.skills':
      return command({ type: 'agent.skills.query', request_id: requestId, agent: query.agent, cwd: query.cwd, ...(query.refresh ? { refresh: true } : {}) });
    case 'agent.options':
      return command({ type: 'agent.options.query', request_id: requestId, agent: query.agent, cwd: query.cwd });
    case 'node':
      return command({ type: 'node.query', request_id: requestId });
    case 'agents':
      return query.change
        ? command({ type: 'agents.change', request_id: requestId, change: query.change, ...(query.automatic ? { automatic: true } : {}) })
        : command({ type: 'agents.query', request_id: requestId, ...(query.refresh ? { refresh: true } : {}) });
    case 'sessions':
      return command({
        type: 'sessions.query', request_id: requestId, limit: query.limit ?? null,
        ...(features.has('session.archive') ? { archive: query.archive ?? 'unarchived' } : {}),
      });
    case 'search':
      return command({
        type: 'search.query', request_id: requestId, text: query.text, archive: query.archive,
        project: query.project ?? null, repository: query.repository ?? null, limit: query.limit ?? null,
      });
    case 'history':
      return command({ type: 'history.query', request_id: requestId, session_id: query.sessionId });
    case 'pull_requests':
      return command({ type: 'pull_requests.query', request_id: requestId, session_id: query.sessionId, refresh: query.refresh });
  }
}
