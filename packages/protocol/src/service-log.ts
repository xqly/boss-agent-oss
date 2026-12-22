import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { LogLevel, LogRecord } from './logging.js';

/**
 * The services' own logs, kept on disk so they can be read without a shell on the
 * machine: by `boss service-logs` there, and through the Hub from anywhere.
 *
 * This is not the EventLog. The EventLog says what Sessions did; this says what the
 * Daemon, the Runtime and the Hub themselves did, and why something did not happen.
 *
 * Two tiers, in separate files with separate budgets:
 *
 * - **info** — `info`, `warn` and `error`. What happened, at the pace things happen.
 * - **debug** — `debug` alone. Why it happened, at whatever pace the code says it.
 *
 * Debug is always recorded, whatever `logLevel` says: that key decides what reaches
 * the service manager's journal, and a problem is rarely kind enough to wait for a
 * restart at a higher level. Keeping the tiers apart is what makes that affordable —
 * a chatty debug hour rotates out debug lines, never the info history around them.
 */

export type LogTier = 'info' | 'debug';

export const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Past this size a file is moved aside to `<file>.1`, replacing the one there. */
export const SERVICE_LOG_ROTATE_BYTES = 1024 * 1024;
/** A string field longer than this is cut: one stack trace must not rotate the file. */
export const SERVICE_LOG_FIELD_CHARS = 4000;
export const LOGS_DEFAULT_LIMIT = 200;
export const LOGS_QUERY_LIMIT = 1000;
/** The most one answer carries, well inside a single frame of the Node link. */
export const LOGS_RESULT_BYTES = 1024 * 1024;

const SOURCE = /^[a-z][a-z0-9-]{0,31}$/;
const FILE = /^([a-z][a-z0-9-]{0,31})\.(info|debug)\.log(\.1)?$/;

export interface LogEntry {
  ts: number;
  level: LogLevel;
  /** Which service wrote it: `node`, `runtime` or `hub`. */
  source: string;
  msg: string;
  fields: Record<string, unknown>;
}

export interface LogsQuery {
  /** The least severe level wanted. `debug` reads both tiers. */
  level: LogLevel;
  /** The newest this many matching entries. */
  limit: number;
  /** Null for every service that has logged on the machine. */
  sources: string[] | null;
  /** Milliseconds since the epoch: at or after `since`, before `until`. */
  since: number | null;
  until: number | null;
  /** Kept when the message or a field contains this, whatever its case. */
  contains: string | null;
}

export type LogsResult =
  | {
      /** Oldest first. */
      entries: LogEntry[];
      /** Older entries matched too, and did not fit. */
      truncated: boolean;
      /** Every service with a log here, whether or not the query named it. */
      sources: string[];
    }
  | { error: 'unavailable' };

export function serviceLogDirectory(home: string): string {
  return join(home, 'logs');
}

export interface ServiceLog {
  readonly directory: string;
  readonly source: string;
  /** Never throws: a log that cannot be written must not stop what it describes. */
  write(record: LogRecord): void;
}

/**
 * One service's writer. Each line is appended synchronously, so what a process said
 * just before it died is on disk — which is the line that explains the death.
 */
