import type { ApprovalDecision, ClarificationQuestion, ParkKind, PermissionSuggestion } from './session.js';

/**
 * The Daemon ↔ hook channel, NDJSON over a Unix domain socket.
 *
 * Two things are deliberately true of these frames:
 *
 * 1. **They are already normalised.** The hook is the only component that knows
 *    the agent's own hook JSON schema; it translates into this vocabulary on the
 *    way in and back out on the way out. So the Daemon never handles an
 *    agent-shaped payload, and a second agent needs a second hook rather than a
 *    change here.
 * 2. **Socket EOF is load-bearing.** The hook blocks on this socket for as long
 *    as the Approval is parked, which may be hours (ADR-0004). If the Daemon
 *    dies, the read returns EOF and the hook abstains cleanly; if the hook dies,
 *    the Daemon's socket closes and the Approval is marked `abandoned`. Neither
 *    side needs a timeout, and neither needs a liveness ping.
 */
export const HOOK_IPC_VERSION = 1;

/** The literal sentinel that marks a hook installation as ours (ARCHITECTURE §4.8). */
export const OWNER_SENTINEL = 'boss';

export interface HookFrameBase {
  v: typeof HOOK_IPC_VERSION;
  /** `--owner=` value, so the Daemon can reject hooks it did not install. */
  owner: string;
  /**
   * The hook process, and the process that spawned it: the agent itself, or a shell
   * the agent ran the hook through. The Daemon reads the rest of the chain while the
   * hook is still waiting on it, because a shell parent is gone once the hook is.
   */
  pid: number;
  ppid: number;
  /**
   * Which agent installed this hook (`--agent=`): `claude` or `codex`. Absent from a
   * hook installed before the flag, whose agent the Daemon then does not assume.
   */
  agent?: string;
  /**
   * True when the agent's install reports each Turn (`--turns`): it fires a
   * `hook.turn.started` on every prompt and a `hook.session.settled` at every rest. Only
   * then is a Session that has just started known to be at rest rather than working.
   */
  turns?: boolean;
  /**
   * The agent's permission mode, in its own words, when the hook payload names one.
   * Recorded so a terminal conversation the Runtime later resumes keeps the terminal's
   * mode (ADR-0025). Absent from older hooks and from agents that do not report it.
   */
  permission_mode?: string;
}

/**
 * A Session has hit a permission decision and the agent process is now blocked
 * on this socket.
 */
export interface HookApprovalRequestFrame extends HookFrameBase {
  plan?: { text: string };
  kind: 'hook.approval.request';
  /** The agent's own session id, which is how the Daemon finds the Session. */
  agent_session_id: string;
  cwd: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  suggestions: PermissionSuggestion[];
  /**
   * Opaque agent-supplied grouping id for the request this tool call belongs to.
   * The agent gives us no tool-call id on this event (ARCHITECTURE §4.3), so this plus
   * the tool input is the correlation key.
   */
  correlation_id: string | null;
  transcript_path: string | null;
  /**
   * The agent's own questions, when this is a Clarification rather than a permission
   * decision. Normalised by the hook, which is the only component that knows how a
   * particular agent expresses one.
   */
  questions: ClarificationQuestion[] | null;
  /**
   * What kind of request this is. Absent from hooks older than Elicitation support,
   * which only ever sent the other two — told apart by whether there are questions.
   */
  park_kind?: ParkKind;
  /**
   * Whether the agent offered a session-scoped permission the hook knows how to apply,
   * so "Allow for session" may be put to the Operator. Absent from older hooks, which
   * degraded an unsupported one to a one-shot allow instead.
   */
  session_scope?: boolean;
}

