import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentAdapterFactory } from '@boss/protocol';

/**
 * A Claude Code config directory of a test's own, for the suites that run the real
 * binary.
 *
 * Without one, a run uses the Operator's real `~/.claude`: it leaves its transcripts
 * there, and the machine-wide Boss Agent hooks it finds announce the run to the Operator's
 * own Daemon, which puts its Approvals on their phone. This directory carries only what
 * the agent needs to reach its model: the `env` block and `model` of the real settings,
 * which is where a gateway URL and token live, and the login if there is one. No hooks,
 * and no permission rules of the Operator's to change what asks.
 */
export function claudeSandbox(root: string, workdirs: readonly string[], env: NodeJS.ProcessEnv = process.env): string {
  const real = env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
  const dir = join(root, 'claude-config');
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const trusted = { hasTrustDialogAccepted: true, allowedTools: [], history: [] };
  const state = {
    hasCompletedOnboarding: true,
    installMethod: 'test',
    autoUpdates: false,
    projects: Object.fromEntries(workdirs.map((workdir) => [workdir, trusted])),
  };
  writeFileSync(join(dir, '.claude.json'), `${JSON.stringify(state, null, 2)}\n`);

  const settings = readSettings(join(real, 'settings.json'));
  const kept = Object.fromEntries(['env', 'model'].filter((key) => key in settings).map((key) => [key, settings[key]]));
  writeFileSync(join(dir, 'settings.json'), `${JSON.stringify(kept, null, 2)}\n`, { mode: 0o600 });

  const credentials = join(real, '.credentials.json');
  if (existsSync(credentials)) copyFileSync(credentials, join(dir, '.credentials.json'));
  return dir;
}

/** Runs every agent the factory makes against `configDir`. */
export function inClaudeSandbox(factory: AgentAdapterFactory, configDir: string): AgentAdapterFactory {
  return (spec) => factory({ ...spec, env: { ...spec.env, CLAUDE_CONFIG_DIR: configDir } });
}

function readSettings(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
