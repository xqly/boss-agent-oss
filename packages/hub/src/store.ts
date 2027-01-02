import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { LOCKED_NOTIFICATIONS, NOTIFICATIONS_START_OFF, NOTIFICATION_CATEGORIES, appearsOn, parseNotificationsOff, updateFinished } from '@boss/protocol';
import type { BuildInfo, NodeUpdate, NotificationCategory, NotificationSurface, UpdateProgress, KeyValueStore } from '@boss/protocol';
import { METRIC_RETENTION_MS, type MetricSample } from './metrics.js';

/**
 * What the Hub must remember across a restart: its Users and their sign-ins, which
 * Nodes may dial in and whose each one is, which phones to push to, and what each Node
 * last said about itself and its Projects, so an offline one still shows it (ADR-0014).
 * Recent feed frames are kept too, so opening the page does not start an empty feed.
 * Each Node still owns the record of its Sessions and Approvals; the Hub's current
 * picture is re-read from the Node whenever it connects.
 *
 * SQLite rather than a JSON file because `boss hq add-leader` and the other enrolment
 * commands run as their own process while the Hub is serving, and the two must not
 * lose each other's writes.
 */

export type UserRole = 'admin' | 'user';

export interface UserRow {
  id: string;
  username: string;
  role: UserRole;
  /** An extra permission for a User; Admins can always update the Hub. */
  can_update: 0 | 1;
  password_hash: string;
  created_at: number;
  /** Set while the Admin has disabled this User: no sign-in, and every token revoked. */
  disabled_at: number | null;
  last_signin_at: number | null;
  /** The notification categories this User's channels do not send, as JSON; null while they send all (ADR-0029). */
  notifications_off: string | null;
  /** The categories this User hides from Activity, as JSON; null while all show (ADR-0044). */
  activity_off: string | null;
  /**
   * Null while this User's Leaders do not follow HQ's updates (ADR-0042). Once they do, the
   * HQ build it was switched on at, empty when that build was unknown: only a later build
   * moves them.
   */
  auto_update_since: string | null;
  /** How their agents are kept updated (ADR-0050); null is `remind`. */
  agent_updates: string | null;
}

export interface SignInRow {
  token_hash: string;
  user_id: string;
  created_at: number;
  expires_at: number;
}

export interface NodeRow {
  name: string;
  /** The User whose Node this is. Only they can see or steer it (ADR-0012). */
  owner_id: string;
  token_hash: string;
  created_at: number;
  last_seen_at: number | null;
  /** The HQ build this Leader was last updated to on HQ's own initiative, tried once (ADR-0042). */
  auto_update_build: string | null;
}

/**
 * The last a Node said about itself, as JSON, with when it said it. Kept with the Node
 * and gone with it. Each part is null until the Node first says it.
 */
export interface NodeStatusRow {
  node: string;
  version: string | null;
  build: string | null;
  report: string | null;
  report_at: number | null;
  projects: string | null;
  projects_at: number | null;
}

/** A numbered feed frame, stamped with its owner before a Node name can be reused. */
export interface FeedRow {
  seq: number;
  owner_id: string;
  frame: string;
}

export type DevicePlatform = 'apns' | 'fcm';

export interface DeviceRow {
  id: string;
  /** The User signed in on the phone, who is the only one it is told about. */
  user_id: string;
  platform: DevicePlatform;
  /** The platform's push token. Opaque to the Hub. */
  token: string;
  label: string | null;
  created_at: number;
}

/**
 * Something a User means to get done. It is theirs alone and belongs to no Node or
 * Project, so it lives here rather than on any Node (ADR-0026).
 */
export interface TodoRow {
  id: string;
  owner_id: string;
  title: string;
  notes: string;
  created_at: number;
  updated_at: number;
  /** When it was marked done; null while it is open. */
  done_at: number | null;
  /** The hashed Idempotency-Key it was added with, so a retried add finds it again. */
  submission: string | null;
}

/** Enough for a list kept by hand, and a bound on what one User can put on a shared Hub. */
export const MAX_TODOS = 5000;

/** A Session its User pinned (ADR-0059). Its Node says whose it is. */
export interface PinRow {
  node: string;
  session_id: string;
  pinned_at: number;
  /** JSON: the Node's own summary of it, as the Hub last had it. */
  session: string;
}

/** Far more than anyone keeps at hand, and a bound on what one User can put on a shared Hub. */
export const MAX_PINS = 100;

export class HubStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HubStoreError';
  }
}

/**
 * Usernames go into `decided_by` (`hub:<username>`) and into the CLI's arguments.
 * Lower-case, short, and free of the `:` and `@` that `decided_by` uses around them.
 */
export const USERNAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;

export function isUsername(value: unknown): value is string {
  return typeof value === 'string' && USERNAME.test(value);
}

const MIGRATIONS: string[] = [
  // v1
  `
  CREATE TABLE nodes (
    name         TEXT PRIMARY KEY,
    token_hash   TEXT NOT NULL UNIQUE,
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER
  );
  CREATE TABLE devices (
    id         TEXT PRIMARY KEY,
    platform   TEXT NOT NULL CHECK (platform IN ('apns', 'fcm')),
    token      TEXT NOT NULL,
    label      TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (platform, token)
  );
  `,
  // v2: Users own Nodes (ADR-0012). Enrolments from the single-Operator Hub had no
  // owner and are dropped, not guessed at: each User adds their Nodes again.
  `
  DROP TABLE nodes;
  DROP TABLE devices;
  CREATE TABLE users (
    id             TEXT PRIMARY KEY,
    username       TEXT NOT NULL UNIQUE,
    role           TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    password_hash  TEXT NOT NULL,
    created_at     INTEGER NOT NULL,
    disabled_at    INTEGER,
    last_signin_at INTEGER
  );
  CREATE TABLE signins (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX signins_user ON signins (user_id);
  CREATE TABLE nodes (
    name         TEXT PRIMARY KEY,
    owner_id     TEXT NOT NULL REFERENCES users (id),
    token_hash   TEXT NOT NULL UNIQUE,
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER
  );
  CREATE INDEX nodes_owner ON nodes (owner_id);
  CREATE TABLE devices (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    platform   TEXT NOT NULL CHECK (platform IN ('apns', 'fcm')),
    token      TEXT NOT NULL,
    label      TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (platform, token)
  );
  `,
  // v3: what each Node last reported, for when it is offline (ADR-0014).
  `
  CREATE TABLE node_status (
    node        TEXT PRIMARY KEY REFERENCES nodes (name) ON DELETE CASCADE,
    version     TEXT,
    report      TEXT,
    report_at   INTEGER,
    projects    TEXT,
    projects_at INTEGER
  );
  `,
  // v4: upstream bookkeeping, private to a User and an upstream namespace.
  `
  CREATE TABLE upstream_state (
    user_id   TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    namespace TEXT NOT NULL,
    key       TEXT NOT NULL,
    value     TEXT NOT NULL,
    PRIMARY KEY (user_id, namespace, key)
  );
  `,
  // v5: recent activity, including events received while no page is open.
  `
  CREATE TABLE event_feed (
    seq      INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    frame    TEXT NOT NULL
  );
  `,
  // v6: bounded resource history, separate from reports and private account settings.
  `
  CREATE TABLE resource_samples (
    id               INTEGER PRIMARY KEY,
    node             TEXT REFERENCES nodes (name) ON DELETE CASCADE,
    owner_id         TEXT REFERENCES users (id) ON DELETE CASCADE,
    received_at      INTEGER NOT NULL,
    sampled_at       INTEGER NOT NULL,
    cpu_usage        REAL,
    cpu_sample_ms    REAL,
    memory_total     REAL,
    memory_available REAL,
    disk_total       REAL,
    disk_free        REAL,
    CHECK ((node IS NULL AND owner_id IS NULL) OR (node IS NOT NULL AND owner_id IS NOT NULL))
  );
  CREATE UNIQUE INDEX resource_samples_node_time ON resource_samples (node, received_at);
  CREATE UNIQUE INDEX resource_samples_hub_time ON resource_samples (received_at) WHERE node IS NULL;
  CREATE INDEX resource_samples_time ON resource_samples (received_at);
  `,
  // v7: running build identities and the last update of each enrolment.
  `
  ALTER TABLE node_status ADD COLUMN build TEXT;
  CREATE TABLE node_updates (
    node TEXT PRIMARY KEY REFERENCES nodes (name) ON DELETE CASCADE,
    job TEXT NOT NULL
  );
  `,
];

MIGRATIONS.push(`
  CREATE TABLE hub_commands(id TEXT PRIMARY KEY, node TEXT NOT NULL REFERENCES nodes(name) ON DELETE CASCADE, owner TEXT NOT NULL, hash TEXT NOT NULL, payload TEXT NOT NULL, acknowledgement TEXT);
  CREATE TABLE execution_receipts(node TEXT NOT NULL REFERENCES nodes(name) ON DELETE CASCADE, owner TEXT NOT NULL, source TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(node,owner,source));
`);

// v9: Users may be allowed to update the Hub without becoming Admins.
MIGRATIONS.push(`
  ALTER TABLE users ADD COLUMN can_update INTEGER NOT NULL DEFAULT 0 CHECK (can_update IN (0, 1));
`);

// v10: Reading one completion never acknowledges a later completion of the same task.
MIGRATIONS.push(`
  CREATE TABLE session_reads (
    node TEXT NOT NULL REFERENCES nodes(name) ON DELETE CASCADE,
    owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    result_id TEXT NOT NULL,
    PRIMARY KEY(node, owner, session_id, result_id)
  );
`);

// v11: each User's Todos, which belong to no Node or Project (ADR-0026). The unique
// pair also indexes a User's Todos; SQLite lets any number of them have no submission.
MIGRATIONS.push(`
  CREATE TABLE todos (
    id         TEXT PRIMARY KEY,
    owner_id   TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    title      TEXT NOT NULL,
    notes      TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    done_at    INTEGER,
    submission TEXT,
    UNIQUE (owner_id, submission)
  );
`);

// v12: the notification categories each User switched off (ADR-0029). Null, as every
// existing User starts, keeps all of them on.
MIGRATIONS.push(`
  ALTER TABLE users ADD COLUMN notifications_off TEXT;
`);

