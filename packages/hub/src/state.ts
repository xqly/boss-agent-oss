import {
  LAST_TURN_TEXT_MAX,
  RECENTLY_EXITED_MAX,
  RECENTLY_EXITED_MS,
  countStatuses,
  describeSession,
  endsSession,
  isSideChat,
  turnOutcomeOf,
  turnCompletion,
  type ApprovalOutcome,
  type ApprovalSummary,
  type ControlEvent,
  type SessionOrigin,
  type SessionStatus,
  type SessionSummary,
  type StatusCounts,
} from '@boss/protocol';

/**
 * The Hub's picture of every Node: which Sessions exist and what is waiting on the
 * Operator.
 *
 * A picture, not a record. It is built from the events that pass through and thrown
 * away wholesale whenever a Node reconnects and answers `inventory.query` — the Node
 * is the authority, and anything the Hub missed while the Node was away is corrected
 * by replacing rather than by reconciling.
 *
 * Every key is `(node, id)`: an Approval id is 40 random bits and unique only on the
 * Node that issued it.
 */

export interface HubApproval extends ApprovalSummary {
  node: string;
  /** From the Session it belongs to. Null when the Hub never saw that Session. */
  origin: SessionOrigin | null;
  /**
   * The Node is not connected, so this may already be resolved there. Its Daemon keeps
   * the Approval parked while the link is down, so it stays listed — but it cannot be
   * answered until the Node is back.
   */
  stale: boolean;
}

/**
 * A Session as the Hub shows it: the Node's own summary, its Node, and its status read
 * through `describeSession` — so `state` is Parked for pending Approvals or unread results,
 * `detail` says why it stopped where it did, and `stale` that its Node is away and all
 * of this is what was last known.
 */
export interface HubSession extends SessionSummary, Omit<SessionStatus, 'state'> {
  node: string;
}

export interface SessionFilter {
  /** Include the Sessions that ended in the last day. Off unless asked for. */
  includeExited?: boolean;
  now?: number;
}

export interface Resolution {
  outcome: ApprovalOutcome;
  decided_by: string | null;
  at: number;
}

interface NodePicture {
  online: boolean;
  sessions: Map<string, SessionSummary>;
  approvals: Map<string, ApprovalSummary>;
  /** Recently resolved Approvals, so a late answer can be told it lost. Bounded. */
  resolved: Map<string, Resolution>;
}

/** How many resolutions to remember per Node. A late click is seconds late, not days. */
const RESOLVED_MEMORY = 500;

/** The same cut the Daemon makes, so a live update and an inventory agree. */
function clip(text: string | null): string | null {
  const trimmed = text?.trim() ?? '';
  if (trimmed === '') return null;
  return trimmed.length > LAST_TURN_TEXT_MAX ? `${trimmed.slice(0, LAST_TURN_TEXT_MAX - 1)}…` : trimmed;
}

export class HubState {
  private readonly nodes = new Map<string, NodePicture>();

  constructor(private readonly hasRead: (node: string, sessionId: string, resultId: string) => boolean = () => false) {}

  /** Replaces a Node's picture from its own inventory, and marks it online. */
  replace(node: string, inventory: { sessions: SessionSummary[]; approvals: ApprovalSummary[] }): void {
    const picture = this.picture(node);
    picture.online = true;
    // A Daemon older than `last_turn` leaves it out; null says the same thing plainly.
    picture.sessions = new Map(inventory.sessions.map((s) => [s.session_id, { ...s, last_turn: s.last_turn ?? null }]));
    picture.approvals = new Map(inventory.approvals.map((a) => [a.approval_id, { ...a }]));
  }

  setOnline(node: string, online: boolean): void {
    this.picture(node).online = online;
  }

  isOnline(node: string): boolean {
    return this.nodes.get(node)?.online ?? false;
  }

  /** A Node was removed from the Hub. */
  forget(node: string): void {
    this.nodes.delete(node);
  }

