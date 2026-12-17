import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { WebSocket } from 'ws';
import { QUERY_RESULT_TYPES, describeError, isControlCommand } from '@boss/protocol';
import type { ControlEvent, Logger, UpstreamSideLink } from '@boss/protocol';
import type { HubLinkConfig } from './config.js';
import { rawText } from './registry.js';
import {
  CLOSE_BAD_PROTOCOL,
  CLOSE_SUPERSEDED,
  CLOSE_UNAUTHORISED,
  MAX_PAYLOAD_BYTES,
  NODE_FEATURES,
  NODE_PROTOCOL_VERSION,
  parseHubFrame,
} from './wire.js';
import type { NodeToHubFrame } from './wire.js';

/**
 * A Node's link to its Hub: the upstream end of the Daemon's Control link, carried
 * over a WebSocket the Node dials out on.
 *
 * Not a Connector. A Connector translates the Control Protocol into an IM platform's
 * vocabulary; this carries it unchanged to somewhere else — the other half of what
 * `link.ts` promised when it said the link would one day run over a socket.
 *
 * The Hub being unreachable is normal — it restarts, the network blinks — and never
 * stops the Node. The client keeps dialling, and holds what the Daemon says meanwhile
 * so the Hub's feed is not missing it. It does not hold on to commands in the other
 * direction: those are the Hub's to refuse while the Node is away.
 */

export interface HubClientOptions {
  execution?: {
    source(): string | null;
    features(): string[];
    acknowledge(cursor: { source: string; seq: number }): void;
    replay(cursor: { source: string; seq: number } | null, ready: () => void): void;
  };
  link: UpstreamSideLink;
  config: HubLinkConfig;
  logger: Logger;
  version: string;
  build?: import('@boss/protocol').BuildInfo;
  updateSupported?: boolean;
  /** Features this process answers itself, announced beside the execution service's. */
  localFeatures?: readonly string[];
  /** Told true once the Hub has welcomed this Node, false when that link is lost or stopped. */
  onLink?: (up: boolean) => void;
  /** Most events held while the Hub is away. */
  outboxLimit?: number;
  outboxBytes?: number;
  pingIntervalMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** How long stop() waits for what is already sent to leave. */
  flushTimeoutMs?: number;
}

export interface HubDiagnosis {
  ok: boolean;
  hub: string;
  /** The Hub's version, from /health, or null when it could not be reached. */
  hubVersion: string | null;
  /** The name this Node's token is enrolled as, or null when it was not accepted. */
  node: string | null;
  problems: string[];
}

/**
 * Never held while offline. A Turn's progress arrives again whole as `turn.output`, and
 * nobody is watching live; a Shell viewer's events belong to a page connection that the
 * lost link has already ended (ADR-0024).
 */
const LIVE_ONLY = new Set<ControlEvent['type']>(['turn.delta', 'turn.activity', 'shell.attached', 'shell.output', 'shell.detached']);

interface Held {
  event: ControlEvent;
  bytes: number;
}

export class HubClient {
  private readonly logger: Logger;
  private ws: WebSocket | null = null;
  private welcomed = false;
  private executionReady = false;
  private executionReplayRequested = false;
  private executionCursor: { source: string; seq: number } | null = null;
  private stopped = true;
  private backoffMs: number;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private alive = true;
  private unsubscribe: (() => void) | null = null;
  private outbox: Held[] = [];
  private outboxSize = 0;
  /** Something was dropped since the Hub last heard from us. Told in the next hello. */
  private gap = false;
  /** Set by a close the Hub meant: do not hammer it. */
  private refused = false;
  private nodeName: string | null = null;

  constructor(private readonly options: HubClientOptions) {
    this.logger = options.logger.child({ component: 'hub-client' });
    this.backoffMs = options.minBackoffMs ?? 1_000;
  }

  resync(): void { this.ws?.terminate(); }

  get connected(): boolean {
    return this.welcomed;
  }

  /** Bytes written to the Hub and not yet sent, so a fast producer can wait for them. */
  get bufferedAmount(): number {
    return this.ws?.bufferedAmount ?? 0;
  }

  /** The name the Hub knows this Node by, once it has said. */
  get node(): string | null {
    return this.nodeName;
  }

