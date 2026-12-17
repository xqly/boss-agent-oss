import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { silentLogger, type ControlEvent, type DaemonFrame } from '@boss/protocol';
import { ApprovalRegistry, type ParkRequest } from './approvals.js';
import { EventLog } from './eventlog.js';

interface Harness {
  registry: ApprovalRegistry;
  log: EventLog;
  events: ControlEvent[];
  frames: DaemonFrame[];
  parked: Array<[string, string]>;
  unparked: Array<[string, string]>;
  park(overrides?: Partial<ParkRequest>): string;
}

/** The measured Claude Code cap, which is what the Daemon would be told in practice. */
const PARK_CAP_MS = 600_000;

function harness(
  options: {
    hardCapMs?: number | null;
    reminders?: number[];
    /** Null means the caller knows of no cap on how long a hook may park. */
    hookParkCapMs?: number | null;
    /** Answers the Approval from inside the emit, as a fast upstream would. */
    decideImmediately?: boolean;
  } = {},
): Harness {
  const log = new EventLog(':memory:');
  const events: ControlEvent[] = [];
  const frames: DaemonFrame[] = [];
  const parked: Array<[string, string]> = [];
  const unparked: Array<[string, string]> = [];
  const registry: ApprovalRegistry = new ApprovalRegistry({
    log,
    logger: silentLogger,
    emit: (event) => {
      events.push(event);
      if (options.decideImmediately && event.type === 'approval.requested') {
        registry.decide(event.approval_id, 'allow_once', null, 'instant');
      }
    },
    reminderScheduleMs: options.reminders ?? [1_000, 2_000],
    hardCapMs: options.hardCapMs ?? null,
    hookParkCapMs: options.hookParkCapMs === undefined ? PARK_CAP_MS : options.hookParkCapMs,
    onParked: (sessionId, approvalId) => parked.push([sessionId, approvalId]),
    onResolved: (sessionId, approvalId) => unparked.push([sessionId, approvalId]),
  });
  return {
    registry,
    log,
    events,
    frames,
    parked,
    unparked,
    park: (overrides = {}) =>
      registry.park({
        sessionId: 's_1',
        project: 'app',
        origin: 'daemon',
        toolName: 'Bash',
        toolInput: { command: 'ls' },
        suggestions: [{ type: 'addRules', destination: 'session' }],
        sessionScope: true,
        questions: null,
        correlationId: 'prompt-1',
        toolUseId: 'toolu_1',
        hookPid: 4242,
        agentSessionId: 'agent-1',
        respond: (frame) => frames.push(frame),
        ...overrides,
      }),
  };
}

