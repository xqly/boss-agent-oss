import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { promisify } from 'node:util';
import { COMMIT_ID, describeError } from '@boss/protocol';
import type { BuildInfo, Logger } from '@boss/protocol';
import { checkoutRoot, isAncestor } from './node-source.js';
import { isRecord } from './wire.js';

const git = promisify(execFile);

/**
 * The Android app HQ offers its phones (ADR-0048): the newest Release of it built from
 * HQ's own code, fetched from the GitHub repository HQ's checkout comes from and kept
 * beside the database, so that a phone downloads it from HQ and needs no route to GitHub.
 *
 * CI publishes the Release `android-0.<n>` when the app changes on main, `<n>` being the
 * number of commits there and the app's versionCode. It holds `boss-0.<n>.apk` and
 * `boss-android.json`, which says what that package is. HQ looks now and then: a Release
 * built after HQ's own commit is passed over until HQ runs that code, which keeps the app
 * from running ahead of the HQ it talks to. Nothing it does reaches the page but the offer
 * in `/api/v1/health`; what fails is written to HQ's log.
 */

/** What HQ offers: `android` in `/api/v1/health`, and what `boss-android.json` says. */
export interface AndroidRelease {
  /** The app's versionCode: the number of commits on main it was built from. */
  code: number;
  /** Its versionName, `0.<code>`. */
  name: string;
  /** The commit it was built from. */
  commit: string;
  sha256: string;
  size: number;
}

/** The package HQ keeps, where it keeps it. */
export interface AndroidPackage extends AndroidRelease {
  path: string;
}

/** What the API reads: the package HQ offers now, if any. */
export interface AndroidOffer {
  offer(): AndroidPackage | null;
  start(): void;
  stop(): void;
}

/** A Release as GitHub lists it, before its description is read. */
export interface AndroidCandidate {
  tag: string;
  code: number;
  apk: string;
  json: string;
}

export interface AndroidAppOptions {
  /** Where the package is kept: `android/` beside the database. */
  dir: string;
  /** What HQ runs. With no commit, nothing is offered: no Release can be known to match it. */
  build?: BuildInfo;
  logger: Logger;
  /** `owner/name` of the GitHub repository HQ's checkout comes from; its `origin` by default. */
  repository?: () => Promise<string | null>;
  /** Whether `ancestor` is in `descendant`'s history; HQ's Git history by default. */
  isAncestor?: (ancestor: string, descendant: string) => Promise<boolean>;
  fetch?: typeof fetch;
  intervalMs?: number;
}

/** The description is a few hundred bytes; the package a few megabytes. */
const MAX_DESCRIPTION_BYTES = 64 * 1024;
const MAX_PACKAGE_BYTES = 200 * 1024 * 1024;
/** Releases looked at in one round, newest first: enough for an HQ a few app changes behind main. */
const MAX_CANDIDATES = 10;
const DESCRIPTION = 'android.json';
const USER_AGENT = 'boss-agent-hq';
const TAG = /^android-0\.([1-9][0-9]{0,8})$/;
const SHA256 = /^[0-9a-f]{64}$/;

export class AndroidApp implements AndroidOffer {
  private current: AndroidPackage | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  /** GitHub's list as last read, and its ETag: an unchanged list costs nothing to ask for again. */
  private listed: { etag: string; candidates: AndroidCandidate[] } | null = null;
  /** Each Release's description once read, null when it was not one: Releases do not change. */
  private readonly described = new Map<string, AndroidRelease | null>();
  /** The last problem written to the log, so a repeated one is written once. */
  private said: string | null = null;
  private readonly logger: Logger;
  private readonly fetch: typeof fetch;

