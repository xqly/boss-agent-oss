import type { FileOperation, FileResult } from './files.js';
import type { AttachmentChunk, AttachmentResult } from './attachments.js';
import type { LogsQuery, LogsResult } from './service-log.js';
import type { ExecResult } from './exec.js';
import type { UpdateProgress } from './deployment.js';
import type { PullRequestLookupError, PullRequestRef } from './pull-requests.js';
import type {
  ApprovalAbandonReason,
  AgentMode,
  ApprovalDecision,
  ApprovalOutcome,
  ApprovalSummary,
  ClarificationQuestion,
  DirectoryListing,
  HistoryEntry,
  LastTurn,
  ParkKind,
  PermissionSuggestion,
  ProjectSummary,
  SessionExitReason,
  SessionExit,
  SessionOrigin,
  SessionState,
  SessionArchiveFilter,
  SessionArchiveReason,
  SessionSummary,
  SessionControls,
  TurnActivity,
  TurnOutcome,
} from './session.js';
import type { NodeReport } from './node-report.js';
import type { AgentOptions, PromptOptions, SessionOptions } from './agent-options.js';
import type { SessionSettingsPatch, SessionSettingsSnapshot } from './session-settings.js';
import type { ShellDetachReason, ShellError, ShellStatus, ShellSummary } from './shells.js';
import { SHELL_COMMAND_TYPES, SHELL_VIEWER_EVENT_TYPES } from './shells.js';

export interface SessionSettingsQueryCommand extends ControlBase {
  type: 'session.settings.query';
  operation_id?: string;
  session_id: string;
  request_id: string;
}

export interface SessionSettingsUpdateCommand extends ControlBase {
  type: 'session.settings.update';
  operation_id?: string;
  session_id: string;
  request_id: string;
  command_id: string;
  expected_revision: number;
  changes: SessionSettingsPatch;
  interrupt_turn_id?: string;
}

export interface SessionSettingsEvent extends ControlBase {
  type: 'session.settings.result' | 'session.settings.updated';
  session_id: string;
  request_id: string;
  settings: SessionSettingsSnapshot;
}

/**
 * Every Control Protocol message carries `ts` (epoch milliseconds, Daemon
 * clock) and every *session-scoped* message carries `session_id` — including
 * `session.create`, whose id is allocated by the caller. That is what makes
 * "one Thread per Session" a later Connector change rather than a protocol
 * change (ADR-0001). Messages that are not about a Session at all correlate on
 * `request_id` instead.
 */
export interface ControlBase {
  /** Diagnostic metadata supplied by the execution owner, never a routing identity. */
  debug_id?: string;
  ts: number;
  command_id?: string;
  delivery?: { source: string; seq: number };
  /** Added by a fleet upstream for display; never an authorization identity. */
  source?: string;
}

export interface PlanChangedEvent extends ControlBase {
  type: 'plan.ready' | 'plan.updated';
  /** Actual runtime state, including a backing request's park or release. */
  session?: SessionSummary;
  session_id: string;
  plan: import('./plan.js').PlanConfirmation;
  /** Present on readiness; other updates need only the compact snapshot. */
  plan_text?: string;
}

export interface PlanResolvedEvent extends ControlBase {
  type: 'plan.resolved';
  session?: SessionSummary;
  session_id: string;
  plan_id: string;
  outcome: import('./plan.js').PlanOutcome;
  decided_by: string | null;
  request_id?: string;
}

export interface PlanRespondCommand extends ControlBase {
  skill?: import('./skills.js').SkillSelection;
  type: 'plan.respond';
  session_id: string;
  plan_id: string;
  action: import('./plan.js').PlanAction;
  text?: string;
  decided_by: string;
  request_id: string;
}

/* ── Events: Daemon → upstream ─────────────────────────────────────────── */

export interface SessionCreatedEvent extends ControlBase {
  type: 'session.created';
  settings_revision?: number;
  session_id: string;
  project: string;
  origin: SessionOrigin;
  cwd: string;
  agent_session_id: string | null;
  /** True when the Daemon adopted a Session it did not create. */
  observed: boolean;
  /** Registration can precede publication, without changing the Session's identity. */
  created_at?: number;
  last_turn?: LastTurn | null;
  exit?: SessionExit | null;
  /**
   * True when this is a finished task brought back by a new prompt, rather than a new
   * one: same id, same transcript, the agent resumed. Absent means false.
   */
  resumed?: boolean;
  /**
   * The agent it runs on, null for a Terminal-origin Session, and the agent's mode it
   * was started in, null for the agent's own default.
   */
  agent?: string | null;
  mode?: AgentMode | null;
  configured_model?: string | null;
  reasoning_effort?: string | null;
  work_mode?: string | null;
  /** The agent's own Title for it, when it already has one. Absent from an older Daemon. */
  title?: string | null;
  /** The model its agent last said it runs on, when it has said. Absent from an older Daemon. */
  model?: string | null;
  /** The Repository its working directory is a checkout of. Absent from an older Daemon. */
  repository?: string | null;
  /**
   * The state it starts in: a terminal Session seen at its
   * launch is `settled`, at rest until its first prompt, and one first seen mid-Turn is
   * `working`. A task Boss Agent creates without a first prompt is `settled` too: nothing is
   * starting for it until that prompt. A task created with a prompt is `working`,
   * including while its agent starts. Older Daemons may omit it; readers default a
   * new task to `working` and a resumed one to `settled`.
   */
  state?: SessionState;
  controls?: SessionControls;
  /** Who runs its next Turn (ADR-0025). Absent from older Nodes and for most Daemon-origin Sessions. */
  execution?: SessionSummary['execution'];
  archived_at?: number | null;
  archive_reason?: SessionArchiveReason | null;
  /** For a side chat, the Session it was forked from (ADR-0027). Absent for any other. */
  side_of?: string | null;
}