// v13: each User's Assistant window, its cards, and the steps of the Todos started
// from them (ADR-0032). A step keeps its Node's name as text, so the checklist
// outlives the Node; its link to a Session goes with the Node (ADR-0026).
MIGRATIONS.push(`
  CREATE TABLE assistant_entries (
    owner_id   TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    seq        INTEGER NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('operator', 'event', 'context', 'model', 'tools')),
    turn       TEXT,
    body       TEXT NOT NULL,
    surface    TEXT,
    submission TEXT,
    at         INTEGER NOT NULL,
    PRIMARY KEY (owner_id, seq)
  );
  CREATE UNIQUE INDEX assistant_entries_submission ON assistant_entries (owner_id, submission) WHERE submission IS NOT NULL;
  CREATE TABLE assistant_cards (
    id            TEXT PRIMARY KEY,
    owner_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    number        INTEGER NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('steps', 'follow_up', 'interrupt', 'end')),
    body          TEXT NOT NULL,
    todo_id       TEXT REFERENCES todos (id) ON DELETE SET NULL,
    state         TEXT NOT NULL CHECK (state IN ('open', 'superseded', 'dismissed', 'starting', 'done')),
    superseded_by TEXT,
    outcome       TEXT,
    submission    TEXT,
    created_at    INTEGER NOT NULL,
    resolved_at   INTEGER,
    UNIQUE (owner_id, number)
  );
  CREATE TABLE todo_steps (
    id          TEXT PRIMARY KEY,
    todo_id     TEXT NOT NULL REFERENCES todos (id) ON DELETE CASCADE,
    position    INTEGER NOT NULL,
    node        TEXT NOT NULL,
    project     TEXT NOT NULL,
    agent       TEXT NOT NULL,
    approach    TEXT NOT NULL CHECK (approach IN ('plan', 'direct')),
    mode        TEXT,
    prompt      TEXT NOT NULL,
    card_id     TEXT,
    session_key TEXT NOT NULL,
    attempt     INTEGER NOT NULL DEFAULT 0,
    start_error TEXT,
    created_at  INTEGER NOT NULL,
    done_at     INTEGER
  );
  CREATE INDEX todo_steps_todo ON todo_steps (todo_id, position);
  CREATE TABLE todo_links (
    step_id    TEXT PRIMARY KEY REFERENCES todo_steps (id) ON DELETE CASCADE,
    todo_id    TEXT NOT NULL REFERENCES todos (id) ON DELETE CASCADE,
    node       TEXT NOT NULL REFERENCES nodes (name) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX todo_links_session ON todo_links (node, session_id);
`);

// v14: what each User's Projects are, as their own agent wrote it and the Operator kept
// it (ADR-0033). One entry per Repository, or per Node and Project when there is none;
// that one goes with its Node.
MIGRATIONS.push(`
  CREATE TABLE project_knowledge (
    owner_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    scope        TEXT NOT NULL,
    project_node TEXT REFERENCES nodes (name) ON DELETE CASCADE,
    text         TEXT NOT NULL DEFAULT '',
    state        TEXT NOT NULL CHECK (state IN ('running', 'ready', 'failed')),
    task_node    TEXT,
    session_id   TEXT,
    error        TEXT,
    edited_at    INTEGER,
    updated_at   INTEGER NOT NULL,
    PRIMARY KEY (owner_id, scope)
  );
`);

// v15: a column v16 drops again; kept so every database reaches the same schema.
MIGRATIONS.push(`
  ALTER TABLE nodes ADD COLUMN pending_token_hash TEXT;
  CREATE UNIQUE INDEX nodes_pending_token ON nodes (pending_token_hash) WHERE pending_token_hash IS NOT NULL;
`);

// v16: nothing reads or writes v15's column any more.
MIGRATIONS.push(`
  DROP INDEX nodes_pending_token;
  ALTER TABLE nodes DROP COLUMN pending_token_hash;
`);

// v17: cards that change HQ itself, answer a waiting request or run a command, and the
// state a confirmed card holds while what it started finishes (ADR-0036). SQLite cannot
// widen a CHECK, so the table is rebuilt; nothing references it, so dropping the old one
// cascades nothing. An event that wakes the Secretary is marked, as an Operator's message
// is by its kind.
MIGRATIONS.push(`
  CREATE TABLE assistant_cards_v17 (
    id            TEXT PRIMARY KEY,
    owner_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    number        INTEGER NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('steps', 'follow_up', 'interrupt', 'end', 'actions', 'answer', 'command')),
    body          TEXT NOT NULL,
    todo_id       TEXT REFERENCES todos (id) ON DELETE SET NULL,
    state         TEXT NOT NULL CHECK (state IN ('open', 'superseded', 'dismissed', 'starting', 'running', 'done')),
    superseded_by TEXT,
    outcome       TEXT,
    submission    TEXT,
    created_at    INTEGER NOT NULL,
    resolved_at   INTEGER,
    UNIQUE (owner_id, number)
  );
  INSERT INTO assistant_cards_v17 (id, owner_id, number, kind, body, todo_id, state, superseded_by, outcome, submission, created_at, resolved_at)
    SELECT id, owner_id, number, kind, body, todo_id, state, superseded_by, outcome, submission, created_at, resolved_at FROM assistant_cards;
  DROP TABLE assistant_cards;
  ALTER TABLE assistant_cards_v17 RENAME TO assistant_cards;
  ALTER TABLE assistant_entries ADD COLUMN wake INTEGER NOT NULL DEFAULT 0;
`);

// v18: files the Operator sends their Secretary, kept on HQ until a card hands them to an
// intern's Leader (ADR-0038), and the files each Todo step carries, so a Retry sends them again.
MIGRATIONS.push(`
  CREATE TABLE assistant_files (
    id         TEXT PRIMARY KEY,
    owner_id   TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    size       INTEGER NOT NULL,
    mime       TEXT NOT NULL,
    image      INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX assistant_files_owner ON assistant_files (owner_id, created_at);
  ALTER TABLE todo_steps ADD COLUMN files TEXT;
`);

// v19: the model, reasoning effort and skill a step starts with, as the page's New task picks
// them (ADR-0039), so a Retry starts it the same way.
MIGRATIONS.push(`
  ALTER TABLE todo_steps ADD COLUMN options TEXT;
`);

// v20: Leaders that follow HQ's updates (ADR-0042). Each User's switch, null while off, and
// each Leader's last automatic attempt, so one HQ build is tried once.
MIGRATIONS.push(`
  ALTER TABLE users ADD COLUMN auto_update_since TEXT;
  ALTER TABLE nodes ADD COLUMN auto_update_build TEXT;
`);

// v21: the categories each User hides from Activity (ADR-0044), kept apart from what
// their channels send. Null, as every existing User starts, shows all of them.
MIGRATIONS.push(`
  ALTER TABLE users ADD COLUMN activity_off TEXT;
`);

// v22: each account's Secretary on a key of its own (ADR-0049): the model it picked and the
// models its key may use, what each model request used and cost, and the prices HQ last read
// from DeepSeek. The keys themselves are files, never rows (assistant-keys.ts).
MIGRATIONS.push(`
  CREATE TABLE assistant_settings (
    owner_id  TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    model     TEXT,
    models    TEXT,
    models_at INTEGER,
    currency  TEXT
  );
  CREATE TABLE assistant_usage (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    turn     TEXT NOT NULL,
    at       INTEGER NOT NULL,
    model    TEXT NOT NULL,
    hit      INTEGER NOT NULL,
    miss     INTEGER NOT NULL,
    output   INTEGER NOT NULL,
    currency TEXT NOT NULL,
    cost     REAL
  );
  CREATE INDEX assistant_usage_owner ON assistant_usage (owner_id, at);
  CREATE INDEX assistant_usage_unpriced ON assistant_usage (currency) WHERE cost IS NULL;
  CREATE TABLE assistant_prices (
    currency   TEXT PRIMARY KEY,
    body       TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  );
`);

// v23: how each User's agents are kept updated (ADR-0050): `off`, `remind` or `auto`. Null,
// as every existing User starts, is the default, `remind`.
MIGRATIONS.push(`
  ALTER TABLE users ADD COLUMN agent_updates TEXT;
`);

// v24: what an agent says on its way is a category of its own, `progress`, which no channel
// sends until a User switches it on (ADR-0052). Activity shows it, except to a User who had
// hidden output, which is where these words were until now. A result was output too, and is
// now told with the Turn's end alone: whoever switched `done` off and kept output was
// getting results, and goes on getting them.
MIGRATIONS.push(['notifications_off', 'activity_off'].map((column) => `
  UPDATE users SET ${column} = json_remove(${column}, (SELECT fullkey FROM json_each(${column}) WHERE value = 'done'))
    WHERE json_valid(${column}) = 1 AND EXISTS (SELECT 1 FROM json_each(${column}) WHERE value = 'done')
      AND NOT EXISTS (SELECT 1 FROM json_each(${column}) WHERE value = 'output');
`).join('') + `
  UPDATE users SET notifications_off = CASE json_valid(notifications_off)
    WHEN 1 THEN json_insert(notifications_off, '$[#]', 'progress') ELSE '["progress"]' END;
  UPDATE users SET activity_off = json_insert(activity_off, '$[#]', 'progress')
    WHERE json_valid(activity_off) = 1 AND EXISTS (SELECT 1 FROM json_each(activity_off) WHERE value = 'output');
`);

// v25: the Sessions each User pinned (ADR-0059), `id` giving their order, with what the Hub last
// knew of each: a pinned one stays listed while its Node is away, and long after it ended.
MIGRATIONS.push(`
  CREATE TABLE session_pins (
    id INTEGER PRIMARY KEY,
    node TEXT NOT NULL REFERENCES nodes (name) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    pinned_at INTEGER NOT NULL,
    session TEXT NOT NULL,
    UNIQUE (node, session_id)
  );
`);

/** The column each surface's switched-off categories are kept in; never built from a request. */
const OFF_COLUMN: Readonly<Record<NotificationSurface, 'notifications_off' | 'activity_off'>> = {
  push: 'notifications_off',
  activity: 'activity_off',
};

/** Switched-off categories as their column keeps them; null while there are none. */
function storedOff(categories: readonly NotificationCategory[]): string | null {
  return categories.length > 0 ? JSON.stringify(categories) : null;
}

export interface AssistantFileRow {
  id: string;
  owner_id: string;
  name: string;
  size: number;
  mime: string;
  image: number;
  created_at: number;
}

