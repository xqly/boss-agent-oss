import { readFiles } from './files.js';
import { dirname, join } from 'node:path';
import { AttachmentError, AttachmentStore } from './attachments.js';
import {
  event,
  logSessionLifecycle,
  withSessionDebugIds,
  retainsBackground,
  type AgentAdapterFactory,
  type AgentOptions,
  type AgentOptionsReader,
  type AgentSkillsReader,
  resolveSkill,
  SkillError,
  type AgentRequest,
  type AgentRequestSource,
  type AgentReport,
  type ApprovalAbandonReason,
  type ControlCommand,
  type ControlEvent,
  type DaemonSideLink,
  type HookFrameBase,
  type HookSessionStartedFrame,
  type KeyValueStore,
  type Logger,
  type ProjectSummary,
  type SessionExitedEvent,
  type SessionState,
  type TranscriptTailReader,
  type TranscriptInterruptReader,
  type TranscriptModelReader,
  type TranscriptTitleReader,
  type SessionTitleReader,
  type SessionHistoryReader,
  type SessionPullRequestReader,
  type PullRequestLookup,
  type TranscriptHistory,
  type TerminalRequestObserver,
  type TerminalSessionController,
  type NativeSessionHolders,
  type UpdateHolder,
  type UpdateHoldReason,
  UPDATE_HOLD_REASONS,
  UPDATE_HOLDERS_MAX,
  SEARCH_HITS_MAX,
  validAgentsChange,
  type AgentProblem,
  type AgentsChange,
  type AgentsState,
} from '@boss/protocol';
import { KNOWN_AGENT_KINDS, agentKindFor, agentModelFor, findProject, type DaemonConfig, type ProjectConfig } from './config.js';
import { addProject, removeProject, ProjectSaveError } from './projects.js';
import { ApprovalRegistry, DecisionNotOfferedError } from './approvals.js';
import { EventLog } from './eventlog.js';
import { EmptySessionCleaner } from './empty-sessions.js';
import { PlanRegistry, PlanError } from './plans.js';
import { readHistory, readTurnActivity } from './history.js';
import { searchSessions } from './search.js';
import { readNodeReport } from './node-report.js';
import { SideChatError } from './side-chats.js';
import { HookServer } from './ipc-server.js';
import { createDirectory, DirectoryCreateError, DirectoryNameError, DirectoryUnavailableError, listDirectories, projectForDirectory, resolveDirectory } from './directories.js';
import {
  AgentStartError,
  AgentUnavailableError,
  ProjectNotFoundError,
  SessionManager,
  SessionNotFoundError,
  SessionArchiveError,
  SessionModeBusyError,
  SessionSettingsError,
  SessionRecoveryError,
  UnknownAgentError,
  UnknownModeError,
  InvalidSessionOptionError,
  NativeSessionHeldError,
  TerminalInputError,
  type LiveSessionView,
  type ResidentSessionHandle,
} from './session-manager.js';

/** The most tasks one `sessions.query` answer lists; it crosses a WebSocket. */
export const TASK_LIST_LIMIT = 200;

/** How often at most the Daemon looks for attached files kept past their week. */
export const ATTACHMENT_SWEEP_MS = 6 * 60 * 60 * 1000;

/** In-process ABI between two pinned generations; never written to disk. */
export interface RuntimeHandoff {
  databasePath: string;
  residents: ResidentSessionHandle[];
  hooks: HookServer;
}

export interface DaemonOptions {
  log?: EventLog;
  durable?: boolean;
  runtimeHandoff?: RuntimeHandoff;
  runtimeUpdatePending?: () => boolean;
  /** Whether the staged release may still be taken by a live switch, so background work alone does not hold it. */
  runtimeLiveSwitch?: () => boolean;
  /** The build this Desk generation runs. An intern whose agent older code still runs says so in its summary. */
  build?: import('@boss/protocol').BuildInfo;
  onCommandRejected?: (command: ControlCommand, error: unknown) => void;
  inspectRecovery?: import('./execution-store.js').RecoveryInspector;
  recoveryDelays?: readonly number[];
  config: DaemonConfig;
  /** Where files attached to messages are kept (ADR-0035). Defaults to `attachments/` beside the socket. */
  attachmentsDir?: string;
  updateNode?: (command: import('@boss/protocol').NodeUpdateCommand) => Promise<void>;
  queryNodeUpdate?: (id: string, afterSeq?: number) => Promise<void>;
  isUpdating?: () => boolean;
  onUpdateWork?: () => void;
  logger: Logger;
  createAdapter: AgentAdapterFactory;
  /** The Control Protocol channel to whatever is running upstream. */
  link: DaemonSideLink;
  /**
   * The command line an agent runs when it needs a permission decision. Built by
   * the caller, which is the only component that knows where the hook binary
   * lives on this installation.
   */
  hookCommand: string;
  /**
   * Each agent's own Modes, by agent kind, as its Agent Adapter lists them. Supplied by
   * the caller for the same reason `hookCommand` is: they belong to a particular agent.
   * A task may be started in one of these or omit one; a managed default can then
   * fill it (ADR-0011, ADR-0022).
   */
  modes: Readonly<Record<string, readonly string[]>>;
  /** Managed defaults advertised to clients and persisted when a task omits a mode. */
  modeDefaults?: Readonly<Record<string, string>>;
  /** Native capability fallback for a managed mode. */
  resolveSessionMode?: import('./session-manager.js').SessionModeResolver;
  workModes?: Readonly<Record<string, readonly string[]>>;
  readAgentOptions?: AgentOptionsReader;
  readAgentSkills?: AgentSkillsReader;
  /**
   * Recovers what a Terminal-origin Session last said, for its completion message.
   * Supplied by the caller for the same reason `hookCommand` is: the format belongs
   * to a particular agent and the Daemon is not allowed to know which one it drives.
   */
  readTranscriptTail?: TranscriptTailReader;
  /** Recovers the Title a Terminal-origin Session's agent gave it. Supplied for the same reason. */
  readTranscriptTitle?: TranscriptTitleReader;
  readSessionTitle?: SessionTitleReader;
  /** Normalized native messages, read without starting or resuming an agent. */
  readSessionHistory?: SessionHistoryReader;
  /** The pull requests a conversation names, from its agent's own record (ADR-0030). */
  readSessionPullRequests?: SessionPullRequestReader;
  /** Their titles and states; without it, only the links are answered. */
  lookupPullRequests?: PullRequestLookup;
  /** Internal polling cadence; the production default is one second. */
  historyPollMs?: number;
  /** Recovers the model a Terminal-origin Session's agent last answered with. Supplied for the same reason. */
  readTranscriptModel?: TranscriptModelReader;
  /** Spots a Terminal-origin Turn stopped at the keyboard. Supplied for the same reason. */
  readTranscriptInterrupted?: TranscriptInterruptReader;
  /** Optional request channels for agents started outside this Daemon. */
  terminalRequestObservers?: readonly TerminalRequestObserver[];
  /**
   * Whether a process besides the Runtime's own has an agent's conversation open
   * (ADR-0025), one per agent kind. Without one for an agent, the Runtime never
   * takes over that agent's terminal conversations.
   */
  nativeSessionHolders?: readonly NativeSessionHolders[];
  /**
   * How long the agent allows one of its own hooks to stay parked, when that is
   * known. Supplied by the caller for the same reason `hookCommand` is: the limit
   * belongs to a particular agent, and the Daemon is not allowed to know which one it
   * is driving. Null means nothing is known to cap it, and a hook that dies is then
   * simply recorded as lost.
   */
  hookParkCapMs?: number | null;
  /** How often to run the reminder and eviction sweep. */
  tickMs?: number;
  /** Internal inspection deadlines, injectable by fixtures; not configuration settings. */
  emptySessionGraceMs?: number;
  historyReadTimeoutMs?: number;
  /** The Boss Agent version this Daemon runs, for its Node report. */
  version?: string;
  /**
   * Each agent this Node can run and what its own `--version` says, for the Node report.
   * Supplied by the caller, which knows how each agent is asked; it should cache, since
   * every answer means running the agents.
   */
  describeAgents?: () => Promise<AgentReport[]>;
  /**
   * The Leader's agents as its Boss keeps them from HQ (ADR-0050): read, installed,
   * updated, removed and set. Supplied by the composer, which knows what each agent is.
   * Without it a Leader answers `agents.*` with nothing to manage.
   */
  agents?: AgentDirectory;
  /**
   * Why an agent cannot start a task now, as the notice that says so; null when it can.
   * Asked before each agent process starts.
   */
  agentProblem?: (kind: string) => Promise<{ key: string; params: Record<string, string> } | null>;
}