  constructor(private readonly options: AndroidAppOptions) {
    this.logger = options.logger.child({ component: 'android' });
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  offer(): AndroidPackage | null {
    return this.current;
  }

  /** Offers what it kept, then looks now and every ten minutes. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), this.options.intervalMs ?? 10 * 60_000);
    this.timer.unref();
    void this.check(true);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look at GitHub's Releases; `first` takes up what was kept before that. A call while one runs shares it. */
  check(first = false): Promise<void> {
    this.running ??= (first ? this.load() : Promise.resolve())
      .then(() => this.round())
      .catch((error: unknown) => this.say('the Android app could not be fetched from GitHub', error))
      .finally(() => { this.running = null; });
    return this.running;
  }

  private async round(): Promise<void> {
    const commit = this.options.build?.commit;
    if (!commit || !COMMIT_ID.test(commit)) return this.say('HQ runs no known commit, so it offers no Android app');
    const repository = await (this.options.repository ?? originRepository)();
    if (!repository) return this.say('HQ\'s checkout is not from GitHub, so it offers no Android app');
    for (const candidate of (await this.list(repository)).slice(0, MAX_CANDIDATES)) {
      const release = await this.describe(candidate);
      if (!release || !(await this.inHistory(release.commit, commit))) continue;
      if (this.current?.code === release.code && this.current.sha256 === release.sha256) break;
      await this.download(candidate, release);
      break;
    }
    this.said = null;
  }

  /** GitHub's Releases of the app, newest first. */
  private async list(repository: string): Promise<AndroidCandidate[]> {
    const response = await this.fetch(`https://api.github.com/repos/${repository}/releases?per_page=100`, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': USER_AGENT,
        'x-github-api-version': '2022-11-28',
        ...(this.listed ? { 'if-none-match': this.listed.etag } : {}),
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 304 && this.listed) return this.listed.candidates;
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${repository}'s releases`);
    const candidates = androidCandidates(await response.json());
    const etag = response.headers.get('etag');
    this.listed = etag ? { etag, candidates } : null;
    return candidates;
  }

  private async describe(candidate: AndroidCandidate): Promise<AndroidRelease | null> {
    if (this.described.has(candidate.tag)) return this.described.get(candidate.tag)!;
    const response = await this.fetch(candidate.json, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${candidate.tag}'s description`);
    const text = await response.text();
    let release = text.length <= MAX_DESCRIPTION_BYTES ? readRelease(text) : null;
    if (release && release.code !== candidate.code) release = null;
    if (!release) this.logger.warn('an Android release does not describe its package', { release: candidate.tag });
    this.described.set(candidate.tag, release);
    return release;
  }

  /** Downloads the package beside the one offered, and offers it once it is the one described. */
  private async download(candidate: AndroidCandidate, release: AndroidRelease): Promise<void> {
    const { dir } = this.options;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `boss-${release.name}.apk`);
    const partial = `${path}.part`;
    try {
      const response = await this.fetch(candidate.apk, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(10 * 60_000) });
      if (!response.ok || !response.body) throw new Error(`GitHub answered ${response.status} for ${candidate.tag}'s package`);
      const hash = createHash('sha256');
      let size = 0;
      const count = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          size += chunk.length;
          if (size > release.size) return done(new Error(`${candidate.tag}'s package is larger than it says`));
          hash.update(chunk);
          done(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body as WebReadableStream<Uint8Array>), count, createWriteStream(partial, { mode: 0o600 }));
      if (size !== release.size || hash.digest('hex') !== release.sha256) throw new Error(`${candidate.tag}'s package is not the one it describes`);
      await rename(partial, path);
      // The description last: a stop before it leaves the one before it, and its package, as they were.
      await writeAtomically(join(dir, DESCRIPTION), `${JSON.stringify(release)}\n`);
    } finally {
      await rm(partial, { force: true });
    }
    this.current = { ...release, path };
    this.logger.info('HQ offers the Android app', { version: release.name, commit: release.commit });
    await this.removeOthers(path);
  }

  /** What an earlier run kept, offered again if it is still a package of HQ's own code. */
  private async load(): Promise<void> {
    const { dir } = this.options;
    const text = await readFile(join(dir, DESCRIPTION), 'utf8').catch(() => null);
    if (text === null) return;
    const release = readRelease(text);
    const commit = this.options.build?.commit;
    if (!release || !commit || !(await this.inHistory(release.commit, commit))) return;
    const path = join(dir, `boss-${release.name}.apk`);
    if (!(await matches(path, release))) {
      this.logger.warn('the Android app HQ kept is not the package it was', { version: release.name });
      return;
    }
    this.current = { ...release, path };
    await this.removeOthers(path);
  }

  private async inHistory(ancestor: string, descendant: string): Promise<boolean> {
    return (this.options.isAncestor ?? ((a: string, d: string) => isAncestor(a, d)))(ancestor, descendant);
  }

  /** Every other package, and anything a stopped download left. */
  private async removeOthers(keep: string): Promise<void> {
    const { dir } = this.options;
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const path = join(dir, name);
      if (path !== keep && /^boss-0\.[0-9]+\.apk(?:\.part)?$/.test(name)) await rm(path, { force: true });
    }
  }

  private say(message: string, error?: unknown): void {
    const fields = error === undefined ? {} : { error: describeError(error) };
    const said = `${message}\n${JSON.stringify(fields)}`;
    if (said === this.said) return;
    this.said = said;
    if (error === undefined) this.logger.info(message);
    else this.logger.warn(message, fields);
  }
}

