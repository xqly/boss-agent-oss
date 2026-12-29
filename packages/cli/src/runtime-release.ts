import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventLog, type DaemonConfig } from '@boss/daemon';
import type { StatusReport } from './status.js';

export function runtimeDirectory(config: DaemonConfig): string {
  return join(dirname(config.socketPath), 'runtime-' + createHash('sha256').update(config.socketPath).digest('hex').slice(0, 12));
}

/** The release an entry point, a real path, runs from, or null when it runs from a checkout. */
export function pinnedRelease(config: DaemonConfig, entry: string): string | null {
  let releases = join(runtimeDirectory(config), 'releases');
  // The home folder can be a link.
  try { releases = realpathSync(releases); } catch { /* There are none. */ }
  return entry.startsWith(releases + '/') ? entry.slice(releases.length + 1).split('/')[0]! : null;
}

/**
 * The same file by way of `current`, for what outlives the Desk that writes it: the hooks
 * in an agent's own settings, the Claude wrapper, an open terminal. The release itself is
 * deleted once the Desk has moved on. A path outside a release is returned as it is.
 */
export function throughCurrent(path: string): string {
  return path.replace(/(\/runtime-[a-f0-9]{12})\/releases\/[a-f0-9]{24}\//, '$1/current/');
}

export interface StagedRelease {
  /** Names the release: a fingerprint of the built workspace, and its directory under `releases/`. */
  id: string;
  /** What the service manager starts: the entry point of whichever release `current` selects. */
  entry: string;
  /** Whether a running Runtime has still to switch to it. */
  pending: boolean;
}

/** A self-contained workspace layout: all runtime imports and future hook spawns
 * resolve within this release, including native modules and pnpm links. */
export function stageRuntimeRelease(config: DaemonConfig, root = fileURLToPath(new URL('../../../', import.meta.url))): StagedRelease {
  const base = runtimeDirectory(config);
  const hash = createHash('sha256');
  hash.update(process.versions.node);
  // A package removed from the repository stays in a checkout that built it: Git
  // deletes the files it tracked and leaves the ignored dist/ and node_modules/.
  // What still has a manifest is a package; the rest is not part of the release.
  const packages = readdirSync(join(root, 'packages')).sort()
    .filter((name) => existsSync(join(root, 'packages', name, 'package.json')) && existsSync(join(root, 'packages', name, 'dist')));
  if (!existsSync(join(root, 'packages/cli/dist/main.js'))) throw new Error('Build Boss Agent before staging its Desk');
  const fingerprint = (directory: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      if (lstatSync(path).isDirectory()) fingerprint(path);
      else if (lstatSync(path).isFile()) hash.update(relative(root, path)).update(readFileSync(path));
    }
  };
  hash.update(readFileSync(join(root, 'package.json')));
  for (const name of packages) {
    const manifest = JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8'));
    hash.update(name).update(readFileSync(join(root, 'packages', name, 'package.json')));
    for (const part of new Set<string>(['dist', ...(manifest.files ?? []).filter((part: string) => /^[a-zA-Z0-9_-]+$/.test(part))])) if (existsSync(join(root, 'packages', name, part))) fingerprint(join(root, 'packages', name, part));
  }
  hash.update(readFileSync(join(root, 'pnpm-lock.yaml')));
  const id = hash.digest('hex').slice(0, 24);
  const release = join(base, 'releases', id);
  mkdirSync(join(base, 'releases'), { recursive: true, mode: 0o700 });
  if (!existsSync(join(release, 'release.json'))) {
    const staging = join(base, 'releases', '.staging-' + randomUUID());
    mkdirSync(staging, { mode: 0o700 });
    try {
      const copy = (path: string) => { if (existsSync(join(root, path))) cpSync(join(root, path), join(staging, path), { recursive: true, verbatimSymlinks: true }); };
      for (const path of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'node_modules']) copy(path);
      for (const name of packages) {
        const manifest = JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8'));
        for (const part of new Set<string>(['package.json', 'dist', 'node_modules', ...(manifest.files ?? []).filter((part: string) => /^[a-zA-Z0-9_-]+$/.test(part))])) copy(join('packages', name, part));
      }
      closedLinks(staging, staging);
      writeFileSync(join(staging, 'release.json'), JSON.stringify({ id, created_at: Date.now(), node: process.versions.node }), { mode: 0o600 });
      renameSync(staging, release);
    } catch (error) { rmSync(staging, { recursive: true, force: true }); throw error; }
  }
  let pending = false;
  if (!existsSync(join(base, 'current'))) {
    // The first adoption cannot transfer the old Node's PTYs: stopping it ends the
    // turns it was running, and the Runtime settles those Sessions when it starts.
    // Their conversations stay resumable, so recorded work does not block it; a
    // Session recorded as working may be stale, or a terminal the Node never owned.
    // An unanswered Approval is the Operator's decision and would be abandoned.
    if (existsSync(config.databasePath)) {
      const log = new EventLog(config.databasePath, { readonly: true });
      try {
        if (log.listPendingApprovals().length) throw new Error('Answer the pending approvals, or let them expire, before installing the execution Runtime');
        // What the old Node recorded, before the Runtime's first start migrates it.
        const backup = config.databasePath + '.before-runtime';
        if (!existsSync(backup)) { log.snapshot(backup); chmodSync(backup, 0o600); }
      } finally { log.close(); }
    }
    activateRuntimeRelease(config, id);
  } else if (readlinkSync(join(base, 'current')) === join('releases', id)) rmSync(join(base, 'pending.json'), { force: true });
  else { atomicFile(join(base, 'pending.json'), JSON.stringify({ id })); pending = true; }
  return { id, entry: join(base, 'current', 'packages/cli/dist/main.js'), pending };
}

