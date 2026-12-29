import {
  endsSession,
  event,
  newTurnId,
  normaliseTitle,
  RECENTLY_EXITED_MAX,
  RECENTLY_EXITED_MS,
  resolveMode,
  sessionLabel,
  backgroundGone,
  retainsBackground,
  validSessionBackground,
  type SessionBackground,
  type AgentAdapter,
  type AgentAdapterFactory,
  type AgentEvent,
  type AgentMode,
  type AgentRequest,
  type ControlEvent,
  type Logger,
  type KeyValueStore,
  type SessionExitReason,
  type SessionOrigin,
  type SessionResidency,
  type SessionState,
  type SessionArchiveFilter,
  type SessionArchiveReason,
  type SessionSummary,
  type SessionRecovery,
  type SessionControls,
  type SessionExecution,
  type SessionPromptReason,
  type NativeHolding,
  type NativeSessionHolders,
  type TerminalSessionController,
  type SessionOptions,
  type PromptOptions,
  type TranscriptInterruptReader,
  type TranscriptTailReader,
  type TranscriptModelReader,
  type TurnOutcome,
  type TranscriptTitleReader,
  type SessionTitleReader,
  type AgentOptionsReader,
  type AgentSkillsReader,
  type SkillSelection,
  resolveSkill,
  skillMatchesText,
  SkillError,
  type AgentOptions,
  type SessionSettingsSnapshot,
  type SessionSettingsUpdateCommand,
  type SettingsOperation,
  validSettingsPatch,
  validSettingsOperationId,
} from '@boss/protocol';
import {
  CONFIG_DEFAULTS,
  KNOWN_AGENT_KINDS,
  agentKindFor,
  agentModelFor,
  findProject,
  findProjectByCwd,
  type DaemonConfig,
  type ProjectConfig,
} from './config.js';
import type { EventLog, SessionRow } from './eventlog.js';
import { activityInput } from './history.js';
import type { ExecutionTurn, RecoveryInspector, TurnOptions } from './execution-store.js';
import { AttachmentError } from './attachments.js';
import { CheckoutReader, configuredRepository } from './repository.js';
import { systemProcesses, type AgentProcess, type ProcessProbe } from './proc.js';
import { DirectoryUnavailableError, projectForDirectory, resolveDirectory } from './directories.js';
import { SideChatError, sideChatPrompt } from './side-chats.js';

type SavedSessionSettings = Pick<SessionRow, 'model' | 'reasoning_effort' | 'work_mode' | 'mode'>;

export interface SessionManagerDeps {
  /** The build this Desk generation runs; an agent older code still runs is named against it. */
  build?: import('@boss/protocol').BuildInfo;
  readAgentOptions?: AgentOptionsReader;
  readAgentSkills?: AgentSkillsReader;
  /** Why an agent cannot start now, as a notice; asked before each agent process starts (ADR-0050). */
  agentProblem?: (kind: string) => Promise<{ key: string; params: Record<string, string> } | null>;
  interruptForSettings?(id: string): Promise<void>;
  onSettingsSaved?(id: string): void;
  settingsTimeoutMs?: number;
  durable?: boolean;
  inspectRecovery?: RecoveryInspector;
  recoveryDelays?: readonly number[];
  planForSession?(id: string): import('@boss/protocol').PlanConfirmation | null;
  onPlan?(id: string, turnId: string, text: string): void;
  config: DaemonConfig;
  log: EventLog;
  logger: Logger;
  createAdapter: AgentAdapterFactory;
  emit: (event: ControlEvent) => void;
  /** The command line agents should run when they need a permission decision. */
  hookCommand: string;
  /** Each agent's own Modes, by agent kind. See `DaemonOptions.modes`. */
  modes: Readonly<Record<string, readonly string[]>>;
  /** Managed defaults. Absent means the agent's own default, for older composers. */
  modeDefaults?: Readonly<Record<string, AgentMode>>;
  /** Resolves a managed mode against native capabilities before an agent starts. */
  resolveSessionMode?: SessionModeResolver;
  workModes?: Readonly<Record<string, readonly string[]>>;
  /**
   * Recovers what a Terminal-origin Session last said. Optional: without it those
   * Sessions still report coming to rest, just without saying what they did.
   */
  readTranscriptTail?: TranscriptTailReader;
  /**
   * Recovers the Title a Terminal-origin Session's agent gave it. Optional: without it
   * those Sessions keep their plain label.
   */
  readTranscriptTitle?: TranscriptTitleReader;
  /** Reads an agent's name from its own metadata, without starting an agent. */
  readSessionTitle?: SessionTitleReader;
  /** Internal deadline, injectable for tests; not a user configuration setting. */
  titleGraceMs?: number;
  /**
   * Recovers the model a Terminal-origin Session's agent last answered with. Optional:
   * without it those Sessions show none.
   */
  readTranscriptModel?: TranscriptModelReader;
  /**
   * Whether a Terminal-origin Session's last Turn was stopped at the keyboard, which no
   * hook reports. Optional: without it such a Session reads as working until its next
   * Turn comes to rest.
   */
  readTranscriptInterrupted?: TranscriptInterruptReader;
  /**
   * An agent raised a request in-band rather than through a hook. Parking it is the
   * Approval registry's job, so it is handed straight on.
   */
  onAgentRequest?: (session: LiveSessionView, adapter: AgentAdapter, request: AgentRequest) => void;
  /** The agent gave up on an in-band request without an answer. */
  onAgentRequestWithdrawn?: (sessionId: string, requestId: string) => void;
  /** Reads which Repository a directory is a checkout of. A fresh reader by default. */
  checkouts?: CheckoutReader;
  /** Finds and watches a terminal Session's agent process. The system's by default. */
  processes?: ProcessProbe;
  /** The native connection for an already-running terminal Session, when available. */
  terminalController?: (session: LiveSessionView) => TerminalSessionController | undefined;
  /**
   * Whether a process besides the Runtime's own holds an agent's conversation open,
   * by agent kind (ADR-0025). Without it the Runtime never resumes a conversation a
   * terminal started, and resumes its own without that check.
   */
  nativeHolders?: (agentKind: string) => NativeSessionHolders | undefined;
  /** Observes a terminal Session again once a prompt has brought it back. */
  watchTerminal?: (session: LiveSessionView) => void;
}

export interface SessionModeSelection {
  agentKind: string;
  cwd: string;
  model: string | null;
  mode: AgentMode;
}

export type SessionModeResolver = (selection: SessionModeSelection) => Promise<AgentMode>;

/** Live handles, never serialized. Events still have exactly one consumer between generations. */
export interface ResidentSessionHandle {
  sessionId: string;
  nativeId: string;
  adapter: AgentAdapter;
  /** The build whose code runs `adapter`. Absent from generations before it was carried. */
  build?: import('@boss/protocol').BuildInfo;
  lastActivity: number;
  queued: AgentEvent[];
  unsubscribe: () => void;
}

interface LiveSession {
  /** The build of the code running `adapter` when an earlier generation handed it over; null for this one's own. */
  adapterBuild?: import('@boss/protocol').BuildInfo | null;
  nativeTurnId?: string | null;
  /** The adapter whose start is in progress, which a Stop before delivery may stop. */
  startingAdapter?: AgentAdapter | null;
  row: SessionRow;
  adapter: AgentAdapter | null;
  /**
   * Turn ids in submission order: the head is the Turn the agent is executing,
   * the rest are queued behind it. The agent takes one Turn at a time, so each
   * `agent.turn_completed` closes the head.
   */
  turnIds: string[];
  /** Prompts being handed to an adapter, including asynchronous cold starts. */
  submitting: number;
  /** Serializes cold starts and mode changes with later prompt submissions. */
  submitWait: Promise<void> | null;
  /** Approval ids currently parking this Session. */
  parked: Set<string>;
  lastActivity: number;
  unsubscribe: (() => void) | null;
  stopping: boolean;
  /** Resolves when an in-flight stop (evict/kill) has finished. */
  stopWait: Promise<void> | null;
  /**
   * True while a freshly started agent process has yet to report its session id.
   * A resumed Session keeps its *previous* agent id in the row until then, so
   * this flag — not a null row id — is what says "identity unconfirmed".
   */
  awaitingAgentId: boolean;
  /**
   * A Claude Code terminal Session's transcript, as its hooks last named it: where to
   * look for a Turn stopped at the keyboard. Null for any other Session.
   */
  transcriptPath: string | null;
  titleRelease: AbortController | null;
  titleCheckedAt: number;
  titleChecking: boolean;
  titleReadVersion: number;
  /** Identity and notification state for the current observed terminal Turn. */
  observedTurn: { id: string | null; completion: 'pending' | 'reported' | null; message: string | null } | null;
  controls: SessionControls;
  /**
   * A side chat's adapter that started by forking its source (ADR-0027), until the fork
   * holds a message of its own; and whether that adapter has been given the first one,
   * which is the only one to carry the side chat's boundary.
   */
  forkAdapter?: AgentAdapter | null;
  forkPrompted?: boolean;
}

/** The errors the Operator is shown as they are, with the catalog key for their message. */
export class SessionRecoveryError extends Error {
  readonly key = 'recovery.conflict';
  readonly params = {};
  constructor() { super('The recovery state changed; refresh the conversation.'); }
}

export class SessionNotFoundError extends Error {
  readonly key = 'notice.noSuchSession';
  readonly params: Record<string, string>;
  constructor(sessionId: string) {
    super(`No Session ${sessionId}`);
    this.name = 'SessionNotFoundError';
    this.params = { id: sessionId };
  }
}

export class ProjectNotFoundError extends Error {
  readonly key = 'notice.noSuchProject';
  readonly params: Record<string, string>;
  constructor(name: string) {
    super(`No Project named "${name}" on this Node`);
    this.name = 'ProjectNotFoundError';
    this.params = { name };
  }
}

export class UnknownAgentError extends Error {
  readonly key = 'notice.noSuchAgent';
  readonly params: Record<string, string>;
  constructor(agent: string) {
    super(`No agent named "${agent}" on this Node; it runs ${KNOWN_AGENT_KINDS.join(', ')}`);
    this.name = 'UnknownAgentError';
    this.params = { agent, agents: KNOWN_AGENT_KINDS.join(', ') };
  }
}

/**
 * The agent did not start. Already said, as the Session's own crash, so whoever handles
 * the command that asked for it need not say it again.
 */
