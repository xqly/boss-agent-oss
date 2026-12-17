/**
 * The Agent Adapter seam (CONTEXT.md).
 *
 * The Daemon drives agents only through this port, so it contains no knowledge
 * of any particular agent CLI — no flag names, no envelope shapes, no
 * vendor-specific event types. A second agent is a second implementation and no
 * change here.
 *
 * It lives beside the Control Protocol because both are seams the Daemon speaks
 * across, and because putting it in `daemon` would make every adapter package
 * depend on the Daemon.
 */

import type { AgentMode, ApprovalDecision, ClarificationQuestion, ParkKind, PermissionSuggestion, SessionControls, TurnOutcome } from './session.js';

/**
 * A request the agent itself is blocked on, raised on its own stream rather than
 * through a hook.
 *
 * Claude Code asks through a hook process, which the Daemon parks on a socket. An
 * agent with a request/response protocol of its own asks in-band instead, and the
 * adapter or terminal observer owns the return path. The request comes up as an
 * event, and the answer goes back through that source. Once parked, these paths
 * are indistinguishable to everything above the Daemon.
 */
export interface AgentRequest {
  /** A native request to leave planning, normalized by its source. */
  plan?: { text: string };
  /** The adapter's own handle for the request; opaque to the Daemon. */
  request_id: string;
  kind: ParkKind;
  tool_name: string;
  tool_input: Record<string, unknown>;
  suggestions: PermissionSuggestion[];
  questions: ClarificationQuestion[] | null;
  /**
   * Whether the agent itself offers to allow this for the rest of the Session. Only then
   * is "Allow for session" put to the Operator: Boss Agent does not stand one in for an agent
   * that offered none (ADR-0011).
   */
  session_scope: boolean;
  /** True only when the native terminal UI can answer this same request now. */
  terminal_prompt?: boolean;
}

/** The Operator's answer to an `AgentRequest`, in Control Protocol terms. */
export interface AgentAnswer {
  /** Explicit permission mode selected when approving a managed plan. */
  mode?: string;
  decision: ApprovalDecision;
  message: string | null;
  answers: string[][] | null;
}

/** The return path for a request, whether we own the agent or only observe it. */
export interface AgentRequestSource {
  readonly requestParkCapMs: number | null;
  answer(requestId: string, answer: AgentAnswer): void;
  handBack(requestId: string, reason: string): void;
}

/** Explicit Operator actions on an already-running native Session. */
export interface TerminalSessionController {
  background?(agentSessionId: string): import('./session.js').SessionBackground | undefined;
  persistent?(agentSessionId: string): boolean;
  executionState?(agentSessionId: string): { state: import('./session.js').SessionState; turn_id: string | null } | undefined;
  inputControl?(agentSessionId: string): import('./session.js').SessionInputControl | undefined;
  switchInput?(agentSessionId: string, owner: 'terminal' | 'remote', generation: number): Promise<void>;
  /** Delivery is journaled before writing. False means wait for a safe input boundary. */
  submit?(agentSessionId: string, text: string, commandId: string, skill?: import('./skills.js').AgentSkill): Promise<boolean>;
  delivery?(agentSessionId: string, commandId: string): 'dispatching' | 'accepted' | 'completed' | 'uncertain' | null;
  /** The native Turn an accepted delivery started, when the agent named one. */
  deliveredTurn?(agentSessionId: string, commandId: string): string | null;
  completed?(agentSessionId: string, commandId: string): Promise<void>;
  resume?(agentSessionId: string): Promise<boolean>;
  planAvailable?(agentSessionId: string): boolean;
  respondPlan?(agentSessionId: string, turnId: string, text: string, workMode: 'default' | 'plan', skill?: import('./skills.js').AgentSkill): Promise<boolean>;
  controls(agentSessionId: string): SessionControls;
  interrupt(agentSessionId: string): Promise<boolean>;
  kill(agentSessionId: string): Promise<boolean>;
}

/**
 * Whether a process other than the Runtime's own holds a native conversation open
 * (ADR-0025). The Runtime resumes a conversation it did not start only once nothing
 * else can be writing it, because the agent's transcript has no lock.
 */
export interface NativeSessionHolders {
  readonly agentKind: string;
  /** `fresh` bypasses any cache; the Daemon asks so immediately before starting an agent. */
  check(candidate: NativeHoldingCandidate, options?: { fresh?: boolean }): NativeHolding;
}

export interface NativeHoldingCandidate {
  agentSessionId: string;
  cwd: string;
  /** The transcript the agent reported for it, which also locates the agent's configuration. */
  transcriptPath: string | null;
  /** The terminal process Boss Agent verified for it, if any. */
  observed: { pid: number; start: string } | null;
  /** Processes the Runtime itself runs this conversation in; they are not other holders. */
  own: readonly number[];
}

