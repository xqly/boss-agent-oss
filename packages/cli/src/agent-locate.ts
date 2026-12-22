import { execFile } from 'node:child_process';
import { accessSync, closeSync, constants, lstatSync, openSync, readdirSync, readlinkSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { NAMES, bossHome as defaultBossHome, type AgentSource } from '@boss/protocol';
import { AGENT_FACTS, type AgentKind } from './agent-catalog.js';

/** Where Boss Agent keeps what it installs for the agents, and what it must never take for the Boss's own. */
export interface AgentPaths {
  home: string;
  /** `~/.local/share/boss-tools`. */
  tools: string;
  /** Boss Agent's own copies: `<tools>/agents/<kind>/<version>/`. */
  copies: string;
  /** Their links, `<tools>/agents/bin/<command>`: last on every path, so the Boss's own come first. */
  copyBin: string;
  /** The private toolchain's links; before ADR-0050 its agents were npm copies linked here. */
  toolsBin: string;
  /** `~/.boss/bin`, where the Claude wrapper lives. */
  wrapperDir: string;
}

export function agentPaths(env: NodeJS.ProcessEnv = process.env, bossHome?: string): AgentPaths {
  const home = env.HOME?.trim() || homedir();
  const tools = join(home, '.local/share', NAMES.tools);
  return {
    home, tools,
    copies: join(tools, 'agents'),
    copyBin: join(tools, 'agents', 'bin'),
    toolsBin: join(tools, 'bin'),
    wrapperDir: join(bossHome ?? defaultBossHome(env), 'bin'),
  };
}

/** Whether a file is the `claude` wrapper `boss terminal install` writes. */
export function isClaudeWrapper(path: string): boolean {
  try {
    const fd = openSync(path, 'r');
    const prefix = Buffer.alloc(300);
    try { readSync(fd, prefix, 0, prefix.length, 0); } finally { closeSync(fd); }
    return /# boss persistent Claude wrapper v1\n/.test(prefix.toString('utf8'));
  } catch {
    return false;
  }
}

/**
 * Folders an agent the Boss installed themselves is often in, though a service's path
 * lacks them: version managers, user-wide package managers and the agents' own installers.
 * Orca's list, for Linux and macOS.
 */
export function knownInstallDirectories(platform: NodeJS.Platform = process.platform, home = homedir()): string[] {
  const nvm = join(home, '.nvm', 'versions', 'node');
  let nvmBins: string[] = [];
  try {
    nvmBins = readdirSync(nvm).filter((name) => /^v\d/.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map((name) => join(nvm, name, 'bin'));
  } catch { /* No nvm. */ }
  return [
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    ...nvmBins,
    join(home, '.volta', 'bin'),
    join(home, '.asdf', 'shims'),
    join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
    join(home, '.local', 'share', 'mise', 'shims'),
    platform === 'darwin' ? join(home, 'Library', 'pnpm') : join(home, '.local', 'share', 'pnpm'),
    join(home, '.yarn', 'bin'),
    join(home, '.bun', 'bin'),
    ...(platform === 'darwin' ? ['/opt/homebrew/bin'] : []),
    '/usr/local/bin',
    ...(platform === 'linux' ? ['/snap/bin', '/home/linuxbrew/.linuxbrew/bin'] : []),
    '/nix/var/nix/profiles/default/bin',
    join(home, '.nix-profile', 'bin'),
  ];
}

const PATH_MARK = '__BOSS_LOGIN_PATH__';

/**
 * The `PATH` the Boss's own login shell builds, which a service's lacks: what nvm, a
 * version manager or an installer added to their profile. Empty when it cannot be read
 * in time; never throws.
 */
export function readLoginShellPath(options: { shell?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<string[]> {
  const shell = options.shell ?? (safeShell() || options.env?.SHELL || process.env.SHELL || '/bin/sh');
  return new Promise((resolveDirs) => {
    execFile(shell, ['-ilc', `printf '\\n${PATH_MARK}%s\\n' "$PATH"`], {
      encoding: 'utf8', timeout: options.timeoutMs ?? 10_000, maxBuffer: 1024 * 1024,
      env: { ...(options.env ?? process.env), BOSS_SHELL_PATH_PROBE: '1' },
      cwd: (options.env ?? process.env).HOME || homedir(),
    }, (_error, stdout) => {
      // A profile may fail somewhere after setting PATH: a line that came out still counts.
      const line = String(stdout ?? '').split('\n').reverse().find((text) => text.startsWith(PATH_MARK));
      resolveDirs(line ? line.slice(PATH_MARK.length).split(':').filter((dir) => isAbsolute(dir)) : []);
    }).stdin?.end();
  });
}

function safeShell(): string {
  try { return userInfo().shell ?? ''; } catch { return ''; }
}

export interface LocateInput {
  kind: AgentKind;
  /** The path the Boss set as its command, or null. */
  command: string | null;
  /** The service's own path, then the login shell's. */
  pathDirs: readonly string[];
  paths: AgentPaths;
  platform?: NodeJS.Platform;
}

export interface Located {
  source: AgentSource;
  path: string;
}

/**
 * Which executable to run for an agent: the Boss's command first, then one they installed
 * themselves, then Boss Agent's own copy. The Claude wrapper and the private toolchain's
 * links are never taken for the Boss's own.
 */
export function locateAgent(input: LocateInput): Located | null {
  const { paths } = input;
  const name = AGENT_FACTS[input.kind].command;
  if (input.command) {
    const command = input.command.trim();
    if (command.includes('/')) return { source: 'command', path: resolve(paths.home, command) };
    const found = search(command, input.pathDirs, paths);
    return { source: 'command', path: found ?? command };
  }
  const own = search(name, [...input.pathDirs, ...knownInstallDirectories(input.platform, paths.home)], paths);
  if (own) return { source: 'own', path: own };
  const copy = bossCopy(input.kind, paths);
  return copy ? { source: 'boss', path: copy } : null;
}

/** Boss Agent's copy of an agent: its own link, or the npm copy integration linked before ADR-0050. */
export function bossCopy(kind: AgentKind, paths: AgentPaths): string | null {
  const name = AGENT_FACTS[kind].command;
  const link = join(paths.copyBin, name);
  if (executable(link)) return link;
  const legacy = join(paths.toolsBin, name);
  return legacyCopy(legacy, paths) && executable(legacy) ? legacy : null;
}

/** What an agent link in the private toolchain points to in its own releases; null for any other file. */
export function legacyCopy(path: string, paths: AgentPaths): string | null {
  try {
    if (!lstatSync(path).isSymbolicLink()) return null;
    const target = resolve(dirname(path), readlinkSync(path));
    return target.startsWith(join(paths.tools, 'releases') + '/') ? target : null;
  } catch {
    return null;
  }
}

function search(name: string, dirs: readonly string[], paths: AgentPaths): string | null {
  const skipped = new Set([paths.copyBin, paths.toolsBin, paths.wrapperDir].map((dir) => resolve(dir)));
  const seen = new Set<string>();
  for (const dir of dirs) {
    const folder = resolve(paths.home, dir);
    if (skipped.has(folder) || seen.has(folder)) continue;
    seen.add(folder);
    const candidate = join(folder, name);
    if (!executable(candidate) || isClaudeWrapper(candidate)) continue;
    // A link the Boss made to Boss Agent's own copy is still Boss Agent's copy.
    if (insideAny(candidate, [paths.copies, join(paths.tools, 'releases')])) continue;
    return candidate;
  }
  return null;
}

function insideAny(path: string, roots: string[]): boolean {
  let real: string;
  try { real = realpathSync(path); } catch { return false; }
  return roots.some((root) => {
    let base = root;
    try { base = realpathSync(root); } catch { /* Not there. */ }
    return real.startsWith(base + '/');
  });
}

export function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
