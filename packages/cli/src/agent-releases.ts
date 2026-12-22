import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentKind } from './agent-catalog.js';

/**
 * Each agent's newest release from its maker, as Orca reads it (ADR-0050): Claude Code
 * from the release folder its own installer reads, Codex from the package its own
 * installer downloads, with GitHub's copy of the same release when that fails.
 */

export interface ReleaseFile {
  url: string;
  sha256: string;
  /** Null when the maker publishes no size; the download's own length is used then. */
  bytes: number | null;
  /** A bare executable, or a package unpacked where it is installed. */
  format: 'file' | 'tar.gz';
}

export interface AgentRelease {
  kind: AgentKind;
  version: string;
  file: ReleaseFile;
}

export class ReleaseLookupError extends Error {
  constructor(readonly host: string, message: string) {
    super(message);
    this.name = 'ReleaseLookupError';
  }
}

export const CLAUDE_RELEASES = 'https://downloads.claude.ai/claude-code-releases';
export const CODEX_RELEASES = 'https://releases.openai.com/codex';
export const CODEX_GITHUB_LATEST = 'https://api.github.com/repos/openai/codex/releases/latest';

const SHA256 = /^[a-f0-9]{64}$/;
const VERSION = /^\d+\.\d+\.\d+$/;

/** Whether this Linux runs on musl: glibc builds report a glibc version, musl ones none. */
export function isMuslHost(platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'linux') return false;
  try {
    const header = (process.report?.getReport() as { header?: Record<string, unknown> } | undefined)?.header;
    return !(header && 'glibcVersionRuntime' in header);
  } catch {
    return false;
  }
}

/** Claude Code's folder for this machine; null where it ships no build. */
export function claudePlatform(platform: NodeJS.Platform = process.platform, arch: string = process.arch, musl = isMuslHost(platform)): string | null {
  if (arch !== 'x64' && arch !== 'arm64') return null;
  if (platform === 'darwin') return `darwin-${arch}`;
  return platform === 'linux' ? `linux-${arch}${musl ? '-musl' : ''}` : null;
}

/** Codex's package target for this machine; its Linux builds are static. */
export function codexTarget(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | null {
  const cpu = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : null;
  const os = platform === 'darwin' ? 'apple-darwin' : platform === 'linux' ? 'unknown-linux-musl' : null;
  return cpu && os ? `${cpu}-${os}` : null;
}

/** Claude Code's own `autoUpdatesChannel`, which its updates follow: `latest` unless it says `stable`. */
export function claudeChannel(env: NodeJS.ProcessEnv = process.env): 'latest' | 'stable' {
  const dir = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude');
  try {
    const settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8').replace(/^\uFEFF/, '')) as { autoUpdatesChannel?: unknown };
    return settings.autoUpdatesChannel === 'stable' ? 'stable' : 'latest';
  } catch {
    return 'latest';
  }
}

type Fetch = typeof fetch;

export interface LookupOptions {
  fetch?: Fetch;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  musl?: boolean;
}

/** The newest release for this machine; null when its maker ships none for it. Throws when it cannot be read. */
export async function latestRelease(kind: AgentKind, options: LookupOptions = {}): Promise<AgentRelease | null> {
  return kind === 'claude' ? latestClaude(options) : latestCodex(options);
}

async function latestClaude(options: LookupOptions): Promise<AgentRelease | null> {
  const platform = claudePlatform(options.platform, options.arch, options.musl);
  if (!platform) return null;
  const get = options.fetch ?? fetch;
  const host = new URL(CLAUDE_RELEASES).host;
  const channel = claudeChannel(options.env);
  const versionText = await text(get, `${CLAUDE_RELEASES}/${channel}`, host, options.signal);
  const version = versionText.trim();
  if (!VERSION.test(version)) throw new ReleaseLookupError(host, `unexpected Claude Code version ${JSON.stringify(version.slice(0, 40))}`);
  const manifest = JSON.parse(await text(get, `${CLAUDE_RELEASES}/${version}/manifest.json`, host, options.signal)) as {
    version?: unknown; platforms?: Record<string, { binary?: unknown; checksum?: unknown; size?: unknown }>;
  };
  const build = manifest.platforms?.[platform];
  if (manifest.version !== version || !build) return null;
  if (typeof build.binary !== 'string' || !/^claude$/.test(build.binary) || typeof build.checksum !== 'string' || !SHA256.test(build.checksum)
    || typeof build.size !== 'number' || !Number.isSafeInteger(build.size) || build.size <= 0) {
    throw new ReleaseLookupError(host, `Claude Code ${version} has no usable build for ${platform}`);
  }
  return { kind: 'claude', version, file: { url: `${CLAUDE_RELEASES}/${version}/${platform}/${build.binary}`, sha256: build.checksum, bytes: build.size, format: 'file' } };
}

interface ReleaseAsset { name?: unknown; digest?: unknown; browser_download_url?: unknown; size?: unknown }

async function latestCodex(options: LookupOptions): Promise<AgentRelease | null> {
  const target = codexTarget(options.platform, options.arch);
  if (!target) return null;
  const get = options.fetch ?? fetch;
  const asset = `codex-package-${target}.tar.gz`;
  let first: unknown;
  for (const source of [`${CODEX_RELEASES}/channels/latest`, CODEX_GITHUB_LATEST]) {
    const host = new URL(source).host;
    try {
      const release = JSON.parse(await text(get, source, host, options.signal)) as { tag_name?: unknown; assets?: ReleaseAsset[] };
      const version = typeof release.tag_name === 'string' ? /^rust-v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1] : undefined;
      if (!version) throw new ReleaseLookupError(host, 'unexpected Codex release tag');
      const found = (release.assets ?? []).find((candidate) => candidate.name === asset);
      if (!found) return null;
      const digest = typeof found.digest === 'string' && found.digest.startsWith('sha256:') ? found.digest.slice(7).toLowerCase() : null;
      const url = typeof found.browser_download_url === 'string' ? found.browser_download_url : null;
      if (!digest || !SHA256.test(digest) || !url || new URL(url).protocol !== 'https:') throw new ReleaseLookupError(host, `Codex ${version} lists no checksum for ${asset}`);
      const bytes = typeof found.size === 'number' && Number.isSafeInteger(found.size) && found.size > 0 ? found.size : null;
      return { kind: 'codex', version, file: { url, sha256: digest, bytes, format: 'tar.gz' } };
    } catch (error) {
      if (options.signal?.aborted) throw error;
      first ??= error;
    }
  }
  throw first;
}

async function text(get: Fetch, url: string, host: string, signal?: AbortSignal): Promise<string> {
  let response: Response;
  try {
    response = await get(url, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000), headers: { 'user-agent': 'boss-agent' } });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ReleaseLookupError(host, `could not reach ${host}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ReleaseLookupError(host, `${host} answered ${response.status}`);
  }
  if (new URL(response.url || url).protocol !== 'https:') throw new ReleaseLookupError(host, `${host} redirected off HTTPS`);
  return response.text();
}