/**
 * `free`: nothing else holds it; `env` carries what a resumed agent needs to find the
 * same conversation. `held`: another live process has it open. `unverified`: the
 * evidence cannot tell, which every caller treats as not free.
 */
export type NativeHolding =
  | { status: 'free'; env?: Record<string, string> }
  | { status: 'held'; pid: number | null }
  | { status: 'unverified'; reason: string };

/**
 * Observes requests and final responses from Terminal-origin Sessions without owning their processes.
 * Only Sessions already identified by trusted hooks are watched. Stopping or handing
 * back a request must leave the native Session and its local answer UI running.
 */
export interface TerminalRequestObserver extends AgentRequestSource {
  readonly agentKind: string;
  readonly sessionControl?: TerminalSessionController;
  start(handlers: {
    onRequest(agentSessionId: string, request: AgentRequest): void;
    onWithdrawn(agentSessionId: string, requestId: string, reason?: 'connection_lost'): void;
    /** Native lifecycle signals, when hooks alone do not report a complete response. */
    onTurnStarted?(agentSessionId: string, turnId: string): void;
    onLatestTurn?(agentSessionId: string, turnId: string): void;
    onTurnCompleted?(agentSessionId: string, turn: { turn_id: string; result: string | null; outcome: TurnOutcome; plan?: boolean }): void;
    /**
     * The native agent's latest Turn had already ended when it was read, so its
     * completion was not observed. This corrects a Session's state; it announces nothing.
     */
    onAtRest?(agentSessionId: string, turnId: string): void;
    /** A verified native control connection became available or was lost. */
    onControlsChanged?(agentSessionId: string): void;
    onSessionEnded?(agentSessionId: string, reason: string): void;
  }): void;
  watch(agentSessionId: string): void;
  unwatch(agentSessionId: string): void;
  /**
   * Whether an observed native connection can take over this permission request.
   * The hook may abstain only after this confirms an available native return path.
   */
  prepareApproval?(agentSessionId: string, toolName: string): Promise<boolean>;
  stop(): Promise<void>;
}

export type AgentEvent =
  | { type: 'agent.background_changed'; background: import('./session.js').SessionBackground }
  /** Native wakeups have their own Turn and never acknowledge a queued user input. */
  | { type: 'agent.native_turn_started'; native_turn_id: string }
  | { type: 'agent.background'; task_id: string; state: 'started' | 'stopped' }
  | { type: 'agent.turn_accepted'; native_turn_id: string | null }
  | { type: 'agent.tool_completed'; tool_use_id: string }
  /** A translatable Operator notice from an adapter; parameters contain no agent wire data. */
  | { type: 'agent.notice'; key: string; text: string; level: 'info' | 'warn' | 'error'; params?: Record<string, string | number> }
  /** The agent has told us its own id for this Session. */
  | { type: 'agent.ready'; agent_session_id: string; transcript_path?: string | null }
  /** Assistant prose. May arrive in several parts within one Turn. */
  | { type: 'agent.text'; text: string }
  /**
   * A fragment of assistant prose as it is generated, ahead of the `agent.text` that
   * will carry the same words whole. For showing progress only: nothing should be
   * recorded from these, because the whole text always follows — except after an
   * interrupt, which can cut a message off mid-stream.
   */
  | { type: 'agent.text_delta'; text: string }
  /**
   * The agent picked up a tool. Carries the agent's own call id when it has one,
   * which is the correlation anchor for an Approval that arrives without one
   * (ARCHITECTURE §4.3).
   */
  | { type: 'agent.tool_use'; tool_name: string; tool_use_id: string | null; input: Record<string, unknown> }
  /**
   * The agent's own Title for the Session: the name it gave it, or a new one. Adapters
   * pass on what the agent says and never make one up (ADR-0011). A native preview
   * can fill an empty title but must not replace a name. Omitted source means name.
   */
  | { type: 'agent.titled'; title: string; source?: 'name' | 'preview' }
  /**
   * The model the agent says it is running on, as it names it. Sent when it first says,
   * and again only if that changes; the adapter neither picks nor renames one.
   */
  | { type: 'agent.model'; model: string }
  /**
   * The agent's own permission mode, in its own words, as its hooks report it. Sent
   * when it first says and again when it changes; the adapter never picks one.
   */
  | { type: 'agent.permission_mode'; mode: string }
  /** The Turn is over and the agent is at rest. */
  | {
      type: 'agent.turn_completed';
      /** An explicit completed plan from the agent, never inferred from its mode or reply. */
      plan?: string | null;
      is_error: boolean;
      /** The Turn ended because `interrupt()` asked it to, not because it finished. */
      interrupted: boolean;
      result: string | null;
      duration_ms: number;
      cost_usd: number | null;
    }
  /** The agent is blocked on the Operator, in-band. See AgentRequest. */
  | ({ type: 'agent.request' } & AgentRequest)
  /**
   * The agent stopped waiting on a request without being answered — its Turn was
   * interrupted, say. Whatever was showing it can no longer do anything.
   */
  | { type: 'agent.request_withdrawn'; request_id: string }
  | { type: 'agent.stderr'; text: string }
  /** Structured adapter diagnostics, kept in service logs rather than the conversation. */
  | { type: 'agent.diagnostic'; level: 'debug' | 'warn'; message: string; fields: Record<string, unknown> }
  /** The adapter could not make sense of the agent's output. */
  | { type: 'agent.protocol_error'; detail: string }
  /**
   * The agent was stopped without ever taking the message in flight, as its own records
   * show: no Turn ran, so the message is the caller's to deliver again (in place of a
   * failed `agent.turn_completed`).
   */
  | { type: 'agent.input_undelivered' }
  /**
   * The process is gone. `stop_reason` is set when the adapter stopped it itself, for
   * example because the agent never confirmed a message (`input_unconfirmed`).
   */
  | { type: 'agent.exited'; code: number | null; signal: string | null; stop_reason?: string };

