import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/**
 * Telling whether a terminal Session's agent is still there.
 *
 * Its terminal can close, or its agent be killed, without the Session ever saying
 * goodbye: no hook runs for a `SIGKILL` ([research §9]). Left alone, such a Session
 * would be listed as at rest forever. So the Daemon learns the agent's process from the
 * hook that first speaks for it, and looks at that process now and then.
 *
 * A pid is never trusted on its own: the system hands pids out again, so the process's
 * start time is kept with it. An explicit Kill may signal a dedicated terminal agent
 * only after checking that identity again. Shared native servers are never targets,
 * and neither is the Daemon itself or any process it runs under.
 *
 * [research §9]: ../../../docs/research/claude-code-control-surfaces.md
 */
export interface AgentProcess {
  pid: number;
  /** The start time in the platform's own terms: clock ticks since boot, or a date. */
  start: string;
}

export interface ProcessProbe {
  /**
   * The agent behind a hook, given the hook's parent: the nearest ancestor that is the
   * agent's own process, past the shell it runs hooks through and any wrapper the
   * Operator put around them (`CLAUDE_CODE_SHELL_PREFIX`). Null when none is found
   * close by, and then nothing is watched: a guess could retire a Session that is very
   * much alive. Read while the hook is still waiting on the Daemon, because whatever
   * sits between it and the agent is gone once the hook is.
   */
  agentOf(hookParentPid: number): AgentProcess | null;
  /** True while that process runs, false once it is gone, null when it cannot tell. */
  isRunning(process: AgentProcess): boolean | null;
  /**
   * Whether this identity is a dedicated agent that may be signalled: never the
   * Daemon itself, nor a process it runs under.
   */
  canSignal?(process: AgentProcess): boolean;
  /** Signals only this same process, refusing stale or unverifiable identities. */
  signal?(process: AgentProcess, signal: 'SIGTERM' | 'SIGKILL'): boolean;
}

/**
 * What an agent's own process is called: `claude` as Claude Code installs itself, or
 * `node` where it runs as a Node.js script.
 */
const AGENT_NAMES = new Set(['claude', 'node']);

/** How far up to look: hook, shell, a wrapper or two, then the agent. */
const MAX_HOPS = 5;

/** More than any real chain from a process up to init; a bound, not an expectation. */
const MAX_ANCESTORS = 64;

export const systemProcesses: ProcessProbe = {
  agentOf(hookParentPid) {
    let pid: number | null = hookParentPid;
    let scripted: AgentProcess | null = null;
    for (let hop = 0; hop < MAX_HOPS && pid !== null && Number.isInteger(pid) && pid > 1; hop++) {
      const name = commandName(pid);
      if (name === null) break;
      if (AGENT_NAMES.has(name)) {
        const start = startOf(pid);
        if (start === null) break;
        const agent = { pid, start };
        if (name === 'claude' || isClaudeScript(pid)) return agent;
        // Keep the historical liveness fallback for an unfamiliar Node install,
        // but look past Node hook wrappers for the actual agent first. A fallback
        // alone never authorizes signalling that process.
        scripted ??= agent;
      }
      pid = parentOf(pid);
    }
    return scripted;
  },

  isRunning(agent) {
    if (!exists(agent.pid)) return false;
    if (statFields(agent.pid)?.[1] === 'Z') return false;
    const start = startOf(agent.pid);
    if (start === null) return null;
    return start === agent.start;
  },

  canSignal(agent) {
    if (!Number.isInteger(agent.pid) || agent.pid <= 1 || agent.pid === process.pid) return false;
    if (systemProcesses.isRunning(agent) !== true) return false;
    if (commandName(agent.pid) !== 'claude' && !isClaudeScript(agent.pid)) return false;
    // A hook's ancestry can climb into the Daemon's own: when the tests run from
    // Claude Code's shell, that Claude is the nearest `claude` above them. Ending a
    // process the Daemon runs under would end the Daemon too, or the session that
    // started it.
    return !runsUnder(agent.pid);
  },

  signal(agent, signal) {
    if (!systemProcesses.canSignal!(agent)) return false;
    try {
      process.kill(agent.pid, signal);
      return true;
    } catch {
      return false;
    }
  },
};

/**
 * Whether this process descends from `pid`. True as well when the chain cannot be
 * read to its end, because a process this one might run under is never a target.
 */
function runsUnder(pid: number): boolean {
  let at: number | null = process.ppid;
  for (let hop = 0; hop < MAX_ANCESTORS; hop++) {
    if (at === null) return true;
    if (at <= 1) return false;
    if (at === pid) return true;
    at = parentOf(at);
  }
  return true;
}

/** A Node wrapper's arguments may name Claude as a child; only its main script counts. */
function isClaudeScript(pid: number): boolean {
  if (commandName(pid) !== 'node') return false;
  let args: string[];
  try {
    args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
  } catch {
    const command = ps(pid, 'args=');
    if (command === null) return false;
    args = command.split(/\s+/);
  }
  for (let at = 1; at < args.length; at++) {
    const arg = args[at]!;
    if (['-e', '--eval', '-p', '--print'].includes(arg) || /^--(?:eval|print)=/.test(arg)) return false;
    if (['-r', '--require', '--import', '--loader', '--experimental-loader'].includes(arg)) {
      at++;
      continue;
    }
    if (arg === '--') {
      const script = args[at + 1];
      return script !== undefined && claudeScriptPath(script);
    }
    if (arg.startsWith('-')) continue;
    return claudeScriptPath(arg);
  }
  return false;
}

function claudeScriptPath(path: string): boolean {
  return /(?:^|[/\\])claude(?:\.m?js)?$/.test(path) ||
    /(?:^|[/\\])@anthropic-ai[/\\]claude-code[/\\]cli\.m?js$/.test(path);
}

function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // It exists and belongs to someone else: still there.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * `/proc/<pid>/stat` on Linux. Its second field is the command name in parentheses and
 * may itself contain spaces or parentheses, so the fields are counted from the last `)`.
 */
function statFields(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    const open = stat.indexOf('(');
    if (open < 0 || close < 0) return null;
    // [0] is the name; [1] the state, so the parent is [2] and the start time [20].
    return [stat.slice(open + 1, close), ...stat.slice(close + 2).trim().split(/\s+/)];
  } catch {
    return null;
  }
}

function commandName(pid: number): string | null {
  const fields = statFields(pid);
  if (fields) return fields[0]!;
  const name = ps(pid, 'comm=');
  return name === null ? null : (name.split('/').pop() ?? name).replace(/^-/, '');
}

function parentOf(pid: number): number | null {
  const fields = statFields(pid);
  const raw = fields ? fields[2] : ps(pid, 'ppid=');
  const parent = Number(raw);
  return raw !== undefined && raw !== null && Number.isInteger(parent) ? parent : null;
}

function startOf(pid: number): string | null {
  const fields = statFields(pid);
  if (fields) return fields[20] ?? null;
  return ps(pid, 'lstart=');
}

/** Elsewhere, `ps`, which every platform Boss Agent runs on has. */
function ps(pid: number, format: string): string | null {
  try {
    const out = execFileSync('ps', ['-o', format, '-p', String(pid)], { encoding: 'utf8', timeout: 2_000 }).trim();
    return out === '' ? null : out;
  } catch {
    return null;
  }
}