/** Work was archived explicitly or as an empty registration. Also covers historical Sessions. */
export interface SessionArchivedEvent extends ControlBase {
  type: 'session.archived';
  session_id: string;
  session: SessionSummary;
  request_id: string | null;
}

/** Work was reopened by the Operator or by a new Turn or pending request. */
export interface SessionUnarchivedEvent extends ControlBase {
  type: 'session.unarchived';
  session_id: string;
  session: SessionSummary;
  request_id: string | null;
}

/**
 * The agent has named the Session, or renamed it. Carries `project` so that a surface
 * which never saw the Session created can still label it.
 */
export interface SessionTitledEvent extends ControlBase {
  type: 'session.titled';
  session_id: string;
  project: string;
  title: string;
}

/** The agent has said which model runs the Session, or that it now runs on another. */
export interface SessionModelEvent extends ControlBase {
  type: 'session.model';
  session_id: string;
  model: string;
}

/** Lifecycle controls became available or unavailable; this is not task activity. */
export interface SessionControlsEvent extends ControlBase {
  type: 'session.controls';
  session_id: string;
  controls: SessionControls;
  request_id?: string;
  execution?: SessionSummary['execution'];
  input_control?: import('./session.js').SessionInputControl;
}

export interface SessionInputCommand extends ControlBase {
  type: 'session.input';
  session_id: string;
  owner: 'terminal' | 'remote';
  generation: number;
  request_id: string;
}

export interface TurnStartedEvent extends ControlBase {
  type: 'turn.started';
  trigger?: 'user' | 'native';
  settings_revision?: number;
  session_id: string;
  turn_id: string;
  /** Correlates a follow-up with explicit settings. */
  request_id?: string;
  /** Effective saved settings after accepting this Turn; absent from older Nodes. */
  configured_model?: string | null;
  reasoning_effort?: string | null;
  mode?: AgentMode | null;
  work_mode?: string | null;
  /**
   * True when the Turn was seen rather than driven: the Operator typed into a terminal
   * Session, and its hook said so. No output will stream for it. Lifecycle controls
   * depend on that Session's advertised `controls`. Absent means false.
   */
  observed?: boolean;
}

/**
 * Coarse liveness during a Turn: the agent picked up a tool. Keeps a "still working"
 * indicator alive between the prose `turn.delta` streams, and says what it is doing.
 */
export interface TurnActivityEvent extends ControlBase {
  type: 'turn.activity';
  session_id: string;
  turn_id: string;
  tool_name: string;
  /**
   * What the tool was called with, cut down by the Node to say what it acts on — a
   * command, a path, a pattern — and never a whole file: see `TurnActivityStep`.
   * Absent when nothing short was left, and from older Nodes.
   */
  tool_input?: Record<string, unknown>;
}

/**
 * A fragment of assistant prose as it is being generated.
 *
 * Progress, not record: the same words arrive whole on `turn.output` afterwards, so
 * an upstream that shows these must treat them as a preview it will replace — and one
 * that does not care can ignore them outright. Not written to the EventLog, for the
 * same reason. Only Daemon-origin Sessions produce them; a terminal's stream is not
 * ours to read.
 */
export interface TurnDeltaEvent extends ControlBase {
  type: 'turn.delta';
  session_id: string;
  turn_id: string;
  text: string;
}

/** Assistant prose produced during a Turn. */
export interface TurnOutputEvent extends ControlBase {
  type: 'turn.output';
  session_id: string;
  turn_id: string;
  text: string;
}

export interface TurnCompletedEvent extends ControlBase {
  /** Stable identity of this completion in last_turn. Absent on older Nodes. */
  result_id?: string;
  /** An actionable plan notification carries this result instead of an ordinary completion. */
  plan_ready?: boolean;
  type: 'turn.completed';
  session_id: string;
  turn_id: string;
  is_error: boolean;
  /**
   * The Operator stopped it with `turn.interrupt`. `is_error` is set too, since the
   * agent reports an interrupted Turn as one that did not complete; this is what
   * tells "stopped because asked" from "failed".
   */
  interrupted: boolean;
  /** The agent's own closing text for the Turn, when it supplied one. */
  result: string | null;
  duration_ms: number;
  cost_usd: number | null;
  /** Turns still queued after this result. Absent from older Nodes. */
  pending_turns?: number;
}

