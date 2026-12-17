import { existsSync } from 'node:fs';
import { abbreviateSessionId, sessionLabel } from '@boss/protocol';
import { translator, type BossTranslator } from '@boss/i18n';
import { EventLog, loadConfig, type EventRow, type SessionRow } from '@boss/daemon';

/**
 * `boss logs`: what a Session did, read from the terminal.
 *
 * The one way to watch a task started from the phone without attaching to it —
 * full attach is the PTY complexity ADR-0002 exists to avoid. Like `status`, it
 * reads the EventLog directly rather than asking the Daemon, so it works with the
 * Daemon stopped, and `--follow` polls the table rather than subscribing: SQLite in
 * WAL mode lets a reader poll while the Daemon writes, and a subscription would be
 * a second socket protocol to keep alive for a convenience.
 */
export interface LogsOptions {
  configPath?: string;
  /** A Session id, its short form, the agent's id, a prefix of one, or a Project name. */
  target?: string;
}

export class LogsSource {
  private readonly log: EventLog;
  private readonly labels = new Map<string, string>();
  private readonly i18n: BossTranslator;

  constructor(private readonly options: LogsOptions) {
    const config = loadConfig(options.configPath);
    const path = config.databasePath;
    this.i18n = translator(config.language);
    if (!existsSync(path)) throw new Error(`Nothing logged yet: there is no EventLog at ${path}. Has the Daemon ever run?`);
    // Read-only: this is the Daemon's file, possibly at an older schema than this code.
    this.log = new EventLog(path, { readonly: true });
  }

  /**
   * The Sessions the target names, re-read on every call so that following a Project
   * picks up tasks started after the command was. Null means every Session.
   */
  sessionIds(): string[] | null {
    if (this.options.target === undefined) return null;
    const rows = this.log.findSessions(this.options.target);
    for (const row of rows) this.remember(row);
    return rows.map((row) => row.id);
  }

  tail(limit: number): EventRow[] {
    return this.retitle(this.log.tailEvents(limit, { sessionIds: this.sessionIds() }));
  }

  after(seq: number): EventRow[] {
    return this.retitle(this.log.eventsAfter(seq, { sessionIds: this.sessionIds() }));
  }

  label(sessionId: string | null): string {
    if (sessionId === null) return '-';
    const known = this.labels.get(sessionId);
    if (known) return known;
    const row = this.log.getSession(sessionId);
    return row ? this.remember(row) : abbreviateSessionId(sessionId);
  }

  close(): void {
    this.log.close();
  }

  /** A Session titled since its label was read is labelled afresh, by its Title. */
  private retitle(rows: EventRow[]): EventRow[] {
    for (const row of rows) if (row.kind === 'session.titled' && row.session_id !== null) this.labels.delete(row.session_id);
    return rows;
  }

  private remember(row: SessionRow): string {
    // An EventLog older than Titles has no such column, which reads as untitled.
    const label = sessionLabel(row.id, row.project, row.title || this.i18n.t('common.unnamedSession', { id: abbreviateSessionId(row.id) }), row.cwd);
    this.labels.set(row.id, label);
    return label;
  }
}

/**
 * Turns EventLog rows into lines for a person.
 *
 * Stateful across calls, and deliberately so: a Turn's closing `result` is usually the
 * text its last output already said, and printing both is the doubled message the
 * Connectors take care not to send either.
 */
export class LogFormatter {
  private readonly turnsWithOutput = new Set<string>();

  constructor(private readonly label: (sessionId: string | null) => string) {}

  format(row: EventRow): string[] {
    const payload = (typeof row.payload === 'object' && row.payload !== null ? row.payload : {}) as Record<string, unknown>;
    const body = this.describe(row.kind, payload);
    if (body === null) return [];
    const [first = '', ...rest] = body.split('\n');
    const head = `${clock(row.at)}  ${this.label(row.session_id)}  ${first}`;
    return [head, ...rest.map((line) => `    ${line}`)];
  }

  private describe(kind: string, p: Record<string, unknown>): string | null {
    switch (kind) {
      case 'session.created':
        return `▶ started (${str(p.origin) ?? '?'}) in ${str(p.cwd) ?? '?'}`;
      case 'turn.started':
        return `› ${str(p.text) ?? ''}`;
      case 'turn.output': {
        const turnId = str(p.turn_id);
        if (turnId) this.turnsWithOutput.add(turnId);
        return str(p.text) ?? '';
      }
      case 'turn.activity':
        return `⚙ ${str(p.tool_name) ?? '?'}`;
      case 'turn.completed': {
        const turnId = str(p.turn_id);
        const status = p.interrupted === true ? '⏹ stopped' : p.is_error === true ? '✗ failed' : '✓ done';
        const facts = [seconds(p.duration_ms), dollars(p.cost_usd)].filter(Boolean).join(' · ');
        const result = str(p.result);
        const said = turnId !== null && this.turnsWithOutput.delete(turnId);
        return `${status}${facts ? ` · ${facts}` : ''}${result && !said ? `\n${result}` : ''}`;
      }
      case 'session.settled':
        if (p.completion === false) return null;
        return this.describe('turn.completed', { ...p, turn_id: p.agent_turn_id, result: p.summary });
      case 'session.titled':
        return `✎ titled: ${str(p.title) ?? ''}`;
      case 'session.model':
        return `· model: ${str(p.model) ?? ''}`;
      case 'session.exited':
        return `■ exited (${str(p.reason) ?? '?'}${str(p.why) ? `, ${str(p.why)}` : ''})`;
      case 'approval.requested': {
        const what = p.kind === 'clarification' ? 'asks' : p.kind === 'elicitation' ? 'asks (form)' : 'wants';
        return `? ${str(p.approval_id) ?? ''} ${what} ${str(p.tool_name) ?? '?'}: ${preview(p.tool_input)}`;
      }
      case 'approval.decided': {
        const reason = str(p.reason);
        const by = str(p.decided_by);
        return `→ ${str(p.approval_id) ?? ''} ${str(p.outcome) ?? '?'}${reason ? ` (${reason})` : ''}${by ? ` by ${by}` : ''}`;
      }
      case 'agent.protocol_error':
        return `! agent output not understood: ${str(p.detail) ?? ''}`;
      default:
        return `${kind} ${preview(p)}`;
    }
  }
}

/**
 * Polls for rows after `fromSeq` until `signal` aborts, handing each batch over.
 * Resolves with the last seq seen.
 */
export async function followLogs(
  source: LogsSource,
  fromSeq: number,
  onRows: (rows: EventRow[]) => void,
  signal: AbortSignal,
  intervalMs = 500,
): Promise<number> {
  let seq = fromSeq;
  while (!signal.aborted) {
    const rows = source.after(seq);
    if (rows.length > 0) {
      seq = rows[rows.length - 1]!.seq;
      onRows(rows);
      // A page is capped, so there may be more waiting; go straight back for it.
      continue;
    }
    await sleep(intervalMs, signal);
  }
  return seq;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

function clock(at: number): string {
  const d = new Date(at);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function seconds(ms: unknown): string | null {
  return typeof ms === 'number' && ms > 0 ? `${(ms / 1000).toFixed(1)}s` : null;
}

function dollars(cost: unknown): string | null {
  return typeof cost === 'number' && cost > 0 ? `$${cost.toFixed(4)}` : null;
}

/** One line of a tool's input: the command when there is one, else compact JSON. */
function preview(input: unknown): string {
  const record = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const text = str(record.command) ?? str(record.file_path) ?? JSON.stringify(input ?? null);
  const line = text.replace(/\s+/g, ' ');
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}
