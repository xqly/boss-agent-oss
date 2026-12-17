import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { NAMES, describeError, type Logger } from '@boss/protocol';
import { CONTAINMENT } from './service.js';
import { commandRunner, properties } from './terminal-service.js';

/**
 * The gateway brings units installed before `CONTAINMENT` (service.ts) to its settings,
 * so that one intern's runaway process is killed alone instead of stopping the Desk, the
 * terminal host or the Leader with everything in it.
 *
 * Like the terminal host, this is the gateway's to do because the restarted gateway is the
 * first new code an update runs (terminal-service.ts says why). It writes one drop-in per
 * unit and reloads the user manager, which applies it to the running unit without a restart.
 *
 * It only replaces defaults: a unit is changed only while its `OOMPolicy` is `stop` or its
 * `MemoryMax` is `infinity`. `systemctl --user edit` writes `override.conf`, which sorts after
 * this drop-in, so a value the Operator sets there wins and is not written over. A Node with
 * no Desk unit predates the Runtime, and its update refuses to adopt one through drop-ins, so
 * it is left alone. Nothing happens unless this process is the installed `boss-leader` service.
 */

export const CONTAINMENT_DROP_IN = '10-boss-containment.conf';

/**
 * - `skipped`: not this gateway's to do: not Linux, not the service, or no Desk unit.
 * - `contained`: every unit already runs with the settings, or with the Operator's own.
 * - `applied`: a drop-in was written or loaded, and the user manager reloaded.
 * - `failed`: systemd could not be read or the drop-in not written.
 */
export type ContainmentOutcome = 'skipped' | 'contained' | 'applied' | 'failed';

export interface EnsureContainmentOptions {
  logger: Logger;
  platform?: NodeJS.Platform;
  /** This process; compared with the `boss-leader` service's main PID. */
  pid?: number;
  env?: NodeJS.ProcessEnv;
  /** Runs a command and resolves with its stdout, rejecting when it fails. */
  run?: (command: string, args: string[]) => Promise<string>;
  /** Where user units and their drop-in directories live. */
  unitDirectory?: string;
  signal?: AbortSignal;
}

/** Never rejects: the gateway's own work goes on without it. */
export async function ensureContainment(options: EnsureContainmentOptions): Promise<ContainmentOutcome> {
  try {
    return await contain(options);
  } catch (error) {
    if (options.signal?.aborted) return 'skipped';
    options.logger.warn('could not stop one runaway process from ending a whole service; see SETUP.md', { error: describeError(error) });
    return 'failed';
  }
}

async function contain(options: EnsureContainmentOptions): Promise<ContainmentOutcome> {
  const env = options.env ?? process.env;
  // INVOCATION_ID only says some systemd unit is an ancestor; the main PID says which.
  if ((options.platform ?? process.platform) !== 'linux' || !env.INVOCATION_ID) return 'skipped';
  const run = options.run ?? commandRunner(options.signal);
  const { units } = NAMES;
  const show = async (unit: string) => properties(await run('systemctl', [
    '--user', 'show', '--property=LoadState', '--property=MainPID', '--property=OOMPolicy',
    '--property=MemoryMax', '--property=DropInPaths', unit,
  ]));
  const leader = await show(units.leader);
  if (Number(leader.MainPID) !== (options.pid ?? process.pid)) return 'skipped';
  const desk = await show(units.desk);
  if (desk.LoadState !== 'loaded') return 'skipped';

  const directory = options.unitDirectory ?? join(homedir(), '.config', 'systemd', 'user');
  const contents = `[Service]\n${Object.entries(CONTAINMENT).map(([key, value]) => `${key}=${value}`).join('\n')}\n`;
  const changed: string[] = [];
  for (const [unit, found] of [[units.desk, desk], [units.terminal, await show(units.terminal)], [units.leader, leader]] as const) {
    if (found.LoadState !== 'loaded' || (found.OOMPolicy !== 'stop' && found.MemoryMax !== 'infinity')) continue;
    const path = join(directory, `${unit}.service.d`, CONTAINMENT_DROP_IN);
    if (readOrNull(path) !== contents) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents, { mode: 0o644 });
    } else if ((found.DropInPaths ?? '').split(/\s+/).includes(path)) {
      // Loaded, and still a default: an override of the Operator's says so.
      continue;
    }
    changed.push(unit);
  }
  if (!changed.length) return 'contained';
  await run('systemctl', ['--user', 'daemon-reload']);
  options.logger.info('a process killed for memory now ends alone, not with its whole service', { units: changed, ...CONTAINMENT });
  return 'applied';
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
