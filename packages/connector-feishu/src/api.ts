import type { FileInfo } from '@boss/protocol';
import { AppType, Client, Domain, LoggerLevel } from '@larksuiteoapi/node-sdk';
import type { Logger } from '@boss/protocol';
import { safeSdkLogger, sdkHttp } from './sdk.js';

/**
 * The outbound half of the Feishu transport, as the Connector uses it.
 *
 * Deliberately small, and deliberately an interface: the Connector never touches
 * `lark.Client` directly, so the tests inject a recording fake and the SDK's
 * token management, retries and multipart plumbing stay in one place. What each
 * method *says* — the card copy — is decided above this seam and shared with the
 * other Connectors (`@boss/connector-common`); this file only knows how to put a
 * card on a wire.
 */
export interface FeishuApi {
  sendMedia?(openId: string, file: FileInfo, data: Uint8Array): Promise<'native' | 'file' | 'unsupported'>;
  /** Send an interactive card to an open_id. The id it returns is what a later PATCH needs. */
  sendCard(openId: string, card: unknown): Promise<SentMessage | null>;
  /** Replace a card's content — how an Approval's buttons are stripped and its verdict shown. */
  updateCard(messageId: string, card: unknown): Promise<void>;
  /** Upload text as a file and send it. Used for anything too big to belong in a card. */
  sendFile(openId: string, filename: string, content: string): Promise<void>;
  /** The bot's own display name, for `boss doctor`. null when the app could not be reached. */
  botName(): Promise<string | null>;
}

export interface SentMessage {
  messageId: string;
}

/** A Feishu OpenAPI error with the business `code`/`msg` surfaced, never the secret. */
export class FeishuError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | null,
    readonly detail: string,
  ) {
    super(`${method} failed${code === null ? '' : ` (code ${code})`}: ${detail}`);
    this.name = 'FeishuError';
  }
}

export interface LarkApiOptions {
  appId: string;
  appSecret: string;
  domain: 'feishu' | 'lark';
  /** Overrides the domain when set — a self-hosted or proxied gateway. */
  apiBaseUrl?: string | null;
  logger: Logger;
}

/**
 * The real client, over `@larksuiteoapi/node-sdk`.
 *
 * The SDK owns the tenant_access_token (fetch, cache, refresh) and the HTTP
 * retries, which is the whole reason to depend on it rather than sign requests by
 * hand. Its own logger is turned down to `error`: at `info` it narrates every token
 * refresh, and that is the Daemon's log to keep clean.
 */
export class LarkApi implements FeishuApi {
  private readonly client: Client;

  constructor(options: LarkApiOptions) {
    this.client = new Client({
      appId: options.appId,
      appSecret: options.appSecret,
      appType: AppType.SelfBuild,
      domain: options.apiBaseUrl ?? (options.domain === 'lark' ? Domain.Lark : Domain.Feishu),
      loggerLevel: LoggerLevel.error,
      logger: safeSdkLogger(options.logger),
      httpInstance: sdkHttp,
    });
  }

  async sendCard(openId: string, card: unknown): Promise<SentMessage | null> {
    const result = await this.call('im.message.create', () =>
      this.client.im.message.create({
        params: { receive_id_type: 'open_id' },
        data: { receive_id: openId, msg_type: 'interactive', content: JSON.stringify(card) },
      }),
    );
    const messageId = result?.data?.message_id;
    return messageId ? { messageId } : null;
  }

  async updateCard(messageId: string, card: unknown): Promise<void> {
    await this.call('im.message.patch', () =>
      this.client.im.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card) } }),
    );
  }

  async sendFile(openId: string, filename: string, content: string): Promise<void> {
    // `stream` is the generic file type; the extension on `file_name` is what a
    // client uses to pick an icon and a preview, so it has to be a real one.
    const uploaded = await this.call('im.file.create', () =>
      this.client.im.file.create({
        data: { file_type: 'stream', file_name: filename, file: Buffer.from(content, 'utf8') },
      }),
    );
    const fileKey = uploaded?.file_key;
    if (!fileKey) throw new FeishuError('im.file.create', null, 'no file_key in the upload response');
    await this.call('im.message.create', () =>
      this.client.im.message.create({
        params: { receive_id_type: 'open_id' },
        data: { receive_id: openId, msg_type: 'file', content: JSON.stringify({ file_key: fileKey }) },
      }),
    );
  }

  async sendMedia(openId: string, file: FileInfo, data: Uint8Array): Promise<'native' | 'file'> {
    const bytes = Buffer.from(data);
    if (file.kind === 'image' && file.size <= 10_000_000 && file.mime !== 'image/avif') {
      const uploaded = await this.call('im.image.create', () => this.client.im.image.create({ data: { image_type: 'message', image: bytes } }));
      if (!uploaded?.image_key) throw new FeishuError('im.image.create', null, 'no image_key');
      await this.call('im.message.create', () => this.client.im.message.create({ params: { receive_id_type: 'open_id' }, data: {
        receive_id: openId, msg_type: 'image', content: JSON.stringify({ image_key: uploaded.image_key }),
      } }));
      return 'native';
    }
    const audio = file.kind === 'audio' && bytes.subarray(0, 8192).includes(Buffer.from('OpusHead'));
    const uploaded = await this.call('im.file.create', () => this.client.im.file.create({ data: {
      file_type: audio ? 'opus' : 'stream', file_name: file.name, file: bytes,
    } }));
    if (!uploaded?.file_key) throw new FeishuError('im.file.create', null, 'no file_key');
    await this.call('im.message.create', () => this.client.im.message.create({ params: { receive_id_type: 'open_id' }, data: {
      receive_id: openId, msg_type: audio ? 'audio' : 'file', content: JSON.stringify({ file_key: uploaded.file_key }),
    } }));
    return audio ? 'native' : 'file';
  }

  async botName(): Promise<string | null> {
    // The one identity call the SDK does not wrap in a typed resource. tenant token
    // only, so it is the cheapest possible proof that the credential works.
    const body = await this.client.request<{ bot?: { app_name?: string } }>({
      method: 'GET',
      url: '/open-apis/bot/v3/info',
    });
    return body?.bot?.app_name ?? null;
  }

  /**
   * Runs one SDK call, turning a non-zero business code into a thrown FeishuError.
   * `T` is left open because not every SDK method returns the `{code,msg,data}`
   * envelope — `im.file.create` resolves straight to `{file_key}` — so the envelope
   * is read structurally rather than required by the signature.
   */
  private async call<T>(method: string, run: () => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await run();
    } catch (error) {
      throw new FeishuError(method, null, describe(error));
    }
    const envelope = result as { code?: unknown; msg?: unknown } | null;
    if (envelope && typeof envelope.code === 'number' && envelope.code !== 0) {
      throw new FeishuError(method, envelope.code, typeof envelope.msg === 'string' ? envelope.msg : 'unknown error');
    }
    return result;
  }
}

function describe(error: unknown): string {
  if (error && typeof error === 'object') {
    // The SDK wraps OpenAPI failures; the useful part is response.data.
    const response = (error as { response?: { data?: { code?: number; msg?: string } } }).response;
    if (response?.data?.msg) return `${response.data.msg}${response.data.code ? ` (code ${response.data.code})` : ''}`;
  }
  return error instanceof Error ? error.message : String(error);
}
