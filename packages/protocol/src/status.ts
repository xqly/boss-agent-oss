import { endsSession, sessionRuntimeState, type ApprovalSummary, type ParkKind, type SessionState, type SessionSummary } from './session.js';

/**
 * What a Session is doing, in one place, for every surface that shows it.
 *
 * `state` is the Session's own, with attention layered on top: an unread completed
 * result reported by the Hub is Parked, as is any pending Approval. A prompt queued
 * behind the Park does not unblock it. `detail` says why a Settled or exited Session
 * stopped where it did. `stale` says the Node is not connected, so all of this is
 * what was last known rather than what is.
 *
 * Nothing here is new information: it reads `SessionSummary` and the Approvals, so
 * a Hub and a Connector that call it cannot disagree.
 */
export interface SessionStatus {
  state: SessionState;
  detail: SessionDetail | null;
  /** What kind of answer each pending Approval wants, in the order they were asked. */
  waiting_on: ParkKind[];
  stale: boolean;
  recovery?: SessionSummary['recovery'];
}

/**
 * - `failed` — the last Turn ended in an error the agent reported.
 * - `interrupted` — the Operator stopped the last Turn.
 * - `crashed` — the agent process died since the last Turn. Still continuable.
 * - `killed` — the Operator ended it.
 * - `ended` — a Terminal-origin Session said it was over.
 * - `vanished` — a Terminal-origin Session's agent process is gone without a word.
 */
export type SessionDetail = 'failed' | 'interrupted' | 'crashed' | 'killed' | 'ended' | 'vanished';

export interface DescribeContext {
  /** Whether the Session's Node is connected. A Daemon describing its own says true. */
  online: boolean;
  /** The pending Approvals; those of other Sessions are ignored. */
  approvals?: readonly Pick<ApprovalSummary, 'approval_id' | 'session_id' | 'kind' | 'requested_at'>[];
}

export function describeSession(session: SessionSummary, context: DescribeContext): SessionStatus {
  const pending = (context.approvals ?? [])
    .filter((approval) => approval.session_id === session.session_id)
    .sort((a, b) => a.requested_at - b.requested_at);
  const parked = session.parked_on.length > 0 || pending.length > 0;
  const runtime = sessionRuntimeState(session);
  const state: SessionState = parked || (runtime === 'settled' && !!session.unread_result) ? 'parked' : runtime;
  return {
    state,
    ...(session.recovery ? { recovery: session.recovery } : {}),
    detail: detailOf(parked ? 'parked' : runtime, session),
    waiting_on: pending.map((approval) => approval.kind),
    stale: !context.online,
  };
}

function detailOf(state: SessionState, session: SessionSummary): SessionDetail | null {
  if (session.recovery) return null;
  const exit = session.exit ?? null;
  if (state === 'exited') return exit && endsSession(exit.reason) ? exit.reason : null;
  if (state !== 'settled') return null;
  const turn = session.last_turn ?? null;
  // A crash outranks the Turn it cut short, which the agent also reports as failed;
  // a Turn completed after the crash, by continuing the task, outranks the crash.
  if (exit?.reason === 'crashed' && (!turn || exit.at >= turn.at)) return 'crashed';
  if (turn?.outcome === 'failed') return 'failed';
  if (turn?.outcome === 'interrupted') return 'interrupted';
  return null;
}

/** How many Sessions are in each state, and how many of those carry each detail. */
export interface StatusCounts {
  total: number;
  states: Partial<Record<SessionState, number>>;
  details: Partial<Record<SessionDetail, number>>;
  /** Sessions whose Node is offline, counted in their last known state as well. */
  stale: number;
}

export function countStatuses(statuses: Iterable<SessionStatus>): StatusCounts {
  const counts: StatusCounts = { total: 0, states: {}, details: {}, stale: 0 };
  for (const status of statuses) {
    counts.total += 1;
    counts.states[status.state] = (counts.states[status.state] ?? 0) + 1;
    if (status.detail) counts.details[status.detail] = (counts.details[status.detail] ?? 0) + 1;
    if (status.stale) counts.stale += 1;
  }
  return counts;
}
