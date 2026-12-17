import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { OWNER_SENTINEL } from '@boss/protocol';

/**
 * Editing somebody else's settings file, safely.
 *
 * This is the single highest-risk file in the project, and not because of
 * anything subtle: the file we are editing is the same one that holds the user's
 * auth token, their MCP server list and their plugin configuration. Two surveyed
 * projects in this category swallow a parse error, return `{}`, and overwrite the
 * lot. One of them ships that in its installer.
 *
 * So the rules, in order of how much damage breaking them does (ARCHITECTURE §4.8):
 *
 * 1. A file we cannot parse, or whose root is not an object, means **abort and
 *    write nothing**. Never "start fresh".
 * 2. Back up unconditionally before any write, and keep the last three.
 * 3. Take an advisory lock across read-modify-write. Claude Code writes this file
 *    too, and no surveyed project locks it.
 * 4. Write atomically: temp file in the same directory, fsync, rename.
 * 5. Every type guard defaults to *keeping* data it does not recognise.
 * 6. If the result is identical, do not write at all — the user's formatting is
 *    theirs.
 */

export type HookEventName = 'PermissionRequest' | 'Stop' | 'StopFailure' | 'SessionStart' | 'UserPromptSubmit' | 'SessionEnd' | 'Elicitation';

export interface CommandHook {
  type: 'command';
  command: string;
  timeout?: number;
}

export interface HookMatcherGroup {
  matcher?: string;
  hooks?: unknown[];
}

export interface InstallPlan {
  /** Event name → the exact command line to install. */
  commands: Partial<Record<HookEventName, string>>;
  /**
   * Whether `PermissionRequest` gets a `matcher: "*"`.
   *
   * Claude Code wants one. Codex accepts a group without one — which is the shape
   * that was actually observed working — and an untested matcher on a file that
   * gates every tool call is not worth the guess.
   */
  useMatcher?: boolean;
  /**
   * The literal, path-independent ownership marker. Not a path substring (breaks
   * when the package moves), not an exact command match (breaks on any upgrade),
   * and not a fake `matcher` value (collides with real matcher semantics).
   */
  sentinel?: string;
}

export interface WriteResult {
  path: string;
  action: 'installed' | 'removed' | 'unchanged';
  backupPath: string | null;
  events: string[];
}

export class SettingsUnsafeError extends Error {
  constructor(
    readonly path: string,
    reason: string,
  ) {
    super(`refusing to modify ${path}: ${reason}`);
    this.name = 'SettingsUnsafeError';
  }
}

/* ── target resolution ─────────────────────────────────────────────────── */

