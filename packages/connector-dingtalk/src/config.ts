import { readFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import type { Logger } from '@boss/protocol';

export interface DingTalkConfig {
  /** The enterprise-internal app's AppKey / Client ID. Not secret; never logged anyway. */
  clientId: string;
  /** Never logged, never included in an error message. */
  clientSecret: string;
  clientSecretPath: string | null;
  /**
   * The robot's code. For an enterprise-internal app robot this is the app's
   * AppKey, which is why it defaults to `clientId`; it is separate in the config
   * because DingTalk treats them as separate concepts and one day they may differ.
   */
  robotCode: string;
  /**
   * The Operator's staff id (userid) in the organisation. Pin this: leaving it
   * unset enables a trust-on-first-use bootstrap, which is convenient and strictly
   * weaker. Nicknames are display strings, not identities (ARCHITECTURE §5).
   */
  operatorStaffId: string | null;
  apiBaseUrl: string | null;
  /** How long after start-up an unconfigured Operator may still be claimed. */
  bootstrapWindowMs: number;
  /**
   * Longer output than this is cut down to a head rather than split across many
   * messages. DingTalk robots have no plain "send a file to this person" call, so
   * unlike Telegram there is no attachment to fall back to — the cut says how much
   * was lost and where the full text lives.
   */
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

export class DingTalkConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DingTalkConfigError';
  }
}

export function parseDingTalkConfig(raw: Record<string, unknown>, options: ParseOptions): DingTalkConfig {
  const env = options.env ?? process.env;

  const clientId = optionalString(raw.clientId) ?? optionalString(raw.appKey);
  if (!clientId) throw new DingTalkConfigError('connector.clientId is required (the app AppKey, ding…/dt…)');

  const clientSecretPath = optionalString(raw.clientSecretPath);
  const clientSecret = resolveSecret({ raw, clientSecretPath, env, logger: options.logger });

  const operatorStaffId = optionalString(raw.operatorStaffId);
  if (operatorStaffId === null) {
    options.logger.warn(
      'connector.operatorStaffId is not set: the first message within the bootstrap window will claim this bot',
    );
  }

  return {
    clientId,
    clientSecret,
    clientSecretPath,
    robotCode: optionalString(raw.robotCode) ?? clientId,
    operatorStaffId,
    apiBaseUrl: optionalString(raw.apiBaseUrl),
    bootstrapWindowMs: clampNumber(raw.bootstrapWindowMs, 15 * 60_000, 0, 24 * 3_600_000),
    documentThresholdChars: clampNumber(raw.documentThresholdChars, 8_000, 1_000, 200_000),
    minSendIntervalMs: clampNumber(raw.minSendIntervalMs, 350, 50, 10_000),
    nodeName: optionalString(raw.nodeName) ?? hostname(),
    defaultProject: optionalString(raw.defaultProject),
  };
}

function resolveSecret(input: {
  raw: Record<string, unknown>;
  clientSecretPath: string | null;
  env: NodeJS.ProcessEnv;
  logger: Logger;
}): string {
  const { raw, clientSecretPath, env, logger } = input;

  if (clientSecretPath) {
    let contents: string;
    try {
      contents = readFileSync(clientSecretPath, 'utf8');
    } catch (error) {
      throw new DingTalkConfigError(`cannot read the client secret from ${clientSecretPath}: ${(error as Error).message}`);
    }
    // Mode matters: this file is the whole credential (ARCHITECTURE §5).
    try {
      const mode = statSync(clientSecretPath).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        logger.warn('the client secret file is readable by others; tighten it', {
          path: clientSecretPath,
          mode: mode.toString(8),
          fix: `chmod 600 ${clientSecretPath}`,
        });
      }
    } catch {
      // Unreadable metadata is not worth failing a start-up over.
    }
    return contents.trim();
  }

  const fromEnv = env.BOSS_DINGTALK_CLIENT_SECRET?.trim();
  if (fromEnv) return fromEnv;

  const inline = optionalString(raw.clientSecret);
  if (inline) {
    logger.warn('the client secret is inline in the config file; prefer connector.clientSecretPath with mode 0600');
    return inline;
  }

  throw new DingTalkConfigError(
    'no client secret: set connector.clientSecretPath (a file containing the secret, mode 0600) or BOSS_DINGTALK_CLIENT_SECRET',
  );
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(value, min), max);
}