describe('ApprovalRegistry', () => {
  it('acknowledges the hook before anything else, so both sides know the id', () => {
    const h = harness();
    const id = h.park();
    assert.deepEqual(h.frames[0], { v: 1, kind: 'daemon.ack', approval_id: id });
    const requested = h.events.find((event) => event.type === 'approval.requested');
    assert.ok(requested);
    assert.equal(h.log.getApproval(id)?.tool_name, 'Bash');
  });

  it('writes its own audit record, because the transcript will not have one', () => {
    // ARCHITECTURE §4.6: a dying permission hook leaves no trace in the agent's records.
    const h = harness();
    const id = h.park();
    const audit = h.log.hookAuditFor(id);
    assert.equal(audit.length, 1);
    assert.equal(audit[0]!.phase, 'parked');
    assert.equal(audit[0]!.pid, 4242);
  });

  it('delivers a decision and unparks exactly once', () => {
    const h = harness();
    const id = h.park();
    assert.equal(h.registry.decide(id, 'allow_once', null, 'im:7'), true);
    // A second press, or a text fallback racing the button, must be a clean no-op.
    assert.equal(h.registry.decide(id, 'deny', null, 'im:7'), false);
    assert.deepEqual(h.unparked, [['s_1', id]]);
    assert.equal(h.registry.size, 0);

    const decision = h.frames.find((frame) => frame.kind === 'daemon.decision');
    assert.ok(decision && decision.kind === 'daemon.decision');
    assert.equal(decision.decision, 'allow_once');
    assert.deepEqual(decision.updated_permissions, [], 'a one-shot allow must not widen permissions');
    assert.equal(h.log.getApproval(id)?.outcome, 'allow_once');
    assert.equal(h.log.getApproval(id)?.decided_by, 'im:7');
  });

  it('passes the agent\'s own suggestions back verbatim for an allow-for-session', () => {
    const h = harness();
    const id = h.park({ suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] });
    h.registry.decide(id, 'allow_session', null, 'im:7');
    const decision = h.frames.find((frame) => frame.kind === 'daemon.decision');
    assert.ok(decision && decision.kind === 'daemon.decision');
    // Choosing among them is the hook's job: it is the only component that knows
    // what the fields mean.
    assert.deepEqual(decision.updated_permissions, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]);
  });

  it('marks the Session Parked before announcing the Approval', () => {
    // Found by the smoke test against a real agent. An upstream that answers
    // instantly has its decision handled *inside* the emit, so if the Session were
    // flagged Parked afterwards the flag would be set with nothing left to clear
    // it: the Session would never come to rest and would never be evictable.
    const h = harness({ decideImmediately: true });
    const id = h.park();
    assert.deepEqual(h.parked, [['s_1', id]]);
    assert.deepEqual(h.unparked, [['s_1', id]]);
    const order = h.events.map((event) => event.type);
    assert.deepEqual(order, ['approval.requested', 'approval.decided']);
    assert.equal(h.registry.size, 0);
  });

  it('records an abandoned Approval when the hook goes away, and why', () => {
    const h = harness();
    const id = h.park();
    assert.equal(h.registry.abandon(id, 'agent_exited', 'socket closed'), true);
    assert.equal(h.registry.abandon(id, 'agent_exited', 'again'), false);
    const decided = h.events.find(
      (event): event is Extract<ControlEvent, { type: 'approval.decided' }> => event.type === 'approval.decided',
    );
    assert.equal(decided?.outcome, 'abandoned');
    assert.equal(decided?.decided_by, null);
    assert.equal(decided?.reason, 'agent_exited');
    assert.equal(h.log.getApproval(id)?.outcome, 'abandoned');
    assert.equal(h.log.getApproval(id)?.outcome_reason, 'agent_exited');
    // The reason reaches the audit trail too, which is the only record when the
    // transcript has none (ARCHITECTURE §4.6).
    assert.match(h.log.hookAuditFor(id).at(-1)?.detail ?? '', /^agent_exited: /);
    // Nothing was written to a socket nobody is reading.
    assert.equal(h.frames.filter((frame) => frame.kind === 'daemon.decision').length, 0);
  });

  it('reads a socket closing at the agent’s own deadline as the cap, not as a death', () => {
    // ADR-0004: the cancellation arrives as a bare EOF, so the age is the only
    // evidence there is. 598.7 s is a real measurement, taken in a terminal.
    const h = harness();
    const id = h.park();
    const requestedAt = h.registry.get(id)!.requested_at;
    h.registry.abandonOnSocketClose(id, 'hook socket closed before a decision', requestedAt + 598_700);
    assert.equal(h.log.getApproval(id)?.outcome_reason, 'agent_park_cap');
  });

  it('does not blame the cap for a hook that died nowhere near it', () => {
    const h = harness();
    const early = h.park();
    const requestedAt = h.registry.get(early)!.requested_at;
    h.registry.abandonOnSocketClose(early, 'socket closed', requestedAt + 5_000);
    assert.equal(h.log.getApproval(early)?.outcome_reason, 'hook_lost');

    // Long past the cap is not the cap either: if the hook lived that long, something
    // else took it.
    const late = h.park();
    h.registry.abandonOnSocketClose(late, 'socket closed', h.registry.get(late)!.requested_at + 3_600_000);
    assert.equal(h.log.getApproval(late)?.outcome_reason, 'hook_lost');
  });

  it('blames the shutdown once one has started, whatever the age says', () => {
    // A stopping Daemon severs every socket at once, and at the wrong moment that is
    // indistinguishable by age from the agent's own deadline.
    const h = harness();
    const id = h.park();
    h.registry.markShuttingDown();
    h.registry.abandonOnSocketClose(id, 'socket closed', h.registry.get(id)!.requested_at + 598_700);
    assert.equal(h.log.getApproval(id)?.outcome_reason, 'daemon_shutdown');
  });

  it('hands a cancelled Approval back to the agent rather than deny it in the Operator\'s name', () => {
    const h = harness();
    const id = h.park();
    h.registry.cancel(id, 'im:7');
    // Nobody said no, so no decision goes down: the agent decides what an unanswered
    // request means (ADR-0011).
    assert.equal(h.frames.some((frame) => frame.kind === 'daemon.decision'), false);
    assert.ok(h.frames.some((frame) => frame.kind === 'daemon.hand_back'));
    assert.equal(h.log.getApproval(id)?.outcome, 'cancelled');
  });

  it('refuses an allow-for-session the agent never offered, and keeps waiting', () => {
    const h = harness();
    const id = h.park({ sessionScope: false });
    assert.equal(h.registry.get(id)?.session_scope, false);
    assert.throws(() => h.registry.decide(id, 'allow_session', null, 'im:7'), /did not offer "allow_session"/);
    assert.equal(h.frames.some((frame) => frame.kind === 'daemon.decision'), false);
    assert.equal(h.registry.pending().length, 1);
    assert.equal(h.registry.decide(id, 'allow_once', null, 'im:7'), true);
  });

  it('abandons every Approval belonging to a Session', () => {
    const h = harness();
    const first = h.park();
    const second = h.park({ toolInput: { command: 'pwd' } });
    const elsewhere = h.park({ sessionId: 's_2' });
    h.registry.abandonFor('s_1', 'session_killed', 'Session killed');
    assert.deepEqual(h.registry.pending().map((approval) => approval.approval_id), [elsewhere]);
    assert.equal(h.log.getApproval(first)?.outcome, 'abandoned');
    assert.equal(h.log.getApproval(second)?.outcome, 'abandoned');
    assert.equal(h.log.getApproval(first)?.outcome_reason, 'session_killed');
  });

  it('never times out on its own', () => {
    const h = harness();
    const id = h.park();
    // A week later, with no hard cap configured, it is still waiting. An Approval
    // that expired overnight is the exact failure this project exists to prevent.
    h.registry.tick(Date.now() + 7 * 24 * 3_600_000);
    assert.equal(h.registry.pending().length, 1);
    assert.equal(h.log.getApproval(id)?.outcome, null);
  });

  it('re-notifies on the configured schedule, once per step', () => {
    // No cap known, so the configured schedule is the whole schedule.
    const h = harness({ reminders: [1_000, 5_000], hookParkCapMs: null });
    const id = h.park();
    const start = h.registry.get(id)!.requested_at;

    h.registry.tick(start + 500);
    assert.equal(h.events.filter((event) => event.type === 'approval.reminder').length, 0);

    h.registry.tick(start + 1_500);
    h.registry.tick(start + 2_000);
    assert.equal(h.events.filter((event) => event.type === 'approval.reminder').length, 1, 'one reminder per step');

    h.registry.tick(start + 6_000);
    const reminders = h.events.filter(
      (event): event is Extract<ControlEvent, { type: 'approval.reminder' }> => event.type === 'approval.reminder',
    );
    assert.deepEqual(reminders.map((event) => event.sequence), [1, 2]);

    // The schedule runs out; it does not start over.
    h.registry.tick(start + 10 * 3_600_000);
    assert.equal(h.events.filter((event) => event.type === 'approval.reminder').length, 2);
  });

  it('sizes the heartbeats to the window the Operator actually has', () => {
    // The default schedule is 1 h / 6 h / 24 h, which against a ten-minute cap fires
    // every step of it after the Approval is already gone (ADR-0004).
    const h = harness({ reminders: [3_600_000, 21_600_000, 86_400_000] });
    const id = h.park();
    const start = h.registry.get(id)!.requested_at;
    const reminders = () => h.events.filter((event) => event.type === 'approval.reminder').length;

    h.registry.tick(start + 299_000);
    assert.equal(reminders(), 0);

    h.registry.tick(start + 301_000);
    assert.equal(reminders(), 1, 'halfway through the window');

    h.registry.tick(start + 511_000);
    assert.equal(reminders(), 2, 'and once more while there is still time to answer');

    // Nothing after the deadline: the configured hours are all past the cap, and a
    // heartbeat about an Approval the agent has already abandoned is noise.
    h.registry.tick(start + 24 * 3_600_000);
    assert.equal(reminders(), 2);

    const last = h.events.at(-1);
    assert.ok(last?.type === 'approval.reminder');
    assert.equal(last.expires_at, start + 600_000, 'the reminder carries the deadline, so "how long is left" is renderable');
  });

  it('keeps a configured heartbeat that still fits inside the window', () => {
    // An Operator who asked for a two-minute nudge gets it. Dropping it because the
    // derived steps exist would be overruling them.
    const h = harness({ reminders: [120_000, 3_600_000] });
    const id = h.park();
    const start = h.registry.get(id)!.requested_at;
    h.registry.tick(start + 121_000);
    h.registry.tick(start + 301_000);
    h.registry.tick(start + 511_000);
    const sequence = h.events
      .filter((event): event is Extract<ControlEvent, { type: 'approval.reminder' }> => event.type === 'approval.reminder')
      .map((event) => Math.round(event.age_ms / 1_000));
    assert.deepEqual(sequence, [121, 301, 511]);
  });

  it('tells the upstream when the agent is expected to stop waiting', () => {
    const h = harness();
    const id = h.park();
    const requested = h.events.find(
      (event): event is Extract<ControlEvent, { type: 'approval.requested' }> => event.type === 'approval.requested',
    );
    assert.equal(requested?.expires_at, h.registry.get(id)!.requested_at + PARK_CAP_MS);
    // And null when nothing is known to cap it, rather than a guess.
    const uncapped = harness({ hookParkCapMs: null });
    uncapped.park();
    const second = uncapped.events.find(
      (event): event is Extract<ControlEvent, { type: 'approval.requested' }> => event.type === 'approval.requested',
    );
    assert.equal(second?.expires_at, null);
  });

  it('denies at the hard cap when one is configured', () => {
    const h = harness({ hardCapMs: 60_000 });
    const id = h.park();
    const start = h.registry.get(id)!.requested_at;
    h.registry.tick(start + 61_000);
    const decision = h.frames.find((frame) => frame.kind === 'daemon.decision');
    assert.ok(decision && decision.kind === 'daemon.decision');
    assert.equal(decision.decision, 'deny');
    assert.match(decision.message ?? '', /hard cap/);
    assert.equal(h.log.getApproval(id)?.outcome, 'deny');
  });
});