export interface TargetOptions {
  global?: boolean;
  /** Project directory. Required for the project target; never guessed. */
  dir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface SettingsTarget {
  path: string;
  scope: 'global' | 'project';
}

/**
 * Where hooks get installed.
 *
 * `CLAUDE_CONFIG_DIR` is honoured, because a user who has moved their config has
 * done so deliberately and writing to the default would be both wrong and
 * invisible.
 */
export function resolveSettingsTarget(options: TargetOptions = {}): SettingsTarget {
  const env = options.env ?? process.env;
  if (options.global) {
    const configDir = env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
    return { path: join(configDir, 'settings.json'), scope: 'global' };
  }
  const dir = resolve(options.dir ?? process.cwd());
  // Project scope goes in settings.local.json: it is machine-local and
  // git-ignored by default, which is the right place for a path to this Node's
  // socket.
  return { path: join(dir, '.claude', 'settings.local.json'), scope: 'project' };
}

/* ── the pure transform ────────────────────────────────────────────────── */

/**
 * Removes every hook we own from every event key, then appends the ones asked
 * for.
 *
 * Remove-then-append is what makes this idempotent for free and self-healing for
 * free: a stale command line from an older install is removed by the same pass
 * that adds the current one, wherever in the file it had ended up.
 */
export function applyHooks(settings: Record<string, unknown>, plan: InstallPlan): Record<string, unknown> {
  const sentinel = plan.sentinel ?? `--owner=${OWNER_SENTINEL}`;
  const next = structuredClone(settings);

  const hooksValue = next.hooks;
  if (hooksValue !== undefined && !isPlainObject(hooksValue)) {
    // Not ours to reinterpret.
    throw new Error('the "hooks" key exists but is not an object');
  }
  const hooks: Record<string, unknown> = isPlainObject(hooksValue) ? hooksValue : {};

  for (const [eventName, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue; // Unrecognised shape: keep it untouched.
    const cleaned = groups
      // A stale entry carrying our sentinel goes.
      .map((group) => [sentinel, ...ownerSentinels()].reduce<unknown>((kept, owned) => (kept === null ? null : stripOwnedHooks(kept, owned)), group))
      .filter((group) => group !== null) as unknown[];
    if (cleaned.length > 0) hooks[eventName] = cleaned;
    else delete hooks[eventName];
  }

  for (const [eventName, commandLine] of Object.entries(plan.commands)) {
    if (!commandLine) continue;
    const group: HookMatcherGroup & { hooks: CommandHook[] } =
      eventName === 'PermissionRequest' && plan.useMatcher !== false
        ? // A permission hook must be able to wait for hours, so it carries no
          // `timeout`. Note that a timeout would have to sit on the hook object
          // rather than here to have any effect at all.
          { matcher: '*', hooks: [{ type: 'command', command: commandLine }] }
        : { hooks: [{ type: 'command', command: commandLine }] };
    const existing = hooks[eventName];
    hooks[eventName] = Array.isArray(existing) ? [...existing, group] : [group];
  }

  if (Object.keys(hooks).length > 0) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

/**
 * Drops our hooks from one matcher group, returning `null` if that leaves the
 * group empty.
 *
 * Anything unrecognised is returned unchanged: a group that is not an object, a
 * `hooks` value that is not an array, an entry with no string command. The cost of
 * keeping something we do not understand is a stale line; the cost of dropping it
 * is somebody else's configuration.
 */
function stripOwnedHooks(group: unknown, sentinel: string): unknown | null {
  if (!isPlainObject(group)) return group;
  const inner = group.hooks;
  if (!Array.isArray(inner)) return group;

  const kept = inner.filter((entry) => {
    if (!isPlainObject(entry)) return true;
    const commandLine = entry.command;
    if (typeof commandLine !== 'string') return true;
    return !commandLine.includes(sentinel);
  });

  if (kept.length === inner.length) return group;
  if (kept.length === 0) return null;
  return { ...group, hooks: kept };
}

/** True when this settings object already contains a hook of ours. */
export function findOwnedHooks(settings: Record<string, unknown>, sentinel?: string): Array<{ event: string; command: string }> {
  const sentinels = sentinel ? [sentinel] : ownerSentinels();
  const found: Array<{ event: string; command: string }> = [];
  const hooks = settings.hooks;
  if (!isPlainObject(hooks)) return found;
  for (const [eventName, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
      for (const entry of group.hooks) {
        if (isPlainObject(entry) && typeof entry.command === 'string' && sentinels.some((owned) => (entry.command as string).includes(owned))) {
          found.push({ event: eventName, command: entry.command });
        }
      }
    }
  }
  return found;
}

/* ── file I/O ──────────────────────────────────────────────────────────── */

export interface ApplyOptions {
  path: string;
  plan: InstallPlan;
  /** Keep this many timestamped backups. */
  backups?: number;
  lockTimeoutMs?: number;
}

/** Installs (or refreshes) our hooks. */
export function installHooks(options: ApplyOptions): WriteResult {
  return withLock(options.path, options.lockTimeoutMs ?? 5_000, () => {
    const { parsed, raw, existed } = readSettings(options.path);
    let updated: Record<string, unknown>;
    try {
      updated = applyHooks(parsed, options.plan);
    } catch (error) {
      throw new SettingsUnsafeError(options.path, (error as Error).message);
    }
    if (deepEqual(parsed, updated)) {
      return { path: options.path, action: 'unchanged', backupPath: null, events: Object.keys(options.plan.commands) };
    }
    const backupPath = existed ? backup(options.path, raw, options.backups ?? 3) : null;
    writeAtomically(options.path, updated, existed);
    return {
      path: options.path,
      action: 'installed',
      backupPath,
      events: Object.keys(options.plan.commands),
    };
  });
}

/** Removes our hooks and nothing else. */
export function uninstallHooks(options: { path: string; backups?: number; lockTimeoutMs?: number }): WriteResult {
  return withLock(options.path, options.lockTimeoutMs ?? 5_000, () => {
    if (!existsSync(options.path)) {
      return { path: options.path, action: 'unchanged', backupPath: null, events: [] };
    }
    const { parsed, raw } = readSettings(options.path);
    const before = findOwnedHooks(parsed).map((hook) => hook.event);
    let updated: Record<string, unknown>;
    try {
      // Same machinery, filter only: no commands to append.
      updated = applyHooks(parsed, { commands: {} });
    } catch (error) {
      throw new SettingsUnsafeError(options.path, (error as Error).message);
    }
    if (deepEqual(parsed, updated)) {
      return { path: options.path, action: 'unchanged', backupPath: null, events: [] };
    }
    const backupPath = backup(options.path, raw, options.backups ?? 3);
    writeAtomically(options.path, updated, true);
    return { path: options.path, action: 'removed', backupPath, events: [...new Set(before)] };
  });
}

export function readSettings(path: string): { parsed: Record<string, unknown>; raw: string; existed: boolean } {
  if (!existsSync(path)) return { parsed: {}, raw: '', existed: false };
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new SettingsUnsafeError(path, `cannot read it (${(error as Error).message})`);
  }
  if (raw.trim() === '') return { parsed: {}, raw, existed: true };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // The whole point. A file we cannot parse is a file we must not rewrite: it
    // holds the user's auth token, MCP servers and plugins.
    throw new SettingsUnsafeError(path, `it is not valid JSON (${(error as Error).message}). Fix or move it first.`);
  }
  if (!isPlainObject(parsed)) {
    throw new SettingsUnsafeError(path, `its root is ${Array.isArray(parsed) ? 'an array' : typeof parsed}, not an object`);
  }
  return { parsed, raw, existed: true };
}

function writeAtomically(path: string, value: Record<string, unknown>, existed: boolean): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true });
  const mode = existed ? (statSync(path).mode & 0o777) : 0o600;
  const temporary = join(directory, `.${basename(path)}.boss-${process.pid}.tmp`);
  const serialised = `${JSON.stringify(value, null, 2)}\n`;

  const fd = openSync(temporary, 'w', mode);
  try {
    writeSync(fd, serialised);
    // Rename is atomic, but only durable once the contents are on disk.
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}

