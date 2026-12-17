import {
  HOOK_IPC_VERSION,
  event,
  newApprovalId,
  type ApprovalAbandonReason,
  type ApprovalDecision,
  type ApprovalOutcome,
  type ApprovalSummary,
  type ClarificationQuestion,
  type ControlEvent,
  type DaemonFrame,
  type Logger,
  type ParkKind,
  type PermissionSuggestion,
  type SessionOrigin,
} from '@boss/protocol';
import type { EventLog } from './eventlog.js';

export interface ParkRequest {
  planText?: string;
  sessionId: string;
  project: string;
  origin: SessionOrigin;
  toolName: string;
  toolInput: Record<string, unknown>;
  suggestions: PermissionSuggestion[];
  /**
   * Whether the agent offered to allow this for the rest of the Session. Without that
   * offer there is no `allow_session` to give: Boss Agent will not make one up (ADR-0011).
   */
  sessionScope: boolean;
  terminalPrompt?: boolean;
  /** The agent's questions when this is a Clarification; null for an Approval. */
  questions: ClarificationQuestion[] | null;
  /** Null to infer it the old way: questions make a Clarification. */
  kind?: ParkKind | null;
  correlationId: string | null;
  /** The agent's own id for this tool call, when we managed to recover one. */
  toolUseId: string | null;
  hookPid: number | null;
  agentSessionId: string | null;
  /**
   * Delivers a frame to whatever is blocked on this request: down a hook's socket, or
   * — for a request the agent raised in-band — back through its adapter.
   */
  respond: (frame: DaemonFrame) => void;
  /**
   * How long whatever raised this will wait, when it is not a hook. Undefined means
   * a hook, which gets the registry's `hookParkCapMs`; null means nothing is known to
   * give up.
   */
  capMs?: number | null;
}

interface Parked extends ParkRequest {
  id: string;
  requestedAt: number;
  /** The cap that applies to this one: see ParkRequest.capMs. */
  cap: number | null;
  /** When the agent is expected to stop waiting. Null when nothing is known to. */
  expiresAt: number | null;
  remindersSent: number;
  resolved: boolean;
}

export interface ApprovalRegistryDeps {
  log: EventLog;
  logger: Logger;
  emit: (event: ControlEvent) => void;
  /** Ages at which a still-parked Approval is re-notified. */
  reminderScheduleMs: readonly number[];
  /** Auto-deny age. Null means never (the default — ADR-0004). */
  hardCapMs: number | null;
  /**
   * How long the agent itself allows a hook to stay parked, or null when nothing is
   * known to. Not a cap of ours and not enforced here — it is the only thing that can
   * tell a socket closing at the agent's deadline apart from one closing because
   * something died, because the platform sends no reason with the cancellation.
   */
  hookParkCapMs: number | null;
  /**
   * Called when an Approval starts parking its Session, *before* anyone upstream
   * hears about it.
   *
   * The ordering is the whole point. An upstream that answers instantly — an
   * automation, a test, a Hub relaying a decision that was already queued — gets
   * its `approval.decide` handled synchronously inside the emit below. If the
   * Session were marked Parked only after `park()` returned, that decision would
   * unpark a Session that was not yet Parked, and the Parked flag would then be set
   * with nothing left to clear it: the Session would never come to rest and would
   * never be evictable again.
   */
  onParked: (sessionId: string, approvalId: string) => void;
  /** Called whenever an Approval stops parking its Session. */
  onResolved: (sessionId: string, approvalId: string) => void;
}

/**
 * How near the agent's own cap a socket closure has to land to be read as that cap
 * rather than as something dying.
 *
 * Inference on the age, because a cancelled hook arrives as a bare EOF with no reason
 * attached. Four measured cancellations land between 598.6 s and 599.8 s against a
 * 600 000 ms cap, so the low edge is generous, and the high edge keeps a closure at some
 * much later time — which the cap cannot explain — honestly labelled `hook_lost`.
 */
const PARK_CAP_WINDOW = { low: 0.95, high: 1.2 } as const;

/**
 * Where the heartbeats land inside a window the agent is going to close, as fractions
 * of it.
 *
 * The configured schedule assumes parking outlives every step of it, and against a
 * ten-minute cap its first step fires six times too late to be any use (ADR-0004). Half
 * way is a nudge; 0.85 is the last moment worth being told — a minute and a half is
 * enough to read a card and press a button, and far enough from the deadline that the
 * message and the cancellation are not racing.
 */
