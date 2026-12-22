import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { bossHome, type LogLevel, type Logger } from '@boss/protocol';
import { english } from '@boss/i18n';
import { parseTokenValue, readTokenFile } from './tokens.js';
import { isRecord } from './wire.js';

/**
 * Two configurations live here: the Hub's own (`hub.json`), and the `hub` section of
 * a Node's `config.json`, which says how that Node reaches its Hub. The Daemon passes
 * the second through without reading it (ADR-0001), so it is parsed here, by the only
 * code that understands it.
 */

export class HubConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HubConfigError';
  }
}

/* ── The Hub ───────────────────────────────────────────────────────────── */

export interface HubServerConfig {
  /** Browser address used for authenticated deep links. */
  publicUrl?: string | null;
  configPath: string | null;
  listen: { host: string; port: number };
  /** Serve https/wss directly. Null serves plain http, which is safe only behind something. */
  tls: { certPath: string; keyPath: string } | null;
  /**
   * Allows plain http on a non-loopback address, for a Hub behind a TLS-terminating
   * reverse proxy or on a private network such as Tailscale. Named to be uncomfortable.
   */
  insecure: boolean;
  databasePath: string;
  /** How many recent feed entries to persist and offer on opening or reconnecting. */
  eventBufferSize: number;
  logLevel: LogLevel;
  /**
   * Browser origins allowed to open the stream, besides the Hub's own. Needed only
   * when the page is served from somewhere else, which by default it is not.
   */
  allowedOrigins: string[];
  /**
   * The language of push notifications, and of the page until a browser says otherwise:
   * a tag such as "zh-CN" with a catalog in `@boss/i18n`. Null is English.
   */
  language: string | null;
  /** Opaque upstream settings, built by the composer and restricted to one User. */
  connectors: HubConnectorConfig[];
  /**
   * The Secretary (ADR-0032): where its model is served, and the model an account runs on
   * until it picks another. Null when `"assistant": false` turns it off; otherwise each
   * account's runs once that account adds its own key (ADR-0049). `keyPath` is the key
   * the Secretaries shared before, read once to give it to an HQ's only User.
   */
  assistant: { keyPath: string; model: string; baseUrl: string } | null;
}

export interface HubConnectorConfig {
  user: string;
  kind: string;
  enabled?: boolean;
  [key: string]: unknown;
}

export const DEFAULT_HUB_PORT = 7878;

/** HQ's home: the same directory a Leader on this machine uses. */
export function hubHome(env: NodeJS.ProcessEnv = process.env): string {
  return bossHome(env);
}

export function defaultHubConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.BOSS_HUB_CONFIG?.trim();
  if (override) return expandHome(override, env);
  return join(hubHome(env), 'hub.json');
}

export function defaultHubDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(hubHome(env), 'hub.db');
}

export function loadHubServerConfig(path: string = defaultHubConfigPath(), env: NodeJS.ProcessEnv = process.env): HubServerConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new HubConfigError(`cannot read ${path}: ${(error as Error).message} (run "boss hq init" first)`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new HubConfigError(`${path} is not valid JSON: ${(error as Error).message}`);
  }
  if (!isRecord(raw)) throw new HubConfigError(`${path} must hold a JSON object`);
  return parseHubServerConfig(raw, { configPath: path, env });
}

