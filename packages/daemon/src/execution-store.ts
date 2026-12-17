import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { AttachmentInfo, ControlCommand, ControlEvent, PromptOptions, SessionRecovery } from '@boss/protocol';

/** A message's settings and the files it carries, kept with its Turn so a retry hands over the same ones. */
export type TurnOptions = PromptOptions & { attachments?: AttachmentInfo[] };

export interface ExecutionTurn {
  /** Missing on legacy callers; persisted rows default to user input. */
  source?: 'user' | 'native';
  id: string;
  session_id: string;
  command_id: string;
  text: string;
  options: TurnOptions;
  phase: 'queued' | 'dispatching' | 'accepted' | 'recovering' | 'confirmation' | 'blocked' | 'completed' | 'cancelled';
  attempts: number;
  native_turn_id: string | null;
  recovery_id: string | null;
  reason: string | null;
  created_at: number;
}

export type RecoveryInspection = { status: 'continue' | 'confirmation' | 'missing' | 'completed'; reason?: string; result?: string | null; is_error?: boolean; evidence?: string[] };
export type RecoveryInspector = (session: import('./eventlog.js').SessionRow, turn: ExecutionTurn, tools: ReturnType<ExecutionStore['tools']>, transcriptPath?: string | null) => Promise<RecoveryInspection>;

export interface DeliveryCursor { source: string; seq: number }

/** The execution journal shares the EventLog transaction and fsync boundary. */
export class ExecutionStore {
  private available = false;
  private nativeSources = false;
  constructor(private readonly db: Database.Database, readonly enabled = true) {
    if (!enabled) {
      this.available = !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='execution_meta'").get();
      this.nativeSources = (db.prepare('PRAGMA table_info(execution_turns)').all() as { name: string }[]).some((column) => column.name === 'source');
      return;
    }
    this.available = true;
    db.exec(`
      CREATE TABLE IF NOT EXISTS execution_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS execution_commands (id TEXT PRIMARY KEY, hash TEXT NOT NULL, payload TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, acknowledgement TEXT);
      CREATE TABLE IF NOT EXISTS execution_turns (
        ordinal INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL,
        command_id TEXT NOT NULL UNIQUE, text TEXT NOT NULL, options TEXT NOT NULL,
        phase TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
        native_turn_id TEXT, recovery_id TEXT, reason TEXT, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS execution_session ON execution_turns(session_id, ordinal);
      CREATE TABLE IF NOT EXISTS execution_tools (turn_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, input TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(turn_id,id));
      CREATE TABLE IF NOT EXISTS execution_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL);
    `);
    if (!(db.prepare('PRAGMA table_info(execution_commands)').all() as { name: string }[]).some((column) => column.name === 'acknowledgement')) db.exec('ALTER TABLE execution_commands ADD COLUMN acknowledgement TEXT');
    if (!(db.prepare('PRAGMA table_info(execution_turns)').all() as { name: string }[]).some((column) => column.name === 'source')) db.exec("ALTER TABLE execution_turns ADD COLUMN source TEXT NOT NULL DEFAULT 'user'");
    this.nativeSources = true;
    db.prepare("INSERT OR IGNORE INTO execution_meta VALUES ('source', ?)").run(randomUUID());
  }