/** The app's Releases in GitHub's list, newest first: drafts, pre-releases and anything malformed passed over. */
export function androidCandidates(body: unknown): AndroidCandidate[] {
  if (!Array.isArray(body)) throw new Error('GitHub sent no list of releases');
  const found: AndroidCandidate[] = [];
  for (const release of body) {
    if (!isRecord(release) || release.draft === true || release.prerelease === true || typeof release.tag_name !== 'string') continue;
    const code = TAG.exec(release.tag_name)?.[1];
    if (code === undefined) continue;
    const assets = Array.isArray(release.assets) ? release.assets.filter(isRecord) : [];
    const apk = downloadUrl(assets.find((asset) => asset.name === `boss-0.${code}.apk`));
    const json = downloadUrl(assets.find((asset) => asset.name === 'boss-android.json'));
    if (apk && json) found.push({ tag: release.tag_name, code: Number(code), apk, json });
  }
  return found.sort((a, b) => b.code - a.code);
}

/** What `boss-android.json` says, or null when it is not a description of a package. */
export function androidRelease(value: unknown): AndroidRelease | null {
  if (!isRecord(value)) return null;
  const { code, name, commit, sha256, size } = value;
  if (typeof code !== 'number' || !Number.isSafeInteger(code) || code < 1) return null;
  if (name !== `0.${code}` || typeof commit !== 'string' || !COMMIT_ID.test(commit)) return null;
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) return null;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > MAX_PACKAGE_BYTES) return null;
  return { code, name, commit, sha256, size };
}

function readRelease(text: string): AndroidRelease | null {
  try {
    return androidRelease(JSON.parse(text));
  } catch {
    return null;
  }
}

/** `owner/name` for a GitHub remote URL, in any of the forms Git writes it; null for any other host. */
export function githubRepository(url: string): string | null {
  const match = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::22)?\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/
    .exec(url.trim());
  if (!match || match[1] === '.' || match[1] === '..' || match[2] === '.' || match[2] === '..') return null;
  return `${match[1]}/${match[2]}`;
}

/** The GitHub repository HQ's checkout fetches from, by its `origin`. */
async function originRepository(): Promise<string | null> {
  try {
    const { stdout } = await git('git', ['remote', 'get-url', 'origin'], { cwd: checkoutRoot(), encoding: 'utf8', timeout: 10_000 });
    return githubRepository(stdout);
  } catch {
    return null;
  }
}

/** A Release's own address on github.com, which redirects to the file. */
function downloadUrl(asset: Record<string, unknown> | undefined): string | null {
  const url = asset?.browser_download_url;
  if (typeof url !== 'string') return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'github.com' ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Whether the file at `path` is the package `release` describes. */
async function matches(path: string, release: AndroidRelease): Promise<boolean> {
  const found = await stat(path).catch(() => null);
  if (found?.size !== release.size) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex') === release.sha256;
}

async function writeAtomically(path: string, text: string): Promise<void> {
  const partial = `${path}.part`;
  await writeFile(partial, text, { mode: 0o600 });
  await rename(partial, path);
}
