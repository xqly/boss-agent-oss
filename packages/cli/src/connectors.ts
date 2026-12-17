import { FileAccessError, fileRequester, type FileAccess } from '@boss/protocol';
import { createHash } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { AssistantAccess, KeyValueStore, Logger, NotificationFilter, UpstreamSideLink } from '@boss/protocol';
import { TelegramConnector, parseTelegramConfig } from '@boss/connector-telegram';
import { FeishuConnector, parseFeishuConfig } from '@boss/connector-feishu';
import { DingTalkConnector, parseDingTalkConfig } from '@boss/connector-dingtalk';
import { translator } from '@boss/i18n';

export interface RunningConnector {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface ConnectorConfig {
  kind: string;
  [key: string]: unknown;
}

export interface ConnectorDependencies {
  link: UpstreamSideLink;
  store: KeyValueStore;
  logger: Logger;
  language: string | null;
  baseDir: string;
  /** A fleet upstream is named Hub unless explicitly named in its config. */
  nodeName?: string;
  files?: FileAccess;
  /** The User's choice of what is sent, given only on a Hub (ADR-0029); a Node sends everything. */
  notifications?: NotificationFilter;
  /** The User's Assistant, given only on a Hub that runs one (ADR-0032); Feishu alone talks to it. */
  assistant?: AssistantAccess;
  env?: NodeJS.ProcessEnv;
}

export interface PreparedConnector {
  connector: RunningConnector;
  /** Opaque fingerprint, used only to refuse duplicate consumers on a Hub. */
  credentialKey: string;
  diagnose?(): Promise<{ identity: string | null; operator: string | null }>;
}

/** The composer is the only place a platform is selected, on a Node or on a Hub. */
export function prepareConnector(raw: ConnectorConfig, deps: ConnectorDependencies): PreparedConnector {
  const { link, store, logger, notifications } = deps;
  const env = deps.env ?? process.env;
  const config = resolveConnectorPaths(raw, deps.baseDir, env);
  if (deps.nodeName && !config.nodeName) config.nodeName = deps.nodeName;
  const i18n = translator(deps.language);
  const localRequest = fileRequester(link);
  const localName = String(config.nodeName ?? hostname());
  const files: FileAccess = deps.files ?? {
    nodes: async () => [{ name: localName, online: true }],
    request: (node, operation, signal) => node !== null && node !== localName ? Promise.reject(new FileAccessError('forbidden')) : localRequest(operation, signal),
  };
  if (deps.language !== null && new Intl.Locale(i18n.language).language !== new Intl.Locale(deps.language).language) {
    logger.warn('No catalog for that language, so the bots speak English', { language: deps.language, using: i18n.language });
  }
  const fingerprint = (identity: string) => `${raw.kind}:${createHash('sha256').update(identity).digest('hex')}`;
  switch (raw.kind) {
    case 'telegram': {
      const parsed = parseTelegramConfig(config, { logger, env });
      const connector = new TelegramConnector({ link, store, logger, config: parsed, i18n, files, notifications });
      return {
        connector,
        // The numeric bot identity survives token rotation.
        credentialKey: fingerprint(parsed.token.split(':')[0]!),
        async diagnose() {
          const result = await connector.diagnose();
          return { identity: result.bot, operator: result.operatorId === null ? null : String(result.operatorId) };
        },
      };
    }
    case 'feishu': {
      const parsed = parseFeishuConfig(config, { logger, env });
      const connector = new FeishuConnector({ link, store, logger, config: parsed, i18n, files, notifications, ...(deps.assistant ? { assistant: deps.assistant } : {}) });
      return {
        connector,
        credentialKey: fingerprint(`${parsed.domain}:${parsed.appId}`),
        diagnose: () => connector.diagnose(),
      };
    }
    case 'dingtalk': {
      const parsed = parseDingTalkConfig(config, { logger, env });
      const connector = new DingTalkConnector({ link, store, logger, config: parsed, i18n, files, notifications });
      return {
        connector,
        credentialKey: fingerprint(parsed.clientId),
        diagnose: () => connector.diagnose(),
      };
    }
    default:
      throw new Error(i18n.t('hubConfig.kindUnsupported', { kind: raw.kind }));
  }
}

/** Credential paths are relative to the config that contains them, on either host. */
export function resolveConnectorPaths<T extends ConnectorConfig>(raw: T, baseDir: string, env: NodeJS.ProcessEnv = process.env): T {
  const config = { ...raw };
  for (const key of ['tokenPath', 'appSecretPath', 'clientSecretPath'] as const) {
    const value = raw[key];
    if (typeof value !== 'string' || value.trim() === '') continue;
    const path = value.trim();
    const expanded = path === '~' ? (env.HOME ?? homedir())
      : path.startsWith('~/') ? join(env.HOME ?? homedir(), path.slice(2)) : path;
    Object.assign(config, { [key]: isAbsolute(expanded) ? expanded : resolve(baseDir, expanded) });
  }
  return config;
}