  get source(): string { return (this.db.prepare("SELECT value FROM execution_meta WHERE key='source'").get() as { value: string }).value; }
  get(key: string): string | undefined { if (!this.available) return undefined; return (this.db.prepare('SELECT value FROM execution_meta WHERE key=?').get(key) as { value: string } | undefined)?.value; }
  set(key: string, value: string): void { this.db.prepare('INSERT INTO execution_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value); }

  acceptCommand(command: ControlCommand): 'new' | 'pending' | 'done' {
    if (!command.command_id) return 'new';
    const payload = JSON.stringify(command);
    const hash = createHash('sha256').update(JSON.stringify({ ...command, ts: 0, request_id: undefined })).digest('hex');
    const previous = this.db.prepare('SELECT hash,done FROM execution_commands WHERE id=?').get(command.command_id) as { hash: string; done: number } | undefined;
    if (previous) {
      if (previous.hash !== hash) throw new Error('idempotency_conflict');
      return previous.done ? 'done' : 'pending';
    }
    this.db.prepare('INSERT INTO execution_commands(id,hash,payload) VALUES (?,?,?)').run(command.command_id, hash, payload);
    return 'new';
  }
  turnForCommand(id: string): ExecutionTurn | undefined {
    const row = this.db.prepare('SELECT * FROM execution_turns WHERE command_id=?').get(id); return row ? decodeTurn(row) : undefined;
  }
  finishCommand(id: string, acknowledgement?: ControlEvent): void { this.db.prepare('UPDATE execution_commands SET done=1,acknowledgement=? WHERE id=?').run(acknowledgement ? JSON.stringify(acknowledgement) : null, id); }
  commandAcknowledgement(id: string): ControlEvent | null {
    const row = this.db.prepare('SELECT acknowledgement FROM execution_commands WHERE id=?').get(id) as { acknowledgement: string | null } | undefined; return row?.acknowledgement ? JSON.parse(row.acknowledgement) : null;
  }
  pendingCommands(): ControlCommand[] { return (this.db.prepare('SELECT payload FROM execution_commands WHERE done=0 ORDER BY rowid').all() as { payload: string }[]).map((row) => JSON.parse(row.payload)); }

  acceptTurn(id: string, sessionId: string, commandId: string, text: string, options: TurnOptions): ExecutionTurn {
    const previous = this.db.prepare('SELECT * FROM execution_turns WHERE command_id=?').get(commandId);
    if (previous) {
      const turn = decodeTurn(previous);
      if (turn.session_id !== sessionId || turn.text !== text || JSON.stringify(turn.options) !== JSON.stringify(options)) throw new Error('idempotency_conflict');
      return turn;
    }
    this.db.transaction(() => {
      const at = Date.now();
      this.db.prepare('INSERT INTO execution_turns(id,session_id,command_id,text,options,created_at) VALUES (?,?,?,?,?,?)').run(id, sessionId, commandId, text, JSON.stringify(options), at);
      this.db.prepare("INSERT INTO events(at,session_id,kind,payload) VALUES (?,?,'turn.accepted',?)").run(at, sessionId, JSON.stringify({ turn_id: id, text, ...(options.attachments?.length ? { attachments: options.attachments } : {}) }));
    })();
    return this.turn(id)!;
  }
  turn(id: string): ExecutionTurn | undefined {
    const row = this.db.prepare('SELECT * FROM execution_turns WHERE id=?').get(id);
    return row ? decodeTurn(row) : undefined;
  }
  acceptNativeTurn(id: string, sessionId: string, nativeTurnId: string): ExecutionTurn {
    this.db.prepare("INSERT OR IGNORE INTO execution_turns(id,session_id,command_id,text,options,phase,native_turn_id,created_at,source) VALUES (?,?,?,'','{}','accepted',?,?,'native')")
      .run(id, sessionId, 'native:' + sessionId + ':' + nativeTurnId, nativeTurnId, Date.now());
    return this.turnForCommand('native:' + sessionId + ':' + nativeTurnId)!;
  }
  pending(sessionId?: string): ExecutionTurn[] {
    return this.available ? (this.db.prepare("SELECT * FROM execution_turns WHERE phase NOT IN ('completed','cancelled')" + (sessionId ? ' AND session_id=?' : '') + (this.nativeSources ? " ORDER BY CASE WHEN source='native' THEN 0 ELSE 1 END, ordinal" : ' ORDER BY ordinal')).all(...(sessionId ? [sessionId] : []))).map(decodeTurn) : [];
  }
  update(id: string, phase: ExecutionTurn['phase'], reason: string | null = null): void {
    this.db.prepare('UPDATE execution_turns SET phase=?,reason=? WHERE id=?').run(phase, reason, id);
  }
  attempt(id: string): void {
    this.db.prepare("UPDATE execution_turns SET attempts=attempts+1,recovery_id=NULL,reason=NULL WHERE id=?").run(id);
  }
  dispatching(id: string): void {
    this.db.prepare("UPDATE execution_turns SET phase='dispatching',native_turn_id=NULL WHERE id=?").run(id);
  }
  accepted(id: string, nativeId: string | null): void {
    this.db.prepare("UPDATE execution_turns SET phase='accepted',native_turn_id=? WHERE id=? AND phase NOT IN ('completed','cancelled')").run(nativeId, id);
  }
  recover(id: string, phase: 'recovering' | 'confirmation' | 'blocked', reason: string): void {
    this.db.prepare('UPDATE execution_turns SET phase=?,reason=?,recovery_id=? WHERE id=?').run(phase, reason, randomUUID(), id);
  }
  recovery(sessionId: string): SessionRecovery | null {
    const turn = this.pending(sessionId)[0];
    if (!turn || !['recovering', 'confirmation', 'blocked'].includes(turn.phase)) return null;
    return { recovery_id: turn.recovery_id!, turn_id: turn.id, status: turn.phase === 'confirmation' ? 'needs_confirmation' : turn.phase === 'blocked' ? 'blocked' : 'recovering', reason: turn.reason ?? 'runtime_restart', attempts: turn.attempts };
  }
  tool(turnId: string, id: string, name: string, input: Record<string, unknown>): void {
    this.db.prepare('INSERT OR IGNORE INTO execution_tools(turn_id,id,name,input) VALUES (?,?,?,?)').run(turnId, id, name, JSON.stringify(input));
  }
  finishTool(turnId: string, id: string): void { this.db.prepare('UPDATE execution_tools SET completed=1 WHERE turn_id=? AND id=?').run(turnId, id); }
  tools(turnId: string): { id: string; name: string; input: Record<string, unknown>; completed: boolean }[] {
    return (this.db.prepare('SELECT * FROM execution_tools WHERE turn_id=?').all(turnId) as { id: string; name: string; input: string; completed: number }[]).map((row) => ({ ...row, input: JSON.parse(row.input), completed: !!row.completed }));
  }
  publish(event: ControlEvent): ControlEvent {
    const result = this.db.prepare('INSERT INTO execution_outbox(payload) VALUES (?)').run(JSON.stringify(event));
    return { ...event, delivery: { source: this.source, seq: Number(result.lastInsertRowid) } };
  }
  get lastSequence(): number { return (this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='execution_outbox'").get() as { seq: number } | undefined)?.seq ?? 0; }
  eventsAfter(seq: number, limit = 8): ControlEvent[] {
    return (this.db.prepare('SELECT seq,payload FROM execution_outbox WHERE seq>? ORDER BY seq LIMIT ?').all(seq, limit) as { seq: number; payload: string }[]).map((row) => ({ ...JSON.parse(row.payload), delivery: { source: this.source, seq: row.seq } }));
  }
  acknowledge(cursor: DeliveryCursor): void {
    if (cursor.source !== this.source || !Number.isSafeInteger(cursor.seq) || cursor.seq < 0 || cursor.seq > this.lastSequence) return;
    this.db.transaction(() => {
      this.set('ack', String(Math.max(Number(this.get('ack') ?? 0), cursor.seq)));
      this.db.prepare('DELETE FROM execution_outbox WHERE seq<=?').run(cursor.seq);
    })();
  }
}

function decodeTurn(value: unknown): ExecutionTurn {
  const row = value as Omit<ExecutionTurn, 'options'> & { options: string };
  return { ...row, options: JSON.parse(row.options) };
}
