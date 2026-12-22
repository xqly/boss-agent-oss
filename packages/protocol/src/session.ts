/** Session vocabulary. Definitions are normative in CONTEXT.md. */

/**
 * Where the Session was created, kept as descriptive metadata (ADR-0002).
 * Available actions come from its advertised controls.
 *
 * - `daemon`   — the Daemon created it and owns its streams. Fully steerable.
 * - `terminal` — the Operator started it in a terminal. It may be observed or
 *                explicitly hosted; advertised controls describe input and lifecycle
 *                capabilities independently of its creation entry point.
 */
export type SessionOrigin = 'daemon' | 'terminal';

/**
 * `settled` and `parked` are the distinction this project exists to draw:
 * a Settled runtime has finished its Turn; a Parked runtime is blocked mid-Turn.
 * The Hub also displays a finished, unread result as Parked until it is opened,
 * preserving the agent's actual lifecycle separately in `runtime_state`.
 * `working` includes preparing a prompt and starting its agent, before delivery.
 */
export type SessionState = 'working' | 'settled' | 'parked' | 'exited';

/** Older Nodes and saved records called the preparation for a Turn `starting`. */
export function normalizeSessionState(state: SessionState | 'starting'): SessionState {
  return state === 'starting' ? 'working' : state;
}

/** The agent's lifecycle, independent of a Hub's unread-result attention state. */
export function sessionRuntimeState(session: { state: SessionState; runtime_state?: SessionState }): SessionState {
  return normalizeSessionState(session.runtime_state ?? session.state);
}

/** Which tasks a history query lists. Archiving is independent of agent state. */
export type SessionArchiveFilter = 'unarchived' | 'archived' | 'all';
export type SessionArchiveReason = 'manual' | 'empty';

/**
 * A task's Mode: one of its agent's own permission modes, named as the agent names it —
 * `acceptEdits` or `auto` for Claude Code, `read-only` or `full-access` for Codex. Chosen
 * when the task is started and kept for its life, including when it is resumed.
 *
 * Null means none was picked, and the agent runs in whatever its own settings say.
 * Boss Agent neither invents a mode nor fills one in (ADR-0011): the list a task may pick
 * from is each Agent Adapter's, and the Daemon checks only that it is on it.
 */
export type AgentMode = string;

/**
 * Which of `modes` a word names, however it was typed: `accept-edits`, `acceptedits`
 * and `acceptEdits` are one Mode, as are `Read_Only` and `read-only`. Null for none.
 * Reading what the Operator wrote, not choosing for them: a word that could be two
 * Modes cannot happen, because no agent names two that differ only in case or dashes.
 */
export function resolveMode(modes: readonly string[], word: string): AgentMode | null {
  const wanted = foldMode(word);
  return modes.find((mode) => foldMode(mode) === wanted) ?? null;
}

function foldMode(word: string): string {
  return word.toLowerCase().replace(/[-_\s]/g, '');
}

/** The Modes that run whatever the agent decides, with nobody asked: Claude's and Codex's own words for it, folded. */
const UNATTENDED_MODES = new Set(['bypasspermissions', 'dangerouslyskippermissions', 'fullaccess', 'dangerfullaccess', 'yolo']);

/**
 * Whether a Mode lets an agent act with nobody asked (ADR-0037): Claude's
 * `bypassPermissions` and Codex's `full-access`, however typed. The Secretary may put
 * any other Mode an agent offers on a Proposal; these only the Boss picks.
 */
export function isUnattendedMode(word: string | null | undefined): boolean {
  return typeof word === 'string' && UNATTENDED_MODES.has(foldMode(word).replace(/[^a-z]/g, ''));
}

/** Whether the agent process is resident. Orthogonal to SessionState. */
export type SessionResidency = 'warm' | 'cold';

/** Last observed background resources, independent of the foreground Turn. */
export interface SessionBackground {
  tasks: number;
  scheduled: number;
  /** False when the native registry was unavailable or its shape was unfamiliar. */
  known: boolean;
  /**
   * A child has stopped, and its report may not have reached the parent yet. The child
   * is no longer counted in `tasks`, but the process stays until the parent's next
   * complete Stop registry. Older Nodes omit it.
   */
  report_pending?: boolean;
  observed_at: number;
  /**
   * What `tasks` and `scheduled` count, as the agent's registry listed them (ADR-0031).
   * Absent when the registry listed nothing, and from older Nodes.
   */
  details?: SessionBackgroundDetails;
}

