import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bossHome, loadConfig } from '@boss/daemon';
import { english, translator, type BossTranslator, type MessageKey } from '@boss/i18n';
import {
  logsQuery,
  readServiceLog,
  serviceLogDirectory,
  type LogEntry,
  type LogLevel,
  type Logger,
  type LogsQuery,
  type LogsQueryInput,
} from '@boss/protocol';
import { buildInfo } from './build-info.js';
import { BOSS_VERSION } from './version.js';

/**
 * `boss service-logs`: what the services themselves logged (`service-log.ts` in the
 * protocol package), as opposed to `boss logs`, which is what Sessions did.
 *
 * Reads this machine's files directly, so it works with every service stopped — the
 * state in which their logs matter most. With `--hub` it asks a Hub instead: for that
 * Hub's own log, or with `--node` for one of the signed-in User's Nodes, which is how
 * a machine is diagnosed without a shell on it.
 */
export interface ServiceLogsOptions {
  configPath?: string;
  level?: string;
  lines?: string;
  source?: string;
  /** `15m`, `2h`, `1d`, a date, or milliseconds since the epoch. */
  since?: string;
  grep?: string;
  hub?: string;
  user?: string;
  passwordPath?: string;
  node?: string;
  /** Allows a password over plain http to a Hub that is not on loopback. */
  insecure?: boolean;
  fetch?: typeof globalThis.fetch;
  now?: number;
}

export interface ServiceLogsReport {
  entries: LogEntry[];
  truncated: boolean;
  sources: string[];
}

/** Carries a catalog key, so `main` can say it in the Operator's language. */
export class ServiceLogsError extends Error {
  constructor(readonly key: MessageKey, readonly params: Record<string, string | number> = {}) {
    super(english.t(key, params));
  }
}

export async function runServiceLogs(options: ServiceLogsOptions = {}): Promise<ServiceLogsReport> {
  const now = options.now ?? Date.now();
  const since = options.since === undefined ? undefined : parseSince(options.since, now);
  if (since === null) throw new ServiceLogsError('serviceLogs.invalidOption', { option: '--since' });
  const input: LogsQueryInput = { level: options.level, limit: options.lines, sources: options.source, since, contains: options.grep };
  const query = logsQuery(input);
  if ('invalid' in query) {
    const flag = { level: '--level', limit: '--lines', sources: '--source', since: '--since', until: '--since', contains: '--grep' }[query.invalid];
    throw new ServiceLogsError('serviceLogs.invalidOption', { option: flag });
  }
  if (options.hub === undefined) {
    if (options.node !== undefined || options.user !== undefined) throw new ServiceLogsError('serviceLogs.hubRequired');
    const result = readServiceLog(localLogDirectory(options.configPath), query);
    if ('error' in result) throw new ServiceLogsError('serviceLogs.unreadable');
    return result;
  }
  return readThroughHub(options, query);
}

/** The Node's configured home, or the default one on a machine that is only a Hub. */
function localLogDirectory(configPath: string | undefined): string {
  try {
    return serviceLogDirectory(loadConfig(configPath).home);
  } catch (error) {
    if (configPath !== undefined) throw error;
    return serviceLogDirectory(bossHome());
  }
}

async function readThroughHub(options: ServiceLogsOptions, query: LogsQuery): Promise<ServiceLogsReport> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (!options.user) throw new ServiceLogsError('serviceLogs.userRequired');
  let base: URL;
  try {
    base = new URL(options.hub!);
  } catch {
    throw new ServiceLogsError('serviceLogs.invalidOption', { option: '--hub' });
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') throw new ServiceLogsError('serviceLogs.invalidOption', { option: '--hub' });
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if (base.protocol === 'http:' && !loopback && !options.insecure) throw new ServiceLogsError('serviceLogs.insecure');
  const origin = base.origin;
  const passwordPath = options.passwordPath ?? join(bossHome(), 'hub-password');
  let password: string;
  try {
    password = readFileSync(passwordPath, 'utf8').trim();
  } catch {
    throw new ServiceLogsError('serviceLogs.passwordUnreadable', { path: passwordPath });
  }

  const call = async (path: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> => {
    let response: Response;
    try {
      response = await fetchImpl(`${origin}${path}`, { ...init, signal: AbortSignal.timeout(20_000) });
    } catch (error) {
      throw new ServiceLogsError('serviceLogs.hubUnreachable', { hub: origin, error: error instanceof Error ? error.message : String(error) });
    }
    const body: unknown = await response.json().catch(() => null);
    return { status: response.status, body: typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {} };
  };
  const refuse = (reply: { status: number; body: Record<string, unknown> }): never => {
    const error = reply.body.error as { message?: unknown } | undefined;
    throw new ServiceLogsError('serviceLogs.hubRefused', { status: reply.status, message: typeof error?.message === 'string' ? error.message : '' });
  };

  const signedIn = await call('/api/v1/signin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: options.user, password }),
  });
  if (signedIn.status !== 200 || typeof signedIn.body.token !== 'string') refuse(signedIn);
  const authorization = { Authorization: `Bearer ${signedIn.body.token as string}` };
  try {
    const params = new URLSearchParams({ level: query.level, limit: String(query.limit) });
    if (query.sources) params.set('source', query.sources.join(','));
    if (query.since !== null) params.set('since', String(query.since));
    if (query.contains !== null) params.set('contains', query.contains);
    const path = options.node === undefined ? '/api/v1/hub/logs' : `/api/v1/nodes/${encodeURIComponent(options.node)}/logs`;
    const reply = await call(`${path}?${params}`, { headers: authorization });
    if (reply.status !== 200 || !Array.isArray(reply.body.entries)) refuse(reply);
    return {
      entries: reply.body.entries as LogEntry[],
      truncated: reply.body.truncated === true,
      sources: Array.isArray(reply.body.sources) ? (reply.body.sources as string[]) : [],
    };
  } finally {
    // One command, one sign-in: nothing is left for the page's list of them.
    await call('/api/v1/signout', { method: 'POST', headers: authorization }).catch(() => {});
  }
}

const UNITS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Null when `text` is neither a span back from `now`, a moment, nor a date. */
export function parseSince(text: string, now: number): number | null {
  const span = /^(\d+)([smhd])$/.exec(text.trim());
  if (span) return Math.max(0, now - Number(span[1]) * UNITS[span[2]!]!);
  if (/^\d+$/.test(text.trim())) return Number(text);
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : at;
}

/** One line a person can read: when, how bad, who, what, and the fields after it. */
export function formatLogEntry(entry: LogEntry): string {
  const d = new Date(entry.ts);
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  const when = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  const fields = Object.entries(entry.fields)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(' ');
  return `${when} ${entry.level.toUpperCase().padEnd(5)} ${entry.source.padEnd(7)} ${entry.msg}${fields ? ` ${fields}` : ''}`;
}

/** The Node's language when it has a config, English on a machine without one. */
export function serviceLogsLanguage(configPath: string | undefined): BossTranslator {
  try {
    return translator(loadConfig(configPath).language);
  } catch {
    return english;
  }
}

/**
 * The first line of a service's life, and — should it come to that — the last: an
 * uncaught exception goes to stderr and takes the process with it, so without this
 * the service log would end one line before the explanation.
 */
export function announceService(logger: Logger, service: string, journalLevel: LogLevel): void {
  logger.info(`${service} starting`, { pid: process.pid, version: BOSS_VERSION, commit: buildInfo.commit, dirty: buildInfo.dirty, journal_level: journalLevel });
  // The monitor observes only: the exception still ends the process as it would have.
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    logger.error(`${service} is crashing`, { origin, error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
  });
}
