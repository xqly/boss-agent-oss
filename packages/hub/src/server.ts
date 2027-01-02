import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { describeError, withSessionDebugIds } from '@boss/protocol';
import type { Logger } from '@boss/protocol';
import { translator } from '@boss/i18n';
import { Accounts } from './accounts.js';
import { handleApi } from './api.js';
import type { ApiContext } from './api.js';
import { callApi } from './api-internal.js';
import type { InternalAnswer, InternalCall } from './api-internal.js';
import { AssistantHost } from './assistant-host.js';
import type { AssistantSignal } from './assistant-host.js';
import { recoverCards } from './assistant-cards.js';
import type { CardDeps } from './assistant-cards.js';
import { CardWatcher } from './assistant-watch.js';
import { AssistantFiles } from './assistant-files.js';
import { AssistantKeys } from './assistant-keys.js';
import { AssistantAccounts } from './assistant-account.js';
import { AssistantPrices } from './assistant-prices.js';
import { ProjectKnowledge } from './knowledge.js';
import { PinKeeper } from './pins.js';
import { deepseekRoot } from '@boss/assistant';
import type { ModelClient } from '@boss/assistant';
import type { HubServerConfig } from './config.js';
import type { ChannelSetup } from './channels.js';
import type { HubSelfUpdate } from './self-update.js';
import type { AndroidOffer } from './android-app.js';
import { HubMetrics } from './hub-metrics.js';
import { serveInstallScript } from './install-script.js';
import { LeaderFollow } from './leader-follow.js';
import { AgentFollow } from './agent-follow.js';
import { EventFeed } from './feed.js';
import { NoopPushSender, PushDispatcher } from './push.js';
import { PushStreams } from './push-stream.js';
import type { PushSender } from './push.js';
import { NodeRegistry, rawText } from './registry.js';
import { isAncestor } from './node-source.js';
import { ShellRelay } from './shell-relay.js';
import { SECURITY_HEADERS } from './csp.js';
import { defaultWebRoot, pageVersion, serveStatic } from './static.js';
import { HubState } from './state.js';
import type { HubStore } from './store.js';
import { bearerToken, tokenScope } from './tokens.js';
import {
  AUTH_LATE,
  CLOSE_FORBIDDEN,
  CLOSE_UNAUTHORISED,
  HQ_HEADER,
  MAX_PAYLOAD_BYTES,
  NODE_PATH,
  SHELL_PATH,
  STREAM_PATH,
  parseClientAuthFrame,
  parseClientPingFrame,
} from './wire.js';
import type { FeedFrame, StreamFrame } from './wire.js';

/**
 * The Hub: one HTTP(S) server carrying the Node link, the Client API, its stream, and
 * the web page.
 *
 * It holds nothing that outlives it but the store: its Users, their sign-ins, and
 * which Nodes are whose, and recent activity. The current picture of Sessions and
 * Approvals is re-read from the Nodes when they reconnect.
 */

