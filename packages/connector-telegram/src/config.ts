import { readFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import type { Logger } from '@boss/protocol';

export interface TelegramConfig {
  /** Never logged, never included in an error message. */
  token: string;
  tokenPath: string | null;
  /**
   * The Operator's numeric Telegram id. Pin this: leaving it unset enables a
   * trust-on-first-use bootstrap, which is convenient and strictly weaker.
   */
  operatorId: number | null;
  chatId: number | null;
  apiBaseUrl: string | null;
  pollTimeoutSeconds: number;
  /** How long after start-up an unconfigured Operator id may still be claimed. */
  bootstrapWindowMs: number;
  /** `InlineKeyboardButton.style` needs Bot API 10.3; off unless asked for. */
  buttonStyles: boolean;
  /** Longer output than this is sent as a file instead of split across messages. */
  documentThresholdChars: number;
  minSendIntervalMs: number;
  /** Shown in messages so a fleet's bots are tellable apart. */
  nodeName: string;
  /**
   * Where a task goes when the Operator just types a message.
   *
   * Unset means ask, every time. That is the safe default rather than the
   * convenient one: a task nobody follows up on, fired at the wrong repository,
   * is discovered by its consequences.
   */
  defaultProject: string | null;
  /**
   * Stream a task's prose as a live draft with a Stop button (`sendMessageDraft`),
   * instead of only a "typing…" indicator. On by default; drafts exist only in
   * private chats, and a chat that refuses one falls back to typing by itself.
   */
  streamDrafts: boolean;
}

export interface ParseOptions {
  logger: Logger;
  env?: NodeJS.ProcessEnv;
}

export class TelegramConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelegramConfigError';
  }
}

const TOKEN_SHAPE = /^\d{5,}:[A-Za-z0-9_-]{20,}$/;

export function parseTelegramConfig(raw: Record<string, unknown>, options: ParseOptions): TelegramConfig {
  const env = options.env ?? process.env;
  const tokenPath = optionalString(raw.tokenPath);
  const { token, source } = resolveToken({ raw, tokenPath, env, logger: options.logger });

  if (!TOKEN_SHAPE.test(token)) {
    // Shape only. Whether it is *valid* is answered by getMe at start-up.
    options.logger.warn('the bot token does not look like a Bot API token', { source });
  }

  const operatorId = optionalNumber(raw.operatorId);
  if (operatorId !== null && !Number.isSafeInteger(operatorId)) {
    throw new TelegramConfigError('connector.operatorId must be an integer (Telegram ids are int64)');
  }
  if (operatorId === null) {
    options.logger.warn(
      'connector.operatorId is not set: the first /start within the bootstrap window will claim this bot',
    );
  }

  return {
    token,
    tokenPath,
    operatorId,
    chatId: optionalNumber(raw.chatId),
    apiBaseUrl: optionalString(raw.apiBaseUrl),
    pollTimeoutSeconds: clampNumber(raw.pollTimeoutSeconds, 45, 1, 50),
    bootstrapWindowMs: clampNumber(raw.bootstrapWindowMs, 15 * 60_000, 0, 24 * 3_600_000),
    buttonStyles: raw.buttonStyles === true,
    documentThresholdChars: clampNumber(raw.documentThresholdChars, 8_000, 1_000, 200_000),
    minSendIntervalMs: clampNumber(raw.minSendIntervalMs, 1_100, 1_000, 10_000),
    nodeName: optionalString(raw.nodeName) ?? hostname(),
    defaultProject: optionalString(raw.defaultProject),
    streamDrafts: raw.streamDrafts !== false,
  };
}

function resolveToken(input: {
  raw: Record<string, unknown>;
  tokenPath: string | null;
  env: NodeJS.ProcessEnv;
  logger: Logger;
}): { token: string; source: string } {
  const { raw, tokenPath, env, logger } = input;

  if (tokenPath) {
    let contents: string;
    try {
      contents = readFileSync(tokenPath, 'utf8');
    } catch (error) {
      throw new TelegramConfigError(`cannot read the bot token from ${tokenPath}: ${(error as Error).message}`);
    }
    // Mode matters: this file is the whole credential (ARCHITECTURE §5).
    try {
      const mode = statSync(tokenPath).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        logger.warn('the bot token file is readable by others; tighten it', {
          path: tokenPath,
          mode: mode.toString(8),
          fix: `chmod 600 ${tokenPath}`,
        });
      }
    } catch {
      // Unreadable metadata is not worth failing a start-up over.
    }
    return { token: contents.trim(), source: tokenPath };
  }

  const fromEnv = env.BOSS_TELEGRAM_TOKEN?.trim();
  if (fromEnv) return { token: fromEnv, source: 'BOSS_TELEGRAM_TOKEN' };

  const inline = optionalString(raw.token);
  if (inline) {
    logger.warn('the bot token is inline in the config file; prefer connector.tokenPath with mode 0600');
    return { token: inline, source: 'config' };
  }

  throw new TelegramConfigError(
    'no bot token: set connector.tokenPath (a file containing the token, mode 0600) or BOSS_TELEGRAM_TOKEN',
  );
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(value, min), max);
}
