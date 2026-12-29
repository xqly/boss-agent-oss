import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, readlinkSync, renameSync, rmSync, statfsSync, symlinkSync, unlinkSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join, relative, resolve } from 'node:path';
import type { AgentJobStage } from '@boss/protocol';
import { AGENT_FACTS, type AgentKind } from './agent-catalog.js';
import { executable, legacyCopy, type AgentPaths } from './agent-locate.js';
import type { AgentRelease } from './agent-releases.js';

/**
 * Installs Boss Agent's own copy of an agent from its maker's release, as Orca installs
 * its own (ADR-0050): downloaded and checked against the published checksum, unpacked
 * beside the copies already there, asked its version, and only then linked. A copy
 * an intern is running stays until nothing runs it.
 */

/** A failure the page can say in words: a catalog key and its values. */
export class AgentJobError extends Error {
  constructor(readonly key: string, readonly params: Record<string, string>, message: string) {
    super(message);
    this.name = 'AgentJobError';
  }
}

export interface InstallProgress {
  stage: Exclude<AgentJobStage, 'succeeded' | 'failed' | 'cancelled'>;
  done: number | null;
  total: number | null;
}

export interface InstallOptions {
  release: AgentRelease;
  paths: AgentPaths;
  signal: AbortSignal;
  onProgress?: (progress: InstallProgress) => void;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Waits between download attempts; tests pass none. */
  retryDelaysMs?: readonly number[];
  /** How long the new copy has to answer its version. */
  checkTimeoutMs?: number;
}

/** The executable inside a release folder. */
export function copyExecutable(kind: AgentKind, folder: string): string {
  return kind === 'claude' ? join(folder, 'claude') : join(folder, 'bin', 'codex');
}

/** What a whole Codex package holds, as its own installer checks. */
function codexPackageFiles(platform: NodeJS.Platform): string[] {
  return ['bin/codex', 'bin/codex-code-mode-host', 'codex-path/rg', ...(platform === 'linux' ? ['codex-resources/bwrap'] : [])];
}

const MB = 1024 * 1024;

