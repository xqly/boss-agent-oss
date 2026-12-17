import WebSocket from 'ws';
import type { Logger } from '@boss/protocol';

/**
 * The inbound half of the DingTalk transport: Stream Mode.
 *
 * DingTalk does not push events to a Node behind NAT the way a webhook would.
 * Instead the Node opens an outbound WebSocket to a gateway endpoint it is handed,
 * and events — including the messages a `dtmd://` button makes the client send —
 * arrive down it. This is the whole reason the platform works from a laptop or a
 * home server at all.
 *
 * Kept behind an interface so the Connector never touches a socket, and the tests
 * drive a fake instead. There is only `onMessage`: a button is a message here, not
 * a separate callback (see render.ts).
 */
export interface IncomingMessage {
  messageId?: string;
  staffId: string;
  text: string;
  nick: string | null;
}

export interface GatewayHandlers {
  onMessage: (message: IncomingMessage) => void | Promise<void>;
}

export interface DingTalkGateway {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface StreamGatewayOptions {
  clientId: string;
  clientSecret: string;
  apiBaseUrl?: string | null;
  logger: Logger;
  handlers: GatewayHandlers;
}

const DEFAULT_BASE = 'https://api.dingtalk.com';
const BOT_TOPIC = '/v1.0/im/bot/messages/get';

/** A DingTalk Stream frame, as it arrives over the socket. */
interface StreamFrame {
  specVersion?: string;
  type?: string;
  headers?: { topic?: string; messageId?: string; contentType?: string; eventType?: string };
  data?: string;
}

/** The message payload a bot CALLBACK frame carries in `data` (a JSON string). */
interface BotMessage {
  msgtype?: string;
  text?: { content?: string };
  senderStaffId?: string;
  senderNick?: string;
}

/**
 * The real Stream Mode client, over `ws`.
 *
 * Reconnects on its own: a Node is meant to be left running, and DingTalk cycles
 * the connection periodically and asks it to move on `disconnect`. The backoff is
 * capped so a gateway outage does not turn into a busy-loop.
 */
export class StreamGateway implements DingTalkGateway {
  private readonly base: string;
  private readonly logger: Logger;
  private ws: WebSocket | null = null;
  private stopped = false;
  private backoffMs = 1_000;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private readonly seen = new SeenSet(512);

  constructor(private readonly options: StreamGatewayOptions) {
    this.base = (options.apiBaseUrl ?? DEFAULT_BASE).replace(/\/$/, '');
    this.logger = options.logger.child({ component: 'gateway' });
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.ws?.close();
    this.ws = null;
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    let gateway: { endpoint: string; ticket: string };
    try {
      gateway = await this.open();
    } catch (error) {
      this.logger.warn('could not open a Stream connection; will retry', { error: error instanceof Error ? error.message : String(error) });
      this.scheduleReconnect();
      return;
    }
    // stop() may have run while open() was in flight; it found no timer and no
    // socket to tear down, so dialing now would create a connection nothing can
    // close — and an open socket keeps the process alive past shutdown.
    if (this.stopped) return;

    const socket = new WebSocket(`${gateway.endpoint}?ticket=${encodeURIComponent(gateway.ticket)}`);
    this.ws = socket;
    socket.on('open', () => {
      this.backoffMs = 1_000;
      this.logger.info('Stream connection open');
    });
    socket.on('message', (raw: WebSocket.RawData) => this.onFrame(socket, raw.toString()));
    socket.on('error', (error: Error) => this.logger.warn('Stream socket error', { error: error.message }));
    socket.on('close', () => {
      if (this.ws === socket) this.ws = null;
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async open(): Promise<{ endpoint: string; ticket: string }> {
    const response = await fetch(`${this.base}/v1.0/gateway/connections/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: this.options.clientId,
        clientSecret: this.options.clientSecret,
        subscriptions: [{ type: 'CALLBACK', topic: BOT_TOPIC }],
        ua: 'boss-connector-dingtalk/0.1',
        localIp: '127.0.0.1',
      }),
    });
    const body = (await response.json().catch(() => null)) as { endpoint?: string; ticket?: string; message?: string } | null;
    if (!response.ok || !body?.endpoint || !body?.ticket) {
      throw new Error(body?.message ?? `open failed with status ${response.status}`);
    }
    return { endpoint: body.endpoint, ticket: body.ticket };
  }

  private onFrame(socket: WebSocket, raw: string): void {
    let frame: StreamFrame;
    try {
      frame = JSON.parse(raw) as StreamFrame;
    } catch {
      this.logger.debug('ignoring an unparseable Stream frame');
      return;
    }
    const headers = frame.headers ?? {};

    // Keepalive: the gateway pings, and asks us to move when it is recycling a node.
    if (frame.type === 'SYSTEM') {
      if (headers.topic === 'ping') this.send(socket, headers.messageId, frame.data ?? '{}', 'pong');
      else if (headers.topic === 'disconnect') socket.close();
      return;
    }

    // Everything else is acked so the gateway does not redeliver, whether or not we
    // act on it. A duplicate (same messageId) is acked but dropped.
    const messageId = headers.messageId;
    if (headers.topic === BOT_TOPIC && frame.type === 'CALLBACK') {
      if (messageId && this.seen.has(messageId)) {
        this.send(socket, messageId, '{}');
        return;
      }
      if (messageId) this.seen.add(messageId);
      this.send(socket, messageId, JSON.stringify({}));
      this.deliver(frame.data, messageId);
      return;
    }
    this.send(socket, messageId, '{}');
  }

  private deliver(data: string | undefined, messageId?: string): void {
    if (!data) return;
    let payload: BotMessage;
    try {
      payload = JSON.parse(data) as BotMessage;
    } catch {
      return;
    }
    // Only text: an image or a voice note is not a command, and answering it would
    // be guessing.
    if (payload.msgtype !== 'text' || !payload.senderStaffId) return;
    void this.options.handlers.onMessage({
      messageId,
      staffId: payload.senderStaffId,
      text: payload.text?.content ?? '',
      nick: payload.senderNick ?? null,
    });
  }

  private send(socket: WebSocket, messageId: string | undefined, data: string, topic?: string): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    const headers: Record<string, string> = { contentType: 'application/json' };
    if (messageId) headers.messageId = messageId;
    if (topic) headers.topic = topic;
    socket.send(JSON.stringify({ code: 200, headers, message: 'OK', data }));
  }
}

/** A bounded set of seen message ids, oldest evicted. Stops a redelivery double-acting. */
class SeenSet {
  private readonly ids = new Set<string>();
  constructor(private readonly limit: number) {}
  has(id: string): boolean {
    return this.ids.has(id);
  }
  add(id: string): void {
    this.ids.add(id);
    if (this.ids.size > this.limit) {
      const oldest = this.ids.values().next().value;
      if (oldest !== undefined) this.ids.delete(oldest);
    }
  }
}