/** The agent is at rest; the Hub separately tracks whether its result was read. */
export interface SessionSettledEvent extends ControlBase {
  /** Present only when this settlement carries a recorded completion. */
  result_id?: string;
  plan_ready?: boolean;
  type: 'session.settled';
  session_id: string;
  /**
   * What the agent last said, when it could be recovered.
   *
   * The current native observer supplies this instead of `turn.completed`.
   * Other transports can use the same result representation by marking
   * `completion: true`. Null means no closing text was recovered, not an error.
   */
  summary: string | null;
  /**
   * How the Turn that came to rest ended, when it did not simply complete: `failed`
   * when the agent said so, `interrupted` when the Operator stopped it.
   * Used when this settlement carries the Turn result. Absent means completed.
   */
  outcome?: TurnOutcome;
  /** True when this carries a Turn's result; false after a separate turn.completed. */
  completion?: boolean;
}

export interface SessionExitedEvent extends ControlBase {
  type: 'session.exited';
  session_id: string;
  /**
   * Why the agent process went away; see `SessionExitReason`. After `killed`, `ended`
   * or `vanished` the Session is over; after any other it is Settled and Cold, and the
   * next prompt resumes it.
   */
  reason: SessionExitReason;
  detail: string | null;
}

/**
 * A Session has Parked on the Operator. Until an `approval.decide` command arrives,
 * the agent process is blocked mid-Turn — for as long as Boss Agent is concerned, which is
 * for as long as the agent allows (ADR-0004).
 *
 * Covers both things that Park a Session, because their whole lifecycle is the same:
 * parked, reminded, abandoned, capped, decided. Only `kind` differs, and with it what
 * an answer looks like.
 */
export interface ApprovalRequestedEvent extends ControlBase {
  /** Consumed by the Node to associate a native blocking request with a plan. */
  plan_text?: string;
  type: 'approval.requested';
  session_id: string;
  approval_id: string;
  project: string;
  origin: SessionOrigin;
  /** `approval` asks whether an action is permitted; `clarification` asks what you want. */
  kind: ParkKind;
  tool_name: string;
  tool_input: Record<string, unknown>;
  suggestions: PermissionSuggestion[];
  /**
   * Whether the agent offers to allow this for the rest of the Session, and so whether
   * "Allow for session" may be offered. Absent from an older Daemon; read it as true.
   */
  session_scope?: boolean;
  /** True only when the native terminal UI can answer this same request now. */
  terminal_prompt?: boolean;
  /** Populated only for a Clarification; null for an Approval. */
  questions: ClarificationQuestion[] | null;
  /**
   * When the agent is expected to stop waiting, or null when nothing is known to make
   * it. A **prediction**, not a deadline of ours: nothing acts on it, and no Approval is
   * retired for reaching it. It exists because an upstream that cannot see it has no
   * honest way to tell the Operator how long they have — and telling them "never
   * expires" is worse than saying nothing (ADR-0004).
   */
  expires_at: number | null;
}

/**
 * An Approval is no longer pending. Emitted for *every* terminal outcome,
 * including ones the upstream did not cause (`abandoned` when the agent died
 * under the parked hook), so a Connector can always retire its rendering.
 */
export interface ApprovalDecidedEvent extends ControlBase {
  type: 'approval.decided';
  session_id: string;
  approval_id: string;
  outcome: ApprovalOutcome;
  /** Opaque upstream identity string, or `null` when the Daemon decided. */
  decided_by: string | null;
  /**
   * Why it was abandoned; `null` for every other outcome. An upstream that renders
   * all abandonments the same way is telling the Operator that an agent's own
   * ten-minute cap and a Session they killed themselves are the same event.
   */
  reason: ApprovalAbandonReason | null;
}

/** Re-notification heartbeat, so a parked Approval cannot rot unseen. */
export interface ApprovalReminderEvent extends ControlBase {
  type: 'approval.reminder';
  session_id: string;
  approval_id: string;
  age_ms: number;
  sequence: number;
  /** Carried again here, because how long is left is the point of a late heartbeat. */
  expires_at: number | null;
}

export interface InventoryResultEvent extends ControlBase {
  type: 'inventory.result';
  snapshot_cursor?: { source: string; seq: number };
  request_id: string;
  sessions: Array<SessionSummary & { stale?: boolean }>;
  approvals: Array<ApprovalSummary & { stale?: boolean }>;
  /** A fleet upstream includes each machine's last report and connection state. */
  nodes?: Array<{ name: string; online: boolean; report: NodeReport | null }>;
}

export interface ProjectsResultEvent extends ControlBase {
  type: 'projects.result';
  request_id: string;
  projects: ProjectSummary[];
  /** The agents a task on this Node may be started on. Absent from an older Daemon. */
  agents?: string[];
  /**
   * Each agent's own modes, in the agent's order and under the agent's names, keyed by
   * agent. A task may be started in one of these or omit one. Absent from an older Daemon.
   */
  modes?: Record<string, AgentMode[]>;
  /** Managed defaults keyed by agent. Absent from an older Daemon. */
  mode_defaults?: Record<string, AgentMode>;
}

