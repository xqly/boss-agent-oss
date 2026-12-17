import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { EXEC_MAX_TIMEOUT_MS, EXEC_OUTPUT_LIMIT, validExecRun } from '@boss/protocol';
import type { ExecResult, ExecRunCommand, Logger } from '@boss/protocol';

/**
 * Runs one command on this Leader for a Proposal the Boss confirmed (ADR-0038). Not a
 * Terminal: no tmux, no screen, nothing typed into a shell the Boss uses. The command
 * runs once per run id, in its folder, through the account's login shell with nothing
 * on its input and no terminal, and is stopped, with everything it started, at its time
 * limit. What it prints comes back with its escape codes removed, the start and the end
 * of it kept when it prints more than the limit.
 */

const MAX_RUNNING = 4;
/** How long a finished run's answer is kept, so a repeated run id answers it again. */
const REMEMBER_MS = 10 * 60_000;
const KILL_GRACE_MS = 5_000;
const HEAD_BYTES = 16 * 1024;
const TAIL_BYTES = EXEC_OUTPUT_LIMIT - HEAD_BYTES;
// eslint-disable-next-line no-control-regex -- Terminal escape codes are control characters.
const ESCAPES = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

export interface CommandRunnerOptions {
  /** The Leader's `commands` setting: false refuses every run. */
  enabled: boolean;
  logger: Logger;
  /** Test seams. */
  shell?: string;
  env?: NodeJS.ProcessEnv;
}

export class CommandRunner {
  private readonly runs = new Map<string, { result: Promise<ExecResult>; at: number }>();
  private running = 0;

  constructor(private readonly options: CommandRunnerOptions) {}

  run(command: Pick<ExecRunCommand, 'run_id' | 'cwd' | 'command' | 'timeout_ms'>): Promise<ExecResult> {
    this.forget();
    const known = this.runs.get(command.run_id);
    if (known) return known.result;
    if (!validExecRun(command)) return Promise.resolve({ status: 'refused', error: 'invalid' });
    if (!this.options.enabled) return Promise.resolve({ status: 'refused', error: 'disabled' });
    if (this.running >= MAX_RUNNING) return Promise.resolve({ status: 'refused', error: 'busy' });
    const result = this.start(command);
    this.runs.set(command.run_id, { result, at: Date.now() });
    return result;
  }

  private forget(now = Date.now()): void {
    for (const [id, run] of this.runs) if (now - run.at > REMEMBER_MS) this.runs.delete(id);
  }

  private async start(command: Pick<ExecRunCommand, 'run_id' | 'cwd' | 'command' | 'timeout_ms'>): Promise<ExecResult> {
    const cwd = resolveFolder(command.cwd);
    const folder = cwd ? await stat(cwd).catch(() => null) : null;
    if (!cwd || !folder?.isDirectory()) return { status: 'refused', error: 'cwd_unavailable' };
    this.running++;
    const started = Date.now();
    this.options.logger.info('a confirmed command started', { run: command.run_id, cwd });
    try {
      return await new Promise<ExecResult>((resolve) => {
        const child = spawn(this.options.shell ?? process.env.SHELL ?? '/bin/sh', ['-lc', command.command], {
          cwd, env: cleanEnvironment(this.options.env ?? process.env), stdio: ['ignore', 'pipe', 'pipe'], detached: true,
        });
        const output = new Capture();
        child.stdout.on('data', (chunk: Buffer) => output.add(chunk));
        child.stderr.on('data', (chunk: Buffer) => output.add(chunk));
        let timedOut = false;
        let killer: NodeJS.Timeout | undefined;
        const timer = setTimeout(() => {
          timedOut = true;
          signalGroup(child.pid, 'SIGTERM');
          killer = setTimeout(() => signalGroup(child.pid, 'SIGKILL'), KILL_GRACE_MS);
        }, Math.min(command.timeout_ms, EXEC_MAX_TIMEOUT_MS));
        const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
          clearTimeout(timer);
          clearTimeout(killer);
          // Whatever it left behind in its group goes with it.
          signalGroup(child.pid, 'SIGKILL');
          const { text, bytes, truncated } = output.result();
          resolve({ status: 'finished', exit_code: exitCode, signal, timed_out: timedOut, output: text, output_bytes: bytes, truncated, duration_ms: Date.now() - started });
        };
        child.once('error', () => finish(127, null));
        child.once('close', (code, signal) => finish(code, signal));
      });
    } finally {
      this.running--;
      this.options.logger.info('a confirmed command ended', { run: command.run_id, ms: Date.now() - started });
    }
  }
}

/** `~` and `~/…` in the Leader account's home; anything else must be absolute. */
function resolveFolder(path: string): string | null {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return isAbsolute(path) ? path : null;
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

/** The account's environment, without Boss Agent's own, and with nothing that waits on a terminal. */
function cleanEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith('BOSS_') || name.startsWith('TMUX') || name.startsWith('CLAUDE') || name === 'INVOCATION_ID') continue;
    out[name] = value;
  }
  return { ...out, TERM: 'dumb', NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' };
}

/** What a run printed: the first 16 KiB and the last 48, its escape codes removed. */
class Capture {
  private readonly head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  private total = 0;

  add(chunk: Buffer): void {
    this.total += chunk.length;
    if (this.headBytes < HEAD_BYTES) {
      const take = chunk.subarray(0, HEAD_BYTES - this.headBytes);
      this.head.push(take);
      this.headBytes += take.length;
      chunk = chunk.subarray(take.length);
    }
    if (!chunk.length) return;
    this.tail.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes - (this.tail[0]?.length ?? 0) >= TAIL_BYTES) this.tailBytes -= this.tail.shift()!.length;
  }

  result(): { text: string; bytes: number; truncated: boolean } {
    const head = Buffer.concat(this.head).toString('utf8');
    let tail = Buffer.concat(this.tail);
    const truncated = this.total > this.headBytes + tail.length || tail.length > TAIL_BYTES;
    if (tail.length > TAIL_BYTES) tail = tail.subarray(tail.length - TAIL_BYTES);
    const joined = truncated ? `${head}\n…\n${tail.toString('utf8')}` : head + tail.toString('utf8');
    return { text: joined.replace(ESCAPES, '').replace(/\r(?!\n)/g, '\n'), bytes: this.total, truncated };
  }
}