/** An idle Runtime looks for a staged release every two seconds; this allows it a few late looks. */
const PICKUP_MS = 10_000;
/** What the updater also allows a Runtime to come back in. */
const RETURN_MS = 30_000;
const POLL_MS = 250;

/**
 * What became of a release staged for a running Runtime: it `switched` to it, it
 * `deferred` the switch to when its work is done, another release `superseded`
 * this one, or it took the release and is `absent`.
 */
export type RuntimeSwitch = 'switched' | 'deferred' | 'superseded' | 'absent';

export interface RuntimeSwitchOptions {
  /** `boss status`, read afresh. A read that fails is a Runtime still opening its database. */
  status: () => Promise<Pick<StatusReport, 'daemonRunning' | 'runtimeRunning' | 'runtimePinned' | 'runtimeRelease'>>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Sees the switch that staging sets off through to its end.
 *
 * An idle Runtime takes a staged release within two seconds: it points `current`
 * at it, drops `pending.json` and exits for its service manager to start it
 * again. Until that Runtime listens, `boss status` finds no Daemon and exits 1.
 * Whatever staged the release reads that status next, and an updater from before
 * it learnt to wait takes the gap for a failure and leaves the gateway on its old
 * build. Every updater stages with the CLI it has just built, so the wait is here,
 * where those reach it too.
 *
 * The Runtime that is leaving goes on answering for a moment, so its sockets do
 * not say the switch is over. The release a Runtime records as it starts does.
 */
export async function awaitRuntimeSwitch(config: DaemonConfig, id: string, options: RuntimeSwitchOptions): Promise<RuntimeSwitch> {
  const base = runtimeDirectory(config);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const taken = () => { try { return readlinkSync(join(base, 'current')) === join('releases', id); } catch { return false; } };

  const pickup = now() + PICKUP_MS;
  for (;;) {
    // The Runtime moves `current` before it drops `pending.json`: read them in the other order.
    const staged = pendingRuntimeRelease(config) === id;
    if (taken()) break;
    if (!staged) return 'superseded';
    if (now() >= pickup) return 'deferred';
    await sleep(POLL_MS);
  }

  const back = now() + RETURN_MS;
  for (;;) {
    const report = await options.status().catch(() => null);
    if (report?.daemonRunning && report.runtimeRunning && report.runtimePinned && report.runtimeRelease === id) return 'switched';
    if (now() >= back) return 'absent';
    await sleep(POLL_MS);
  }
}

export function pendingRuntimeRelease(config: DaemonConfig): string | null {
  try {
    const id = JSON.parse(readFileSync(join(runtimeDirectory(config), 'pending.json'), 'utf8')).id;
    return typeof id === 'string' && /^[a-f0-9]{24}$/.test(id) && existsSync(join(runtimeDirectory(config), 'releases', id, 'release.json')) ? id : null;
  } catch { return null; }
}

export function activateRuntimeRelease(config: DaemonConfig, id: string): void {
  if (!/^[a-f0-9]{24}$/.test(id)) throw new Error('Invalid execution Runtime release');
  const base = runtimeDirectory(config);
  const next = join(base, '.current-' + randomUUID());
  symlinkSync(join('releases', id), next);
  renameSync(next, join(base, 'current'));
  // A newer release can be staged while the incoming generation is starting.
  if (pendingRuntimeRelease(config) === id) rmSync(join(base, 'pending.json'), { force: true });
}

/**
 * Deletes the releases nothing can run any more, and names them. Every update stages a
 * release, and each is a whole copy of the program.
 *
 * Only a Desk its service manager has just started may call this: no older release is in
 * use then. An agent calls the hook of the release that started it for as long as it runs,
 * even once a later release has taken it over, and no agent outlives its Desk's process.
 *
 * It keeps the release `running`, the one `current` starts next, one staged to follow, and
 * one to go back to by hand: `before`, the last the Desk ran, or else the newest other.
 */
export async function pruneRuntimeReleases(config: DaemonConfig, running: string, before?: string): Promise<string[]> {
  const base = runtimeDirectory(config);
  const releases = join(base, 'releases');
  const keep = new Set([running, basename(readlinkSync(join(base, 'current'))), pendingRuntimeRelease(config)]);
  const stagedAt = (id: string) => statSync(join(releases, id, 'release.json'), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const others = readdirSync(releases).filter((name) => /^[a-f0-9]{24}$/.test(name) && !keep.has(name)).sort((a, b) => stagedAt(b) - stagedAt(a));
  const previous = before && others.includes(before) ? before : others[0];
  const old = others.filter((id) => id !== previous);
  // Renamed before anything in it goes: staging takes a directory with a release.json for a
  // whole release, and a deletion cut short would leave half of one under its id.
  for (const id of old) renameSync(join(releases, id), join(releases, '.removing-' + randomUUID()));
  for (const name of readdirSync(releases)) {
    if (name.startsWith('.removing-')) await rm(join(releases, name), { recursive: true, force: true });
  }
  return old;
}

/** Only import a staged module from its own pinned directory, never via current. */
export function runtimeGenerationEntry(config: DaemonConfig, id: string): string {
  if (!/^[a-f0-9]{24}$/.test(id)) throw new Error('Invalid execution Runtime release');
  const release = join(realpathSync(join(runtimeDirectory(config), 'releases')), id);
  const entry = join(release, 'packages/cli/dist/start.js');
  const manifest = JSON.parse(readFileSync(join(release, 'release.json'), 'utf8'));
  if (realpathSync(entry) !== entry || manifest.id !== id || manifest.node !== process.versions.node) {
    throw new Error('Invalid execution Runtime entry point');
  }
  return entry;
}

function atomicFile(path: string, value: string): void {
  const next = path + '.' + randomUUID(); writeFileSync(next, value, { mode: 0o600 }); renameSync(next, path);
}

function closedLinks(base: string, directory: string): void {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name), info = lstatSync(path);
    if (info.isSymbolicLink()) {
      const target = readlinkSync(path);
      const local = relative(base, resolve(dirname(path), target));
      if (isAbsolute(target) || local === '..' || local.startsWith('../')) throw new Error('Runtime dependency links must stay inside their release: ' + relative(base, path));
    } else if (info.isDirectory()) closedLinks(base, path);
  }
}