export interface HubServerOptions {
  config: HubServerConfig;
  store: HubStore;
  /** Defaults to one over `store` with the standard lifetimes and throttle. */
  accounts?: Accounts;
  logger: Logger;
  version: string;
  build?: import('@boss/protocol').BuildInfo;
  sourceRepository?: string;
  pushSender?: PushSender;
  webRoot?: string;
  pingIntervalMs?: number;
  queryTimeoutMs?: number;
  /** Test seam for the existing Node sampling cadence; production uses one minute. */
  reportIntervalMs?: number;
  /** How long `stop` waits for a Node to answer the close before cutting it off. */
  closeGraceMs?: number;
  decideWaitMs?: number;
  createWaitMs?: number;
  /** How long a stream client has to send its `auth` frame. */
  authTimeoutMs?: number;
  /** Test seams for Shell connections: how long a Node has to attach one, and how far behind one may fall. */
  shellAttachTimeoutMs?: number;
  shellBacklogBytes?: number;
  channels?: ChannelSetup;
  /** Where this Hub's service logs are written, so the Admin can read them from the API. */
  /** Where the files the Operator sends their Secretary are kept (ADR-0038); none in fixtures that do not send any. */
  assistantFilesDir?: string;
  /** Where each account's own Secretary key is kept (ADR-0049); none in fixtures, whose accounts then have no key. */
  assistantKeysDir?: string;
  /** Test seam: what HQ reads DeepSeek's account API, price page and Messages API through. */
  deepseekFetch?: typeof fetch;
  logDirectory?: string;
  /** Updates this Hub from origin/main, installed by the composer. */
  selfUpdate?: HubSelfUpdate;
  /** Test seam: the Assistant's model, instead of DeepSeek. */
  assistantClient?: ModelClient;
  /** The release of the Android app HQ offers its phones (ADR-0048), installed by the composer. */
  android?: AndroidOffer;
}


/** A stream client this far behind is dropped, and resumes with `since` when it returns. */
const MAX_CLIENT_BACKLOG_BYTES = 8 * 1024 * 1024;

interface StreamClient {
  socket: WebSocket;
  alive: boolean;
  userId: string;
  /** The sign-in it came with, re-checked on every ping. */
  tokenHash: string;
  send: (frame: StreamFrame) => void;
}

export class HubServer {
  readonly state: HubState;
  readonly feed: EventFeed;
  readonly registry: NodeRegistry;
  readonly accounts: Accounts;
  readonly metrics: HubMetrics;
  private readonly server: Server;
  private readonly nodeSockets: WebSocketServer;
  private readonly streamSockets: WebSocketServer;
  private readonly shellSockets: WebSocketServer;
  /** Page connections to Shells (ADR-0024). */
  readonly shells: ShellRelay;
  /** Each User's Assistant window (ADR-0032). */
  readonly assistant: AssistantHost;
  /** Each User's Project knowledge (ADR-0033). */
  readonly knowledge: ProjectKnowledge;
  /** Cards waiting on a change that finishes after they were confirmed (ADR-0036). */
  readonly cardWatcher: CardWatcher;
  /** Files the Operator sent their Secretary, kept until a card hands them on (ADR-0038). */
  readonly files: AssistantFiles;
  /** Each account's own Secretary key, model and usage (ADR-0049). */
  readonly assistantKeys: AssistantKeys;
  readonly assistantAccounts: AssistantAccounts;
  /** DeepSeek's prices, read every day, that put a cost on each request. */
  readonly assistantPrices: AssistantPrices;
  /** Brings the Leaders of Users who asked for it along after HQ updates (ADR-0042). */
  readonly follow: LeaderFollow;
  /** Agents HQ keeps updated for the Users who ask (ADR-0050). */
  readonly agentFollow: AgentFollow;
  /** The connections the phone apps hold for their pushes (ADR-0046). */
  readonly pushStreams: PushStreams;
  private filesSweep: NodeJS.Timeout | null = null;
  private readonly clients = new Set<StreamClient>();
  private readonly logger: Logger;
  private readonly webRoot: string;
  private clientPing: NodeJS.Timeout | null = null;