/** Installs `release` as the copy agents run from now on. Returns the linked executable. */
export async function installRelease(options: InstallOptions): Promise<{ version: string; path: string }> {
  const { release, paths, signal } = options;
  const kind = release.kind;
  const label = AGENT_FACTS[kind].command;
  const platform = options.platform ?? process.platform;
  const progress = options.onProgress ?? (() => {});
  mkdirSync(join(paths.copies, kind), { recursive: true, mode: 0o755 });
  cleanStaging(paths);
  const staging = join(paths.copies, `.staging-${kind}-${randomUUID()}`);
  mkdirSync(staging, { mode: 0o700 });
  try {
    progress({ stage: 'preparing', done: null, total: release.file.bytes });
    requireSpace(paths.copies, release.file.bytes, label);
    const archive = join(staging, 'download');
    await download(release, archive, { signal, fetch: options.fetch, retryDelaysMs: options.retryDelaysMs ?? [1000, 3000, 9000], onProgress: (done, total) => progress({ stage: 'downloading', done, total }) });
    progress({ stage: 'unpacking', done: null, total: null });
    const folder = join(staging, 'release');
    mkdirSync(folder, { mode: 0o755 });
    if (release.file.format === 'file') {
      renameSync(archive, copyExecutable(kind, folder));
      chmodSync(copyExecutable(kind, folder), 0o755);
    } else {
      await untar(archive, folder, signal);
      rmSync(archive, { force: true });
      for (const file of codexPackageFiles(platform)) {
        const path = join(folder, file);
        if (!existsSync(path)) throw new AgentJobError('agentJob.failed', { agent: label, error: `${file} missing from the package` }, `the ${label} package has no ${file}`);
        chmodSync(path, 0o755);
      }
    }
    progress({ stage: 'checking', done: null, total: null });
    await requireVersion(kind, copyExecutable(kind, folder), release.version, options.env, signal, options.checkTimeoutMs ?? 60_000);
    progress({ stage: 'finishing', done: null, total: null });
    const target = join(paths.copies, kind, release.version);
    if (existsSync(target)) renameSync(target, join(paths.copies, kind, `.old-${randomUUID()}`));
    renameSync(folder, target);
    const link = linkCopy(kind, copyExecutable(kind, target), paths);
    pruneCopies(kind, paths, target);
    return { version: release.version, path: link };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Points `<copyBin>/<command>` at a copy's executable, replacing the link in one rename.
 * Refuses one that cannot run, before the link it would replace is touched.
 */
export function linkCopy(kind: AgentKind, path: string, paths: AgentPaths): string {
  if (!executable(path)) throw new Error(`${path} cannot be run`);
  const name = AGENT_FACTS[kind].command;
  mkdirSync(paths.copyBin, { recursive: true, mode: 0o755 });
  const link = join(paths.copyBin, name);
  const temporary = `${link}.${process.pid}.${randomUUID().slice(0, 8)}`;
  symlinkSync(relative(paths.copyBin, path), temporary);
  renameSync(temporary, link);
  // The toolchain's own link to an npm copy, from before ADR-0050, goes: this one replaces it.
  const legacy = join(paths.toolsBin, name);
  if (legacyCopy(legacy, paths)) rmSync(legacy, { force: true });
  return link;
}

/**
 * Links an npm copy again whose link points at a file its package does not have, as the
 * first version of ADR-0050's carry-over left them. Any other link stays as it is.
 */
export function relinkCopy(kind: AgentKind, paths: AgentPaths): void {
  const name = AGENT_FACTS[kind].command;
  const link = join(paths.copyBin, name);
  const target = legacyCopy(link, paths);
  if (!target || executable(target)) return;
  const release = legacyReleases(kind, paths).find((folder) => target.startsWith(folder + '/'));
  if (release && executable(join(release, 'bin', name))) linkCopy(kind, join(release, 'bin', name), paths);
}

/**
 * Removes Boss Agent's copy of an agent: its link, its releases, and the npm copy the
 * toolchain linked before ADR-0050. Never the Boss's own. True when there was one.
 */
export function removeCopy(kind: AgentKind, paths: AgentPaths): boolean {
  const name = AGENT_FACTS[kind].command;
  let removed = false;
  const link = join(paths.copyBin, name);
  try { lstatSync(link); unlinkSync(link); removed = true; } catch { /* None. */ }
  const legacy = join(paths.toolsBin, name);
  if (legacyCopy(legacy, paths)) { rmSync(legacy, { force: true }); removed = true; }
  const releases = join(paths.copies, kind);
  if (existsSync(releases)) { rmSync(releases, { recursive: true, force: true }); removed = true; }
  for (const folder of legacyReleases(kind, paths)) { rmSync(folder, { recursive: true, force: true }); removed = true; }
  return removed;
}

/** The npm copies integration installed before ADR-0050: `<tools>/releases/<command>-<version>`. */
function legacyReleases(kind: AgentKind, paths: AgentPaths): string[] {
  const name = AGENT_FACTS[kind].command;
  const root = join(paths.tools, 'releases');
  try {
    return readdirSync(root).filter((entry) => new RegExp(`^${name}-\\d+\\.\\d+\\.\\d+(?:-repair-[0-9a-f-]+)?$`).test(entry)).map((entry) => join(root, entry));
  } catch {
    return [];
  }
}

/** Removes older copies nothing runs any more. Where that cannot be told, the one before stays. */
export function pruneCopies(kind: AgentKind, paths: AgentPaths, keep: string): void {
  const root = join(paths.copies, kind);
  let entries: string[];
  try { entries = readdirSync(root); } catch { return; }
  const running = runningExecutables();
  const candidates = [...entries.map((entry) => join(root, entry)), ...legacyReleases(kind, paths)]
    .filter((folder) => resolve(folder) !== resolve(keep));
  for (const folder of candidates) {
    // What runs is known by its real path, and the home folder can be a link.
    const real = realpathSync(folder) + '/';
    if (running === null || [...running].some((exe) => exe.startsWith(real))) continue;
    // A legacy release still linked from the toolchain is the copy in use.
    const legacy = join(paths.toolsBin, AGENT_FACTS[kind].command);
    if (legacyCopy(legacy, paths)?.startsWith(resolve(folder) + '/')) continue;
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The executables this machine's processes run, or null where that cannot be read. */
function runningExecutables(): Set<string> | null {
  let pids: string[];
  try { pids = readdirSync('/proc').filter((entry) => /^\d+$/.test(entry)); } catch { return null; }
  const found = new Set<string>();
  for (const pid of pids) {
    try { found.add(resolve(readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, ''))); } catch { /* Gone, or another user's. */ }
  }
  return found;
}

/** Staging folders a stopped install left behind. */
function cleanStaging(paths: AgentPaths): void {
  try {
    for (const entry of readdirSync(paths.copies)) {
      if (entry.startsWith('.staging-')) rmSync(join(paths.copies, entry), { recursive: true, force: true });
    }
  } catch { /* Nothing yet. */ }
}

function requireSpace(folder: string, bytes: number | null, label: string): void {
  // The download and what it unpacks to, with room to spare; Codex's package roughly doubles.
  const needed = (bytes ?? 400 * MB) * 2.5 + 64 * MB;
  try {
    const stats = statfsSync(folder);
    const free = Number(stats.bavail) * Number(stats.bsize);
    if (free < needed) throw new AgentJobError('agentJob.noSpace', { agent: label, size: String(Math.ceil(needed / MB)) }, `${label} needs ${Math.ceil(needed / MB)} MB free`);
  } catch (error) {
    if (error instanceof AgentJobError) throw error;
  }
}

async function download(release: AgentRelease, path: string, options: {
  signal: AbortSignal; fetch?: typeof fetch; retryDelaysMs: readonly number[]; onProgress: (done: number, total: number | null) => void;
}): Promise<void> {
  const label = AGENT_FACTS[release.kind].command;
  const host = new URL(release.file.url).host;
  const get = options.fetch ?? fetch;
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await get(release.file.url, { signal: options.signal, headers: { 'user-agent': 'boss-agent' } });
      if (!response.ok || !response.body) throw new Error(`${host} answered ${response.status}`);
      if (new URL(response.url || release.file.url).protocol !== 'https:') throw new AgentJobError('agentJob.download', { agent: label, host }, `${host} redirected off HTTPS`);
      const length = Number(response.headers.get('content-length'));
      const total = release.file.bytes ?? (Number.isSafeInteger(length) && length > 0 ? length : null);
      const hash = createHash('sha256');
      const file = createWriteStream(path, { mode: 0o600 });
      let done = 0;
      let reported = 0;
      try {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          hash.update(chunk);
          done += chunk.byteLength;
          if (!file.write(chunk)) await new Promise<void>((resolveDrain) => file.once('drain', () => resolveDrain()));
          if (done - reported >= 512 * 1024) { reported = done; options.onProgress(done, total); }
        }
      } finally {
        // Closed, not just flushed: a file still open for writing cannot be run (ETXTBSY).
        await new Promise<void>((resolveClose) => { file.once('close', () => resolveClose()); file.end(); });
      }
      options.onProgress(done, total);
      if ((release.file.bytes !== null && done !== release.file.bytes) || hash.digest('hex') !== release.file.sha256) {
        throw new AgentJobError('agentJob.checksum', { agent: label }, `the ${label} download did not match its checksum`);
      }
      return;
    } catch (error) {
      if (options.signal.aborted) throw error;
      if (error instanceof AgentJobError) throw error;
      if (attempt >= options.retryDelaysMs.length) throw new AgentJobError('agentJob.download', { agent: label, host }, `could not download ${label} from ${host}: ${error instanceof Error ? error.message : String(error)}`);
      await delay(options.retryDelaysMs[attempt], undefined, { signal: options.signal });
    }
  }
}