/** A Terminal-origin Session has come to rest. Fire-and-forget: no reply. */
export interface HookSettledFrame extends HookFrameBase {
  kind: 'hook.session.settled';
  agent_session_id: string;
  cwd: string;
  transcript_path: string | null;
  /** The agent's opaque Turn id, when supplied, to deduplicate native observations. */
  agent_turn_id?: string | null;
  /**
   * The agent's last message of the Turn, as its own hook payload gives it. Preferred
   * over the transcript: the hook fires before the agent has written that message to
   * the transcript, so a read there finds an earlier one. Absent from hooks older
   * than this field, and null when the agent did not give it.
   */
  last_message?: string | null;
  /** True when the Turn came to rest because it failed, as the agent reported it. */
  failed?: boolean;
  /** The agent still has background work or a scheduled wakeup that needs its process. */
  background_work?: boolean;
  background?: import('./session.js').SessionBackground;
}

/**
 * A Terminal-origin Session has just started. Fire-and-forget: no reply.
 *
 * Without this the Daemon only learns a Session exists when it first needs
 * permission or first comes to rest, so a long opening Turn is invisible — the
 * Operator sees nothing until something is already waiting on them. Announcing at
 * the start is what makes the feed a feed rather than an alert channel.
 */
export interface HookSessionStartedFrame extends HookFrameBase {
  kind: 'hook.session.started';
  agent_session_id: string;
  cwd: string;
  transcript_path: string | null;
  /** The agent's own account of why it started: `startup`, `resume`, `clear`… */
  source: string | null;
  /** The model the agent reports when the Session starts. */
  model?: string | null;
}

/** Structured display and tool progress for an owned interactive Session. */
export interface HookProgressFrame extends HookFrameBase {
  kind: 'hook.progress';
  agent_session_id: string;
  cwd: string;
  transcript_path: string | null;
  agent_turn_id: string | null;
  progress:
    | { type: 'text'; message_id: string; index: number; final: boolean; text: string }
    /** `launched`: the background work this call started, which the registry lists later (ADR-0031). */
    | { type: 'tool_completed'; tool_use_id: string; launched?: import('./session.js').BackgroundLaunched }
    | { type: 'tool'; tool_name: string; tool_use_id: string | null; input: Record<string, unknown> }
    | { type: 'task'; task_id: string; state: 'started' | 'stopped'; background?: import('./session.js').SessionBackground };
}

/**
 * The Operator has given a Terminal-origin Session a prompt, so a Turn is under way.
 * Fire-and-forget: no reply. Native prompt text is recovered separately from the
 * registered Session's transcript rather than carried by this lifecycle signal.
 */
export interface HookTurnStartedFrame extends HookFrameBase {
  kind: 'hook.turn.started';
  agent_session_id: string;
  cwd: string;
  transcript_path: string | null;
  /** The same opaque id the agent gives its completion signal, when available. */
  agent_turn_id?: string | null;
  /** Owned terminals confirm the submitted input. Native observation omits it. */
  input?: string;
}

/** A Terminal-origin Session has gone away. Fire-and-forget: no reply. */
export interface HookSessionEndedFrame extends HookFrameBase {
  kind: 'hook.session.ended';
  agent_session_id: string;
  cwd: string;
  transcript_path: string | null;
  /** `clear`, `logout`, `prompt_input_exit`, `other`… agent-supplied, unmapped. */
  reason: string | null;
}

/**
 * The hook's own account of what happened to it.
 *
 * Mandatory, not diagnostic garnish: a dying permission hook leaves *no trace*
 * in the agent's transcript, and the agent's own debug output cannot tell a
 * crash from a successful non-JSON response (ARCHITECTURE §4.6). This frame plus the
 * hook's local audit log are the only records that the hook ran at all.
 */
export interface HookAuditFrame extends HookFrameBase {
  kind: 'hook.audit';
  agent_session_id: string | null;
  phase: HookAuditPhase;
  detail: string | null;
  at: number;
}