/** A saved Project, or the existing Project for the same folder. Never replayed. */
export interface ProjectAddedEvent extends ControlBase {
  type: 'project.added';
  request_id: string;
  project: ProjectSummary;
  created: boolean;
}

/** Confirms a Project registration is absent. Its directory and Sessions are preserved. Never replayed. */
export interface ProjectRemovedEvent extends ControlBase {
  type: 'project.removed';
  request_id: string;
  project: string;
}

/** A folder made in an existing one, or the folder already there under that name. Never replayed. */
export interface DirectoryCreatedEvent extends ControlBase {
  type: 'directory.created';
  request_id: string;
  /** The new folder's resolved path. */
  path: string;
  /** False when a folder of that name already existed. */
  created: boolean;
}

/** Folders on this Node, and the agent defaults for the folder being browsed. */
export interface DirectoriesResultEvent extends ControlBase, DirectoryListing {
  type: 'directories.result';
  request_id: string;
  agent: string;
  agents: string[];
  modes: Record<string, AgentMode[]>;
  /** Managed defaults keyed by agent. Absent from an older Daemon. */
  mode_defaults?: Record<string, AgentMode>;
  /** This Node accepts and persists per-conversation configuration overrides. */
  session_options?: boolean;
}

export interface AgentSkillsResultEvent extends ControlBase {
  type: 'agent.skills.result';
  request_id: string;
  agent: string;
  skills: import('./skills.js').AgentSkill[];
  error: boolean;
}

export interface AgentSkillsQueryCommand extends ControlBase {
  type: 'agent.skills.query';
  request_id: string;
  agent: string;
  cwd: string;
  refresh?: boolean;
}

export interface AgentOptionsResultEvent extends ControlBase {
  type: 'agent.options.result';
  request_id: string;
  agent: string;
  options: AgentOptions | null;
  /** A failed discovery leaves manual model entry and existing defaults available. */
  error: boolean;
}

/** A Leader's agents, answering `agents.query` and `agents.change` (ADR-0050). */
export interface AgentsResultEvent extends ControlBase {
  type: 'agents.result';
  request_id: string;
  /** Null only when `error` says why there is nothing to show. */
  state: import('./agents.js').AgentsState | null;
  /** Why a change was refused; the state is the one it left. */
  error: import('./agents.js').AgentProblem | null;
}

/** How this Node is, answering `node.query`. */
export interface NodeResultEvent extends ControlBase {
  type: 'node.result';
  request_id: string;
  report: NodeReport;
}

/** Every task this Daemon has run, finished ones included. Newest first. */
export interface SessionsResultEvent extends ControlBase {
  type: 'sessions.result';
  request_id: string;
  sessions: SessionSummary[];
}

/** The Sessions a `search.query` found. */
export interface SearchResultEvent extends ControlBase {
  type: 'search.result';
  request_id: string;
  /** Those found by their name come first, then those found in their conversation; each most recently active first. */
  hits: import('./search.js').SearchHit[];
  /** True when more were found than the answer names. */
  more: boolean;
}

export interface HistoryResultEvent extends ControlBase {
  type: 'history.result';
  request_id: string;
  session_id: string;
  /** Null when this Daemon has no such Session. */
  session: SessionSummary | null;
  /** Oldest first. */
  entries: HistoryEntry[];
  /** True when older entries were left out to keep the answer bounded. */
  truncated: boolean;
  /**
   * The tool calls of the Turn still in progress, so a surface opened mid-Turn can
   * say what the agent is doing before the next `turn.activity` arrives. Null when no
   * Turn is in progress; absent from older Nodes.
   */
  activity?: TurnActivity | null;
}

/** Answers `pull_requests.query` (ADR-0030). */
export interface PullRequestsResultEvent extends ControlBase {
  type: 'pull_requests.result';
  request_id: string;
  session_id: string;
  /** First appearance first; empty when the Session is unknown or names none. */
  pull_requests: PullRequestRef[];
  /** Why some or all states are missing; null when GitHub answered. */
  error: PullRequestLookupError | null;
}

/** Recorded native messages changed. This is not a new Turn or a completion. */
export interface SessionHistoryUpdatedEvent extends ControlBase {
  type: 'session.history.updated';
  session_id: string;
}

/** Anything the Operator should read that is not a Turn or an Approval. */
export interface NoticeEvent extends ControlBase {
  type: 'notice';
  session_id: string | null;
  level: 'info' | 'warn' | 'error';
  /** The notice in English, for anything that cannot translate `key`. */
  text: string;
  /** Set when the notice answers a specific command. */
  request_id: string | null;
  /**
   * The message catalog key `text` was made from, and what filled it in, so each
   * surface can show the notice in the Operator's language. The Daemon knows no
   * language; a surface that has no message for `key` shows `text`.
   */
  key?: string;
  params?: Record<string, string | number>;
}

export interface NodeUpdateStatusEvent extends ControlBase, UpdateProgress {
  type: 'node.update.status';
}

export interface FilesResultEvent extends ControlBase { type: 'files.result'; request_id: string; result: FileResult }