const CAPPED_REMINDER_FRACTIONS = [0.5, 0.85] as const;

/**
 * Holds the Approvals that are currently parking Sessions.
 *
 * Each entry corresponds to exactly one hook process blocked on a socket read,
 * and lives for as long as that block lasts. Nothing here times out by default: an
 * Approval that expired while the Operator was asleep is precisely the failure this
 * project exists to prevent (ADR-0004). The agent is less patient, though, and
 * `hookParkCapMs` is how long it has been measured to allow — carried on each entry as a
 * predicted expiry, so that the heartbeats are sized to the window the Operator actually
 * has rather than to a night.
 */
export class ApprovalRegistry {
  private parked = new Map<string, Parked>();
  private shuttingDown = false;

  constructor(private readonly deps: ApprovalRegistryDeps) {}

  get size(): number {
    return this.parked.size;
  }

  park(request: ParkRequest): string {
    const id = this.uniqueId();
    const requestedAt = Date.now();
    const cap = request.capMs === undefined ? this.deps.hookParkCapMs : request.capMs;
    const entry: Parked = {
      ...request,
      id,
      requestedAt,
      cap,
      expiresAt: cap === null ? null : requestedAt + cap,
      remindersSent: 0,
      resolved: false,
    };
    this.parked.set(id, entry);

    this.deps.log.insertApproval({
      id,
      sessionId: request.sessionId,
      project: request.project,
      toolName: request.toolName,
      toolInput: request.toolInput,
      suggestions: request.suggestions,
      correlationId: request.correlationId,
      toolUseId: request.toolUseId,
    });
    this.deps.log.auditHook({
      approvalId: id,
      agentSessionId: request.agentSessionId,
      phase: 'parked',
      detail: request.toolName,
      pid: request.hookPid,
    });

    this.deps.log.append('approval.requested', request.sessionId, {
      approval_id: id,
      kind: kindOf(request),
      tool_name: request.toolName,
      tool_input: request.toolInput,
      questions: request.questions,
    });

    // Tell the hook its id before anything else, so that even if this Daemon dies
    // a second later there is a record on both sides of which request was parked.
    request.respond({ v: HOOK_IPC_VERSION, kind: 'daemon.ack', approval_id: id });

    // Park the Session before announcing the Approval, never after. See onParked.
    this.deps.onParked(request.sessionId, id);

    this.deps.emit(
      event({
        type: 'approval.requested',
        ...(request.planText ? { plan_text: request.planText } : {}),
        session_id: request.sessionId,
        approval_id: id,
        project: request.project,
        origin: request.origin,
        kind: kindOf(request),
        tool_name: request.toolName,
        tool_input: request.toolInput,
        suggestions: request.suggestions,
        session_scope: request.sessionScope,
        terminal_prompt: request.terminalPrompt ?? false,
        questions: request.questions,
        expires_at: entry.expiresAt,
      }),
    );
    this.deps.logger.info('Session parked on an Approval', {
      session_id: request.sessionId,
      approval_id: id,
      tool: request.toolName,
    });
    return id;
  }

  get(approvalId: string): ApprovalSummary | undefined {
    const entry = this.parked.get(approvalId);
    return entry ? summarise(entry) : undefined;
  }

  pending(): ApprovalSummary[] {
    return [...this.parked.values()]
      .filter((entry) => !entry.resolved)
      .sort((a, b) => a.requestedAt - b.requestedAt)
      .map(summarise);
  }

  /** Every pending Approval belonging to one Session. */
  pendingFor(sessionId: string): ApprovalSummary[] {
    return this.pending().filter((approval) => approval.session_id === sessionId);
  }