/**
 * The agent's registry, read at `at`. A later snapshot that could not read the registry
 * keeps this list, with its time, rather than claiming the work is gone.
 */
export interface SessionBackgroundDetails {
  at: number;
  tasks: BackgroundTask[];
  scheduled: ScheduledTask[];
  /** Entries past `BACKGROUND_LIST_MAX`: counted, but not listed. */
  omitted?: { tasks: number; scheduled: number };
}

/**
 * One piece of work the agent reports as still running. Its words are the agent's,
 * cut to `BACKGROUND_TEXT_MAX`, and the page shows them as text.
 */
export interface BackgroundTask {
  id: string;
  /**
   * `shell`, `subagent`, `monitor`, `workflow`, `mcp`, `cloud` or `teammate`; any other
   * kind is `other`, with the agent's own word for it in `label`.
   */
  kind: string;
  label?: string;
  description: string;
  /** A shell's or monitor's command, a subagent's type, an MCP server and tool, a workflow's name. */
  detail?: string;
  /** When the tool call that launched it returned, as the Node saw it. Absent when it saw none. */
  started_at?: number;
}

/** A wakeup the agent has scheduled for itself in this Session. */
export interface ScheduledTask {
  id: string;
  /** A five-field cron expression, in the Node's local time. */
  schedule: string;
  recurring: boolean;
  prompt: string;
}

export const BACKGROUND_LIST_MAX = 20;
export const BACKGROUND_TEXT_MAX = 400;

export function retainsBackground(background: SessionBackground | undefined): boolean {
  return !!background && (!background.known || background.tasks > 0 || background.scheduled > 0 || background.report_pending === true);
}

/** The process has gone, and the work it listed went with it: the counts stay, unconfirmed. */
export function backgroundGone(background: SessionBackground, at = Date.now()): SessionBackground {
  const { details, ...counts } = background;
  return { ...counts, known: false, observed_at: at };
}

/** A snapshot that could not read the registry keeps the last list read, with its time. */
export function keepBackgroundDetails(next: SessionBackground, previous: SessionBackground | undefined): SessionBackground {
  return next.details || !previous?.details ? next : { ...next, details: previous.details };
}

/**
 * Background work a tool call has just started, as its agent's hook reported it. The
 * registry lists the same id later, without a start time; `kind` corrects the
 * registry's when the launch knows better.
 */
export interface BackgroundLaunched {
  task_id: string;
  kind?: string;
}

/** What the Node keeps of each launch until the registry lists it: when, and as what. */
export type BackgroundLaunches = Record<string, { at: number; kind?: string }>;

export const BACKGROUND_LAUNCHES_MAX = 64;

/** Keeps the first report of a launch, and the newest `BACKGROUND_LAUNCHES_MAX` launches. */
export function recordBackgroundLaunch(launches: BackgroundLaunches | undefined, launch: BackgroundLaunched, at: number): BackgroundLaunches {
  if (launches && Object.hasOwn(launches, launch.task_id)) return launches;
  const next: BackgroundLaunches = { ...launches, [launch.task_id]: { at, ...(launch.kind ? { kind: launch.kind } : {}) } };
  const ids = Object.keys(next).sort((a, b) => next[a]!.at - next[b]!.at);
  for (const id of ids.slice(0, Math.max(0, ids.length - BACKGROUND_LAUNCHES_MAX))) delete next[id];
  return next;
}

/** Adds what the Node saw at each launch to the registry's list. */
export function withBackgroundLaunches(background: SessionBackground, launches: BackgroundLaunches | undefined): SessionBackground {
  const details = background.details;
  if (!launches || !details?.tasks.some((task) => Object.hasOwn(launches, task.id))) return background;
  const tasks = details.tasks.map((task) => {
    if (!Object.hasOwn(launches, task.id)) return task;
    const launch = launches[task.id]!;
    return { ...task, started_at: task.started_at ?? launch.at, ...(launch.kind ? { kind: launch.kind } : {}) };
  });
  return { ...background, details: { ...details, tasks } };
}

export function validSessionBackground(value: unknown): value is SessionBackground {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return Number.isSafeInteger(row.tasks) && (row.tasks as number) >= 0
    && Number.isSafeInteger(row.scheduled) && (row.scheduled as number) >= 0
    && typeof row.known === 'boolean' && Number.isSafeInteger(row.observed_at) && (row.observed_at as number) >= 0
    && (row.report_pending === undefined || typeof row.report_pending === 'boolean');
}

