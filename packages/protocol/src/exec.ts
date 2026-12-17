/**
 * One command run on a Leader, once, for a Proposal the Boss confirmed (ADR-0038). Not a
 * Terminal: nothing is typed into a shell the Boss uses, and nothing it shows is read.
 * The Leader's gateway runs the command itself, non-interactively, in a folder, with a
 * time limit, and answers with what it printed and how it ended.
 */

/** The longest a command may run, and how much of what it prints the Leader keeps. */
export const EXEC_MAX_TIMEOUT_MS = 120_000;
export const EXEC_DEFAULT_TIMEOUT_MS = 60_000;
export const EXEC_OUTPUT_LIMIT = 64 * 1024;
export const EXEC_COMMAND_LIMIT = 4_000;

export type ExecResult =
  | {
    status: 'finished';
    /** Null when it was stopped by a signal. */
    exit_code: number | null;
    signal: string | null;
    timed_out: boolean;
    /** What it printed, stdout and stderr in the order they came, escape codes removed. */
    output: string;
    /** How much it printed in all; more than `output` holds when `truncated`. */
    output_bytes: number;
    truncated: boolean;
    duration_ms: number;
  }
  | { status: 'refused'; error: 'disabled' | 'cwd_unavailable' | 'busy' | 'invalid' };

export function validExecRun(value: { run_id?: unknown; cwd?: unknown; command?: unknown; timeout_ms?: unknown }): boolean {
  return typeof value.run_id === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(value.run_id)
    && typeof value.cwd === 'string' && value.cwd.length > 0 && value.cwd.length <= 4_096 && !value.cwd.includes('\0')
    && typeof value.command === 'string' && value.command.trim().length > 0 && value.command.length <= EXEC_COMMAND_LIMIT && !value.command.includes('\0')
    && Number.isSafeInteger(value.timeout_ms) && (value.timeout_ms as number) >= 1_000 && (value.timeout_ms as number) <= EXEC_MAX_TIMEOUT_MS;
}

export function validExecResult(value: unknown): value is ExecResult {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  if (r.status === 'refused') return ['disabled', 'cwd_unavailable', 'busy', 'invalid'].includes(String(r.error));
  return r.status === 'finished'
    && (r.exit_code === null || Number.isSafeInteger(r.exit_code))
    && (r.signal === null || typeof r.signal === 'string')
    && typeof r.timed_out === 'boolean' && typeof r.output === 'string' && r.output.length <= EXEC_OUTPUT_LIMIT * 2
    && Number.isSafeInteger(r.output_bytes) && typeof r.truncated === 'boolean' && Number.isSafeInteger(r.duration_ms);
}