  /**
   * Delivers the Operator's answer to the blocked hook.
   *
   * Returns false when the id is unknown or already answered — which is the
   * normal case for a button pressed twice, or pressed after the text fallback
   * already decided it. Throws `DecisionNotOfferedError` for an `allow_session` the
   * agent never offered, and leaves the Approval pending: there is no answer that
   * says it, and choosing a nearby one is not Boss Agent's to do.
   */
  decide(
    approvalId: string,
    decision: ApprovalDecision,
    message: string | null,
    decidedBy: string,
    answers: string[][] | null = null,
    mode?: string,
  ): boolean {
    const entry = this.parked.get(approvalId);
    if (!entry || entry.resolved) return false;
    if (decision === 'allow_session' && !entry.sessionScope) throw new DecisionNotOfferedError(approvalId, decision);

    entry.respond({
      v: HOOK_IPC_VERSION,
      kind: 'daemon.decision',
      ...(mode ? { mode } : {}),
      approval_id: approvalId,
      decision,
      message: decision === 'deny' ? (message ?? 'Denied by the Operator.') : message,
      // Passed back verbatim; only the hook knows what these mean.
      updated_permissions: decision === 'allow_session' ? entry.suggestions : [],
      answers: decision === 'answer' ? (answers ?? []) : null,
    });
    this.finish(entry, decision, decidedBy);
    return true;
  }

  /**
   * The Operator dismisses an Approval without answering it. Nobody said no, so no deny
   * is sent: the request is handed back to the agent, which does whatever it does with
   * a question nobody answered (ADR-0011) — a hook abstains, Codex hears it cannot be
   * answered from here.
   */
  cancel(approvalId: string, decidedBy: string): boolean {
    const entry = this.parked.get(approvalId);
    if (!entry || entry.resolved) return false;
    entry.respond({ v: HOOK_IPC_VERSION, kind: 'daemon.hand_back', reason: `dismissed by ${decidedBy} without a decision` });
    this.finish(entry, 'cancelled', decidedBy);
    return true;
  }

  /**
   * The hook went away before we answered — it self-terminated because its agent
   * died, or the socket broke. Nothing can be delivered; record it and unpark.
   *
   * The reason is the caller's, because only the caller knows what it just saw. For
   * the one path that sees nothing but an EOF, use `abandonOnSocketClose`.
   */
  abandon(approvalId: string, reason: ApprovalAbandonReason, detail: string): boolean {
    const entry = this.parked.get(approvalId);
    if (!entry || entry.resolved) return false;
    this.deps.log.auditHook({
      approvalId,
      agentSessionId: entry.agentSessionId,
      phase: 'abstain_socket_closed',
      detail: `${reason}: ${detail}`,
      pid: entry.hookPid,
    });
    this.finish(entry, 'abandoned', null, reason);
    return true;
  }

  /**
   * The hook's socket closed with no decision on it, and that is all we know.
   *
   * Four different things arrive here identically: the agent cancelled its own parked
   * hook at its cap, the agent died, this Daemon is stopping, or the hook was killed.
   * Only the first means nothing was wrong, so it is worth telling apart — and the age
   * is the only evidence there is (ADR-0004).
   *
   * The known causes mostly get in first: an agent that exits is noticed through its
   * own stream, so `agent_exited` is recorded before its orphaned hook has finished
   * polling, and this call then finds the Approval already resolved.
   */
  abandonOnSocketClose(approvalId: string, detail: string, now = Date.now()): boolean {
    const entry = this.parked.get(approvalId);
    if (!entry || entry.resolved) return false;
    return this.abandon(approvalId, this.inferAbandonReason(entry, now), detail);
  }

  /** Abandons every Approval parking a Session. Used when the Session goes away. */
  abandonFor(sessionId: string, reason: ApprovalAbandonReason, detail: string): void {
    for (const entry of [...this.parked.values()]) {
      if (entry.sessionId === sessionId) this.abandon(entry.id, reason, detail);
    }
  }

  /**
   * Called before the Daemon tears its hook socket down, so that the abandonments
   * which follow are attributed to the shutdown rather than guessed at from their age.
   */
  markShuttingDown(): void {
    this.shuttingDown = true;
  }

  /**
   * When to re-notify about this Approval.
   *
   * The configured schedule is for a park with no horizon: 1 h / 6 h / 24 h is the right
   * shape for something that may outlive all three. Against a window the agent is going
   * to close, every step of it fires after the Approval is already gone, so the schedule
   * is derived from the window instead — while keeping any configured step that still
   * fits inside it, because the Operator asked for that one.
   */
  private scheduleFor(entry: Parked): readonly number[] {
    const cap = entry.cap;
    if (cap === null || entry.expiresAt === null) return this.deps.reminderScheduleMs;
    const inside = this.deps.reminderScheduleMs.filter((ms) => ms < cap);
    const derived = CAPPED_REMINDER_FRACTIONS.map((fraction) => Math.round(cap * fraction));
    return [...new Set([...inside, ...derived])].sort((a, b) => a - b);
  }