  apply(node: string, e: ControlEvent): void {
    const picture = this.picture(node);
    // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- Query responses and notices do not change the live session picture.
    switch (e.type) {
      case 'session.created': {
        const existing = picture.sessions.get(e.session_id);
        picture.sessions.set(e.session_id, {
          session_id: e.session_id,
          debug_id: e.debug_id ?? existing?.debug_id,
          project: e.project,
          origin: e.origin,
          cwd: e.cwd,
          // A resumed task is a finished one taking another Turn: it has no process yet,
          // and its first Turn is on the way. A terminal Session says what state it starts
          // in, and one that ended and was picked up again starts afresh.
          state: existing && existing.state !== 'exited' ? existing.state : (e.state ?? (e.resumed ? 'settled' : 'working')),
          // Registration starts no agent. Existing live residency is retained;
          // a later driven Turn is what makes a newly created Session warm.
          residency: existing?.state !== 'exited' ? (existing?.residency ?? 'cold') : 'cold',
          agent_session_id: e.agent_session_id,
          created_at: existing?.created_at ?? e.created_at ?? e.ts,
          last_activity_at: e.ts,
          parked_on: existing?.parked_on ?? [],
          last_turn: e.last_turn ?? existing?.last_turn ?? null,
          ...(existing?.background ? { background: existing.background } : {}),
          agent: e.agent ?? existing?.agent ?? null,
          mode: e.mode ?? existing?.mode ?? null,
          title: e.title ?? existing?.title ?? null,
          model: e.model ?? existing?.model ?? null,
          settings_revision: e.settings_revision ?? existing?.settings_revision ?? 0,
          configured_model: e.configured_model ?? existing?.configured_model ?? null,
          reasoning_effort: e.reasoning_effort ?? existing?.reasoning_effort ?? null,
          work_mode: e.work_mode ?? existing?.work_mode ?? null,
          repository: e.repository ?? existing?.repository ?? null,
          exit: e.exit ?? existing?.exit ?? null,
          archived_at: e.archived_at ?? null,
          archive_reason: e.archive_reason ?? (e.archived_at != null ? 'manual' : null),
          ...(e.controls ? { controls: e.controls } : {}),
          // Who runs its next Turn (ADR-0025); an older Node's announcement keeps the last said.
          ...(e.execution ?? existing?.execution ? { execution: e.execution ?? existing?.execution } : {}),
          ...(e.side_of ?? existing?.side_of ? { side_of: e.side_of ?? existing?.side_of } : {}),
        });
        return;
      }
      case 'session.settings.result':
      case 'session.settings.updated': {
        const previous = picture.sessions.get(e.session_id);
        if (!previous || (previous.settings_revision ?? 0) <= e.settings.revision) picture.sessions.set(e.session_id, { ...e.settings.session, parked_on: [...e.settings.session.parked_on] });
        return;
      }
      case 'session.recovery':
      case 'session.archived':
      case 'session.unarchived':
        picture.sessions.set(e.session_id, { ...e.session, parked_on: [...e.session.parked_on] });
        return;
      case 'plan.ready':
      case 'plan.updated': {
        if (e.session) picture.sessions.set(e.session_id, { ...e.session, parked_on: [...e.session.parked_on] });
        const session = picture.sessions.get(e.session_id);
        if (session) session.plan_confirmation = e.plan;
        return;
      }
      case 'plan.resolved': {
        if (e.session) picture.sessions.set(e.session_id, { ...e.session, parked_on: [...e.session.parked_on] });
        const session = picture.sessions.get(e.session_id);
        if (session?.plan_confirmation?.plan_id === e.plan_id) session.plan_confirmation = null;
        return;
      }
      case 'session.titled': {
        // A name, not activity: the task has not done anything by being titled.
        const session = picture.sessions.get(e.session_id);
        if (session) session.title = e.title;
        return;
      }
      case 'session.model': {
        // Nor is saying which model runs it.
        const session = picture.sessions.get(e.session_id);
        if (session) session.model = e.model;
        return;
      }
      case 'session.background': {
        const session = picture.sessions.get(e.session_id);
        if (session && (!session.background || session.background.observed_at <= e.background.observed_at)) session.background = e.background;
        return;
      }
      case 'session.controls': {
        const session = picture.sessions.get(e.session_id);
        if (session) {
          session.controls = { ...e.controls };
          if (e.input_control) session.input_control = { ...e.input_control };
          if (e.execution) session.execution = e.execution;
        }
        return;
      }
      case 'turn.started':
        this.touch(picture, e.session_id, e.ts, (s) => {
          s.plan_confirmation = null;
          if (e.settings_revision !== undefined) s.settings_revision = e.settings_revision;
          if (e.configured_model !== undefined && e.configured_model !== s.configured_model) { s.configured_model = e.configured_model; s.model = null; }
          if (e.reasoning_effort !== undefined) s.reasoning_effort = e.reasoning_effort;
          if (e.mode !== undefined) s.mode = e.mode;
          if (e.work_mode !== undefined) s.work_mode = e.work_mode;
          s.state = s.parked_on.length > 0 ? 'parked' : 'working';
          s.archived_at = null;
          s.archive_reason = null;
          // A Turn seen in a terminal starts no process of ours.
          if (!e.observed) s.residency = 'warm';
        });
        return;
      // Streamed text is activity on the Node too, so a list from here says what a reload would.
      case 'turn.activity':
      case 'turn.output':
      case 'turn.delta':
        this.touch(picture, e.session_id, e.ts);
        return;
      case 'turn.completed':
      case 'session.settled':
        this.touch(picture, e.session_id, e.ts, (s) => {
          if (s.parked_on.length === 0) s.state = e.type === 'turn.completed' && (e.pending_turns ?? 0) > 0 ? 'working' : 'settled';
          const completed = turnCompletion(e, s.origin);
          if (completed) s.last_turn = {
            ...(e.result_id ? { result_id: e.result_id } : {}),
            at: e.ts, outcome: turnOutcomeOf(completed), text: clip(completed.result),
            duration_ms: completed.duration_ms, cost_usd: completed.cost_usd,
          };
        });
        return;
      case 'session.exited': {
        const exit = { reason: e.reason, detail: e.detail, at: e.ts };
        if (endsSession(e.reason)) {
          // Over, and kept for a day so the Operator can see what ended and how.
          this.touch(picture, e.session_id, e.ts, (s) => {
            s.state = 'exited';
            s.residency = 'cold';
            delete s.desk_build;
            s.parked_on = [];
            s.controls = { ...s.controls, interrupt: false, kill: false };
            s.exit = exit;
          });
          this.prune(picture, e.ts);
        } else {
          // Cold, not gone: evicted, crashed, done or shut down, the next Turn resumes it.
          this.touch(picture, e.session_id, e.ts, (s) => {
            s.state = 'settled';
            s.residency = 'cold';
            // Its next process runs on the Desk's own code.
            delete s.desk_build;
            s.exit = exit;
          });
        }
        return;
      }
      case 'approval.requested': {
        picture.approvals.set(e.approval_id, {
          approval_id: e.approval_id,
          session_id: e.session_id,
          project: e.project,
          kind: e.kind,
          tool_name: e.tool_name,
          tool_input: e.tool_input,
          suggestions: e.suggestions,
          ...(e.session_scope === undefined ? {} : { session_scope: e.session_scope }),
          ...(e.terminal_prompt === undefined ? {} : { terminal_prompt: e.terminal_prompt }),
          questions: e.questions,
          requested_at: e.ts,
          expires_at: e.expires_at,
          reminders_sent: 0,
        });
        picture.resolved.delete(e.approval_id);
        this.touch(picture, e.session_id, e.ts, (s) => {
          if (!s.parked_on.includes(e.approval_id)) s.parked_on.push(e.approval_id);
          s.state = 'parked';
          s.archived_at = null;
          s.archive_reason = null;
        });
        return;
      }
      case 'approval.reminder': {
        const approval = picture.approvals.get(e.approval_id);
        if (approval) {
          approval.reminders_sent = Math.max(approval.reminders_sent, e.sequence);
          approval.expires_at = e.expires_at;
        }
        return;
      }
      case 'approval.decided': {
        picture.approvals.delete(e.approval_id);
        picture.resolved.set(e.approval_id, { outcome: e.outcome, decided_by: e.decided_by, at: e.ts });
        if (picture.resolved.size > RESOLVED_MEMORY) {
          picture.resolved.delete(picture.resolved.keys().next().value as string);
        }
        this.touch(picture, e.session_id, e.ts, (s) => {
          s.parked_on = s.parked_on.filter((id) => id !== e.approval_id);
          if (s.parked_on.length === 0 && s.state === 'parked') s.state = 'working';
        });
        return;
      }
      default:
        return;
    }
  }