/** What the Daemon asks of whatever keeps the Leader's agents. */
export interface AgentDirectory {
  state(refresh: boolean): Promise<AgentsState>;
  change(change: AgentsChange, automatic: boolean): Promise<{ state: AgentsState; error: AgentProblem | null }>;
  /** An install, update or removal is under way. */
  busy(): boolean;
}

/**
 * The Daemon.
 *
 * Everything above it speaks the Control Protocol and nothing else; everything
 * below it is agents and hooks. It contains no IM vocabulary whatsoever — see
 * ADR-0001 and `scripts/check-seam.sh`, which enforces that mechanically.
 */
export class Daemon {
  readonly log: EventLog;
  private readonly sessions: SessionManager;
  private readonly approvals: ApprovalRegistry;
  private readonly plans: PlanRegistry;
  private readonly hooks: HookServer;
  private readonly logger: Logger;
  private ticker: NodeJS.Timeout | null = null;
  private historyTicker: NodeJS.Timeout | null = null;
  private readonly attachments: AttachmentStore;
  private attachmentsSweptAt = 0;
  private readonly historyReads = new Map<string, Promise<TranscriptHistory | null>>();
  private readonly emptySessions: EmptySessionCleaner;
  private readonly historySnapshots = new WeakMap<TranscriptHistory, Set<string>>();
  /** When this Daemon started, for its Node report. */
  private readonly startedAt = Date.now();
  /** Approval ids of in-band requests, by Session and the adapter's request id. */
  private readonly inBand = new Map<string, string>();
  /** Labels requests withdrawn during an explicit lifecycle operation. */
  private readonly controlActions = new Map<string, ApprovalAbandonReason>();
  private readonly controlWaits = new Map<string, Promise<void>>();
  private unsubscribe: (() => void) | null = null;
  /** Reentrancy guard for stop(); set at entry, before the emit gate closes. */
  private stopping = false;
  private handingOff = false;
  private ownsHooks = false;
  /** Closes the emit gate: no Control events leave after this. */
  private stopped = false;

