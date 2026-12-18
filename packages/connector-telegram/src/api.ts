import type { FileInfo } from '@boss/protocol';
import type { Logger } from '@boss/protocol';
import type {
  AnswerCallbackQueryParams,
  EditMessageTextParams,
  SendMessageDraftParams,
  SendMessageParams,
  TelegramMessage,
  TelegramUpdate,
  TelegramUser,
} from './types.js';

/**
 * A thin Bot API client.
 *
 * Deliberately not a framework. The three things it has to get right are
 * `retry_after` handling, keeping the token out of every error path, and telling
 * 409 apart from everything else — because 409 means another process is polling
 * this token, which is a deployment error rather than a transient one.
 */

export interface BotApiOptions {
  token: string;
  baseUrl?: string;
  logger: Logger;
  fetchImpl?: typeof fetch;
  /** Attempts for retryable failures (429, 5xx, network). */
  maxAttempts?: number;
}

export class TelegramError extends Error {
  constructor(
    readonly method: string,
    readonly statusCode: number,
    readonly description: string,
    readonly retryAfter: number | null,
  ) {
    super(`${method} failed: ${statusCode} ${description}`);
    this.name = 'TelegramError';
  }

  /** Another consumer is polling this token, or a webhook is set. */
  get isConflict(): boolean {
    return this.statusCode === 409;
  }

  get isWebhookConflict(): boolean {
    return this.statusCode === 409 && /webhook is active/i.test(this.description);
  }

  /**
   * The callback query expired before we answered. The window is enforced
   * server-side and is roughly 10 seconds, which is why `answerCallbackQuery` must
   * come before any real work (ARCHITECTURE §4.4).
   */
  get isStaleCallback(): boolean {
    return this.statusCode === 400 && /query is too old|query ID is invalid/i.test(this.description);
  }

  get isRetryable(): boolean {
    return this.statusCode === 429 || this.statusCode >= 500;
  }
}

interface ApiEnvelope<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

export class BotApi {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: Logger;
  private readonly maxAttempts: number;