export interface FilesQueryCommand extends ControlBase { type: 'files.query'; request_id: string; operation: FileOperation }

/** One piece of a file the Operator attaches to a message (ADR-0035). Requires the `prompt.attachments` feature. */
export interface AttachmentPutCommand extends ControlBase { type: 'attachment.put'; request_id: string; chunk: AttachmentChunk }

export interface AttachmentResultEvent extends ControlBase { type: 'attachment.result'; request_id: string; result: AttachmentResult }

/**
 * The Node's own service logs (`service-log.ts`), asked for by its Hub. Answered by
 * the process holding the Hub link, from files on disk, so it can still be answered
 * while the execution service behind that process is the thing being diagnosed.
 * Requires the `logs.query` feature.
 */
export interface LogsQueryCommand extends ControlBase { type: 'logs.query'; request_id: string; query: LogsQuery }

export interface LogsResultEvent extends ControlBase { type: 'logs.result'; request_id: string; result: LogsResult }

/**
 * Runs one command on the Leader, once per `run_id`, for a Proposal the Boss confirmed
 * (ADR-0038). Answered by the gateway, never journaled. Requires the `exec` feature.
 */
export interface ExecRunCommand extends ControlBase { type: 'exec.run'; request_id: string; run_id: string; cwd: string; command: string; timeout_ms: number }

export interface ExecResultEvent extends ControlBase { type: 'exec.result'; request_id: string; result: ExecResult }

/* ── Shells (ADR-0024) ─────────────────────────────────────────────────────
 * Answered by the process holding the Hub link, not the Runtime, and never
 * journaled, queued, saved or replayed. Requires the `shell` feature.
 */

/** Lists this Node's Shells. Answered by `shells.result`. */
export interface ShellsQueryCommand extends ControlBase { type: 'shells.query'; request_id: string }
/**
 * Opens a Shell with the caller's id, or answers with the one that already has it, so
 * a retried request opens nothing twice. Answered by `shells.result`.
 */
export interface ShellOpenCommand extends ControlBase {
  type: 'shell.open'; request_id: string; shell_id: string; cwd: string | null; cols: number; rows: number;
  /**
   * An agent kind: a new Shell starts its sign-in at once, typed into the shell as the Boss
   * would type it (ADR-0050). Requires the `shell.login` feature; an older Leader opens a
   * plain Shell.
   */
  login?: string;
}
/** Ends a Shell and everything running in it. Answered by `shells.result`. */
export interface ShellCloseCommand extends ControlBase { type: 'shell.close'; request_id: string; shell_id: string }
/** Attaches one viewer, sending it up to `history` lines of scrollback first. */
export interface ShellAttachCommand extends ControlBase { type: 'shell.attach'; attach_id: string; shell_id: string; cols: number; rows: number; history: number }
/** Bytes the viewer typed, base64. */
export interface ShellInputCommand extends ControlBase { type: 'shell.input'; attach_id: string; data: string }
export interface ShellResizeCommand extends ControlBase { type: 'shell.resize'; attach_id: string; cols: number; rows: number }
/** How many output bytes the viewer has drawn so far, so a slow one is not flooded. */
export interface ShellAckCommand extends ControlBase { type: 'shell.ack'; attach_id: string; bytes: number }
export interface ShellDetachCommand extends ControlBase { type: 'shell.detach'; attach_id: string }
/** Every Shell command, which only the process holding the Hub link answers. */
export type ShellCommand = ShellsQueryCommand | ShellOpenCommand | ShellCloseCommand | ShellAttachCommand | ShellInputCommand | ShellResizeCommand | ShellAckCommand | ShellDetachCommand;

/** Answers `shells.query`, `shell.open` and `shell.close` with the Node's Shells as they now are. */
export interface ShellsResultEvent extends ControlBase {
  type: 'shells.result';
  request_id: string;
  status: ShellStatus;
  shells: ShellSummary[];
  limit: number;
  /** The Shell an open or a close was about. */
  shell_id?: string;
  /** For an open: whether it made a new Shell or found the one with this id. */
  created?: boolean;
  error?: ShellError;
  /** For `cwd_unavailable`: the folder that could not be used. */
  path?: string;
}
export interface ShellAttachedEvent extends ControlBase { type: 'shell.attached'; attach_id: string; shell_id: string }
/** Output for one viewer, base64. */
export interface ShellOutputEvent extends ControlBase { type: 'shell.output'; attach_id: string; data: string }
export interface ShellDetachedEvent extends ControlBase { type: 'shell.detached'; attach_id: string; reason: ShellDetachReason; status?: ShellStatus }

export interface SessionRecoveryEvent extends ControlBase {
  type: 'session.recovery';
  session_id: string;
  session: SessionSummary;
}
export interface SessionBackgroundEvent extends ControlBase {
  type: 'session.background';
  session_id: string;
  background: import('./session.js').SessionBackground;
}
export interface CommandAcknowledgedEvent extends ControlBase {
  type: 'command.ack';
  command_id: string;
  turn_id?: string;
  error?: { key: string; text: string; params?: Record<string, string | number> };
}
export interface SessionRecoverCommand extends ControlBase {
  type: 'session.recover';
  session_id: string;
  recovery_id: string;
  action: 'continue' | 'cancel';
}

