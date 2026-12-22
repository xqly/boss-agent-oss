import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { trustOwnCodexHooks } from '@boss/agent-codex';
import type { DaemonConfig } from '@boss/daemon';
import { OWNER_SENTINEL, describeError, type Logger } from '@boss/protocol';
import { AGENT_KINDS, type AgentKind } from './agent-catalog.js';
import { agentPaths, locateAgent } from './agent-locate.js';
import { readCodexVersion, resolveCodexHooksPath } from './codex-hooks.js';
import { runObserve } from './observe.js';
import { installTerminalWrapper } from './terminal.js';

/** What the installer was told to set up, saved beside the Leader's configuration. */
export interface SetupPolicy {
  observe: boolean;
  persistentTerminal: boolean;
  forms: boolean;
}

export function readSetupPolicy(configPath: string | null, platform: NodeJS.Platform = process.platform): SetupPolicy {
  const defaults: SetupPolicy = { observe: true, persistentTerminal: platform === 'linux', forms: false };
  if (!configPath) return defaults;
  try {
    const saved = JSON.parse(readFileSync(`${configPath}.setup.json`, 'utf8')) as Partial<SetupPolicy>;
    return { ...defaults, ...Object.fromEntries(Object.entries(saved).filter(([, value]) => typeof value === 'boolean')) };
  } catch {
    return defaults;
  }
}

export interface IntegrateOptions {
  config: DaemonConfig;
  env?: NodeJS.ProcessEnv;
  policy?: SetupPolicy;
  platform?: NodeJS.Platform;
  logger?: Pick<Logger, 'warn' | 'info'>;
}

/**
 * What an installed agent needs for its terminal sessions to reach the Boss, as Orca
 * sets it up for each agent it finds (ADR-0050): Boss Agent's hooks, Codex's hook
 * feature and the trust in Boss Agent's own hooks, Codex's shared server, and the
 * Claude wrapper. Tasks Boss Agent starts need none of it. Returns the catalog keys of
 * what is left for the Boss to do, for the installer to print.
 */
export async function integrateAgent(kind: AgentKind, path: string, options: IntegrateOptions): Promise<string[]> {
  const env = { ...(options.env ?? process.env) };
  const platform = options.platform ?? process.platform;
  const policy = options.policy ?? readSetupPolicy(options.config.configPath, platform);
  const configPath = options.config.configPath ?? undefined;
  // Helpers that name the agent bare find this one first.
  const agentEnv = { ...env, PATH: [dirname(path), ...(env.PATH ?? '').split(delimiter)].filter(Boolean).join(delimiter) };
  const pending: string[] = [];
  if (kind === 'codex') {
    if (!policy.observe) return pending;
    const home = env.CODEX_HOME || join(env.HOME || homedir(), '.codex');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const features = await capture(path, ['features', 'list'], agentEnv).catch(() => '');
    if (!/^hooks\s+\S+\s+true\s*$/m.test(features)) await capture(path, ['features', 'enable', 'hooks'], agentEnv);
    runObserve({ install: true, agent: 'codex', configPath, forms: policy.forms, env: agentEnv, codexVersion: () => readCodexVersion(path) });
    try {
      await trustOwnCodexHooks({
        bin: path, env: agentEnv, cwd: env.HOME || homedir(), hooksPath: resolveCodexHooksPath(env),
        owns: (command) => command.includes(`--owner=${OWNER_SENTINEL}`),
      });
    } catch (error) {
      options.logger?.warn('Codex did not keep the trust in Boss Agent\'s hooks', { error: describeError(error) });
      pending.push('setup.hookTrust');
    }
    // Codex's own durable management; an existing shared server is never restarted.
    if (!existsSync(join(home, 'app-server-control', 'app-server-control.sock'))) {
      await capture(path, ['app-server', 'daemon', 'bootstrap'], agentEnv).catch((error: unknown) => {
        options.logger?.warn('could not prepare Codex\'s shared server', { error: describeError(error) });
      });
    }
    return pending;
  }
  if (policy.observe) runObserve({ install: true, agent: 'claude', configPath, forms: policy.forms, env });
  if (policy.persistentTerminal && platform === 'linux') {
    try {
      installTerminalWrapper(options.config, true);
    } catch (error) {
      options.logger?.warn('could not install the Claude terminal wrapper', { error: describeError(error) });
    }
  }
  return pending;
}

/** Integrates every agent the Leader has, for the installer and each update's build. */
export async function integrateAgents(options: IntegrateOptions): Promise<string[]> {
  const env = options.env ?? process.env;
  const paths = agentPaths(env, options.config.home);
  const pending: string[] = [];
  for (const kind of AGENT_KINDS) {
    const command = options.config.agent.perKind[kind]?.bin ?? (options.config.agent.kind === kind && options.config.agent.bin !== kind ? options.config.agent.bin : null);
    const located = locateAgent({ kind, command, paths, platform: options.platform, pathDirs: (env.PATH ?? '').split(delimiter).filter(Boolean) });
    if (!located || !existsSync(located.path)) continue;
    pending.push(...await integrateAgent(kind, located.path, options));
  }
  return pending;
}

function capture(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout: 60_000, env, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error); else resolveOutput(stdout);
    }).stdin?.end();
  });
}