/** An account's own Secretary settings (ADR-0049); the key is a file of its own. */
export interface AssistantSettingsRow {
  owner_id: string;
  /** The model it picked; null runs on HQ's default. */
  model: string | null;
  /** JSON of the models its key may use, as DeepSeek last listed them, and when. */
  models: string | null;
  models_at: number | null;
  /** The currency its DeepSeek balance is in, as last read. */
  currency: string | null;
}

/** One model request a Secretary made, and what it cost once HQ had prices for it. */
export interface AssistantUsageRow {
  id: number;
  owner_id: string;
  turn: string;
  at: number;
  model: string;
  hit: number;
  miss: number;
  output: number;
  currency: string;
  cost: number | null;
}

/** What an account's Secretary used over a time: turns, tokens, and each currency's cost. */
export interface AssistantUsageTotal {
  turns: number;
  hit: number;
  miss: number;
  output: number;
  /** `unpriced` counts the requests with no cost yet, which the amount leaves out. */
  costs: Array<{ currency: string; amount: number; unpriced: number }>;
}

export interface KnowledgeRow {
  owner_id: string;
  /** The Repository, or `node/project` for a Project that has none. */
  scope: string;
  project_node: string | null;
  text: string;
  state: 'running' | 'ready' | 'failed';
  /** The initialization task: where it runs and its Session. */
  task_node: string | null;
  session_id: string | null;
  error: string | null;
  edited_at: number | null;
  updated_at: number;
}

/** The longest knowledge one Project keeps. */
export const MAX_KNOWLEDGE = 20_000;

export type AssistantEntryKind = 'operator' | 'event' | 'context' | 'model' | 'tools';

export interface AssistantEntryRow {
  owner_id: string;
  seq: number;
  kind: AssistantEntryKind;
  /** The turn that answered it; null for an Operator message or event still waiting for one. */
  turn: string | null;
  /**
   * JSON: `{text}` for words, `{content}` for a model reply, `{results}` for tool results.
   * A context and a reply also carry the log's `trace`, and each tool result its `ms` and
   * `outcome` (`assistant-host.ts`); none of that is sent to the model.
   */
  body: string;
  /** Where an Operator message was written: `page` or `channel`. */
  surface: string | null;
  submission: string | null;
  at: number;
  /** 1 for an event that starts a turn of its own, as a confirmed card's result does (ADR-0036). */
  wake: number;
}

export type AssistantCardKind = 'steps' | 'follow_up' | 'interrupt' | 'end' | 'actions' | 'answer' | 'command';
export type AssistantCardState = 'open' | 'superseded' | 'dismissed' | 'starting' | 'running' | 'done';

export interface AssistantCardRow {
  id: string;
  owner_id: string;
  /** Counts up per User, so a card can be named in words: #3. */
  number: number;
  kind: AssistantCardKind;
  /** JSON: the proposal as the model made it. */
  body: string;
  todo_id: string | null;
  state: AssistantCardState;
  superseded_by: string | null;
  /** JSON: what Start or a confirmation did. */
  outcome: string | null;
  submission: string | null;
  created_at: number;
  resolved_at: number | null;
}

export interface TodoStepRow {
  id: string;
  todo_id: string;
  position: number;
  node: string;
  project: string;
  agent: string;
  approach: 'plan' | 'direct';
  /** The permission Mode the Operator chose on the card; null is the Project's own. */
  mode: string | null;
  prompt: string;
  card_id: string | null;
  /** Fixes the Session id, so a retried Start reaches the same Session. */
  session_key: string;
  /** Counts the starts a Node definitely refused, so the next one is a new command. */
  attempt: number;
  /** JSON `{code, key?, params?, text}` when the step did not start. */
  start_error: string | null;
  created_at: number;
  done_at: number | null;
  /** From `todo_links`: the Session it started, while its Node exists. */
  session_id: string | null;
  /** JSON: the ids of the files the Operator sent their Secretary that go with its first message (ADR-0038). */
  files: string | null;
  /** JSON: the model, reasoning effort and skill it starts with, where the card named them (ADR-0039). */
  options: string | null;
}

export interface NewTodoStep {
  node: string;
  project: string;
  agent: string;
  approach: 'plan' | 'direct';
  mode: string | null;
  prompt: string;
  files?: string[];
  options?: StepOptions;
}

/** What a step starts with beyond its agent's own defaults, as the page's New task picks it. */
export interface StepOptions {
  model?: string;
  reasoning_effort?: string;
  skill?: string;
}

/** The newest entries a User's window keeps; older ones are dropped. */
export const MAX_ASSISTANT_ENTRIES = 5000;
/** The entries that start a turn: an Operator's message, and an event marked to wake the Secretary. */
const WAKES = "(kind = 'operator' OR (kind = 'event' AND wake = 1))";
/** Cards a User can have open at once, and steps one Todo can hold. */
export const MAX_OPEN_CARDS = 20;
export const MAX_TODO_STEPS = 100;