  constructor(private readonly options: DaemonOptions) {
    this.log = options.log ?? new EventLog(options.config.databasePath);
    this.attachments = new AttachmentStore(options.attachmentsDir ?? join(dirname(options.config.socketPath), 'attachments'));
    this.logger = withSessionDebugIds(options.logger, (id) => this.log.getSessionDebugId(id)).child({ component: 'daemon' });

    const emit = (controlEvent: ControlEvent) => {
      if (this.stopped) return;
      if (controlEvent.type === 'approval.requested' && controlEvent.plan_text) {
        this.plans.ready(controlEvent.session_id, `request:${controlEvent.approval_id}`, null, controlEvent.plan_text, controlEvent.approval_id, controlEvent.expires_at);
        return;
      }
      if ('approval_id' in controlEvent) {
        const sessionId = this.plans?.backing(controlEvent.approval_id);
        if (sessionId) {
          if (controlEvent.type === 'approval.decided') this.plans.retire(sessionId, controlEvent.outcome === 'allow_once' || controlEvent.outcome === 'allow_session' ? 'executed' : 'unavailable', controlEvent.decided_by);
          return;
        }
      }
      if (controlEvent.type === 'turn.started') this.plans?.advance(controlEvent.session_id, controlEvent.turn_id);
      if (controlEvent.type === 'session.archived') this.plans?.retire(controlEvent.session_id, 'archived');
      if (controlEvent.type === 'session.exited') {
        if (['killed', 'ended', 'vanished', 'crashed'].includes(controlEvent.reason)) this.plans?.retire(controlEvent.session_id, 'unavailable');
        // The agent process is gone, so any hook parked on its behalf has already
        // stopped waiting. Retire those Approvals before anyone upstream renders a
        // button that can no longer do anything — and say which of the several ways
        // of going away this was, since they do not mean the same thing.
        this.approvals.abandonFor(
          controlEvent.session_id,
          ABANDON_REASON_BY_EXIT[controlEvent.reason],
          `agent exited (${controlEvent.reason})`,
        );
        const session = this.sessions.get(controlEvent.session_id);
        if (session?.origin === 'terminal' && session.agentSessionId) {
          for (const observer of options.terminalRequestObservers ?? []) observer.unwatch(session.agentSessionId);
        }
        this.emptySessions.schedule(controlEvent.session_id);
      }
      if (controlEvent.type === 'turn.started' || controlEvent.type === 'approval.requested' || controlEvent.type === 'plan.ready') this.options.onUpdateWork?.();
      if (controlEvent.type === 'session.exited' && this.log.getSession(controlEvent.session_id)?.listed === 0) return;
      this.publish(controlEvent);
    };

    this.sessions = new SessionManager({
      readAgentOptions: options.readAgentOptions,
      ...(options.agentProblem ? { agentProblem: options.agentProblem } : {}),
      readAgentSkills: options.readAgentSkills,
      interruptForSettings: (id) => this.controlSession(id, 'interrupt'),
      onSettingsSaved: (id) => this.plans.retire(id, 'superseded'),
      durable: options.durable, inspectRecovery: options.inspectRecovery, recoveryDelays: options.recoveryDelays,
      build: options.build,
      config: options.config,
      log: this.log,
      logger: this.logger,
      createAdapter: options.createAdapter,
      emit,
      hookCommand: options.hookCommand,
      modes: options.modes,
      modeDefaults: options.modeDefaults,
      resolveSessionMode: options.resolveSessionMode,
      workModes: options.workModes,
      terminalController: (session) => this.terminalController(session),
      nativeHolders: (kind) => options.nativeSessionHolders?.find((holders) => holders.agentKind === kind),
      watchTerminal: (session) => this.watchTerminalRequests(session),
      planForSession: (id) => this.plans?.snapshot(id) ?? null,
      onPlan: (id, turnId, text) => this.plans.ready(id, `turn:${turnId}`, turnId, text),
      ...(options.readTranscriptTail ? { readTranscriptTail: options.readTranscriptTail } : {}),
      ...(options.readTranscriptTitle ? { readTranscriptTitle: options.readTranscriptTitle } : {}),
      ...(options.readSessionTitle ? { readSessionTitle: options.readSessionTitle } : {}),
      ...(options.readTranscriptModel ? { readTranscriptModel: options.readTranscriptModel } : {}),
      ...(options.readTranscriptInterrupted ? { readTranscriptInterrupted: options.readTranscriptInterrupted } : {}),
      onAgentRequest: (session, adapter, request) => {
        this.parkAgentRequest(session, adapter, request);
      },
      onAgentRequestWithdrawn: (sessionId, requestId) => {
        this.withdrawAgentRequest(sessionId, requestId);
      },
    });

    this.emptySessions = new EmptySessionCleaner({ log: this.log, sessions: this.sessions, logger: this.logger,
      read: (id) => this.syncTerminalHistory(id, true), graceMs: options.emptySessionGraceMs ?? 2_000 });

    this.approvals = new ApprovalRegistry({
      log: this.log,
      logger: this.logger,
      emit,
      reminderScheduleMs: options.config.reminderScheduleMs,
      hardCapMs: options.config.approvalHardCapMs,
      hookParkCapMs: options.hookParkCapMs ?? null,
      onParked: (sessionId, approvalId) => this.sessions.park(sessionId, approvalId),
      onResolved: (sessionId, approvalId) => {
        this.sessions.unpark(sessionId, approvalId);
        for (const [key, id] of this.inBand) if (id === approvalId) this.inBand.delete(key);
      },
    });

    this.plans = new PlanRegistry({
      log: this.log, emit,
      session: (id) => this.sessions.describe(id),
      available: (id, approvalId) => {
        const row = this.log.getSession(id);
        if (!row || row.archived_at !== null || row.state === 'exited') return false;
        if (approvalId) return !!this.approvals.get(approvalId);
        if (row.state !== 'settled') return false;
        if (row.origin === 'daemon') return !this.options.durable || this.log.execution.pending(id).length === 0;
        const session = this.sessions.get(id);
        return !!(session && row.agent_session_id && this.terminalController(session)?.planAvailable?.(row.agent_session_id));
      },
      deliver: async (id, binding, text, execute, requestId, decidedBy, commandId, selection) => {
        const session = this.sessions.get(id);
        const row = this.log.getSession(id);
        if (!session || !row) throw new PlanError('notice.planGone');
        const skill = await this.sessions.resolvePromptSkill(id, text, selection);
        const executionMode = execute && row.origin === 'daemon' && row.agent_kind === 'claude'
          ? await this.sessions.notePlanExecution(id)
          : null;
        if (binding.approvalId) {
          if (!this.approvals.decide(binding.approvalId, execute ? 'allow_once' : 'deny', execute ? null : skill ? `Use the ${skill.invocation} skill${skill.path ? ` at ${skill.path}` : ''} to revise the plan.\n${text}` : text, decidedBy, null, executionMode ?? undefined)) throw new PlanError('notice.planGone');
        } else if (row.origin === 'daemon') {
          await this.sessions.submit(id, text, row.agent_kind === 'codex'
            ? { work_mode: execute ? 'default' : 'plan', ...(selection ? { skill: selection } : {}) }
            : { mode: execute ? executionMode : 'plan', ...(selection ? { skill: selection } : {}) }, requestId, commandId);
        } else {
          const controller = this.terminalController(session);
          if (!row.agent_session_id || !binding.turnId || !await controller?.respondPlan?.(row.agent_session_id, binding.turnId, text, execute ? 'default' : 'plan', skill)) throw new PlanError('notice.planGone');
        }
      },
    });

    this.hooks = new HookServer({
      socketPath: options.config.socketPath,
      logger: this.logger,
      handlers: {
        onApprovalRequest: async (frame, connection) => {
          this.options.onUpdateWork?.();
          const session = this.sessionFor(frame);
          let closed = false;
          connection.onClose(() => { closed = true; });
          if (session.origin === 'daemon' && session.adapter?.running &&
              session.adapter.approvalRequestSource === 'adapter' &&
              !frame.questions && (frame.park_kind ?? 'approval') === 'approval') {
            // A global permission hook can run before the agent's native review.
            // Abstain here so that policy runs first; only the adapter's later
            // request may become a human Approval. This supplies no decision.
            connection.respond({ v: 1, kind: 'daemon.hand_back', reason: 'approval is handled through the agent connection' });
            connection.close();
            return;
          }
          if (session.origin === 'terminal' && !frame.questions && (frame.park_kind ?? 'approval') === 'approval') {
            for (const observer of this.options.terminalRequestObservers ?? []) {
              if (observer.agentKind !== frame.agent || !observer.prepareApproval) continue;
              const ready = await observer.prepareApproval(frame.agent_session_id, frame.tool_name).catch(() => false);
              if (closed || this.stopping) return;
              if (ready) {
                // The native observer owns the next request. Releasing the hook
                // lets the agent draw its local prompt before anyone answers.
                connection.respond({ v: 1, kind: 'daemon.hand_back', reason: 'approval is observed through the native terminal connection' });
                connection.close();
                return;
              }
            }
          }
          if (closed || this.stopping) return;
          // The permission event carries no tool-call id of its own (ARCHITECTURE §4.3),
          // so recover one from the tool call we saw on the agent's own stream.
          const toolUseId = session.adapter?.findRecentToolUse(frame.tool_name, frame.tool_input) ?? null;
          const approvalId = this.approvals.park({
            sessionId: session.id,
            project: session.project,
            origin: session.origin,
            ...(frame.plan ? { planText: frame.plan.text } : {}),
            toolName: frame.tool_name,
            toolInput: frame.tool_input,
            suggestions: frame.suggestions,
            // A hook older than this field attached whatever it had, as before.
            sessionScope: frame.session_scope ?? true,
            terminalPrompt: session.origin === 'terminal' && frame.agent === 'claude' && frame.park_kind !== 'elicitation',
            questions: frame.questions,
            kind: frame.park_kind ?? null,
            correlationId: frame.correlation_id,
            toolUseId,
            hookPid: frame.pid,
            agentSessionId: frame.agent_session_id,
            respond: (response) => {
              connection.respond(response);
              // Closing too is what makes a hand-back safe across versions: a hook that
              // does not know the frame still abstains on EOF.
              if (response.kind === 'daemon.hand_back') connection.close();
            },
          });
          connection.onClose(() => {
            const reason = this.controlActions.get(session.id);
            if (reason) this.approvals.abandon(approvalId, reason, 'hook closed during Session control');
            else this.approvals.abandonOnSocketClose(approvalId, 'hook socket closed before a decision');
          });
        },
        onSettled: (frame, connection) => {
          const session = this.sessionFor(frame);
          // Acknowledge first, then go and read: the agent is free either way, and
          // making it wait on our file I/O would be exactly the bug this whole
          // design avoids elsewhere.
          connection.respond({ v: 1, kind: 'daemon.ack', approval_id: null });
          connection.close();
          // Only Terminal-origin Sessions settle this way. For one of ours the
          // agent's own stream is authoritative and reports the Turn's end itself;
          // taking this as the signal would say it twice — and, because Stop hooks
          // run before the `result` line, would flip a mid-Turn Session to settled.
          if (session.origin !== 'terminal') return;
          // A persistent terminal's observer waits for the native aggregate Stop
          // record. An earlier hook cannot release the remote input queue.
          if (session.agentSessionId && this.terminalController(session)?.persistent?.(session.agentSessionId) && !frame.failed) return;
          void this.sessions
            .markSettled(session.id, frame.transcript_path, frame.last_message ?? null, frame.failed ? 'failed' : 'completed', frame.agent_turn_id ?? null)
            .catch((error) => this.logger.error('failed to report a Session settling', { session_id: session.id, error: String(error) }));
        },
        onSessionStarted: (frame, connection) => {
          if (!startsAtRest(frame)) this.options.onUpdateWork?.();
          // Resolved rather than adopted: with hooks installed globally this event fires
          // for Sessions *we* spawned too, and adopting one of those would create a
          // second, terminal-origin twin of a Session we own.
          const session = this.sessionFor(frame, startsAtRest(frame) ? 'settled' : 'working', startsAtRest(frame));
          connection.respond({ v: 1, kind: 'daemon.ack', approval_id: null });
          connection.close();
          if (session.origin === 'terminal') void this.syncTerminalHistory(session.id);
        },
        onTurnStarted: (frame, connection) => {
          this.options.onUpdateWork?.();
          const session = this.sessionFor(frame);
          // Only Terminal-origin Sessions start a Turn this way. For one of ours the
          // prompt came through Boss Agent, which has already said so.
          if (session.origin === 'terminal') this.sessions.markTurnStarted(session.id, frame.agent_turn_id ?? null);
          connection.respond({ v: 1, kind: 'daemon.ack', approval_id: null });
          connection.close();
        },
        onSessionEnded: (frame, connection) => {
          const session = this.sessions.findByAgentSessionId(frame.agent_session_id);
          // Only Terminal-origin Sessions learn they are over this way. For one of
          // ours the agent's own stream is authoritative and has already said so, or
          // is about to; taking this as the signal would report the exit twice.
          if (session?.row.origin === 'terminal') {
            this.sessions.noteTranscript(session.row.id, frame.transcript_path);
            this.sessions.markEnded(session.row.id, frame.reason);
          } else if (!session) {
            this.log.auditHook({ approvalId: null, agentSessionId: frame.agent_session_id,
              phase: 'event_ignored', detail: 'SessionEnd: no live registered Session', pid: frame.pid });
          }
          connection.respond({ v: 1, kind: 'daemon.ack', approval_id: null });
          connection.close();
        },
        onAudit: (frame) => {
          this.log.auditHook({
            approvalId: null,
            agentSessionId: frame.agent_session_id,
            phase: frame.phase,
            detail: frame.detail,
            pid: frame.pid,
            at: frame.at,
          });
        },
      },
    });
  }