describe('EventLog restart reconciliation', () => {
  it('marks Approvals that were pending as abandoned, and cools live Sessions', () => {
    const log = new EventLog(':memory:');
    log.insertSession({ id: 's_1', project: 'app', origin: 'daemon', cwd: '/srv/app', agentSessionId: 'a1', model: null, state: 'parked' });
    log.insertApproval({
      id: 'abc',
      sessionId: 's_1',
      project: 'app',
      toolName: 'Bash',
      toolInput: {},
      suggestions: [],
      correlationId: null,
      toolUseId: null,
    });

    const result = log.reconcileAfterRestart();

    // Their hooks abstained the moment the previous Daemon died, so the buttons
    // are dead and must not be presented as live.
    assert.deepEqual(result.abandonedApprovals, ['abc']);
    assert.deepEqual(result.cooledSessions, ['s_1']);
    assert.equal(log.getApproval('abc')?.outcome, 'abandoned');
    // And they died of the restart, not of the agent's ten-minute cap: the Operator
    // needs to know which, because only one of them means nothing was wrong.
    assert.equal(log.getApproval('abc')?.outcome_reason, 'daemon_shutdown');
    assert.equal(log.getSession('s_1')?.state, 'settled');
    assert.deepEqual(log.listPendingApprovals(), []);
  });

  it('adds the abandonment reason to a database that predates it', () => {
    // There is no migration framework here and `CREATE TABLE IF NOT EXISTS` does
    // nothing to an existing table, so a v1 database on a running Node would start
    // cleanly and then throw on the first Approval it tried to resolve.
    const path = join(mkdtempSync(join(tmpdir(), 'boss-migrate-')), 'boss.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE schema_version (version INTEGER NOT NULL);
      INSERT INTO schema_version (version) VALUES (1);
      CREATE TABLE approvals (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, project TEXT NOT NULL,
        tool_name TEXT NOT NULL, tool_input TEXT NOT NULL, suggestions TEXT NOT NULL,
        correlation_id TEXT, tool_use_id TEXT, requested_at INTEGER NOT NULL,
        resolved_at INTEGER, outcome TEXT, decided_by TEXT,
        reminders_sent INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO approvals (id, session_id, project, tool_name, tool_input, suggestions, requested_at)
      VALUES ('old', 's_1', 'app', 'Bash', '{}', '[]', 1);
    `);
    old.close();

    const log = new EventLog(path);
    assert.equal(log.schemaVersion, 15);
    log.resolveApproval('old', 'abandoned', null, 'agent_park_cap');
    assert.equal(log.getApproval('old')?.outcome_reason, 'agent_park_cap');
    log.close();
  });

  it('adds the agent kind to a sessions table that predates it, leaving old rows null', () => {
    // A v2 Node has Sessions whose resume ids are Claude's; reading them back as
    // anything else would resume the wrong conversation.
    const path = join(mkdtempSync(join(tmpdir(), 'boss-migrate-')), 'boss.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE schema_version (version INTEGER NOT NULL);
      INSERT INTO schema_version (version) VALUES (2);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, origin TEXT NOT NULL, cwd TEXT NOT NULL,
        agent_session_id TEXT, state TEXT NOT NULL, model TEXT, created_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL, closed_at INTEGER, user_id TEXT
      );
      INSERT INTO sessions (id, project, origin, cwd, agent_session_id, state, created_at, last_activity_at)
      VALUES ('s_old', 'app', 'daemon', '/w', 'claude-uuid', 'settled', 1, 1);
    `);
    old.close();

    const log = new EventLog(path);
    assert.equal(log.schemaVersion, 15);
    assert.equal(log.getSession('s_old')?.agent_kind, null);
    log.insertSession({ id: 's_new', project: 'app', origin: 'daemon', cwd: '/w', agentSessionId: null, model: null, state: 'working', agentKind: 'codex' });
    assert.equal(log.getSession('s_new')?.agent_kind, 'codex');
    log.close();
  });

  it('adds the mode to a sessions table that predates it, then applies the managed default', () => {
    // A v3 managed Claude row had no stored mode; v13 makes its resumed policy Auto.
    const path = join(mkdtempSync(join(tmpdir(), 'boss-migrate-')), 'boss.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE schema_version (version INTEGER NOT NULL);
      INSERT INTO schema_version (version) VALUES (3);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, origin TEXT NOT NULL, cwd TEXT NOT NULL,
        agent_session_id TEXT, state TEXT NOT NULL, model TEXT, created_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL, closed_at INTEGER, user_id TEXT, agent_kind TEXT
      );
      INSERT INTO sessions (id, project, origin, cwd, agent_session_id, state, created_at, last_activity_at, agent_kind)
      VALUES ('s_old', 'app', 'daemon', '/w', 'claude-uuid', 'settled', 1, 1, 'claude');
    `);
    old.close();

    const log = new EventLog(path);
    assert.equal(log.schemaVersion, 15);
    assert.equal(log.getSession('s_old')?.mode, 'auto');
    log.insertSession({ id: 's_new', project: 'app', origin: 'daemon', cwd: '/w', agentSessionId: null, model: null, state: 'working', mode: 'plan' });
    assert.equal(log.getSession('s_new')?.mode, 'plan');
    log.close();
  });

  it('adds the title to a sessions table that predates it, leaving old rows untitled', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-migrate-')), 'boss.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE schema_version (version INTEGER NOT NULL);
      INSERT INTO schema_version (version) VALUES (5);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, origin TEXT NOT NULL, cwd TEXT NOT NULL,
        agent_session_id TEXT, state TEXT NOT NULL, model TEXT, created_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL, closed_at INTEGER, user_id TEXT, agent_kind TEXT, mode TEXT
      );
      INSERT INTO sessions (id, project, origin, cwd, agent_session_id, state, created_at, last_activity_at, agent_kind)
      VALUES ('s_old', 'app', 'daemon', '/w', 'claude-uuid', 'settled', 1, 1, 'claude');
    `);
    old.close();

    const log = new EventLog(path);
    assert.equal(log.schemaVersion, 15);
    assert.equal(log.getSession('s_old')?.title, null);
    log.setSessionTitle('s_old', 'Fix the login bug');
    assert.equal(log.getSession('s_old')?.title, 'Fix the login bug');
    log.close();
  });

  it('adds the agent\'s model to a sessions table that predates it, leaving the configured one alone', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-migrate-')), 'boss.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE schema_version (version INTEGER NOT NULL);
      INSERT INTO schema_version (version) VALUES (6);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, origin TEXT NOT NULL, cwd TEXT NOT NULL,
        agent_session_id TEXT, state TEXT NOT NULL, model TEXT, created_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL, closed_at INTEGER, user_id TEXT, agent_kind TEXT, mode TEXT, title TEXT
      );
      INSERT INTO sessions (id, project, origin, cwd, agent_session_id, state, model, created_at, last_activity_at, agent_kind)
      VALUES ('s_old', 'app', 'daemon', '/w', 'claude-uuid', 'settled', 'opus', 1, 1, 'claude');
    `);
    old.close();

    const log = new EventLog(path);
    assert.equal(log.schemaVersion, 15);
    assert.equal(log.getSession('s_old')?.agent_model, null);
    log.setSessionAgentModel('s_old', 'claude-opus-5-5');
    assert.equal(log.getSession('s_old')?.agent_model, 'claude-opus-5-5');
    assert.equal(log.getSession('s_old')?.model, 'opus');
    log.close();
  });

  it('adds the Repository and a terminal agent\'s process to a sessions table that predates them', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-migrate-')), 'boss.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE schema_version (version INTEGER NOT NULL);
      INSERT INTO schema_version (version) VALUES (7);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, origin TEXT NOT NULL, cwd TEXT NOT NULL,
        agent_session_id TEXT, state TEXT NOT NULL, model TEXT, created_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL, closed_at INTEGER, user_id TEXT, agent_kind TEXT, mode TEXT, title TEXT,
        agent_model TEXT
      );
      INSERT INTO sessions (id, project, origin, cwd, agent_session_id, state, created_at, last_activity_at)
      VALUES ('s_old', 'app', 'terminal', '/w', 'claude-uuid', 'settled', 1, 1);
    `);
    old.close();

    const log = new EventLog(path);
    assert.equal(log.schemaVersion, 15);
    const row = log.getSession('s_old');
    assert.deepEqual([row?.repository, row?.agent_pid, row?.agent_pid_start], [null, null, null]);
    log.setSessionAgentProcess('s_old', 4242, '295624956');
    assert.deepEqual([log.getSession('s_old')?.agent_pid, log.getSession('s_old')?.agent_pid_start], [4242, '295624956']);
    log.close();
  });

  it('adds conversation options to v8 without reinterpreting an existing permission preset', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-migrate-')), 'boss.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE schema_version (version INTEGER NOT NULL);
      INSERT INTO schema_version (version) VALUES (8);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, origin TEXT NOT NULL, cwd TEXT NOT NULL,
        agent_session_id TEXT, state TEXT NOT NULL, model TEXT, created_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL, closed_at INTEGER, user_id TEXT, agent_kind TEXT, mode TEXT, title TEXT,
        agent_model TEXT, repository TEXT, agent_pid INTEGER, agent_pid_start TEXT
      );
      INSERT INTO sessions (id, project, origin, cwd, state, model, agent_kind, mode, created_at, last_activity_at)
      VALUES ('s_old', 'app', 'daemon', '/w', 'settled', 'old-model', 'codex', 'read-only', 1, 1);
    `);
    old.close();
    const log = new EventLog(path);
    assert.equal(log.schemaVersion, 15);
    const row = log.getSession('s_old')!;
    assert.deepEqual([row.model, row.mode, row.reasoning_effort, row.work_mode], ['old-model', 'read-only', null, null]);
    log.insertSession({
      id: 's_new', project: 'app', origin: 'daemon', cwd: '/w', state: 'working',
      agentSessionId: null, model: 'chosen-model', reasoningEffort: 'high', workMode: 'plan',
    });
    log.close();
    const reopened = new EventLog(path);
    assert.deepEqual([reopened.getSession('s_new')?.reasoning_effort, reopened.getSession('s_new')?.work_mode], ['high', 'plan']);
    reopened.close();
  });

  it('adds an unarchived marker to v9 history and preserves archived work across reopening', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-migrate-')), 'boss.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE schema_version (version INTEGER NOT NULL);
      INSERT INTO schema_version (version) VALUES (9);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, origin TEXT NOT NULL, cwd TEXT NOT NULL,
        agent_session_id TEXT, state TEXT NOT NULL, model TEXT, created_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL, closed_at INTEGER, user_id TEXT, agent_kind TEXT, mode TEXT, title TEXT,
        agent_model TEXT, repository TEXT, agent_pid INTEGER, agent_pid_start TEXT,
        reasoning_effort TEXT, work_mode TEXT
      );
      INSERT INTO sessions (id, project, origin, cwd, state, model, agent_kind, mode, created_at, last_activity_at)
      VALUES ('s_old', 'app', 'daemon', '/w', 'settled', 'saved-model', 'codex', 'read-only', 1, 2);
    `);
    old.close();
    const log = new EventLog(path);
    assert.equal(log.schemaVersion, 15);
    assert.equal(log.getSession('s_old')?.archived_at, null, 'an old Session has not been declared complete');
    log.setSessionArchived('s_old', 1234);
    log.close();
    const reopened = new EventLog(path);
    const row = reopened.getSession('s_old')!;
    assert.deepEqual([row.state, row.model, row.mode, row.last_activity_at, row.archived_at], ['settled', 'saved-model', 'read-only', 2, 1234]);
    reopened.close();
  });

  it('migrates v11 visibility conservatively and preserves old archives as manual', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-migrate-')), 'boss.db');
    const seed = new EventLog(path);
    seed.insertSession({ id: 'saved', project: 'app', origin: 'terminal', cwd: '/w', agentSessionId: 'native', model: null, state: 'settled' });
    seed.setSessionArchived('saved', 1234);
    seed.close();
    const old = new Database(path);
    old.exec('ALTER TABLE sessions DROP COLUMN listed; ALTER TABLE sessions DROP COLUMN archive_reason; UPDATE schema_version SET version = 11');
    old.close();
    const readonly = new EventLog(path, { readonly: true });
    assert.equal(readonly.getSession('saved')?.listed, undefined, 'read-only status can still inspect an older database');
    assert.equal(readonly.schemaVersion, 11);
    readonly.close();
    const upgraded = new EventLog(path);
    const row = upgraded.getSession('saved')!;
    assert.equal(upgraded.schemaVersion, 15);
    assert.equal(row.listed, 1);
    assert.equal(row.archived_at, 1234);
    assert.equal(row.archive_reason, 'manual');
    upgraded.close();
    const again = new EventLog(path);
    assert.equal(again.getSession('saved')?.archive_reason, 'manual');
    again.close();
  });

  it('moves v12 managed Claude defaults and Manual Sessions to Auto without touching terminals or Codex', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-migrate-')), 'boss.db');
    const seed = new EventLog(path);
    for (const [id, origin, agentKind, mode, state] of [
      ['managed-null', 'daemon', 'claude', null, 'settled'],
      ['managed-manual', 'daemon', 'claude', 'manual', 'settled'],
      ['managed-old-kind', 'daemon', null, null, 'exited'],
      ['terminal-null', 'terminal', 'claude', null, 'settled'],
      ['terminal-manual', 'terminal', 'claude', 'manual', 'settled'],
      ['codex-null', 'daemon', 'codex', null, 'settled'],
      ['codex-manual', 'daemon', 'codex', 'manual', 'exited'],
    ] as const) {
      seed.insertSession({ id, project: 'app', origin, cwd: '/w', agentSessionId: null, model: null, state, agentKind, mode });
    }
    seed.close();
    const old = new Database(path);
    old.exec('UPDATE schema_version SET version = 12');
    old.close();

    const log = new EventLog(path);
    assert.equal(log.schemaVersion, 15);
    assert.deepEqual(
      ['managed-null', 'managed-manual', 'managed-old-kind', 'terminal-null', 'terminal-manual', 'codex-null', 'codex-manual']
        .map((id) => [id, log.getSession(id)?.mode]),
      [
        ['managed-null', 'auto'],
        ['managed-manual', 'auto'],
        ['managed-old-kind', 'auto'],
        ['terminal-null', null],
        ['terminal-manual', 'manual'],
        ['codex-null', null],
        ['codex-manual', 'manual'],
      ],
    );
    log.close();
  });

  it('turns Boss Agent\'s old Modes into native modes, then applies the managed Claude default', () => {
    // Each became the native Mode it passed where it passed exactly one. A Codex
    // `plan` was a pair Boss Agent chose, not one of Codex's, so it becomes Codex's own
    // default rather than a guess (ADR-0011).
    const path = join(mkdtempSync(join(tmpdir(), 'boss-migrate-')), 'boss.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE schema_version (version INTEGER NOT NULL);
      INSERT INTO schema_version (version) VALUES (4);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, origin TEXT NOT NULL, cwd TEXT NOT NULL,
        agent_session_id TEXT, state TEXT NOT NULL, model TEXT, created_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL, closed_at INTEGER, user_id TEXT, agent_kind TEXT, mode TEXT
      );
    `);
    const rows: Array<[string, string | null, string | null]> = [
      ['c_manual', 'claude', 'manual'],
      ['c_plan', 'claude', 'plan'],
      ['c_edit', 'claude', 'auto_edit'],
      ['c_full', null, 'full_auto'],
      ['x_manual', 'codex', 'manual'],
      ['x_edit', 'codex', 'auto_edit'],
      ['x_plan', 'codex', 'plan'],
      ['x_full', 'codex', 'full_auto'],
      ['t_none', null, null],
    ];
    const insert = old.prepare(
      `INSERT INTO sessions (id, project, origin, cwd, state, created_at, last_activity_at, agent_kind, mode) VALUES (?, 'app', 'daemon', '/w', 'exited', 1, 1, ?, ?)`,
    );
    for (const [id, kind, mode] of rows) insert.run(id, kind, mode);
    old.close();

    const log = new EventLog(path);
    assert.equal(log.schemaVersion, 15);
    const modeOf = (id: string) => log.getSession(id)?.mode;
    assert.deepEqual(
      rows.map(([id]) => [id, modeOf(id)]),
      [
        ['c_manual', 'auto'],
        ['c_plan', 'plan'],
        ['c_edit', 'acceptEdits'],
        ['c_full', 'acceptEdits'],
        ['x_manual', null],
        ['x_edit', 'auto'],
        ['x_plan', null],
        ['x_full', null],
        ['t_none', 'auto'],
      ],
    );
    log.close();
    // Once, not on every start: `auto` is Codex's own name now, and must stay put.
    const again = new EventLog(path);
    assert.equal(again.getSession('x_edit')?.mode, 'auto');
    again.close();
  });
});