export function parseHubServerConfig(
  raw: Record<string, unknown>,
  options: { configPath?: string | null; env?: NodeJS.ProcessEnv } = {},
): HubServerConfig {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? null;
  const baseDir = configPath ? dirname(configPath) : hubHome(env);
  const problems: string[] = [];

  const listen = parseListen(raw.listen, problems);

  let tls: HubServerConfig['tls'] = null;
  if (raw.tls !== undefined && raw.tls !== null) {
    if (!isRecord(raw.tls) || typeof raw.tls.cert !== 'string' || typeof raw.tls.key !== 'string') {
      problems.push('tls must be {"cert": "<path>", "key": "<path>"} or null');
    } else {
      tls = { certPath: resolveFrom(baseDir, raw.tls.cert, env), keyPath: resolveFrom(baseDir, raw.tls.key, env) };
    }
  }

  const insecure = raw.insecure === true;
  if (listen && !tls && !insecure && !isLoopbackHost(listen.host)) {
    problems.push(
      `listen is ${listen.host}, which is reachable from other machines, and there is no tls: ` +
        'passwords and sign-in tokens would cross the network in the clear. Configure tls, listen on 127.0.0.1 ' +
        'behind a TLS-terminating proxy, or set "insecure": true if the network itself is private',
    );
  }

  let publicUrl: string | null = null;
  if (raw.publicUrl !== undefined && raw.publicUrl !== null) {
    try {
      const address = new URL(String(raw.publicUrl));
      if (!['https:', 'http:'].includes(address.protocol) || address.username || address.password || address.search || address.hash || address.pathname !== '/') throw new Error();
      if (address.protocol === 'http:' && !insecure && !isLoopbackHost(address.hostname)) throw new Error();
      publicUrl = address.origin;
    } catch { problems.push(english.t('files.invalidPublicUrl')); }
  }

  const eventBufferSize = raw.eventBufferSize ?? 1000;
  if (typeof eventBufferSize !== 'number' || !Number.isInteger(eventBufferSize) || eventBufferSize < 10 || eventBufferSize > 100_000) {
    problems.push('eventBufferSize must be an integer between 10 and 100000');
  }

  const logLevel = raw.logLevel ?? 'info';
  if (!['debug', 'info', 'warn', 'error'].includes(logLevel as string)) {
    problems.push('logLevel must be one of debug, info, warn, error');
  }

  const allowedOrigins = raw.allowedOrigins ?? [];
  if (!Array.isArray(allowedOrigins) || !allowedOrigins.every((o) => typeof o === 'string')) {
    problems.push('allowedOrigins must be an array of strings such as "https://hub.example.com"');
  }
  // A single configured HTTPS origin already identifies this Hub's public page.
  // Never infer from an untrusted Host/Forwarded header or an ambiguous list.
  // An explicit null retains the Operator's choice to disable these links.
  if (raw.publicUrl === undefined && Array.isArray(allowedOrigins) && allowedOrigins.length === 1) {
    try {
      const origin = new URL(String(allowedOrigins[0]));
      if (origin.protocol === 'https:' && !origin.username && !origin.password && origin.pathname === '/' && !origin.search && !origin.hash) publicUrl = origin.origin;
    } catch { /* No usable configured public address. */ }
  }

  const language = raw.language ?? null;
  if (language !== null && (typeof language !== 'string' || !isLanguageTag(language))) {
    problems.push('language must be a language tag such as "zh-CN", or null for English');
  }

  const connectors: HubConnectorConfig[] = [];
  const upstreams = new Set<string>();
  if (raw.connectors !== undefined && !Array.isArray(raw.connectors)) {
    problems.push(english.t('hubConfig.connectorsArray'));
  } else {
    for (const value of raw.connectors ?? []) {
      if (!isRecord(value)) {
        problems.push(english.t('hubConfig.connectorObject'));
        continue;
      }
      if (typeof value.user !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,31}$/.test(value.user)) {
        problems.push(english.t('hubConfig.connectorUser'));
        continue;
      }
      if (typeof value.kind !== 'string' || value.kind.trim() === '') {
        problems.push(english.t('hubConfig.connectorKind'));
        continue;
      }
      if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
        problems.push(english.t('web.channels.invalid'));
        continue;
      }
      const key = `${value.user}:${value.kind}`;
      if (upstreams.has(key)) {
        problems.push(english.t('hubConfig.connectorDuplicate', { user: value.user, kind: value.kind }));
        continue;
      }
      upstreams.add(key);
      connectors.push({ ...value, user: value.user, kind: value.kind });
    }
  }

  // `operatorTokenPath`, from before Users (ADR-0012), is ignored like any unknown key.
  const databasePath = optionalPath(raw.databasePath, 'databasePath', problems);

  let assistant: { keyPath: string; model: string; baseUrl: string } | null = null;
  if (raw.assistant !== false) {
    const value = raw.assistant ?? {};
    if (!isRecord(value)) {
      problems.push('assistant must be an object, or false to turn the Secretary off');
    } else {
      const keyPath = optionalPath(value.keyPath, 'assistant.keyPath', problems);
      const model = value.model ?? 'deepseek-flash';
      if (typeof model !== 'string' || !/^[A-Za-z0-9._:-]{1,100}$/.test(model)) problems.push('assistant.model must name a model, such as "deepseek-flash"');
      let baseUrl = 'https://api.deepseek.com/anthropic';
      if (value.baseUrl !== undefined) {
        try {
          const url = new URL(String(value.baseUrl));
          if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
          baseUrl = url.href.replace(/\/+$/, '');
        } catch { problems.push('assistant.baseUrl must be an http(s) address without credentials'); }
      }
      assistant = {
        keyPath: keyPath ? resolveFrom(baseDir, keyPath, env) : join(hubHome(env), 'deepseek.key'),
        model: model as string,
        baseUrl,
      };
    }
  }

  if (problems.length > 0 || !listen) {
    throw new HubConfigError(`invalid hub config${configPath ? ` (${configPath})` : ''}:\n  - ${problems.join('\n  - ')}`);
  }

  return {
    configPath,
    listen,
    publicUrl,
    tls,
    insecure,
    databasePath: databasePath ? resolveFrom(baseDir, databasePath, env) : defaultHubDatabasePath(env),
    eventBufferSize: eventBufferSize as number,
    logLevel: logLevel as LogLevel,
    allowedOrigins: (allowedOrigins as string[]).map((o) => o.replace(/\/+$/, '')),
    language: language as string | null,
    connectors,
    assistant,
  };
}