export function createServiceLog(directory: string, source: string, options: { rotateBytes?: number } = {}): ServiceLog {
  if (!SOURCE.test(source)) throw new Error(`"${source}" is not a service log name`);
  const rotateBytes = options.rotateBytes ?? SERVICE_LOG_ROTATE_BYTES;
  const sizes: Record<LogTier, number | null> = { info: null, debug: null };
  let prepared = false;
  /** Orders this process's lines within one millisecond, across both tiers. */
  let written = 0;
  /** After a failure, stay quiet for a while instead of failing on every line. */
  let retryAt = 0;

  return {
    directory,
    source,
    write(record) {
      if (retryAt > Date.now()) return;
      try {
        if (!prepared) {
          mkdirSync(directory, { recursive: true, mode: 0o700 });
          prepared = true;
        }
        const tier: LogTier = record.level === 'debug' ? 'debug' : 'info';
        const path = join(directory, `${source}.${tier}.log`);
        const line = `${serialise(record, written++)}\n`;
        const bytes = Buffer.byteLength(line);
        let size = sizes[tier] ?? sizeOf(path);
        if (size > 0 && size + bytes > rotateBytes) {
          renameSync(path, `${path}.1`);
          size = 0;
        }
        appendFileSync(path, line, { mode: 0o600 });
        sizes[tier] = size + bytes;
      } catch {
        prepared = false;
        sizes.info = sizes.debug = null;
        retryAt = Date.now() + 60_000;
      }
    },
  };
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function serialise(record: LogRecord, n: number): string {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record.fields)) {
    const kept = clip(value);
    if (kept !== undefined) fields[key] = kept;
  }
  return redact(JSON.stringify({ ts: record.ts, n, level: record.level, msg: clipText(record.msg), fields }));
}

function clip(value: unknown): unknown {
  if (value === undefined || value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return clipText(value);
  if (value instanceof Error) return clipText(value.stack ?? value.message);
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    return clipText(String(value));
  }
  if (text === undefined) return undefined;
  return text.length > SERVICE_LOG_FIELD_CHARS ? clipText(text) : value;
}

function clipText(text: string): string {
  return text.length > SERVICE_LOG_FIELD_CHARS ? `${text.slice(0, SERVICE_LOG_FIELD_CHARS)}…` : text;
}

/**
 * Nothing is meant to log a credential, and these files can be read over the network,
 * so the two token shapes this system mints are cut out anyway, and so is a model key,
 * since HQ's log is the Admin's and each account's Secretary key is that account's own
 * (ADR-0049). It is a net under the rule, not a replacement for it.
 */
function redact(line: string): string {
  return line.replace(/\b(ba[lu]_)[A-Za-z0-9_-]{16,}/g, '$1[redacted]').replace(/\b(sk-)[A-Za-z0-9_-]{16,}/g, '$1[redacted]');
}

/**
 * The newest entries that match, oldest first. Reads whole files: each is capped at
 * the rotation size, so the most a query costs is known in advance.
 */
export function readServiceLog(directory: string, query: LogsQuery): LogsResult {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [], truncated: false, sources: [] };
    return { error: 'unavailable' };
  }
  const files = names
    .map((name) => ({ name, match: FILE.exec(name) }))
    .filter((file): file is { name: string; match: RegExpExecArray } => file.match !== null)
    .map(({ name, match }) => ({ name, source: match[1]!, tier: match[2] as LogTier, rotated: match[3] !== undefined }));
  const sources = [...new Set(files.map((file) => file.source))].sort();
  const wanted = files.filter((file) => (query.sources === null || query.sources.includes(file.source)) && (file.tier === 'info' || query.level === 'debug'));

  const floor = ORDER[query.level];
  const needle = query.contains?.toLowerCase() ?? null;
  const matched: Array<{ entry: LogEntry; n: number }> = [];
  for (const file of wanted) {
    let text: string;
    try {
      text = readFileSync(join(directory, file.name), 'utf8');
    } catch {
      // Rotated away between the listing and the read.
      continue;
    }
    for (const line of text.split('\n')) {
      if (line === '' || (needle !== null && !line.toLowerCase().includes(needle))) continue;
      const parsed = parseLine(line, file.source);
      if (!parsed || ORDER[parsed.entry.level] < floor) continue;
      const { entry } = parsed;
      if (query.since !== null && entry.ts < query.since) continue;
      if (query.until !== null && entry.ts >= query.until) continue;
      if (needle !== null && !`${entry.msg} ${JSON.stringify(entry.fields)}`.toLowerCase().includes(needle)) continue;
      matched.push(parsed);
    }
  }
  // Within a millisecond a service's lines keep the order it wrote them in, whichever
  // tier each went to: an info line and the debug line explaining it stay that way round.
  matched.sort((a, b) => a.entry.ts - b.entry.ts || compareText(a.entry.source, b.entry.source) || a.n - b.n);

  const entries: LogEntry[] = [];
  let bytes = 0;
  for (let index = matched.length - 1; index >= 0 && entries.length < query.limit; index--) {
    const { entry } = matched[index]!;
    bytes += Buffer.byteLength(JSON.stringify(entry));
    if (bytes > LOGS_RESULT_BYTES && entries.length > 0) break;
    entries.push(entry);
  }
  entries.reverse();
  return { entries, truncated: entries.length < matched.length, sources };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseLine(line: string, source: string): { entry: LogEntry; n: number } | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    // A line cut short by a crash or a full disk.
    return null;
  }
  if (!isRecord(value) || !Number.isFinite(value.ts) || !isLevel(value.level) || typeof value.msg !== 'string') return null;
  return {
    entry: { ts: value.ts as number, level: value.level, source, msg: value.msg, fields: isRecord(value.fields) ? value.fields : {} },
    n: Number.isSafeInteger(value.n) ? (value.n as number) : 0,
  };
}

