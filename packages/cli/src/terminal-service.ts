import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { terminalRoot } from '@boss/agent-claude';
import { loadConfig, type DaemonConfig } from '@boss/daemon';
import { NAMES, describeError, type Logger } from '@boss/protocol';
import { runService } from './service.js';
import type { ShellHost } from './shell-host.js';

/**
 * The gateway makes sure of the terminal host its Shells live in (ADR-0024).
 *
 * The host is its own user service, `boss-terminal`, so that Shells outlive the gateway
 * and the Runtime. An update cannot install it: it runs the update steps of the build it
 * replaces, so a step added there would reach a Node one update late. The first new code
 * an update runs is the restarted gateway, which therefore installs and starts the host
 * when it starts, through the user manager so the host keeps its own cgroup.
 *
 * It only ever adds what is missing. A running host is never restarted, and a unit the
 * Operator disabled or masked is left alone. Nothing happens unless this process is the
 * installed `boss-leader` service: a gateway run in a terminal, or a test, never writes a unit.
 */

const ACTIVE = new Set(['active', 'activating', 'reloading', 'refreshing']);
const ENABLED = new Set(['enabled', 'enabled-runtime']);
const POLL_MS = 500;

/**
 * - `skipped`: not this gateway's to do: not Linux, no Hub, Shells off, or not the service.
 * - `ready`: the host is running.
 * - `no_tools`: tmux 3.4 or newer, or flock, is missing, so nothing was installed.
 * - `installed`: the unit was missing; it was written, enabled and started.
 * - `started`: the enabled unit was not running and was started.
 * - `left`: the unit is disabled, masked or otherwise not this gateway's to start.
 * - `waiting`: the unit is running but its host did not answer in time.
 * - `failed`: installing or starting it did not bring the host up.
 */
export type TerminalHostOutcome = 'skipped' | 'ready' | 'no_tools' | 'installed' | 'started' | 'left' | 'waiting' | 'failed';

export interface EnsureTerminalHostOptions {
  config: Pick<DaemonConfig, 'configPath' | 'socketPath' | 'shells' | 'hub'>;
  host: Pick<ShellHost, 'status' | 'socket'>;
  logger: Logger;
  platform?: NodeJS.Platform;
  /** This process; compared with the `boss-leader` service's main PID. */
  pid?: number;
  env?: NodeJS.ProcessEnv;
  /** Runs a command and resolves with its stdout, rejecting when it fails. */
  run?: (command: string, args: string[]) => Promise<string>;
  /** Writes the unit file unless one is already there, and says whether it wrote it. */
  write?: (path: string, contents: string) => boolean;
  /** The private directory a host started with this config and environment would use. */
  hostRoot?: (configPath: string, env: NodeJS.ProcessEnv) => string;
  sleep?: (ms: number) => Promise<void>;
  /** Aborted when the gateway stops. */
  signal?: AbortSignal;
  /** How long the host is given to answer after it is started. */
  readyWithinMs?: number;
}

/** Never rejects: Shells are optional, and the gateway's own work goes on without them. */
export async function ensureTerminalHost(options: EnsureTerminalHostOptions): Promise<TerminalHostOutcome> {
  try {
    return await ensure(options);
  } catch (error) {
    if (options.signal?.aborted) return 'skipped';
    options.logger.warn(`could not install or start the terminal host; see journalctl --user -u ${NAMES.units.terminal}`, { error: describeError(error) });
    return 'failed';
  }
}