  private inferAbandonReason(entry: Parked, now: number): ApprovalAbandonReason {
    if (this.shuttingDown) return 'daemon_shutdown';
    const cap = entry.cap;
    if (cap === null) return 'hook_lost';
    const age = now - entry.requestedAt;
    return age >= cap * PARK_CAP_WINDOW.low && age <= cap * PARK_CAP_WINDOW.high ? 'agent_park_cap' : 'hook_lost';
  }

  /**
   * Re-notification heartbeat, and the optional hard cap. Call on a timer.
   *
   * Reminders are what stop an Approval rotting unseen; the cap exists for
   * Operators who want one and is off by default.
   */
  tick(now = Date.now()): void {
    for (const entry of [...this.parked.values()]) {
      if (entry.resolved) continue;
      const age = now - entry.requestedAt;

      // The Operator's own decision, made in advance by configuring it; off unless they do.
      const cap = this.deps.hardCapMs;
      if (cap !== null && age >= cap) {
        this.deps.logger.warn('Approval hit the configured hard cap; denying', { approval_id: entry.id, age_ms: age });
        entry.respond({
          v: HOOK_IPC_VERSION,
          kind: 'daemon.decision',
          approval_id: entry.id,
          decision: 'deny',
          message: `No decision within ${Math.round(cap / 60_000)} minutes; denied by the configured hard cap.`,
          updated_permissions: [],
          answers: null,
        });
        this.finish(entry, 'deny', null);
        continue;
      }

      const threshold = this.scheduleFor(entry)[entry.remindersSent];
      if (threshold !== undefined && age >= threshold) {
        entry.remindersSent = this.deps.log.bumpApprovalReminder(entry.id);
        this.deps.emit(
          event({
            type: 'approval.reminder',
            session_id: entry.sessionId,
            approval_id: entry.id,
            age_ms: age,
            sequence: entry.remindersSent,
            expires_at: entry.expiresAt,
          }),
        );
      }
    }
  }

  private finish(
    entry: Parked,
    outcome: ApprovalOutcome,
    decidedBy: string | null,
    reason: ApprovalAbandonReason | null = null,
  ): void {
    entry.resolved = true;
    this.parked.delete(entry.id);
    this.deps.log.resolveApproval(entry.id, outcome, decidedBy, reason);
    this.deps.log.append('approval.decided', entry.sessionId, {
      approval_id: entry.id,
      outcome,
      decided_by: decidedBy,
      reason,
    });
    this.deps.emit(
      event({
        type: 'approval.decided',
        session_id: entry.sessionId,
        approval_id: entry.id,
        outcome,
        decided_by: decidedBy,
        reason,
      }),
    );
    this.deps.onResolved(entry.sessionId, entry.id);
    this.deps.logger.info('Approval resolved', { approval_id: entry.id, outcome, decided_by: decidedBy, reason });
  }

  private uniqueId(): string {
    for (let attempt = 0; attempt < 10; attempt++) {
      const id = newApprovalId();
      // Collisions must be checked against the log, not just live entries: the
      // Operator may still be looking at an id from an hour ago.
      if (!this.parked.has(id) && !this.deps.log.getApproval(id)) return id;
    }
    throw new Error('could not allocate a unique Approval id');
  }
}

/** An answer the agent did not offer for this Approval. */
export class DecisionNotOfferedError extends Error {
  readonly key = 'notice.decisionNotOffered';
  readonly params: Record<string, string>;
  constructor(approvalId: string, decision: ApprovalDecision) {
    super(`The agent did not offer "${decision}" for Approval ${approvalId}; it is still pending.`);
    this.name = 'DecisionNotOfferedError';
    this.params = { id: approvalId, decision };
  }
}

function kindOf(request: ParkRequest): ParkKind {
  return request.kind ?? (request.questions ? 'clarification' : 'approval');
}

function summarise(entry: Parked): ApprovalSummary {
  return {
    approval_id: entry.id,
    session_id: entry.sessionId,
    project: entry.project,
    kind: kindOf(entry),
    tool_name: entry.toolName,
    tool_input: entry.toolInput,
    suggestions: entry.suggestions,
    session_scope: entry.sessionScope,
    terminal_prompt: entry.terminalPrompt ?? false,
    questions: entry.questions,
    requested_at: entry.requestedAt,
    expires_at: entry.expiresAt,
    reminders_sent: entry.remindersSent,
  };
}