/**
 * What Parked a Session.
 *
 * - `approval` asks whether an action is permitted.
 * - `clarification` asks what the Operator wants — the agent's own question.
 * - `elicitation` is a form from an MCP server the agent is using: a message and some
 *   fields to fill in. It travels as questions too, one per field, and the Operator's
 *   answer is typed back into the form by whoever delivers it (`elicitation.ts`).
 */
export type ParkKind = 'approval' | 'clarification' | 'elicitation';

/**
 * One question the agent has asked, normalised.
 *
 * A Clarification is not an Approval: it asks what the Operator *wants*, not whether
 * an action is permitted, so "allow" and "deny" are not answers to it. One agent
 * question may carry several of these at once.
 */
export interface ClarificationQuestion {
  question: string;
  /** A short label for the question, for a surface too small to show it all. */
  header: string;
  options: ClarificationOption[];
  multiSelect: boolean;
  /**
   * Set when the answer is typed rather than picked — a form field that wants text or
   * a number — and says what kind of thing to type. Such a question has no options.
   * Only an Elicitation has these; the agent's own questions always offer choices.
   */
  freeText?: string;
  /**
   * False when the question may be left unanswered without giving up on the rest. An
   * Elicitation's optional fields are; the agent's own questions are not, so absent
   * means required.
   */
  required?: boolean;
}

export interface ClarificationOption {
  label: string;
  description: string | null;
}

/**
 * What an Operator may return for a parked request.
 *
 * Three decisions for an Approval, not two: binary approval trains people to spam
 * Allow (ARCHITECTURE §4.7). `allow_session` is the agent's own offer — a session-scoped
 * permission suggestion, Codex's `acceptForSession` — and exists only where the agent made
 * one; see `session_scope`.
 *
 * `answer` belongs to a Clarification and to nothing else. It carries chosen option
 * labels rather than a verdict — see `ApprovalDecideCommand.answers`.
 */
export type ApprovalDecision = 'allow_once' | 'allow_session' | 'deny' | 'answer';

/** How an Approval stopped being pending. */
export type ApprovalOutcome = ApprovalDecision | 'cancelled' | 'abandoned';

/**
 * Why an Approval was `abandoned` — retired with nobody having answered it.
 *
 * Every one of these reaches the Daemon as the same thing: a hook's socket closing
 * with no decision on it. They want telling apart because they mean different things
 * to the Operator, and only the first means *nothing was wrong and you simply ran out
 * of time* (ADR-0004).
 *
 * - `agent_park_cap` — the agent cancelled its own parked hook. It imposes a limit on
 *   how long a permission request may block; Boss Agent does not. The tool is denied
 *   without anyone having refused it, so this one has to be reported.
 * - `agent_exited`   — the agent process went away under the parked hook.
 * - `session_killed` — the Operator killed the Session.
 * - `daemon_shutdown` — this Daemon stopped or restarted, severing every hook socket.
 * - `interrupted`    — the Operator stopped the Turn it belonged to.
 * - `hook_lost`      — the socket closed and none of the above explains it.
 */
export type ApprovalAbandonReason =
  | 'agent_park_cap'
  | 'agent_exited'
  | 'session_killed'
  | 'daemon_shutdown'
  | 'interrupted'
  | 'hook_lost';

/**
 * An opaque, agent-supplied hint about how the Operator could broaden
 * permissions. The Daemon passes these through without interpreting them; only
 * the Agent Adapter that produced them knows their shape.
 */
export type PermissionSuggestion = Record<string, unknown>;

/** Available control paths, independent of the Session's creation entry point. */
export interface SessionControls {
  interrupt: boolean;
  kill: boolean;
  /** Whether an available connection accepts new prompts, including a cold resume. */
  prompt?: boolean;
  /**
   * Why `prompt` is false, when that is lasting rather than a passing connection loss
   * (ADR-0025): `terminal_live`, a native process the Operator runs directly still
   * holds the conversation; `native_server`, the agent's shared server is not running.
   * Absent while prompts are accepted, for a transient outage, and from older Nodes.
   * Readers keep unknown values and show no reason for them.
   */
  prompt_reason?: SessionPromptReason;
}

export type SessionPromptReason = 'terminal_live' | 'native_server' | (string & {});

/** Who runs a Session's next Turn. See `SessionSummary.execution`. */
export type SessionExecution = 'persistent' | 'observed' | 'runtime';

/** One ordinary-message writer; approval answers are independent. */
export interface SessionInputControl {
  owner: 'terminal' | 'remote';
  generation: number;
  pending: boolean;
  attention: boolean;
}

