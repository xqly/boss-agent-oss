/**
 * Structured logging, shared by every component because all of them need it and
 * none of them should invent their own.
 *
 * Lines go to stderr as JSON so that a systemd/launchd journal is greppable, or
 * as a short human form when a terminal is attached. A service also hands every
 * line to its service log (`service-log.ts`), which is what can be read remotely.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  /** Returns a logger that stamps `fields` onto everything it writes. */
  child(fields: Record<string, unknown>): Logger;
}

/** One thing a logger was told, before any level decided who gets to read it. */
export interface LogRecord {
  /** Milliseconds since the epoch. */
  ts: number;
  level: LogLevel;
  msg: string;
  fields: Record<string, unknown>;
}

export interface LoggerOptions {
  /** The least severe level written to stderr. It does not narrow what `sink` is handed. */
  level?: LogLevel;
  /** JSON lines when true, one human line when false. Defaults to !isTTY. */
  json?: boolean;
  component?: string;
  write?: (line: string) => void;
  /**
   * Handed every record at every level, `debug` included, whatever `level` is: the
   * service log (`service-log.ts`) keeps what the journal was not asked to.
   */
  sink?: (record: LogRecord) => void;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? 'info';
  const json = options.json ?? !process.stderr.isTTY;
  const write = options.write ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const base: Record<string, unknown> = options.component ? { component: options.component } : {};
  return build(base);

  function build(bound: Record<string, unknown>): Logger {
    const log = (entryLevel: LogLevel, message: string, fields?: Record<string, unknown>): void => {
      const merged = { ...bound, ...fields };
      if (options.sink) {
        try {
          options.sink({ ts: Date.now(), level: entryLevel, msg: message, fields: merged });
        } catch {
          // A sink that fails must not take the line's own caller down with it.
        }
      }
      if (ORDER[entryLevel] < ORDER[level]) return;
      if (json) {
        write(JSON.stringify({ ts: new Date().toISOString(), level: entryLevel, msg: message, ...merged }));
      } else {
        const suffix = Object.keys(merged).length > 0 ? ` ${formatFields(merged)}` : '';
        write(`${entryLevel.toUpperCase().padEnd(5)} ${message}${suffix}`);
      }
    };
    return {
      debug: (message, fields) => log('debug', message, fields),
      info: (message, fields) => log('info', message, fields),
      warn: (message, fields) => log('warn', message, fields),
      error: (message, fields) => log('error', message, fields),
      child: (fields) => build({ ...bound, ...fields }),
    };
  }
}

function formatFields(fields: Record<string, unknown>): string {
  return Object.entries(fields)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(' ');
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};

/** For error fields: never let a thrown non-Error stringify to `[object Object]`. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
