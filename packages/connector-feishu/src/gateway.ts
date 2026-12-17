import { Domain, EventDispatcher, LoggerLevel, WSClient } from '@larksuiteoapi/node-sdk';
import type { Logger } from '@boss/protocol';
import { safeSdkLogger, sdkHttp } from './sdk.js';

/**
 * The inbound half of the Feishu transport.
 *
 * Feishu's long connection (a WebSocket the bot dials out, so nothing has to be
 * open to the internet) delivers two things this Connector cares about: a text
 * message, and a tap on a card button. Everything else the platform can push —
 * reactions, bot-added, drive comments — is dropped here rather than below the
 * seam. Injectable so the tests drive `deliver*` directly instead of standing up a
 * socket.
 */
export interface FeishuGateway {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** A text message from a user. Non-text messages never reach the Connector. */
export interface IncomingMessage {
  openId: string;
  text: string;
  messageId: string;
}

/**
 * A tap on a card button. `value` is whatever we put on the button — an object,
 * with no size cap worth worrying about, unlike Telegram's 64-byte callback data.
 */
export interface CardAction {
  openId: string;
  messageId: string;
  value: Record<string, unknown>;
}

export interface GatewayHandlers {
  onMessage(message: IncomingMessage): void | Promise<void>;
  onCardAction(action: CardAction): void | Promise<void>;
}

export interface LarkGatewayOptions {
  appId: string;
  appSecret: string;
  domain: 'feishu' | 'lark';
  /** Overrides the domain when set — a self-hosted or proxied gateway. */
  apiBaseUrl?: string | null;
  logger: Logger;
  handlers: GatewayHandlers;
}

interface RawMessageEvent {
  sender?: { sender_id?: { open_id?: string } };
  message?: { message_id?: string; message_type?: string; content?: string };
}

interface RawCardAction {
  operator?: { open_id?: string };
  context?: { open_message_id?: string };
  open_message_id?: string;
  action?: { value?: unknown };
}

/**
 * The real gateway, over `lark.WSClient` + `lark.EventDispatcher`.
 *
 * The dispatcher hands each event to the handler registered under its type and
 * sends the handler's return value back as the acknowledgement. We return nothing:
 * a card tap is acknowledged the instant it is parsed, and everything the Operator
 * sees — the toast is skipped, the outcome lands as a card PATCH — happens after
 * the decision has been round-tripped through the Daemon, long past the three
 * seconds Feishu allows a callback to answer in.
 */
export class LarkGateway implements FeishuGateway {
  private readonly ws: WSClient;
  private readonly dispatcher: EventDispatcher;
  private readonly logger: Logger;
  private readonly handlers: GatewayHandlers;
  private readonly seen = new SeenSet(512);

  constructor(options: LarkGatewayOptions) {
    this.logger = options.logger;
    this.handlers = options.handlers;
    this.ws = new WSClient({
      appId: options.appId,
      appSecret: options.appSecret,
      // The same override the HTTP client honours: on a network that can only
      // reach Feishu through a proxy, an unproxied long connection never
      // establishes and no Operator message or card tap ever arrives.
      domain: options.apiBaseUrl ?? (options.domain === 'lark' ? Domain.Lark : Domain.Feishu),
      loggerLevel: LoggerLevel.error,
      logger: safeSdkLogger(options.logger),
      httpInstance: sdkHttp,
    });
    this.dispatcher = new EventDispatcher({ loggerLevel: LoggerLevel.error, logger: safeSdkLogger(options.logger) });
    this.dispatcher.register({
      'im.message.receive_v1': (data: RawMessageEvent) => this.onRawMessage(data),
      'card.action.trigger': (data: RawCardAction) => this.onRawCardAction(data),
      // The SDK's generated handler map types `im.message.receive_v1` against its
      // full event shape and does not know `card.action.trigger` at all; neither is
      // worth reproducing, so the map is cast once here at the boundary.
    } as unknown as Parameters<EventDispatcher['register']>[0]);
  }

  async start(): Promise<void> {
    await this.ws.start({ eventDispatcher: this.dispatcher });
  }

  async stop(): Promise<void> {
    this.ws.close();
  }

  private async onRawMessage(data: RawMessageEvent): Promise<void> {
    const openId = data.sender?.sender_id?.open_id;
    const messageId = data.message?.message_id;
    if (!openId || !messageId) return;
    // Feishu re-pushes an event whose ack it did not see. The Daemon round-trip a
    // message triggers is not idempotent, so a duplicate must be dropped here.
    if (this.seen.has(messageId)) return;
    this.seen.add(messageId);

    if (data.message?.message_type !== 'text') {
      this.logger.debug('ignoring a non-text message', { type: data.message?.message_type });
      return;
    }
    const text = parseText(data.message.content);
    if (text === null) return;
    await this.handlers.onMessage({ openId, text, messageId });
  }

  /**
   * Every tap is logged, because a button that does nothing has two causes that
   * look the same on the phone: the tap never arrived (the app has no card
   * callback, or not over the long connection), or it arrived and was refused
   * further in. Only the button's kind is logged, never what it carries.
   */
  private async onRawCardAction(data: RawCardAction): Promise<void> {
    const openId = data.operator?.open_id;
    const messageId = data.context?.open_message_id ?? data.open_message_id;
    const value = data.action?.value;
    if (!openId || !messageId || value === null || typeof value !== 'object') {
      this.logger.warn('dropping a card tap without an operator, a message or a value', {
        operator: Boolean(openId),
        message: Boolean(messageId),
        value: value === null ? 'null' : typeof value,
      });
      return;
    }
    const kind = (value as { t?: unknown }).t;
    this.logger.info('card tap received', { message_id: messageId, button: typeof kind === 'string' ? kind : null });
    await this.handlers.onCardAction({ openId, messageId, value: value as Record<string, unknown> });
  }
}

/** Pulls the words out of a text message's `content`, which is a JSON string. */
function parseText(content: string | undefined): string | null {
  if (!content) return null;
  try {
    const parsed = JSON.parse(content) as { text?: unknown };
    return typeof parsed.text === 'string' ? parsed.text.trim() : null;
  } catch {
    return null;
  }
}

/** A bounded set of ids, oldest evicted first. Just enough to catch a re-push. */
class SeenSet {
  private readonly ids = new Set<string>();
  constructor(private readonly max: number) {}
  has(id: string): boolean {
    return this.ids.has(id);
  }
  add(id: string): void {
    this.ids.add(id);
    if (this.ids.size > this.max) {
      const oldest = this.ids.values().next().value;
      if (oldest !== undefined) this.ids.delete(oldest);
    }
  }
}