async function ensure(options: EnsureTerminalHostOptions): Promise<TerminalHostOutcome> {
  const { config, host, logger } = options;
  const env = options.env ?? process.env;
  const configPath = config.configPath;
  const { units } = NAMES;
  // INVOCATION_ID only says some systemd unit is an ancestor: Shells and agent tasks
  // inherit it too. The main PID below is what says that unit is this gateway's.
  if ((options.platform ?? process.platform) !== 'linux' || !config.hub || !config.shells || !env.INVOCATION_ID || !configPath) return 'skipped';
  const status = await host.status();
  if (status === 'ready') return 'ready';
  if (status === 'tmux_missing') {
    // `boss terminal start` refuses without it, and the unit would restart it every two seconds.
    logger.warn('the terminal host for Shells needs tmux 3.4 or newer; nothing was installed');
    return 'no_tools';
  }
  if (status !== 'host_stopped') return 'skipped';

  const run = options.run ?? commandRunner(options.signal);
  let mainPid: string;
  try {
    mainPid = (await run('systemctl', ['--user', 'show', '--property=MainPID', '--value', units.leader])).trim();
  } catch (error) {
    logger.debug('left the terminal host alone: the Leader service could not be read', { error: describeError(error) });
    return 'skipped';
  }
  if (Number(mainPid) !== (options.pid ?? process.pid)) {
    logger.debug('left the terminal host alone: this gateway is not the Leader service', { main_pid: mainPid });
    return 'skipped';
  }
  try {
    await run('flock', ['--version']);
  } catch {
    logger.warn('the terminal host for Shells needs flock from util-linux; nothing was installed');
    return 'no_tools';
  }

  const unit = properties(await run('systemctl', ['--user', 'show', '--property=LoadState', '--property=UnitFileState', '--property=ActiveState', units.terminal]));
  const load = unit.LoadState ?? '';
  const active = unit.ActiveState ?? '';
  const file = unit.UnitFileState ?? '';
  let outcome: 'installed' | 'started' | 'ready';
  if (load === 'not-found') {
    const absolute = resolve(configPath);
    // The host must look for its tmux server where this gateway does. `--config` names
    // the same file; BOSS_HOME is the one variable that still moves the socket.
    const carried: NodeJS.ProcessEnv = { HOME: env.HOME, ...(env.BOSS_HOME?.trim() ? { BOSS_HOME: env.BOSS_HOME } : {}) };
    const expected = terminalRoot(config.socketPath);
    const actual = (options.hostRoot ?? ((path, hostEnv) => terminalRoot(loadConfig(path, hostEnv).socketPath)))(absolute, carried);
    if (actual !== expected) {
      logger.warn('did not install the terminal host: its service would use another directory than this gateway; install it by hand', { expected, actual });
      return 'failed';
    }
    const service = runService({ terminal: true, platform: 'linux', configPath: absolute, env: carried });
    // A unit file already there but not yet loaded is kept as it is, then enabled.
    const wrote = (options.write ?? writeNew)(service.path, service.contents);
    // `enable` reloads the user manager itself. A separate daemon-reload first would leave,
    // if this gateway died between the two, a loaded and disabled unit that every later
    // start would take for the Operator's choice.
    await run('systemctl', ['--user', 'enable', '--now', units.terminal]);
    logger.info(wrote ? 'installed and started the terminal host for Shells' : 'enabled and started the terminal host for Shells', { unit: service.path });
    outcome = 'installed';
  } else if (load !== 'loaded') {
    logger.info(`left the terminal host alone: ${units.terminal} is ${load || 'unknown'}`, { load_state: load });
    return 'left';
  } else if (ACTIVE.has(active)) {
    // Running, or on its way: never restarted, since that would end every Shell in it.
    outcome = 'ready';
  } else if ((active === 'inactive' || active === 'failed') && ENABLED.has(file)) {
    // Enabled means wanted; a reboot would start it too. A failed unit may have hit its
    // start limit, which only reset-failed lifts.
    if (active === 'failed') await run('systemctl', ['--user', 'reset-failed', units.terminal]);
    await run('systemctl', ['--user', 'start', units.terminal]);
    logger.info('started the terminal host for Shells', { was: active });
    outcome = 'started';
  } else {
    logger.info(`left the terminal host alone: ${units.terminal} is ${file || active || 'unknown'}; systemctl --user enable --now ${units.terminal} starts it`, {
      unit_file_state: file, active_state: active,
    });
    return 'left';
  }

  const sleep = options.sleep ?? ((ms: number) => delay(ms, undefined, { signal: options.signal }));
  const attempts = Math.max(1, Math.ceil((options.readyWithinMs ?? 15_000) / POLL_MS));
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await host.status() === 'ready') return outcome;
    if (options.signal?.aborted) return 'skipped';
    await sleep(POLL_MS);
  }
  logger.warn(`the terminal host did not answer; see journalctl --user -u ${units.terminal}`, { socket: host.socket });
  return outcome === 'ready' ? 'waiting' : 'failed';
}

/** `systemctl show`'s `Key=Value` lines. */
export function properties(output: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const line of output.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) found[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return found;
}

export function commandRunner(signal?: AbortSignal): (command: string, args: string[]) => Promise<string> {
  const exec = promisify(execFile);
  return async (command, args) => (await exec(command, args, { encoding: 'utf8', timeout: 30_000, ...(signal ? { signal } : {}) })).stdout;
}

function writeNew(path: string, contents: string): boolean {
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, contents, { mode: 0o644, flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}