  /** Held events, for tests and for `doctor`. */
  get held(): number {
    return this.outbox.length;
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    // Subscribe now, not on connect: the link keeps a backlog until someone listens,
    // and everything the Daemon says from here on must be either sent or held.
    this.unsubscribe = this.options.link.onMessage((e) => this.forward(e));
    this.pingTimer = setInterval(() => this.ping(), this.options.pingIntervalMs ?? 30_000);
    this.pingTimer.unref();
    this.connect();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;

    const socket = this.ws;
    this.ws = null;
    const wasWelcomed = this.welcomed;
    this.welcomed = false;
    if (wasWelcomed) this.tellLink(false);
    if (!socket) return;
    // The Daemon's last words — Approvals abandoned by its own shutdown — were written
    // just before this. Give them a moment to leave.
    const deadline = Date.now() + (this.options.flushTimeoutMs ?? 2_000);
    while (socket.readyState === WebSocket.OPEN && socket.bufferedAmount > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise<void>((resolve) => {
      if (socket.readyState === WebSocket.CLOSED) return resolve();
      const timer = setTimeout(() => {
        socket.terminate();
        resolve();
      }, 1_000);
      timer.unref();
      socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.close(1000, 'node stopping');
    });
  }

  /** For `boss doctor`: is the Hub there, and does it take this Node's token? */
  async diagnose(timeoutMs = 5_000): Promise<HubDiagnosis> {
    const { config } = this.options;
    const problems: string[] = [];
    let hubVersion: string | null = null;
    let node: string | null = null;
    try {
      const health = await getJson(`${config.httpBase}/api/v1/health`, { ca: this.ca(), timeoutMs });
      if (health.status === 200 && typeof health.body?.version === 'string') hubVersion = health.body.version;
      else problems.push(`${config.httpBase}/api/v1/health answered ${health.status}; is that a Boss Agent HQ?`);
    } catch (error) {
      problems.push(`cannot reach the Hub at ${config.httpBase}: ${describeError(error)}`);
    }
    if (problems.length === 0) {
      try {
        const whoami = await getJson(`${config.httpBase}/node/v1/whoami`, { ca: this.ca(), timeoutMs, token: config.token });
        if (whoami.status === 200 && typeof whoami.body?.node === 'string') node = whoami.body.node;
        else if (whoami.status === 401) problems.push('the Hub does not recognise this Node\'s token (was it removed, or rotated?)');
        else problems.push(`the Hub refused this Node's token (${whoami.status})`);
      } catch (error) {
        problems.push(`whoami failed: ${describeError(error)}`);
      }
    }
    return { ok: problems.length === 0, hub: config.url, hubVersion, node, problems };
  }

  /* ── internals ───────────────────────────────────────────────────────── */

  private connect(): void {
    if (this.stopped) return;
    const { config } = this.options;
    let socket: WebSocket;
    try {
      socket = new WebSocket(config.nodeUrl, {
        headers: { Authorization: `Bearer ${config.token}` },
        maxPayload: MAX_PAYLOAD_BYTES,
        handshakeTimeout: 10_000,
        ...(this.ca() ? { ca: this.ca()! } : {}),
      });
    } catch (error) {
      this.logger.warn('could not dial the Hub; will retry', { error: describeError(error) });
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;
    this.alive = true;
    socket.on('open', () => {
      this.write(socket, { t: 'hello', proto: NODE_PROTOCOL_VERSION, boss_version: this.options.version, gap: this.gap, features: [...(this.options.execution?.features() ?? NODE_FEATURES), ...(this.options.updateSupported ? ['node.update'] : []), ...(this.options.localFeatures ?? [])], ...(this.options.execution?.source() ? { execution_source: this.options.execution.source()! } : {}), ...(this.options.build ? { build: this.options.build } : {}) });
    });
    socket.on('message', (data) => this.onFrame(socket, rawText(data)));
    socket.on('pong', () => {
      this.alive = true;
    });
    socket.on('error', (error) => {
      const refusedWith = /Unexpected server response: (\d+)/.exec(error.message)?.[1];
      if (refusedWith === '401' || refusedWith === '403') {
        this.refused = true;
        this.logger.error('the Hub refused this Node\'s token; check hub.tokenPath, or re-enrol with "boss hq add-leader"', {
          status: Number(refusedWith),
        });
      } else {
        this.logger.warn('Hub connection error', { error: error.message });
      }
    });
    socket.on('close', (code, reason) => this.onClose(socket, code, reason.toString()));
  }

  private onFrame(socket: WebSocket, raw: string): void {
    if (socket !== this.ws) return;
    const frame = parseHubFrame(raw);
    if (!frame) {
      this.logger.warn('dropped a malformed frame from the Hub');
      return;
    }
    if (frame.t === 'welcome') {
      this.welcomed = true;
      this.refused = false;
      this.backoffMs = this.options.minBackoffMs ?? 1_000;
      this.nodeName = frame.node;
      const skewMs = Date.now() - frame.now;
      this.logger.info('connected to the Hub', { node: frame.node, held: this.outbox.length, ...(Math.abs(skewMs) > 5_000 ? { skewMs } : {}) });
      this.flush(socket);
      this.executionReady = false;
      this.executionReplayRequested = false;
      this.executionCursor = frame.execution_ack ?? null;
      this.tellLink(true);
      return;
    }
    if (!this.welcomed) return;
    if (frame.t === 'execution.ack') { this.options.execution?.acknowledge(frame.cursor); return; }
    if (!isControlCommand(frame.command)) {
      this.logger.warn('dropped an unknown command from the Hub', { type: (frame.command as { type?: unknown }).type });
      return;
    }
    this.options.link.send(frame.command);
  }

  private onClose(socket: WebSocket, code: number, reason: string): void {
    if (this.ws !== socket) return;
    this.ws = null;
    const wasWelcomed = this.welcomed;
    this.welcomed = false;
    if (wasWelcomed) this.tellLink(false);
    if (this.stopped) return;
    if (code === CLOSE_SUPERSEDED) {
      this.refused = true;
      this.logger.error('another process connected to the Hub as this Node; is this token in use twice?', { reason });
    } else if (code === CLOSE_UNAUTHORISED) {
      this.refused = true;
      this.logger.error('the Hub revoked this Node\'s token', { reason });
    } else if (code === CLOSE_BAD_PROTOCOL) {
      this.refused = true;
      this.logger.error('HQ speaks another link version; upgrade Boss Agent on one side', { reason });
    } else if (wasWelcomed) {
      this.logger.warn('lost the Hub; reconnecting', { code });
    }
    this.scheduleReconnect();
  }

  private tellLink(up: boolean): void {
    try {
      this.options.onLink?.(up);
    } catch (error) {
      this.logger.warn('a link listener threw', { error: describeError(error) });
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const max = this.options.maxBackoffMs ?? 30_000;
    // A refusal will not change on its own in a second. Wait the longest, and keep the
    // log readable.
    const delay = this.refused ? max : this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, max);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref();
  }

  /** The delay the next reconnect would wait. For tests. */
  get nextBackoffMs(): number {
    return this.refused ? (this.options.maxBackoffMs ?? 30_000) : this.backoffMs;
  }

  private forward(e: ControlEvent): void {
    if (e.delivery && this.options.execution && (!this.welcomed || !this.executionReady)) return;
    const socket = this.ws;
    if (this.welcomed && socket && socket.readyState === WebSocket.OPEN) {
      this.write(socket, { t: 'event', event: e });
      if (e.type === 'inventory.result' && this.options.execution && !this.executionReplayRequested) {
        // Install the current snapshot on the Hub before any replayed history.
        this.executionReplayRequested = true;
        this.options.execution.replay(this.executionCursor, () => { if (this.ws === socket && this.welcomed) this.executionReady = true; });
      }
      return;
    }
    this.hold(e);
  }

  /**
   * Keeps an event for when the Hub is back, oldest dropped first when there is too
   * much. A notice is the last thing dropped: it is often the only record of why
   * something the Operator asked for did not happen.
   */
  hold(e: ControlEvent): void {
    if (e.delivery && this.options.execution) return;
    if (LIVE_ONLY.has(e.type) || QUERY_RESULT_TYPES.has(e.type)) return;
    const bytes = Buffer.byteLength(JSON.stringify(e));
    this.outbox.push({ event: e, bytes });
    this.outboxSize += bytes;
    const limit = this.options.outboxLimit ?? 1_000;
    const byteLimit = this.options.outboxBytes ?? 8 * 1024 * 1024;
    while (this.outbox.length > limit || this.outboxSize > byteLimit) {
      let index = this.outbox.findIndex((held) => held.event.type !== 'notice');
      if (index === -1) index = 0;
      const [dropped] = this.outbox.splice(index, 1);
      this.outboxSize -= dropped!.bytes;
      if (!this.gap) this.logger.warn('the Hub has been away too long; dropping the oldest held events');
      this.gap = true;
    }
  }

  private flush(socket: WebSocket): void {
    const held = this.outbox;
    this.outbox = [];
    this.outboxSize = 0;
    for (const { event } of held) this.write(socket, { t: 'event', event });
    // The hello that reported the gap has been sent and answered.
    this.gap = false;
  }

  private ping(): void {
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (!this.alive) {
      this.logger.warn('the Hub missed a ping; reconnecting');
      socket.terminate();
      return;
    }
    this.alive = false;
    try {
      socket.ping();
    } catch {
      // Closing already.
    }
  }

  private write(socket: WebSocket, frame: NodeToHubFrame): void {
    try {
      socket.send(JSON.stringify(frame));
    } catch (error) {
      this.logger.warn('could not write to the Hub', { error: describeError(error) });
    }
  }

  private caCache: Buffer | null | undefined;

  private ca(): Buffer | null {
    if (this.caCache !== undefined) return this.caCache;
    const path = this.options.config.caPath;
    this.caCache = path ? readFileSync(path) : null;
    return this.caCache;
  }
}

/** A small GET that honours a private CA, which the global fetch does not take. */
function getJson(
  url: string,
  options: { ca: Buffer | null; timeoutMs: number; token?: string },
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = request(
      target,
      {
        method: 'GET',
        headers: options.token ? { Authorization: `Bearer ${options.token}` } : {},
        ...(options.ca ? { ca: options.ca } : {}),
        timeout: options.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          let body: Record<string, unknown> | null;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          } catch {
            body = null;
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`no answer in ${options.timeoutMs} ms`)));
    req.on('error', reject);
    req.end();
  });
}