export interface SessionRecovery {
  recovery_id: string;
  turn_id: string;
  status: 'recovering' | 'needs_confirmation' | 'blocked';
  reason: string;
  attempts: number;
}

export interface SessionSummary {
  /** Stable machine-directory-session diagnostic label. Absent on older Nodes. */
  debug_id?: string;
  background?: SessionBackground;
  /**
   * The build of the Desk code still running this intern's agent, present only while
   * it is older than the Desk's own: a live switch carries a running agent over with
   * the code that started it. Absent on older Nodes.
   */
  desk_build?: import('./deployment.js').BuildInfo;
  /** Changes whenever saved execution settings change, including planning shortcuts. */
  settings_revision?: number;
  /**
   * Who runs this Session's next Turn, independent of its creation entry point
   * (ADR-0018, ADR-0025): `runtime`, a Runtime-owned adapter, including one that took
   * over a terminal conversation whose own process has gone; `persistent`, the
   * ADR-0023 terminal host; `observed`, a native process Boss Agent observes, or reaches
   * only through its agent's shared server. Older Nodes omit it, and every Node may
   * omit it for a Daemon-origin Session, which is `runtime`.
   */
  execution?: SessionExecution;
  input_control?: SessionInputControl;
  recovery?: SessionRecovery | null;
  /** Absent on older Nodes. Full plan text belongs to history, not inventory. */
  plan_confirmation?: import('./plan.js').PlanConfirmation | null;
  session_id: string;
  project: string;
  origin: SessionOrigin;
  cwd: string;
  state: SessionState;
  residency: SessionResidency;
  /** The agent's own id for this Session, once it has reported one. */
  agent_session_id: string | null;
  created_at: number;
  last_activity_at: number;
  /**
   * When work was archived explicitly or as a verified empty registration, or null while open.
   * Archiving keeps the transcript and runtime state, and starts or stops no agent.
   * A new Turn or pending request clears it. Absent from an older Daemon.
   */
  archived_at?: number | null;
  /** Older archive markers are manual. Empty registrations may be archived automatically. */
  archive_reason?: SessionArchiveReason | null;
  /** Ids of the Approvals currently parking this Session. */
  parked_on: string[];
  /**
   * Verified control paths. Availability can change as an agent connection does.
   * Older Nodes omit these for Sessions they drive themselves.
   */
  controls?: SessionControls;
  /**
   * How this Session's most recent Turn ended, so a surface that has just opened can
   * say what a Settled Session did without having watched it happen. Null before the
   * first Turn ends; absent from a Daemon older than this field.
   */
  last_turn?: LastTurn | null;
  /** The Hub preserves the agent's lifecycle when an unread result displays as parked. */
  runtime_state?: SessionState;
  /** Identity of the completed result awaiting a read receipt; only supplied by a Hub. */
  unread_result?: string | null;
  /**
   * Which agent runs it — `claude`, `codex` — and in which of its modes. Terminal
   * hooks report the agent when known, but its mode remains the terminal's. `mode` is
   * null too for a task started without one, which runs in the agent's own default.
   * Absent from a Daemon older than these fields.
   */
  agent?: string | null;
  mode?: AgentMode | null;
  /** The requested model, kept separately from the model the agent actually reports. */
  configured_model?: string | null;
  reasoning_effort?: string | null;
  work_mode?: string | null;
  /**
   * The agent's own Title for it — Claude Code's session title, a Codex thread's name —
   * or null until it has one. Boss Agent neither writes nor edits it. Absent from a Daemon
   * older than this field.
   */
  title?: string | null;
  /**
   * The model its agent last said it runs on, in the agent's own words — `claude-opus-5-5`,
   * `gpt-5-codex` — or null until it has said. Not the configured one: an agent left to
   * its own default still says which it chose. Absent from a Daemon older than this field.
   */
  model?: string | null;
  /**
   * The Repository its working directory is a checkout of — the normalised git remote,
   * `github.com/acme/boss-agent` — or null when there is none to read. What lets the same work
   * on two Nodes be seen together. Absent from a Daemon older than this field.
   */
  repository?: string | null;
  /**
   * How its agent process last went away, or null if it never has. Present on an
   * `exited` Session, and on a `settled` one whose agent crashed, which can still be
   * continued. Absent from a Daemon older than this field.
   */
  exit?: SessionExit | null;
  /**
   * For a side chat, the Session whose conversation it was forked from (ADR-0027);
   * null or absent for every other Session. A side chat is listed with that Session,
   * never as a task of its own.
   */
  side_of?: string | null;
}