  constructor(private readonly options: HubServerOptions) {
    this.state = new HubState((node, sessionId, resultId) => options.store.hasReadResult(node, sessionId, resultId));
    this.logger = withSessionDebugIds(options.logger, (id, node) => node ? this.registry?.sessionDebugId(node, id) : undefined).child({ component: 'hub' });
    this.webRoot = options.webRoot ?? defaultWebRoot();
    this.accounts = options.accounts ?? new Accounts(options.store);
    this.metrics = new HubMetrics({
      store: options.store, logger: this.logger, version: options.version, startedAt: Date.now(),
    });
    this.feed = new EventFeed(
      options.config.eventBufferSize,
      (error) => this.logger.warn('a stream subscriber threw', { error: describeError(error) }),
      options.store,
    );
    this.pushStreams = new PushStreams({
      pending: (userId) => push.pending(userId, (node) => this.registry.ownsState(node, userId)),
      logger: this.logger.child({ component: 'push' }),
    });
    const push = new PushDispatcher({
      store: options.store,
      state: this.state,
      sender: options.pushSender ?? new NoopPushSender(this.logger.child({ component: 'push' })),
      logger: this.logger,
      i18n: translator(options.config.language),
      direct: this.pushStreams,
    });
    this.registry = new NodeRegistry({
      store: options.store,
      state: this.state,
      feed: this.feed,
      push,
      logger: this.logger,
      hubVersion: options.version,
      ...(options.pingIntervalMs !== undefined ? { pingIntervalMs: options.pingIntervalMs } : {}),
      ...(options.queryTimeoutMs !== undefined ? { queryTimeoutMs: options.queryTimeoutMs } : {}),
      ...(options.reportIntervalMs !== undefined ? { reportIntervalMs: options.reportIntervalMs } : {}),
      ...(options.closeGraceMs !== undefined ? { closeGraceMs: options.closeGraceMs } : {}),
    });

    const handler = (req: IncomingMessage, res: ServerResponse) => void this.onRequest(req, res);
    const { tls } = options.config;
    this.server = tls
      ? createHttpsServer({ cert: readFileSync(tls.certPath), key: readFileSync(tls.keyPath) }, handler)
      : createHttpServer(handler);
    this.nodeSockets = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
    // A client only ever sends one small frame.
    this.streamSockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    // Keystrokes and pastes, split into Node-sized pieces by the relay.
    this.shellSockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    this.shells = new ShellRelay({
      registry: this.registry, accounts: this.accounts, store: options.store, logger: this.logger,
      ...(options.authTimeoutMs !== undefined ? { authTimeoutMs: options.authTimeoutMs } : {}),
      ...(options.shellAttachTimeoutMs !== undefined ? { attachTimeoutMs: options.shellAttachTimeoutMs } : {}),
      ...(options.shellBacklogBytes !== undefined ? { backlogBytes: options.shellBacklogBytes } : {}),
    });
    this.knowledge = new ProjectKnowledge({
      store: options.store, registry: this.registry, state: this.state, feed: this.feed, logger: this.logger.child({ component: 'knowledge' }),
      createWaitMs: options.createWaitMs ?? 5_000,
      changed: (userId) => this.knowledgeChanged(userId),
    });
    this.files = new AssistantFiles(options.assistantFilesDir ?? null, options.store);
    const assistantConfig = options.config.assistant ?? null;
    const deepseekFetch = options.deepseekFetch ? { fetch: options.deepseekFetch } : {};
    this.assistantKeys = new AssistantKeys(options.assistantKeysDir ?? null);
    this.assistantPrices = new AssistantPrices({
      store: options.store, logger: this.logger.child({ component: 'assistant' }),
      enabled: !options.assistantClient && assistantConfig !== null && deepseekRoot(assistantConfig.baseUrl) !== null, ...deepseekFetch,
    });
    this.assistantAccounts = new AssistantAccounts({
      store: options.store, keys: this.assistantKeys, config: assistantConfig, prices: this.assistantPrices,
      logger: this.logger.child({ component: 'assistant' }), ...deepseekFetch,
    });
    this.assistant = new AssistantHost({
      store: options.store, registry: this.registry, state: this.state, logger: this.logger.child({ component: 'assistant' }),
      config: options.config.assistant ?? null,
      publish: (userId, signal) => this.publishAssistant(userId, signal),
      get: (userId, path) => this.call(userId, { method: 'GET', path }),
      // The changes it makes at once run as a confirmed card's do (ADR-0039).
      direct: () => this.cardDeps(),
      files: this.files,
      accounts: this.assistantAccounts,
      build: options.build ?? null,
      ...(options.assistantClient ? { client: options.assistantClient } : {}),
      ...deepseekFetch,
    });
    this.cardWatcher = new CardWatcher(this.cardDeps());
    this.feed.subscribe((frame, owner) => this.cardWatcher.onFeed(frame, owner));
    const pins = new PinKeeper({
      store: options.store, state: this.state, registry: this.registry, logger: this.logger, changed: (userId) => this.pinsChanged(userId),
    });
    this.feed.subscribe((frame, owner) => pins.onFeed(frame, owner));
    this.follow = new LeaderFollow({
      store: options.store, registry: this.registry, feed: this.feed, logger: this.logger,
      i18n: translator(options.config.language),
      ...(options.build ? { build: options.build } : {}),
      ...(options.selfUpdate ? { selfUpdate: options.selfUpdate } : {}),
      ...(options.sourceRepository ? { isAncestor: (ancestor: string, descendant: string) => isAncestor(ancestor, descendant, options.sourceRepository) } : {}),
    });
    this.agentFollow = new AgentFollow({ store: options.store, registry: this.registry, feed: this.feed, logger: this.logger, i18n: translator(options.config.language) });
    this.server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head));
  }

  async start(): Promise<{ host: string; port: number; url: string }> {
    const { host, port } = this.options.config.listen;
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    const address = this.server.address() as AddressInfo;
    // Cards a stopped Hub left starting: their steps say so, and a retry reaches the same Session.
    recoverCards(this.cardDeps());
    // Cards it left confirming settle, and those waiting on a change are watched again.
    this.cardWatcher.start();
    // Files sent to the Secretary go after seven days, now and every six hours.
    const sweep = () => void this.files.sweep().catch((error: unknown) => this.logger.warn('the Secretary\'s old files could not be removed', { error: describeError(error) }));
    sweep();
    this.filesSweep = setInterval(sweep, 6 * 60 * 60_000);
    this.filesSweep.unref();
    // Once, the key HQ's Secretaries shared becomes its only User's own (ADR-0049).
    const shared = this.options.config.assistant?.keyPath;
    if (shared) {
      try {
        const move = this.assistantKeys.moveShared(shared, this.options.store.listUsers());
        if (move) this.logger.info(move.moved ? 'the shared Secretary key is now its only User\'s own' : 'each account adds its own Secretary key; the shared one is no longer read', { user: move.moved, path: shared });
      } catch (error) {
        this.logger.warn('the shared Secretary key could not be moved', { error: describeError(error) });
      }
    }
    this.assistantPrices.start();
    this.assistantAccounts.start();
    // And answers what Users sent just before a restart, as the stopped turn would have.
    this.assistant.resume();
    this.knowledge.start();
    this.metrics.start();
    this.follow.start();
    this.agentFollow.start();
    this.options.android?.start();
    this.clientPing = setInterval(() => this.pingClients(), this.options.pingIntervalMs ?? 30_000);
    this.clientPing.unref();
    const shownHost = address.family === 'IPv6' ? `[${address.address}]` : address.address;
    const url = `${this.options.config.tls ? 'https' : 'http'}://${shownHost}:${address.port}`;
    this.logger.info('Hub listening', { url, nodes: this.options.store.listNodes().length });
    return { host: address.address, port: address.port, url };
  }

  async stop(): Promise<void> {
    if (this.clientPing) clearInterval(this.clientPing);
    this.cardWatcher.stop();
    if (this.filesSweep) clearInterval(this.filesSweep);
    this.assistant.close();
    this.assistantPrices.stop();
    this.assistantAccounts.stop();
    this.knowledge.stop();
    this.metrics.stop();
    this.follow.stop();
    this.agentFollow.stop();
    this.options.android?.stop();
    const nodesClosed = this.registry.close();
    for (const client of this.clients) client.socket.close(1001, 'hub shutting down');
    this.pushStreams.close();
    this.shells.close();
    this.nodeSockets.close();
    this.streamSockets.close();
    this.shellSockets.close();
    await Promise.all([
      nodesClosed,
      new Promise<void>((resolve) => {
        this.server.close(() => resolve());
        this.server.closeAllConnections();
      }),
    ]);
    this.logger.info('Hub stopped');
  }

  /** What a card's Start, Confirm, Retry and watcher reach (ADR-0032, ADR-0036). */
  cardDeps(): CardDeps {
    return {
      store: this.options.store, registry: this.registry, state: this.state, assistant: this.assistant, logger: this.logger,
      createWaitMs: this.options.createWaitMs ?? 5_000, todoChanged: (userId, todoId) => this.todoChanged(userId, todoId),
      call: (accountId, call) => this.call(accountId, call),
      watch: () => this.cardWatcher.poke(),
      files: this.files,
    };
  }

  /** A Node removed from the store while connected is cut off now, not at the next sweep. */
  forgetNode(node: string): void {
    this.registry.disconnect(node);
    this.state.forget(node);
  }

  /**
   * Closes a User's streams whose sign-ins have ended — signed out, their password
   * changed or reset, or the User disabled — now rather than at the next ping.
   */
  revoke(userId: string): void {
    for (const client of this.clients) {
      if (client.userId === userId && !this.accounts.stillSignedIn(client.tokenHash)) {
        client.socket.close(CLOSE_UNAUTHORISED, 'signed out');
      }
    }
    this.pushStreams.sweep((tokenHash) => this.accounts.stillSignedIn(tokenHash), userId);
    this.shells.revoke(userId);
    this.assistant.revoked(userId);
  }

  /** Tells the User's open pages and apps, and nobody else, that one of their Todos changed. */
  todoChanged(userId: string, todoId: string): void {
    const frame: StreamFrame = { t: 'todo.changed', seq: null, hub_epoch: this.feed.epoch, todo_id: todoId, received_at: Date.now() };
    for (const client of this.clients) {
      if (client.userId === userId) client.send(frame);
    }
  }

  /** Tells the User's open pages, and nobody else, that what their Activity shows changed (ADR-0044). */
  notificationsChanged(userId: string): void {
    const frame: StreamFrame = { t: 'notifications.changed', seq: null, hub_epoch: this.feed.epoch, received_at: Date.now() };
    for (const client of this.clients) {
      if (client.userId === userId) client.send(frame);
    }
  }

  /** Tells the User's open pages, and nobody else, that their Projects' knowledge changed. */
  knowledgeChanged(userId: string): void {
    const frame: StreamFrame = { t: 'knowledge.changed', seq: null, hub_epoch: this.feed.epoch, received_at: Date.now() };
    for (const client of this.clients) {
      if (client.userId === userId) client.send(frame);
    }
  }

  /** Tells the User's open pages, and nobody else, that what they pinned changed (ADR-0059). */
  pinsChanged(userId: string): void {
    const frame: StreamFrame = { t: 'pins.changed', seq: null, hub_epoch: this.feed.epoch, received_at: Date.now() };
    for (const client of this.clients) {
      if (client.userId === userId) client.send(frame);
    }
  }

  /** The Assistant's frames go to the User's own streams, as `todo.changed` does, and never into the feed. */
  private publishAssistant(userId: string, signal: AssistantSignal): void {
    const frame = { ...signal, seq: null, hub_epoch: this.feed.epoch } as StreamFrame;
    for (const client of this.clients) {
      if (client.userId === userId) client.send(frame);
    }
  }

  private apiContext: ApiContext | null = null;

  /** The Client API's context, built once: every request, and every call made inside HQ, share it. */
  private api(): ApiContext {
    this.apiContext ??= {
      registry: this.registry,
      state: this.state,
      feed: this.feed,
      store: this.options.store,
      accounts: this.accounts,
      revoke: (userId) => this.revoke(userId),
      todoChanged: (userId, todoId) => this.todoChanged(userId, todoId),
      notificationsChanged: (userId) => this.notificationsChanged(userId),
      pinsChanged: (userId) => this.pinsChanged(userId),
      forgetNode: (node) => this.forgetNode(node),
      version: this.options.version,
      build: this.options.build,
      pageVersion: () => pageVersion(this.webRoot),
      sourceRepository: this.options.sourceRepository,
      logger: this.logger,
      decideWaitMs: this.options.decideWaitMs ?? 5_000,
      createWaitMs: this.options.createWaitMs ?? 5_000,
      channels: this.options.channels,
      metrics: this.metrics,
      logDirectory: this.options.logDirectory,
      selfUpdate: this.options.selfUpdate,
      follow: this.follow,
      assistant: this.assistant,
      knowledge: this.knowledge,
      pushStreams: this.pushStreams,
      ...(this.options.android ? { android: this.options.android } : {}),
      call: (accountId, call) => this.call(accountId, call),
      watchCards: () => this.cardWatcher.poke(),
      assistantFiles: this.files,
      assistantAccounts: this.assistantAccounts,
    };
    return this.apiContext;
  }

  /**
   * The Client API as one account, from inside HQ (ADR-0036): what the Secretary reads
   * and what a confirmed card runs, with that account's powers and no more.
   */
  call(accountId: string, call: InternalCall): Promise<InternalAnswer> {
    return callApi((req, res) => handleApi(req, res, this.api()), accountId, call);
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    res.setHeader(HQ_HEADER, '1');
    try {
      const handled = await handleApi(req, res, this.api()) || await serveInstallScript(req, res, this.options.config);
      if (!handled) await serveStatic(req, res, this.webRoot, this.options.config.language);
    } catch (error) {
      this.logger.error('request failed', { path: req.url, error: describeError(error) });
      if (!res.headersSent) res.writeHead(500).end();
    }
  }

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const path = new URL(req.url ?? '/', 'http://hub.invalid').pathname;
    if (path === NODE_PATH) {
      const token = bearerToken(req.headers.authorization);
      const auth = this.registry.authenticate(token);
      if (!auth) {
        const wrongScope = token !== null && tokenScope(token) === 'user';
        this.logger.warn('refused a Node connection', {
          reason: wrongScope ? 'sign-in token on the Node link' : 'no valid Node token',
          remote: req.socket.remoteAddress,
        });
        return refuse(socket, wrongScope ? 403 : 401);
      }
      this.nodeSockets.handleUpgrade(req, socket, head, (ws) => this.registry.attach(auth.node, auth.owner, auth.tokenHash, ws));
      return;
    }
    if (path === STREAM_PATH) {
      if (!this.originAllowed(req)) {
        this.logger.warn('refused a stream from a foreign origin', { origin: req.headers.origin });
        return refuse(socket, 403);
      }
      this.streamSockets.handleUpgrade(req, socket, head, (ws) => this.onStreamClient(ws, req));
      return;
    }
    if (path === SHELL_PATH) {
      if (!this.originAllowed(req)) {
        this.logger.warn('refused a Shell connection from a foreign origin', { origin: req.headers.origin });
        return refuse(socket, 403);
      }
      this.shellSockets.handleUpgrade(req, socket, head, (ws) => this.shells.accept(ws));
      return;
    }
    refuse(socket, 404);
  }

  /**
   * A browser sends `Origin` on a WebSocket and does not apply CORS to it, so this is
   * the only thing stopping another site open in a User's browser from opening the
   * stream. It would still need a sign-in token — this is the second lock. Native apps
   * send no `Origin`.
   */
  private originAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true;
    if (this.options.config.allowedOrigins.includes(origin.replace(/\/+$/, ''))) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  private onStreamClient(socket: WebSocket, req: IncomingMessage): void {
    const url = new URL(req.url ?? '/', 'http://hub.invalid');
    const since = url.searchParams.get('since');
    const epoch = url.searchParams.get('epoch');
    const requestedRecent = Number(url.searchParams.get('recent'));
    const recent = Number.isSafeInteger(requestedRecent) && requestedRecent > 0 ? Math.min(requestedRecent, 1000) : 0;
    let client: StreamClient | null = null;
    let unsubscribe: (() => void) | null = null;

    const send = (frame: StreamFrame) => {
      if (socket.readyState !== socket.OPEN) return;
      if (socket.bufferedAmount > MAX_CLIENT_BACKLOG_BYTES) {
        this.logger.warn('a stream client fell too far behind; dropping it');
        socket.terminate();
        return;
      }
      socket.send(JSON.stringify(frame));
    };

    const authTimer = setTimeout(() => socket.close(CLOSE_UNAUTHORISED, AUTH_LATE), this.options.authTimeoutMs ?? 5_000);
    authTimer.unref();

    socket.on('message', (data) => {
      if (unsubscribe) {
        // Authenticated already; from here on a client only asks whether the stream is still up.
        const ping = parseClientPingFrame(rawText(data));
        if (ping) send({ t: 'pong', id: ping.id });
        return;
      }
      clearTimeout(authTimer);
      const frame = parseClientAuthFrame(rawText(data));
      const signedIn = frame ? this.accounts.authenticate(frame.token) : null;
      if (!signedIn) {
        socket.close(CLOSE_UNAUTHORISED, 'unauthorised');
        return;
      }
      if (signedIn.user.role !== 'user') {
        socket.close(CLOSE_FORBIDDEN, 'the Admin has no Nodes to follow');
        return;
      }
      const owner = signedIn.user.id;
      client = { socket, alive: true, userId: owner, tokenHash: signedIn.tokenHash, send };
      send({ t: 'hello', hub_epoch: this.feed.epoch, seq: this.feed.seq, now: Date.now(), pings: true });
      // Replay and subscribe in the same tick, so nothing published between them is
      // lost or doubled.
      let replay = since !== null
        ? this.feed.since(Number(since), owner, { epoch })
        : recent > 0 ? this.feed.recent(owner, recent) : null;
      if (replay?.resync) {
        send({ t: 'resync', hub_epoch: replay.hub_epoch, seq: replay.next });
        replay = recent > 0 ? this.feed.recent(owner, recent) : null;
      }
      for (const frame of replay?.frames ?? []) send(frame);
      // Only this User's Nodes: the owner was stamped on each frame as it was published.
      unsubscribe = this.feed.subscribe((frame: FeedFrame, frameOwner) => {
        if (frameOwner === owner) send(frame);
      });
      this.clients.add(client);
    });
    socket.on('pong', () => {
      if (client) client.alive = true;
    });
    socket.on('close', () => {
      clearTimeout(authTimer);
      unsubscribe?.();
      if (client) this.clients.delete(client);
    });
    socket.on('error', (error) => this.logger.debug('stream socket error', { error: describeError(error) }));
  }

  /** Every ping, a client whose sign-in has expired or been revoked is shown out. */
  private pingClients(): void {
    this.shells.sweep();
    this.pushStreams.sweep((tokenHash) => this.accounts.stillSignedIn(tokenHash));
    for (const client of [...this.clients]) {
      if (!this.accounts.stillSignedIn(client.tokenHash)) {
        client.socket.close(CLOSE_UNAUTHORISED, 'signed out');
        continue;
      }
      if (!client.alive) {
        client.socket.terminate();
        continue;
      }
      client.alive = false;
      try {
        client.socket.ping();
      } catch {
        // Closing already.
      }
    }
  }
}

function refuse(socket: Duplex, status: 401 | 403 | 404): void {
  const text = { 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found' }[status];
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