  /**
   * The Session a hook speaks for. A terminal Session's agent process is learnt on the
   * way, while the hook is still waiting on us. Claude Code's only: a Codex terminal
   * runs its hooks from a process that outlives the Session, and a hook installed
   * before `--agent` does not say which agent it is (research §9).
   */
  private sessionFor(
    frame: HookFrameBase & { agent_session_id: string; cwd: string; transcript_path?: string | null },
    adoptAs?: SessionState,
    deferListing = false,
  ): LiveSessionView {
    const resolved = this.sessions.resolveForHook(frame.agent_session_id, frame.cwd, adoptAs, frame.agent ?? null, deferListing);
    // The Runtime's own Claude reports to a private socket. A hook here for a
    // conversation it took over comes from a terminal that has opened it again (ADR-0025).
    if (this.sessions.isTakenOver(resolved.id)) this.sessions.noteForeignWriter(resolved.id);
    const session = this.sessions.get(resolved.id) ?? resolved;
    this.sessions.noteTranscript(session.id, frame.transcript_path ?? null);
    if (session.origin === 'terminal' && frame.agent === 'claude') {
      this.sessions.noteAgentProcess(session.id, frame.ppid);
    }
    if (session.origin === 'terminal') {
      this.sessions.noteNativeSettings(session.id, { permissionMode: frame.permission_mode ?? null, model: 'model' in frame && typeof frame.model === 'string' ? frame.model : null });
    }
    this.watchTerminalRequests(session);
    return session;
  }

  private parkAgentRequest(session: LiveSessionView, source: AgentRequestSource, request: AgentRequest): void {
    const key = inBandKey(session.id, request.request_id);
    if (this.inBand.has(key)) return;
    const approvalId = this.approvals.park({
      sessionId: session.id,
      project: session.project,
      origin: session.origin,
      ...(request.plan ? { planText: request.plan.text } : {}),
      toolName: request.tool_name,
      toolInput: request.tool_input,
      suggestions: request.suggestions,
      sessionScope: request.session_scope,
      terminalPrompt: request.terminal_prompt,
      questions: request.questions,
      kind: request.kind,
      correlationId: null,
      toolUseId: null,
      hookPid: null,
      agentSessionId: session.agentSessionId,
      capMs: source.requestParkCapMs,
      respond: (frame) => {
        if (frame.kind === 'daemon.decision') {
          source.answer(request.request_id, { decision: frame.decision, message: frame.message, answers: frame.answers, ...(frame.mode ? { mode: frame.mode } : {}) });
        } else if (frame.kind === 'daemon.hand_back') {
          source.handBack(request.request_id, frame.reason);
        }
      },
    });
    this.inBand.set(key, approvalId);
  }

  private withdrawAgentRequest(sessionId: string, requestId: string, connectionLost = false): void {
    const approvalId = this.inBand.get(inBandKey(sessionId, requestId));
    if (approvalId) {
      const reason = this.stopping ? 'daemon_shutdown' : connectionLost ? 'hook_lost' : this.controlActions.get(sessionId);
      if (reason) this.approvals.abandon(approvalId, reason, 'the agent withdrew the request');
      else this.approvals.abandonOnSocketClose(approvalId, 'the agent withdrew the request');
    }
  }

  private terminalController(session: LiveSessionView): TerminalSessionController | undefined {
    if (!session.agentSessionId) return undefined;
    const kind = this.log.getSession(session.id)?.agent_kind;
    for (const observer of this.options.terminalRequestObservers ?? []) {
      if (kind != null && kind !== observer.agentKind) continue;
      const control = observer.sessionControl;
      const available = control?.controls(session.agentSessionId);
      // A controller that can say why input is unavailable is the path too (ADR-0025).
      if (available?.interrupt || available?.kill || available?.prompt || available?.prompt_reason || control?.persistent?.(session.agentSessionId)) return control;
    }
    return undefined;
  }

  private async controlSession(sessionId: string, action: 'interrupt' | 'kill'): Promise<void> {
    const previous = this.controlWaits.get(sessionId);
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    this.controlWaits.set(sessionId, wait);
    await previous;
    const reason = action === 'kill' ? 'session_killed' : 'interrupted';
    this.controlActions.set(sessionId, reason);
    try {
      const delivered = action === 'kill' ? await this.sessions.kill(sessionId) : await this.sessions.interrupt(sessionId);
      if (delivered) this.approvals.abandonFor(sessionId, reason, `${action} requested by the Operator`);
    } finally {
      this.controlActions.delete(sessionId);
      release();
      if (this.controlWaits.get(sessionId) === wait) this.controlWaits.delete(sessionId);
    }
  }

  private watchTerminalRequests(session: LiveSessionView): void {
    if (session.origin !== 'terminal' || !session.agentSessionId || session.state === 'exited') return;
    const kind = this.log.getSession(session.id)?.agent_kind;
    for (const observer of this.options.terminalRequestObservers ?? []) {
      // Hooks installed before agent identity was included left this unknown. The
      // observer must independently recognize a running native Session before joining.
      if (kind == null || kind === observer.agentKind) observer.watch(session.agentSessionId);
      else observer.unwatch(session.agentSessionId);
    }
  }

  private observedSession(agentKind: string, agentSessionId: string): LiveSessionView | undefined {
    const known = this.sessions.findByAgentSessionId(agentSessionId);
    const session = known ? this.sessions.get(known.row.id) : undefined;
    if (this.stopping || !session || session.origin !== 'terminal' || session.state === 'exited') return undefined;
    const kind = this.log.getSession(session.id)?.agent_kind;
    return kind == null || kind === agentKind ? session : undefined;
  }

  /** A namespaced slice of the Daemon's database, lent to whatever runs upstream. */
  keyValueStore(namespace: string): KeyValueStore {
    return this.log.keyValueStore(namespace);
  }