export class AgentStartError extends Error {
  constructor(
    readonly sessionId: string,
    override readonly cause: unknown,
  ) {
    super(`The agent for ${sessionId} did not start: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'AgentStartError';
  }
}

export class UnknownModeError extends Error {
  readonly key = 'notice.noSuchMode';
  readonly params: Record<string, string>;
  constructor(agent: string, mode: string, modes: readonly string[]) {
    super(`${agent} has no mode "${mode}"; its modes are ${modes.join(', ')}`);
    this.name = 'UnknownModeError';
    this.params = { agent, mode, modes: modes.join(', ') };
  }
}

export class SessionArchiveError extends Error {
  readonly key = 'notice.sessionArchiveBusy';
  readonly params = {};
  constructor() {
    super('Wait until this Session has finished its Turn and has no pending requests before archiving it.');
    this.name = 'SessionArchiveError';
  }
}

export class SessionModeBusyError extends Error {
  readonly key = 'notice.sessionModeBusy';
  readonly params = {};
  constructor() {
    super('Wait until this Session has finished its Turn and has no pending requests before changing its mode.');
  }
}

export class SessionSettingsError extends Error {
  readonly params = {};
  constructor(readonly key: string) { super(key); }
}

/**
 * Another process still has the conversation open. Resuming it here as well would
 * give it two writers and split it, because the agent's transcript has no lock (ADR-0025).
 */
export class NativeSessionHeldError extends Error {
  readonly key = 'notice.terminalHoldsSession';
  readonly params = {};
  constructor() {
    super('This conversation is still open in a terminal. Continue it there, or end it there first.');
    this.name = 'NativeSessionHeldError';
  }
}

/**
 * The agent a task runs on cannot start: missing, too old or signed out (ADR-0050). The
 * notice it becomes carries the remedy the page offers beside it.
 */
export class AgentUnavailableError extends Error {
  readonly params: Record<string, string>;
  constructor(readonly key: string, params: Record<string, string>) {
    super(key === 'notice.agentOutdated' ? `${params.agent ?? 'The agent'} is too old to run here. Update it, then try again.`
      : key === 'notice.agentSignedOut' ? `${params.agent ?? 'The agent'} is not signed in on this Leader. Sign in, then send again.`
        : `${params.agent ?? 'The agent'} is not installed on this Leader. Install it, then try again.`);
    this.name = 'AgentUnavailableError';
    this.params = params;
  }
}

/** No available path takes this terminal Session's next prompt now; the key says why. */
export class TerminalInputError extends Error {
  readonly params: Record<string, string>;
  constructor(readonly key: string, message: string, params: Record<string, string> = {}) {
    super(message);
    this.name = 'TerminalInputError';
    this.params = params;
  }
}

/** How a terminal Session's next prompt would be carried, if at all (ADR-0025). */
type TerminalRoute =
  | { route: 'persistent'; controller: TerminalSessionController }
  | { route: 'native'; controller: TerminalSessionController }
  | { route: 'runtime'; env?: Record<string, string> }
  | { route: 'none'; key: string; reason?: SessionPromptReason };

function promptOf(route: TerminalRoute, agentSessionId: string | null): Pick<SessionControls, 'prompt' | 'prompt_reason'> {
  switch (route.route) {
    case 'persistent': return { prompt: agentSessionId !== null && route.controller.controls(agentSessionId).prompt === true };
    case 'native':
    case 'runtime': return { prompt: true };
    case 'none': return { prompt: false, ...(route.reason ? { prompt_reason: route.reason } : {}) };
  }
}

interface SettingsJournal extends SettingsOperation {
  hash: string;
  target_turn_id: string | null;
}

/**
 * Owns every Session on this Node: which exist, which are resident, which are
 * Parked, and which agent process belongs to which.
 *
 * The two counters are deliberately separate (ARCHITECTURE §3.3):
 *
 * - **Warm** Sessions are resident and evictable, capped by `maxWarmSessions`.
 * - **Parked** Sessions are blocked on the Operator. Uncapped and never evicted,
 *   because a Session mid-Turn cannot be resumed into a half-executed tool call,
 *   and an Approval left overnight must not starve the morning's work.
 */
export class SessionManager {
  private readonly settingsChanging = new Map<string, Promise<SessionSettingsSnapshot>>();
  private readonly promptSettingsChanging = new Map<string, Promise<ExecutionTurn>>();
  private readonly settingsSignals = new Map<string, Set<() => void>>();
  private sessions = new Map<string, LiveSession>();
  private durablePumps = new Map<string, Promise<void>>();
  private recoveryTasks = new Map<string, Promise<void>>();
  private recoveryTimers = new Set<NodeJS.Timeout>();
  private shuttingDown = false;
  private previewingHandoff = false;
  private readonly checkouts: CheckoutReader;
  private readonly processes: ProcessProbe;
  private readonly terminalTranscripts: KeyValueStore;
  private readonly terminalCompletions: KeyValueStore;
  /**
   * `runtime` for a terminal conversation the Runtime took over (ADR-0025). It stays
   * the Runtime's, warm or cold, until a native process opens it again.
   */
  private readonly owners: KeyValueStore;
  /** The last permission mode and model a terminal Session's own hooks reported. */
  private readonly nativeSettingsStore: KeyValueStore;
  /**
   * A side chat's own conversation, once its agent has taken a message in it: from then
   * on it resumes that, and before then each start forks its source again (ADR-0027).
   */
  private readonly sideChats: KeyValueStore;
  private readonly persistentPumps = new Set<string>();
  private executionReady = false;
  private readonly inputSnapshots = new Map<string, string>();
  private historicalTitlesCheckedAt = 0;
  private historicalTitlesChecking = false;

  constructor(private readonly deps: SessionManagerDeps) {
    this.checkouts = deps.checkouts ?? new CheckoutReader();
    this.processes = deps.processes ?? systemProcesses;
    this.terminalTranscripts = deps.log.keyValueStore('session_transcripts');
    this.terminalCompletions = deps.log.keyValueStore('terminal_completions');
    this.owners = deps.log.keyValueStore('session_owner');
    this.nativeSettingsStore = deps.log.keyValueStore('native_settings');
    this.sideChats = deps.log.keyValueStore('side_chats');
  }

  /**
   * The Repository work in `cwd` belongs to: the one its Project's configuration names,
   * else the git remote of the checkout it is in (ADR-0014).
   */
  repositoryFor(cwd: string, project: ProjectConfig | undefined): string | null {
    if (project?.repository) return configuredRepository(project.repository);
    return this.checkouts.read(cwd)?.repository ?? null;
  }

  /** The branch `cwd` has checked out, for a Project's summary. */
  branchOf(cwd: string): string | null {
    return this.checkouts.read(cwd)?.branch ?? null;
  }

  /** Rehydrates Session rows from the EventLog so /status survives a restart. */
  restore(residents?: readonly ResidentSessionHandle[]): void {
    // A deliberately interrupted Turn must never enter automatic execution recovery.
    const store = this.deps.log.keyValueStore('settings_updates');
    for (const id of JSON.parse(store.get('pending') ?? '[]') as string[]) {
      const previous = JSON.parse(store.get(id) ?? 'null') as SettingsJournal | null;
      if (previous && previous.phase !== 'saved' && previous.phase !== 'failed') {
        if (this.deps.durable && previous.target_turn_id) {
          const turn = this.deps.log.execution.turn(previous.target_turn_id);
          if (turn && !['completed', 'cancelled'].includes(turn.phase)) this.deps.log.execution.update(turn.id, 'cancelled', 'settings_change');
        }
        previous.phase = 'failed'; previous.error = 'settings.restarted';
        store.set(id, JSON.stringify(previous));
        store.set('command:' + previous.command_id, JSON.stringify(previous));
        if (previous.operation_id) store.set('operation:' + id + ':' + previous.operation_id, JSON.stringify(previous));
      }
    }
    store.set('pending', '[]');
    for (const row of this.deps.log.listSessions()) {
      if (this.sessions.has(row.id)) continue;
      const session = this.track(row);
      if (residents?.some((entry) => entry.sessionId === row.id)) continue;
      const background = this.rowBackground(row);
      if (this.runtimeDriven(session) && retainsBackground(background)) this.setBackground(session, { ...background!, known: false, observed_at: Date.now() });
      const native = row.agent_session_id;
      const state = native ? this.persistentController(session)?.executionState?.(native) : undefined;
      if (state) {
        this.setState(session, state.state);
        session.observedTurn = { id: state.turn_id, completion: null, message: null };
      }
    }
  }

  /* ── creation ────────────────────────────────────────────────────────── */

  /**
   * Starts a task. `agent` overrides the Project's own. `mode` is one of that agent's own
   * Modes; when absent, a composer-supplied managed default is persisted if there is one.
   * `awaitingPrompt` is for a task created without a first prompt: nothing is starting for
   * it, so it rests from the start, and its first message starts the agent.
   */
  create(options: { sessionId: string; projectName?: string | null; cwd?: string | null; agent?: string | null; mode?: AgentMode | null; awaitingPrompt?: boolean; sideOf?: string | null } & SessionOptions): SessionSummary {
    if (options.sideOf != null) return this.createSideChat({ ...options, sideOf: options.sideOf });
    if (options.cwd != null && options.projectName != null) throw new DirectoryUnavailableError(options.cwd);
    const project = options.cwd != null
      ? projectForDirectory(this.deps.config, resolveDirectory(options.cwd))
      : findProject(this.deps.config, options.projectName ?? '');
    if (!project) throw new ProjectNotFoundError(options.projectName ?? '');
    if (this.sessions.has(options.sessionId)) return this.summarise(this.sessions.get(options.sessionId)!);

    const projectAgent = agentKindFor(this.deps.config, project);
    const agentKind = options.agent ?? projectAgent;
    if (!(KNOWN_AGENT_KINDS as readonly string[]).includes(agentKind)) throw new UnknownAgentError(agentKind);
    const modes = this.deps.modes[agentKind] ?? [];
    const mode = options.mode ? resolveMode(modes, options.mode) : this.deps.modeDefaults?.[agentKind] ?? null;
    if (options.mode && mode === null) throw new UnknownModeError(agentKind, options.mode, modes);
    if (mode && !modes.includes(mode)) throw new UnknownModeError(agentKind, mode, modes);
    // A Project's model is a model of its own agent: "opus" means nothing to Codex.
    const projectModel = agentKind === projectAgent ? project.model : null;
    const model = sessionOption(options.model, 'model');
    const reasoningEffort = sessionOption(options.reasoning_effort, 'reasoning_effort');
    const workMode = sessionOption(options.work_mode, 'work_mode');
    if (workMode && !this.deps.workModes?.[agentKind]?.includes(workMode)) throw new InvalidSessionOptionError('work_mode', workMode);
    const repository = this.repositoryFor(project.cwd, project);
    const state: SessionState = options.awaitingPrompt ? 'settled' : 'working';
    const row = this.deps.log.insertSession({
      id: options.sessionId,
      project: project.name,
      origin: 'daemon',
      cwd: project.cwd,
      agentSessionId: null,
      model: model ?? projectModel ?? agentModelFor(this.deps.config, agentKind),
      reasoningEffort,
      workMode,
      state,
      agentKind,
      mode,
      repository,
    });
    const session = this.track(row);
    const configuration = { settings_revision: row.settings_revision, configured_model: row.model, reasoning_effort: reasoningEffort, work_mode: workMode };
    // Always say the state: older Hubs assume `starting` when it is absent.
    const announced = { state };
    this.deps.log.append('session.created', row.id, { project: project.name, origin: 'daemon', cwd: project.cwd, agent: agentKind, mode, ...configuration, ...announced });
    this.deps.emit(
      event({
        type: 'session.created',
        session_id: row.id,
        project: project.name,
        origin: 'daemon',
        cwd: project.cwd,
        agent_session_id: null,
        observed: false,
        agent: agentKind,
        mode,
        ...configuration,
        repository,
        ...announced,
        controls: { interrupt: true, kill: true, prompt: true },
      }),
    );
    return this.summarise(session);
  }

  /**
   * Starts a side chat of `sideOf` (ADR-0027): a Session of its own, on the same agent and
   * in the same folder, whose agent starts by forking that Session's conversation. It
   * takes the source's settings unless the command names others, so asking about a task
   * runs as the task runs. The source is never resumed or written, so it may be working.
   */
  private createSideChat(options: { sessionId: string; sideOf: string; mode?: AgentMode | null; awaitingPrompt?: boolean } & SessionOptions): SessionSummary {
    if (this.sessions.has(options.sessionId)) return this.summarise(this.sessions.get(options.sessionId)!);
    const source = this.sessions.get(options.sideOf)?.row ?? this.deps.log.getSession(options.sideOf);
    if (!source) throw new SessionNotFoundError(options.sideOf);
    if (source.side_of !== null) throw new SideChatError('notice.sideChatNested');
    const agentKind = source.agent_kind ?? (source.origin === 'daemon' ? CONFIG_DEFAULTS.agentKind : null);
    // A conversation to copy: an id from its agent, and for a task Boss Agent started, a Turn
    // that reached it, since an agent stopped while starting can leave an id with nothing
    // behind it. A terminal's hooks speak only for a conversation that exists.
    const conversation = source.agent_session_id !== null
      && (source.origin === 'terminal' || this.deps.log.recentEvents(source.id, 1, ['turn.started', 'execution.resumed']).length > 0);
    if (!agentKind || !(KNOWN_AGENT_KINDS as readonly string[]).includes(agentKind) || !conversation) throw new SideChatError('notice.sideChatUnavailable');
    const modes = this.deps.modes[agentKind] ?? [];
    const native = source.origin === 'terminal' ? this.nativeSettings(source.id) : null;
    // A terminal conversation's own mode, where it is one Boss Agent can start; else the default.
    const sourceMode = native ? (native.permission_mode ? resolveMode(modes, native.permission_mode) : null) : source.mode;
    const mode = options.mode ? resolveMode(modes, options.mode) : sourceMode ?? this.deps.modeDefaults?.[agentKind] ?? null;
    if (options.mode && mode === null) throw new UnknownModeError(agentKind, options.mode, modes);
    const model = sessionOption(options.model, 'model') ?? (native ? native.model ?? null : source.model) ?? agentModelFor(this.deps.config, agentKind);
    const reasoningEffort = sessionOption(options.reasoning_effort, 'reasoning_effort') ?? (native ? null : source.reasoning_effort);
    const workMode = sessionOption(options.work_mode, 'work_mode') ?? (native ? null : source.work_mode);
    if (workMode && !this.deps.workModes?.[agentKind]?.includes(workMode)) throw new InvalidSessionOptionError('work_mode', workMode);
    const state: SessionState = options.awaitingPrompt ? 'settled' : 'working';
    const row = this.deps.log.insertSession({
      id: options.sessionId, project: source.project, origin: 'daemon', cwd: source.cwd, agentSessionId: null,
      model, reasoningEffort, workMode, state, agentKind, mode, repository: source.repository, sideOf: source.id,
    });
    const session = this.track(row);
    const configuration = { settings_revision: row.settings_revision, configured_model: row.model, reasoning_effort: reasoningEffort, work_mode: workMode };
    this.deps.log.append('session.created', row.id, { project: row.project, origin: 'daemon', cwd: row.cwd, agent: agentKind, mode, side_of: source.id, ...configuration, state });
    this.deps.emit(event({
      type: 'session.created', session_id: row.id, project: row.project, origin: 'daemon', cwd: row.cwd,
      agent_session_id: null, observed: false, agent: agentKind, mode, ...configuration, repository: row.repository,
      state, side_of: source.id, controls: { interrupt: true, kill: true, prompt: true },
    }));
    return this.summarise(session);
  }

  /**
   * Brings a finished task back so it can take another Turn: one killed, or left
   * behind by a restart. Its agent resumes the transcript on the next start with
   * its saved settings (ADR-0010).
   */
  private revive(sessionId: string): LiveSession | null {
    const row = this.deps.log.getSession(sessionId);
    if (!row) throw new SessionNotFoundError(sessionId);
    // A terminal conversation comes back only along a path that keeps it to one
    // writer: its agent's shared server, or the Runtime once nothing else has it
    // open (ADR-0025). Otherwise new messages still belong to its terminal.
    if (row.origin === 'terminal') {
      const route = this.terminalRoute(this.untracked(row), true);
      if (route.route === 'none') throw routeError(route);
    }
    const session = this.track(row);
    if (row.state !== 'exited') return session;
    this.setState(session, 'settled');
    session.lastActivity = Date.now();
    this.deps.log.append('session.resumed', row.id, {});
    const terminal = row.origin === 'terminal';
    const execution = this.executionOf(session);
    this.deps.emit(
      event({
        type: 'session.created',
        session_id: row.id,
        project: row.project,
        origin: row.origin,
        cwd: row.cwd,
        agent_session_id: row.agent_session_id,
        observed: terminal,
        resumed: true,
        state: 'settled',
        controls: this.controlsFor(session),
        ...(execution ? { execution } : {}),
        ...this.agentAndMode(session.row),
        configured_model: row.model,
        settings_revision: row.settings_revision,
        reasoning_effort: row.reasoning_effort,
        work_mode: row.work_mode,
        title: row.title,
        model: row.agent_model,
        repository: row.repository,
        archived_at: row.archived_at,
      }),
    );
    if (terminal) this.deps.watchTerminal?.(view(session));
    return session;
  }

  /**
   * Records a Session the Operator started in a terminal, on first sight of one
   * of its hooks. New prompts still belong to that terminal (ADR-0002).
   */
  adoptTerminalSession(agentSessionId: string, cwd: string, state: SessionState = 'working', agent: string | null = null, deferListing = false): LiveSessionView {
    const existing = this.findByAgentSessionId(agentSessionId);
    if (existing && existing.row.state !== 'exited') {
      if (!deferListing) this.publishSession(existing.row.id);
      return view(existing);
    }

    const project: ProjectConfig | undefined = findProjectByCwd(this.deps.config, cwd);
    const projectName = project?.name ?? `(${basename(cwd)})`;
    const repository = this.repositoryFor(cwd, project);
    const row = this.terminalRow(agentSessionId, cwd, projectName, repository, state, agent, !deferListing);
    const session = this.track(row);
    this.deps.log.append('session.created', row.id, { project: projectName, origin: 'terminal', cwd, observed: true, repository, state });
    if (!deferListing && row.listed === 0) this.publishSession(row.id);
    else if (row.listed !== 0) this.announceTerminal(row, this.terminalControls(session), this.executionOf(session));
    if ((state === 'working' || state === 'parked') && row.archived_at !== null) this.setArchived(row.id, false);
    return view(session);
  }

  /**
   * The row a Terminal-origin Session is recorded under. Its id comes from the agent's
   * own, so a Session that ended and was picked up again in a terminal (`claude
   * --resume`) reopens the row it had, the same transcript being the same Session
   * (ADR-0002), rather than colliding with it. On the rare clash of the short form with
   * a different agent session, the agent's whole id is used instead.
   */
  private terminalRow(agentSessionId: string, cwd: string, project: string, repository: string | null, state: SessionState, agent: string | null, listed: boolean): SessionRow {
    const compact = agentSessionId.replace(/-/g, '');
    for (const id of [`s_t${compact.slice(0, 9)}`, `s_t${compact}`]) {
      const previous = this.deps.log.getSession(id);
      if (!previous) {
        return this.deps.log.insertSession({ id, project, origin: 'terminal', cwd, agentSessionId, agentKind: agent, model: null, state, repository, listed });
      }
      if (previous.origin === 'terminal' && previous.agent_session_id === agentSessionId) {
        if (agent !== null) this.deps.log.setSessionAgentKind(id, agent);
        return this.deps.log.reopenSession(id, { cwd, project, repository, state });
      }
    }
    throw new Error(`No Session id is free for agent session ${agentSessionId}.`);
  }

  /**
   * Works out which Session a hook belongs to.
   *
   * Three cases, in order. The middle one matters more than it looks: a
   * Daemon-origin Session learns its agent's id from stdout, but the hook can
   * reach us first if that output is still buffered, and treating our own Session
   * as a stranger would make it un-steerable for the rest of its life.
   */
  resolveForHook(agentSessionId: string, cwd: string, adoptAs: SessionState = 'working', agent: string | null = null, deferListing = false): LiveSessionView {
    const known = this.findByAgentSessionId(agentSessionId);
    if (known && known.row.state !== 'exited') {
      if (known.row.origin === 'terminal' && agent !== null && agent !== known.row.agent_kind) {
        this.deps.log.setSessionAgentKind(known.row.id, agent);
        known.row = { ...known.row, agent_kind: agent };
      }
      if (!deferListing) this.publishSession(known.row.id);
      return view(known);
    }

    const unidentified = [...this.sessions.values()]
      .filter(
        (session) =>
          session.row.origin === 'daemon' &&
          session.adapter?.running &&
          // A first start has no id yet; a *resume* still carries the previous
          // process's id, which the hook's new one will not match. Either way
          // the current process has not confirmed who it is.
          (session.awaitingAgentId || !session.row.agent_session_id) &&
          session.row.cwd === cwd,
      )
      .sort((a, b) => b.lastActivity - a.lastActivity)[0];
    if (unidentified) {
      this.deps.log.setSessionAgentId(unidentified.row.id, agentSessionId);
      unidentified.row = { ...unidentified.row, agent_session_id: agentSessionId };
      return view(unidentified);
    }

    return this.adoptTerminalSession(agentSessionId, cwd, adoptAs, agent, deferListing);
  }

  /** Publish registration before its first work event; metadata alone never calls this. */
  publishSession(sessionId: string): void {
    const live = this.sessions.get(sessionId);
    const row = live?.row ?? this.deps.log.getSession(sessionId);
    if (!row || row.listed !== 0) return;
    this.deps.log.setSessionListed(sessionId);
    const listed = { ...row, listed: 1 };
    if (live) live.row = listed;
    const session = live ?? this.untracked(listed);
    this.announceTerminal(listed, this.terminalControls(session), this.executionOf(session));
  }

  private announceTerminal(row: SessionRow, controls: SessionControls, execution?: SessionExecution): void {
    this.deps.emit(event({ type: 'session.created', session_id: row.id, project: row.project, origin: row.origin,
      cwd: row.cwd, agent_session_id: row.agent_session_id, observed: true, created_at: row.created_at,
      ...this.agentAndMode(row), title: row.title, model: row.agent_model, repository: row.repository, state: row.state,
      last_turn: this.deps.log.lastTurn(row.id), exit: this.deps.log.lastExit(row.id),
      controls, ...(execution ? { execution } : {}), archived_at: row.archived_at, archive_reason: row.archive_reason }));
  }

  /** History enrichment is quiet and only reverses the automatic empty marker. */
  recordImportedWork(sessionId: string): void {
    if (!this.deps.log.hasWorkEvidence(sessionId)) return;
    this.publishSession(sessionId);
    const row = this.deps.log.getSession(sessionId);
    if (row?.archive_reason === 'empty') this.setArchived(sessionId, false);
  }

  archiveEmpty(sessionId: string, exitSeq: number): boolean {
    if (this.deps.log.emptyTerminalExit(sessionId)?.seq !== exitSeq || this.deps.planForSession?.(sessionId)
      || this.deps.log.execution.pending(sessionId).length > 0) return false;
    this.setArchived(sessionId, true, null, 'empty');
    this.deps.log.keyValueStore('empty_sessions').set(sessionId, String(exitSeq));
    return true;
  }

  /* ── turns ───────────────────────────────────────────────────────────── */

  hasSettingsChanges(): boolean { return this.settingsChanging.size > 0 || this.promptSettingsChanging.size > 0; }

  /** The Sessions whose settings are being changed now. */
  settingsChangingIds(): string[] { return [...new Set([...this.settingsChanging.keys(), ...this.promptSettingsChanging.keys()])]; }

  /** Sessions with foreground work of any kind in hand, which no live switch carries. */
  handoffBlockers(): string[] {
    const ids: string[] = [];
    for (const session of this.sessions.values()) {
      const adapter = session.adapter;
      if (session.submitting || session.submitWait || session.stopWait || session.startingAdapter || session.stopping
        || session.nativeTurnId || session.parked.size || session.turnIds.length
        || adapter && (adapter.queueDepth || session.awaitingAgentId || session.forkAdapter || session.titleRelease || session.titleChecking)) ids.push(session.row.id);
    }
    return ids;
  }

  assertSettingsIdle(id: string): void {
    if (this.settingsChanging.has(id)) throw new SessionSettingsError('settings.busy');
    if (this.promptSettingsChanging.has(id)) throw new SessionModeBusyError();
  }

  async settingsSnapshot(id: string, discover = true, operationId?: string): Promise<SessionSettingsSnapshot> {
    if (operationId !== undefined && !validSettingsOperationId(operationId)) throw new SessionSettingsError('settings.invalid');
    const session = this.describe(id);
    if (!session) throw new SessionNotFoundError(id);
    if (session.origin !== 'daemon') throw new SessionSettingsError('settings.unsupported');
    let options: AgentOptions | null = null;
    if (discover && this.deps.readAgentOptions) {
      try { options = await this.deps.readAgentOptions(session.agent ?? CONFIG_DEFAULTS.agentKind, session.cwd); }
      catch { /* Explicit model IDs remain usable without discovery. */ }
    }
    const latest = this.describe(id)!;
    const live = this.sessions.get(id);
    const pending = this.deps.durable ? this.deps.log.execution.pending(id) : [];
    const active = live?.nativeTurnId ?? live?.turnIds[0] ?? null;
    const journal = JSON.parse(this.deps.log.keyValueStore('settings_updates').get(operationId ? 'operation:' + id + ':' + operationId : id) ?? 'null') as SettingsJournal | null;
    return { session: latest, revision: latest.settings_revision ?? 0, active_turn_id: active,
      queued: this.deps.durable ? pending.filter((turn) => turn.id !== active).length : Math.max(0, (live?.turnIds.length ?? 0) - (live?.nativeTurnId ? 0 : 1)),
      operation: journal ? { command_id: journal.command_id, operation_id: journal.operation_id, phase: journal.phase, ...(journal.error ? { error: journal.error } : {}) } : null,
      modes: [...(this.deps.modes[session.agent ?? CONFIG_DEFAULTS.agentKind] ?? [])], options };
  }

  async updateSettings(command: SessionSettingsUpdateCommand): Promise<SessionSettingsSnapshot> {
    const store = this.deps.log.keyValueStore('settings_updates');
    const hash = JSON.stringify({ session_id: command.session_id, changes: command.changes, expected_revision: command.expected_revision, interrupt_turn_id: command.interrupt_turn_id, operation_id: command.operation_id });
    const recorded = JSON.parse(store.get('command:' + command.command_id) ?? 'null') as SettingsJournal | null;
    if (recorded) {
      if (recorded.hash !== hash) throw new SessionSettingsError('settings.conflict');
      if (recorded.phase === 'saved') return this.settingsSnapshot(command.session_id, false, recorded.operation_id);
      if (recorded.phase === 'failed') throw new SessionSettingsError(recorded.error ?? 'settings.restarted');
      const running = this.settingsChanging.get(command.session_id);
      if (running) return running;
      throw new SessionSettingsError('settings.restarted');
    }
    this.assertSettingsIdle(command.session_id);
    // Install the gate before metadata lookup, interruption, or any other await.
    const task = Promise.resolve().then(() => this.applySettings(command, hash));
    this.settingsChanging.set(command.session_id, task);
    try { return await task; } finally { this.settingsChanging.delete(command.session_id); }
  }

  private async applySettings(command: SessionSettingsUpdateCommand, hash: string): Promise<SessionSettingsSnapshot> {
    const id = command.session_id;
    const store = this.deps.log.keyValueStore('settings_updates');
    let journal: SettingsJournal | null = null;
    const saveJournal = () => {
      store.set(id, JSON.stringify(journal));
      store.set('command:' + command.command_id, JSON.stringify(journal));
      if (journal?.operation_id) store.set('operation:' + id + ':' + journal.operation_id, JSON.stringify(journal));
    };
    try {
      if (!validSettingsPatch(command.changes) || command.operation_id !== undefined && !validSettingsOperationId(command.operation_id) || !Number.isSafeInteger(command.expected_revision) || command.expected_revision < 0) throw new SessionSettingsError('settings.invalid');
      const known = this.sessions.get(id)?.row ?? this.deps.log.getSession(id);
      if (!known) throw new SessionNotFoundError(id);
      // Settings belong to tasks Boss Agent started. Checked first, so that asking never brings
      // a terminal Session back.
      if (known.origin !== 'daemon') throw new SessionSettingsError('settings.unsupported');
      const session = this.sessions.get(id) ?? this.revive(id);
      if (!session) throw new SessionNotFoundError(id);
      if (session.row.origin !== 'daemon' || this.persistentController(session)) throw new SessionSettingsError('settings.unsupported');
      if (session.row.settings_revision !== command.expected_revision) throw new SessionSettingsError('settings.conflict');
      if (session.nativeTurnId || retainsBackground(session.adapter?.background)) throw new SessionSettingsError('settings.busy');
      if (session.submitting || session.stopWait || this.deps.durable && this.deps.log.execution.recovery(id)) throw new SessionSettingsError('settings.busy');
      const active = session.turnIds[0] ?? null;
      const queued = this.deps.durable ? this.deps.log.execution.pending(id).filter((turn) => turn.id !== active).length : Math.max(0, session.turnIds.length - 1);
      if (queued) throw new SessionSettingsError('settings.queued');
      if (active && command.interrupt_turn_id !== active) throw new SessionSettingsError('settings.interruptRequired');
      const changes = Object.fromEntries(Object.entries(command.changes).map(([key, value]) => [key, value.trim()]));
      const agent = session.row.agent_kind ?? CONFIG_DEFAULTS.agentKind;
      const next = { model: session.row.model, reasoning_effort: session.row.reasoning_effort, work_mode: session.row.work_mode, mode: session.row.mode, ...changes };
      if (next.mode && !this.deps.modes[agent]?.includes(next.mode)) throw new UnknownModeError(agent, next.mode, this.deps.modes[agent] ?? []);
      if (next.work_mode && !this.deps.workModes?.[agent]?.includes(next.work_mode)) throw new InvalidSessionOptionError('work_mode', next.work_mode);
      if (Object.entries(next).every(([key, value]) => session.row[key as keyof SessionRow] === value)) {
        journal = { command_id: command.command_id, operation_id: command.operation_id ?? command.command_id, hash, target_turn_id: null, phase: 'saved' }; saveJournal();
        return this.settingsSnapshot(id, false);
      }
      journal = { command_id: command.command_id, operation_id: command.operation_id ?? command.command_id, hash, target_turn_id: active, phase: 'validating' };
      this.deps.log.transaction(() => {
        saveJournal();
        const pending = new Set<string>(JSON.parse(store.get('pending') ?? '[]')); pending.add(id); store.set('pending', JSON.stringify([...pending]));
      });
      await this.resolveSettings(session, next, changes);
      if (this.shuttingDown) throw new SessionSettingsError('settings.restarted');
      // A Turn can finish while native options are loading. Never interrupt its successor.
      if (session.turnIds[0] && session.turnIds[0] !== active) throw new SessionSettingsError('settings.conflict');
      const target = session.turnIds[0] ?? null;
      journal.target_turn_id = target; journal.phase = target ? 'interrupting' : 'stopping';
      this.deps.log.transaction(() => {
        saveJournal();
        if (target && this.deps.durable) this.deps.log.execution.update(target, 'cancelled', 'settings_change');
      });
      if (session.turnIds.length) {
        if (this.deps.interruptForSettings) await this.deps.interruptForSettings(id);
        else await this.interrupt(id);
        await this.waitForSettingsStop(session);
      }
      journal.phase = 'stopping'; saveJournal();
      if (session.stopWait) await session.stopWait;
      if (session.adapter?.running) await this.evict(session, 'idle');
      if (this.shuttingDown) throw new SessionSettingsError('settings.restarted');
      this.deps.log.transaction(() => {
        this.deps.log.setSessionSettings(id, next);
        session.row = this.deps.log.getSession(id)!;
        this.deps.onSettingsSaved?.(id);
        journal!.phase = 'saved';
        this.deps.log.append('session.settings.updated', id, { ...next, revision: session.row.settings_revision });
        saveJournal();
      });
      const snapshot = await this.settingsSnapshot(id, false);
      return snapshot;
    } catch (error) {
      const live = this.sessions.get(id);
      const persisted = this.deps.log.getSession(id);
      if (live && persisted) live.row = persisted;
      if (!journal && command.operation_id && validSettingsOperationId(command.operation_id)) journal = { command_id: command.command_id, operation_id: command.operation_id, hash, target_turn_id: null, phase: 'failed' };
      if (journal) {
        journal.phase = 'failed'; journal.error = error instanceof SessionSettingsError ? error.key : 'settings.failed'; saveJournal();
      }
      throw error;
    } finally {
      const pending = new Set<string>(JSON.parse(store.get('pending') ?? '[]')); pending.delete(id); store.set('pending', JSON.stringify([...pending]));
    }
  }

  private promptSettings(session: LiveSession, options: PromptOptions): SavedSessionSettings | null {
    const agent = session.row.agent_kind ?? CONFIG_DEFAULTS.agentKind;
    const model = sessionOption(options.model, 'model');
    const effort = sessionOption(options.reasoning_effort, 'reasoning_effort');
    const mode = sessionOption(options.mode, 'mode');
    const workMode = sessionOption(options.work_mode, 'work_mode');
    if (mode && !this.deps.modes[agent]?.includes(mode)) throw new UnknownModeError(agent, mode, this.deps.modes[agent] ?? []);
    if (workMode && !this.deps.workModes?.[agent]?.includes(workMode)) throw new InvalidSessionOptionError('work_mode', workMode);
    if (!model && !effort && !mode && !workMode) return null;
    return { model: model ?? session.row.model, reasoning_effort: effort ?? session.row.reasoning_effort,
      mode: mode ?? session.row.mode, work_mode: workMode ?? session.row.work_mode };
  }

  private async resolveSettings(session: LiveSession, next: SavedSessionSettings, changes: PromptOptions): Promise<void> {
    const agent = session.row.agent_kind ?? CONFIG_DEFAULTS.agentKind;
    let options: AgentOptions | null = null;
    try { options = await this.deps.readAgentOptions?.(agent, session.row.cwd) ?? null; } catch { /* Native validation remains authoritative. */ }
    const selected = options?.models.find((model) => model.id === (next.model ?? options?.default_model) || model.resolved_model === next.model);
    if (selected && selected.reasoning_efforts_known !== false && next.reasoning_effort && !selected.reasoning_efforts.includes(next.reasoning_effort)) {
      if (changes.reasoning_effort) throw new SessionSettingsError('settings.effortUnsupported');
      next.reasoning_effort = selected.default_reasoning_effort;
    }
    if (next.mode && this.deps.resolveSessionMode) next.mode = await this.deps.resolveSessionMode({ agentKind: agent, cwd: session.row.cwd, model: next.model, mode: next.mode });
  }

  private waitForSettingsStop(session: LiveSession): Promise<void> {
    return new Promise((resolve, reject) => {
      const id = session.row.id;
      const signals = this.settingsSignals.get(id) ?? new Set<() => void>();
      this.settingsSignals.set(id, signals);
      const finish = (error?: Error) => { clearTimeout(timer); signals.delete(check); if (!signals.size) this.settingsSignals.delete(id); if (error) reject(error); else resolve(); };
      const check = () => { if (this.shuttingDown) finish(new SessionSettingsError('settings.restarted')); else if (!session.turnIds.length && !session.parked.size) finish(); };
      const timer = setTimeout(() => finish(new SessionSettingsError('settings.stopTimeout')), this.deps.settingsTimeoutMs ?? 30_000);
      signals.add(check); check();
    });
  }

  /**
   * Sends a Turn. Resolves once the prompt has been handed to the agent, not
   * when the Turn finishes.
   */
  async submit(sessionId: string, text: string, options: TurnOptions = {}, requestId?: string, commandId?: string): Promise<void> {
    this.assertSettingsIdle(sessionId);
    if (!commandId || !this.deps.durable || !this.deps.log.execution.turnForCommand(commandId)) await this.resolvePromptSkill(sessionId, text, options.skill);
    this.assertSettingsIdle(sessionId);
    if (!this.deps.durable) return this.submitImmediate(sessionId, text, options, requestId);
    const replay = commandId ? this.deps.log.execution.turnForCommand(commandId) : undefined;
    const session = this.sessions.get(sessionId) ?? this.revive(sessionId);
    if (!session) return;
    if (session.row.origin === 'terminal' && !this.takenOver(session)) {
      const route = this.terminalRoute(session, true);
      if (route.route === 'persistent' || route.route === 'native') {
        if (!replay) {
          rejectTerminalModes(options);
          // A terminal's own input takes words alone; its files would have to be typed into it.
          if (options.attachments?.length) throw new AttachmentError('attachments.terminal', 'This task takes no attachments from here.');
          if (route.route === 'persistent' && !route.controller.controls(session.row.agent_session_id!).prompt) throw new TerminalInputError('terminal.localOwner', 'Remote input is not available.');
        }
        // The persistent host pastes into Claude's own input, which expands tabs and line ends.
        const input = route.route === 'persistent' ? text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ') : text;
        const turn = this.deps.log.execution.acceptTurn(newTurnId(), sessionId, commandId ?? requestId ?? newTurnId(), input, options);
        if (['completed', 'cancelled'].includes(turn.phase)) return;
        this.setArchived(sessionId, false);
        await this.pumpNative(sessionId);
        return;
      }
      if (route.route === 'none') throw routeError(route);
      rejectTerminalModes(options);
      this.beginTakeover(session);
    }
    if (!this.runtimeDriven(session)) return this.submitImmediate(sessionId, text, options, requestId);
    const accepted = replay;
    if (accepted) {
      this.deps.log.execution.acceptTurn(accepted.id, sessionId, commandId!, text, options);
      await this.pumpDurable(sessionId, requestId);
      return;
    }
    if (this.deps.log.execution.recovery(sessionId)) throw new SessionRecoveryError();
    const next = this.promptSettings(session, options);
    const busy = () => this.deps.log.execution.pending(sessionId).length || session.turnIds.length || session.parked.size
      || session.submitting || session.stopWait || session.nativeTurnId || retainsBackground(session.adapter?.background);
    if (next && busy()) throw new SessionModeBusyError();
    const accept = () => this.deps.log.execution.acceptTurn(newTurnId(), sessionId, commandId ?? requestId ?? newTurnId(), text, options);
    let turn: ExecutionTurn;
    if (next) {
      // Validation and acceptance own the same gate. Another surface cannot save
      // settings or enqueue a message while native model metadata is being read.
      const accepting = Promise.resolve().then(async () => {
        await this.resolveSettings(session, next, options);
        if (this.shuttingDown) throw new SessionSettingsError('settings.restarted');
        if (busy()) throw new SessionModeBusyError();
        return this.deps.log.transaction(() => {
          const accepted = accept();
          this.deps.log.execution.set('prompt_settings:' + accepted.id, JSON.stringify(next));
          return accepted;
        });
      });
      this.promptSettingsChanging.set(sessionId, accepting);
      try { turn = await accepting; } finally { this.promptSettingsChanging.delete(sessionId); }
    } else turn = accept();
    if (['completed', 'cancelled'].includes(turn.phase)) return;
    await this.pumpDurable(sessionId, requestId);
  }

  async resolvePromptSkill(sessionId: string, text: string, selection?: SkillSelection) {
    if (selection === undefined) return undefined;
    const row = this.deps.log.getSession(sessionId);
    if (!row) throw new SessionNotFoundError(sessionId);
    return resolveSkill(this.deps.readAgentSkills, row.agent_kind ?? CONFIG_DEFAULTS.agentKind, row.cwd, text, selection);
  }

  private async pumpDurable(sessionId: string, requestId?: string): Promise<void> {
    if (this.shuttingDown || this.settingsChanging.has(sessionId) || this.durablePumps.has(sessionId)) return;
    const session = this.sessions.get(sessionId);
    const turn = this.deps.log.execution.pending(sessionId)[0];
    if (!session || !turn || turn.source === 'native' || turn.phase !== 'queued' || session.nativeTurnId || session.turnIds.length || session.submitting) return;
    const task = (async () => {
      try {
        await this.submitImmediate(sessionId, turn.text, turn.options, requestId, turn);
        // An attempt given up for a cancelled Turn leaves nothing in flight.
        this.settleIfIdle(sessionId);
        this.publishRecovery(sessionId);
      } catch (error) {
        const current = this.deps.log.execution.turn(turn.id);
        if (!current || ['cancelled', 'completed'].includes(current.phase) || session.row.state === 'exited') { this.settleIfIdle(sessionId); return; }
        if (!this.shuttingDown) {
          // Another process holding the conversation, or no path to it, is not a failed
          // start to retry: the message waits for the Operator (ADR-0025).
          const held = error instanceof NativeSessionHeldError || error instanceof TerminalInputError;
          const blocked = held || error instanceof SkillError;
          const reason = error instanceof SkillError ? error.key : error instanceof NativeSessionHeldError ? 'terminal_holds_session'
            : error instanceof TerminalInputError ? 'terminal_input_unavailable' : current.phase === 'queued' ? 'start_failed' : 'delivery_uncertain';
          this.deps.log.execution.recover(turn.id, blocked ? 'blocked' : 'recovering', reason);
          // A first prompt that never reached an agent leaves its task resting on the
          // recovery, not `working`.
          this.settleIfIdle(sessionId);
          this.publishRecovery(sessionId);
          if (held) this.notice(sessionId, 'warn', error.message, (error as NativeSessionHeldError | TerminalInputError).key, (error as NativeSessionHeldError | TerminalInputError).params);
          if (!blocked) this.scheduleRecovery(sessionId);
          this.deps.logger.warn('execution start awaits recovery', { session_id: sessionId, error: String(error) });
        }
      }
    })();
    this.durablePumps.set(sessionId, task);
    try { await task; } finally {
      this.durablePumps.delete(sessionId);
      // An adapter can finish synchronously while submitImmediate is unwinding.
      // Kick the saved queue again after releasing this pump's ownership.
      if (!this.shuttingDown && !session.nativeTurnId && !session.turnIds.length && !session.submitting && this.deps.log.execution.pending(sessionId)[0]?.phase === 'queued') queueMicrotask(() => void this.pumpDurable(sessionId));
    }
  }

  private persistentController(session: LiveSession): TerminalSessionController | undefined {
    const native = session.row.agent_session_id;
    // A conversation the Runtime took over is no longer the host's to drive.
    if (!native || this.takenOver(session)) return undefined;
    const controller = this.deps.terminalController?.(view(session));
    return controller?.persistent?.(native) ? controller : undefined;
  }

  /**
   * The native connection that journals and delivers this terminal Session's prompts:
   * the persistent host (ADR-0023), or an agent's shared server such as Codex's
   * (ADR-0025). Never one for a conversation the Runtime has taken over.
   */
  private inputController(session: LiveSession): TerminalSessionController | undefined {
    if (session.row.origin !== 'terminal' || this.takenOver(session) || !session.row.agent_session_id) return undefined;
    const persistent = this.persistentController(session);
    if (persistent) return persistent;
    const controller = this.deps.terminalController?.(view(session));
    return controller?.submit && controller.delivery ? controller : undefined;
  }

  /** A terminal conversation the Runtime took over (ADR-0025), until a native process opens it again. */
  private takenOver(session: LiveSession): boolean {
    return session.row.origin === 'terminal' && this.owners.get(session.row.id) === 'runtime';
  }

  /** Whether a Runtime adapter, not a native process, runs this Session's Turns. */
  private runtimeDriven(session: LiveSession): boolean {
    return session.row.origin === 'daemon' || this.takenOver(session);
  }

  /** Whether the Runtime has taken this terminal conversation over. */
  isTakenOver(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return !!session && this.takenOver(session);
  }

  /**
   * How a terminal Session's next prompt would reach its agent (ADR-0025): the host
   * that holds its terminal, its agent's shared server, or the Runtime resuming a
   * conversation nothing else has open. `fresh` re-reads the native evidence.
   */
  private terminalRoute(session: LiveSession, fresh = false): TerminalRoute {
    if (this.takenOver(session)) return this.takeoverRoute(session, fresh);
    const native = session.row.agent_session_id;
    const persistent = this.persistentController(session);
    // A hosted terminal still running, or with work it accepted, keeps its own path.
    // One that has ended is a conversation like any other.
    if (persistent && native && (persistent.controls(native).kill || this.deps.log.execution.pending(session.row.id).length > 0)) {
      return { route: 'persistent', controller: persistent };
    }
    const controller = native && !persistent ? this.deps.terminalController?.(view(session)) : undefined;
    if (native && controller?.submit && controller.delivery) {
      const controls = controller.controls(native);
      if (controls.prompt) return { route: 'native', controller };
      return { route: 'none', key: controls.prompt_reason === 'native_server' ? 'terminal.codexServer' : 'notice.promptUnavailable', ...(controls.prompt_reason ? { reason: controls.prompt_reason } : {}) };
    }
    return this.takeoverRoute(session, fresh);
  }

  /** The Runtime may resume a conversation only once no other process can be writing it. */
  private takeoverRoute(session: LiveSession, fresh: boolean): TerminalRoute {
    const holding = this.holding(session, fresh);
    if (holding?.status === 'free') return { route: 'runtime', ...(holding.env ? { env: holding.env } : {}) };
    if (holding?.status === 'held') return { route: 'none', key: 'notice.terminalHoldsSession', reason: 'terminal_live' };
    return { route: 'none', key: 'notice.promptUnavailable' };
  }

  /** What holds this Session's native conversation besides the Runtime, or null when that cannot be asked. */
  private holding(session: LiveSession, fresh: boolean): NativeHolding | null {
    const row = session.row;
    const kind = row.agent_kind ?? (row.origin === 'daemon' ? CONFIG_DEFAULTS.agentKind : null);
    const holders = kind ? this.deps.nativeHolders?.(kind) : undefined;
    if (!holders || !row.agent_session_id) return null;
    const pid = session.adapter?.pid ?? null;
    const observed = row.agent_pid !== null && row.agent_pid_start !== null ? { pid: row.agent_pid, start: row.agent_pid_start } : null;
    return holders.check({
      agentSessionId: row.agent_session_id,
      cwd: row.cwd,
      transcriptPath: session.transcriptPath ?? this.terminalTranscripts.get(row.id) ?? null,
      observed: row.origin === 'terminal' ? observed : null,
      own: pid ? [pid] : [],
    }, { fresh });
  }

  /** The Runtime takes over a terminal conversation nothing else holds open (ADR-0025). */
  private beginTakeover(session: LiveSession): void {
    if (this.takenOver(session)) return;
    this.owners.set(session.row.id, 'runtime');
    session.observedTurn = null;
    this.deps.log.append('session.takeover', session.row.id, {});
    this.deps.logger.info('the Runtime takes over a terminal conversation', { session_id: session.row.id });
    this.refreshTerminalControls(session.row.id);
  }

  /** The conversation is a native process's again: its terminal opened it, or still holds it. */
  private yieldOwnership(session: LiveSession): void {
    if (this.owners.get(session.row.id) === undefined) return;
    this.owners.delete(session.row.id);
    this.refreshTerminalControls(session.row.id);
  }

  async switchInput(sessionId: string, owner: 'terminal' | 'remote', generation: number, requestId?: string): Promise<void> {
    const session = this.require(sessionId);
    const controller = this.persistentController(session);
    if (!controller?.switchInput || !session.row.agent_session_id) throw Object.assign(new Error('No persistent input connection.'), { key: 'terminal.unavailable', params: {} });
    await controller.switchInput(session.row.agent_session_id, owner, generation);
    this.refreshTerminalControls(sessionId);
    if (requestId) this.deps.emit(event({ type: 'session.controls', session_id: sessionId, controls: this.terminalControls(session), execution: 'persistent', input_control: controller.inputControl?.(session.row.agent_session_id), request_id: requestId }));
  }

  private persistentCommand(turn: ExecutionTurn): string {
    return this.deps.log.execution.get('persistent_attempt:' + turn.id) ?? turn.command_id;
  }

  /**
   * Delivers the next saved message along a terminal Session's native path, at most
   * once: the path journals each delivery before writing it, so a marker it does not
   * have means nothing was sent.
   */
  private async pumpNative(sessionId: string): Promise<void> {
    if (this.shuttingDown || this.persistentPumps.has(sessionId)) return;
    const session = this.sessions.get(sessionId);
    const controller = session && this.inputController(session);
    if (!session || !controller?.submit || !session.row.agent_session_id) return;
    const native = session.row.agent_session_id;
    const turn = this.deps.log.execution.pending(sessionId)[0];
    if (!turn || ['confirmation', 'blocked', 'recovering'].includes(turn.phase)) return;
    this.persistentPumps.add(sessionId);
    try {
      const delivery = controller.delivery?.(native, this.persistentCommand(turn));
      if (delivery === 'uncertain') {
        this.deps.log.execution.recover(turn.id, 'confirmation', 'delivery_uncertain'); this.publishRecovery(sessionId); return;
      }
      if (delivery === 'accepted') { this.deps.log.execution.accepted(turn.id, controller.deliveredTurn?.(native, this.persistentCommand(turn)) ?? turn.native_turn_id); return; }
      if (delivery === 'completed') { this.deps.log.execution.update(turn.id, 'completed'); return; }
      if (delivery === 'dispatching') return;
      // The host journals before writing bytes. No host marker means no delivery.
      if (turn.phase === 'dispatching') this.deps.log.execution.update(turn.id, 'queued');
      if (turn.phase === 'accepted' || session.row.state !== 'settled' || session.parked.size || !controller.controls(native).prompt) return;
      const skill = await this.resolvePromptSkill(sessionId, turn.text, turn.options.skill);
      this.deps.log.execution.dispatching(turn.id);
      const resume = this.deps.log.execution.get('resume_after_restart:' + turn.id) === 'true';
      const text = resume ? 'The host or execution service restarted during this task. Continue from the saved conversation. Verify earlier side effects before repeating any write. Original request: ' + turn.text : turn.text;
      const input = skill && !skillMatchesText(skill, text) ? skill.invocation + ' ' + text : text;
      const sent = await controller.submit(native, input, this.persistentCommand(turn), skill);
      if (!sent) this.deps.log.execution.update(turn.id, 'queued');
      else this.deps.log.execution.attempt(turn.id);
    } catch (error) {
      // A path that refused the message outright sent nothing; anything else may have.
      const detail = error as { key?: string; refused?: boolean };
      const blocked = error instanceof SkillError || detail.refused === true;
      this.deps.log.execution.recover(turn.id, blocked ? 'blocked' : 'confirmation', error instanceof SkillError ? error.key : detail.refused ? 'native_rejected' : 'delivery_uncertain');
      this.publishRecovery(sessionId);
      this.notice(sessionId, 'warn', 'Terminal input needs attention.', detail.key ?? 'terminal.attention');
    } finally { this.persistentPumps.delete(sessionId); }
  }

  private publishRecovery(sessionId: string): void {
    const recovery = this.deps.log.execution.recovery(sessionId);
    const previous = this.deps.log.recentEvents(sessionId, 1, ['execution.recovery'])[0]?.payload as { status?: string; turn_id?: string } | undefined;
    if (recovery) this.deps.log.append('execution.recovery', sessionId, { turn_id: recovery.turn_id, status: recovery.status, reason: recovery.reason });
    else if (previous && !['resumed', 'cancelled'].includes(previous.status ?? '')) this.deps.log.append('execution.recovery', sessionId, { turn_id: previous.turn_id, status: 'resumed', reason: 'verified_progress' });
    this.deps.emit(event({ type: 'session.recovery', session_id: sessionId, session: this.describe(sessionId)! }));
  }

  async recoverPending(): Promise<void> {
    if (!this.deps.durable) return;
    this.executionReady = true;
    const ids = [...new Set(this.deps.log.execution.pending().map((turn) => turn.session_id))];
    // Bound startup pressure without limiting the number of already-running tasks.
    for (let at = 0; at < ids.length; at += 2) await Promise.all(ids.slice(at, at + 2).map((id) => this.recoverSession(id)));
  }

  private scheduleRecovery(sessionId: string): void {
    const turn = this.deps.log.execution.pending(sessionId)[0];
    if (!turn || this.shuttingDown) return;
    if (turn.attempts >= 4) {
      this.deps.log.execution.recover(turn.id, 'blocked', turn.reason === 'start_failed' ? 'start_failed' : 'retry_limit'); this.publishRecovery(sessionId); return;
    }
    const delays = this.deps.recoveryDelays ?? [5000, 15000, 60000];
    const timer = setTimeout(() => { this.recoveryTimers.delete(timer); void this.recoverSession(sessionId).catch((error) => this.deps.logger.error('execution recovery failed', { session_id: sessionId, error: String(error) })); }, delays[Math.max(0, turn.attempts - 1)] ?? 60000);
    this.recoveryTimers.add(timer); timer.unref();
  }

  private async recoverSession(sessionId: string): Promise<void> {
    const previous = this.recoveryTasks.get(sessionId);
    if (previous) return previous;
    const task = this.inspectAndRecover(sessionId);
    this.recoveryTasks.set(sessionId, task);
    try { await task; } finally { this.recoveryTasks.delete(sessionId); }
  }

  private async inspectAndRecover(sessionId: string): Promise<void> {
    if (this.shuttingDown || this.settingsChanging.has(sessionId) || this.durablePumps.has(sessionId)) return;
    const session = this.sessions.get(sessionId);
    const turn = this.deps.log.execution.pending(sessionId)[0];
    // An agent's shared server outlives the Runtime: its own journal says what was sent.
    if (session && turn && !this.persistentController(session) && this.inputController(session)) {
      if (['confirmation', 'blocked'].includes(turn.phase)) { this.publishRecovery(sessionId); return; }
      if (turn.phase === 'recovering') this.deps.log.execution.update(turn.id, 'dispatching');
      await this.pumpNative(sessionId); return;
    }
    if (session && turn && this.persistentController(session)) {
      const controller = this.persistentController(session)!;
      const native = session.row.agent_session_id!;
      if (['confirmation', 'blocked'].includes(turn.phase)) { this.publishRecovery(sessionId); return; }
      if (controller.controls(native).kill) {
        if (turn.phase === 'recovering') this.deps.log.execution.update(turn.id, 'dispatching');
        await this.pumpNative(sessionId); return;
      }
      const inspection = this.deps.inspectRecovery ? await this.deps.inspectRecovery(session.row, turn, this.deps.log.execution.tools(turn.id), this.terminalTranscripts.get(sessionId)) : { status: 'confirmation' as const, reason: 'delivery_uncertain' };
      if (inspection.status === 'completed') {
        this.deps.log.execution.update(turn.id, 'completed');
        await this.markSettled(sessionId, this.terminalTranscripts.get(sessionId) ?? null, inspection.result ?? null, inspection.is_error ? 'failed' : 'completed');
        return;
      }
      if ((turn.phase === 'queued' || inspection.status === 'continue') && controller.resume && await controller.resume(native)) {
        this.deps.log.execution.set('persistent_attempt:' + turn.id, turn.command_id + ':recovery:' + turn.attempts);
        if (turn.phase !== 'queued') this.deps.log.execution.set('resume_after_restart:' + turn.id, 'true');
        this.deps.log.execution.update(turn.id, 'queued');
        this.setState(session, 'settled');
        return;
      }
      this.deps.log.execution.recover(turn.id, inspection.status === 'missing' ? 'blocked' : 'confirmation', inspection.reason ?? 'delivery_uncertain');
      this.publishRecovery(sessionId); return;
    }
    if (!session || !turn || !this.runtimeDriven(session) || session.row.archived_at !== null || session.row.state === 'exited') return;
    if (turn.phase === 'queued') { await this.pumpDurable(sessionId); return; }
    if (turn.phase === 'confirmation' || turn.phase === 'blocked') { this.publishRecovery(sessionId); return; }
    // An agent that did not start never took the message: nothing was interrupted, and the
    // reason the Operator reads stays that one through every retry.
    const unstarted = turn.reason === 'start_failed';
    this.deps.log.execution.recover(turn.id, 'recovering', unstarted ? 'start_failed' : 'runtime_restart'); this.publishRecovery(sessionId);
    const recoveryId = this.deps.log.execution.turn(turn.id)!.recovery_id;
    if (turn.attempts >= 4) { this.deps.log.execution.recover(turn.id, 'blocked', unstarted ? 'start_failed' : 'retry_limit'); this.publishRecovery(sessionId); return; }
    if (unstarted) { this.deps.log.execution.update(turn.id, 'queued'); await this.pumpDurable(sessionId); return; }
    let inspection;
    try {
      inspection = this.deps.inspectRecovery
        ? await this.deps.inspectRecovery(session.row, turn, this.deps.log.execution.tools(turn.id), this.terminalTranscripts.get(sessionId))
        : { status: 'confirmation' as const, reason: 'delivery_uncertain' };
    } catch { inspection = { status: 'confirmation' as const, reason: 'inspection_failed' }; }
    if (this.shuttingDown) return;
    const current = this.deps.log.execution.turn(turn.id);
    if (current?.phase !== 'recovering' || current.recovery_id !== recoveryId || this.sessions.get(sessionId) !== session) return;
    if (inspection.status === 'completed') {
      if (turn.source === 'native') session.nativeTurnId = turn.id;
      else session.turnIds = [turn.id];
      this.onAgentEvent(sessionId, { type: 'agent.turn_completed', is_error: inspection.is_error === true, interrupted: false, result: inspection.result ?? null, duration_ms: Math.max(0, Date.now() - turn.created_at), cost_usd: null });
      this.publishRecovery(sessionId); return;
    }
    if (turn.source === 'native') {
      this.deps.log.execution.recover(turn.id, 'confirmation', 'native_turn_interrupted');
      this.publishRecovery(sessionId); return;
    }
    if (inspection.status !== 'continue') {
      this.deps.log.execution.recover(turn.id, inspection.status === 'missing' ? 'blocked' : 'confirmation', inspection.reason ?? 'delivery_uncertain');
      this.publishRecovery(sessionId); return;
    }
    this.deps.log.execution.set('resume_after_restart:' + turn.id, 'true');
    this.deps.log.execution.update(turn.id, 'queued', 'resume_after_restart');
    const context = inspection.evidence?.join('\n').slice(0, 8000) ?? '';
    this.deps.log.execution.set('recovery_context:' + turn.id, context);
    this.deps.log.append('execution.recovering', sessionId, { turn_id: turn.id, reason: 'runtime_restart', evidence: inspection.evidence ?? [] });
    await this.pumpDurable(sessionId);
  }

  async resolveRecovery(sessionId: string, recoveryId: string, action: 'continue' | 'cancel'): Promise<void> {
    const recovery = this.deps.log.execution.recovery(sessionId);
    if (!recovery || recovery.recovery_id !== recoveryId || recovery.status === 'recovering') throw new SessionRecoveryError();
    if (action === 'continue' && this.deps.log.execution.turn(recovery.turn_id)?.source === 'native') throw new SessionRecoveryError();
    if (action === 'cancel') {
      for (const turn of this.deps.log.execution.pending(sessionId)) this.deps.log.execution.update(turn.id, 'cancelled');
      this.deps.log.append('execution.cancelled', sessionId, { turn_id: recovery.turn_id });
      const ending = { turn_id: recovery.turn_id, is_error: true, interrupted: true, result: null, duration_ms: 0, cost_usd: null };
      const resultId = String(this.deps.log.append('turn.completed', sessionId, ending));
      this.deps.emit(event({ type: 'turn.completed', session_id: sessionId, ...ending, result_id: resultId }));
      this.deps.log.append('execution.recovery', sessionId, { turn_id: recovery.turn_id, status: 'cancelled', reason: 'runtime_restart' });
      this.settleIfIdle(sessionId);
    } else {
      const session = this.sessions.get(sessionId);
      const controller = session && this.inputController(session);
      // A message held for a terminal that had the conversation open runs only if the
      // Runtime may now take it over (ADR-0025).
      if (session && !controller && session.row.origin === 'terminal' && !this.takenOver(session)) {
        const route = this.terminalRoute(session, true);
        if (route.route !== 'runtime') throw route.route === 'none' ? routeError(route) : new SessionRecoveryError();
        this.beginTakeover(session);
      }
      if (session && controller) {
        const native = session.row.agent_session_id!;
        const hosted = this.persistentController(session) === controller;
        if (hosted && !controller.controls(native).kill && !await controller.resume?.(native)) throw new SessionRecoveryError();
        const input = hosted ? controller.inputControl?.(native) : undefined;
        if (input?.attention) await controller.switchInput?.(native, 'remote', input.generation);
        const turn = this.deps.log.execution.turn(recovery.turn_id)!;
        this.deps.log.execution.set('persistent_attempt:' + turn.id, turn.command_id + ':manual:' + newTurnId());
        this.deps.log.execution.update(turn.id, 'queued');
        this.setState(session, 'settled');
        await this.pumpNative(sessionId);
        this.publishRecovery(sessionId); return;
      }
      // Only work that was interrupted has anything to pick up; a message whose agent never
      // started goes to it as it was written.
      const interrupted = recovery.reason !== 'start_failed';
      if (interrupted) this.deps.log.execution.set('resume_after_restart:' + recovery.turn_id, 'true');
      this.deps.log.execution.update(recovery.turn_id, 'queued', interrupted ? 'resume_after_restart' : null);
      await this.pumpDurable(sessionId);
    }
    this.publishRecovery(sessionId);
  }

  private async submitImmediate(sessionId: string, text: string, options: TurnOptions = {}, requestId?: string, durableTurn?: ExecutionTurn): Promise<void> {
    const session = this.sessions.get(sessionId) ?? this.revive(sessionId);
    if (!session) return;
    if (session.row.origin === 'terminal' && !this.takenOver(session)) {
      // Hook feedback is not a user message, and resuming a transcript another
      // process still writes would split it (ADR-0002). Only the Runtime's own takeover
      // of a conversation nothing else holds runs here; native input is journaled and
      // needs the durable Runtime (ADR-0025).
      const route = this.terminalRoute(session, true);
      if (route.route !== 'runtime') {
        throw route.route === 'none' ? routeError(route) : routeError({ route: 'none', key: 'notice.promptUnavailable' });
      }
      rejectTerminalModes(options);
      this.beginTakeover(session);
    }

    const prepared = durableTurn ? this.deps.log.execution.get('prompt_settings:' + durableTurn.id) : null;
    const next: SavedSessionSettings | null = prepared ? JSON.parse(prepared) as SavedSessionSettings : this.promptSettings(session, options);
    const changing = next !== null;
    if (changing && (session.turnIds.length > 0 || session.parked.size > 0 || session.submitting > 0)) throw new SessionModeBusyError();

    const previous = session.submitWait;
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    session.submitWait = wait;
    session.submitting++;
    // A Stop or a kill can land during any wait below, the agent's start included. Once it
    // has, nothing more is done for this Turn.
    const abandoned = () => !!durableTurn && (this.shuttingDown || this.sessions.get(sessionId) !== session || this.deps.log.execution.turn(durableTurn.id)?.phase === 'cancelled');
    try {
      if (previous) await previous;
      const skill = await this.resolvePromptSkill(sessionId, text, options.skill);
      if (abandoned()) return;
      if (next && !prepared) await this.resolveSettings(session, next, options);
      if (abandoned()) return;
      if (session.row.archived_at !== null) this.setArchived(sessionId, false);
      session.titleRelease?.abort();
      const changed = next && Object.entries(next).some(([key, value]) => session.row[key as keyof SessionRow] !== value);
      if (changed) {
        if (session.nativeTurnId || retainsBackground(session.adapter?.background)) throw new SessionModeBusyError();
        // Resume the same native transcript with the new settings. Never change
        // modes underneath an active Turn, or start a second writer for it.
        if (session.adapter?.running && !session.stopping) await this.evict(session, 'idle');
        if (abandoned()) return;
        this.deps.log.setSessionSettings(sessionId, next);
        session.row = this.deps.log.getSession(sessionId)!;
      }
      if (abandoned()) return;
      if (durableTurn) this.deps.log.execution.attempt(durableTurn.id);
      const adapter = await this.ensureAdapter(session, abandoned);
      if (!adapter) return;
      if (abandoned()) {
        if (session.adapter === adapter) this.detach(session);
        await adapter.stop();
        return;
      }
      const turnId = durableTurn?.id ?? newTurnId();
      session.turnIds.push(turnId);
      session.lastActivity = Date.now();
      // A prompt queued behind a Park does not unblock it: the Session waits on the
      // Operator either way, and saying `working` would hide that.
      this.setState(session, session.parked.size > 0 ? 'parked' : 'working');
      const modes = { mode: session.row.mode, work_mode: session.row.work_mode, settings_revision: session.row.settings_revision,
        ...(changed ? { configured_model: session.row.model, reasoning_effort: session.row.reasoning_effort } : {}) };
      const attachments = options.attachments ?? [];
      this.deps.log.append(durableTurn && durableTurn.attempts > 0 ? 'execution.resumed' : 'turn.started', sessionId, { turn_id: turnId, text, ...modes, ...(attachments.length ? { attachments } : {}) });
      this.deps.emit(event({ type: 'turn.started', session_id: sessionId, turn_id: turnId, ...modes, ...(requestId ? { request_id: requestId } : {}) }));
      if (durableTurn) this.deps.log.execution.dispatching(turnId);
      const context = durableTurn ? this.deps.log.execution.get('recovery_context:' + turnId) : null;
      // A side chat's first message carries its boundary; the record keeps the Operator's words.
      const boundary = session.forkAdapter === adapter && !session.forkPrompted;
      if (boundary) session.forkPrompted = true;
      const request = boundary ? sideChatPrompt(text) : text;
      const input = durableTurn && (durableTurn.reason === 'resume_after_restart' || this.deps.log.execution.get('resume_after_restart:' + turnId) === 'true')
        ? 'The host or execution service restarted during this task. Resume this existing conversation. First verify current files, worktrees, command results, commits and PRs; do not repeat completed actions. If an external write outcome cannot be verified, ask the Operator before retrying. ' + (context ? 'Verified recovery evidence:\n' + context + '\n' : '') + 'Original request: ' + request
        : request;
      adapter.submit(skill && !skillMatchesText(skill, input) ? skill.invocation + ' ' + input : input, skill, boundary ? text : undefined, attachments.length ? attachments : undefined);
      if (adapter.queueDepth > 0) {
        this.notice(sessionId, 'info', `Queued behind ${adapter.queueDepth} earlier message(s); the agent takes one Turn at a time.`, 'notice.queued', {
          count: adapter.queueDepth,
        });
      }
    } finally {
      session.submitting--;
      if (session.submitWait === wait) session.submitWait = null;
      release();
    }
  }

  /**
   * Marks work complete, or reopens it, without changing its agent or runtime state.
   * Repeated requests retain the original archive time and still acknowledge their
   * own request id. Historical Sessions need not be brought into the live map.
   */
  setArchived(sessionId: string, archived: boolean, requestId: string | null = null, reason: SessionArchiveReason = 'manual'): SessionSummary {
    const live = this.sessions.get(sessionId);
    const row = live?.row ?? this.deps.log.getSession(sessionId);
    if (!row) throw new SessionNotFoundError(sessionId);
    if (archived && (
      (this.deps.durable && this.deps.log.execution.pending(sessionId).length > 0) ||
      (row.state !== 'settled' && row.state !== 'exited') ||
      (live && (live.parked.size > 0 || live.nativeTurnId || live.turnIds.length > 0 || live.submitting > 0))
    )) throw new SessionArchiveError();
    const at = archived ? row.archived_at ?? Date.now() : null;
    const archiveReason = archived ? reason : null;
    const changed = at !== row.archived_at || archiveReason !== row.archive_reason || (!archived && row.listed === 0);
    const updated = { ...row, archived_at: at, archive_reason: archiveReason, listed: archived ? row.listed : 1 };
    if (changed) {
      this.deps.log.setSessionArchived(sessionId, at, reason);
      if (!archived) this.deps.log.setSessionListed(sessionId);
      if (live) live.row = updated;
      this.deps.log.append(archived ? 'session.archived' : 'session.unarchived', sessionId, { archived_at: at, archive_reason: archiveReason });
    }
    const summary = live ? this.summarise(live) : this.summariseRow(updated);
    if (changed || requestId !== null) {
      this.deps.emit(event({
        type: archived ? 'session.archived' : 'session.unarchived',
        session_id: sessionId, session: summary, request_id: requestId,
      }));
    }
    if (changed && row.side_of === null) this.archiveSideChats(sessionId, archived, archived ? null : row.archived_at);
    return summary;
  }

  /**
   * A task's side chats go with it (ADR-0027): archived with it, and restored with it when
   * they were archived with it or after. One still at work stays as it is.
   */
  private archiveSideChats(sessionId: string, archived: boolean, archivedSince: number | null): void {
    for (const side of this.deps.log.listSideChats(sessionId)) {
      const restore = !archived && side.archived_at !== null && archivedSince !== null && side.archived_at >= archivedSince;
      if (archived ? side.archived_at !== null : !restore) continue;
      try {
        this.setArchived(side.id, archived);
      } catch (error) {
        if (!(error instanceof SessionArchiveError)) throw error;
      }
    }
  }

  /**
   * Stops the Turn in flight and keeps the Session. Returns false, having told the
   * Operator why, when there is nothing of ours to stop.
   */
  async notePlanExecution(sessionId: string): Promise<AgentMode | null> {
    const session = this.sessions.get(sessionId);
    if (session?.row.origin === 'daemon' && session.row.mode === 'plan') {
      const agent = session.row.agent_kind ?? CONFIG_DEFAULTS.agentKind;
      return this.applyModePolicy(session, this.deps.modeDefaults?.[agent] ?? null);
    }
    return session?.row.mode ?? null;
  }

  async interrupt(sessionId: string): Promise<boolean> {
    // Read before they are cancelled: what was waiting is what a Stop before delivery ends.
    const pending = this.deps.durable ? this.deps.log.execution.pending(sessionId) : [];
    const recovery = this.deps.durable ? this.deps.log.execution.recovery(sessionId) : null;
    for (const turn of pending) this.deps.log.execution.update(turn.id, 'cancelled');
    const session = this.require(sessionId);
    if (session.row.origin === 'terminal' && !this.runtimeDriven(session)) {
      if (session.stopping || !['working', 'parked'].includes(session.row.state)) {
        this.notice(sessionId, 'info', 'Nothing is running in that Session.', 'notice.nothingRunning');
        return false;
      }
      const agentId = session.row.agent_session_id;
      const controller = agentId ? this.deps.terminalController?.(view(session)) : undefined;
      if (!agentId || !controller?.controls(agentId).interrupt) {
        this.notice(sessionId, 'warn', 'This Session has no available remote Turn control.', 'notice.stopUnavailable');
        return false;
      }
      try {
        if (!await controller.interrupt(agentId)) {
          this.notice(sessionId, 'info', 'Nothing is running in that Session.', 'notice.nothingRunning');
          return false;
        }
        this.deps.logger.info('interrupting a terminal Turn', { session_id: sessionId });
        return true;
      } catch (error) {
        this.terminalControlFailed(session, error);
        return false;
      }
    }
    // A Turn the agent has: one Boss Agent gave it, or one it started itself from background work.
    const inFlight = !!session.nativeTurnId || session.turnIds.length > 0;
    if (session.adapter?.running && inFlight && session.adapter.interrupt()) {
      this.deps.logger.info('interrupting the Turn in flight', { session_id: sessionId });
      return true;
    }
    // The Stop came before the agent was given the prompt: while it was still starting,
    // say. Nothing will ever run that prompt now, so its Turn ends here.
    if (!inFlight && pending.length > 0) {
      await this.endUndelivered(session, pending[0]!, recovery);
      return true;
    }
    this.notice(sessionId, 'info', 'Nothing is running in that Session.', 'notice.nothingRunning');
    return false;
  }

  /**
   * Ends work a Stop caught before it reached the agent: a first prompt whose agent was
   * still starting, or a saved one waiting on recovery. It never ran, so its Turn ends
   * interrupted, as a Turn stopped mid-way does, and the task rests. Left alone it would
   * keep the state it had while that work was on its way, `working` for a first prompt,
   * with nothing left that could ever change it.
   */
  private async endUndelivered(session: LiveSession, head: ExecutionTurn, recovery: SessionRecovery | null): Promise<void> {
    const id = session.row.id;
    const ending = { turn_id: head.id, is_error: true, interrupted: true, result: null, duration_ms: Math.max(0, Date.now() - head.created_at), cost_usd: null };
    this.deps.log.transaction(() => {
      if (recovery) this.deps.log.append('execution.recovery', id, { turn_id: recovery.turn_id, status: 'cancelled', reason: recovery.reason });
      const resultId = String(this.deps.log.append('turn.completed', id, ending));
      // Settled even with a request still parked: the Stop retires those next, and their
      // unparking must not read as the Turn carrying on.
      this.setState(session, 'settled');
      this.deps.emit(event({ type: 'turn.completed', session_id: id, ...ending, result_id: resultId, pending_turns: 0 }));
    });
    // An agent being started for that prompt has nothing left to do. It is let go first, so
    // nothing it says on its way out, its id or a failed start, is taken for the task's. A
    // resident agent is left alone: it may be holding the task's background work.
    const starting = session.startingAdapter;
    const adapter = starting && session.adapter === starting && !session.stopping && !session.stopWait ? starting : null;
    if (adapter) {
      this.detach(session);
      session.stopping = true;
      const wait = adapter.stop().catch((error: unknown) => {
        this.deps.logger.warn('could not stop the agent started for a stopped prompt', { session_id: id, error: String(error) });
      });
      session.stopWait = wait;
      try { await wait; } finally { session.stopWait = null; session.stopping = false; }
    }
    this.publishRecovery(id);
  }

  /** Whether this Session has a Turn and an available way to stop it. */
  canInterrupt(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.stopping) return false;
    if (session.row.origin === 'terminal' && !this.runtimeDriven(session)) {
      return ['working', 'parked'].includes(session.row.state) && this.terminalControls(session).interrupt;
    }
    return !!session.adapter?.running && (!!session.nativeTurnId || session.turnIds.length > 0);
  }

  /* ── parking ─────────────────────────────────────────────────────────── */

  park(sessionId: string, approvalId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.publishSession(sessionId);
    session.parked.add(approvalId);
    session.lastActivity = Date.now();
    this.setState(session, 'parked');
  }

  unpark(sessionId: string, approvalId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.parked.delete(approvalId);
    for (const signal of this.settingsSignals.get(sessionId) ?? []) signal();
    session.lastActivity = Date.now();
    if (session.parked.size === 0 && session.row.state === 'parked') {
      // The tool now runs and the Turn carries on: working, not settled.
      this.setState(session, 'working');
    }
  }

  /**
   * A Terminal-origin Session reported coming to rest via its Stop hook.
   *
   * Awaits the transcript tail before announcing, so the Operator gets one message
   * that says what happened rather than a bare "settled" followed by a second one.
   * Nothing is blocked while this runs: the hook has already been acknowledged and
   * the agent has already moved on.
   *
   * The last message the hook passed on wins over the tail. The hook fires before the
   * agent has flushed that message to its transcript, so the tail then holds an
   * earlier one: a line from the middle of the Turn, or the previous Turn's answer.
   */
  async markSettled(
    sessionId: string,
    transcriptPath: string | null = null,
    lastMessage: string | null = null,
    outcome: TurnOutcome = 'completed',
    agentTurnId: string | null = null,
    planReady = false,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    // A conversation the Runtime runs reports its Turns through its own adapter.
    if (!session || session.row.origin !== 'terminal' || session.row.state === 'exited' || this.takenOver(session)) return;
    this.publishSession(sessionId);
    const turn = session.observedTurn ??= { id: null, completion: null, message: null };
    if (agentTurnId && turn.id && agentTurnId !== turn.id) return;
    const turnId = agentTurnId ?? turn.id;
    const said = lastMessage?.trim() || null;
    // Native observations and hooks describe the same Turn. Reserve its identity
    // before file I/O; persist it once the notification is recorded.
    if (turnId && this.terminalCompletions.get(sessionId) === turnId) return;
    if (turn.completion !== null && (turn.id !== null || agentTurnId !== null)) {
      if (!turn.message && said) turn.message = said;
      if (turnId) {
        turn.id = turnId;
        if (turn.completion === 'reported') this.terminalCompletions.set(sessionId, turnId);
      }
      return;
    }
    session.lastActivity = Date.now();
    if (session.parked.size > 0) return;
    turn.id = turnId;
    turn.completion = 'pending';
    turn.message = said;
    this.setState(session, 'settled');
    // A Turn stopped at the keyboard said nothing worth repeating: its last words are
    // from before the Operator stopped it.
    const tail = outcome === 'interrupted' ? null : (said ?? (transcriptPath ? this.readTail(sessionId, transcriptPath) : null));
    if (transcriptPath) this.noteTranscript(sessionId, transcriptPath);
    const [tailSummary, title, model] = transcriptPath || this.deps.readSessionTitle
      ? await Promise.all([tail, this.readTitle(session, transcriptPath), transcriptPath ? this.readModel(session, transcriptPath) : null])
      : [outcome === 'interrupted' ? null : said, null, null];
    if (this.sessions.get(sessionId) !== session || session.observedTurn !== turn || this.sessions.get(sessionId)?.row.state === 'exited') return;
    const summary = outcome === 'interrupted' ? null : (turn.message ?? tailSummary);
    // Claude Code titles a Session it runs in a terminal itself, and re-titles it on a
    // `/rename`, so each rest is the moment to look. A `/model` switch likewise.
    if (title !== null) this.applyTitle(session, title);
    if (model !== null) this.applyModel(session, model);
    // The summary is kept, not just noted: it is this Session's last word, and a
    // surface that opens later reads it back as `last_turn`.
    // Logged as a Turn's end is, so `lastTurn()` reads how it ended.
    const how = outcome === 'failed' ? { is_error: true } : outcome === 'interrupted' ? { is_error: true, interrupted: true } : {};
    const resultId = String(this.deps.log.append('session.settled', sessionId, { has_summary: summary !== null, summary, completion: true, ...how, ...(turn.id ? { agent_turn_id: turn.id } : {}) }));
    turn.completion = 'reported';
    if (turn.id) this.terminalCompletions.set(sessionId, turn.id);
    this.deps.emit(event({ type: 'session.settled', session_id: sessionId, summary, result_id: resultId, completion: true, ...(planReady ? { plan_ready: true } : {}), ...(outcome === 'completed' ? {} : { outcome }) }));
    await this.completeNativeDelivery(session);
  }

  /** The native Turn a delivered message started has ended: send the next one. */
  private async completeNativeDelivery(session: LiveSession, agentTurnId: string | null = null): Promise<void> {
    const controller = this.inputController(session);
    if (!controller) return;
    const pending = this.deps.log.execution.pending(session.row.id)[0];
    // A Turn named by the agent completes only the delivery that started it.
    if (pending?.phase === 'accepted' && (agentTurnId === null || pending.native_turn_id === agentTurnId)) {
      this.deps.log.execution.update(pending.id, 'completed');
      await controller.completed?.(session.row.agent_session_id!, this.persistentCommand(pending));
    }
    void this.pumpNative(session.row.id);
  }

  /**
   * The native agent says a Terminal-origin Session's latest Turn is over, though
   * its end was never reported here: a Stop hook that is not installed or was lost,
   * or a request retired after the Turn had already ended. Left alone the Session
   * would stay working until the Runtime restarted.
   *
   * Only the state is corrected. The Turn's result was not observed, so nothing is
   * announced and the Session's last recorded answer stands.
   */
  markAtRest(sessionId: string, agentTurnId: string, now = Date.now()): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.row.origin !== 'terminal' || session.stopping || session.parked.size > 0 || this.takenOver(session)) return false;
    if (session.row.state !== 'working') {
      // A delivered message's Turn may have ended unseen while the Session read as at rest.
      void this.completeNativeDelivery(session, agentTurnId);
      return false;
    }
    const observed = session.observedTurn;
    // A hook can report a newer Turn just before the native list shows it. Trust a
    // different Turn that is still open until it has been quiet for a while.
    if (observed && observed.completion === null && observed.id !== agentTurnId && now - session.lastActivity < TERMINAL_QUIET_MS) return false;
    if (observed?.id !== agentTurnId) session.observedTurn = { id: agentTurnId, completion: null, message: null };
    session.lastActivity = now;
    this.setState(session, 'settled');
    this.deps.logger.info('a terminal Session\'s Turn had already ended', { session_id: sessionId });
    this.deps.emit(event({ type: 'session.settled', session_id: sessionId, summary: null, completion: false }));
    void this.completeNativeDelivery(session, agentTurnId);
    return true;
  }

  planTurnIsCurrent(sessionId: string, turnId: string): boolean {
    const session = this.sessions.get(sessionId);
    return !!session && session.row.state === 'settled' && (session.observedTurn?.id == null
      ? this.terminalCompletions.get(sessionId) === turnId : session.observedTurn.id === turnId);
  }

  /** Where a Claude Code terminal Session's transcript is, to look for a Turn stopped at the keyboard. */
  noteTranscript(sessionId: string, transcriptPath: string | null): void {
    const session = this.sessions.get(sessionId);
    if (session && session.row.origin === 'terminal' && transcriptPath && transcriptPath !== session.transcriptPath) {
      session.transcriptPath = transcriptPath;
      this.terminalTranscripts.set(sessionId, transcriptPath);
    }
  }

  /** Updates names independently of Turn endings: agents often write them later. */
  async checkSessionTitles(now = Date.now()): Promise<void> {
    await Promise.all([this.checkHistoricalTitles(now), ...[...this.sessions.values()].map(async (session) => {
      if (session.row.state === 'exited' || session.awaitingAgentId || session.titleChecking) return;
      if (now - session.titleCheckedAt < 5_000) return;
      session.titleChecking = true;
      session.titleCheckedAt = now;
      try {
        const title = await this.readTitle(session, session.transcriptPath);
        const current = this.sessions.get(session.row.id);
        if (title !== null && current === session && current.row.state !== 'exited') this.applyTitle(session, title);
      } finally {
        session.titleChecking = false;
      }
    })]);
  }

  /** Finished Sessions stay out of the live map, so looking up a name cannot revive one. */
  private async checkHistoricalTitles(now: number): Promise<void> {
    const read = this.deps.readSessionTitle;
    if (!read || this.historicalTitlesChecking || now - this.historicalTitlesCheckedAt < 5_000) return;
    this.historicalTitlesChecking = true;
    this.historicalTitlesCheckedAt = now;
    try {
      await Promise.all(this.deps.log.listSessions({ includeExited: true }).map(async (row) => {
        if (row.state !== 'exited' || !row.agent_session_id) return;
        try {
          const title = await read({ agent: row.agent_kind, agentSessionId: row.agent_session_id, transcriptPath: null });
          const current = this.deps.log.getSession(row.id);
          if (title !== null && current?.state === 'exited' && current.agent_session_id === row.agent_session_id && !this.sessions.has(row.id)) {
            this.applyTitleRow(current, title);
          }
        } catch (error) {
          this.deps.logger.debug('could not read the session title', { session_id: row.id, error: String(error) });
        }
      }));
    } finally {
      this.historicalTitlesChecking = false;
    }
  }

  /**
   * Settles the terminal Sessions whose Turn the Operator stopped with Esc: working,
   * quiet for a while, and their transcript ending in the agent's interrupt mark. No
   * hook says so, and nothing else would until their next Turn ended.
   */
  async checkTerminalTurns(now = Date.now()): Promise<void> {
    const read = this.deps.readTranscriptInterrupted;
    if (!read) return;
    for (const session of [...this.sessions.values()]) {
      const path = session.transcriptPath;
      if (session.row.origin !== 'terminal' || session.row.agent_kind === 'codex' || session.row.state !== 'working' || !path) continue;
      if (session.parked.size > 0 || now - session.lastActivity < TERMINAL_QUIET_MS || this.takenOver(session)) continue;
      let interrupted: boolean;
      try {
        interrupted = await read(path);
      } catch {
        interrupted = false;
      }
      // Anything may have happened while the file was read.
      if (!interrupted || session.row.state !== 'working' || session.parked.size > 0 || this.sessions.get(session.row.id) !== session) continue;
      this.deps.logger.info('a terminal Session\'s Turn was stopped at the keyboard', { session_id: session.row.id });
      await this.markSettled(session.row.id, path, null, 'interrupted');
    }
  }

  private async readTitle(session: LiveSession, transcriptPath: string | null): Promise<string | null> {
    const read = this.deps.readTranscriptTitle;
    // Managed agents can acquire native names after their stream has closed.
    // Their transcripts are still never read here.
    if (session.awaitingAgentId) return null;
    const version = ++session.titleReadVersion;
    const agentSessionId = session.row.agent_session_id;
    try {
      const title = this.deps.readSessionTitle && agentSessionId
        ? await this.deps.readSessionTitle({ agent: session.row.agent_kind, agentSessionId, transcriptPath })
        : session.row.origin === 'terminal' && read && transcriptPath && session.row.agent_kind !== 'codex' ? await read(transcriptPath) : null;
      return version === session.titleReadVersion && agentSessionId === session.row.agent_session_id ? title : null;
    } catch (error) {
      this.deps.logger.debug('could not read the session title', { session_id: session.row.id, error: String(error) });
      return null;
    }
  }

  private async readModel(session: LiveSession, transcriptPath: string): Promise<string | null> {
    const read = this.deps.readTranscriptModel;
    // A Session Boss Agent runs says its model in-band, not through its transcript.
    if (!read || session.row.origin !== 'terminal' || session.row.agent_kind === 'codex') return null;
    try {
      return await read(transcriptPath);
    } catch (error) {
      this.deps.logger.debug('could not read the transcript model', { session_id: session.row.id, error: String(error) });
      return null;
    }
  }

  /**
   * Records the agent's own Title for a Session. Boss Agent writes and edits none (ADR-0011):
   * the agent's words go through as they are, only folded onto one line and capped so
   * that every surface can show them. Only a change is announced.
   */
  private applyTitle(session: LiveSession, raw: string, source: 'name' | 'preview' = 'name'): void {
    if (source === 'name' && normaliseTitle(raw) !== null) session.titleReadVersion++;
    session.row = this.applyTitleRow(session.row, raw, source);
  }

  private applyTitleRow(row: SessionRow, raw: string, source: 'name' | 'preview' = 'name'): SessionRow {
    const title = normaliseTitle(raw);
    if (title === null || title === row.title || (source === 'preview' && row.title !== null)) return row;
    // A side chat's preview is its boundary, and a name it shares with its task is the
    // task's, copied with the conversation (ADR-0027); neither names the side chat.
    if (row.side_of !== null && (source === 'preview' || title === (this.sessions.get(row.side_of)?.row ?? this.deps.log.getSession(row.side_of))?.title)) return row;
    this.deps.log.setSessionTitle(row.id, title);
    const updated = { ...row, title };
    const live = this.sessions.get(row.id);
    if (live?.row === row) live.row = updated;
    this.deps.log.append('session.titled', row.id, { title });
    if (row.listed !== 0) this.deps.emit(event({ type: 'session.titled', session_id: row.id, project: row.project, title }));
    return updated;
  }

  /**
   * Records the model the agent says it runs on, as it names it. Only a change is
   * announced: Claude Code says so again at the start of every Turn.
   */
  private applyModel(session: LiveSession, model: string): void {
    if (model === session.row.agent_model) return;
    this.deps.log.setSessionAgentModel(session.row.id, model);
    session.row = { ...session.row, agent_model: model };
    this.deps.log.append('session.model', session.row.id, { model });
    if (session.row.listed !== 0) this.deps.emit(event({ type: 'session.model', session_id: session.row.id, model }));
  }

  private async readTail(sessionId: string, transcriptPath: string): Promise<string | null> {
    const read = this.deps.readTranscriptTail;
    if (!read) return null;
    try {
      return await read(transcriptPath);
    } catch (error) {
      // The reader is contracted not to reject, but a notification must not be lost
      // to a transcript format changing shape underneath it.
      this.deps.logger.debug('could not read the transcript tail', { session_id: sessionId, error: String(error) });
      return null;
    }
  }

  /**
   * A Terminal-origin Session reported that it is over, via its `SessionEnd` hook.
   *
   * Nothing is stopped here, because there is nothing of ours to stop: the agent
   * belongs to a terminal we do not own and has already gone. This only records
   * that it is no longer watchable, so it stops appearing in the inventory.
   */
  markEnded(sessionId: string, reason: string | null): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.row.state === 'exited' || session.stopping || this.takenOver(session)) return;
    const waiting = this.deps.durable ? this.deps.log.execution.pending(sessionId).filter((turn) => turn.source !== 'native') : [];
    if (this.persistentController(session)) {
      for (const turn of waiting) this.deps.log.execution.update(turn.id, 'cancelled');
    } else if (waiting.length > 0 && this.inputController(session)) {
      // The terminal closed with messages still waiting for it. Its agent's shared
      // server outlives the terminal, so they are delivered there (ADR-0025).
      this.deps.logger.info('a terminal closed with messages waiting; delivering them to its agent\'s server', { session_id: sessionId });
      if (session.parked.size === 0) this.setState(session, 'settled');
      void this.pumpNative(sessionId);
      return;
    }
    this.recordExit(session, 'ended', reason);
  }

  /**
   * A Terminal-origin Session's Operator gave it a prompt, as its hook reported. It is
   * working from now until its next rest. Recorded as an observed Turn rather than a
   * `turn.started`, which is a prompt Boss Agent sent and carries its text. Native message
   * history is imported separately, without replaying lifecycle events.
   */
  markTurnStarted(sessionId: string, agentTurnId: string | null = null): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.row.origin !== 'terminal' || session.row.state === 'exited' || this.takenOver(session)) return;
    this.publishSession(sessionId);
    const observed = session.observedTurn;
    if (agentTurnId && (observed?.id === agentTurnId || this.terminalCompletions.get(sessionId) === agentTurnId)) return;
    if (session.row.state === 'working' && observed && observed.completion === null) {
      // A native signal may fill in the id a previous hook did not carry.
      if (agentTurnId && observed.id === null) {
        observed.id = agentTurnId;
        return;
      }
      if (!agentTurnId && observed.id !== null) return;
    }
    session.lastActivity = Date.now();
    if (session.parked.size > 0) return;
    session.observedTurn = { id: agentTurnId, completion: null, message: null };
    this.setState(session, 'working');
    // A Turn a delivered message started is that message's. An agent's shared server
    // can announce the Turn before it answers the request that started it; Boss Agent writes
    // only while the Session rests, so a Turn starting mid-delivery is the delivery's.
    const controller = this.inputController(session);
    const pending = controller ? this.deps.log.execution.pending(sessionId)[0] : undefined;
    const delivery = pending ? controller?.delivery?.(session.row.agent_session_id!, this.persistentCommand(pending)) : null;
    const delivered = !!pending && (delivery === 'accepted' || (delivery === 'dispatching' && controller !== this.persistentController(session)));
    const turnId = delivered && pending ? pending.id : newTurnId();
    if (delivered) this.deps.log.execution.accepted(turnId, agentTurnId);
    this.deps.log.append(delivered ? 'turn.started' : 'turn.observed', sessionId, { turn_id: turnId, ...(delivered && pending ? { text: pending.text } : {}) });
    // The mode the terminal runs this Turn in, as its hook just said (ADR-0025).
    const mode = this.agentAndMode(session.row).mode;
    this.deps.emit(event({ type: 'turn.started', session_id: sessionId, turn_id: turnId, observed: !delivered, ...(mode ? { mode } : {}) }));
  }

  /**
   * Remembers which process is a Terminal-origin Session's agent, from the parent of a
   * hook that is still waiting on us. Once is enough: a terminal that resumes the same
   * Session in a new process reopens its row, which forgets the old one.
   */
  noteAgentProcess(sessionId: string, hookParentPid: number): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.row.origin !== 'terminal') return;
    const { agent_pid: pid, agent_pid_start: start } = session.row;
    // Keep a verified identity while it runs. A fresh trusted hook can replace a
    // vanished agent or a generic Node wrapper remembered by an older Daemon.
    if (pid !== null && start !== null && this.processes.isRunning({ pid, start }) !== false &&
        (!this.processes.canSignal || this.processes.canSignal({ pid, start }))) return;
    const agent = this.processes.agentOf(hookParentPid);
    if (!agent) return;
    this.deps.log.setSessionAgentProcess(session.row.id, agent.pid, agent.start);
    session.row = { ...session.row, agent_pid: agent.pid, agent_pid_start: agent.start };
    this.refreshTerminalControls(sessionId);
  }

  /** Publishes changes in a terminal Session's verified control paths. */
  refreshTerminalControls(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.row.origin !== 'terminal' || session.row.state === 'exited') return;
    const controls = this.terminalControls(session);
    const controller = this.persistentController(session);
    const background = controller?.background?.(session.row.agent_session_id!);
    if (background) this.setBackground(session, background);
    const input = controller?.inputControl?.(session.row.agent_session_id!);
    const execution = this.executionOf(session);
    const snapshot = JSON.stringify({ controls, input, execution });
    if (controller) {
      this.deps.log.keyValueStore('persistent_sessions').set(sessionId, JSON.stringify({ agent_session_id: session.row.agent_session_id, input_control: input }));
      void this.pumpNative(sessionId);
    } else if (this.inputController(session) && this.deps.durable && this.deps.log.execution.pending(sessionId).length > 0) {
      void this.pumpNative(sessionId);
    }
    if (this.inputSnapshots.get(sessionId) === snapshot) return;
    this.inputSnapshots.set(sessionId, snapshot);
    session.controls = controls;
    if (session.row.listed !== 0) this.deps.emit(event({ type: 'session.controls', session_id: sessionId, controls, ...(execution ? { execution } : {}), ...(input ? { input_control: input } : {}) }));
  }

  /**
   * Keeps what each terminal Session can take current: a native server or a terminal
   * may have come or gone without a hook (ADR-0025). Delivers messages waiting on a
   * native path, and stops the Runtime's run of a conversation a terminal has reopened.
   */
  private checkTerminalInputs(): void {
    for (const session of [...this.sessions.values()]) {
      if (session.row.origin !== 'terminal' || session.row.state === 'exited' || session.stopping) continue;
      if (this.takenOver(session) && session.adapter?.running && this.holding(session, false)?.status === 'held') {
        this.noteForeignWriter(session.row.id);
        continue;
      }
      this.refreshTerminalControls(session.row.id);
    }
  }

  /**
   * Retires every Terminal-origin Session whose agent process is gone. A Parked one is
   * left alone whatever its process looks like: retiring it would abandon an Approval
   * the Operator may still be reading, and its hook's own socket says when it is gone
   * (ADR-0004).
   */
  checkTerminalProcesses(): void {
    for (const session of [...this.sessions.values()]) {
      const { origin, state, agent_pid: pid, agent_pid_start: start } = session.row;
      if (origin !== 'terminal' || state === 'exited' || session.stopping || pid === null || start === null || this.takenOver(session)) continue;
      // Hosted terminals verify the native child and its terminal binding. A
      // short-lived hook proxy is not their execution lifetime.
      if (this.persistentController(session)?.controls(session.row.agent_session_id!).kill) continue;
      if (session.parked.size > 0) continue;
      if (this.processes.isRunning({ pid, start }) !== false) continue;
      this.deps.logger.info('a terminal Session\'s agent is gone', { session_id: session.row.id, pid });
      if (this.persistentController(session) && this.deps.log.execution.pending(session.row.id).length) {
        this.setState(session, 'settled');
        if (this.executionReady) void this.recoverSession(session.row.id);
        continue;
      }
      this.recordExit(session, 'vanished', `pid ${pid}`);
    }
  }

  /* ── lifecycle ───────────────────────────────────────────────────────── */

  async kill(sessionId: string): Promise<boolean> {
    if (this.deps.durable) for (const turn of this.deps.log.execution.pending(sessionId)) this.deps.log.execution.update(turn.id, 'cancelled');
    const session = this.require(sessionId);
    if (session.row.origin === 'terminal' && !this.runtimeDriven(session)) return this.killTerminal(session);
    session.titleRelease?.abort();
    session.stopping = true;
    const wait = (async () => {
      if (session.adapter) await session.adapter.stop();
    })();
    session.stopWait = wait;
    try {
      await wait;
    } finally {
      session.stopWait = null;
      session.stopping = false;
    }
    this.detach(session);
    this.recordExit(session, 'killed', null, { reason: 'killed' });
    return true;
  }

  private terminalControls(session: LiveSession): SessionControls {
    if (this.takenOver(session)) return this.runtimeControls(session);
    const prompt = promptOf(this.terminalRoute(session), session.row.agent_session_id);
    if (session.row.state === 'exited') return { interrupt: false, kill: false, ...prompt };
    const native = session.row.agent_session_id
      ? this.deps.terminalController?.(view(session))?.controls(session.row.agent_session_id)
      : undefined;
    const agent = this.terminalProcess(session);
    return {
      interrupt: native?.interrupt === true,
      kill: native?.kill === true || (agent !== null && this.canSignalTerminal(agent)),
      ...prompt,
    };
  }

  /**
   * A Session the Runtime runs: what a task Boss Agent started can do, except that a cold
   * one cannot be resumed while another process has its conversation open.
   */
  private runtimeControls(session: LiveSession): SessionControls {
    const resident = !!(session.adapter || session.startingAdapter || session.submitting > 0);
    if (session.row.origin === 'daemon') {
      // Older surfaces read a task's controls as always available; only a resume waits.
      const held = !resident && this.holding(session, false)?.status === 'held';
      return { interrupt: true, kill: true, ...(held ? { prompt: false, prompt_reason: 'terminal_live' } : { prompt: true }) };
    }
    const exited = session.row.state === 'exited';
    if (resident && !exited) return { interrupt: true, kill: true, prompt: true };
    return { interrupt: !exited, kill: !exited, ...promptOf(this.takeoverRoute(session, false), session.row.agent_session_id) };
  }

  /** Every Session's advertised controls, whoever runs it. */
  private controlsFor(session: LiveSession): SessionControls {
    return session.row.origin === 'daemon' ? this.runtimeControls(session) : this.terminalControls(session);
  }

  /** Who runs this Session's next Turn; omitted for a task Boss Agent started, which is always the Runtime. */
  private executionOf(session: LiveSession): SessionExecution | undefined {
    if (session.row.origin === 'daemon') return undefined;
    if (this.takenOver(session)) return 'runtime';
    if (this.persistentController(session)) return 'persistent';
    return this.terminalRoute(session).route === 'runtime' ? 'runtime' : 'observed';
  }

  private terminalProcess(session: LiveSession): AgentProcess | null {
    const { agent_kind: kind, agent_pid: pid, agent_pid_start: start } = session.row;
    // A hook's ancestors can be a shared host. Only an explicitly identified
    // dedicated terminal agent is a process target.
    return kind === 'claude' && pid !== null && Number.isInteger(pid) && pid > 1 && pid !== process.pid && start !== null
      ? { pid, start } : null;
  }

  private canSignalTerminal(agent: AgentProcess): boolean {
    return !!this.processes.signal && (this.processes.canSignal?.(agent) ?? this.processes.isRunning(agent) === true);
  }

  private async killTerminal(session: LiveSession): Promise<boolean> {
    const id = session.row.id;
    if (session.stopping) return false;
    const controller = this.deps.terminalController?.(view(session));
    const agentId = session.row.agent_session_id;
    const native = agentId && controller?.controls(agentId).kill ? controller : undefined;
    const agent = this.terminalProcess(session);
    if (!native && (!agent || !this.canSignalTerminal(agent))) {
      this.notice(id, 'warn', 'This Session has no available verified control for ending it.', 'notice.killUnavailable');
      this.refreshTerminalControls(id);
      return false;
    }
    session.stopping = true;
    session.titleRelease?.abort();
    try {
      const killed = native ? await native.kill(agentId!) : await this.killTerminalProcess(agent!);
      if (!killed) {
        this.terminalControlFailed(session, new Error('the agent did not confirm its exit'));
        return false;
      }
      if (this.sessions.get(id) !== session) return false;
      this.recordExit(session, 'killed', null, { reason: 'killed' });
      return true;
    } catch (error) {
      this.terminalControlFailed(session, error);
      return false;
    } finally {
      session.stopping = false;
      this.refreshTerminalControls(id);
    }
  }

  private async killTerminalProcess(agent: AgentProcess): Promise<boolean> {
    if (!this.processes.signal?.(agent, 'SIGTERM')) return false;
    if (await this.waitForTerminalExit(agent, 2_000)) return true;
    // Recheck the start time before escalating, never signal a reused pid.
    if (!this.processes.signal(agent, 'SIGKILL')) return this.processes.isRunning(agent) === false;
    return this.waitForTerminalExit(agent, 1_000);
  }

  private async waitForTerminalExit(agent: AgentProcess, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    do {
      if (this.processes.isRunning(agent) === false) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    return this.processes.isRunning(agent) === false;
  }

  private terminalControlFailed(session: LiveSession, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    this.deps.logger.warn('terminal Session control failed', { session_id: session.row.id, error: detail });
    this.notice(session.row.id, 'warn', 'Could not confirm the terminal control request. Check the terminal and try again.', 'notice.terminalControlFailed');
  }

  /**
   * A task with nothing in flight is at rest, whatever its state last said. `working`
   * covers a prompt being prepared or a Turn with the agent. Corrects the state of a
   * Daemon-origin task that has neither, nor a request waiting on the
   * Operator, as a state-only settlement that announces nothing. Says whether it did.
   */
  settleIfIdle(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !this.runtimeDriven(session) || !BUSY_STATES.includes(session.row.state)) return false;
    if (session.nativeTurnId || session.turnIds.length > 0 || session.parked.size > 0 || session.submitting > 0 || session.stopping || session.stopWait) return false;
    if (this.deps.durable && this.deps.log.execution.pending(sessionId).some((turn) => IN_FLIGHT_PHASES.includes(turn.phase))) return false;
    this.setState(session, 'settled');
    this.deps.emit(event({ type: 'session.settled', session_id: sessionId, summary: null, completion: false }));
    return true;
  }

  /**
   * The net under the paths that settle a task or start its saved prompt themselves. A
   * task quiet for a while that still reads as busy with nothing in flight is settled, and
   * a saved prompt nothing is starting is started. Both are said at warn: each means a
   * path that should have done it did not.
   */
  private checkIdleTasks(now: number): void {
    for (const session of [...this.sessions.values()]) {
      const id = session.row.id;
      if (!this.runtimeDriven(session) || now - session.lastActivity < IDLE_TASK_GRACE_MS) continue;
      if (session.nativeTurnId || session.turnIds.length > 0 || session.stopping || session.stopWait || this.inPreparation(session)) continue;
      const head = this.deps.durable ? this.deps.log.execution.pending(id)[0] : undefined;
      if (head?.phase === 'queued') {
        if (this.shuttingDown) continue;
        this.deps.logger.warn('a saved prompt had nothing starting it; starting it now', { session_id: id, turn_id: head.id });
        this.pumpDurable(id).catch((error: unknown) => this.deps.logger.error('could not start a saved prompt', { session_id: id, error: String(error) }));
        continue;
      }
      const was = session.row.state;
      if (this.settleIfIdle(id)) this.deps.logger.warn('a task read as busy with nothing in flight; settled it', { session_id: id, state: was });
    }
  }

  /**
   * Whether a Turn or a settings change is on its way to this Session's agent. An agent
   * starting for a message reads settled until its Turn begins, and its last activity is
   * the previous Turn's, so only this says that it is not idle.
   */
  private inPreparation(session: LiveSession): boolean {
    const id = session.row.id;
    return session.submitting > 0 || this.durablePumps.has(id) || this.recoveryTasks.has(id)
      || this.settingsChanging.has(id) || this.promptSettingsChanging.has(id);
  }

  /**
   * Evicts Sessions that have been resident and idle for too long. Parked
   * Sessions are skipped unconditionally (ADR-0004). Retires the terminal Sessions
   * whose agents are gone, too, on the same beat.
   */
  async sweep(now = Date.now()): Promise<void> {
    this.retryTakeOvers();
    this.checkTerminalProcesses();
    this.checkTerminalInputs();
    await this.checkTerminalTurns(now);
    await this.checkSessionTitles(now);
    this.checkIdleTasks(now);
    const idleLimit = this.deps.config.idleTimeoutMs;
    for (const session of [...this.sessions.values()]) {
      if (!session.adapter || session.parked.size > 0 || session.stopping || session.titleRelease || retainsBackground(session.adapter.background)) continue;
      if (session.row.state === 'working' || this.inPreparation(session)) continue;
      if (now - session.lastActivity < idleLimit) continue;
      await this.evict(session, 'idle');
    }
  }

  /** Null unless a known background resource is the only reason to keep this Runtime. */
  residentHandoffCandidates(): LiveSession[] | null {
    if (!this.deps.durable || this.shuttingDown || this.hasSettingsChanges()
      || this.durablePumps.size || this.recoveryTasks.size || this.recoveryTimers.size || this.persistentPumps.size) return null;
    const candidates: LiveSession[] = [];
    let hasBackground = false;
    for (const session of this.sessions.values()) {
      const adapter = session.adapter;
      if (session.submitting || session.submitWait || session.stopWait || session.startingAdapter || session.stopping
        || session.nativeTurnId || session.parked.size || session.turnIds.length) return null;
      if (!adapter) continue;
      const bg = adapter.background;
      if (!adapter.running || !this.runtimeDriven(session) || session.row.state !== 'settled' || adapter.queueDepth
        || session.awaitingAgentId || !session.row.agent_session_id || adapter.agentSessionId !== session.row.agent_session_id
        || session.forkAdapter || session.titleRelease || session.titleChecking
        || (bg && (!bg.known || bg.report_pending))
        || retainsBackground(bg) !== retainsBackground(this.rowBackground(session.row))) return null;
      hasBackground ||= retainsBackground(bg);
      candidates.push(session);
    }
    return hasBackground ? candidates : null;
  }

  /** Called in the same synchronous turn as the eligibility check. */
  takeResidents(sessions: LiveSession[]): ResidentSessionHandle[] {
    return sessions.map((session) => {
      const adapter = session.adapter!;
      const queued: AgentEvent[] = [];
      session.unsubscribe?.();
      const unsubscribe = adapter.onEvent((item) => queued.push(item));
      session.unsubscribe = null;
      session.adapter = null;
      const build = session.adapterBuild ?? this.deps.build;
      session.adapterBuild = null;
      return { sessionId: session.row.id, nativeId: session.row.agent_session_id!, lastActivity: session.lastActivity, adapter, queued, unsubscribe, ...(build ? { build } : {}) };
    });
  }

  validateResidents(residents: readonly ResidentSessionHandle[]): void {
    for (const entry of residents) {
      const live = this.sessions.get(entry.sessionId);
      if (!live || live.adapter || live.row.agent_session_id !== entry.nativeId || live.row.state !== 'settled') {
        throw new Error('Resident Session identity changed during Runtime handoff');
      }
    }
  }

  adoptResidents(residents: readonly ResidentSessionHandle[], predecessor: import('@boss/protocol').BuildInfo | null = null): void {
    this.validateResidents(residents);
    // Replay before taking the listeners. A target that cannot consume an event
    // must leave both the durable cursor and the native process to its predecessor.
    this.previewingHandoff = true;
    try {
      this.deps.log.transaction(() => {
        for (const entry of residents) {
          const session = this.sessions.get(entry.sessionId)!;
          session.lastActivity = entry.lastActivity;
          session.awaitingAgentId = false;
          session.adapter = entry.adapter;
          // Handed over, whatever its build: an unknown one still names it older code.
          session.adapterBuild = entry.build ?? predecessor ?? { commit: null, dirty: true };
          for (const item of entry.queued) {
            if (session.adapter === entry.adapter) this.onAgentEvent(entry.sessionId, item);
          }
        }
      });
    } catch (error) {
      // shutdown() must not signal an adapter this candidate never acquired.
      for (const entry of residents) Object.assign(this.sessions.get(entry.sessionId)!, { adapter: null, adapterBuild: null });
      throw error;
    } finally { this.previewingHandoff = false; }
    for (const entry of residents) {
      const session = this.sessions.get(entry.sessionId)!;
      entry.unsubscribe();
      entry.queued.length = 0;
      if (session.adapter !== entry.adapter) continue; // exited between generations
      this.listen(session, this.takeOver(session, entry.adapter));
      void this.releaseIfIdle(session);
    }
  }

  private listen(session: LiveSession, adapter: AgentAdapter): void {
    session.unsubscribe = adapter.onEvent((item) => {
      if (session.adapter === adapter) this.onAgentEvent(session.row.id, item);
    });
  }

  /**
   * Has this generation's code take over an agent an earlier one handed over, keeping its
   * process (ADR-0021). Anything short of a clean takeover keeps the old adapter, and so
   * the agent's work, as it was. Runs with no listener on `adapter`, in one synchronous turn.
   */
  private takeOver(session: LiveSession, adapter: AgentAdapter): AgentAdapter {
    const take = this.deps.createAdapter.takeOver;
    if (!take || !session.adapterBuild || session.row.state !== 'settled') return adapter;
    let fresh: AgentAdapter | null = null;
    try {
      fresh = take(adapter);
    } catch (error) {
      this.deps.logger.warn('kept a handed-over agent on its own code', { session_id: session.row.id, error: String(error) });
    }
    if (!fresh) {
      this.deps.logger.debug('a handed-over agent waits for its takeover', { session_id: session.row.id });
      return adapter;
    }
    session.adapter = fresh;
    session.adapterBuild = null;
    this.deps.logger.info('this Desk code took over an agent', { session_id: session.row.id, agent_pid: fresh.pid ?? null });
    return fresh;
  }

  /** Agents whose takeover had to wait try again once they stand by with nothing in flight. */
  private retryTakeOvers(): void {
    if (!this.deps.createAdapter.takeOver) return;
    for (const session of this.sessions.values()) {
      const adapter = session.adapter;
      if (!adapter?.exportForHandover || !session.adapterBuild || !adapter.running || session.row.state !== 'settled' || session.stopping
        || session.submitting || session.submitWait || session.stopWait || session.nativeTurnId || session.parked.size || session.turnIds.length) continue;
      session.unsubscribe?.();
      session.unsubscribe = null;
      const taken = this.takeOver(session, adapter);
      this.listen(session, taken);
      // The page drops the older build it showed for this intern.
      if (taken !== adapter) this.deps.emit(event({ type: 'session.recovery', session_id: session.row.id, session: this.describe(session.row.id)! }));
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const signals of this.settingsSignals.values()) for (const signal of [...signals]) signal();
    for (const timer of this.recoveryTimers) clearTimeout(timer);
    this.recoveryTimers.clear();
    if (this.deps.durable) {
      for (const turn of this.deps.log.execution.pending()) {
        if (turn.phase === 'accepted' || turn.phase === 'dispatching') this.deps.log.execution.recover(turn.id, 'recovering', 'runtime_restart');
      }
      for (const session of this.sessions.values()) { session.unsubscribe?.(); session.unsubscribe = null; }
    }
    const stops = [...this.sessions.values()].map(async (session) => {
      session.titleRelease?.abort();
      if (!session.adapter) return;
      session.stopping = true;
      await session.adapter.stop();
      this.detach(session);
      this.deps.emit(
        event({ type: 'session.exited', session_id: session.row.id, reason: 'daemon_shutdown', detail: null }),
      );
    });
    await Promise.all(stops);
    if (this.deps.durable) await Promise.allSettled([...this.durablePumps.values(), ...this.recoveryTasks.values()]);
    await Promise.allSettled([...this.settingsChanging.values(), ...this.promptSettingsChanging.values()]);
  }

  /* ── queries ─────────────────────────────────────────────────────────── */

  findByAgentSessionId(agentSessionId: string): LiveSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.row.agent_session_id === agentSessionId) return session;
    }
    const row = this.deps.log.findSessionByAgentId(agentSessionId);
    if (!row || row.state === 'exited') return undefined;
    return this.track(row);
  }

  get(sessionId: string): LiveSessionView | undefined {
    const session = this.sessions.get(sessionId);
    return session ? view(session) : undefined;
  }

  /** Filter before limiting; archived work is ordered by its completion marker. */
  tasks(limit: number, archive: SessionArchiveFilter = 'unarchived'): SessionSummary[] {
    return this.deps.log.listTasks(limit, archive).map((row) => {
      const live = this.sessions.get(row.id);
      return live ? this.summarise(live) : this.summariseRow(row);
    });
  }

  /** One Session, live or finished; undefined when this Node never had it. */
  describe(sessionId: string): SessionSummary | undefined {
    const live = this.sessions.get(sessionId);
    if (live) return this.summarise(live);
    const row = this.deps.log.getSession(sessionId);
    return row ? this.summariseRow(row) : undefined;
  }

  /**
   * Every live Session, most recently active first; with `includeExited`, then the ones
   * that ended in the last day too, most recently ended first.
   */
  inventory(options: { includeExited?: boolean; now?: number } = {}): SessionSummary[] {
    const live = [...this.sessions.values()]
      .filter((session) => session.row.state !== 'exited' && session.row.archived_at === null && session.row.listed !== 0)
      .sort((a, b) => b.lastActivity - a.lastActivity)
      .map((session) => this.summarise(session));
    if (!options.includeExited) return live;
    const since = (options.now ?? Date.now()) - RECENTLY_EXITED_MS;
    const exited = this.deps.log.listRecentlyExited(since, RECENTLY_EXITED_MAX).map((row) => this.summariseRow(row));
    return [...live, ...exited];
  }

  /** Warm Sessions, excluding Parked ones, which do not count (ADR-0004). */
  warmCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.adapter?.running && session.parked.size === 0) count++;
    }
    return count;
  }

  /* ── internals ───────────────────────────────────────────────────────── */

  /** Null when `abandoned` says, after the waits, that the agent is no longer wanted. */
  private async ensureAdapter(session: LiveSession, abandoned: () => boolean = () => false): Promise<AgentAdapter | null> {
    // An evict or kill may be mid-stop, with stdin already closed but the
    // process not yet gone — `running` still reads true. Handing that dying
    // adapter a prompt loses it, so wait the stop out and start fresh.
    while (session.stopWait) await session.stopWait;
    if (session.row.state === 'exited') throw new SessionNotFoundError(session.row.id);
    if (session.adapter?.running) return session.adapter;
    if (session.adapter) this.detach(session);

    await this.makeRoom();
    await this.applyModePolicy(session, session.row.mode);
    if (abandoned()) return null;

    // A terminal conversation the Runtime takes over always continues its own transcript
    // (ADR-0025). Otherwise only a conversation that was handed a Turn has anything to
    // resume: an agent stopped while it started can leave an id with nothing behind it,
    // which a resume would refuse.
    const takeover = this.takenOver(session);
    // A side chat forks its source until its own conversation holds a message; only then
    // is there a conversation of its own to resume (ADR-0027).
    const forkFrom = session.row.side_of !== null && this.sideChats.get(session.row.id) === undefined ? this.forkSource(session.row) : null;
    const delivered = !forkFrom && (takeover || this.deps.log.recentEvents(session.row.id, 1, ['turn.started', 'execution.resumed']).length > 0);
    const resumeSessionId = delivered ? session.row.agent_session_id : null;
    if (!delivered && session.row.agent_session_id !== null) this.terminalTranscripts.delete(session.row.id);
    // A row from before agents had kinds ran on the original default, whatever the
    // default is now.
    const agentKind = session.row.agent_kind ?? CONFIG_DEFAULTS.agentKind;
    // Checked again now, not only when advertised: a terminal may have opened the
    // conversation since. Two processes writing one transcript would split it.
    let env: Record<string, string> = {};
    if (resumeSessionId) {
      const holding = this.holding(session, true);
      if (holding?.status === 'held') {
        // The terminal has it open after all: it is the terminal's again.
        if (takeover) this.yieldOwnership(session);
        throw new NativeSessionHeldError();
      }
      if (takeover) {
        if (holding?.status !== 'free') throw routeError({ route: 'none', key: 'notice.promptUnavailable' });
        env = holding.env ?? {};
      }
    }
    // The terminal's own last mode and model, never Boss Agent's managed ones (ADR-0022, ADR-0025).
    const native = takeover ? this.nativeSettings(session.row.id) : null;
    // An agent that cannot run says so, with its remedy, rather than crashing at start (ADR-0050).
    const problem = await this.deps.agentProblem?.(agentKind);
    if (problem) {
      // Kept in the task's history too, where its conversation shows it with its remedy.
      this.deps.log.append('agent.unavailable', session.row.id, { key: problem.key, params: problem.params });
      throw new AgentUnavailableError(problem.key, problem.params);
    }
    if (abandoned()) return null;
    const adapter = this.deps.createAdapter({
      agentKind,
      cwd: session.row.cwd,
      resumeSessionId,
      ...(forkFrom ? { forkFrom } : {}),
      requireResume: resumeSessionId !== null && (this.deps.durable || takeover || session.row.settings_revision > 0),
      titled: session.row.title !== null,
      model: native ? native.model ?? null : session.row.model ?? agentModelFor(this.deps.config, agentKind),
      mode: native ? native.permission_mode ?? null : session.row.mode,
      reasoningEffort: native ? null : session.row.reasoning_effort,
      workMode: native ? null : session.row.work_mode,
      hookCommand: this.deps.hookCommand,
      extraArgs: [],
      env,
    });
    session.adapter = adapter;
    session.adapterBuild = null;
    session.awaitingAgentId = true;
    session.forkAdapter = forkFrom ? adapter : null;
    session.forkPrompted = false;
    session.unsubscribe = adapter.onEvent((agentEvent) => { if (session.adapter === adapter) this.onAgentEvent(session.row.id, agentEvent); });
    this.deps.logger.info(forkFrom ? 'forking a side chat' : resumeSessionId ? 'resuming Session' : 'starting Session', {
      session_id: session.row.id,
      project: session.row.project,
      agent_session_id: resumeSessionId,
      ...(forkFrom ? { side_of: session.row.side_of, source_agent_session_id: forkFrom.agentSessionId, source_live: forkFrom.sourceLive } : {}),
    });
    session.startingAdapter = adapter;
    try {
      await adapter.start();
    } catch (error) {
      // An agent that never started is a crash like any other: the Session rests, cold,
      // and can be given its prompt again — rather than sitting at `working` for good.
      // Unless the agent's own exit has already said so.
      if (session.adapter === adapter) {
        this.detach(session);
        this.recordExit(session, 'crashed', error instanceof Error ? error.message : String(error));
        throw new AgentStartError(session.row.id, error);
      }
      throw error;
    } finally {
      if (session.startingAdapter === adapter) session.startingAdapter = null;
    }
    return adapter;
  }

  /**
   * The conversation a side chat's agent copies: its source's, as the agent knows it.
   * Read when the agent starts, so a source that has moved on is copied as it is now.
   */
  private forkSource(row: SessionRow): import('@boss/protocol').AgentFork {
    const source = this.sessions.get(row.side_of!)?.row ?? this.deps.log.getSession(row.side_of!);
    if (!source?.agent_session_id) throw new SideChatError('notice.sideChatUnavailable');
    return {
      agentSessionId: source.agent_session_id,
      transcriptPath: this.terminalTranscripts.get(source.id) ?? null,
      sourceLive: source.state === 'working' || source.state === 'parked',
    };
  }

  /** Applies a managed default and any capability fallback, persisting the effective mode. */
  private async applyModePolicy(session: LiveSession, requested: AgentMode | null): Promise<AgentMode | null> {
    if (session.row.origin !== 'daemon') return requested;
    const agentKind = session.row.agent_kind ?? CONFIG_DEFAULTS.agentKind;
    let mode = requested ?? this.deps.modeDefaults?.[agentKind] ?? null;
    if (mode && this.deps.resolveSessionMode) {
      try {
        const resolved = await this.deps.resolveSessionMode({
          agentKind,
          cwd: session.row.cwd,
          model: session.row.model,
          mode,
        });
        if (this.deps.modes[agentKind]?.includes(resolved)) mode = resolved;
        else this.deps.logger.warn('managed mode resolver returned an unsupported mode', { session_id: session.row.id, agent: agentKind, mode: resolved });
      } catch (error) {
        this.deps.logger.debug('could not resolve managed mode capabilities', { session_id: session.row.id, agent: agentKind, error: String(error) });
      }
    }
    if (mode !== session.row.mode) {
      this.deps.log.setSessionModes(session.row.id, mode, session.row.work_mode);
      session.row = { ...session.row, mode, settings_revision: this.deps.log.getSession(session.row.id)!.settings_revision };
    }
    return mode;
  }

  /**
   * Records that a Session's agent went away. Killed, ended or vanished, the Session is
   * over and no longer held; after anything else it rests, cold, and the next Turn
   * resumes it. `logged` is what the event log keeps, where that says more.
   */
  private recordExit(
    session: LiveSession,
    reason: SessionExitReason,
    detail: string | null,
    logged: Record<string, unknown> = { reason, detail },
  ): void {
    const over = endsSession(reason);
    const background = this.rowBackground(session.row);
    if (background?.known && retainsBackground(background)) this.setBackground(session, backgroundGone(background));
    this.setState(session, over ? 'exited' : 'settled');
    this.deps.log.append('session.exited', session.row.id, logged);
    this.deps.emit(event({ type: 'session.exited', session_id: session.row.id, reason, detail }));
    if (over) {
      this.sessions.delete(session.row.id);
    }
    // A terminal conversation that has ended may still be continued from here
    // (ADR-0025); say so, since an exit alone leaves the old prompt control standing.
    if (session.row.origin === 'terminal' && session.row.listed !== 0) {
      const execution = this.executionOf(session);
      this.deps.emit(event({ type: 'session.controls', session_id: session.row.id, controls: this.controlsFor(session), ...(execution ? { execution } : {}) }));
    }
  }

  /** Enforces the warm cap before adding another resident agent. */
  private async makeRoom(): Promise<void> {
    if (this.warmCount() < this.deps.config.maxWarmSessions) return;
    const candidates = [...this.sessions.values()]
      .filter(
        (session) =>
          session.adapter?.running &&
          session.parked.size === 0 &&
          !session.stopping &&
          !session.titleRelease &&
          !retainsBackground(session.adapter.background) &&
          session.row.state !== 'working' &&
          !this.inPreparation(session),
      )
      .sort((a, b) => a.lastActivity - b.lastActivity);
    const victim = candidates[0];
    if (!victim) {
      // Everything resident is starting, mid-Turn or Parked, and none of them may be
      // stopped. Going over the cap is the lesser evil: the alternative is refusing
      // the Operator's work.
      //
      // This is the ordinary case now rather than the exceptional one. A finished
      // task releases its agent immediately, so the only resident Sessions left are
      // ones actually doing something — which makes `maxWarmSessions` a bound on
      // *idle* residency, and no bound at all on how many tasks run at once. Said
      // at debug because it describes normality, not a problem.
      this.deps.logger.debug('running more Sessions than the warm cap; all of them are busy', {
        warm: this.warmCount(),
        cap: this.deps.config.maxWarmSessions,
      });
      return;
    }
    await this.evict(victim, 'capacity');
  }

  /**
   * Lets a finished task's agent go, rather than holding it warm.
   *
   * The warm pool buys a fast *follow-up* Turn — ~80 ms against ~6 s cold — and a
   * task gets no follow-up: the Operator answers its cards and reads its result, and
   * that is the whole interaction. So residency after the last Turn buys nothing and
   * costs a resident agent process, which is what stops several tasks running at
   * once on a machine with finite memory.
   *
   * An outstanding name gets a bounded grace period after the result, since closing
   * its pipe immediately can lose it. The transcript survives either way, and the
   * next prompt resumes the same Session.
   */
  private async releaseIfIdle(session: LiveSession): Promise<void> {
    if (this.previewingHandoff) return;
    if (!session.adapter?.running || session.stopping || retainsBackground(session.adapter.background)) return;
    if (session.nativeTurnId || session.turnIds.length || session.submitting) return;
    // Parked Sessions are exempt unconditionally (ADR-0004): one may be mid-Turn
    // with a hook of ours still blocked on the Operator.
    if (session.parked.size > 0) return;
    if (!this.runtimeDriven(session)) return;
    const adapter = session.adapter;
    try {
      // An adapter says when a Title is still coming, including a name that will replace a
      // preview already shown, and answers at once when nothing is (ADR-0021).
      if (adapter.waitForTitle) {
        const controller = new AbortController();
        session.titleRelease?.abort();
        session.titleRelease = controller;
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, this.deps.titleGraceMs ?? 60_000);
        timer.unref();
        try {
          await adapter.waitForTitle(controller.signal);
        } finally {
          clearTimeout(timer);
          if (session.titleRelease === controller) session.titleRelease = null;
        }
        if (controller.signal.aborted && !timedOut) return;
      }
      if (session.adapter !== adapter || !adapter.running || session.stopping || session.submitting > 0 || session.turnIds.length > 0 || session.nativeTurnId || session.parked.size > 0 || retainsBackground(adapter.background)) return;
      await this.evict(session, 'finished');
    } catch (error) {
      this.deps.logger.warn('could not release a finished Session', {
        session_id: session.row.id,
        error: String(error),
      });
    }
  }

  /** Whether an intern on this agent is at work: starting, working or waiting on the Boss. */
  kindAtWork(kind: string): boolean {
    for (const session of this.sessions.values()) {
      if ((session.row.agent_kind ?? CONFIG_DEFAULTS.agentKind) !== kind) continue;
      if (['starting', 'working', 'parked'].includes(session.row.state)) return true;
    }
    return false;
  }

  /** Stops every agent process of a kind, its executable about to go; each task rests and resumes later (ADR-0050). */
  async stopAgentsOf(kind: string): Promise<void> {
    const stopping: Promise<void>[] = [];
    for (const session of this.sessions.values()) {
      if ((session.row.agent_kind ?? CONFIG_DEFAULTS.agentKind) !== kind || !session.adapter?.running) continue;
      stopping.push(this.evict(session, 'removed').catch((error: unknown) => {
        this.deps.logger.warn('could not stop an agent whose executable is being removed', { session_id: session.row.id, error: String(error) });
      }));
    }
    await Promise.all(stopping);
  }

  private async evict(session: LiveSession, why: 'idle' | 'capacity' | 'finished' | 'removed'): Promise<void> {
    this.deps.logger.info('evicting warm Session', { session_id: session.row.id, why });
    const adapter = session.adapter;
    session.stopping = true;
    const wait = (async () => {
      try {
        if (adapter) await adapter.stop();
      } finally {
        session.stopping = false;
        session.stopWait = null;
      }
    })();
    session.stopWait = wait;
    await wait;
    // A prompt that arrived during the stop has replaced the adapter; this
    // eviction then applies only to the process it stopped, not the Session.
    // (A null adapter is not a replacement: the expected-exit path detaches.)
    if (session.adapter !== null && session.adapter !== adapter) return;
    // A kill that landed during the stop has already ended the Session; settling it
    // now would undo that in the log.
    if (session.row.state === 'exited') return;
    this.detach(session);
    // Cold, not gone: the transcript survives and the next Turn resumes it.
    this.recordExit(session, 'evicted', why, { reason: 'evicted', why });
  }

  private onAgentEvent(sessionId: string, agentEvent: AgentEvent): void {
    if (agentEvent.type === 'agent.diagnostic') {
      const session = this.sessions.get(sessionId);
      this.deps.logger[agentEvent.level](agentEvent.message, { ...agentEvent.fields,
        session_id: sessionId, agent_session_id: session?.row.agent_session_id ?? null,
        turn_id: session?.nativeTurnId ?? session?.turnIds[0] ?? null });
      return;
    }
    if (this.deps.durable) this.deps.log.transaction(() => this.applyAgentEvent(sessionId, agentEvent));
    else this.applyAgentEvent(sessionId, agentEvent);
    for (const signal of [...(this.settingsSignals.get(sessionId) ?? [])]) signal();
  }

  /**
   * A side chat's agent took a message in its fork, so the fork is a conversation of its
   * own now, and every later start resumes it rather than forking again (ADR-0027).
   */
  private noteSideChatConversation(session: LiveSession): void {
    const adapter = session.forkAdapter;
    if (session.row.side_of === null || !adapter || adapter !== session.adapter) return;
    const id = adapter.agentSessionId ?? session.row.agent_session_id;
    if (!id) return;
    this.sideChats.set(session.row.id, id);
    session.forkAdapter = null;
  }

  private applyAgentEvent(sessionId: string, agentEvent: Exclude<AgentEvent, { type: 'agent.diagnostic' }>): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const turnId = session.nativeTurnId ?? session.turnIds[0] ?? 'unknown';

    switch (agentEvent.type) {
      case 'agent.background_changed': {
        this.setBackground(session, agentEvent.background);
        // A snapshot may retire the last retained resource between Turns.
        if (!retainsBackground(agentEvent.background)) void this.releaseIfIdle(session);
        break;
      }
      case 'agent.native_turn_started': {
        if (session.nativeTurnId) break;
        const id = this.deps.durable
          ? this.deps.log.execution.acceptNativeTurn(newTurnId(), sessionId, agentEvent.native_turn_id).id : newTurnId();
        if (this.deps.durable && this.deps.log.execution.turn(id)?.phase === 'completed') break;
        session.nativeTurnId = id;
        session.lastActivity = Date.now();
        session.titleRelease?.abort();
        this.setState(session, session.parked.size ? 'parked' : 'working');
        this.deps.log.append('turn.observed', sessionId, { turn_id: id, source: 'native' });
        this.deps.emit(event({ type: 'turn.started', session_id: sessionId, turn_id: id, trigger: 'native' }));
        break;
      }
      case 'agent.notice': {
        this.notice(sessionId, agentEvent.level, agentEvent.text, agentEvent.key, agentEvent.params);
        break;
      }
      case 'agent.ready': {
        if (agentEvent.transcript_path) this.terminalTranscripts.set(sessionId, agentEvent.transcript_path);
        if (agentEvent.transcript_path && session.row.origin === 'terminal') session.transcriptPath = agentEvent.transcript_path;
        session.awaitingAgentId = false;
        this.deps.log.setSessionAgentId(sessionId, agentEvent.agent_session_id);
        session.row = { ...session.row, agent_session_id: agentEvent.agent_session_id };
        // A taken-over conversation's terminal process is gone; the Runtime's own runs it now,
        // and a stale identity must not retire the Session (ADR-0025).
        if (session.row.origin === 'terminal' && session.row.agent_pid !== null) {
          this.deps.log.clearSessionAgentProcess(sessionId);
          session.row = { ...session.row, agent_pid: null, agent_pid_start: null };
        }
        this.deps.logger.debug('agent reported its session id', {
          session_id: sessionId,
          agent_session_id: agentEvent.agent_session_id,
        });
        break;
      }
      case 'agent.titled': {
        this.applyTitle(session, agentEvent.title, agentEvent.source);
        break;
      }
      case 'agent.permission_mode': {
        // A takeover's next resume keeps the mode the conversation is in now.
        if (session.row.origin === 'terminal') this.noteNativeSettings(sessionId, { permissionMode: agentEvent.mode });
        break;
      }
      case 'agent.model': {
        this.applyModel(session, agentEvent.model);
        break;
      }
      case 'agent.text': {
        session.lastActivity = Date.now();
        this.deps.log.append('turn.output', sessionId, { turn_id: turnId, text: agentEvent.text });
        this.deps.emit(event({ type: 'turn.output', session_id: sessionId, turn_id: turnId, text: agentEvent.text }));
        break;
      }
      case 'agent.text_delta': {
        // A preview of text that will arrive whole on agent.text, so it is passed on
        // and not recorded: logging every fragment would store each answer twice over.
        session.lastActivity = Date.now();
        this.deps.emit(event({ type: 'turn.delta', session_id: sessionId, turn_id: turnId, text: agentEvent.text }));
        break;
      }
      case 'agent.background': {
        if (this.deps.durable && turnId !== 'unknown') {
          if (agentEvent.state === 'started') this.deps.log.execution.tool(turnId, 'background:' + agentEvent.task_id, 'background_agent', {});
          else this.deps.log.execution.finishTool(turnId, 'background:' + agentEvent.task_id);
        }
        break;
      }
      case 'agent.turn_accepted': {
        if (this.deps.durable && turnId !== 'unknown') this.deps.log.execution.accepted(turnId, agentEvent.native_turn_id);
        this.noteSideChatConversation(session);
        break;
      }
      case 'agent.tool_completed': {
        if (this.deps.durable) this.deps.log.execution.finishTool(turnId, agentEvent.tool_use_id);
        break;
      }
      case 'agent.tool_use': {
        if (this.deps.durable) this.deps.log.execution.tool(turnId, agentEvent.tool_use_id ?? newTurnId(), agentEvent.tool_name, agentEvent.input);
        session.lastActivity = Date.now();
        // The tool's name and a cut-down copy of its input, so a surface can say what it
        // is doing: never the input itself, which can be a whole file. An Approval for
        // it is recorded in full anyway.
        const input = activityInput(agentEvent.input);
        const activity = { turn_id: turnId, tool_name: agentEvent.tool_name, ...(input ? { tool_input: input } : {}) };
        this.deps.log.append('turn.activity', sessionId, activity);
        this.deps.emit(event({ type: 'turn.activity', session_id: sessionId, ...activity }));
        break;
      }
      case 'agent.input_undelivered': {
        // The agent was stopped without ever taking this message, as its transcript and
        // history show. Once, the message goes back on the queue: the exit's recovery
        // hands it to a fresh process. A second miss fails the Turn as before.
        const turn = this.deps.durable && turnId !== 'unknown' ? this.deps.log.execution.turn(turnId) : undefined;
        if (turn && turn.source !== 'native' && !['completed', 'cancelled'].includes(turn.phase)
          && this.deps.log.execution.get('redelivered:' + turnId) !== 'true') {
          this.deps.log.execution.set('redelivered:' + turnId, 'true');
          this.deps.log.execution.update(turnId, 'queued', 'input_undelivered');
          this.deps.log.append('execution.recovering', sessionId, { turn_id: turnId, reason: 'input_undelivered' });
          if (session.nativeTurnId) session.nativeTurnId = null;
          else session.turnIds.shift();
          this.deps.logger.warn('delivering an unconfirmed message again', { session_id: sessionId, turn_id: turnId });
          break;
        }
        this.notice(sessionId, 'warn', 'The agent did not confirm this message, so the Session was stopped. Send it again.', 'notice.terminalInputUnconfirmed');
        this.applyAgentEvent(sessionId, { type: 'agent.turn_completed', is_error: true, interrupted: false, result: null,
          duration_ms: turn ? Math.max(0, Date.now() - turn.created_at) : 0, cost_usd: null });
        break;
      }
      case 'agent.turn_completed': {
        if (this.deps.durable && this.shuttingDown) break;
        if (this.deps.durable && turnId === 'unknown') break;
        if (this.deps.durable) this.deps.log.execution.update(turnId, 'completed');
        const pendingTurns = this.deps.durable ? this.deps.log.execution.pending(sessionId).length : Math.max(0, session.turnIds.length - (session.nativeTurnId ? 0 : 1));
        // Planning mode also produces questions and progress replies between
        // background wakeups. Only the agent's explicit plan offers execution.
        const plan = !agentEvent.is_error && !agentEvent.interrupted && pendingTurns === 0 && session.parked.size === 0
          && agentEvent.plan?.trim() ? agentEvent.plan : null;
        session.lastActivity = Date.now();
        const resultId = String(this.deps.log.append('turn.completed', sessionId, {
          turn_id: turnId,
          is_error: agentEvent.is_error,
          interrupted: agentEvent.interrupted,
          duration_ms: agentEvent.duration_ms,
          result: agentEvent.result,
          cost_usd: agentEvent.cost_usd,
          ...(plan ? { plan } : {}),
        }));
        this.deps.emit(
          event({
            type: 'turn.completed',
            result_id: resultId,
            ...(plan ? { plan_ready: true } : {}),
            session_id: sessionId,
            turn_id: turnId,
            is_error: agentEvent.is_error,
            interrupted: agentEvent.interrupted,
            result: agentEvent.result,
            duration_ms: agentEvent.duration_ms,
            cost_usd: agentEvent.cost_usd,
            pending_turns: pendingTurns,
          }),
        );
        if (session.nativeTurnId) session.nativeTurnId = null;
        else session.turnIds.shift();
        // Another Turn may be queued behind this one; settling now would evict
        // the adapter and destroy that queued prompt.
        if (session.turnIds.length === 0 && session.parked.size === 0) {
          if (this.deps.durable && pendingTurns > 0) { queueMicrotask(() => void this.pumpDurable(sessionId)); break; }
          this.setState(session, 'settled');
          if (plan) this.deps.onPlan?.(sessionId, turnId, plan);
          // No summary: this Session's closing text just went out on turn.completed,
          // which is the stream we own. Reading it back off disk would say it twice.
          this.deps.emit(event({ type: 'session.settled', session_id: sessionId, summary: null, completion: false }));
          void this.releaseIfIdle(session);
        }
        break;
      }
      case 'agent.request': {
        session.lastActivity = Date.now();
        const { type: _type, ...request } = agentEvent;
        if (!session.adapter || !this.deps.onAgentRequest) {
          // Nobody to park it with. Hand it back rather than leave the agent waiting on
          // a request no Operator will ever see — or answer it ourselves (ADR-0011).
          session.adapter?.handBack(request.request_id, 'Boss Agent has nowhere to forward this request');
          break;
        }
        this.deps.onAgentRequest(view(session), session.adapter, request);
        break;
      }
      case 'agent.request_withdrawn': {
        this.deps.onAgentRequestWithdrawn?.(sessionId, agentEvent.request_id);
        break;
      }
      case 'agent.stderr': {
        this.deps.logger.debug('agent stderr', { session_id: sessionId, text: agentEvent.text });
        break;
      }
      case 'agent.protocol_error': {
        this.deps.logger.warn('agent stream not understood', { session_id: sessionId, detail: agentEvent.detail });
        this.deps.log.append('agent.protocol_error', sessionId, { detail: agentEvent.detail });
        break;
      }
      case 'agent.exited': {
        const expected = session.stopping;
        this.detach(session);
        if (!expected) {
          // The adapter's own safety stop releases the process, as eviction does: the
          // agent did not crash, and the next prompt resumes the transcript.
          const stopped = typeof agentEvent.stop_reason === 'string' && agentEvent.stop_reason !== '';
          const reason = stopped ? 'evicted' : agentEvent.code === 0 ? 'completed' : 'crashed';
          const detail = stopped ? agentEvent.stop_reason! : agentEvent.signal ?? (agentEvent.code === null ? null : `exit ${agentEvent.code}`);
          this.recordExit(session, reason, detail, { ...agentEvent, reason, detail });
          // A native wakeup may have interrupted an already-pasted delivery.
          // Keep that receipt uncertain when the process dies; never silently
          // drop it or re-paste it as if it had not reached the terminal.
          if (this.deps.durable && !this.shuttingDown && this.deps.log.execution.pending(sessionId).length) {
            queueMicrotask(() => void this.recoverSession(sessionId).catch((error) => this.deps.logger.error('execution recovery failed', { session_id: sessionId, error: String(error) })));
          }
        }
        break;
      }
    }
  }

  private detach(session: LiveSession): void {
    session.titleRelease?.abort();
    session.titleRelease = null;
    session.unsubscribe?.();
    session.unsubscribe = null;
    session.adapter = null;
    session.adapterBuild = null;
    session.turnIds = [];
    session.nativeTurnId = null;
    session.awaitingAgentId = false;
  }

  private track(row: SessionRow): LiveSession {
    const existing = this.sessions.get(row.id);
    if (existing) return existing;
    const session = this.untracked(row);
    this.sessions.set(row.id, session);
    return session;
  }

  /** A Session's live shape without holding it: for reading what it could do. */
  private untracked(row: SessionRow): LiveSession {
    return {
      row,
      adapter: null,
      turnIds: [],
      submitting: 0,
      submitWait: null,
      parked: new Set(),
      lastActivity: row.last_activity_at,
      unsubscribe: null,
      stopping: false,
      stopWait: null,
      awaitingAgentId: false,
      transcriptPath: row.origin === 'terminal' ? this.terminalTranscripts.get(row.id) ?? null : null,
      titleRelease: null,
      titleCheckedAt: 0,
      titleChecking: false,
      titleReadVersion: 0,
      observedTurn: null,
      controls: { interrupt: false, kill: false, prompt: false },
    };
  }

  private require(sessionId: string): LiveSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    return session;
  }

  private setState(session: LiveSession, state: SessionState): void {
    if ((state === 'working' || state === 'parked') && session.row.archived_at !== null) this.setArchived(session.row.id, false);
    if (session.row.state === state) {
      this.deps.log.touchSession(session.row.id);
      return;
    }
    session.row = { ...session.row, state };
    this.deps.log.setSessionState(session.row.id, state);
  }

  /** `text` is the English of catalog message `key`, which is what surfaces translate. */
  private notice(sessionId: string | null, level: 'info' | 'warn' | 'error', text: string, key: string, params: Record<string, string | number> = {}, requestId?: string): void {
    this.deps.emit(event({ type: 'notice', session_id: sessionId, level, text, request_id: requestId ?? null, key, params }));
  }

  private summarise(session: LiveSession): SessionSummary {
    const residency: SessionResidency = session.adapter?.running ? 'warm' : 'cold';
    const input = this.persistentController(session)?.inputControl?.(session.row.agent_session_id!);
    const older = residency === 'warm' && session.adapterBuild && this.deps.build && session.adapterBuild.commit !== this.deps.build.commit ? session.adapterBuild : null;
    return {
      ...this.summariseRow(session.row, session), residency, last_activity_at: session.lastActivity, parked_on: [...session.parked],
      ...(input ? { input_control: input } : {}),
      ...(older ? { desk_build: older } : {}),
    };
  }

  /**
   * A Session as its row has it: cold, and Parked on nothing. That is the whole of one
   * nothing is holding; `summarise` adds what a held one has besides. Its controls and
   * execution are read for the Session as it is, so a finished terminal conversation
   * says whether a message can bring it back (ADR-0025).
   */
  private summariseRow(row: SessionRow, live: LiveSession = this.untracked(row)): SessionSummary {
    const background = this.rowBackground(row);
    const execution = this.executionOf(live);
    return {
      ...(background ? { background } : {}),
      ...(execution ? { execution } : {}),
      settings_revision: row.settings_revision,
      session_id: row.id,
      ...(this.deps.durable ? { recovery: this.deps.log.execution.recovery(row.id) } : {}),
      debug_id: this.deps.log.getSessionDebugId(row.id),
      ...(this.deps.planForSession ? { plan_confirmation: this.deps.planForSession(row.id) } : {}),
      project: row.project,
      origin: row.origin,
      cwd: row.cwd,
      state: row.state,
      residency: 'cold',
      agent_session_id: row.agent_session_id,
      created_at: row.created_at,
      archived_at: row.archived_at,
      archive_reason: row.archive_reason ?? (row.archived_at === null ? null : 'manual'),
      last_activity_at: row.last_activity_at,
      parked_on: [],
      controls: this.controlsFor(live),
      last_turn: this.deps.log.lastTurn(row.id),
      title: row.title,
      model: row.agent_model,
      configured_model: row.model,
      reasoning_effort: row.reasoning_effort,
      work_mode: row.work_mode,
      ...this.agentAndMode(row),
      repository: row.repository,
      exit: this.deps.log.lastExit(row.id),
      ...(row.side_of !== null ? { side_of: row.side_of } : {}),
    };
  }

  /**
   * A native process opened a conversation the Runtime had taken over (ADR-0025). Two
   * writers would split it (ADR-0002), so the Runtime's own run stops at once, messages
   * still waiting are held for the Operator, and the conversation is the terminal's again.
   */
  noteForeignWriter(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || !this.takenOver(session)) return;
    this.deps.log.append('session.foreign_writer', sessionId, {});
    this.deps.logger.warn('a terminal opened a conversation the Runtime was running; stopping the Runtime\'s run', { session_id: sessionId });
    const running = [...session.turnIds];
    if (this.deps.durable) {
      for (const turn of this.deps.log.execution.pending(sessionId)) {
        if (turn.source === 'native') continue;
        if (running.includes(turn.id)) this.deps.log.execution.update(turn.id, 'cancelled');
        else this.deps.log.execution.recover(turn.id, 'blocked', 'terminal_resumed');
      }
    }
    const adapter = session.adapter ?? session.startingAdapter ?? null;
    if (adapter) {
      // Let go first, so nothing the stopping agent says is taken for the terminal's.
      this.detach(session);
      session.startingAdapter = null;
      for (const id of running) {
        const ending = { turn_id: id, is_error: true, interrupted: true, result: null, duration_ms: 0, cost_usd: null };
        const resultId = String(this.deps.log.append('turn.completed', sessionId, ending));
        this.deps.emit(event({ type: 'turn.completed', session_id: sessionId, ...ending, result_id: resultId, pending_turns: 0 }));
      }
      session.stopping = true;
      const wait = adapter.stop().catch((error: unknown) => {
        this.deps.logger.warn('could not stop the Runtime\'s run of a conversation a terminal reopened', { session_id: sessionId, error: String(error) });
      }).finally(() => {
        session.stopping = false;
        if (session.stopWait === wait) session.stopWait = null;
      });
      session.stopWait = wait;
    }
    this.owners.delete(sessionId);
    if (session.parked.size === 0) this.setState(session, 'settled');
    this.notice(sessionId, 'warn', 'This conversation was opened in a terminal, so Boss Agent stopped running it. Continue it in that terminal; messages still waiting here need your confirmation.', 'notice.terminalResumedElsewhere');
    if (this.deps.durable) this.publishRecovery(sessionId);
    this.refreshTerminalControls(sessionId);
  }

  /** A Session's last recorded background work, if its record is one Boss Agent can read. */
  private rowBackground(row: SessionRow): SessionBackground | undefined {
    const raw = this.deps.log.keyValueStore('session_background').get(row.id);
    try { const value = raw ? JSON.parse(raw) : undefined; return validSessionBackground(value) ? value : undefined; } catch { return undefined; }
  }

  /**
   * Which agent runs it, and in which of its modes. A terminal Session's mode is the
   * one its own hooks last reported, the mode a takeover resumes it in (ADR-0025).
   */
  private agentAndMode(row: SessionRow): Pick<SessionSummary, 'agent' | 'mode'> {
    if (row.origin !== 'daemon') {
      // Claude Code calls its asking mode `default`; every Boss Agent surface names it Manual.
      const native = this.nativeSettings(row.id).permission_mode ?? null;
      return { agent: row.agent_kind, mode: native === 'default' && row.agent_kind === 'claude' ? 'manual' : native };
    }
    // A row from before agents were recorded ran on the original default.
    return { agent: row.agent_kind ?? CONFIG_DEFAULTS.agentKind, mode: row.mode };
  }

  private nativeSettings(sessionId: string): { permission_mode?: string; model?: string } {
    try {
      const value = JSON.parse(this.nativeSettingsStore.get(sessionId) ?? '{}') as Record<string, unknown>;
      return {
        ...(typeof value.permission_mode === 'string' && value.permission_mode ? { permission_mode: value.permission_mode } : {}),
        ...(typeof value.model === 'string' && value.model ? { model: value.model } : {}),
      };
    } catch { return {}; }
  }

  /**
   * Records the permission mode and model a terminal Session's own hooks report, so a
   * takeover resumes it as its terminal last ran it (ADR-0025). Unknown stays unknown.
   */
  noteNativeSettings(sessionId: string, reported: { permissionMode?: string | null; model?: string | null }): void {
    const row = this.sessions.get(sessionId)?.row ?? this.deps.log.getSession(sessionId);
    if (!row || row.origin !== 'terminal') return;
    const current = this.nativeSettings(sessionId);
    const next = { ...current, ...(reported.permissionMode ? { permission_mode: reported.permissionMode } : {}), ...(reported.model ? { model: reported.model } : {}) };
    if (JSON.stringify(next) !== JSON.stringify(current)) this.nativeSettingsStore.set(sessionId, JSON.stringify(next));
  }

  private setBackground(session: LiveSession, background: SessionBackground): void {
    if (!validSessionBackground(background)) return;
    const store = this.deps.log.keyValueStore('session_background');
    const old = store.get(session.row.id);
    const next = JSON.stringify(background);
    if (old === next) return;
    if (old) { try { if (JSON.parse(old).observed_at > background.observed_at) return; } catch {} }
    store.set(session.row.id, next);
    // Counts only: the list holds the agent's own words, commands among them.
    const { tasks, scheduled, known, report_pending, observed_at } = background;
    this.deps.logger.debug('background resources observed', { session_id: session.row.id, tasks, scheduled, known, report_pending, observed_at });
    this.deps.emit(event({ type: 'session.background', session_id: session.row.id, background }));
  }
}

/**
 * How long a working terminal Session is quiet before its transcript is read for a Turn
 * stopped at the keyboard. A working agent writes to it far more often than this.
 */
const TERMINAL_QUIET_MS = 20_000;

/** The states that say something is under way for a Session. */
const BUSY_STATES: readonly SessionState[] = ['working', 'parked'];

/** A saved Turn in these phases is on its way to the agent or with it; the rest wait. */
const IN_FLIGHT_PHASES: readonly ExecutionTurn['phase'][] = ['queued', 'dispatching', 'accepted'];

/**
 * How long a task stays quiet before the sweep corrects it. Far longer than any wait on
 * the way to a Turn, so it never races one.
 */
const IDLE_TASK_GRACE_MS = 60_000;

export class InvalidSessionOptionError extends Error {
  readonly key = 'notice.invalidSessionOption';
  readonly params: Record<string, string>;
  constructor(option: string, value: unknown) {
    super(`Invalid session option ${option}: ${String(value)}`);
    this.params = { option, value: String(value) };
  }
}

function sessionOption(value: unknown, name: string): string | null {
  if (value == null) return null;
  // eslint-disable-next-line no-control-regex -- Validation deliberately rejects control characters.
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value) || value.length > 2000) {
    throw new InvalidSessionOptionError(name, value);
  }
  return value.trim();
}

/** A terminal Session keeps its terminal's settings when receiving a message. */
function rejectTerminalModes(options: PromptOptions): void {
  if (options.model != null) throw new InvalidSessionOptionError('model', options.model);
  if (options.reasoning_effort != null) throw new InvalidSessionOptionError('reasoning_effort', options.reasoning_effort);
  if (options.mode != null) throw new InvalidSessionOptionError('mode', options.mode);
  if (options.work_mode != null) throw new InvalidSessionOptionError('work_mode', options.work_mode);
}

/** English for the catalog keys a refused terminal prompt carries. */
const TERMINAL_INPUT_TEXT: Readonly<Record<string, string>> = {
  'notice.promptUnavailable': 'This Session currently has no available remote input connection.',
  'terminal.codexServer': 'The shared Codex server this conversation lives on is not running. Open Codex in a terminal, then send the message again.',
};

function routeError(route: Extract<TerminalRoute, { route: 'none' }>): Error {
  if (route.key === 'notice.terminalHoldsSession') return new NativeSessionHeldError();
  return new TerminalInputError(route.key, TERMINAL_INPUT_TEXT[route.key] ?? TERMINAL_INPUT_TEXT['notice.promptUnavailable']!);
}

/** A read-only peek at a Session, for callers that must not mutate one. */
export interface LiveSessionView {
  id: string;
  project: string;
  origin: SessionOrigin;
  cwd: string;
  state: SessionState;
  agentSessionId: string | null;
  label: string;
  /** Present only while the agent process is resident. */
  adapter: AgentAdapter | null;
}

function view(session: LiveSession): LiveSessionView {
  return {
    id: session.row.id,
    project: session.row.project,
    origin: session.row.origin as SessionOrigin,
    cwd: session.row.cwd,
    state: session.row.state,
    agentSessionId: session.row.agent_session_id,
    label: sessionLabel(session.row.id, session.row.project, session.row.title, session.row.cwd),
    adapter: session.adapter,
  };
}

function basename(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? path;
}