  constructor(private readonly options: BotApiOptions) {
    this.baseUrl = (options.baseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.logger = options.logger;
    this.maxAttempts = options.maxAttempts ?? 3;
  }

  /**
   * Calls one method.
   *
   * `timeoutMs` must exceed the long-poll timeout for `getUpdates`, and errors
   * never carry the URL, because the URL contains the bot token.
   */
  async call<T>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<T> {
    let attempt = 0;
    for (;;) {
      attempt++;
      try {
        return await this.once<T>(method, params, timeoutMs, signal);
      } catch (error) {
        // A cancelled call is not a failed one. Retrying here would hold shutdown
        // open for the whole backoff, which is what got the Daemon SIGKILLed.
        if (signal?.aborted) throw error;
        const retryable =
          error instanceof TelegramError ? error.isRetryable : !(error instanceof TelegramError);
        if (!retryable || attempt >= this.maxAttempts) throw error;
        const waitMs =
          error instanceof TelegramError && error.retryAfter !== null
            ? error.retryAfter * 1000
            : Math.min(2_000 * attempt, 6_000);
        this.logger.warn('retrying a Bot API call', { method, attempt, wait_ms: waitMs });
        await sleep(waitMs);
      }
    }
  }

  private async once<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    // A `getUpdates` long poll is in flight for up to 45 s. Without forwarding the
    // caller's cancellation to it, shutdown waits the poll out.
    const cancel = (): void => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', cancel, { once: true });
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/bot${this.options.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: controller.signal,
      });
    } catch (error) {
      // Scrub aggressively: a fetch error can echo back the request URL.
      // eslint-disable-next-line preserve-caught-error -- The original cause can contain the bot token.
      throw new Error(`${method} could not reach the Bot API: ${scrub(describe(error), this.options.token)}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }

    const body = (await response.json().catch(() => ({ ok: false, description: 'unparseable response' }))) as ApiEnvelope<T>;
    if (!response.ok || !body.ok) {
      throw new TelegramError(
        method,
        body.error_code ?? response.status,
        body.description ?? response.statusText,
        // `parameters.retry_after` is the authoritative one of the three places
        // this value appears.
        body.parameters?.retry_after ?? headerRetryAfter(response),
      );
    }
    return body.result as T;
  }

  async sendMedia(chatId: number, file: FileInfo, data: Uint8Array, caption = file.name): Promise<'native' | 'file'> {
    const gif = file.mime === 'image/gif';
    const image = file.kind === 'image' && ['image/png', 'image/jpeg', 'image/webp'].includes(file.mime) && file.size <= 10_000_000;
    const audio = file.kind === 'audio' && ['audio/mpeg', 'audio/mp4'].includes(file.mime);
    const voice = file.kind === 'audio' && Buffer.from(data).subarray(0, 8192).includes(Buffer.from('OpusHead'));
    const field = gif ? 'animation' : image ? 'photo' : audio ? 'audio' : voice ? 'voice' : 'document';
    const method = 'send' + field[0]!.toUpperCase() + field.slice(1);
    for (let attempt = 1; ; attempt++) {
      const form = new FormData();
      form.set('chat_id', String(chatId));
      form.set('caption', caption.slice(0, 1024));
      form.set(field, new Blob([new Uint8Array(data)], { type: file.mime }), file.name);
      try {
        const response = await this.fetchImpl(`${this.baseUrl}/bot${this.options.token}/${method}`, { method: 'POST', body: form, signal: AbortSignal.timeout(60_000) });
        const body = await response.json() as ApiEnvelope<TelegramMessage>;
        if (!response.ok || !body.ok) throw new TelegramError(method, body.error_code ?? response.status, body.description ?? 'failed', body.parameters?.retry_after ?? null);
        return field === 'document' ? 'file' : 'native';
      } catch (error) {
        if (error instanceof TelegramError && error.isRetryable && attempt < this.maxAttempts) { await sleep((error.retryAfter ?? attempt) * 1000); continue; }
        if (error instanceof TelegramError) throw error;
        // eslint-disable-next-line preserve-caught-error -- The original cause can contain the bot token.
        throw new Error(`${method} failed: ${scrub(describe(error), this.options.token)}`);
      }
    }
  }

  getMe(): Promise<TelegramUser> {
    return this.call<TelegramUser>('getMe');
  }

  /**
   * `timeout` is clamped to 50 s server-side. Pass a `signal` so a shutdown can
   * cut the long poll short instead of waiting it out.
   */
  getUpdates(
    params: { offset: number; timeout: number; allowed_updates?: string[] },
    signal?: AbortSignal,
  ): Promise<TelegramUpdate[]> {
    return this.call<TelegramUpdate[]>('getUpdates', params, params.timeout * 1000 + 15_000, signal);
  }

  deleteWebhook(dropPendingUpdates = false): Promise<boolean> {
    return this.call<boolean>('deleteWebhook', { drop_pending_updates: dropPendingUpdates });
  }

  sendMessage(params: SendMessageParams): Promise<TelegramMessage> {
    return this.call<TelegramMessage>('sendMessage', params as unknown as Record<string, unknown>);
  }

  editMessageText(params: EditMessageTextParams): Promise<TelegramMessage | boolean> {
    return this.call<TelegramMessage | boolean>('editMessageText', params as unknown as Record<string, unknown>);
  }

  answerCallbackQuery(params: AnswerCallbackQueryParams): Promise<boolean> {
    return this.call<boolean>('answerCallbackQuery', params as unknown as Record<string, unknown>, 10_000);
  }

  sendMessageDraft(params: SendMessageDraftParams): Promise<boolean> {
    return this.call<boolean>('sendMessageDraft', params as unknown as Record<string, unknown>, 10_000);
  }

  sendChatAction(chatId: number, action: 'typing' | 'upload_document'): Promise<boolean> {
    return this.call<boolean>('sendChatAction', { chat_id: chatId, action }, 10_000);
  }

  /**
   * Uploads text as a file. Used for anything that does not belong in a message:
   * full tool payloads, diffs, logs. A real filename matters — clients use it to
   * syntax-highlight the preview.
   */
  async sendDocument(params: {
    chat_id: number;
    filename: string;
    content: string;
    caption?: string;
    reply_to_message_id?: number;
  }): Promise<TelegramMessage> {
    const form = new FormData();
    form.set('chat_id', String(params.chat_id));
    if (params.caption) form.set('caption', params.caption.slice(0, 1024));
    if (params.reply_to_message_id) form.set('reply_to_message_id', String(params.reply_to_message_id));
    form.set('document', new Blob([params.content], { type: 'text/plain' }), params.filename);

    const response = await this.fetchImpl(`${this.baseUrl}/bot${this.options.token}/sendDocument`, {
      method: 'POST',
      body: form,
    }).catch((error: unknown) => {
      throw new Error(`sendDocument could not reach the Bot API: ${scrub(describe(error), this.options.token)}`);
    });
    const body = (await response.json().catch(() => ({ ok: false }))) as ApiEnvelope<TelegramMessage>;
    if (!body.ok) {
      throw new TelegramError('sendDocument', body.error_code ?? response.status, body.description ?? 'failed', null);
    }
    return body.result as TelegramMessage;
  }
}

function headerRetryAfter(response: Response): number | null {
  const header = response.headers.get('retry-after');
  const parsed = header === null ? Number.NaN : Number(header);
  return Number.isFinite(parsed) ? parsed : null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Belt and braces: the token must never reach a log line or an error message. */
export function scrub(text: string, token: string): string {
  return token ? text.split(token).join('<token>') : text;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