export type ControlEvent =
  | ShellsResultEvent
  | ShellAttachedEvent
  | ShellOutputEvent
  | ShellDetachedEvent
  | SessionBackgroundEvent
  | SessionSettingsEvent
  | SessionRecoveryEvent
  | CommandAcknowledgedEvent
  | FilesResultEvent
  | AttachmentResultEvent
  | LogsResultEvent
  | ExecResultEvent
  | NodeUpdateStatusEvent
  | PlanChangedEvent
  | PlanResolvedEvent
  | SessionCreatedEvent
  | SessionTitledEvent
  | SessionModelEvent
  | SessionControlsEvent
  | SessionArchivedEvent
  | SessionUnarchivedEvent
  | TurnStartedEvent
  | TurnActivityEvent
  | TurnDeltaEvent
  | TurnOutputEvent
  | TurnCompletedEvent
  | SessionSettledEvent
  | SessionExitedEvent
  | ApprovalRequestedEvent
  | ApprovalDecidedEvent
  | ApprovalReminderEvent
  | InventoryResultEvent
  | ProjectsResultEvent
  | ProjectAddedEvent
  | ProjectRemovedEvent
  | DirectoryCreatedEvent
  | DirectoriesResultEvent
  | AgentSkillsResultEvent
  | AgentOptionsResultEvent
  | NodeResultEvent
  | AgentsResultEvent
  | SessionsResultEvent
  | SearchResultEvent
  | HistoryResultEvent
  | PullRequestsResultEvent
  | SessionHistoryUpdatedEvent
  | NoticeEvent;

export type ControlEventType = ControlEvent['type'];

/* ── Commands: upstream → Daemon ───────────────────────────────────────── */

export interface SessionCreateCommand extends ControlBase, SessionOptions {
  skill?: import('./skills.js').SkillSelection;
  type: 'session.create';
  /** Allocated by the caller with `newSessionId()`. See ControlBase. */
  session_id: string;
  /** A configured Project's name, or null when `cwd` selects a folder directly. */
  project: string | null;
  /** An existing absolute folder on this Node. Requires the `session.cwd` feature. */
  cwd?: string | null;
  /** Optional first Turn, so "start work on X" is one round-trip. */
  prompt: string | null;
  request_id: string | null;
  /** Which agent to run, overriding the Project's. Absent or null for the Project's own. */
  agent?: string | null;
  /**
   * One of the chosen agent's own modes, as listed in `projects.result`. Absent or null
   * uses the Node's managed default when it advertises one, otherwise the agent default.
   */
  mode?: AgentMode | null;
  /**
   * Makes the new Session a side chat of this one (ADR-0027): a fork of its conversation,
   * on its agent, in its folder, with its settings unless this command names others.
   * `project` and `agent` are then null and ignored, and `prompt` is the first question.
   * Requires the `session.side` feature.
   */
  side_of?: string;
  /**
   * Files the first Turn carries, by the ids `attachment.put` gave them on this Node, as
   * `prompt.submit` carries them (ADR-0035, ADR-0038). Requires `session.attachments`.
   */
  attachments?: string[];
}

/**
 * Another Turn for a Daemon-origin Session. A finished task — Cold, or even killed —
 * is resumed by it: the agent picks its transcript back up (ADR-0010).
 */
export interface PromptSubmitCommand extends ControlBase, PromptOptions {
  type: 'prompt.submit';
  session_id: string;
  /** May be empty when the message carries attachments. */
  text: string;
  /**
   * Files stored on this Node by `attachment.put`, by id, in the order the Operator
   * attached them (ADR-0035). Requires the `prompt.attachments` feature.
   */
  attachments?: string[];
  /** Required by callers using `prompt.options`; echoed on acceptance or refusal. */
  request_id?: string;
}

export interface ApprovalDecideCommand extends ControlBase {
  type: 'approval.decide';
  session_id: string;
  approval_id: string;
  decision: ApprovalDecision;
  /** Reason shown to the agent on a deny. Ignored for allows. */
  message: string | null;
  /**
   * The Operator's answer to a Clarification: chosen option labels, one array per
   * question, in the order the questions were asked. Null for every other decision.
   *
   * Labels rather than indices, because the agent phrased them and will read them
   * back; an index would have to be resolved against a question the Daemon would then
   * need to keep.
   */
  answers: string[][] | null;
  /** Opaque upstream identity string, for the audit record. */
  decided_by: string;
}

/** Give up on an Approval without answering it: unpark by denying, explicitly. */
export interface ApprovalCancelCommand extends ControlBase {
  type: 'approval.cancel';
  session_id: string;
  approval_id: string;
  decided_by: string;
}

export interface SessionKillCommand extends ControlBase {
  type: 'session.kill';
  session_id: string;
}