function isLanguageTag(value: string): boolean {
  try {
    new Intl.Locale(value);
    return true;
  } catch {
    return false;
  }
}

function parseListen(value: unknown, problems: string[]): { host: string; port: number } | null {
  if (value === undefined) return { host: '127.0.0.1', port: DEFAULT_HUB_PORT };
  let host: unknown;
  let port: unknown;
  if (typeof value === 'string') {
    const parsed = splitHostPort(value);
    if (!parsed) {
      problems.push(`listen "${value}" is not host:port`);
      return null;
    }
    ({ host, port } = parsed);
  } else if (isRecord(value)) {
    host = value.host ?? '127.0.0.1';
    port = value.port ?? DEFAULT_HUB_PORT;
  } else {
    problems.push('listen must be "host:port" or {"host", "port"}');
    return null;
  }
  if (typeof host !== 'string' || host.length === 0) {
    problems.push('listen.host must be a non-empty string');
    return null;
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
    problems.push('listen.port must be an integer between 0 and 65535');
    return null;
  }
  return { host, port };
}

/** `127.0.0.1:7878`, `[::1]:7878`, `:7878` (all interfaces is not implied: loopback). */
export function splitHostPort(value: string): { host: string; port: number } | null {
  const match = /^(?:\[([^\]]+)\]|([^:[\]]*)):(\d{1,5})$/.exec(value.trim());
  if (!match) return null;
  const port = Number(match[3]);
  if (port > 65535) return null;
  return { host: match[1] ?? (match[2] || '127.0.0.1'), port };
}

export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  return bare === 'localhost' || bare === '::1' || /^127(\.\d{1,3}){3}$/.test(bare);
}

/* ── A Node's link to its Hub ──────────────────────────────────────────── */

