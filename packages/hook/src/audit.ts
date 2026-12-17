import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { bossHome, type HookAuditPhase } from '@boss/protocol';

/**
 * The hook's own account of itself, on local disk.
 *
 * This is not optional instrumentation. A dying `PermissionRequest` hook leaves
 * **no trace** in the agent's transcript — no exit code, no stderr, no record it
 * ran — and the agent's own debug output cannot distinguish a crashed hook from a
 * successful one that printed something unparseable (ARCHITECTURE §4.6). If the Daemon
 * is also gone, this file is the only evidence that anything happened at all,
 * which is exactly the case you most need evidence for.
 */
export interface AuditLog {
  write(phase: HookAuditPhase, detail?: string | null, fields?: Record<string, unknown>): void;
  readonly path: string;
}

/** Past this size the log is moved aside to `<path>.1`, replacing the one there. */
export const AUDIT_ROTATE_BYTES = 1024 * 1024;

/**
 * Takes the home from the protocol's layout rather than the Daemon's path defaults:
 * the hook runs on the hot path of every permission decision and must not pull in
 * the Daemon's dependency tree to work out where its own log lives.
 */
export function defaultAuditPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(bossHome(env), 'hook-audit.log');
}

export function createAuditLog(
  path: string,
  context: Record<string, unknown> = {},
  rotateBytes: number = AUDIT_ROTATE_BYTES,
): AuditLog {
  let usable = true;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  } catch {
    usable = false;
  }
  if (usable) rotateIfLarge(path, rotateBytes);
  return {
    path,
    write(phase, detail, fields) {
      if (!usable) return;
      const line = `${JSON.stringify({ at: Date.now(), pid: process.pid, phase, detail: detail ?? null, ...context, ...fields })}\n`;
      try {
        appendFileSync(path, line, { mode: 0o600 });
      } catch {
        // An unwritable audit log must never turn into a failed Approval.
        usable = false;
      }
    },
  };
}

/**
 * Keeps the log to two generations. Every agent session on the machine runs the hook,
 * so left alone the file grows for as long as the machine does.
 *
 * Checked once per hook process rather than per line: the hook is short-lived, and it
 * sits on the path of every tool call. Two hooks rotating at the same moment can cost
 * the older generation, and nothing else.
 */
function rotateIfLarge(path: string, limit: number): void {
  try {
    if (statSync(path).size < limit) return;
    renameSync(path, `${path}.1`);
  } catch {
    // Not there yet, or another hook rotated it first: either way, nothing to do.
  }
}