/** Whether a Session is a side chat: a fork of another Session's conversation (ADR-0027). */
export function isSideChat(session: { side_of?: string | null }): boolean {
  return typeof session.side_of === 'string' && session.side_of !== '';
}

/**
 * Actions every surface may offer for this Session. New Nodes advertise their
 * controls for every Session; the origin fallback supports older Nodes only.
 */
export function sessionActions(
  session: SessionActionView,
  online = true,
): { stop: boolean; kill: boolean } {
  const live = online && sessionRuntimeState(session) !== 'exited' && !isSessionArchived(session);
  const controls = sessionControls(session);
  return {
    stop: live && controls?.interrupt === true && ['working', 'parked'].includes(sessionRuntimeState(session)),
    kill: live && controls?.kill === true,
  };
}

type SessionActionView = Pick<SessionSummary, 'state' | 'origin' | 'controls'>
  & Partial<Pick<SessionSummary, 'archived_at' | 'parked_on' | 'runtime_state'>> & { waiting_on?: readonly unknown[] };

/** Active work and unanswered requests always take precedence over an archive marker. */
export function isSessionArchived(session: SessionActionView): boolean {
  return session.archived_at != null && ['settled', 'exited'].includes(sessionRuntimeState(session))
    && !session.parked_on?.length && !session.waiting_on?.length;
}

/** Compatibility with older Nodes is centralized here, below every action decision. */
export function sessionControls(session: Pick<SessionSummary, 'origin' | 'controls'>): SessionControls & { prompt: boolean } {
  const legacy = session.origin === 'daemon';
  const controls = session.controls ?? { interrupt: legacy, kill: legacy };
  return { ...controls, prompt: controls.prompt ?? legacy };
}

export function canSubmitPrompt(session: SessionActionView, online = true): boolean {
  return online && sessionControls(session).prompt && !isSessionArchived(session);
}

/**
 * Why a Session's agent process went away.
 *
 * - `evicted` is Boss Agent releasing the agent process: warm-pool eviction, or a safety stop when
 *   the agent did not confirm what it was sent (`detail` names which). The transcript survives,
 *   and the next prompt resumes it.
 * - `killed` is the Operator ending it.
 * - `crashed` and `completed` are the agent exiting on its own, with and without an error.
 *   The Session stays continuable.
 * - `daemon_shutdown` is this Daemon stopping.
 * - `ended` is a Terminal-origin Session reporting its own end: the terminal was closed or
 *   cleared, which is ordinary and expects nothing of the Operator.
 * - `vanished` is a Terminal-origin Session whose agent process is gone without having
 *   said so — killed, or its terminal closed under it.
 *
 * Only `killed`, `ended` and `vanished` leave a Session `exited`; after any other it is
 * `settled` and Cold.
 */
export type SessionExitReason = 'evicted' | 'killed' | 'crashed' | 'completed' | 'daemon_shutdown' | 'ended' | 'vanished';

/** Whether the agent going away for `reason` leaves its Session `exited`, as above. */
export function endsSession(reason: SessionExitReason): reason is 'killed' | 'ended' | 'vanished' {
  return reason === 'killed' || reason === 'ended' || reason === 'vanished';
}

export interface SessionExit {
  reason: SessionExitReason;
  /** The agent's own words for it, or how it exited: `exit 1`, `SIGKILL`, `clear`. */
  detail: string | null;
  at: number;
}

/**
 * The end of a Turn, as the Daemon recorded it.
 *
 * `text` is the agent's closing words — the Turn's result for a Daemon-origin Session,
 * the transcript tail for a Terminal-origin one — cut to `LAST_TURN_TEXT_MAX`
 * characters, because it rides on every inventory. `duration_ms` and `cost_usd` are
 * known only for a Session whose stream the Daemon owns.
 */
export interface LastTurn {
  /** Stable identity in the Node's event log, shared by live events and inventory. */
  result_id?: string;
  at: number;
  outcome: TurnOutcome;
  text: string | null;
  duration_ms: number | null;
  cost_usd: number | null;
}

/** `interrupted` is the Operator's Interrupt; `failed` is the agent reporting an error. */
export type TurnOutcome = 'completed' | 'failed' | 'interrupted';

/** How a Turn ended, from the flags its `turn.completed` carries, or a log entry read back. */
export function turnOutcomeOf(turn: { is_error?: unknown; interrupted?: unknown }): TurnOutcome {
  return turn.interrupted === true ? 'interrupted' : turn.is_error === true ? 'failed' : 'completed';
}

