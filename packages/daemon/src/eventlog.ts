import { mkdirSync } from 'node:fs';
import { dirname, normalize, parse, sep } from 'node:path';
import Database from 'better-sqlite3';
import { ExecutionStore } from './execution-store.js';
import type { AgentMode, KeyValueStore, SessionArchiveFilter, SessionArchiveReason, SessionOrigin, SessionState } from '@boss/protocol';
import type { ApprovalAbandonReason, ApprovalOutcome, PermissionSuggestion } from '@boss/protocol';
import type { HookAuditPhase, LastTurn, SessionExit, SessionExitReason, TranscriptMessage } from '@boss/protocol';
import { LAST_TURN_TEXT_MAX, normalizeSessionState, sessionDebugId, turnOutcomeOf } from '@boss/protocol';

/**
 * The Daemon's own event log, and the source of truth for everything Boss Agent
 * knows.
 *
 * This is not a cache of the agent's transcript. It cannot be: the supported way
 * to read a transcript silently drops meta messages, so anything the Daemon
 * contributed to a Session is not reconstructable from it (ADR-0002). The
 * transcript is an enrichment source; this file is the record.
 */

export interface SessionRow {
  settings_revision: number;
  id: string;
  project: string;
  origin: SessionOrigin;
  cwd: string;
  agent_session_id: string | null;
  state: SessionState;
  /** The model it was configured to run on and resumes with; null leaves it to the agent. */
  model: string | null;
  reasoning_effort: string | null;
  work_mode: string | null;
  created_at: number;
  last_activity_at: number;
  closed_at: number | null;
  archived_at: number | null;
  archive_reason: SessionArchiveReason | null;
  /** Internal registration, not yet published as work. Missing in read-only older databases. */
  listed: number;
  /**
   * Room for multi-Operator authorisation later. Nothing reads it, and no
   * authorisation logic ships in the MVP (ARCHITECTURE §5).
   */
  user_id: string | null;
  /**
   * Which agent runs it. Recorded because `agent_session_id` only means something to
   * the agent that issued it: resuming a Codex thread id with Claude Code would start
   * an unrelated conversation. Terminal hooks record their agent too; null when an
   * older hook did not say which, or for rows written before this field existed.
   */
  agent_kind: string | null;
  /**
   * The agent's own Mode it was started in, and resumes in. Null for Terminal-origin
   * Sessions and for a task started in none, which runs in the agent's own default.
   */
  mode: AgentMode | null;
  /** The agent's own Title for it, once it has given one. */
  title: string | null;
  /**
   * The model the agent last said it runs on. Shown, never passed back: `model` is what
   * a resume asks for, so that a Session left to the agent's default stays left to it.
   */
  agent_model: string | null;
  /**
   * The Repository its working directory is a checkout of, read when the row was
   * written: the normalised git remote, or the one its Project's configuration names.
   */
  repository: string | null;
  /**
   * A Terminal-origin Session's agent process, and that process's start time as the
   * platform reports it, so that a pid the system has since given to something else is
   * not mistaken for it. Null until a hook has said, and for every Daemon-origin
   * Session, whose process the Daemon holds directly.
   */
  agent_pid: number | null;
  agent_pid_start: string | null;
  /**
   * For a side chat, the Session whose conversation it was forked from (ADR-0027); null
   * for every other Session. Missing in read-only older databases.
   */
  side_of: string | null;
}

/** Normalize on read so even read-only inspection of an older Runtime stays compatible. */
function normalizeSessionRow(row: SessionRow): SessionRow {
  return { ...row, state: normalizeSessionState(row.state), side_of: row.side_of ?? null };
}

export interface ApprovalRow {
  id: string;
  session_id: string;
  project: string;
  tool_name: string;
  tool_input: string;
  suggestions: string;
  correlation_id: string | null;
  tool_use_id: string | null;
  requested_at: number;
  resolved_at: number | null;
  outcome: ApprovalOutcome | null;
  decided_by: string | null;
  /** Set only for an `abandoned` outcome. See ApprovalAbandonReason. */
  outcome_reason: ApprovalAbandonReason | null;
  reminders_sent: number;
}

/** One row of the `events` table, payload parsed. */
export interface EventRow {
  seq: number;
  at: number;
  session_id: string | null;
  kind: string;
  payload: unknown;
}

interface RawEventRow extends Omit<EventRow, 'payload'> {
  payload: string;
}