export interface AgentSpawnSpec {
  /**
   * Which agent to run, as configured — `claude`, `codex`. An opaque key to the Daemon,
   * which only passes it to the factory that knows what it means.
   */
  agentKind: string;
  /** Working directory for the Session. */
  cwd: string;
  /** When set, continue an existing transcript instead of starting fresh. */
  resumeSessionId: string | null;
  /**
   * When set, start a new conversation that is a copy of this one: a side chat
   * (ADR-0027). The source is only read, never resumed or written, so it may be running
   * elsewhere at the same time. Never set together with `resumeSessionId`.
   */
  forkFrom?: AgentFork | null;
  requireResume?: boolean;
  model: string | null;
  reasoningEffort?: string | null;
  workMode?: string | null;
  /**
   * One of this agent's own modes, passed to it verbatim, or null to pass none and let
   * the agent's own settings decide. The adapter never translates, narrows or fills it
   * in, and adds no permission rules of its own (ADR-0011).
   */
  mode: AgentMode | null;
  /**
   * The command line that the agent should invoke when it needs a permission
   * decision. Built by the Daemon so that it points at this Daemon's socket.
   */
  hookCommand: string;
  extraArgs: string[];
  env: Record<string, string>;
  /**
   * Whether the Session already has its agent's Title. An agent that titles on request
   * asks again for a resumed Session without one; its first run may have ended before
   * the title came back. Absent means only a fresh Session is untitled.
   */
  titled?: boolean;
}

/** The conversation a side chat copies, as `AgentSpawnSpec.forkFrom` names it. */
export interface AgentFork {
  /** The source's own id in its agent: a Claude session id, a Codex thread id. */
  agentSessionId: string;
  /** The source's transcript as its agent reported it, which also locates the agent's configuration. */
  transcriptPath: string | null;
  /**
   * Whether the source may still be writing, mid-Turn: its last tool call can then have
   * a result the copy does not have yet, which the agent should say rather than call it
   * interrupted.
   */
  sourceLive: boolean;
}

export interface AgentAdapter extends AgentRequestSource {
  readonly background?: import('./session.js').SessionBackground;
  /** Null until the agent reports one; pre-filled when resuming. */
  readonly agentSessionId: string | null;
  readonly running: boolean;
  /**
   * The agent's own process while it runs, when the adapter can name it. Lets a
   * native-session check tell this adapter's process from another writer.
   */
  readonly pid?: number | null;

  /**
   * Where permission requests should reach the Operator. An adapter-owned path
   * requires permission hooks to abstain first, so the agent can apply its native
   * policy before raising an `agent.request`. Omitted means hooks remain in use.
   * Questions and forms keep their existing return paths.
   */
  readonly approvalRequestSource?: 'hook' | 'adapter';

  /** Spawns the process. Resolves once it is accepting input. */
  start(): Promise<void>;

  /**
   * Queues one Turn. Turns are serialised: the next prompt is not written until
   * the previous Turn has completed, so a Parked Session cannot be overtaken.
   * `title` is the Operator's own words when `text` adds to them, such as a side
   * chat's boundary (ADR-0027): what an adapter that asks its agent to title a Session
   * from its first message hands the titler instead.
   * `attachments` are files on this Node sent with the message (ADR-0035): pictures go to
   * the agent as pictures where it takes them, and every other file by its path.
   */
  submit(text: string, skill?: import('./skills.js').AgentSkill, title?: string, attachments?: readonly import('./attachments.js').AttachmentInfo[]): void;

  /** Number of prompts queued behind the Turn in flight. */
  readonly queueDepth: number;

  onEvent(handler: (event: AgentEvent) => void): () => void;