export interface HubLinkConfig {
  /** The Hub's base URL as the Operator wrote it: `https://hub.example:7878`. */
  url: string;
  /** Where the Node link connects: `wss://hub.example:7878/node/v1`. */
  nodeUrl: string;
  /** Where the health check and whoami go: `https://hub.example:7878`. */
  httpBase: string;
  /** Never logged, never included in an error message. */
  token: string;
  tokenPath: string | null;
  /** A CA bundle to trust for a Hub with a private certificate. */
  caPath: string | null;
  allowInsecure: boolean;
}

export const HUB_TOKEN_ENV = 'BOSS_HUB_TOKEN';

export function parseHubLinkConfig(
  raw: Record<string, unknown>,
  options: { logger: Logger; env?: NodeJS.ProcessEnv; baseDir?: string },
): HubLinkConfig {
  const env = options.env ?? process.env;
  const baseDir = options.baseDir ?? hubHome(env);

  if (typeof raw.url !== 'string' || raw.url.trim() === '') {
    throw new HubConfigError('hub.url must be the Hub\'s address, such as "https://hub.example.com:7878"');
  }
  const allowInsecure = raw.allowInsecure === true;
  const { nodeUrl, httpBase } = hubEndpoints(raw.url.trim(), allowInsecure);

  const tokenPath = typeof raw.tokenPath === 'string' && raw.tokenPath.trim() ? resolveFrom(baseDir, raw.tokenPath.trim(), env) : null;
  let token: string;
  if (tokenPath) {
    token = readTokenFile(tokenPath, 'node', options.logger);
  } else if (env[HUB_TOKEN_ENV]?.trim()) {
    token = parseTokenValue(env[HUB_TOKEN_ENV], 'node', `$${HUB_TOKEN_ENV}`);
  } else {
    throw new HubConfigError(
      `hub.tokenPath is not set and $${HUB_TOKEN_ENV} is empty: the Leader needs the badge "boss hq add-leader" printed`,
    );
  }

  const caPath = typeof raw.caPath === 'string' && raw.caPath.trim() ? resolveFrom(baseDir, raw.caPath.trim(), env) : null;

  return { url: raw.url.trim(), nodeUrl, httpBase, token, tokenPath, caPath, allowInsecure };
}

/**
 * Derives both endpoints from one base URL, accepting http(s) or ws(s) for it.
 *
 * Plain text to anything but this machine is refused unless asked for: the Node token
 * would travel in the clear, and whoever has it can impersonate this Node to the Hub.
 */
export function hubEndpoints(url: string, allowInsecure: boolean): { nodeUrl: string; httpBase: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new HubConfigError(`hub.url "${url}" is not a URL`);
  }
  const secure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const plain = parsed.protocol === 'http:' || parsed.protocol === 'ws:';
  if (!secure && !plain) throw new HubConfigError(`hub.url must be https:// (or http:// on loopback), not ${parsed.protocol}`);
  if (plain && !allowInsecure && !isLoopbackHost(parsed.hostname)) {
    throw new HubConfigError(
      `hub.url is plain ${parsed.protocol.slice(0, -1)} to ${parsed.hostname}, which would send the Node token in the clear. ` +
        'Use https://, or set hub.allowInsecure if the network itself is private',
    );
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  const httpBase = `${secure ? 'https' : 'http'}://${parsed.host}${path}`;
  const nodeUrl = `${secure ? 'wss' : 'ws'}://${parsed.host}${path}/node/v1`;
  return { nodeUrl, httpBase };
}

/* ── paths ─────────────────────────────────────────────────────────────── */

// Local copies of the Daemon's two helpers: the Hub must not depend on the Daemon.

function expandHome(path: string, env: NodeJS.ProcessEnv): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  if (path.startsWith('$HOME/')) return join(env.HOME ?? homedir(), path.slice(6));
  return path;
}

function resolveFrom(baseDir: string, path: string, env: NodeJS.ProcessEnv): string {
  const expanded = expandHome(path, env);
  return isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
}

function optionalPath(value: unknown, name: string, problems: string[]): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim() === '') {
    problems.push(`${name} must be a non-empty path`);
    return null;
  }
  return value.trim();
}