/** What a caller may leave out, or write as text: a URL's parameters, a command line's flags. */
export interface LogsQueryInput {
  level?: unknown;
  limit?: unknown;
  sources?: unknown;
  since?: unknown;
  until?: unknown;
  contains?: unknown;
}

/** Fills in the defaults. Returns the name of the first field that is wrong instead. */
export function logsQuery(input: LogsQueryInput = {}): LogsQuery | { invalid: keyof LogsQueryInput } {
  const level = input.level ?? 'info';
  if (!isLevel(level)) return { invalid: 'level' };
  const limit = input.limit === undefined || input.limit === null || input.limit === '' ? LOGS_DEFAULT_LIMIT : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > LOGS_QUERY_LIMIT) return { invalid: 'limit' };
  let sources: string[] | null = null;
  if (input.sources !== undefined && input.sources !== null && input.sources !== '') {
    sources = (Array.isArray(input.sources) ? input.sources : String(input.sources).split(',')).map((source) => String(source).trim());
    if (sources.length === 0 || sources.length > 16 || !sources.every((source) => SOURCE.test(source))) return { invalid: 'sources' };
  }
  const since = moment(input.since);
  if (since === undefined) return { invalid: 'since' };
  const until = moment(input.until);
  if (until === undefined) return { invalid: 'until' };
  let contains: string | null = null;
  if (input.contains !== undefined && input.contains !== null && input.contains !== '') {
    if (typeof input.contains !== 'string' || input.contains.length > 200) return { invalid: 'contains' };
    contains = input.contains;
  }
  return { level, limit, sources, since, until, contains };
}

function moment(value: unknown): number | null | undefined {
  if (value === undefined || value === null || value === '') return null;
  const at = Number(value);
  return Number.isSafeInteger(at) && at >= 0 ? at : undefined;
}

export function validLogsQuery(value: unknown): value is LogsQuery {
  if (!isRecord(value)) return false;
  const normal = logsQuery(value);
  return !('invalid' in normal)
    && isLevel(value.level)
    && typeof value.limit === 'number'
    && (value.sources === null || Array.isArray(value.sources))
    && (value.since === null || typeof value.since === 'number')
    && (value.until === null || typeof value.until === 'number')
    && (value.contains === null || typeof value.contains === 'string');
}

export function validLogsResult(value: unknown): value is LogsResult {
  if (!isRecord(value)) return false;
  if ('error' in value) return value.error === 'unavailable';
  return typeof value.truncated === 'boolean'
    && Array.isArray(value.sources) && value.sources.every((source) => typeof source === 'string')
    && Array.isArray(value.entries) && value.entries.length <= LOGS_QUERY_LIMIT
    && value.entries.every((entry) => isRecord(entry) && Number.isFinite(entry.ts) && isLevel(entry.level)
      && typeof entry.source === 'string' && typeof entry.msg === 'string' && isRecord(entry.fields));
}

function isLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && (LOG_LEVELS as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