export interface HookAuditRow {
  id: number;
  at: number;
  approval_id: string | null;
  agent_session_id: string | null;
  phase: string;
  detail: string | null;
  pid: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id                TEXT PRIMARY KEY,
  project           TEXT NOT NULL,
  origin            TEXT NOT NULL,
  cwd               TEXT NOT NULL,
  agent_session_id  TEXT,
  state             TEXT NOT NULL,
  model             TEXT,
  reasoning_effort  TEXT,
  work_mode         TEXT,
  created_at        INTEGER NOT NULL,
  last_activity_at  INTEGER NOT NULL,
  closed_at         INTEGER,
  archived_at       INTEGER,
  archive_reason    TEXT,
  listed            INTEGER NOT NULL DEFAULT 1,
  user_id           TEXT,
  agent_kind        TEXT,
  mode              TEXT,
  title             TEXT,
  agent_model       TEXT,
  repository        TEXT,
  agent_pid         INTEGER,
  agent_pid_start   TEXT,
  settings_revision INTEGER NOT NULL DEFAULT 0,
  side_of           TEXT
);
CREATE INDEX IF NOT EXISTS sessions_agent_id ON sessions(agent_session_id);
CREATE INDEX IF NOT EXISTS sessions_state ON sessions(state);

CREATE TABLE IF NOT EXISTS events (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  session_id  TEXT,
  kind        TEXT NOT NULL,
  payload     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_session ON events(session_id, seq);
-- How a Session last exited is read for every summary of it; this finds it without
-- reading everything else the Session did.
CREATE INDEX IF NOT EXISTS events_session_exited ON events(session_id, seq) WHERE kind = 'session.exited';

CREATE TABLE IF NOT EXISTS approvals (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL,
  project         TEXT NOT NULL,
  tool_name       TEXT NOT NULL,
  tool_input      TEXT NOT NULL,
  suggestions     TEXT NOT NULL,
  correlation_id  TEXT,
  tool_use_id     TEXT,
  requested_at    INTEGER NOT NULL,
  resolved_at     INTEGER,
  outcome         TEXT,
  decided_by      TEXT,
  outcome_reason  TEXT,
  reminders_sent  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS approvals_pending ON approvals(resolved_at, requested_at);
CREATE INDEX IF NOT EXISTS approvals_session ON approvals(session_id);

CREATE TABLE IF NOT EXISTS hook_audit (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  at                INTEGER NOT NULL,
  approval_id       TEXT,
  agent_session_id  TEXT,
  phase             TEXT NOT NULL,
  detail            TEXT,
  pid               INTEGER
);
CREATE INDEX IF NOT EXISTS hook_audit_approval ON hook_audit(approval_id, at);

CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
`;

const SCHEMA_VERSION = 15;

/**
 * Boss Agent's four invented Modes, as they were passed to each agent. Claude got one of its
 * own `defaultMode`s every time. Codex got a named preset only for `auto_edit`; the
 * others were pairs of Boss Agent's choosing, so they become none. A row with no agent kind
 * predates Codex and ran on Claude.
 */
const LEGACY_MODES_TO_NATIVE = `
UPDATE sessions SET mode = CASE
  WHEN COALESCE(agent_kind, 'claude') = 'claude' THEN CASE mode
    WHEN 'manual' THEN 'manual'
    WHEN 'plan' THEN 'plan'
    WHEN 'auto_edit' THEN 'acceptEdits'
    WHEN 'full_auto' THEN 'acceptEdits'
  END
  WHEN agent_kind = 'codex' THEN CASE mode WHEN 'auto_edit' THEN 'auto' END
END
WHERE mode IS NOT NULL;
`;

export interface NewSessionRow {
  id: string;
  project: string;
  origin: SessionOrigin;
  cwd: string;
  agentSessionId: string | null;
  model: string | null;
  reasoningEffort?: string | null;
  workMode?: string | null;
  state: SessionState;
  agentKind?: string | null;
  mode?: AgentMode | null;
  repository?: string | null;
  listed?: boolean;
  /** The Session a side chat is forked from (ADR-0027). */
  sideOf?: string | null;
}

export interface NewApprovalRow {
  id: string;
  sessionId: string;
  project: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  suggestions: PermissionSuggestion[];
  correlationId: string | null;
  toolUseId: string | null;
}

export class EventLog {
  static readonly currentSchema = SCHEMA_VERSION;
  private readonly db: Database.Database;
  private readonly hasDebugIds: boolean;
  readonly execution: ExecutionStore;

  /**
   * `readonly` opens an existing database for looking at only — no directory made, no
   * schema written, no migration run — for a reader that must not change a file the
   * running Daemon owns, possibly at an older schema version than this code.
   */
  constructor(path: string, options: { readonly?: boolean } = {}) {
    if (options.readonly) {
      this.db = new Database(path, { readonly: true, fileMustExist: true });
      this.db.pragma('busy_timeout = 5000');
      this.execution = new ExecutionStore(this.db, false);
      this.hasDebugIds = !!this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='kv'").get();
      return;
    }
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
    this.migrate();
    this.execution = new ExecutionStore(this.db);
    this.hasDebugIds = true;
    this.transaction(() => {
      const missing = this.db.prepare("SELECT s.id, s.cwd FROM sessions s LEFT JOIN kv ON kv.k = 'session_debug_ids:' || s.id WHERE kv.k IS NULL").all() as Array<{ id: string; cwd: string }>;
      for (const row of missing) this.saveSessionDebugId(row.id, row.cwd);
    });
  }

  /** Reads never generate an identity, including when inspecting an older database. */
  getSessionDebugId(sessionId: string): string | undefined {
    return this.hasDebugIds ? this.keyValueStore('session_debug_ids').get(sessionId) : undefined;
  }

  private saveSessionDebugId(sessionId: string, cwd: string): void {
    const path = normalize(cwd);
    const directory = path !== parse(path).root && path.endsWith(sep) ? path.slice(0, -1) : path;
    const id = sessionDebugId(this.execution.source, directory, sessionId);
    this.db.prepare('INSERT OR IGNORE INTO kv(k, v) VALUES (?, ?)').run('session_debug_ids:' + sessionId, id);
  }

  transaction<T>(operation: () => T): T { return this.db.transaction(operation)(); }

  /** Writes a consistent copy to a new file, while another process may be writing. */
  snapshot(path: string): void {
    this.db.prepare('VACUUM INTO ?').run(path);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Brings an existing database up to SCHEMA_VERSION.
   *
   * `CREATE TABLE IF NOT EXISTS` covers a fresh Node and does nothing whatsoever for
   * one that has been running, so every column added later needs a step here — the
   * alternative is a Daemon that starts cleanly and then throws on the first Approval
   * it tries to resolve.
   *
   * Each step is decided by looking at the table rather than at the recorded version,
   * so a version number that somehow got ahead of the schema still heals.
   */
  private migrate(): void {
    if (!this.hasColumn('sessions', 'settings_revision')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN settings_revision INTEGER NOT NULL DEFAULT 0');
    }
    // v2: why an Approval was abandoned (ADR-0004).
    if (!this.hasColumn('approvals', 'outcome_reason')) {
      this.db.exec('ALTER TABLE approvals ADD COLUMN outcome_reason TEXT');
    }
    // v3: which agent a Session runs on, now that there is more than one.
    if (!this.hasColumn('sessions', 'agent_kind')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN agent_kind TEXT');
    }
    // v4: the Mode a task was started in.
    if (!this.hasColumn('sessions', 'mode')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN mode TEXT');
    }
    // v6: the agent's own Title for a Session.
    if (!this.hasColumn('sessions', 'title')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN title TEXT');
    }
    // v7: the model the agent says it runs on.
    if (!this.hasColumn('sessions', 'agent_model')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN agent_model TEXT');
    }
    // v8: the Repository a Session works in, and a terminal agent's process.
    if (!this.hasColumn('sessions', 'repository')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN repository TEXT');
    }
    if (!this.hasColumn('sessions', 'agent_pid')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN agent_pid INTEGER');
    }
    if (!this.hasColumn('sessions', 'agent_pid_start')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN agent_pid_start TEXT');
    }
    // v9: per-conversation reasoning and work mode, independent of permissions.
    if (!this.hasColumn('sessions', 'reasoning_effort')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN reasoning_effort TEXT');
    }
    if (!this.hasColumn('sessions', 'work_mode')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN work_mode TEXT');
    }
    // v10: the Operator's completion marker, independent of the agent lifecycle.
    if (!this.hasColumn('sessions', 'archived_at')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN archived_at INTEGER');
    }
    if (!this.hasColumn('sessions', 'listed')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN listed INTEGER NOT NULL DEFAULT 1');
    }
    if (!this.hasColumn('sessions', 'archive_reason')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN archive_reason TEXT');
      this.db.exec("UPDATE sessions SET archive_reason = 'manual' WHERE archived_at IS NOT NULL");
    }
    // v15: side chats, each a fork of another Session's conversation (ADR-0027).
    if (!this.hasColumn('sessions', 'side_of')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN side_of TEXT');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS sessions_side_of ON sessions(side_of)');

    const row = this.db.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version: number } | undefined;
    // v5: Modes are the agent's own (ADR-0011). The one step decided by the recorded
    // version, because it rewrites values rather than adding a column — and a Claude
    // `manual` or `plan` reads the same before and after. Each of Boss Agent's old Modes
    // becomes the native Mode it passed, where it passed exactly one; the rest become
    // none, the agent's own default.
    if (row && row.version < 5) this.db.exec(LEGACY_MODES_TO_NATIVE);
    // v13: managed Claude never falls back to Manual. Terminal-origin Sessions keep
    // exactly what their native invocation reported; Boss Agent does not control them.
    if (row && row.version < 13) {
      this.db.exec(`
        UPDATE sessions SET mode = 'auto'
        WHERE origin = 'daemon'
          AND COALESCE(agent_kind, 'claude') = 'claude'
          AND (mode IS NULL OR mode = 'manual')
      `);
    }

    if (!row) this.db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(SCHEMA_VERSION);
    else if (row.version !== SCHEMA_VERSION) this.db.prepare('UPDATE schema_version SET version = ?').run(SCHEMA_VERSION);
  }

  private hasColumn(table: string, column: string): boolean {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return rows.some((row) => row.name === column);
  }

  /** The version this database is at, so the migration above can be pinned by a test. */
  get schemaVersion(): number {
    const row = this.db.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version: number } | undefined;
    return row?.version ?? 0;
  }

  /* ── events ──────────────────────────────────────────────────────────── */

  append(kind: string, sessionId: string | null, payload: unknown): number {
    const result = this.db
      .prepare('INSERT INTO events (at, session_id, kind, payload) VALUES (?, ?, ?, ?)')
      .run(Date.now(), sessionId, kind, JSON.stringify(payload ?? null));
    return Number(result.lastInsertRowid);
  }

  /** Import only message evidence; this never changes lifecycle, approvals or notifications. */
  recordTranscriptMessages(sessionId: string, messages: readonly TranscriptMessage[]): number {
    return this.db.transaction(() => {
      // The existing key/value table indexes native identities. Look up only the
      // bounded snapshot, even when this Session has years of imported messages.
      const key = (id: string) => `session_messages:${sessionId}:${id}`;
      const lookup = this.db.prepare('SELECT e.seq, e.at, e.payload FROM kv k JOIN events e ON e.seq = CAST(k.v AS INTEGER) WHERE k.k = ?');
      const index = this.db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)');
      const insert = this.db.prepare("INSERT INTO events (at, session_id, kind, payload) VALUES (?, ?, 'session.message', ?)");
      const update = this.db.prepare('UPDATE events SET at = ?, payload = ? WHERE seq = ?');
      let changed = 0;
      for (const message of messages) {
        const ids = [message.id, ...(message.aliases ?? [])];
        let previous: { seq: number; at: number; payload: string } | undefined;
        for (const id of ids) {
          previous = lookup.get(key(id)) as typeof previous;
          if (previous) break;
        }
        const previousPayload = previous ? JSON.parse(previous.payload) : null;
        const sourceIds = [...new Set<string>([...(previousPayload?.source_ids ?? []), ...ids])].sort();
        const payload = JSON.stringify({ message_id: previousPayload?.message_id ?? message.id, source_ids: sourceIds, turn_id: message.turn_id, role: message.role, text: message.text });
        if (previous?.payload === payload && previous.at === message.at) continue;
        let seq = previous?.seq;
        if (previous) update.run(message.at, payload, previous.seq);
        else {
          const result = insert.run(message.at, sessionId, payload);
          seq = Number(result.lastInsertRowid);
        }
        for (const id of sourceIds) index.run(key(id), String(seq));
        changed++;
      }
      return changed;
    })();
  }

  recentEvents(sessionId: string, limit = 50, kinds: readonly string[] | null = null, order: 'seq' | 'at' = 'seq'): Array<{ seq: number; at: number; kind: string; payload: unknown }> {
    const only = kinds && kinds.length > 0 ? ` AND kind IN (${kinds.map(() => '?').join(', ')})` : '';
    const rows = this.db
      .prepare(`SELECT seq, at, kind, payload FROM events WHERE session_id = ?${only} ORDER BY ${order === 'at' ? 'at DESC, ' : ''}seq DESC LIMIT ?`)
      .all(sessionId, ...(kinds ?? []), limit) as Array<{ seq: number; at: number; kind: string; payload: string }>;
    return rows.reverse().map((row) => ({ ...row, payload: safeParse(row.payload) }));
  }

  /** Says whether the payload of any of a Session's events of these kinds matches a `LIKE` pattern, whose escape is a backslash. */
  payloadSearch(kinds: readonly string[]): (sessionId: string, pattern: string) => boolean {
    const match = this.db.prepare(`SELECT 1 FROM events WHERE session_id = ? AND kind IN (${kinds.map(() => '?').join(', ')}) AND payload LIKE ? ESCAPE '\\' LIMIT 1`);
    return (sessionId, pattern) => match.get(sessionId, ...kinds, pattern) !== undefined;
  }

  /** How many tool calls a Session's Turn has made, as `turn.activity` recorded them. */
  countTurnActivity(sessionId: string, turnId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND kind = 'turn.activity' AND json_extract(payload, '$.turn_id') = ?")
      .get(sessionId, turnId) as { n: number };
    return row.n;
  }

  /**
   * Events after `afterSeq`, oldest first, optionally narrowed to some Sessions.
   *
   * The read `boss logs --follow` polls. `seq` is the only cursor that is safe to
   * poll on: `at` is a wall clock, and two events can share a millisecond.
   */
  eventsAfter(afterSeq: number, options: { sessionIds?: readonly string[] | null; limit?: number } = {}): EventRow[] {
    const limit = options.limit ?? 500;
    const ids = options.sessionIds ?? null;
    if (ids !== null && ids.length === 0) return [];
    const where = ids === null ? '' : ` AND session_id IN (${ids.map(() => '?').join(', ')})`;
    const rows = this.db
      .prepare(`SELECT seq, at, session_id, kind, payload FROM events WHERE seq > ?${where} ORDER BY seq ASC LIMIT ?`)
      .all(afterSeq, ...(ids ?? []), limit) as RawEventRow[];
    return rows.map(parseEventRow);
  }

  /** The last `limit` events, oldest first, optionally narrowed to some Sessions. */
  tailEvents(limit: number, options: { sessionIds?: readonly string[] | null } = {}): EventRow[] {
    const ids = options.sessionIds ?? null;
    if (ids !== null && ids.length === 0) return [];
    const where = ids === null ? '' : ` WHERE session_id IN (${ids.map(() => '?').join(', ')})`;
    const rows = this.db
      .prepare(`SELECT seq, at, session_id, kind, payload FROM events${where} ORDER BY seq DESC LIMIT ?`)
      .all(...(ids ?? []), limit) as RawEventRow[];
    return rows.reverse().map(parseEventRow);
  }

  /**
   * How a Session's most recent Turn ended: its last `turn.completed`, or for a
   * Terminal-origin Session (whose stream nobody owns) its last `session.settled`.
   */
  lastTurn(sessionId: string): LastTurn | null {
    const row = this.db
      .prepare(
        "SELECT seq, at, kind, payload FROM events WHERE session_id = ? AND kind IN ('turn.completed', 'session.settled') ORDER BY seq DESC LIMIT 1",
      )
      .get(sessionId) as { seq: number; at: number; kind: string; payload: string } | undefined;
    if (!row) return null;
    const p = payloadOf(row.payload);
    const words = row.kind === 'turn.completed' ? p.result : p.summary;
    const text = typeof words === 'string' ? clip(words) : null;
    return {
      result_id: String(row.seq),
      at: row.at,
      outcome: turnOutcomeOf(p),
      text,
      duration_ms: typeof p.duration_ms === 'number' ? p.duration_ms : null,
      cost_usd: typeof p.cost_usd === 'number' ? p.cost_usd : null,
    };
  }

  /**
   * How a Session's agent process last went away: its last `session.exited`. A crash
   * was once recorded as the agent's raw exit, with a code and no reason, and reads
   * back as the same `completed` or `crashed` the Daemon announced for it.
   */
  lastExit(sessionId: string): SessionExit | null {
    const row = this.db
      .prepare("SELECT at, payload FROM events WHERE session_id = ? AND kind = 'session.exited' ORDER BY seq DESC LIMIT 1")
      .get(sessionId) as { at: number; payload: string } | undefined;
    if (!row) return null;
    const p = payloadOf(row.payload);
    const reason = typeof p.reason === 'string' ? (p.reason as SessionExitReason) : p.code === 0 ? 'completed' : 'crashed';
    const said = [p.detail, p.why, p.signal].find((value): value is string => typeof value === 'string');
    const detail = said ?? (typeof p.code === 'number' ? `exit ${p.code}` : null);
    return { reason, detail, at: row.at };
  }

  /* ── sessions ────────────────────────────────────────────────────────── */

  insertSession(session: NewSessionRow): SessionRow {
    return this.transaction(() => {
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO sessions (id, project, origin, cwd, agent_session_id, state, model, created_at, last_activity_at, agent_kind, mode, repository, reasoning_effort, work_mode, listed, side_of)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          session.id,
          session.project,
          session.origin,
          session.cwd,
          session.agentSessionId,
          session.state,
          session.model,
          now,
          now,
          session.agentKind ?? null,
          session.mode ?? null,
          session.repository ?? null,
          session.reasoningEffort ?? null,
          session.workMode ?? null,
          session.listed === false ? 0 : 1,
          session.sideOf ?? null,
        );
      this.saveSessionDebugId(session.id, session.cwd);
      return this.getSession(session.id)!;
    });
  }

  /**
   * Brings an exited Session's row back to life under the same id, for a terminal that
   * picked up the same agent session again. Where it runs, which Project and Repository
   * that is, and which process runs it are taken afresh, since the terminal may have
   * resumed it from somewhere else.
   */
  reopenSession(id: string, fields: { cwd: string; project: string; repository: string | null; state: SessionState }): SessionRow {
    this.db
      .prepare(
        `UPDATE sessions SET state = ?, cwd = ?, project = ?, repository = ?, agent_pid = NULL, agent_pid_start = NULL,
           closed_at = NULL, last_activity_at = ? WHERE id = ?`,
      )
      .run(fields.state, fields.cwd, fields.project, fields.repository, Date.now(), id);
    return this.getSession(id)!;
  }

  getSession(id: string): SessionRow | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
    return row && normalizeSessionRow(row);
  }

  findSessionByAgentId(agentSessionId: string): SessionRow | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE agent_session_id = ? ORDER BY created_at DESC LIMIT 1').get(
      agentSessionId,
    ) as SessionRow | undefined;
    return row && normalizeSessionRow(row);
  }

  /**
   * Sessions an Operator could mean by `needle`: its id, its short form as the
   * Connectors print it, the agent's own id, or a prefix of any of those — or every
   * Session of a Project with that name. Newest first.
   */
  findSessions(needle: string): SessionRow[] {
    const prefix = `${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions
          WHERE id LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\' OR agent_session_id LIKE ? ESCAPE '\\' OR project = ?
          ORDER BY created_at DESC`,
      )
      .all(prefix, `s\\_${prefix}`, prefix, needle) as SessionRow[];
    return rows.map(normalizeSessionRow);
  }

  listSessions(options: { includeExited?: boolean } = {}): SessionRow[] {
    const sql = options.includeExited
      ? 'SELECT * FROM sessions ORDER BY last_activity_at DESC'
      : "SELECT * FROM sessions WHERE state != 'exited' ORDER BY last_activity_at DESC";
    return (this.db.prepare(sql).all() as SessionRow[]).map(normalizeSessionRow);
  }

  /**
   * Filter before limiting; archived work is ordered by its completion marker. A side
   * chat is never a task of its own (ADR-0027), so no list of tasks has one, and an
   * unarchived terminal registration that has done no work yet is not one (ADR-0017).
   * A limit below zero is none.
   */
  listTasks(limit: number, archive: SessionArchiveFilter = 'unarchived'): SessionRow[] {
    // A read-only look at an older database has no side chats to leave out.
    const tasks = this.hasColumn('sessions', 'side_of') ? 'side_of IS NULL' : '1';
    const where = archive === 'all' ? ` WHERE (archived_at IS NOT NULL OR listed = 1) AND ${tasks}` : archive === 'archived'
      ? ` WHERE archived_at IS NOT NULL AND ${tasks}` : ` WHERE archived_at IS NULL AND listed = 1 AND ${tasks}`;
    const order = archive === 'archived' ? 'archived_at DESC, last_activity_at DESC' : 'last_activity_at DESC';
    const rows = this.db
      .prepare(`SELECT * FROM sessions${where} ORDER BY ${order} LIMIT ?`)
      .all(limit) as SessionRow[];
    return rows.map(normalizeSessionRow);
  }

  /** The side chats forked from a Session (ADR-0027), newest first. */
  listSideChats(sessionId: string): SessionRow[] {
    if (!this.hasColumn('sessions', 'side_of')) return [];
    return (this.db.prepare('SELECT * FROM sessions WHERE side_of = ? ORDER BY created_at DESC').all(sessionId) as SessionRow[]).map(normalizeSessionRow);
  }

  setSessionArchived(id: string, at: number | null, reason: SessionArchiveReason = 'manual'): void {
    this.db.prepare('UPDATE sessions SET archived_at = ?, archive_reason = ? WHERE id = ?').run(at, at === null ? null : reason, id);
  }

  setSessionListed(id: string): void {
    this.db.prepare('UPDATE sessions SET listed = 1 WHERE id = ?').run(id);
  }

  /** Full durable evidence, never the bounded display/history window. */
  hasWorkEvidence(id: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM events WHERE session_id = ? AND (
      kind IN ('session.work.observed', 'turn.accepted', 'turn.started', 'turn.observed', 'turn.activity', 'turn.completed',
        'approval.requested', 'plan.ready', 'plan.updated', 'plan.resolved', 'execution.recovery', 'execution.cancelled')
      OR (kind IN ('session.message', 'turn.output') AND length(trim(COALESCE(json_extract(payload, '$.text'), ''))) > 0)
      OR (kind = 'session.settled' AND COALESCE(json_extract(payload, '$.completion'), 1) != 0)
      OR (kind = 'session.exited' AND json_extract(payload, '$.reason') = 'crashed')
    ) LIMIT 1`).get(id)
      || !!this.db.prepare('SELECT 1 FROM approvals WHERE session_id = ? LIMIT 1').get(id)
      || !!this.db.prepare('SELECT 1 FROM execution_turns WHERE session_id = ? LIMIT 1').get(id);
  }

  /** An exit generation is checked once; explicit archive/restore after it takes precedence. */
  emptyTerminalExit(id: string): { seq: number; at: number } | null {
    const row = this.getSession(id);
    if (!row || row.origin !== 'terminal' || row.state !== 'exited' || row.archived_at !== null || this.hasWorkEvidence(id)) return null;
    const exit = this.db.prepare("SELECT seq, at FROM events WHERE session_id = ? AND kind = 'session.exited' ORDER BY seq DESC LIMIT 1").get(id) as { seq: number; at: number } | undefined;
    if (!exit || this.keyValueStore('empty_sessions').get(id) === String(exit.seq)) return null;
    if (this.db.prepare("SELECT 1 FROM events WHERE session_id = ? AND seq > ? AND kind IN ('session.archived', 'session.unarchived') LIMIT 1").get(id, exit.seq)) return null;
    return exit;
  }

  setSessionState(id: string, state: SessionState): void {
    this.db
      .prepare('UPDATE sessions SET state = ?, last_activity_at = ?, closed_at = CASE WHEN ? = \'exited\' THEN ? ELSE closed_at END WHERE id = ?')
      .run(state, Date.now(), state, Date.now(), id);
  }

  setSessionAgentId(id: string, agentSessionId: string): void {
    this.db.prepare('UPDATE sessions SET agent_session_id = ?, last_activity_at = ? WHERE id = ?').run(
      agentSessionId,
      Date.now(),
      id,
    );
  }

  setSessionTitle(id: string, title: string): void {
    this.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title, id);
  }

  setSessionAgentKind(id: string, agent: string): void {
    this.db.prepare('UPDATE sessions SET agent_kind = ? WHERE id = ?').run(agent, id);
  }

  setSessionAgentModel(id: string, model: string): void {
    this.db.prepare('UPDATE sessions SET agent_model = ? WHERE id = ?').run(model, id);
  }

  setSessionModes(id: string, mode: string | null, workMode: string | null): void {
    this.db.prepare('UPDATE sessions SET mode = ?, work_mode = ?, settings_revision = settings_revision + 1 WHERE id = ? AND (mode IS NOT ? OR work_mode IS NOT ?)').run(mode, workMode, id, mode, workMode);
  }

  setSessionSettings(id: string, settings: { model: string | null; reasoning_effort: string | null; work_mode: string | null; mode: string | null }): void {
    this.db.prepare('UPDATE sessions SET model = ?, reasoning_effort = ?, work_mode = ?, mode = ?, agent_model = NULL, settings_revision = settings_revision + 1 WHERE id = ?')
      .run(settings.model, settings.reasoning_effort, settings.work_mode, settings.mode, id);
  }

  setSessionAgentProcess(id: string, pid: number, start: string): void {
    this.db.prepare('UPDATE sessions SET agent_pid = ?, agent_pid_start = ? WHERE id = ?').run(pid, start, id);
  }

  /** Forgets a terminal Session's agent process, once the Runtime's own runs its conversation (ADR-0025). */
  clearSessionAgentProcess(id: string): void {
    this.db.prepare('UPDATE sessions SET agent_pid = NULL, agent_pid_start = NULL WHERE id = ?').run(id);
  }

  /** Sessions that exited since `since`, most recently first, at most `limit`. */
  listRecentlyExited(since: number, limit: number): SessionRow[] {
    return this.db
      .prepare("SELECT * FROM sessions WHERE state = 'exited' AND archived_at IS NULL AND listed = 1 AND closed_at >= ? ORDER BY closed_at DESC LIMIT ?")
      .all(since, limit) as SessionRow[];
  }

  touchSession(id: string): void {
    this.db.prepare('UPDATE sessions SET last_activity_at = ? WHERE id = ?').run(Date.now(), id);
  }

  /* ── approvals ───────────────────────────────────────────────────────── */

  insertApproval(approval: NewApprovalRow): ApprovalRow {
    this.db
      .prepare(
        `INSERT INTO approvals (id, session_id, project, tool_name, tool_input, suggestions, correlation_id, tool_use_id, requested_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        approval.id,
        approval.sessionId,
        approval.project,
        approval.toolName,
        JSON.stringify(approval.toolInput),
        JSON.stringify(approval.suggestions),
        approval.correlationId,
        approval.toolUseId,
        Date.now(),
      );
    return this.getApproval(approval.id)!;
  }

  getApproval(id: string): ApprovalRow | undefined {
    return this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as ApprovalRow | undefined;
  }

  listPendingApprovals(): ApprovalRow[] {
    return this.db
      .prepare('SELECT * FROM approvals WHERE resolved_at IS NULL ORDER BY requested_at ASC')
      .all() as ApprovalRow[];
  }

  resolveApproval(
    id: string,
    outcome: ApprovalOutcome,
    decidedBy: string | null,
    reason: ApprovalAbandonReason | null = null,
  ): void {
    this.db
      .prepare(
        'UPDATE approvals SET resolved_at = ?, outcome = ?, decided_by = ?, outcome_reason = ? WHERE id = ? AND resolved_at IS NULL',
      )
      .run(Date.now(), outcome, decidedBy, reason, id);
  }

  bumpApprovalReminder(id: string): number {
    this.db.prepare('UPDATE approvals SET reminders_sent = reminders_sent + 1 WHERE id = ?').run(id);
    const row = this.db.prepare('SELECT reminders_sent FROM approvals WHERE id = ?').get(id) as
      | { reminders_sent: number }
      | undefined;
    return row?.reminders_sent ?? 0;
  }

  /* ── hook self-audit (ARCHITECTURE §4.6) ───────────────────────────────────── */

  auditHook(entry: {
    approvalId: string | null;
    agentSessionId: string | null;
    phase: HookAuditPhase | string;
    detail: string | null;
    pid: number | null;
    at?: number;
  }): void {
    this.db
      .prepare('INSERT INTO hook_audit (at, approval_id, agent_session_id, phase, detail, pid) VALUES (?, ?, ?, ?, ?, ?)')
      .run(entry.at ?? Date.now(), entry.approvalId, entry.agentSessionId, entry.phase, entry.detail, entry.pid);
  }

  recentHookAudit(limit = 20): HookAuditRow[] {
    const rows = this.db.prepare('SELECT * FROM hook_audit ORDER BY at DESC, id DESC LIMIT ?').all(limit) as HookAuditRow[];
    return rows.reverse();
  }

  recentApprovals(limit = 20): ApprovalRow[] {
    const rows = this.db.prepare('SELECT * FROM approvals ORDER BY requested_at DESC LIMIT ?').all(limit) as ApprovalRow[];
    return rows.reverse();
  }

  hookAuditFor(approvalId: string): HookAuditRow[] {
    return this.db
      .prepare('SELECT * FROM hook_audit WHERE approval_id = ? ORDER BY at ASC, id ASC')
      .all(approvalId) as HookAuditRow[];
  }

  /* ── key-value surface lent upstream ─────────────────────────────────── */

  keyValueStore(namespace: string): KeyValueStore {
    const key = (k: string) => `${namespace}:${k}`;
    return {
      get: (k) => (this.db.prepare('SELECT v FROM kv WHERE k = ?').get(key(k)) as { v: string } | undefined)?.v,
      set: (k, v) => void this.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = ?').run(key(k), v, v),
      delete: (k) => void this.db.prepare('DELETE FROM kv WHERE k = ?').run(key(k)),
    };
  }

  /* ── restart reconciliation ──────────────────────────────────────────── */

  /**
   * Called once at start-up.
   *
   * A Daemon restart severs every hook socket, so every Approval that was parked
   * has already been abstained by its hook and cannot be answered any more — the
   * agent either denied the tool or fell back to asking the human at the
   * keyboard. Recording them as `abandoned` is what stops the Operator being
   * shown a button that can no longer do anything.
   *
   * Warm Sessions are likewise all gone; we do not try to re-adopt them, because
   * re-adoption would mean holding a pipe across process death — the PTY-shaped
   * complexity ADR-0002 exists to avoid. They resume lazily on the next message
   * at the cost of one cold start.
   */
  reconcileAfterRestart(): { abandonedApprovals: string[]; cooledSessions: string[] } {
    const pending = this.listPendingApprovals();
    for (const approval of pending) this.resolveApproval(approval.id, 'abandoned', null, 'daemon_shutdown');

    const live = this.db
      .prepare("SELECT id FROM sessions WHERE state IN ('starting', 'working', 'parked')")
      .all() as Array<{ id: string }>;
    for (const session of live) this.setSessionState(session.id, 'settled');

    return {
      abandonedApprovals: pending.map((approval) => approval.id),
      cooledSessions: live.map((session) => session.id),
    };
  }
}

function parseEventRow(row: RawEventRow): EventRow {
  return { ...row, payload: safeParse(row.payload) };
}

/** Trimmed, and cut to what an inventory carries. Blank text is no text. */
function clip(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  return trimmed.length > LAST_TURN_TEXT_MAX ? `${trimmed.slice(0, LAST_TURN_TEXT_MAX - 1)}…` : trimmed;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** A logged payload's fields, or none when it is not an object. */
function payloadOf(text: string): Record<string, unknown> {
  const payload = safeParse(text);
  return typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {};
}

export function parseApprovalInput(row: ApprovalRow): Record<string, unknown> {
  const parsed = safeParse(row.tool_input);
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
}

export function parseApprovalSuggestions(row: ApprovalRow): PermissionSuggestion[] {
  const parsed = safeParse(row.suggestions);
  return Array.isArray(parsed) ? (parsed as PermissionSuggestion[]) : [];
}
