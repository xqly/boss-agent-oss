import { readFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import type { Logger } from '@boss/protocol';

export interface FeishuConfig {
  /** The self-built app's id (`cli_…`). Not secret, but never worth logging either. */
  appId: string;
  /** Never logged, never included in an error message. */
  appSecret: string;
  appSecretPath: string | null;
  /**
   * The Operator's `open_id` for this app (`ou_…`). Pin this: leaving it unset
   * enables a trust-on-first-use bootstrap, which is convenient and strictly weaker.
   * Usernames and mobile numbers are not identities here any more than Telegram
   * usernames were (ARCHITECTURE §5); the open_id is per-app and stable.
   */
  operatorOpenId: string | null;
  /**
   * Feishu and Lark are the same platform on two domains with two credential
   * namespaces. `feishu` → open.feishu.cn, `lark` → open.larksuite.com.
   */
  domain: 'feishu' | 'lark';
  apiBaseUrl: string | null;
  /** How long after start-up an unconfigured Operator may still be claimed. */
  bootstrapWindowMs: number;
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
}

export interface ParseOptions {
  logger: Logger;
  env?: NodeJS.ProcessEnv;
}

export class FeishuConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeishuConfigError';
  }
}

export function parseFeishuConfig(raw: Record<string, unknown>, options: ParseOptions): FeishuConfig {
  const env = options.env ?? process.env;

  const appId = optionalString(raw.appId);
  if (!appId) throw new FeishuConfigError('connector.appId is required (the self-built app id, cli_…)');
  if (!appId.startsWith('cli_')) {
    // Shape only. Whether it is *valid* is answered by the first token fetch.
    options.logger.warn('connector.appId does not look like a Feishu app id (expected cli_…)');
  }

  const appSecretPath = optionalString(raw.appSecretPath);
  const appSecret = resolveSecret({ raw, appSecretPath, env, logger: options.logger });

  const operatorOpenId = optionalString(raw.operatorOpenId);
  if (operatorOpenId === null) {
    options.logger.warn(
      'connector.operatorOpenId is not set: the first message within the bootstrap window will claim this bot',
    );
  } else if (!operatorOpenId.startsWith('ou_')) {
    throw new FeishuConfigError('connector.operatorOpenId must be an open_id (ou_…), not a name or a mobile number');
  }

  const domain = raw.domain === 'lark' ? 'lark' : 'feishu';
  if (raw.domain !== undefined && raw.domain !== 'feishu' && raw.domain !== 'lark') {
    throw new FeishuConfigError('connector.domain must be "feishu" or "lark"');
  }

  return {
    appId,
    appSecret,
    appSecretPath,
    operatorOpenId,
    domain,
    apiBaseUrl: optionalString(raw.apiBaseUrl),
    bootstrapWindowMs: clampNumber(raw.bootstrapWindowMs, 15 * 60_000, 0, 24 * 3_600_000),
    documentThresholdChars: clampNumber(raw.documentThresholdChars, 8_000, 1_000, 200_000),
    minSendIntervalMs: clampNumber(raw.minSendIntervalMs, 250, 50, 10_000),
    nodeName: optionalString(raw.nodeName) ?? hostname(),
    defaultProject: optionalString(raw.defaultProject),
  };
}

function resolveSecret(input: {
  raw: Record<string, unknown>;
  appSecretPath: string | null;
  env: NodeJS.ProcessEnv;
  logger: Logger;
}): string {
  const { raw, appSecretPath, env, logger } = input;

  if (appSecretPath) {
    let contents: string;
    try {
      contents = readFileSync(appSecretPath, 'utf8');
    } catch (error) {
      throw new FeishuConfigError(`cannot read the app secret from ${appSecretPath}: ${(error as Error).message}`);
    }
    // Mode matters: this file is the whole credential (ARCHITECTURE §5).
    try {
      const mode = statSync(appSecretPath).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        logger.warn('the app secret file is readable by others; tighten it', {
          path: appSecretPath,
          mode: mode.toString(8),
          fix: `chmod 600 ${appSecretPath}`,
        });
      }
    } catch {
      // Unreadable metadata is not worth failing a start-up over.
    }
    return contents.trim();
  }

  const fromEnv = env.BOSS_FEISHU_APP_SECRET?.trim();
  if (fromEnv) return fromEnv;

  const inline = optionalString(raw.appSecret);
  if (inline) {
    logger.warn('the app secret is inline in the config file; prefer connector.appSecretPath with mode 0600');
    return inline;
  }

  throw new FeishuConfigError(
    'no app secret: set connector.appSecretPath (a file containing the secret, mode 0600) or BOSS_FEISHU_APP_SECRET',
  );
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(value, min), max);
}