export type HookAuditPhase =
  | 'stdin_received'
  | 'stdin_unparseable'
  | 'event_ignored'
  | 'socket_connected'
  | 'socket_unavailable'
  | 'parked'
  | 'decision_received'
  | 'decision_emitted'
  /** The result of a lifecycle report, including failed or missing acknowledgements. */
  | 'report_completed'
  | 'abstain_socket_closed'
  | 'abstain_orphaned'
  | 'abstain_internal_error'
  /** Nobody answered in a way the agent can be told; it decides for itself (ADR-0011). */
  | 'abstain_handed_back';

export type HookFrame =
  | HookApprovalRequestFrame
  | HookSettledFrame
  | HookSessionStartedFrame
  | HookTurnStartedFrame
  | HookSessionEndedFrame
  | HookProgressFrame
  | HookAuditFrame;

/** The Operator's answer, in Control Protocol vocabulary. */
export interface DaemonDecisionFrame {
  mode?: string;
  v: typeof HOOK_IPC_VERSION;
  kind: 'daemon.decision';
  approval_id: string;
  decision: ApprovalDecision;
  /** Reason to hand the agent on a deny. */
  message: string | null;
  /**
   * Candidate permission updates for an `allow_session`: the suggestions the
   * agent itself offered, passed back verbatim.
   *
   * The hook chooses among them, because the hook is the only component that
   * knows what their fields mean. If none is suitable it hands the request back
   * rather than invent a rule or quietly allow once instead — it only says
   * `session_scope` when there is one, so this is version skew, not a normal path.
   */
  updated_permissions: PermissionSuggestion[];
  /**
   * The Operator's answer to a Clarification: chosen labels, one array per question.
   * Only meaningful when `decision` is `answer`.
   */
  answers: string[][] | null;
}

/** Acknowledges a frame that expects no decision, and reports the assigned id. */
export interface DaemonAckFrame {
  v: typeof HOOK_IPC_VERSION;
  kind: 'daemon.ack';
  approval_id: string | null;
}

/**
 * The Daemon refuses to park this request — unknown owner, unparseable frame,
 * shutting down. The hook abstains, which lets the agent fall back to whatever
 * approval surface it has (ADR-0004).
 */
export interface DaemonErrorFrame {
  v: typeof HOOK_IPC_VERSION;
  kind: 'daemon.error';
  reason: string;
}

/**
 * The Daemon gives the request back to the agent unanswered: the Operator cancelled it
 * without deciding. The hook abstains, exactly as it does on `daemon.error`, and the
 * agent does what it does with a request nobody answered — deny when headless, its own
 * prompt in a terminal (ADR-0011). The Daemon closes the socket straight after, so a
 * hook that predates this frame abstains on the EOF instead.
 */
export interface DaemonHandBackFrame {
  v: typeof HOOK_IPC_VERSION;
  kind: 'daemon.hand_back';
  reason: string;
}

export type DaemonFrame = DaemonDecisionFrame | DaemonAckFrame | DaemonErrorFrame | DaemonHandBackFrame;

export function isHookFrame(value: unknown): value is HookFrame {
  if (typeof value !== 'object' || value === null) return false;
  const frame = value as Partial<HookFrame>;
  return (
    frame.v === HOOK_IPC_VERSION &&
    (frame.kind === 'hook.approval.request' ||
      frame.kind === 'hook.session.settled' ||
      frame.kind === 'hook.session.started' ||
      frame.kind === 'hook.turn.started' ||
      frame.kind === 'hook.session.ended' ||
      frame.kind === 'hook.progress' ||
      frame.kind === 'hook.audit')
  );
}

export function isDaemonFrame(value: unknown): value is DaemonFrame {
  if (typeof value !== 'object' || value === null) return false;
  const frame = value as Partial<DaemonFrame>;
  return (
    frame.v === HOOK_IPC_VERSION &&
    (frame.kind === 'daemon.decision' ||
      frame.kind === 'daemon.ack' ||
      frame.kind === 'daemon.error' ||
      frame.kind === 'daemon.hand_back')
  );
}
