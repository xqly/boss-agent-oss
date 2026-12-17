import { dirname } from 'node:path';
import { assistantAccess, nodeFiles, notificationFilter, HubConfigError, HubControlLink, hubHome, type HubConnectorConfig, type HubServer, type HubServerConfig, type HubStore } from '@boss/hub';
import type { Logger } from '@boss/protocol';
import { translator } from '@boss/i18n';
import { prepareConnector, type PreparedConnector, type RunningConnector } from './connectors.js';

export interface HubConnectorDependencies {
  server: HubServer;
  store: HubStore;
  logger: Logger;
  prepare?: typeof prepareConnector;
}

/** One isolated runtime, also used when a User saves account settings on the page. */
export function prepareHubConnector(
  config: HubServerConfig,
  raw: HubConnectorConfig,
  deps: HubConnectorDependencies,
): PreparedConnector {
  const { server, store, logger } = deps;
  const user = store.userByName(raw.user);
  if (!user || user.role !== 'user' || user.disabled_at !== null) {
    throw new HubConfigError(translator(config.language).t('hubConfig.userUnavailable', { user: raw.user }));
  }
  const bridge = new HubControlLink({
    userId: user.id, store, registry: server.registry, state: server.state, feed: server.feed, logger,
  });
  try {
    const prepared = (deps.prepare ?? prepareConnector)(raw, {
      link: bridge.link,
      store: store.keyValueStore(user.id, raw.kind),
      logger: logger.child({ user: user.username, connector: raw.kind }),
      language: config.language,
      baseDir: config.configPath ? dirname(config.configPath) : hubHome(),
      nodeName: 'Hub',
      files: nodeFiles(store, server.registry, user.id, config.publicUrl ?? null),
      notifications: notificationFilter(store, user.id),
      // Typed text goes to the User's Assistant whenever the Hub can run it (ADR-0032).
      ...(raw.kind === 'feishu' ? {
        assistant: assistantAccess({
          store, registry: server.registry, state: server.state, assistant: server.assistant, logger: logger.child({ user: user.username, connector: raw.kind }),
          createWaitMs: 5_000, todoChanged: (userId, todoId) => server.todoChanged(userId, todoId),
          call: (accountId, call) => server.call(accountId, call), watch: () => server.cardWatcher.poke(), files: server.files,
        }, user.id, `hub:${user.username}`),
      } : {}),
    });
    return {
      credentialKey: prepared.credentialKey,
      diagnose: prepared.diagnose,
      connector: {
        async start() {
          await prepared.connector.start();
          bridge.start();
        },
        async stop() {
          bridge.close();
          await prepared.connector.stop();
        },
      },
    };
  } catch (error) {
    bridge.close();
    throw error;
  }
}

/** Connectors live in the composer; the Hub itself knows only Control links. */
export function buildHubConnectors(
  config: HubServerConfig,
  deps: HubConnectorDependencies,
): RunningConnector[] {
  const i18n = translator(config.language);
  const runtimes: RunningConnector[] = [];
  const credentials = new Set<string>();
  try {
    for (const raw of config.connectors) {
      if (raw.enabled === false) continue;
      const { connector, credentialKey } = prepareHubConnector(config, raw, deps);
      // Keep every prepared link in cleanup, including the duplicate just found.
      runtimes.push(connector);
      if (credentials.has(credentialKey)) {
        throw new HubConfigError(i18n.t('hubConfig.credentialDuplicate', { kind: raw.kind }));
      }
      credentials.add(credentialKey);
    }
    return runtimes;
  } catch (error) {
    for (const runtime of runtimes) void runtime.stop().catch(() => {});
    throw error;
  }
}
