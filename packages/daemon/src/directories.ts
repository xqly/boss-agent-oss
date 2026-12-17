import { accessSync, constants, mkdirSync, realpathSync, statSync } from 'node:fs';
import { opendir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { DirectoryListing } from '@boss/protocol';
import type { DaemonConfig, ProjectConfig } from './config.js';

/** Keep a folder query well below the Node link's message bound. */
export const DIRECTORY_LIMIT = 500;

export class DirectoryUnavailableError extends Error {
  readonly key = 'notice.directoryUnavailable';
  readonly params: Record<string, string>;

  constructor(path: string) {
    super(`Cannot access folder "${path}". Choose an existing, accessible folder.`);
    this.name = 'DirectoryUnavailableError';
    this.params = { path };
  }
}

export class DirectoryNameError extends Error {
  readonly key = 'notice.directoryNameInvalid';
  readonly params: Record<string, string>;

  constructor(name: string) {
    super(`"${name}" is not a valid folder name. Enter a single name without "/"; "." and ".." are not allowed.`);
    this.name = 'DirectoryNameError';
    this.params = { name };
  }
}

export class DirectoryCreateError extends Error {
  readonly key = 'notice.directoryCreateFailed';
  readonly params: Record<string, string>;

  constructor(path: string) {
    super(`Could not create folder "${path}". Check that its parent folder is writable and that no file has that name.`);
    this.name = 'DirectoryCreateError';
    this.params = { path };
  }
}

/** Longest single name most filesystems accept, in bytes. */
const NAME_MAX = 255;

/** Resolve on the machine that will run the task, including links and `~`. */
export function resolveDirectory(path: string): string {
  const expanded = path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
  if (!isAbsolute(expanded) || expanded.includes('\0')) throw new DirectoryUnavailableError(path);
  try {
    const canonical = realpathSync(expanded);
    if (!statSync(canonical).isDirectory()) throw new DirectoryUnavailableError(path);
    accessSync(canonical, constants.R_OK | constants.X_OK);
    return canonical;
  } catch {
    throw new DirectoryUnavailableError(path);
  }
}

/** Reuse an exact configured folder's defaults; other folders use the Node's. */
export function projectForDirectory(config: DaemonConfig, cwd: string): ProjectConfig {
  const configured = config.projects.find((project) => {
    if (project.cwd === cwd) return true;
    try {
      return realpathSync(project.cwd) === cwd;
    } catch {
      return false;
    }
  });
  return configured
    ? { ...configured, cwd }
    : { name: cwd, cwd, description: null, agent: null, model: null, repository: null };
}

/** Read only this folder's immediate children; never scan a machine recursively. */
export async function listDirectories(path: string | null): Promise<DirectoryListing> {
  const requested = path ?? homedir();
  try {
    const canonical = resolveDirectory(requested);
    const directories: DirectoryListing['directories'] = [];
    let truncated = false;
    for await (const entry of await opendir(canonical)) {
      const child = join(canonical, entry.name);
      const folder = entry.isDirectory() || (entry.isSymbolicLink() && await stat(child).then((info) => info.isDirectory(), () => false));
      if (!folder) continue;
      if (directories.length === DIRECTORY_LIMIT) {
        truncated = true;
        break;
      }
      directories.push({ name: entry.name, path: child });
    }
    directories.sort((a, b) => a.name.localeCompare(b.name));
    const parent = dirname(canonical);
    return { path: canonical, parent: parent === canonical ? null : parent, directories, truncated, error: null };
  } catch {
    return { path: requested, parent: null, directories: [], truncated: false, error: 'unavailable' };
  }
}

/**
 * Make one folder, `name`, inside the existing folder `parent`, as this Daemon's account.
 * Never recursive. A folder already there under that name is returned with `created: false`,
 * so a retried or replayed request changes nothing.
 */
export function createDirectory(parent: string, name: string): { path: string; created: boolean } {
  const base = resolveDirectory(parent);
  // eslint-disable-next-line no-control-regex -- Validation deliberately rejects control characters.
  if (!name || name === '.' || name === '..' || name.includes('/') || /[\u0000-\u001f\u007f]/.test(name)
    || Buffer.byteLength(name) > NAME_MAX) {
    throw new DirectoryNameError(name);
  }
  const child = join(base, name);
  let created = true;
  try {
    mkdirSync(child);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new DirectoryCreateError(child);
    created = false;
  }
  try {
    const path = realpathSync(child);
    if (!statSync(path).isDirectory()) throw new DirectoryCreateError(child);
    return { path, created };
  } catch {
    throw new DirectoryCreateError(child);
  }
}
