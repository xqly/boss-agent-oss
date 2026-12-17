import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { NAMES, bossHome } from '@boss/protocol';

/**
 * All of Boss Agent's own state lives under one directory, `~/.boss`, overridable with
 * `BOSS_HOME` (`bossHome` in the protocol package). The socket path in particular must
 * be derivable without reading the config, because a hook installed into a project's
 * settings file has to be able to name it at install time and keep naming it correctly
 * afterwards.
 */
export { bossHome };

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.BOSS_CONFIG?.trim();
  if (override) return expandHome(override, env);
  return join(bossHome(env), 'config.json');
}

export function defaultSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(bossHome(env), 'daemon.sock');
}

export function defaultDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(bossHome(env), NAMES.database);
}

/** Where the hook writes its own account of itself (ARCHITECTURE §4.6). */
export function defaultAuditLogPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(bossHome(env), 'hook-audit.log');
}

export function expandHome(path: string, env: NodeJS.ProcessEnv = process.env): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  if (path.startsWith('$HOME/')) return join(env.HOME ?? homedir(), path.slice(6));
  return path;
}

/** Expands `~`, then resolves anything still relative against `baseDir`. */
export function resolveFrom(baseDir: string, path: string, env: NodeJS.ProcessEnv = process.env): string {
  const expanded = expandHome(path, env);
  return isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
}
