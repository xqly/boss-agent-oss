import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, runtimeSocketPath } from '@boss/daemon';
import { hashToken, parseHubLinkConfig } from '@boss/hub';
import { createLogger } from '@boss/protocol';

export function localNodeConfig(configPath?: string): Record<string, string> {
  const config = loadConfig(configPath);
  if (!config.configPath || !config.hub) throw new Error('hubUpdate.nodeUnavailable');
  const hub = parseHubLinkConfig(config.hub, { baseDir: dirname(config.configPath), logger: createLogger({ write: () => {} }) });
  if (!hub.tokenPath) throw new Error('hubUpdate.nodeUnavailable');
  return { config_path: config.configPath, home: config.home, user_home: process.env.HOME ?? '', socket_path: runtimeSocketPath(config.socketPath), token_hash: hashToken(hub.token) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.stdout.write(JSON.stringify(localNodeConfig(process.argv[2])) + '\n'); }
  catch { process.exitCode = 1; }
}