/** The longest `LastTurn.text` a Daemon sends. A surface shows one line of it. */
export const LAST_TURN_TEXT_MAX = 500;

/** How far back `inventory.query` with `include_exited` looks, and how many it lists. */
export const RECENTLY_EXITED_MS = 24 * 60 * 60 * 1000;
export const RECENTLY_EXITED_MAX = 100;

export interface ApprovalSummary {
  approval_id: string;
  session_id: string;
  project: string;
  kind: ParkKind;
  tool_name: string;
  /**
   * The agent's raw tool input. Summarising it for a small screen is a
   * rendering decision and therefore belongs to the Connector (ARCHITECTURE §4.7).
   */
  tool_input: Record<string, unknown>;
  suggestions: PermissionSuggestion[];
  /**
   * Whether the agent offers to allow this for the rest of the Session, and so whether
   * "Allow for session" may be offered. Absent from an older Daemon; read it as true.
   */
  session_scope?: boolean;
  /** Whether this request also has an active native terminal answer surface. */
  terminal_prompt?: boolean;
  /** Populated only for a Clarification; null for an Approval. */
  questions: ClarificationQuestion[] | null;
  requested_at: number;
  /** When the agent is expected to stop waiting. See ApprovalRequestedEvent. */
  expires_at: number | null;
  /** How many re-notification heartbeats have fired for this Approval. */
  reminders_sent: number;
}

export interface ProjectSummary {
  name: string;
  cwd: string;
  /** Free-form agent defaults, e.g. a model name. Display only. */
  description: string | null;
  /** The agent this Project's tasks run on unless the Operator picks another. */
  agent?: string;
  /**
   * The Repository its `cwd` is a checkout of, or the one its configuration names; null
   * when there is neither. Projects on two Nodes with the same Repository are the same
   * work in two places. Absent from a Daemon older than this field.
   */
  repository?: string | null;
  /** The branch its checkout is on, or null when detached or not a checkout. */
  branch?: string | null;
}

/** One level of folders on a Node, with paths resolved by that Node. */
export interface DirectoryListing {
  path: string;
  parent: string | null;
  directories: Array<{ name: string; path: string }>;
  /** A large directory is bounded; a caller can still open a path directly. */
  truncated: boolean;
  error: 'unavailable' | null;
}

/**
 * One thing that happened in a Session, as the Daemon recorded it — what a surface
 * shows when the Operator opens a past task.
 *
 * Read from the Daemon's EventLog, including normalized native messages imported
 * through the agent seam. Prompts include observed terminal input; replies are
 * the agent's prose, whole. Tool results and internal context are not messages.
 */
export type HistoryEntry =
  | { kind: 'recovery'; at: number; turn_id: string; status: 'recovering' | 'needs_confirmation' | 'blocked' | 'resumed' | 'cancelled'; reason: string }
  | { kind: 'plan'; at: number; plan_id: string; outcome: string }
  /** `attachments` lists the files sent with it, as they were stored (ADR-0035); absent when none. */
  | { kind: 'prompt'; at: number; turn_id: string; text: string; attachments?: import('./attachments.js').AttachmentInfo[] }
  | { kind: 'output'; at: number; turn_id: string; text: string }
  | {
      kind: 'turn_end';
      at: number;
      turn_id: string;
      outcome: TurnOutcome;
      duration_ms: number | null;
      cost_usd: number | null;
    }
  | {
      kind: 'approval';
      at: number;
      approval_id: string;
      park_kind: ParkKind;
      tool_name: string;
      tool_input: Record<string, unknown>;
      /** Null while it is still pending. */
      outcome: ApprovalOutcome | null;
      decided_by: string | null;
    }
  | { kind: 'exited'; at: number; reason: string }
  /** Its agent could not start: missing, too old or signed out, as a notice's key and values (ADR-0050). */
  | { kind: 'problem'; at: number; key: string; params: Record<string, string> };

/**
 * One tool call of a Turn, as a surface shows the agent working: the tool's name and
 * a cut-down copy of what it was called with. Strings are clipped, nested values are
 * dropped, and a list keeps its first few short items — enough to say "this command",
 * "this file", "this pattern", and never a file's contents.
 */
export interface TurnActivityStep {
  at: number;
  tool_name: string;
  tool_input?: Record<string, unknown>;
}

/** The newest tool calls of a Turn still in progress, oldest first, with how many there were. */
export interface TurnActivity {
  turn_id: string;
  steps: TurnActivityStep[];
  count: number;
}