  approvals(node?: string): HubApproval[] {
    const out: HubApproval[] = [];
    for (const [name, picture] of this.selected(node)) {
      for (const approval of picture.approvals.values()) out.push(this.decorate(name, picture, approval));
    }
    return out.sort((a, b) => a.requested_at - b.requested_at);
  }

  approval(node: string, approvalId: string): HubApproval | null {
    const picture = this.nodes.get(node);
    const approval = picture?.approvals.get(approvalId);
    return picture && approval ? this.decorate(node, picture, approval) : null;
  }

  /** How an Approval ended, if it ended recently enough to be remembered. */
  resolution(node: string, approvalId: string): Resolution | null {
    return this.nodes.get(node)?.resolved.get(approvalId) ?? null;
  }

  sessions(node?: string, filter: SessionFilter = {}): HubSession[] {
    const now = filter.now ?? Date.now();
    const out: HubSession[] = [];
    for (const [name, picture] of this.selected(node)) {
      this.prune(picture, now);
      for (const session of picture.sessions.values()) {
        if (session.state === 'exited' && !filter.includeExited) continue;
        const described = this.describe(name, picture, session);
        if (described.archived_at != null && (described.state === 'settled' || described.state === 'exited')) continue;
        out.push(described);
      }
    }
    return out.sort((a, b) => b.last_activity_at - a.last_activity_at);
  }