/** Marks an at-rest or exited Session complete without controlling its agent. */
export interface SessionArchiveCommand extends ControlBase {
  type: 'session.archive';
  session_id: string;
  request_id: string | null;
}

/** Restores a Session to unfinished work without starting an agent. */
export interface SessionUnarchiveCommand extends ControlBase {
  type: 'session.unarchive';
  session_id: string;
  request_id: string | null;
}

/**
 * Stop the Turn in flight, keeping the Session. The Turn completes with
 * `interrupted: true`, and Approvals it was parked on are abandoned as `interrupted`.
 *
 * A Terminal-origin Session requires an available native control connection. The
 * Daemon refuses unsupported controls with a `notice`, without ending the Session.
 */
export interface TurnInterruptCommand extends ControlBase {
  type: 'turn.interrupt';
  session_id: string;
  /** Opaque upstream identity string, for the record. */
  decided_by: string;
}

export interface InventoryQueryCommand extends ControlBase {
  type: 'inventory.query';
  request_id: string;
  /**
   * Also list the Sessions that ended in the last day, newest first and at most
   * `RECENTLY_EXITED_MAX`. Absent means live Sessions only, which is what anything
   * offering to stop or kill one wants. An older Daemon ignores it.
   */
  include_exited?: boolean;
}

/** Answered with `node.result`. */
export interface NodeQueryCommand extends ControlBase {
  type: 'node.query';
  request_id: string;
}

export interface ProjectsQueryCommand extends ControlBase {
  type: 'projects.query';
  request_id: string;
}

/**
 * Answered with `agents.result`. `refresh` looks again for every agent, its own login
 * shell's paths and its maker's newest release included. Requires `agents.manage`.
 */
export interface AgentsQueryCommand extends ControlBase {
  type: 'agents.query';
  request_id: string;
  refresh?: boolean;
}

/**
 * One change to the Leader's agents, answered with `agents.result` once it is made or
 * started: an install or update goes on and is read from later answers. Never
 * journaled: an environment value it carries is stored on the Leader alone, and an
 * install asked for again is asked for afresh. Requires `agents.manage`.
 */
export interface AgentsChangeCommand extends ControlBase {
  type: 'agents.change';
  request_id: string;
  change: import('./agents.js').AgentsChange;
  /** HQ asks for this update itself, because its User keeps their agents updated. */
  automatic?: boolean;
}

/** Register an existing folder in this Node's configuration. Requires `project.add`. */
export interface ProjectAddCommand extends ControlBase {
  type: 'project.add';
  request_id: string;
  cwd: string;
}

/** Remove one Project registration by its configured name. Requires `project.remove`. */
export interface ProjectRemoveCommand extends ControlBase {
  type: 'project.remove';
  request_id: string;
  project: string;
}

/**
 * Make one folder, `name`, inside the existing folder `parent`. Never recursive and never
 * registers a Project. Requires `directory.create`.
 */
export interface DirectoryCreateCommand extends ControlBase {
  type: 'directory.create';
  request_id: string;
  parent: string;
  name: string;
}

/** Answered with `directories.result`. Null starts at this Node's home directory. */
export interface DirectoriesQueryCommand extends ControlBase {
  type: 'directories.query';
  request_id: string;
  path: string | null;
}

export interface AgentOptionsQueryCommand extends ControlBase {
  type: 'agent.options.query';
  request_id: string;
  agent: string;
  cwd: string;
}

/** Answered with `sessions.result`. */
export interface SessionsQueryCommand extends ControlBase {
  type: 'sessions.query';
  request_id: string;
  /** How many to return at most; null for the Daemon's own bound. */
  limit: number | null;
  /** Unarchived work by default. Filtering happens before the result limit. */
  archive?: SessionArchiveFilter;
}

/**
 * Looks through the titles, Project names and conversations of this Node's Sessions, side chats
 * left out (ADR-0061). Answered with `search.result`. Requires the `session.search` feature.
 */
export interface SearchQueryCommand extends ControlBase {
  type: 'search.query';
  request_id: string;
  /** What was typed: every word of it has to be there. */
  text: string;
  /** Unarchived work by default, as in `sessions.query`. */
  archive?: SessionArchiveFilter;
  /** Only the Sessions of this Project, by its name here, or of this Repository. */
  project?: string | null;
  repository?: string | null;
  /** How many to name at most; null for the Daemon's own bound. */
  limit: number | null;
}

/** Answered with `history.result`. */
export interface HistoryQueryCommand extends ControlBase {
  type: 'history.query';
  request_id: string;
  session_id: string;
}

/**
 * Answered with `pull_requests.result`. `refresh` asks again for states looked up over a
 * minute ago, as when a task is opened; without it, only pull requests not yet looked up are.
 */
export interface PullRequestsQueryCommand extends ControlBase {
  type: 'pull_requests.query';
  request_id: string;
  session_id: string;
  refresh: boolean;
}

export interface NodeUpdateCommand extends ControlBase {
  type: 'node.update';
  update_id: string;
  commit: string;
}

export interface NodeUpdateQueryCommand extends ControlBase {
  type: 'node.update.query';
  update_id: string;
  after_seq?: number;
}