function untar(archive: string, folder: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolveUnpacked, reject) => {
    const child = spawn('tar', ['-xzf', archive, '-C', folder, '--no-same-owner'], { stdio: ['ignore', 'ignore', 'pipe'], signal });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-2000); });
    child.once('error', (error) => reject(signal.aborted ? error : new AgentJobError('agentJob.failed', { agent: 'codex', error: error.message }, `could not unpack: ${error.message}`)));
    child.once('close', (code) => code === 0 ? resolveUnpacked() : reject(new AgentJobError('agentJob.failed', { agent: 'codex', error: stderr.trim().split('\n').pop() ?? `tar exited ${code}` }, `tar exited ${code}`)));
  });
}

/** The new copy must run here and say it is the version downloaded, or it is not linked. */
function requireVersion(kind: AgentKind, executable: string, version: string, env: NodeJS.ProcessEnv | undefined, signal: AbortSignal, timeoutMs: number): Promise<void> {
  const label = AGENT_FACTS[kind].command;
  return new Promise((resolveChecked, reject) => {
    execFile(executable, ['--version'], { encoding: 'utf8', timeout: timeoutMs, signal, env: { ...(env ?? process.env), DISABLE_AUTOUPDATER: '1' } }, (error, stdout) => {
      if (signal.aborted) { reject(error ?? new Error('cancelled')); return; }
      if (!error && AGENT_FACTS[kind].parseVersion(stdout) === version) { resolveChecked(); return; }
      reject(new AgentJobError('agentJob.cannotRun', { agent: label }, `the new ${label} did not answer as ${version}: ${error ? error.message : stdout.trim().slice(0, 200)}`));
    });
  });
}
