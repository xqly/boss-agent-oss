import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/**
 * Detecting that the agent went away while we were blocked.
 *
 * Needed because of an asymmetry that is easy to miss: sending the agent
 * `SIGTERM` reaps this whole process tree, but `SIGKILL` **orphans** it — the
 * hook is reparented to PID 1 and runs happily to completion, holding a
 * decision open for a Session that no longer exists (ARCHITECTURE §4.5).
 *
 * The naive check — "has my parent died?" — is not enough, because hooks may be
 * run through a shell, in which case the shell is the parent and it survives its
 * own parent's death. So the ancestor chain is captured once at start-up and
 * each of those pids is then watched. Depth 2 covers both `agent → hook` and
 * `agent → sh -c → hook`; going further up would start watching the Operator's
 * terminal and login shell, where an exit says nothing about the agent.
 */

export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but belongs to somebody else. Still alive.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function parentOf(pid: number): number | null {
  const fromProc = parentFromProc(pid);
  if (fromProc !== null) return fromProc;
  return parentFromPs(pid);
}

function parentFromProc(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Field 2 is the executable name in parentheses and may itself contain
    // spaces and parentheses, so anchor on the *last* ')'.
    const tail = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    const ppid = Number(tail[1]);
    return Number.isInteger(ppid) ? ppid : null;
  } catch {
    return null;
  }
}

function parentFromPs(pid: number): number | null {
  try {
    const out = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: 2_000 });
    const ppid = Number(out.trim());
    return Number.isInteger(ppid) ? ppid : null;
  } catch {
    return null;
  }
}

export function captureAncestors(startPid: number, depth = 2): number[] {
  const chain: number[] = [];
  let current: number | null = startPid;
  for (let step = 0; step < depth && current !== null && current > 1; step++) {
    chain.push(current);
    current = parentOf(current);
  }
  return chain;
}

export interface OrphanWatchOptions {
  intervalMs?: number;
  depth?: number;
  onOrphaned: (detail: string) => void;
}

export interface OrphanWatch {
  readonly ancestors: number[];
  stop(): void;
}

export function startOrphanWatch(options: OrphanWatchOptions): OrphanWatch {
  const intervalMs = options.intervalMs ?? 2_000;
  const initialParent = process.ppid;
  const ancestors = captureAncestors(initialParent, options.depth ?? 2);

  const timer = setInterval(() => {
    if (process.ppid !== initialParent) {
      finish(`reparented from ${initialParent} to ${process.ppid}`);
      return;
    }
    for (const pid of ancestors) {
      if (!isAlive(pid)) {
        finish(`ancestor ${pid} is gone`);
        return;
      }
    }
  }, intervalMs);
  // Do not let this timer alone keep the process alive: while parked, the socket
  // is what holds us open, and once that closes we should exit either way.
  timer.unref();

  let done = false;
  function finish(detail: string): void {
    if (done) return;
    done = true;
    clearInterval(timer);
    options.onOrphaned(detail);
  }

  return {
    ancestors,
    stop: () => {
      done = true;
      clearInterval(timer);
    },
  };
}