  session(node: string, sessionId: string): HubSession | null {
    const picture = this.nodes.get(node);
    const session = picture?.sessions.get(sessionId);
    return picture && session ? this.describe(node, picture, session) : null;
  }

  /** The Node's own summary of a Session, without what the Hub reads into it: `describeSummary` takes it back. */
  summary(node: string, sessionId: string): SessionSummary | null {
    return this.nodes.get(node)?.sessions.get(sessionId) ?? null;
  }

  /**
   * How many of a Node's tasks are in each state; ended ones count for a day. A side chat
   * is not a task of its own (ADR-0027).
   */
  counts(node: string, now = Date.now()): StatusCounts {
    return countStatuses(this.sessions(node, { includeExited: true, now }).filter((session) => !isSideChat(session)));
  }

  pendingCount(node: string): number {
    return this.nodes.get(node)?.approvals.size ?? 0;
  }

  private describe(node: string, picture: NodePicture, session: SessionSummary): HubSession {
    const resultId = session.last_turn?.result_id;
    const unread = session.state === 'settled' && session.archived_at == null && !session.recovery
      && resultId && !this.hasRead(node, session.session_id, resultId) ? resultId : null;
    const summary = { ...session, runtime_state: session.state, unread_result: unread };
    const status = describeSession(summary, { online: picture.online, approvals: [...picture.approvals.values()] });
    return { ...summary, parked_on: [...session.parked_on], node, ...status };
  }

  /** History uses the same attention state as the live list, without marking it read. */
  describeSummary(node: string, session: SessionSummary): HubSession {
    return this.describe(node, this.picture(node), session);
  }

  /**
   * Forgets ended Sessions once they are a day old, and all but the most recent
   * `RECENTLY_EXITED_MAX` of them, as the Node itself does when asked.
   */
  private prune(picture: NodePicture, now: number): void {
    const exited = [...picture.sessions.values()]
      .filter((session) => session.state === 'exited' && session.archived_at == null)
      .sort((a, b) => (b.exit?.at ?? b.last_activity_at) - (a.exit?.at ?? a.last_activity_at));
    exited.forEach((session, index) => {
      const at = session.exit?.at ?? session.last_activity_at;
      if (index >= RECENTLY_EXITED_MAX || now - at > RECENTLY_EXITED_MS) picture.sessions.delete(session.session_id);
    });
  }

  private decorate(node: string, picture: NodePicture, approval: ApprovalSummary): HubApproval {
    return {
      ...approval,
      node,
      origin: picture.sessions.get(approval.session_id)?.origin ?? null,
      stale: !picture.online,
    };
  }

  private *selected(node?: string): Iterable<[string, NodePicture]> {
    if (node === undefined) {
      yield* this.nodes;
      return;
    }
    const picture = this.nodes.get(node);
    if (picture) yield [node, picture];
  }

  private touch(picture: NodePicture, sessionId: string, at: number, change?: (s: SessionSummary) => void): void {
    const session = picture.sessions.get(sessionId);
    if (!session) return;
    session.last_activity_at = Math.max(session.last_activity_at, at);
    change?.(session);
  }

  private picture(node: string): NodePicture {
    let picture = this.nodes.get(node);
    if (!picture) {
      picture = { online: false, sessions: new Map(), approvals: new Map(), resolved: new Map() };
      this.nodes.set(node, picture);
    }
    return picture;
  }
}