export class HubStore {
  private readonly db: Database.Database;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path);
    // Password and token hashes, and the devices' push tokens: nobody else's business.
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
  }

  queueCommand(node: string, owner: string, input: import('@boss/protocol').ControlCommand): { command: import('@boss/protocol').ControlCommand; acknowledgement: import('@boss/protocol').CommandAcknowledgedEvent | null } {
    const command = { ...input, command_id: input.command_id ?? randomUUID() };
    const hash = createHash('sha256').update(JSON.stringify({ ...command, ts: 0, request_id: undefined })).digest('hex');
    const previous = this.db.prepare('SELECT * FROM hub_commands WHERE id=?').get(command.command_id) as { node: string; owner: string; hash: string; payload: string; acknowledgement: string | null } | undefined;
    if (previous) {
      if (previous.node !== node || previous.owner !== owner || previous.hash !== hash) throw new HubStoreError('idempotency_conflict');
      return { command: JSON.parse(previous.payload), acknowledgement: previous.acknowledgement ? JSON.parse(previous.acknowledgement) : null };
    }
    this.db.prepare('INSERT INTO hub_commands(id,node,owner,hash,payload) VALUES (?,?,?,?,?)').run(command.command_id, node, owner, hash, JSON.stringify(command));
    return { command, acknowledgement: null };
  }
  pendingCommands(node: string, owner: string): import('@boss/protocol').ControlCommand[] {
    return (this.db.prepare('SELECT payload FROM hub_commands WHERE node=? AND owner=? AND acknowledgement IS NULL ORDER BY rowid').all(node, owner) as { payload: string }[]).map((row) => JSON.parse(row.payload));
  }
  acknowledgeCommand(node: string, owner: string, ack: import('@boss/protocol').CommandAcknowledgedEvent): void {
    this.db.prepare('UPDATE hub_commands SET acknowledgement=? WHERE id=? AND node=? AND owner=?').run(JSON.stringify(ack), ack.command_id, node, owner);
  }
  deliveryCursor(node: string, owner: string, source: string): number {
    return (this.db.prepare('SELECT seq FROM execution_receipts WHERE node=? AND owner=? AND source=?').get(node, owner, source) as { seq: number } | undefined)?.seq ?? 0;
  }
  acknowledgeDelivery(node: string, owner: string, cursor: { source: string; seq: number }): void {
    this.db.prepare('INSERT INTO execution_receipts VALUES (?,?,?,?) ON CONFLICT(node,owner,source) DO UPDATE SET seq=MAX(seq,excluded.seq)').run(node, owner, cursor.source, cursor.seq);
  }
  saveExecutionFrame(row: FeedRow, capacity: number, node: string, cursor: { source: string; seq: number }): boolean {
    return this.db.transaction(() => {
      if (cursor.seq <= this.deliveryCursor(node, row.owner_id, cursor.source)) return false;
      this.saveFeedFrame(row, capacity);
      this.acknowledgeDelivery(node, row.owner_id, cursor);
      return true;
    })();
  }

  close(): void {
    this.db.close();
  }

  hasReadResult(node: string, sessionId: string, resultId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM session_reads r JOIN nodes n ON n.name = r.node AND n.owner_id = r.owner WHERE r.node = ? AND r.session_id = ? AND r.result_id = ?').get(node, sessionId, resultId);
  }

  readResult(node: string, owner: string, sessionId: string, resultId: string): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO session_reads(node, owner, session_id, result_id) VALUES (?, ?, ?, ?)').run(node, owner, sessionId, resultId).changes > 0;
  }

  get schemaVersion(): number {
    return this.db.pragma('user_version', { simple: true }) as number;
  }

  private migrate(): void {
    const apply = this.db.transaction(() => {
      for (let version = this.schemaVersion; version < MIGRATIONS.length; version++) {
        this.db.exec(MIGRATIONS[version]!);
        this.db.pragma(`user_version = ${version + 1}`);
      }
    });
    apply.immediate();
  }

  /** Restores the bounded feed and its sequence, including after all its rows were deleted. */
  loadFeed(capacity: number): { seq: number; frames: FeedRow[] } {
    const sequence = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'event_feed'").get() as { seq: number } | undefined;
    const seq = sequence?.seq ?? 0;
    this.db.prepare('DELETE FROM event_feed WHERE seq <= ?').run(seq - capacity);
    const frames = this.db.prepare('SELECT * FROM event_feed ORDER BY seq').all() as FeedRow[];
    return { seq, frames };
  }

  /** Saves before publishing, and bounds disk usage by the same limit as the live feed. */
  saveFeedFrame(row: FeedRow, capacity: number): void {
    const save = this.db.transaction(() => {
      this.db.prepare('INSERT INTO event_feed (seq, owner_id, frame) VALUES (?, ?, ?)').run(row.seq, row.owner_id, row.frame);
      this.db.prepare('DELETE FROM event_feed WHERE seq <= ?').run(row.seq - capacity);
    });
    save.immediate();
  }

  /** Persistent upstream state, isolated from every other User and namespace. */
  keyValueStore(userId: string, namespace: string): KeyValueStore {
    const read = this.db.prepare('SELECT value FROM upstream_state WHERE user_id = ? AND namespace = ? AND key = ?');
    const write = this.db.prepare(
      'INSERT INTO upstream_state (user_id, namespace, key, value) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT (user_id, namespace, key) DO UPDATE SET value = excluded.value',
    );
    const remove = this.db.prepare('DELETE FROM upstream_state WHERE user_id = ? AND namespace = ? AND key = ?');
    return {
      get: (key) => (read.get(userId, namespace, key) as { value: string } | undefined)?.value,
      set: (key, value) => void write.run(userId, namespace, key, value),
      delete: (key) => void remove.run(userId, namespace, key),
    };
  }

  /** A replaced upstream identity must not inherit the previous one's recipient or controls. */
  clearUpstreamState(userId: string, namespace: string): void {
    this.db.prepare('DELETE FROM upstream_state WHERE user_id = ? AND namespace = ?').run(userId, namespace);
  }

  /* ── users ───────────────────────────────────────────────────────────── */

  addUser(input: { username: string; role: UserRole; passwordHash: string }, now = Date.now()): UserRow {
    if (!isUsername(input.username)) throw new HubStoreError(`"${input.username}" is not a username: it must match ${USERNAME.source}`);
    if (this.userByName(input.username)) throw new HubStoreError(`a User named "${input.username}" already exists`);
    const id = `u_${randomBytes(9).toString('base64url')}`;
    this.db
      .prepare('INSERT INTO users (id, username, role, password_hash, created_at, notifications_off, activity_off) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.username, input.role, input.passwordHash, now, storedOff(NOTIFICATIONS_START_OFF.push), storedOff(NOTIFICATIONS_START_OFF.activity));
    return this.user(id)!;
  }

  user(id: string): UserRow | null {
    return (this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined) ?? null;
  }

  userByName(username: string): UserRow | null {
    return (this.db.prepare('SELECT * FROM users WHERE username = ?').get(username) as UserRow | undefined) ?? null;
  }

  listUsers(): UserRow[] {
    return this.db.prepare('SELECT * FROM users ORDER BY username').all() as UserRow[];
  }

  hasAdmin(): boolean {
    return this.db.prepare("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1").get() !== undefined;
  }

  /** Changes only a User's extra update permission, keeping all sign-ins current. */
  setUpdatePermission(userId: string, allowed: boolean): boolean {
    return this.db.prepare("UPDATE users SET can_update = ? WHERE id = ? AND role = 'user'")
      .run(allowed ? 1 : 0, userId).changes > 0;
  }

  /** What this User switched off on `surface`; nothing for one this Hub does not have. */
  notificationsOff(userId: string, surface: NotificationSurface = 'push'): NotificationCategory[] {
    const column = OFF_COLUMN[surface];
    const row = this.db.prepare(`SELECT ${column} AS off FROM users WHERE id = ?`).get(userId) as { off: string | null } | undefined;
    return parseNotificationsOff(row?.off, surface);
  }

  /**
   * Switches one category on one surface for an ordinary User and returns what is off
   * there afterwards, or null for anyone else. Read and written together, so two devices
   * switching different categories at the same moment both keep theirs. A locked
   * category, or one the surface never shows, stays as it is.
   */
  setNotification(userId: string, category: NotificationCategory, on: boolean, surface: NotificationSurface = 'push'): NotificationCategory[] | null {
    const column = OFF_COLUMN[surface];
    return this.db.transaction(() => {
      const row = this.db.prepare(`SELECT ${column} AS off FROM users WHERE id = ? AND role = 'user'`).get(userId) as { off: string | null } | undefined;
      if (!row) return null;
      const off = new Set(parseNotificationsOff(row.off, surface));
      if (on) off.delete(category);
      else off.add(category);
      const next = NOTIFICATION_CATEGORIES.filter((entry) => off.has(entry) && !LOCKED_NOTIFICATIONS.has(entry) && appearsOn(entry, surface));
      this.db.prepare(`UPDATE users SET ${column} = ? WHERE id = ?`).run(storedOff(next), userId);
      return next;
    }).immediate();
  }

  /**
   * Switches whether an ordinary User's Leaders follow HQ's updates (ADR-0042), and returns
   * the stored value, or undefined for anyone else. Switching it on again keeps the build
   * it was first switched on at, so a second tap never moves the starting point.
   */
  setAutoUpdate(userId: string, on: boolean, hubCommit: string | null): string | null | undefined {
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT auto_update_since FROM users WHERE id = ? AND role = 'user'").get(userId) as { auto_update_since: string | null } | undefined;
      if (!row) return undefined;
      const next = on ? row.auto_update_since ?? hubCommit ?? '' : null;
      this.db.prepare('UPDATE users SET auto_update_since = ? WHERE id = ?').run(next, userId);
      return next;
    }).immediate();
  }

  /** Sets how an ordinary User's agents are kept updated (ADR-0050); false for anyone else. */
  setAgentUpdates(userId: string, mode: 'off' | 'remind' | 'auto'): boolean {
    return this.db.prepare("UPDATE users SET agent_updates = ? WHERE id = ? AND role = 'user'").run(mode === 'remind' ? null : mode, userId).changes > 0;
  }

  /** Ordinary, enabled Users whose agents HQ updates itself. */
  usersUpdatingAgents(): UserRow[] {
    return this.db.prepare("SELECT * FROM users WHERE role = 'user' AND disabled_at IS NULL AND agent_updates = 'auto' ORDER BY username").all() as UserRow[];
  }

  /** Ordinary, enabled Users whose Leaders follow HQ's updates. */
  usersFollowingHub(): UserRow[] {
    return this.db.prepare("SELECT * FROM users WHERE role = 'user' AND disabled_at IS NULL AND auto_update_since IS NOT NULL ORDER BY username").all() as UserRow[];
  }

  /** Sets a new password and revokes every sign-in but `keep`, if one is given. */
  setPassword(userId: string, passwordHash: string, keep: string | null = null): boolean {
    const change = this.db.transaction(() => {
      const changed = this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, userId).changes > 0;
      this.db.prepare('DELETE FROM signins WHERE user_id = ? AND token_hash IS NOT ?').run(userId, keep);
      return changed;
    });
    return change.immediate();
  }

  /** Disabling revokes every sign-in; enabling restores none of them. */
  setDisabled(userId: string, disabled: boolean, now = Date.now()): boolean {
    const change = this.db.transaction(() => {
      const changed = this.db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(disabled ? now : null, userId).changes > 0;
      if (disabled) this.db.prepare('DELETE FROM signins WHERE user_id = ?').run(userId);
      return changed;
    });
    return change.immediate();
  }

  /* ── sign-ins ────────────────────────────────────────────────────────── */

  addSignIn(tokenHash: string, userId: string, expiresAt: number, now = Date.now()): SignInRow {
    const add = this.db.transaction(() => {
      this.db.prepare('INSERT INTO signins (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(tokenHash, userId, now, expiresAt);
      this.db.prepare('UPDATE users SET last_signin_at = ? WHERE id = ?').run(now, userId);
      // Nothing else cleans up after a browser that never signed out.
      this.db.prepare('DELETE FROM signins WHERE expires_at <= ?').run(now);
    });
    add.immediate();
    return { token_hash: tokenHash, user_id: userId, created_at: now, expires_at: expiresAt };
  }

  /** The User a sign-in token belongs to, if it is current and they are not disabled. */
  signedIn(tokenHash: string, now = Date.now()): { user: UserRow; signin: SignInRow } | null {
    const signin = this.db.prepare('SELECT * FROM signins WHERE token_hash = ?').get(tokenHash) as SignInRow | undefined;
    if (!signin || signin.expires_at <= now) return null;
    const user = this.user(signin.user_id);
    if (!user || user.disabled_at !== null) return null;
    return { user, signin };
  }

  removeSignIn(tokenHash: string): boolean {
    return this.db.prepare('DELETE FROM signins WHERE token_hash = ?').run(tokenHash).changes > 0;
  }

  /* ── nodes ───────────────────────────────────────────────────────────── */

  /**
   * Node names are unique across the Hub, not per User: the name is how the Hub, its
   * feed and every Node's own logs say which Node they mean.
   */
  addNode(name: string, ownerId: string, tokenHash: string, now = Date.now()): NodeRow {
    const owner = this.user(ownerId);
    if (!owner) throw new HubStoreError('no such User');
    if (owner.role !== 'user') throw new HubStoreError('an Admin owns no Nodes');
    if (this.node(name)) throw new HubStoreError(`a Node named "${name}" is already enrolled`);
    this.db.prepare('INSERT INTO nodes (name, owner_id, token_hash, created_at) VALUES (?, ?, ?, ?)').run(name, ownerId, tokenHash, now);
    return { name, owner_id: ownerId, token_hash: tokenHash, created_at: now, last_seen_at: null, auto_update_build: null };
  }

  /** Replaces a Node's token. The old one stops working at the next revalidation. */
  rotateNodeToken(name: string, tokenHash: string): boolean {
    return this.db.prepare('UPDATE nodes SET token_hash = ? WHERE name = ?').run(tokenHash, name).changes > 0;
  }

  removeNode(name: string): boolean {
    return this.db.prepare('DELETE FROM nodes WHERE name = ?').run(name).changes > 0;
  }

  node(name: string): NodeRow | null {
    return (this.db.prepare('SELECT * FROM nodes WHERE name = ?').get(name) as NodeRow | undefined) ?? null;
  }

  nodeByTokenHash(tokenHash: string): NodeRow | null {
    return (this.db.prepare('SELECT * FROM nodes WHERE token_hash = ?').get(tokenHash) as NodeRow | undefined) ?? null;
  }

  /** Every Node, or one User's. */
  listNodes(ownerId?: string): NodeRow[] {
    if (ownerId === undefined) return this.db.prepare('SELECT * FROM nodes ORDER BY name').all() as NodeRow[];
    return this.db.prepare('SELECT * FROM nodes WHERE owner_id = ? ORDER BY name').all(ownerId) as NodeRow[];
  }

  touchNode(name: string, at = Date.now()): void {
    this.db.prepare('UPDATE nodes SET last_seen_at = ? WHERE name = ?').run(at, name);
  }

  /**
   * Records that HQ tried, or decided not to try, to bring a Leader to `commit` on its own
   * (ADR-0042). Null puts back a try that never reached the Leader, so it is made again.
   */
  setAutoUpdateBuild(name: string, commit: string | null): void {
    this.db.prepare('UPDATE nodes SET auto_update_build = ? WHERE name = ?').run(commit, name);
  }

  /* ── what each Node last said ────────────────────────────────────────── */

  saveNodeVersion(name: string, version: string): void {
    this.upsertStatus(name, { version });
  }

  saveNodeReport(name: string, report: string, at = Date.now(), expected?: { owner: string; tokenHash: string }): void {
    if (expected) {
      this.db.prepare(
        `INSERT INTO node_status (node, report, report_at)
         SELECT name, @report, @at FROM nodes WHERE name = @name AND owner_id = @owner AND token_hash = @tokenHash
         ON CONFLICT (node) DO UPDATE SET report = excluded.report, report_at = excluded.report_at`,
      ).run({ name, report, at, owner: expected.owner, tokenHash: expected.tokenHash });
      return;
    }
    this.upsertStatus(name, { report, report_at: at });
  }

  saveNodeBuild(node: string, build: BuildInfo): void {
    this.upsertStatus(node, { build: JSON.stringify(build) });
  }

  nodeUpdate(node: string): NodeUpdate | null {
    const row = this.db.prepare('SELECT job FROM node_updates WHERE node = ?').get(node) as { job: string } | undefined;
    return row ? JSON.parse(row.job) as NodeUpdate : null;
  }

  /**
   * Node updates under way: a worker reports every 10 s, so one silent for a minute
   * is presented as unconfirmed (as the API does) and no longer counts.
   */
  activeNodeUpdates(now = Date.now()): NodeUpdate[] {
    const rows = this.db.prepare('SELECT job FROM node_updates').all() as Array<{ job: string }>;
    return rows.map((row) => JSON.parse(row.job) as NodeUpdate)
      .filter((job) => !updateFinished(job.stage) && job.stage !== 'unconfirmed' && now - job.updated_at <= 60_000);
  }

  beginNodeUpdate(job: NodeUpdate): boolean {
    return this.db.transaction(() => {
      const previous = this.nodeUpdate(job.node);
      if (previous && !updateFinished(previous.stage)) return false;
      this.db.prepare('INSERT INTO node_updates (node, job) VALUES (?, ?) ON CONFLICT(node) DO UPDATE SET job = excluded.job')
        .run(job.node, JSON.stringify(job));
      return true;
    }).immediate();
  }

  progressNodeUpdate(node: string, progress: UpdateProgress, now = Date.now()): void {
    this.db.transaction(() => {
      const current = this.nodeUpdate(node);
      if (!current || current.update_id !== progress.update_id || updateFinished(current.stage) || progress.seq <= current.seq || progress.stage === 'succeeded') return;
      const order = ['preparing', 'downloading', 'installing', 'checking', 'restarting', 'verifying'];
      if (order.includes(current.stage) && order.includes(progress.stage) && order.indexOf(progress.stage) < order.indexOf(current.stage)) return;
      const { update_id, stage, seq, error_key } = progress;
      this.db.prepare('UPDATE node_updates SET job = ? WHERE node = ?')
        .run(JSON.stringify({ ...current, update_id, stage, seq, error_key, updated_at: now }), node);
    }).immediate();
  }

  confirmNodeUpdate(node: string, commit: string): void {
    this.db.transaction(() => {
      const job = this.nodeUpdate(node);
      if (!job || job.target_commit !== commit || !['restarting', 'verifying', 'unconfirmed'].includes(job.stage)) return;
      this.db.prepare('UPDATE node_updates SET job = ? WHERE node = ?').run(JSON.stringify({
        ...job, stage: 'succeeded', error_key: null, seq: job.seq + 1, updated_at: Date.now(),
      }), node);
    }).immediate();
  }

  /**
   * An unconfirmed job whose Leader has come back on another clean build than its target
   * will never be confirmed: that Leader runs something else now. It ends as failed, so its
   * next update can begin. Returns the settled job, or null when nothing changed.
   */
  settleStrandedNodeUpdate(node: string, build: BuildInfo, now = Date.now()): NodeUpdate | null {
    return this.db.transaction(() => {
      const job = this.nodeUpdate(node);
      if (!job || job.stage !== 'unconfirmed' || !build.commit || build.dirty || build.commit === job.target_commit) return null;
      const settled: NodeUpdate = { ...job, stage: 'failed', error_key: 'nodeUpdate.otherBuild', seq: job.seq + 1, updated_at: now };
      this.db.prepare('UPDATE node_updates SET job = ? WHERE node = ?').run(JSON.stringify(settled), node);
      return settled;
    }).immediate();
  }

  /** Marks an automatic job's failure as sent. True only for the caller that marked it. */
  markNodeUpdateReported(node: string, updateId: string): boolean {
    return this.db.transaction(() => {
      const job = this.nodeUpdate(node);
      if (!job || job.update_id !== updateId || job.reported) return false;
      this.db.prepare('UPDATE node_updates SET job = ? WHERE node = ?').run(JSON.stringify({ ...job, reported: true }), node);
      return true;
    }).immediate();
  }

  /** Every Leader's latest update job. */
  nodeUpdates(): NodeUpdate[] {
    return (this.db.prepare('SELECT job FROM node_updates').all() as Array<{ job: string }>).map((row) => JSON.parse(row.job) as NodeUpdate);
  }

  saveNodeProjects(name: string, projects: string, at = Date.now()): void {
    this.upsertStatus(name, { projects, projects_at: at });
  }

  nodeStatus(name: string): NodeStatusRow | null {
    return (this.db.prepare('SELECT * FROM node_status WHERE node = ?').get(name) as NodeStatusRow | undefined) ?? null;
  }

  /**
   * Recheck the exact enrolment in the INSERT itself: a CLI process may remove,
   * rotate or re-enrol this name while its old connection is answering.
   */
  saveNodeMetric(node: Pick<NodeRow, 'name' | 'owner_id' | 'token_hash'>, sample: MetricSample): boolean {
    return this.db.prepare(
      `INSERT OR IGNORE INTO resource_samples
       (node, owner_id, received_at, sampled_at, cpu_usage, cpu_sample_ms, memory_total, memory_available, disk_total, disk_free)
       SELECT name, owner_id, @received_at, @sampled_at, @cpu_usage, @cpu_sample_ms, @memory_total, @memory_available, @disk_total, @disk_free
       FROM nodes WHERE name = @name AND owner_id = @owner_id AND token_hash = @token_hash`,
    ).run({ ...node, ...sample }).changes > 0;
  }

  saveHubMetric(sample: MetricSample): void {
    this.db.prepare(
      `INSERT OR IGNORE INTO resource_samples
       (received_at, sampled_at, cpu_usage, cpu_sample_ms, memory_total, memory_available, disk_total, disk_free)
       VALUES (@received_at, @sampled_at, @cpu_usage, @cpu_sample_ms, @memory_total, @memory_available, @disk_total, @disk_free)`,
    ).run(sample);
  }

  /** Null node means the Hub. A Node query always includes its current owner. */
  metricSamples(node: string | null, ownerId: string | null, from: number, to: number): MetricSample[] {
    return this.db.prepare(
      `SELECT received_at, sampled_at, cpu_usage, cpu_sample_ms, memory_total, memory_available, disk_total, disk_free
       FROM resource_samples WHERE node IS ? AND owner_id IS ? AND received_at >= ? AND received_at <= ?
       ORDER BY received_at`,
    ).all(node, ownerId, Math.max(from, to - METRIC_RETENTION_MS), to) as MetricSample[];
  }

  pruneMetrics(now = Date.now()): void {
    this.db.prepare('DELETE FROM resource_samples WHERE received_at < ?').run(now - METRIC_RETENTION_MS);
  }

  /** Writes some columns of a Node's row, making the row if it has none. Nothing for a Node that is gone. */
  private upsertStatus(name: string, values: Record<string, string | number>): void {
    if (!this.node(name)) return;
    const columns = Object.keys(values);
    this.db
      .prepare(
        `INSERT INTO node_status (node, ${columns.join(', ')}) VALUES (?, ${columns.map(() => '?').join(', ')})
         ON CONFLICT (node) DO UPDATE SET ${columns.map((column) => `${column} = excluded.${column}`).join(', ')}`,
      )
      .run(name, ...Object.values(values));
  }

  /* ── todos ───────────────────────────────────────────────────────────── */

  /** Open ones first, newest first; then done ones, the most recently done first. */
  listTodos(ownerId: string): TodoRow[] {
    return this.db
      .prepare('SELECT * FROM todos WHERE owner_id = ? ORDER BY done_at IS NOT NULL, COALESCE(done_at, created_at) DESC, rowid DESC')
      .all(ownerId) as TodoRow[];
  }

  /** Another User's Todo is no Todo at all. */
  /** Whose Todo it is: for a step's files, which are that User's (ADR-0038). */
  todoOwner(id: string): string | null {
    return (this.db.prepare('SELECT owner_id FROM todos WHERE id = ?').get(id) as { owner_id: string } | undefined)?.owner_id ?? null;
  }

  todo(ownerId: string, id: string): TodoRow | null {
    return (this.db.prepare('SELECT * FROM todos WHERE id = ? AND owner_id = ?').get(id, ownerId) as TodoRow | undefined) ?? null;
  }

  /**
   * Adds a Todo, or finds the one an earlier attempt with the same submission added:
   * a phone that lost the answer and tries again must not add it twice.
   */
  addTodo(ownerId: string, input: { title: string; notes: string; submission: string | null }, now = Date.now()): { todo: TodoRow; created: boolean } {
    return this.db.transaction(() => {
      if (input.submission !== null) {
        const previous = this.db.prepare('SELECT * FROM todos WHERE owner_id = ? AND submission = ?').get(ownerId, input.submission) as TodoRow | undefined;
        if (previous) return { todo: previous, created: false };
      }
      const { count } = this.db.prepare('SELECT COUNT(*) AS count FROM todos WHERE owner_id = ?').get(ownerId) as { count: number };
      if (count >= MAX_TODOS) throw new HubStoreError('todo_limit');
      const id = `t_${randomBytes(9).toString('base64url')}`;
      this.db
        .prepare('INSERT INTO todos (id, owner_id, title, notes, created_at, updated_at, submission) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, ownerId, input.title, input.notes, now, now, input.submission);
      return { todo: this.todo(ownerId, id)!, created: true };
    }).immediate();
  }

  /** Changes what is given. Marking a done Todo done again keeps when it was done. */
  updateTodo(ownerId: string, id: string, patch: { title?: string; notes?: string; done?: boolean }, now = Date.now()): TodoRow | null {
    const changed = this.db.prepare(
      `UPDATE todos SET
         title = COALESCE(@title, title),
         notes = COALESCE(@notes, notes),
         done_at = CASE WHEN @done IS NULL THEN done_at WHEN @done = 1 THEN COALESCE(done_at, @now) ELSE NULL END,
         updated_at = @now
       WHERE id = @id AND owner_id = @owner`,
    ).run({
      id, owner: ownerId, now,
      title: patch.title ?? null,
      notes: patch.notes ?? null,
      done: patch.done === undefined ? null : patch.done ? 1 : 0,
    }).changes > 0;
    return changed ? this.todo(ownerId, id) : null;
  }

  removeTodo(ownerId: string, id: string): boolean {
    return this.db.prepare('DELETE FROM todos WHERE id = ? AND owner_id = ?').run(id, ownerId).changes > 0;
  }

  /** Every step of a User's Todos, or of one, in order, with the Session each started. */
  todoSteps(ownerId: string, todoId?: string): TodoStepRow[] {
    return this.db.prepare(
      `SELECT s.*, l.session_id AS session_id FROM todo_steps s
         JOIN todos t ON t.id = s.todo_id AND t.owner_id = @owner
         LEFT JOIN todo_links l ON l.step_id = s.id
        WHERE @todo IS NULL OR s.todo_id = @todo
        ORDER BY s.todo_id, s.position`,
    ).all({ owner: ownerId, todo: todoId ?? null }) as TodoStepRow[];
  }

  todoStep(ownerId: string, todoId: string, stepId: string): TodoStepRow | null {
    return this.todoSteps(ownerId, todoId).find((step) => step.id === stepId) ?? null;
  }

  linkTodoStep(step: TodoStepRow, sessionId: string, now = Date.now()): void {
    // A step whose Node has been removed has nothing to link to.
    if (!this.node(step.node)) return;
    this.db.prepare('INSERT INTO todo_links (step_id, todo_id, node, session_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (step_id) DO UPDATE SET session_id = excluded.session_id')
      .run(step.id, step.todo_id, step.node, sessionId, now);
  }

  setTodoStepError(stepId: string, error: { code: string; text: string; key?: string; params?: Record<string, string | number> } | null): void {
    this.db.prepare('UPDATE todo_steps SET start_error = ? WHERE id = ?').run(error ? JSON.stringify(error) : null, stepId);
  }

  /** A Node refused this step outright: its next start is a new command, for the same Session. */
  nextTodoStepAttempt(stepId: string): void {
    this.db.prepare('UPDATE todo_steps SET attempt = attempt + 1 WHERE id = ?').run(stepId);
  }

  /** Whether the Hub has queued this command for a Node, as it does for every command to a durable one. */
  hasCommand(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM hub_commands WHERE id = ?').get(id);
  }

  updateTodoStep(ownerId: string, todoId: string, stepId: string, patch: { done?: boolean }, now = Date.now()): TodoStepRow | null {
    if (!this.todo(ownerId, todoId)) return null;
    if (patch.done !== undefined) {
      this.db.prepare('UPDATE todo_steps SET done_at = CASE WHEN ? = 1 THEN COALESCE(done_at, ?) ELSE NULL END WHERE id = ? AND todo_id = ?')
        .run(patch.done ? 1 : 0, now, stepId, todoId);
      this.db.prepare('UPDATE todos SET updated_at = ? WHERE id = ?').run(now, todoId);
    }
    return this.todoStep(ownerId, todoId, stepId);
  }

  removeTodoStep(ownerId: string, todoId: string, stepId: string): boolean {
    if (!this.todo(ownerId, todoId)) return false;
    return this.db.prepare('DELETE FROM todo_steps WHERE id = ? AND todo_id = ?').run(stepId, todoId).changes > 0;
  }

  /* ── pinned Sessions ─────────────────────────────────────────────────── */

  /** A User's pins, the first pinned first. */
  pins(ownerId: string): PinRow[] {
    return this.db.prepare(
      'SELECT p.node, p.session_id, p.pinned_at, p.session FROM session_pins p JOIN nodes n ON n.name = p.node WHERE n.owner_id = ? ORDER BY p.id',
    ).all(ownerId) as PinRow[];
  }

  pin(node: string, sessionId: string): PinRow | null {
    return (this.db.prepare('SELECT node, session_id, pinned_at, session FROM session_pins WHERE node = ? AND session_id = ?').get(node, sessionId) as PinRow | undefined) ?? null;
  }

  /** Pins a Session after the others, or leaves it where it is when it is pinned already. */
  addPin(ownerId: string, node: string, sessionId: string, session: string, now = Date.now()): PinRow {
    return this.db.transaction(() => {
      const kept = this.pin(node, sessionId);
      if (kept) return kept;
      if (this.pins(ownerId).length >= MAX_PINS) throw new HubStoreError('pin_limit');
      this.db.prepare('INSERT INTO session_pins (node, session_id, pinned_at, session) VALUES (?, ?, ?, ?)').run(node, sessionId, now, session);
      return this.pin(node, sessionId)!;
    }).immediate();
  }

  removePin(node: string, sessionId: string): boolean {
    return this.db.prepare('DELETE FROM session_pins WHERE node = ? AND session_id = ?').run(node, sessionId).changes > 0;
  }

  /** What a pinned Session is now. True when that is another thing than before. */
  rememberPin(node: string, sessionId: string, session: string): boolean {
    return this.db.prepare('UPDATE session_pins SET session = ? WHERE node = ? AND session_id = ? AND session <> ?').run(session, node, sessionId, session).changes > 0;
  }

  /* ── Project knowledge ───────────────────────────────────────────────── */

  knowledge(ownerId: string, scope: string): KnowledgeRow | null {
    return (this.db.prepare('SELECT * FROM project_knowledge WHERE owner_id = ? AND scope = ?').get(ownerId, scope) as KnowledgeRow | undefined) ?? null;
  }

  /** Every entry a User has, for the Projects overview and the Assistant. */
  knowledgeFor(ownerId: string): KnowledgeRow[] {
    return this.db.prepare('SELECT * FROM project_knowledge WHERE owner_id = ? ORDER BY scope').all(ownerId) as KnowledgeRow[];
  }

  /** Initializations still waiting for their task, across Users, as a restarted Hub finds them. */
  runningKnowledge(): KnowledgeRow[] {
    return this.db.prepare("SELECT * FROM project_knowledge WHERE state = 'running'").all() as KnowledgeRow[];
  }

  /**
   * Marks an entry as being written by a task. The text it had stays until the task
   * answers. Refused while another initialization of it runs.
   */
  startKnowledge(ownerId: string, input: { scope: string; projectNode: string | null; taskNode: string; sessionId: string }, now = Date.now()): KnowledgeRow {
    return this.db.transaction(() => {
      const existing = this.knowledge(ownerId, input.scope);
      if (existing?.state === 'running') throw new HubStoreError('knowledge_running');
      this.db.prepare(
        `INSERT INTO project_knowledge (owner_id, scope, project_node, state, task_node, session_id, updated_at)
           VALUES (@owner, @scope, @node, 'running', @taskNode, @session, @now)
         ON CONFLICT (owner_id, scope) DO UPDATE SET state = 'running', task_node = @taskNode, session_id = @session, error = NULL, updated_at = @now`,
      ).run({ owner: ownerId, scope: input.scope, node: input.projectNode, taskNode: input.taskNode, session: input.sessionId, now });
      return this.knowledge(ownerId, input.scope)!;
    }).immediate();
  }

  /** The task answered. Ignored unless it is still the task this entry waits for. */
  finishKnowledge(ownerId: string, scope: string, sessionId: string, text: string, now = Date.now()): boolean {
    return this.db.prepare(
      "UPDATE project_knowledge SET state = 'ready', text = ?, error = NULL, edited_at = NULL, updated_at = ? WHERE owner_id = ? AND scope = ? AND state = 'running' AND session_id = ?",
    ).run(text.slice(0, MAX_KNOWLEDGE), now, ownerId, scope, sessionId).changes > 0;
  }

  failKnowledge(ownerId: string, scope: string, sessionId: string, error: string, now = Date.now()): boolean {
    return this.db.prepare(
      "UPDATE project_knowledge SET state = 'failed', error = ?, updated_at = ? WHERE owner_id = ? AND scope = ? AND state = 'running' AND session_id = ?",
    ).run(error.slice(0, 500), now, ownerId, scope, sessionId).changes > 0;
  }

  /**
   * The Operator's own words replace whatever was there, and win over an initialization
   * still running: its answer, when it comes, is no longer what this entry waits for.
   */
  editKnowledge(ownerId: string, input: { scope: string; projectNode: string | null; text: string }, now = Date.now()): KnowledgeRow {
    this.db.prepare(
      `INSERT INTO project_knowledge (owner_id, scope, project_node, text, state, edited_at, updated_at)
         VALUES (@owner, @scope, @node, @text, 'ready', @now, @now)
       ON CONFLICT (owner_id, scope) DO UPDATE SET text = @text, edited_at = @now, updated_at = @now,
         state = 'ready', session_id = NULL, error = NULL`,
    ).run({ owner: ownerId, scope: input.scope, node: input.projectNode, text: input.text.slice(0, MAX_KNOWLEDGE), now });
    return this.knowledge(ownerId, input.scope)!;
  }

  /* ── the Assistant's window ──────────────────────────────────────────── */

  /**
   * Adds an entry to a User's window. An Operator message sent again with the same
   * submission is found rather than added twice.
   */
  addAssistantEntry(
    ownerId: string,
    input: { kind: AssistantEntryKind; turn: string | null; body: unknown; surface?: string | null; submission?: string | null; wake?: boolean },
    now = Date.now(),
  ): { entry: AssistantEntryRow; created: boolean } {
    return this.db.transaction(() => {
      const submission = input.submission ?? null;
      if (submission !== null) {
        const previous = this.db.prepare('SELECT * FROM assistant_entries WHERE owner_id = ? AND submission = ?').get(ownerId, submission) as AssistantEntryRow | undefined;
        if (previous) return { entry: previous, created: false };
      }
      const { last } = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS last FROM assistant_entries WHERE owner_id = ?').get(ownerId) as { last: number };
      const seq = last + 1;
      this.db.prepare('INSERT INTO assistant_entries (owner_id, seq, kind, turn, body, surface, submission, at, wake) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(ownerId, seq, input.kind, input.turn, JSON.stringify(input.body), input.surface ?? null, submission, now, input.wake ? 1 : 0);
      this.db.prepare('DELETE FROM assistant_entries WHERE owner_id = ? AND seq <= ?').run(ownerId, seq - MAX_ASSISTANT_ENTRIES);
      return { entry: this.db.prepare('SELECT * FROM assistant_entries WHERE owner_id = ? AND seq = ?').get(ownerId, seq) as AssistantEntryRow, created: true };
    }).immediate();
  }

  /** The newest entries, or those before `before`, oldest first. */
  assistantEntries(ownerId: string, options: { before?: number; limit: number }): AssistantEntryRow[] {
    const rows = this.db.prepare(
      'SELECT * FROM assistant_entries WHERE owner_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?',
    ).all(ownerId, options.before ?? Number.MAX_SAFE_INTEGER, options.limit) as AssistantEntryRow[];
    return rows.reverse();
  }

  /** Gives a new turn every Operator message and event still waiting for one. */
  claimAssistantEntries(ownerId: string, turn: string): number {
    return this.db.prepare("UPDATE assistant_entries SET turn = ? WHERE owner_id = ? AND turn IS NULL AND kind IN ('operator', 'event')").run(turn, ownerId).changes;
  }

  /** Where the Operator wrote the messages, or confirmed the cards, a turn answers: `page`, `channel`, or both. */
  assistantTurnSurfaces(ownerId: string, turn: string): string[] {
    return (this.db.prepare(`SELECT DISTINCT surface FROM assistant_entries WHERE owner_id = ? AND turn = ? AND ${WAKES} AND surface IS NOT NULL`).all(ownerId, turn) as { surface: string }[]).map((row) => row.surface);
  }

  /** Whether an Operator message, or an event that wakes the Secretary, waits for a turn. Other events start none. */
  hasUnansweredAssistantMessage(ownerId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM assistant_entries WHERE owner_id = ? AND turn IS NULL AND ${WAKES} LIMIT 1`).get(ownerId);
  }

  /** Users with a message or waking event no turn answered since `since`, as a Hub that stopped mid-turn leaves them. */
  usersWithUnansweredAssistantMessages(since: number): string[] {
    return (this.db.prepare(`SELECT DISTINCT owner_id FROM assistant_entries WHERE turn IS NULL AND ${WAKES} AND at >= ?`).all(since) as { owner_id: string }[]).map((row) => row.owner_id);
  }

  /*
   * For the Secretary's log (`assistant-log.ts`), read on HQ's own machine. A turn id is
   * random, so one names one User's turn without saying whose.
   */

  /** Every entry a turn holds, oldest first: the messages and events it answered, then its own. */
  assistantTurnEntries(turn: string): AssistantEntryRow[] {
    return this.db.prepare('SELECT * FROM assistant_entries WHERE turn = ? ORDER BY seq').all(turn) as AssistantEntryRow[];
  }

  /** A User's entries after `seq`, oldest first. */
  assistantEntriesAfter(ownerId: string, seq: number, limit: number): AssistantEntryRow[] {
    return this.db.prepare('SELECT * FROM assistant_entries WHERE owner_id = ? AND seq > ? ORDER BY seq LIMIT ?').all(ownerId, seq, limit) as AssistantEntryRow[];
  }

  /** The newest turns of every User, newest first, each from when its context was written. */
  assistantRecentTurns(limit: number): Array<{ owner_id: string; turn: string; began: number }> {
    return this.db.prepare(
      "SELECT owner_id, turn, COALESCE(MIN(CASE WHEN kind = 'context' THEN at END), MIN(at)) AS began FROM assistant_entries" +
      ' WHERE turn IS NOT NULL GROUP BY owner_id, turn ORDER BY began DESC LIMIT ?',
    ).all(limit) as Array<{ owner_id: string; turn: string; began: number }>;
  }

  /** Every User's Operator messages that no turn has answered, oldest first. */
  unansweredAssistantMessages(): AssistantEntryRow[] {
    return this.db.prepare("SELECT * FROM assistant_entries WHERE turn IS NULL AND kind = 'operator' ORDER BY at").all() as AssistantEntryRow[];
  }

  /* ── the Assistant's cards ───────────────────────────────────────────── */

  /**
   * Opens a card, numbered after the User's last. Replacing an open card closes it as
   * superseded in the same transaction, so two cards never claim one requirement.
   */
  addAssistantCard(
    ownerId: string,
    input: { kind: AssistantCardKind; body: unknown; todoId: string | null; replaces?: number },
    now = Date.now(),
  ): AssistantCardRow {
    return this.db.transaction(() => {
      let replaced: AssistantCardRow | null = null;
      if (input.replaces !== undefined) {
        replaced = this.assistantCardByNumber(ownerId, input.replaces);
        if (!replaced || replaced.state !== 'open') throw new HubStoreError('card_not_open');
      }
      const { count } = this.db.prepare("SELECT COUNT(*) AS count FROM assistant_cards WHERE owner_id = ? AND state = 'open'").get(ownerId) as { count: number };
      if (count - (replaced ? 1 : 0) >= MAX_OPEN_CARDS) throw new HubStoreError('card_limit');
      const { last } = this.db.prepare('SELECT COALESCE(MAX(number), 0) AS last FROM assistant_cards WHERE owner_id = ?').get(ownerId) as { last: number };
      const id = `c_${randomBytes(9).toString('base64url')}`;
      this.db.prepare("INSERT INTO assistant_cards (id, owner_id, number, kind, body, todo_id, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?)")
        .run(id, ownerId, last + 1, input.kind, JSON.stringify(input.body), input.todoId, now);
      if (replaced) {
        this.db.prepare("UPDATE assistant_cards SET state = 'superseded', superseded_by = ?, resolved_at = ? WHERE id = ?").run(id, now, replaced.id);
      }
      return this.assistantCard(ownerId, id)!;
    }).immediate();
  }

  /**
   * A record of changes the Secretary makes at once (ADR-0039): numbered after the User's
   * last card, as a card of changes, but never open, so it waits on nobody and counts
   * against no limit. It is stored running, with what is about to run, before anything does.
   */
  addDirectAssistantCard(ownerId: string, input: { body: unknown; outcome: unknown }, now = Date.now()): AssistantCardRow {
    return this.db.transaction(() => {
      const { last } = this.db.prepare('SELECT COALESCE(MAX(number), 0) AS last FROM assistant_cards WHERE owner_id = ?').get(ownerId) as { last: number };
      const id = `c_${randomBytes(9).toString('base64url')}`;
      this.db.prepare("INSERT INTO assistant_cards (id, owner_id, number, kind, body, todo_id, state, outcome, created_at, resolved_at) VALUES (?, ?, ?, 'actions', ?, NULL, 'running', ?, ?, ?)")
        .run(id, ownerId, last + 1, JSON.stringify(input.body), JSON.stringify(input.outcome), now, now);
      return this.assistantCard(ownerId, id)!;
    }).immediate();
  }

  assistantCard(ownerId: string, id: string): AssistantCardRow | null {
    return (this.db.prepare('SELECT * FROM assistant_cards WHERE id = ? AND owner_id = ?').get(id, ownerId) as AssistantCardRow | undefined) ?? null;
  }

  /** The cards a User's model opened from `from` to `to`, inclusive, by number. */
  assistantCardsOpened(ownerId: string, from: number, to: number): AssistantCardRow[] {
    return this.db.prepare('SELECT * FROM assistant_cards WHERE owner_id = ? AND created_at BETWEEN ? AND ? ORDER BY number').all(ownerId, from, to) as AssistantCardRow[];
  }

  assistantCardByNumber(ownerId: string, number: number): AssistantCardRow | null {
    return (this.db.prepare('SELECT * FROM assistant_cards WHERE owner_id = ? AND number = ?').get(ownerId, number) as AssistantCardRow | undefined) ?? null;
  }

  /** Open cards, and those resolved since `since`, oldest first. */
  assistantCards(ownerId: string, options: { since?: number } = {}): AssistantCardRow[] {
    return this.db.prepare(
      "SELECT * FROM assistant_cards WHERE owner_id = ? AND (state IN ('open', 'starting', 'running') OR COALESCE(resolved_at, created_at) >= ?) ORDER BY number",
    ).all(ownerId, options.since ?? Number.MAX_SAFE_INTEGER) as AssistantCardRow[];
  }

  /** Closes a card that is still open. False when it was already started, replaced or dismissed. */
  closeAssistantCard(ownerId: string, id: string, state: 'dismissed' | 'done', outcome: unknown, submission: string | null, now = Date.now()): boolean {
    return this.db.prepare("UPDATE assistant_cards SET state = ?, outcome = ?, submission = ?, resolved_at = ? WHERE id = ? AND owner_id = ? AND state = 'open'")
      .run(state, JSON.stringify(outcome), submission, now, id, ownerId).changes > 0;
  }

  /**
   * Start, the transaction half: takes the open card, files its steps under a new Todo
   * or the one it continues, and fixes each step's Session id. Answers with what it
   * filed, or with the card as it already was when another Start got there first.
   */
  startAssistantCard(
    ownerId: string,
    id: string,
    input: { title: string; notes: string; steps: NewTodoStep[]; submission: string | null },
    now = Date.now(),
  ): { started: true; todo: TodoRow; steps: TodoStepRow[] } | { started: false; card: AssistantCardRow } {
    return this.db.transaction(() => {
      const card = this.assistantCard(ownerId, id);
      if (!card) throw new HubStoreError('unknown_card');
      if (card.state !== 'open' || card.kind !== 'steps') return { started: false as const, card };
      let todo = card.todo_id ? this.todo(ownerId, card.todo_id) : null;
      if (todo) {
        const { count } = this.db.prepare('SELECT COUNT(*) AS count FROM todo_steps WHERE todo_id = ?').get(todo.id) as { count: number };
        if (count + input.steps.length > MAX_TODO_STEPS) throw new HubStoreError('step_limit');
        this.db.prepare('UPDATE todos SET done_at = NULL, updated_at = ? WHERE id = ?').run(now, todo.id);
      } else {
        todo = this.addTodo(ownerId, { title: input.title, notes: input.notes, submission: null }, now).todo;
      }
      const { last } = this.db.prepare('SELECT COALESCE(MAX(position), 0) AS last FROM todo_steps WHERE todo_id = ?').get(todo.id) as { last: number };
      const insert = this.db.prepare(
        'INSERT INTO todo_steps (id, todo_id, position, node, project, agent, approach, mode, prompt, card_id, session_key, created_at, files, options) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      const ids: string[] = [];
      input.steps.forEach((step, index) => {
        const stepId = `p_${randomBytes(9).toString('base64url')}`;
        ids.push(stepId);
        const key = createHash('sha256').update(`${card.id}\0${index}`).digest('hex');
        const options = step.options && Object.keys(step.options).length ? JSON.stringify(step.options) : null;
        insert.run(stepId, todo!.id, last + index + 1, step.node, step.project, step.agent, step.approach, step.mode, step.prompt, card.id, key, now, step.files?.length ? JSON.stringify(step.files) : null, options);
      });
      this.db.prepare("UPDATE assistant_cards SET state = 'starting', todo_id = ?, submission = ?, resolved_at = ? WHERE id = ?").run(todo.id, input.submission, now, card.id);
      const filed = this.todoSteps(ownerId, todo.id).filter((step) => ids.includes(step.id));
      return { started: true as const, todo: this.todo(ownerId, todo.id)!, steps: filed };
    }).immediate();
  }

  /** Start, the last half: what each step's start did. */
  finishAssistantCard(ownerId: string, id: string, outcome: unknown, now = Date.now()): void {
    this.db.prepare("UPDATE assistant_cards SET state = 'done', outcome = ?, resolved_at = ? WHERE id = ? AND owner_id = ?").run(JSON.stringify(outcome), now, id, ownerId);
  }

  /** Cards a Hub stopped while starting: their steps are filed, and a retry starts each one. */
  unfinishedAssistantCards(): AssistantCardRow[] {
    return this.db.prepare("SELECT * FROM assistant_cards WHERE state = 'starting'").all() as AssistantCardRow[];
  }

  /**
   * Confirm, the first half (ADR-0036): takes an open card of one of `kinds` as running,
   * with what is about to run. False when it was already confirmed, replaced or
   * dismissed, so two taps run it once.
   */
  takeAssistantCard(ownerId: string, id: string, kinds: AssistantCardKind[], outcome: unknown, submission: string | null, now = Date.now()): boolean {
    const marks = kinds.map(() => '?').join(', ');
    return this.db.prepare(`UPDATE assistant_cards SET state = 'running', outcome = ?, submission = ?, resolved_at = ? WHERE id = ? AND owner_id = ? AND state = 'open' AND kind IN (${marks})`)
      .run(JSON.stringify(outcome), submission, now, id, ownerId, ...kinds).changes > 0;
  }

  /** What a running card has done so far. */
  progressAssistantCard(ownerId: string, id: string, outcome: unknown): void {
    this.db.prepare("UPDATE assistant_cards SET outcome = ? WHERE id = ? AND owner_id = ? AND state = 'running'").run(JSON.stringify(outcome), id, ownerId);
  }

  /**
   * Confirm, the last half: a running card is done, and the event that tells the
   * Secretary is stored with it, under a key, so a result settles once however often
   * it is seen. False when the card had already settled.
   */
  settleAssistantCard(
    ownerId: string,
    id: string,
    outcome: unknown,
    event: { body: unknown; surface: string | null; key: string; wake: boolean } | null,
    now = Date.now(),
  ): boolean {
    return this.db.transaction(() => {
      const changed = this.db.prepare("UPDATE assistant_cards SET state = 'done', outcome = ?, resolved_at = ? WHERE id = ? AND owner_id = ? AND state = 'running'")
        .run(JSON.stringify(outcome), now, id, ownerId).changes > 0;
      if (changed && event) this.addAssistantEntry(ownerId, { kind: 'event', turn: null, body: event.body, surface: event.surface, submission: event.key, wake: event.wake }, now);
      return changed;
    }).immediate();
  }

  /** Every User's running cards: what a restarted HQ, or the watcher, settles. */
  runningAssistantCards(): AssistantCardRow[] {
    return this.db.prepare("SELECT * FROM assistant_cards WHERE state = 'running' ORDER BY created_at").all() as AssistantCardRow[];
  }

  /* ── files sent to the Secretary ─────────────────────────────────────── */

  addAssistantFile(row: AssistantFileRow): void {
    this.db.prepare('INSERT INTO assistant_files (id, owner_id, name, size, mime, image, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, row.owner_id, row.name, row.size, row.mime, row.image, row.created_at);
  }

  /** One of a User's files; another User's answers as none. */
  assistantFile(ownerId: string, id: string): AssistantFileRow | null {
    return (this.db.prepare('SELECT * FROM assistant_files WHERE id = ? AND owner_id = ?').get(id, ownerId) as AssistantFileRow | undefined) ?? null;
  }

  /** How much a User keeps on HQ now. */
  assistantFileBytes(ownerId: string): number {
    return (this.db.prepare('SELECT COALESCE(SUM(size), 0) AS bytes FROM assistant_files WHERE owner_id = ?').get(ownerId) as { bytes: number }).bytes;
  }

  /** Every file kept since before `before`, of anyone: what the sweep removes. */
  assistantFilesBefore(before: number): AssistantFileRow[] {
    return this.db.prepare('SELECT * FROM assistant_files WHERE created_at < ?').all(before) as AssistantFileRow[];
  }

  allAssistantFileIds(): Set<string> {
    return new Set((this.db.prepare('SELECT id FROM assistant_files').all() as Array<{ id: string }>).map((row) => row.id));
  }

  removeAssistantFile(id: string): void {
    this.db.prepare('DELETE FROM assistant_files WHERE id = ?').run(id);
  }

  /* ── each account's own Secretary (ADR-0049) ─────────────────────────── */

  assistantSettings(ownerId: string): AssistantSettingsRow | null {
    return (this.db.prepare('SELECT * FROM assistant_settings WHERE owner_id = ?').get(ownerId) as AssistantSettingsRow | undefined) ?? null;
  }

  /** Null puts the account back on HQ's default model. */
  setAssistantModel(ownerId: string, model: string | null): void {
    this.db.prepare('INSERT INTO assistant_settings (owner_id, model) VALUES (?, ?) ON CONFLICT (owner_id) DO UPDATE SET model = excluded.model').run(ownerId, model);
  }

  setAssistantModels(ownerId: string, models: unknown[], at: number): void {
    this.db.prepare('INSERT INTO assistant_settings (owner_id, models, models_at) VALUES (?, ?, ?) ON CONFLICT (owner_id) DO UPDATE SET models = excluded.models, models_at = excluded.models_at')
      .run(ownerId, JSON.stringify(models), at);
  }

  setAssistantCurrency(ownerId: string, currency: string): void {
    this.db.prepare('INSERT INTO assistant_settings (owner_id, currency) VALUES (?, ?) ON CONFLICT (owner_id) DO UPDATE SET currency = excluded.currency').run(ownerId, currency);
  }

  addAssistantUsage(row: Omit<AssistantUsageRow, 'id'>): void {
    this.db.prepare('INSERT INTO assistant_usage (owner_id, turn, at, model, hit, miss, output, currency, cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(row.owner_id, row.turn, row.at, row.model, row.hit, row.miss, row.output, row.currency, row.cost);
  }

  /** What an account's Secretary used from `since` on. */
  assistantUsageSince(ownerId: string, since: number): AssistantUsageTotal {
    const sums = this.db.prepare(`SELECT COUNT(DISTINCT turn) AS turns, COALESCE(SUM(hit), 0) AS hit, COALESCE(SUM(miss), 0) AS miss, COALESCE(SUM(output), 0) AS output
      FROM assistant_usage WHERE owner_id = ? AND at >= ?`).get(ownerId, since) as Omit<AssistantUsageTotal, 'costs'>;
    const costs = this.db.prepare(`SELECT currency, COALESCE(SUM(cost), 0) AS amount, SUM(cost IS NULL) AS unpriced
      FROM assistant_usage WHERE owner_id = ? AND at >= ? GROUP BY currency ORDER BY currency`).all(ownerId, since) as AssistantUsageTotal['costs'];
    return { ...sums, costs };
  }

  /** Requests in `currency` that have no cost yet: those made before HQ had its prices. */
  unpricedAssistantUsage(currency: string): AssistantUsageRow[] {
    return this.db.prepare('SELECT * FROM assistant_usage WHERE cost IS NULL AND currency = ? ORDER BY id').all(currency) as AssistantUsageRow[];
  }

  priceAssistantUsage(costs: Array<{ id: number; cost: number }>): void {
    const update = this.db.prepare('UPDATE assistant_usage SET cost = ? WHERE id = ? AND cost IS NULL');
    this.db.transaction(() => { for (const { id, cost } of costs) update.run(cost, id); })();
  }

  assistantPrices(currency: string): { body: string; fetched_at: number } | null {
    return (this.db.prepare('SELECT body, fetched_at FROM assistant_prices WHERE currency = ?').get(currency) as { body: string; fetched_at: number } | undefined) ?? null;
  }

  setAssistantPrices(currency: string, body: string, at: number): void {
    this.db.prepare('INSERT INTO assistant_prices (currency, body, fetched_at) VALUES (?, ?, ?) ON CONFLICT (currency) DO UPDATE SET body = excluded.body, fetched_at = excluded.fetched_at')
      .run(currency, body, at);
  }

  /* ── devices ─────────────────────────────────────────────────────────── */

  /**
   * Registers a phone for push. Registering the same platform token again returns the
   * existing device, with its label updated: an app re-registers on every launch. A
   * phone someone else has since signed in on becomes theirs, and stops hearing about
   * the Nodes of whoever registered it first.
   */
  addDevice(input: { userId: string; platform: DevicePlatform; token: string; label: string | null }, now = Date.now()): DeviceRow {
    const existing = this.db
      .prepare('SELECT * FROM devices WHERE platform = ? AND token = ?')
      .get(input.platform, input.token) as DeviceRow | undefined;
    if (existing) {
      this.db.prepare('UPDATE devices SET label = ?, user_id = ? WHERE id = ?').run(input.label, input.userId, existing.id);
      return { ...existing, label: input.label, user_id: input.userId };
    }
    const id = `d_${randomBytes(9).toString('base64url')}`;
    this.db
      .prepare('INSERT INTO devices (id, user_id, platform, token, label, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, input.userId, input.platform, input.token, input.label, now);
    return { id, user_id: input.userId, platform: input.platform, token: input.token, label: input.label, created_at: now };
  }

  device(id: string): DeviceRow | null {
    return (this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id) as DeviceRow | undefined) ?? null;
  }

  listDevices(userId: string): DeviceRow[] {
    return this.db.prepare('SELECT * FROM devices WHERE user_id = ? ORDER BY created_at').all(userId) as DeviceRow[];
  }

  removeDevice(id: string, userId: string): boolean {
    return this.db.prepare('DELETE FROM devices WHERE id = ? AND user_id = ?').run(id, userId).changes > 0;
  }
}
