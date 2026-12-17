import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/**
 * Which Repository a working directory is a checkout of (ADR-0014).
 *
 * A Repository is a git remote, normalised so that two checkouts of the same one agree
 * however they were cloned: `git@github.com:acme/boss-agent.git`,
 * `https://github.com/acme/boss-agent` and `ssh://git@github.com:22/acme/boss-agent` are all
 * `github.com/acme/boss-agent`. That is what lets the Hub see one piece of work on two Nodes.
 *
 * Read from the files git keeps, not by running git: it is a handful of small reads,
 * it cannot hang, and it works on a machine without git on the Daemon's PATH.
 *
 * Nothing here guesses. A checkout with no remote, or with several and none of them
 * `origin`, has no Repository; a remote that is a path on this machine names nothing
 * another Node could share. **Credentials never leave the Node**: a remote's user and
 * password are dropped before anything is returned.
 */
export interface Checkout {
  repository: string | null;
  /** The branch checked out, or null when HEAD is detached. */
  branch: string | null;
}

/** `ceiling` stops the search above it, as `GIT_CEILING_DIRECTORIES` does git's. */
export function readCheckout(cwd: string, options: { ceiling?: string } = {}): Checkout | null {
  const gitDir = findGitDir(cwd, options.ceiling === undefined ? null : resolve(options.ceiling));
  if (!gitDir) return null;
  const commonDir = readCommonDir(gitDir);
  return {
    repository: pickRemote(readText(join(commonDir, 'config'))),
    branch: readBranch(readText(join(gitDir, 'HEAD'))),
  };
}

/**
 * The git directory of the checkout `cwd` is in: a `.git` directory, or the one a `.git`
 * file points at, as a worktree's and a submodule's do. The nearest one wins, so a
 * submodule is its own checkout rather than its parent's.
 */
function findGitDir(cwd: string, ceiling: string | null): string | null {
  let dir = resolve(cwd);
  for (;;) {
    const candidate = join(dir, '.git');
    const kind = kindOf(candidate);
    if (kind === 'dir') return candidate;
    if (kind === 'file') {
      const pointer = /^gitdir:\s*(.+)$/m.exec(readText(candidate) ?? '');
      if (pointer) {
        const target = pointer[1]!.trim();
        return isAbsolute(target) ? target : resolve(dir, target);
      }
    }
    const parent = dirname(dir);
    if (parent === dir || dir === ceiling) return null;
    dir = parent;
  }
}

/** A worktree keeps its own HEAD but shares its main checkout's config. */
function readCommonDir(gitDir: string): string {
  const pointer = readText(join(gitDir, 'commondir'))?.trim();
  if (!pointer) return gitDir;
  return isAbsolute(pointer) ? pointer : resolve(gitDir, pointer);
}

function readBranch(head: string | null): string | null {
  const ref = /^ref:\s*refs\/heads\/(.+)$/m.exec(head ?? '');
  return ref ? ref[1]!.trim() : null;
}

/** `origin`, or the only remote there is; none when that would be a guess. */
function pickRemote(config: string | null): string | null {
  const remotes = parseRemotes(config ?? '');
  const url = remotes.get('origin') ?? (remotes.size === 1 ? [...remotes.values()][0] : undefined);
  return url === undefined ? null : normaliseRemote(url);
}

/** Each `[remote "name"]` section's `url`, from a git config file. */
function parseRemotes(config: string): Map<string, string> {
  const remotes = new Map<string, string>();
  let current: string | null = null;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const section = /^\[\s*([^\s\]"]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (section) {
      const name = section[1]!.toLowerCase();
      // `[remote "origin"]`, or the old `[remote.origin]`.
      if (name === 'remote' && section[2] !== undefined) current = section[2];
      else if (name.startsWith('remote.')) current = section[1]!.slice('remote.'.length);
      else current = null;
      continue;
    }
    if (current === null || remotes.has(current)) continue;
    const pair = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line);
    if (pair && pair[1]!.toLowerCase() === 'url') remotes.set(current, unquote(pair[2]!));
  }
  return remotes;
}

function unquote(value: string): string {
  const trimmed = value.replace(/\s[#;].*$/, '').trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2 ? trimmed.slice(1, -1) : trimmed;
}

/**
 * `host/path` in lower case, without scheme, user, password, port or `.git`; null for
 * anything that is not a remote another machine could reach.
 */
export function normaliseRemote(url: string): string | null {
  const value = url.trim();
  if (value === '') return null;

  let host: string;
  let path: string;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value);
  if (scheme) {
    if (scheme[1]!.toLowerCase() === 'file') return null;
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return null;
    }
    host = parsed.hostname;
    try {
      path = decodeURIComponent(parsed.pathname);
    } catch {
      // A stray `%` is still a path; it just stays as it was written.
      path = parsed.pathname;
    }
  } else {
    // scp-like `[user@]host:path`. A colon after a slash is a path on this machine.
    const scp = /^(?:[^@/]+@)?([^/:]+):(.+)$/.exec(value);
    if (!scp) return null;
    host = scp[1]!;
    path = scp[2]!;
  }

  host = host.replace(/^\[|\]$/g, '').toLowerCase();
  path = path
    .replace(/^\/+|\/+$/g, '')
    .replace(/^~[^/]*\/?/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  if (host === '' || path === '') return null;
  return `${host}/${path}`.toLowerCase();
}

/**
 * What a Project's configuration says its Repository is. A remote URL is normalised as
 * a detected one would be, so the two agree; anything else — a name for a directory
 * that is not a checkout — is taken as the Operator wrote it.
 */
export function configuredRepository(value: string): string {
  return normaliseRemote(value) ?? value.trim().toLowerCase();
}

function kindOf(path: string): 'dir' | 'file' | null {
  try {
    const stats = statSync(path);
    return stats.isDirectory() ? 'dir' : stats.isFile() ? 'file' : null;
  } catch {
    return null;
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * `readCheckout` with a memory, for the Daemon to ask freely. A branch changes under a
 * running Daemon, so an answer is kept for `ttlMs` and then read again.
 */
export class CheckoutReader {
  private readonly cache = new Map<string, { at: number; checkout: Checkout | null }>();

  constructor(
    private readonly options: { ttlMs?: number; now?: () => number; read?: (cwd: string) => Checkout | null } = {},
  ) {}

  read(cwd: string): Checkout | null {
    const now = (this.options.now ?? Date.now)();
    const ttlMs = this.options.ttlMs ?? 30_000;
    const cached = this.cache.get(cwd);
    if (cached && now - cached.at < ttlMs) return cached.checkout;
    let checkout: Checkout | null;
    try {
      checkout = (this.options.read ?? readCheckout)(cwd);
    } catch {
      // A checkout we cannot read has no Repository; it must not cost the Session its hooks.
      checkout = null;
    }
    // A terminal can be opened anywhere, so the directories asked about only grow;
    // those nobody has asked about lately are forgotten.
    for (const [key, entry] of this.cache) if (now - entry.at >= ttlMs) this.cache.delete(key);
    this.cache.set(cwd, { at: now, checkout });
    return checkout;
  }
}