  private syncTerminalHistory(sessionId: string, finalRead = false): Promise<TranscriptHistory | null> {
    const pending = this.historyReads.get(sessionId);
    // A read begun before SessionEnd is enrichment, not the final post-flush inspection.
    if (pending) return finalRead ? pending.then(() => this.syncTerminalHistory(sessionId)) : pending;
    const row = this.log.getSession(sessionId);
    const read = this.options.readSessionHistory;
    if (!read || this.stopping || row?.origin !== 'terminal' || !row.agent_session_id) return Promise.resolve(null);
    const source = { agent: row.agent_kind, agentSessionId: row.agent_session_id,
      cwd: row.cwd,
      transcriptPath: this.log.keyValueStore('session_transcripts').get(sessionId) ?? null };
    let timer: NodeJS.Timeout;
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), this.options.historyReadTimeoutMs ?? 2_000); });
    const reading = Promise.race([Promise.resolve().then(() => read(source)), timeout]).then((history) => {
      if (!history || this.stopping) return null;
      if (this.historySnapshots.get(history)?.has(sessionId)) return history;
      const changed = this.log.recordTranscriptMessages(sessionId, history.messages);
      if (history.has_work && !this.log.hasWorkEvidence(sessionId)) this.log.append('session.work.observed', sessionId, {});
      if (history.has_work || history.messages.length > 0) this.sessions.recordImportedWork(sessionId);
      const truncated = this.log.keyValueStore('session_history_truncated');
      if (truncated.get(sessionId) !== String(history.truncated)) truncated.set(sessionId, String(history.truncated));
      const imported = this.historySnapshots.get(history) ?? new Set<string>();
      imported.add(sessionId);
      this.historySnapshots.set(history, imported);
      if (changed) this.publish(event({ type: 'session.history.updated', session_id: sessionId }));
      return history;
    }).catch((error) => { this.logger.debug('could not read native session messages', { session_id: sessionId, error: String(error) }); return null; })
      .finally(() => { clearTimeout(timer); this.historyReads.delete(sessionId); });
    this.historyReads.set(sessionId, reading);
    return reading;
  }

  private pollTerminalHistory(): void {
    for (const row of this.log.listSessions({ includeExited: false })) {
      if (row.origin !== 'terminal') continue;
      // Include recently settled Turns: their final record can follow the Stop hook.
      if (row.state === 'settled' && Date.now() - row.last_activity_at > 30_000) continue;
      void this.syncTerminalHistory(row.id);
    }
  }

  async start(): Promise<void> {
    const transfer = this.options.runtimeHandoff;
    if (transfer) {
      if (this.options.config.databasePath !== transfer.databasePath) throw new Error('Runtime handoff changed the Node database');
      this.hooks.validateHandoff(transfer.hooks);
    }
    const reconciled = this.log.reconcileAfterRestart();
    if (reconciled.abandonedApprovals.length > 0) {
      // The old return paths are gone. Observers can recover requests that native
      // agents still await, but those receive fresh ids and fresh upstream controls.
      this.logger.warn('Approvals were pending when the previous Daemon stopped; they can no longer be answered', {
        count: reconciled.abandonedApprovals.length,
        approval_ids: reconciled.abandonedApprovals,
      });
    }
    this.sessions.restore(transfer?.residents);
    if (transfer) this.sessions.validateResidents(transfer.residents);
    this.plans.restore(this.sessions.inventory().map((session) => session.session_id));
    // A terminal closed while this Daemon was down said goodbye to nobody.
    this.sessions.checkTerminalProcesses();
    // Ask the agents their versions now, in the background, so the first report asked
    // for does not wait on them.
    void this.options.describeAgents?.().catch(() => {});

    this.unsubscribe = this.options.link.onMessage((command) => {
      return this.handle(command);
    });

    await this.sessions.checkSessionTitles();
    if (!this.options.runtimeHandoff) {
      this.ownsHooks = true;
      await this.hooks.start();
    }

    for (const observer of this.options.terminalRequestObservers ?? []) {
      observer.start({
        onRequest: (agentSessionId, request) => {
          const known = this.sessions.findByAgentSessionId(agentSessionId);
          const session = known ? this.sessions.get(known.row.id) : undefined;
          if (this.stopping || !session || session.origin !== 'terminal' || session.state === 'exited') {
            observer.handBack(request.request_id, 'no live observed Session');
            return;
          }
          const kind = this.log.getSession(session.id)?.agent_kind;
          if (kind != null && kind !== observer.agentKind) {
            observer.handBack(request.request_id, 'the Session belongs to a different agent');
            return;
          }
          this.parkAgentRequest(session, observer, request);
        },
        onWithdrawn: (agentSessionId, requestId, reason) => {
          const known = this.sessions.findByAgentSessionId(agentSessionId);
          if (known) this.withdrawAgentRequest(known.row.id, requestId, reason === 'connection_lost');
        },
        onTurnStarted: (agentSessionId, turnId) => {
          const session = this.observedSession(observer.agentKind, agentSessionId);
          if (session) this.sessions.markTurnStarted(session.id, turnId);
        },
        onLatestTurn: (agentSessionId, turnId) => {
          const session = this.observedSession(observer.agentKind, agentSessionId);
          if (session) this.plans.advance(session.id, turnId);
        },
        onTurnCompleted: (agentSessionId, turn) => {
          const session = this.observedSession(observer.agentKind, agentSessionId);
          if (!session) return;
          void this.sessions.markSettled(session.id, null, turn.result, turn.outcome, turn.turn_id, turn.plan === true)
            .then(() => { if (turn.plan && turn.outcome === 'completed' && turn.result && this.sessions.planTurnIsCurrent(session.id, turn.turn_id)) this.plans.ready(session.id, `native:${turn.turn_id}`, turn.turn_id, turn.result); })
            .catch((error) => this.logger.error('failed to report an observed Turn completing', { session_id: session.id, error: String(error) }));
        },
        onAtRest: (agentSessionId, turnId) => {
          const session = this.observedSession(observer.agentKind, agentSessionId);
          if (session) this.sessions.markAtRest(session.id, turnId);
        },
        onControlsChanged: (agentSessionId) => {
          const session = this.observedSession(observer.agentKind, agentSessionId);
          if (session) { this.sessions.refreshTerminalControls(session.id); this.plans.refresh(session.id); }
        },
        onSessionEnded: (agentSessionId, reason) => {
          const session = this.observedSession(observer.agentKind, agentSessionId);
          if (session) this.sessions.markEnded(session.id, reason);
        },
      });
    }
    for (const summary of this.sessions.inventory()) {
      const session = this.sessions.get(summary.session_id);
      if (session) this.watchTerminalRequests(session);
    }

    const tickMs = this.options.tickMs ?? 15_000;
    this.ticker = setInterval(() => {
      this.approvals.tick();
      void this.sessions.sweep().catch((error) => this.logger.error('sweep failed', { error: String(error) }));
      this.sweepAttachments();
    }, tickMs);
    this.sweepAttachments();
    if (this.options.readSessionHistory) {
      this.historyTicker = setInterval(() => this.pollTerminalHistory(), this.options.historyPollMs ?? 1_000);
    }

    if (reconciled.abandonedApprovals.length > 0) {
      this.publish(
        event({
          type: 'notice',
          session_id: null,
          level: 'warn',
          text:
            `${reconciled.abandonedApprovals.length} Approval(s) were pending when the Daemon restarted. ` +
            'The old cards can no longer be answered. Recoverable requests will appear again; handle any others in the native Session.',
          request_id: null,
          key: 'notice.abandonedOnRestart',
          params: { count: reconciled.abandonedApprovals.length },
        }),
      );
    }

    if (!this.options.runtimeHandoff) this.startRecovery();
    for (const row of this.log.listSessions({ includeExited: true })) this.emptySessions.schedule(row.id);
    this.logger.info('Daemon started', {
      socket: this.options.config.socketPath,
      database: this.options.config.databasePath,
      projects: this.options.config.projects.map((project) => project.name),
      max_warm_sessions: this.options.config.maxWarmSessions,
    });
  }

  /** Files kept past their week go, at most every few hours: the folder is read whole. */
  private sweepAttachments(): void {
    if (Date.now() - this.attachmentsSweptAt < ATTACHMENT_SWEEP_MS) return;
    this.attachmentsSweptAt = Date.now();
    void this.attachments.sweep()
      .then((removed) => { if (removed) this.logger.info('removed expired attachments', { count: removed }); })
      .catch((error) => this.logger.warn('attachment sweep failed', { error: String(error) }));
  }

  private startRecovery(): void {
    if (this.options.durable) void this.sessions.recoverPending().catch((error) => this.logger.error('execution recovery failed', { error: String(error) }));
  }

  private handoffCandidates() {
    if (!this.ownsHooks || this.stopping || this.handingOff || this.options.isUpdating?.()
      || this.approvals.pending().length || this.controlWaits.size || this.log.execution.pending().length
      || this.log.execution.pendingCommands().length || this.sessions.inventory().some((s) =>
        this.plans.snapshot(s.session_id)?.state === 'pending' || ['starting', 'working', 'parked'].includes(s.state))) return null;
    return this.sessions.residentHandoffCandidates();
  }

  canTakeRuntimeHandoff(): boolean { return this.handoffCandidates() !== null; }

  takeRuntimeHandoff(): RuntimeHandoff | null {
    const sessions = this.handoffCandidates();
    if (!sessions || !this.hooks.pauseForHandoff()) return null;
    this.handingOff = true;
    this.ownsHooks = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    return { databasePath: this.options.config.databasePath, residents: this.sessions.takeResidents(sessions), hooks: this.hooks };
  }

  /**
   * Only the fully started successor takes the handles; failed preparations leave them
   * untouched. `predecessor` is the build that ran the handed-over agents, when known.
   */
  adoptRuntimeHandoff(predecessor: import('@boss/protocol').BuildInfo | null = null): void {
    const transfer = this.options.runtimeHandoff;
    if (!transfer || this.ownsHooks) throw new Error('No Runtime handoff to adopt');
    this.hooks.validateHandoff(transfer.hooks);
    // A wakeup buffered during the switch belongs to the live agent, not cold-start recovery.
    this.startRecovery();
    this.sessions.adoptResidents(transfer.residents, predecessor);
    this.hooks.adoptListener(transfer.hooks);
    this.ownsHooks = true;
    delete this.options.runtimeHandoff;
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    if (this.historyTicker) clearInterval(this.historyTicker);
    this.historyTicker = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    // Every socket is about to be severed, which reads exactly like a hook dying of
    // anything else. Say so first, so the Approvals below are recorded as lost to a
    // restart rather than guessed at from their age.
    this.approvals.markShuttingDown();
    // Stop accepting hooks before killing agents, so a hook spawned during
    // shutdown fails to connect and abstains cleanly instead of parking forever.
    // The emit gate stays open through this: severing the sockets abandons any
    // parked Approvals, and those `approval.decided` events must still reach the
    // link — the Approvals are resolved in the DB by the time we exit, so the
    // restart reconciliation will not find them, and an unretired card would
    // keep its buttons forever.
    if (this.ownsHooks) await this.hooks.stop();
    // Retire observed requests while the event link and database are still open.
    // The observer closes only its own connection; native agents keep running.
    await Promise.all((this.options.terminalRequestObservers ?? []).map((observer) => observer.stop()));
    await this.emptySessions.stop();
    await Promise.allSettled([...this.historyReads.values()]);
    this.stopped = true;
    await this.sessions.shutdown();
    this.log.close();
    this.logger.info('Daemon stopped');
  }

  /**
   * While a release is staged, the interns that keep the Desk on this one and why, one
   * reason each, those waiting on the Boss first. Background work holds it only when a
   * live switch cannot carry it. Reasons with no intern, such as a command in flight,
   * pass in moments and are not named.
   */
  updateHolders(): UpdateHolder[] {
    if (!this.options.runtimeUpdatePending?.()) return [];
    const live = this.options.runtimeLiveSwitch?.() ?? false;
    const reasons = new Map<string, UpdateHoldReason>();
    const hold = (id: string, reason: UpdateHoldReason) => {
      const known = reasons.get(id);
      if (!known || UPDATE_HOLD_REASONS.indexOf(reason) < UPDATE_HOLD_REASONS.indexOf(known)) reasons.set(id, reason);
    };
    for (const approval of this.approvals.pending()) hold(approval.session_id, 'waiting');
    for (const turn of this.log.execution.pending()) hold(turn.session_id, turn.phase === 'confirmation' || turn.phase === 'blocked' ? 'waiting' : 'queued');
    for (const id of this.sessions.settingsChangingIds()) hold(id, 'working');
    for (const id of this.sessions.handoffBlockers()) hold(id, 'working');
    for (const session of this.sessions.inventory()) {
      const id = session.session_id;
      if (session.state === 'parked' || this.plans.snapshot(id)?.state === 'pending') hold(id, 'waiting');
      else if ((session.origin === 'terminal' || session.residency === 'warm') && ['starting', 'working'].includes(session.state)) hold(id, 'working');
      if (session.residency !== 'warm' || !session.background) continue;
      if (!session.background.known || session.background.report_pending) hold(id, 'unconfirmed');
      else if (!live && retainsBackground(session.background)) hold(id, 'background');
    }
    return [...reasons].map(([session_id, reason]) => ({ session_id, reason }))
      .sort((a, b) => UPDATE_HOLD_REASONS.indexOf(a.reason) - UPDATE_HOLD_REASONS.indexOf(b.reason))
      .slice(0, UPDATE_HOLDERS_MAX);
  }

  /** Every blocking request, including plan confirmations, counts as busy. */
  updateBusy(): boolean {
    if (this.sessions.hasSettingsChanges()) return true;
    // An install or update in this generation finishes in it.
    if (this.options.agents?.busy()) return true;
    if (this.sessions.inventory().some((session) => session.residency === 'warm' && retainsBackground(session.background))) return true;
    if (this.options.durable) return this.approvals.pending().length > 0 || this.log.execution.pending().length > 0 || this.sessions.inventory().some((session) => this.plans.snapshot(session.session_id)?.state === 'pending' || (session.origin === 'terminal' || session.residency === 'warm') && ['working', 'parked'].includes(session.state));
    return this.approvals.pending().length > 0 || this.sessions.inventory().some((session) =>
      ['working', 'parked'].includes(session.state) || this.plans.snapshot(session.session_id)?.state === 'pending');
  }

  private async handle(command: ControlCommand): Promise<void> {
    try {
      if ('session_id' in command && command.type !== 'session.settings.update' && !command.type.endsWith('.query')) this.sessions.assertSettingsIdle(command.session_id);
      if (this.options.isUpdating?.() && (command.type === 'session.settings.update' || command.type === 'session.create' || command.type === 'prompt.submit' || command.type === 'plan.respond' && command.action !== 'continue_planning')) {
        this.notice('session_id' in command ? command.session_id : null, 'warn', 'The Node is updating. Try again when it reconnects.', 'nodeUpdate.maintenance', {}, 'request_id' in command ? command.request_id ?? null : null);
        return;
      }
      switch (command.type) {
        case 'logs.query':
          // The Node attachment answers from disk, even while this Runtime is down.
          break;
        case 'exec.run':
          // The gateway runs it (ADR-0038); a Runtime reached without one runs nothing.
          break;
        case 'shells.query':
        case 'shell.open':
        case 'shell.close':
        case 'shell.attach':
        case 'shell.input':
        case 'shell.resize':
        case 'shell.ack':
        case 'shell.detach':
          // Shells belong to the Node attachment too (ADR-0024); none ever reaches a Runtime.
          break;
        case 'session.settings.query': {
          const settings = await this.sessions.settingsSnapshot(command.session_id, true, command.operation_id);
          this.publish(event({ type: 'session.settings.result', session_id: command.session_id, request_id: command.request_id, settings }));
          break;
        }
        case 'session.settings.update': {
          const settings = await this.sessions.updateSettings(command);
          this.publish(event({ type: 'session.settings.updated', session_id: command.session_id, request_id: command.request_id, settings }));
          break;
        }
        case 'node.update': await this.options.updateNode?.(command); break;
        case 'node.update.query': await this.options.queryNodeUpdate?.(command.update_id, command.after_seq); break;
        case 'session.create': {
          const sideOf = typeof command.side_of === 'string' && command.side_of ? command.side_of : null;
          // A side chat's folder and agent are its source's (ADR-0027); its first message is a question.
          if (sideOf && command.skill !== undefined) throw new SkillError();
          const project = sideOf || command.project === null ? null : findProject(this.options.config, command.project);
          if (project) resolveDirectory(project.cwd);
          if (command.skill !== undefined) {
            const target = project ?? (command.cwd ? projectForDirectory(this.options.config, resolveDirectory(command.cwd)) : null);
            if (!target || !command.prompt) throw new SkillError();
            await resolveSkill(this.options.readAgentSkills, command.agent ?? agentKindFor(this.options.config, target), target.cwd, command.prompt, command.skill);
          }
          // Files the first message carries (ADR-0038), resolved before anything is made, so a missing one refuses the start.
          const attachments = command.attachments?.length ? await this.attachments.resolve(command.attachments) : [];
          this.sessions.create({
            sessionId: command.session_id, projectName: command.project, cwd: command.cwd,
            agent: command.agent, mode: command.mode, model: command.model,
            reasoning_effort: command.reasoning_effort, work_mode: command.work_mode,
            awaitingPrompt: !command.prompt, sideOf,
          });
          if (command.prompt) {
            try {
              await this.sessions.submit(command.session_id, command.prompt, { ...(command.skill ? { skill: command.skill } : {}), ...(attachments.length ? { attachments } : {}) }, undefined, command.command_id);
            } catch (error) {
              // The task exists but its first prompt was refused: it rests, rather than
              // reading `working` with nothing on its way.
              this.sessions.settleIfIdle(command.session_id);
              throw error;
            }
          }
          break;
        }
        case 'plan.respond': {
          await this.plans.respond(command);
          break;
        }
        case 'session.input': {
          if (!['terminal', 'remote'].includes(command.owner) || !Number.isSafeInteger(command.generation) || command.generation < 0) throw Object.assign(new Error('Invalid input control.'), { key: 'terminal.conflict', params: {} });
          await this.sessions.switchInput(command.session_id, command.owner, command.generation, command.request_id);
          break;
        }
        case 'session.recover': {
          await this.sessions.resolveRecovery(command.session_id, command.recovery_id, command.action);
          break;
        }
        case 'prompt.submit': {
          const attachments = command.attachments?.length ? await this.attachments.resolve(command.attachments) : [];
          await this.sessions.submit(command.session_id, command.text, { model: command.model, reasoning_effort: command.reasoning_effort, mode: command.mode, work_mode: command.work_mode, ...(command.skill !== undefined ? { skill: command.skill } : {}), ...(attachments.length ? { attachments } : {}) }, command.request_id, command.command_id);
          break;
        }
        case 'attachment.put': {
          const result = await this.attachments.put(command.chunk);
          if (!this.stopped) this.publish(event({ type: 'attachment.result', request_id: command.request_id, result }));
          break;
        }
        case 'session.archive':
        case 'session.unarchive': {
          this.sessions.setArchived(command.session_id, command.type === 'session.archive', command.request_id);
          break;
        }
        case 'approval.decide': {
          const delivered = this.approvals.decide(
            command.approval_id,
            command.decision,
            command.message,
            command.decided_by,
            command.answers,
          );
          if (!delivered) this.approvalGone(command.session_id, command.approval_id);
          break;
        }
        case 'approval.cancel': {
          const cancelled = this.approvals.cancel(command.approval_id, command.decided_by);
          if (!cancelled) this.approvalGone(command.session_id, command.approval_id);
          break;
        }
        case 'session.kill': {
          await this.controlSession(command.session_id, 'kill');
          break;
        }
        case 'turn.interrupt': {
          await this.controlSession(command.session_id, 'interrupt');
          break;
        }
        case 'inventory.query': {
          this.publish(
            event({
              type: 'inventory.result',
              request_id: command.request_id,
              sessions: this.sessions.inventory({ includeExited: command.include_exited === true }),
              approvals: this.approvals.pending().filter((approval) => !this.plans.backing(approval.approval_id)),
            }),
          );
          break;
        }
        case 'node.query': {
          const report = await readNodeReport({
            version: this.options.version ?? 'unknown',
            startedAt: this.startedAt,
            ...(this.options.describeAgents ? { describeAgents: this.options.describeAgents } : {}),
          });
          if (this.options.durable) report.execution = { build: JSON.parse(this.log.execution.get('runtime_build') ?? 'null'), source: this.log.execution.source, pinned: this.log.execution.get('runtime_pinned') === 'true', update_pending: this.options.runtimeUpdatePending?.() ?? false };
          if (report.execution?.update_pending) report.execution.update_holders = this.updateHolders();
          this.publish(event({ type: 'node.result', request_id: command.request_id, report }));
          break;
        }
        case 'files.query': {
          const result = await readFiles(command.operation);
          if (!this.stopped) this.publish(event({ type: 'files.result', request_id: command.request_id, result }));
          break;
        }
        case 'directories.query': {
          const listing = await listDirectories(command.path);
          if (this.stopped) break;
          this.publish(event({
            type: 'directories.result',
            request_id: command.request_id,
            ...listing,
            agent: agentKindFor(this.options.config, projectForDirectory(this.options.config, listing.path)),
            agents: [...KNOWN_AGENT_KINDS],
            modes: Object.fromEntries(KNOWN_AGENT_KINDS.map((kind) => [kind, [...(this.options.modes[kind] ?? [])]])),
            mode_defaults: { ...this.options.modeDefaults },
            session_options: true,
          }));
          break;
        }
        case 'agent.skills.query': {
          if (!(KNOWN_AGENT_KINDS as readonly string[]).includes(command.agent)) throw new UnknownAgentError(command.agent);
          const cwd = resolveDirectory(command.cwd);
          const result = await this.options.readAgentSkills?.(command.agent, cwd, command.refresh);
          if (!this.stopped) this.publish(event({ type: 'agent.skills.result', request_id: command.request_id,
            agent: command.agent, skills: result?.skills ?? [], error: !result || result.incomplete === true }));
          break;
        }
        case 'agent.options.query': {
          if (!(KNOWN_AGENT_KINDS as readonly string[]).includes(command.agent)) throw new UnknownAgentError(command.agent);
          const cwd = resolveDirectory(command.cwd);
          const project = projectForDirectory(this.options.config, cwd);
          const projectModel = command.agent === agentKindFor(this.options.config, project) ? project.model : null;
          const configuredModel = projectModel ?? agentModelFor(this.options.config, command.agent);
          let options: AgentOptions = {
            models: [], reasoning_efforts: [], work_modes: [...(this.options.workModes?.[command.agent] ?? [])],
            default_model: configuredModel, default_reasoning_effort: null,
          };
          let error = false;
          try {
            if (this.options.readAgentOptions) options = await this.options.readAgentOptions(command.agent, cwd);
            error = options.incomplete === true;
          } catch {
            error = true;
          }
          options = {
            ...options, default_model: configuredModel || options.default_model,
            default_model_source: projectModel ? 'project' : configuredModel ? 'leader' : 'agent',
          };
          if (!this.stopped) this.publish(event({
            type: 'agent.options.result', request_id: command.request_id, agent: command.agent, options, error,
          }));
          break;
        }
        case 'project.add': {
          const usedNames = this.log.listSessions({ includeExited: true }).map((session) => session.project);
          const { project, created } = addProject(this.options.config, command.cwd, usedNames);
          this.publish(event({
            type: 'project.added', request_id: command.request_id,
            project: this.projectSummary(project), created,
          }));
          break;
        }
        case 'directory.create': {
          const { path, created } = createDirectory(command.parent, command.name);
          this.publish(event({ type: 'directory.created', request_id: command.request_id, path, created }));
          break;
        }
        case 'project.remove': {
          removeProject(this.options.config, command.project);
          this.publish(event({ type: 'project.removed', request_id: command.request_id, project: command.project }));
          break;
        }
        case 'agents.query':
        case 'agents.change': {
          await this.answerAgents(command);
          break;
        }
        case 'projects.query': {
          const projects = this.options.config.projects.map((project) => this.projectSummary(project));
          this.publish(
            event({
              type: 'projects.result',
              request_id: command.request_id,
              projects,
              agents: [...KNOWN_AGENT_KINDS],
              modes: Object.fromEntries(KNOWN_AGENT_KINDS.map((kind) => [kind, [...(this.options.modes[kind] ?? [])]])),
              mode_defaults: { ...this.options.modeDefaults },
            }),
          );
          break;
        }
        case 'sessions.query': {
          const limit = Math.min(Math.max(1, command.limit ?? TASK_LIST_LIMIT), TASK_LIST_LIMIT);
          this.publish(event({
            type: 'sessions.result', request_id: command.request_id,
            sessions: this.sessions.tasks(limit, command.archive),
          }));
          break;
        }
        case 'search.query': {
          const { found, more } = await searchSessions(this.log, {
            text: command.text, archive: command.archive ?? 'unarchived', project: command.project ?? null,
            repository: command.repository ?? null, limit: command.limit ?? SEARCH_HITS_MAX,
          }, () => this.stopping);
          if (this.stopping) break;
          const hits = found.flatMap(({ id, ...hit }) => {
            const session = this.sessions.describe(id);
            return session ? [{ session, ...hit }] : [];
          });
          this.publish(event({ type: 'search.result', request_id: command.request_id, hits, more }));
          break;
        }
        case 'pull_requests.query': {
          const row = this.log.getSession(command.session_id);
          const read = this.options.readSessionPullRequests;
          const found = row?.agent_session_id && read ? await read({ agent: row.agent_kind, agentSessionId: row.agent_session_id, cwd: row.cwd,
            transcriptPath: this.log.keyValueStore('session_transcripts').get(command.session_id) ?? null })
            .catch((error: unknown) => { this.logger.debug('could not read the pull requests a Session names', { session_id: command.session_id, error: String(error) }); return null; })
            : null;
          const lookup = this.options.lookupPullRequests;
          const answer = found && found.length > 0 && lookup ? await lookup(found, { refresh: command.refresh === true }) : { pull_requests: found ?? [], error: null };
          if (this.stopping) break;
          this.publish(event({ type: 'pull_requests.result', request_id: command.request_id, session_id: command.session_id, ...answer }));
          break;
        }
        case 'history.query': {
          await this.syncTerminalHistory(command.session_id);
          if (this.stopping) break;
          const session = this.sessions.describe(command.session_id) ?? null;
          const { entries, truncated } = session ? readHistory(this.log, command.session_id) : { entries: [], truncated: false };
          // Only a Session still at work has a Turn in progress to show.
          const activity = session && (session.state === 'working' || session.state === 'parked') ? readTurnActivity(this.log, command.session_id) : null;
          this.publish(
            event({ type: 'history.result', request_id: command.request_id, session_id: command.session_id, session, entries,
              truncated: truncated || this.log.keyValueStore('session_history_truncated').get(command.session_id) === 'true', activity }),
          );
          break;
        }
      }
    } catch (error) {
      this.options.onCommandRejected?.(command, error);
      if (command.type === 'agent.skills.query') {
        if (!this.stopped) this.publish(event({ type: 'agent.skills.result', request_id: command.request_id, agent: command.agent, skills: [], error: true }));
        return;
      }
      if (command.type === 'agent.options.query') {
        if (!this.stopped) this.publish(event({
          type: 'agent.options.result', request_id: command.request_id, agent: command.agent, options: null, error: true,
        }));
        return;
      }
      const sessionId = 'session_id' in command ? command.session_id : null;
      if (error instanceof AgentStartError) {
        // Said once already, as the Session's crash; a notice as well would say it twice.
        this.logger.warn('the agent did not start', { command: command.type, session_id: error.sessionId, error: describe(error.cause) });
        return;
      }
      if (
        error instanceof ProjectNotFoundError ||
        error instanceof ProjectSaveError ||
        error instanceof DirectoryUnavailableError ||
        error instanceof DirectoryNameError ||
        error instanceof DirectoryCreateError ||
        error instanceof SessionNotFoundError ||
        error instanceof SessionArchiveError ||
        error instanceof SessionModeBusyError ||
        error instanceof SessionSettingsError ||
        error instanceof SessionRecoveryError ||
        error instanceof NativeSessionHeldError ||
        error instanceof TerminalInputError ||
        error instanceof UnknownAgentError ||
        error instanceof UnknownModeError ||
        error instanceof InvalidSessionOptionError ||
        error instanceof DecisionNotOfferedError ||
        error instanceof PlanError ||
        error instanceof SkillError ||
        error instanceof SideChatError ||
        error instanceof AttachmentError ||
        error instanceof AgentUnavailableError
      ) {
        this.notice(sessionId, 'warn', error.message, error.key, error.params, 'request_id' in command ? command.request_id : null);
        return;
      }
      this.logger.error('command failed', { command: command.type, session_id: sessionId, error: String(error) });
      const reason = describe(error);
      this.notice(sessionId, 'error', `Could not handle ${command.type}: ${reason}`, 'notice.commandFailed', { command: command.type, error: reason }, 'request_id' in command ? command.request_id : null);
    }
  }

  /** Answers about the agents, or changes them, always with an `agents.result`: a refusal says why in it. */
  private async answerAgents(command: Extract<ControlCommand, { type: 'agents.query' | 'agents.change' }>): Promise<void> {
    const agents = this.options.agents;
    let result: { state: AgentsState | null; error: AgentProblem | null };
    if (!agents) result = { state: null, error: { key: 'agentConfig.unavailable', params: {} } };
    else if (command.type === 'agents.query') result = { state: await agents.state(command.refresh === true), error: null };
    else if (!validAgentsChange(command.change, KNOWN_AGENT_KINDS)) result = { state: await agents.state(false), error: { key: 'agentConfig.invalid', params: {} } };
    else result = await agents.change(command.change, command.automatic === true);
    if (!this.stopped) this.publish(event({ type: 'agents.result', request_id: command.request_id, ...result }));
  }

  /** The agent kinds, for the sessions that ask: whether one is at work, and stopping those on it. */
  agentAtWork(kind: string): boolean {
    return this.sessions.kindAtWork(kind) || this.approvals.pending().some((approval) => this.sessions.describe(approval.session_id)?.agent === kind);
  }

  stopAgentsOf(kind: string): Promise<void> {
    return this.sessions.stopAgentsOf(kind);
  }

  private projectSummary(project: ProjectConfig): ProjectSummary {
    return {
      name: project.name, cwd: project.cwd, description: project.description,
      agent: agentKindFor(this.options.config, project),
      repository: this.sessions.repositoryFor(project.cwd, project), branch: this.sessions.branchOf(project.cwd),
    };
  }

  private approvalGone(sessionId: string, approvalId: string): void {
    this.notice(sessionId, 'warn', `Approval ${approvalId} is no longer pending.`, 'notice.approvalGone', { id: approvalId });
  }

  private publish(controlEvent: ControlEvent): void {
    if ('session_id' in controlEvent && controlEvent.session_id) {
      const debugId = this.log.getSessionDebugId(controlEvent.session_id);
      if (debugId) controlEvent = { ...controlEvent, debug_id: debugId };
    }
    logSessionLifecycle(this.logger, controlEvent);
    this.options.link.send(controlEvent);
  }

  /** `text` is the English of catalog message `key`, which is what surfaces translate. */
  private notice(sessionId: string | null, level: 'info' | 'warn' | 'error', text: string, key: string, params: Record<string, string | number> = {}, requestId: string | null = null): void {
    this.publish(event({ type: 'notice', session_id: sessionId, level, text, request_id: requestId, key, params }));
  }
}

/**
 * Which abandonment reason a Session's exit implies for the Approvals it was parking.
 *
 * `evicted` and `completed` cannot happen under a parked Approval — Parked Sessions are
 * exempt from eviction (ADR-0004) — but they are mapped rather than defaulted, so that
 * adding an exit reason is a type error here instead of a silent mislabelling.
 */
const ABANDON_REASON_BY_EXIT: Record<SessionExitedEvent['reason'], ApprovalAbandonReason> = {
  evicted: 'agent_exited',
  killed: 'session_killed',
  crashed: 'agent_exited',
  completed: 'agent_exited',
  daemon_shutdown: 'daemon_shutdown',
  ended: 'agent_exited',
  vanished: 'agent_exited',
};

/**
 * Whether a terminal Session that has just started is at rest: launched, resumed or
 * cleared, and waiting for its first prompt. Only when its hooks report each Turn, or it
 * would read as at rest through the whole of its first one. `compact` happens mid-Turn.
 */
function startsAtRest(frame: HookSessionStartedFrame): boolean {
  return frame.turns === true && (frame.source === 'startup' || frame.source === 'resume' || frame.source === 'clear');
}

function inBandKey(sessionId: string, requestId: string): string {
  return `${sessionId}\u0000${requestId}`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