  /**
   * Waits for an already requested Title, without starting another model call.
   * The caller may cancel the wait to resume work, stop, or enforce a deadline.
   * Optional for adapters that have no asynchronous naming operation.
   */
  waitForTitle?(signal: AbortSignal): Promise<void>;

  /**
   * Stops the Turn in flight without stopping the agent: the Turn completes with
   * `interrupted: true` and the Session stays resident for the next one. Anything
   * the Turn was blocked on — a parked hook, a running tool — is abandoned by the
   * agent itself. Returns false, and does nothing, when no Turn is in flight.
   */
  interrupt(): boolean;

  /**
   * Ends the process. Defaults to a signal that reaps the whole tree including
   * any blocked hook — the ungraceful signal orphans it instead (ARCHITECTURE §4.5).
   */
  stop(): Promise<void>;

  /**
   * Delivers the Operator's answer to an in-band `agent.request`. Adapters whose
   * agent only ever asks through a hook never raise one, and ignore this.
   */
  answer(requestId: string, answer: AgentAnswer): void;

  /**
   * Gives an in-band `agent.request` back to the agent unanswered, because Boss Agent cannot
   * put it to the Operator — or the Operator cancelled it without deciding. The agent
   * then does whatever it does with a request nobody answered; Boss Agent answers nothing
   * on anyone's behalf (ADR-0011). Hook-only adapters ignore this.
   */
  handBack(requestId: string, reason: string): void;

  /**
   * How long the agent itself will keep an in-band request open, or null when it has
   * not been seen to give up. The counterpart of the Daemon's hook park cap.
   */
  readonly requestParkCapMs: number | null;

  /**
   * Best-effort lookup of the agent's own call id for a tool call, so an
   * Approval that arrives without one can still be tied to it (ARCHITECTURE §4.3).
   */
  findRecentToolUse(toolName: string, input: Record<string, unknown>): string | null;

  /**
   * Hands this adapter's live agent to a successor generation in the same process, or
   * null while it holds work in flight (ADR-0021). After a handover it touches nothing
   * again unless the handover's `restore` gives everything back. Absent from adapters
   * that cannot.
   */
  exportForHandover?(): unknown;
}

export type AgentAdapterFactory = ((spec: AgentSpawnSpec) => AgentAdapter) & {
  /**
   * Has this release's code take over a running adapter of an earlier one, keeping its
   * agent process (ADR-0021). Null when it cannot be handed over now; throws when the
   * handover is incompatible, after the old adapter has been given everything back.
   */
  takeOver?: (from: AgentAdapter) => AgentAdapter | null;
};

/**
 * Recovers what an agent last said, from a transcript the Daemon does not own.
 *
 * Only Terminal-origin Sessions need this. For one of our own, the closing result
 * arrives on the stream we are already reading; for a Session started in a terminal
 * there is no stream. Its `Stop` hook passes on the last message where the agent gives
 * it, and this is the fallback when it does not. Without either, the Operator is told
 * a task they are not watching is done and has to open a laptop to find out what it
 * did — which is most of the trip this is meant to save.
 *
 * A fallback only: the `Stop` hook fires before the agent has written its last message
 * to the transcript, so a read then can find an earlier one.
 *
 * Resolves `null` for anything it cannot make sense of, and never rejects: a
 * transcript format is not a public contract, and a completion notification that
 * fails to arrive because a file changed shape would be a worse bug than a terse one.
 */
export type TranscriptTailReader = (transcriptPath: string) => Promise<string | null>;

/**
 * Recovers the Title an agent gave a Session, from a transcript the Daemon does not own
 * — the counterpart of `TranscriptTailReader`, for the same Terminal-origin Sessions.
 * The one the Operator set by hand wins over one the agent generated.
 *
 * Resolves `null` when there is none or the file cannot be read, and never rejects.
 */
export type TranscriptTitleReader = (transcriptPath: string) => Promise<string | null>;

/** Reads a terminal Session's native name without teaching the Daemon agent formats. */
export type SessionTitleReader = (session: {
  agent: string | null;
  agentSessionId: string;
  transcriptPath: string | null;
}) => Promise<string | null>;

/**
 * Recovers the model a Session's agent last answered with, from the same transcript and
 * for the same Terminal-origin Sessions, as the agent names it.
 *
 * Resolves `null` when it has not said or the file cannot be read, and never rejects.
 */
export type TranscriptModelReader = (transcriptPath: string) => Promise<string | null>;

/**
 * Whether a Terminal-origin Session's last Turn ended with the Operator stopping it at
 * the keyboard, read from the transcript the Daemon does not own. An agent runs no hook
 * for that, so without it a Session stopped this way would read as working until its
 * next Turn ended.
 *
 * Resolves false when it cannot tell, and never rejects.
 */
export type TranscriptInterruptReader = (transcriptPath: string) => Promise<boolean>;