export type ControlCommand =
  | ShellsQueryCommand
  | ShellOpenCommand
  | ShellCloseCommand
  | ShellAttachCommand
  | ShellInputCommand
  | ShellResizeCommand
  | ShellAckCommand
  | ShellDetachCommand
  | SessionSettingsQueryCommand
  | SessionSettingsUpdateCommand
  | SessionInputCommand
  | SessionRecoverCommand
  | FilesQueryCommand
  | AttachmentPutCommand
  | LogsQueryCommand
  | ExecRunCommand
  | NodeUpdateCommand
  | NodeUpdateQueryCommand
  | PlanRespondCommand
  | SessionCreateCommand
  | PromptSubmitCommand
  | ApprovalDecideCommand
  | ApprovalCancelCommand
  | SessionKillCommand
  | SessionArchiveCommand
  | SessionUnarchiveCommand
  | TurnInterruptCommand
  | InventoryQueryCommand
  | NodeQueryCommand
  | ProjectsQueryCommand
  | AgentsQueryCommand
  | AgentsChangeCommand
  | ProjectAddCommand
  | ProjectRemoveCommand
  | DirectoryCreateCommand
  | DirectoriesQueryCommand
  | AgentSkillsQueryCommand
  | AgentOptionsQueryCommand
  | SessionsQueryCommand
  | SearchQueryCommand
  | HistoryQueryCommand
  | PullRequestsQueryCommand;

export type ControlCommandType = ControlCommand['type'];

/**
 * The events that answer a request. Each belongs to whoever asked: never to a feed, and
 * never held for a Hub that is away, which asks again and wants a fresh answer.
 */
export const QUERY_RESULT_TYPES: ReadonlySet<ControlEventType> = new Set<ControlEventType>([
  'inventory.result',
  'projects.result',
  'project.added',
  'project.removed',
  'directory.created',
  'directories.result',
  'files.result',
  'attachment.result',
  'logs.result',
  'exec.result',
  'agent.skills.result',
  'agent.options.result',
  'node.result',
  'agents.result',
  'sessions.result',
  'search.result',
  'history.result',
  'pull_requests.result',
  'session.settings.result',
  'shells.result',
]);

/* ── Constructors ──────────────────────────────────────────────────────── */

/**
 * Distributes `Omit` across a union, so each member keeps its own fields. A plain
 * `Omit<ControlEvent, 'ts'>` would collapse to the fields they all share.
 */
type Unstamped<T> = T extends unknown ? Omit<T, 'ts'> : never;

/** Stamps `ts` so no call site has to remember to. */
export function event(e: Unstamped<ControlEvent>): ControlEvent {
  return { ...e, ts: Date.now() } as ControlEvent;
}

export function command(c: Unstamped<ControlCommand>): ControlCommand {
  return { ...c, ts: Date.now() } as ControlCommand;
}

const EVENT_TYPES = new Set<string>([
  'shells.result', ...SHELL_VIEWER_EVENT_TYPES,
  'session.settings.result', 'session.settings.updated',
  'session.recovery', 'session.background', 'command.ack',
  'node.update.status',
  'plan.ready', 'plan.updated', 'plan.resolved',
  'session.created',
  'session.titled',
  'session.model',
  'session.controls',
  'session.archived',
  'session.unarchived',
  'session.history.updated',
  'turn.started',
  'turn.activity',
  'turn.delta',
  'turn.output',
  'turn.completed',
  'session.settled',
  'session.exited',
  'approval.requested',
  'approval.decided',
  'approval.reminder',
  'inventory.result',
  'projects.result',
  'project.added',
  'project.removed',
  'directory.created',
  'directories.result',
  'files.result',
  'attachment.result',
  'logs.result',
  'exec.result',
  'agent.skills.result',
  'agent.options.result',
  'node.result',
  'agents.result',
  'sessions.result',
  'search.result',
  'history.result',
  'pull_requests.result',
  'notice',
]);

const COMMAND_TYPES = new Set<string>([
  ...SHELL_COMMAND_TYPES,
  'session.settings.query', 'session.settings.update',
  'session.input',
  'session.recover',
  'node.update', 'node.update.query',
  'plan.respond',
  'session.create',
  'prompt.submit',
  'approval.decide',
  'approval.cancel',
  'session.kill',
  'session.archive',
  'session.unarchive',
  'turn.interrupt',
  'inventory.query',
  'node.query',
  'projects.query',
  'agents.query',
  'agents.change',
  'project.add',
  'project.remove',
  'directory.create',
  'directories.query',
  'files.query',
  'attachment.put',
  'logs.query',
  'exec.run',
  'agent.skills.query',
  'agent.options.query',
  'sessions.query',
  'search.query',
  'history.query',
  'pull_requests.query',
]);

export function isControlEvent(value: unknown): value is ControlEvent {
  return isTagged(value) && EVENT_TYPES.has(value.type);
}

export function isControlCommand(value: unknown): value is ControlCommand {
  return isTagged(value) && COMMAND_TYPES.has(value.type);
}

function isTagged(value: unknown): value is { type: string } {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}