function backup(path: string, raw: string, keep: number): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${path}.boss-backup-${stamp}`;
  writeFileSync(backupPath, raw, { mode: existsSync(path) ? statSync(path).mode & 0o777 : 0o600 });
  pruneBackups(path, keep);
  return backupPath;
}

function pruneBackups(path: string, keep: number): void {
  const directory = dirname(path);
  const prefix = `${basename(path)}.boss-backup-`;
  let entries: string[];
  try {
    entries = readdirSync(directory).filter((name) => name.startsWith(prefix));
  } catch {
    return;
  }
  // The timestamp is ISO-8601, so lexicographic order is chronological order.
  entries.sort();
  for (const name of entries.slice(0, Math.max(0, entries.length - keep))) {
    try {
      unlinkSync(join(directory, name));
    } catch {
      // A backup we cannot prune is not worth failing an install over.
    }
  }
}

/**
 * An advisory lock over the read-modify-write window.
 *
 * Claude Code writes this file too, so a concurrent write is not hypothetical. The
 * lock is `O_EXCL` on a sidecar file, with a staleness escape hatch so a crashed
 * process cannot lock a user out of their own settings permanently.
 */
function withLock<T>(path: string, timeoutMs: number, work: () => T): T {
  const lockPath = `${path}.boss.lock`;
  mkdirSync(dirname(path), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let fd: number;

  for (;;) {
    try {
      fd = openSync(lockPath, 'wx', 0o600);
      writeSync(fd, `${process.pid}\n`);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const age = staleness(lockPath);
      if (age !== null && age > 60_000) {
        breakStaleLock(lockPath);
        continue;
      }
      if (Date.now() > deadline) {
        throw new SettingsUnsafeError(path, `another process holds ${lockPath}`);
      }
      sleepSync(100);
    }
  }

  try {
    return work();
  } finally {
    closeSync(fd);
    // Release only a lock that is still ours: another contender that (wrongly or
    // rightly) broke ours may hold its own by now, and unlinking that would let
    // a third writer into its critical section.
    try {
      if (readFileSync(lockPath, 'utf8').startsWith(`${process.pid}\n`)) unlinkSync(lockPath);
    } catch {
      // Already released.
    }
  }
}

/**
 * Removes a lock observed to be stale, without the unlink racing a concurrent
 * takeover: a plain `unlinkSync` here can delete the *fresh* lock of a rival
 * that broke the stale one an instant earlier, letting two processes into the
 * read-modify-write together. `rename` is atomic, so exactly one contender
 * gets the file; it then re-checks that what it took really was the stale lock
 * and hands a fresh one back if not.
 */
function breakStaleLock(lockPath: string): void {
  const stolen = `${lockPath}.breaking.${process.pid}.${Date.now()}`;
  try {
    renameSync(lockPath, stolen);
  } catch {
    return; // Someone else got there first; the caller loops round.
  }
  const age = staleness(stolen);
  if (age !== null && age <= 60_000) {
    // We stole a live lock in the stat-to-rename window. Put it back.
    try {
      renameSync(stolen, lockPath);
    } catch {
      try {
        unlinkSync(stolen);
      } catch {
        // Nothing left to clean up.
      }
    }
    return;
  }
  try {
    unlinkSync(stolen);
  } catch {
    // Nothing left to clean up.
  }
}

function staleness(path: string): number | null {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Blocking sleep, only ever reached under lock contention.
 *
 * This runs in a short-lived CLI command rather than the Daemon, so blocking is
 * fine — but it should actually sleep rather than spin, since the process it is
 * waiting for wants the CPU.
 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((entry, index) => deepEqual(entry, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return keysA.length === keysB.length && keysA.every((key) => key in b && deepEqual(a[key], b[key]));
  }
  return false;
}

/** The `--owner=` flag that marks a hook as ours. */
function ownerSentinels(): string[] {
  return [`--owner=${OWNER_SENTINEL}`];
}
