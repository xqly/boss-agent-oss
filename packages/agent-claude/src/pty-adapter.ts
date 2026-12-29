import { claudePromptSupported } from './skills.js';
import { backgroundGone, keepBackgroundDetails, recordBackgroundLaunch, retainsBackground, validSessionBackground, withAttachedFiles, withBackgroundLaunches, type AgentSkill, type AttachmentInfo, type BackgroundLaunches, type SessionBackground } from '@boss/protocol';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { constants } from 'node:os';
import { homedir } from 'node:os';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer, type Server, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { spawn, type IPty } from 'node-pty';
import xterm from '@xterm/headless';
import { english, type MessageKey } from '@boss/i18n';
import {
  createLineDecoder, encodeLine, isHookFrame, parseLine,
  type AgentAdapter, type AgentAnswer, type AgentEvent, type AgentSpawnSpec,
  type DaemonFrame, type HookApprovalRequestFrame, type HookFrame, type HookProgressFrame,
  type HookSettledFrame,
  OWNER_SENTINEL,
  bossHome,
} from '@boss/protocol';
import { CLAUDE_HOOK_PARK_CAP_MS, stableKey } from './adapter.js';
import { autoModeKey } from './auto-mode.js';
import { CLAUDE_PTY_REQUEST_TIMEOUT_S, serialisePtySettings } from './settings.js';
import { readClaudeHistorySince, readClaudeInputArrived, readClaudeInputBlocked, readClaudeQueuedInputs, readClaudeStopOutcome, readClaudeTranscriptInterrupted, readClaudeTranscriptModel, readClaudeTranscriptTitle, readClaudeTurnReplied } from './transcript.js';
import { boxHoldsMessage, boxShows, messageBoxText, pictureMarks, sameMessage, screenHeading, screenLines } from './message-box.js';
import { claudeTitleUsable, requestClaudeTitle, type ClaudeTitler } from './title.js';
import { workspaceTrustKey } from './workspace-trust.js';
import { claudeConfigDirOf } from './native-sessions.js';

export interface ClaudePtyAdapterOptions {
  bin?: string;
  /** Beside the Node's socket in production; tests pass their own directory. */
  runtimeDir?: string;
  startTimeoutMs?: number;
  startupInputDelayMs?: number;
  inputTimeoutMs?: number;
  stopGraceMs?: number;
  interruptGraceMs?: number;
  requestRecoveryMs?: number;
  settleTimeoutMs?: number;
  pasteDelayMs?: number;
  /**
   * Ask Claude Code's own titler to name an untitled Session after its first usable
   * prompt, as its terminal does when nothing turns that off (ADR-0021). Off unless the
   * composer passes the Operator's `agent.titleTasks`.
   */
  titleTasks?: boolean;
  /** How the title is asked for; tests pass a fake. */
  titler?: ClaudeTitler;
  /** How long to watch the transcript for Claude's own title when its terminal titles. */
  nativeTitleWaitMs?: number;
  /** After Enter, how long before a message still in Claude's box gets Enter once more. */
  enterRetryMs?: number;
  /** How long the screen must stand still before that second Enter. */
  screenSettleMs?: number;
  /** How long a paste may take to show in Claude's box before its Enter is withheld. */
  boxWaitMs?: number;
}

interface PendingRequest {
  id: string;
  frame: HookApprovalRequestFrame;
  connections: Set<Socket>;
  response: DaemonFrame | null;
}

interface DisplayMessage {
  chunks: Map<number, string>;
  next: number;
  last: number | null;
  text: string;
  emitted: boolean;
}

interface Delivery {
  message: string;
  /** When it was pasted: Claude's history records a submission from then on. */
  pastedAt: number;
  /** Enter has been sent for it, and when; 0 before. */
  enterAt: number;
  retried: boolean;
  /** An input hook spoke while it was waiting: Claude took some input, so it is never sent again. */
  hookSeen: boolean;
  screen: string;
  screenAt: number;
}

/** The contract a settled terminal is handed over under, inside one process (ADR-0021). */
export const CLAUDE_PTY_HANDOVER = 'claude-pty/1';
/** The emulator's own version: a screen it holds is only ever read by the same one. */
const EMULATOR = (createRequire(import.meta.url)('@xterm/headless/package.json') as { version: string }).version;
/** The hook frames this code reads; a handed-over agent keeps sending its own release's. */
const HOOK_FRAME_VERSION = 1;

/**
 * What a settled terminal hands to the next generation's code: the live agent, its
 * emulator and hook listener, and what it knows between Turns. Never written down.
 */
export interface ClaudePtyHandover {
  readonly contract: typeof CLAUDE_PTY_HANDOVER;
  readonly emulator: string;
  readonly hookFrame: number;
  readonly spec: AgentSpawnSpec;
  readonly id: string;
  readonly child: IPty;
  readonly terminal: xterm.Terminal;
  readonly server: Server;
  readonly directory: string;
  readonly state: {
    transcript: string | null; model: string | null; permissionMode: string | null;
    background: SessionBackground | undefined; tasks: string[]; launches: BackgroundLaunches | undefined;
    completedNativeTurns: string[]; conversationStarted: boolean; lastText: string | null;
    transcriptTitled: boolean; titleState: 'off' | 'idle' | 'running' | 'done'; turn: number;
    /** Absent from an earlier release's handover: the successor reads the screen instead. */
    boxSeen?: boolean;
  };
  /** Gives everything back to the adapter that handed it over, when its successor cannot take it. */
  restore(): void;
}

/**
 * An owned interactive terminal. Hooks, rather than screen scraping, carry
 * output, tools, approvals and Turn boundaries. The emulator answers terminal
 * queries and recognizes the startup folder-trust menu; it is never a second
 * chat transcript.
 */
export class ClaudePtyAdapter implements AgentAdapter {
  private child: IPty | null = null;
  private terminal: xterm.Terminal | null = null;
  private server: Server | null = null;
  private directory: string | null = null;
  private sockets = new Set<Socket>();
  private handlers = new Set<(event: AgentEvent) => void>();
  private queue: Array<{ prompt: string; images: string[]; unsupported: boolean; title?: string }> = [];
  /** What the Turn in flight is titled by, when that is not its input (`submit`'s `title`). */
  private currentTitle: string | null = null;
  private requests = new Map<string, PendingRequest>();
  private requestKeys = new Map<string, string>();
  private messages = new Map<string, DisplayMessage>();
  private tools = new Map<string, { name: string; input: string }>();
  private tasks = new Set<string>();
  private backgroundState: SessionBackground | undefined;
  /** Background work this process's tool calls started, by id, until the registry lists it. */
  private launches: BackgroundLaunches | undefined;
  private conversationStarted = false;
  private hookQueue: Promise<void> = Promise.resolve();
  private deferredSubmission: { prompt: string; needsEnter: boolean; pastedAt: number } | null = null;
  private stopProposal: { frame: HookSettledFrame; baseline: number } | null = null;
  private completedNativeTurns = new Set<string>();
  private currentInput: string | null = null;
  private accepted = false;
  /** Claude's transcript shows the message in flight queued, waiting for Claude to take it. */
  private inputQueued = false;
  private ready = false;
  private permissionMode: string | null = null;
  private workspaceTrust: 'unseen' | 'selecting' | 'accepted' = 'unseen';
  private autoMode: 'unseen' | 'selecting' | 'accepted' = 'unseen';
  private started = false;
  private exited = false;
  private stopping = false;
  private stopReason: string | null = null;
  /** The adapter's own reason for stopping a process that was still running; a crash first is a crash. */
  private safetyStop: string | null = null;
  private interrupting = false;
  private nativeRequest = false;
  private turnStartedAt = 0;
  private turn = 0;
  private transcript: string | null = null;
  private model: string | null = null;
  private lastText: string | null = null;
  private outputPending = 0;
  private startupInputTimer: NodeJS.Timeout | null = null;
  private submissionTimer: NodeJS.Timeout | null = null;
  private inputPoll: NodeJS.Timeout | null = null;
  private turnPoll: NodeJS.Timeout | null = null;
  private nativeTurnId: string | null = null;
  private inputBaseline = 0;
  private pasteTimer: NodeJS.Timeout | null = null;
  private settleTimer: NodeJS.Timeout | null = null;
  private settlePoll: NodeJS.Timeout | null = null;
  private settleGeneration = 0;
  private interruptTimer: NodeJS.Timeout | null = null;
  private interruptPoll: NodeJS.Timeout | null = null;
  /** After a Stop's Esc: whether Claude put the message back in its box (`checkRestored`). */
  private restorePoll: NodeJS.Timeout | null = null;
  private restoreUntil = 0;
  private restoreScreen = '';
  private restoreScreenAt = 0;
  private clearingDraft = false;
  private requestRecoveryTimer: NodeJS.Timeout | null = null;
  private requestRecoveryNeeded = false;
  private pumpTimer: NodeJS.Timeout | null = null;
  /** The message on its way into Claude's box until a hook confirms it, checked against the screen. */
  private delivery: Delivery | null = null;
  /**
   * This screen has shown Claude's message box. Until it has, the box is not looked for:
   * a screen this code cannot read gets its Enter as it always did (`enterWhenTaken`).
   */
  private boxSeen = false;
  /** How much of the transcript was written when the adapter stopped the agent itself. */
  private stopBaseline: number | null = null;
  private deliveryPoll: NodeJS.Timeout | null = null;
  private resolveReady: (() => void) | null = null;
  private rejectReady: ((error: Error) => void) | null = null;
  private startPromise: Promise<void> | null = null;
  private finalized: Promise<void>;
  private resolveFinalized!: () => void;
  private metadata: Promise<void> | null = null;
  /** `idle` until the first usable prompt; one attempt per process, as Claude's terminal makes. */
  private titleState: 'off' | 'idle' | 'running' | 'done';
  private titleJob: Promise<void> | null = null;
  private titleAbort: AbortController | null = null;
  /** The transcript has a title of Claude's own, which a generated one never replaces. */
  private transcriptTitled = false;
  private readonly id: string;
  private readonly options: Required<ClaudePtyAdapterOptions>;
  /** What this adapter listens with on the agent and its emulator, so a handover can let go. */
  private bindings: Array<{ dispose(): void }> = [];
  /** Hook frames received and not yet handled. */
  private pendingHooks = 0;
  /** Handed to a successor: this adapter touches the agent no more. */
  private handedOver = false;
  /**
   * Taken over from an earlier release's adapter, until a whole Turn has gone through this
   * code: a doubt ends the Turn and keeps the agent instead of stopping it (ADR-0021).
   */
  private probation = false;
  private readonly connection = (socket: Socket): void => this.connectHook(socket);
  private readonly serverError = (error: Error): void => this.error(`terminal hook connection: ${describe(error)}`);

  constructor(private readonly spec: AgentSpawnSpec, options: ClaudePtyAdapterOptions = {}) {
    this.id = spec.resumeSessionId ?? randomUUID();
    this.options = {
      bin: options.bin ?? 'claude',
      runtimeDir: options.runtimeDir ?? join(bossHome({ ...process.env, ...spec.env }), 'pty'),
      startTimeoutMs: options.startTimeoutMs ?? 30_000,
      startupInputDelayMs: options.startupInputDelayMs ?? 750,
      inputTimeoutMs: options.inputTimeoutMs ?? 10_000,
      stopGraceMs: options.stopGraceMs ?? 2_000,
      interruptGraceMs: options.interruptGraceMs ?? 15_000,
      requestRecoveryMs: options.requestRecoveryMs ?? 5_000,
      settleTimeoutMs: options.settleTimeoutMs ?? CLAUDE_HOOK_PARK_CAP_MS + 5_000,
      pasteDelayMs: options.pasteDelayMs ?? 100,
      titleTasks: options.titleTasks ?? false,
      titler: options.titler ?? ((request) => requestClaudeTitle(request, { bin: options.bin ?? 'claude' })),
      nativeTitleWaitMs: options.nativeTitleWaitMs ?? 30_000,
      enterRetryMs: options.enterRetryMs ?? 2_000,
      screenSettleMs: options.screenSettleMs ?? 1_000,
      boxWaitMs: options.boxWaitMs ?? 3_000,
    };
    this.titleState = this.options.titleTasks && !(spec.titled ?? spec.resumeSessionId !== null) ? 'idle' : 'off';
    this.finalized = new Promise((resolve) => { this.resolveFinalized = resolve; });
  }

  get agentSessionId(): string | null { return this.ready || this.spec.resumeSessionId ? this.id : null; }
  get running(): boolean { return this.child !== null && !this.exited && !this.handedOver; }
  get pid(): number | null { return this.running ? this.child!.pid : null; }
  get background(): SessionBackground | undefined {
    // Taken over, a missing snapshot reads as unknown work, which keeps the agent, never as none.
    return this.backgroundState ?? (this.probation ? { tasks: 0, scheduled: 0, known: false, observed_at: 0 } : undefined);
  }
  /**
   * Prompts waiting behind an earlier one. Between Turns the head is the next Turn,
   * waiting only for the terminal before its paste, so it is not counted.
   */
  get queueDepth(): number { return this.currentInput === null ? Math.max(0, this.queue.length - 1) : this.queue.length; }
  /** The deadline this terminal's permission and form hooks are given (settings.ts). */
  readonly requestParkCapMs = CLAUDE_PTY_REQUEST_TIMEOUT_S * 1000;
  /** Whether this Session asks Claude's own titler when Claude has not titled it (ADR-0021). */
  get titleTasks(): boolean { return this.options.titleTasks; }

  buildArgs(): string[] {
    const fork = this.spec.forkFrom;
    // A side chat copies its source under an id of its own; the source is only read, so
    // `--resume` here never makes this process a second writer of it (ADR-0027).
    const identity = fork && !this.spec.resumeSessionId
      ? ['--resume', fork.agentSessionId, '--fork-session', '--session-id', this.id]
      : [this.spec.resumeSessionId ? '--resume' : '--session-id', this.id];
    const args = [...identity, '--settings', serialisePtySettings({ hookCommand: this.spec.hookCommand })];
    if (this.spec.mode) args.push('--permission-mode', this.spec.mode);
    if (this.spec.model) args.push('--model', this.spec.model);
    if (this.spec.reasoningEffort) args.push('--effort', this.spec.reasoningEffort);
    args.push(...this.spec.extraArgs);
    return args;
  }

  start(): Promise<void> {
    this.startPromise ??= this.startOnce();
    return this.startPromise;
  }

  private async startOnce(): Promise<void> {
    if (this.started || this.stopping) throw new Error('terminal Session already stopped');
    if (!forkReachable(this.spec)) throw new Error('the conversation to copy is kept under another Claude configuration');
    this.started = true;
    try {
      await mkdir(this.options.runtimeDir, { recursive: true, mode: 0o700 });
      this.directory = await mkdtemp(join(this.options.runtimeDir, 's-'));
      await chmod(this.directory, 0o700);
      const socketPath = join(this.directory, 'hook.sock');
      this.server = createServer(this.connection);
      await new Promise<void>((resolve, reject) => {
        this.server!.once('error', reject);
        this.server!.listen(socketPath, resolve);
      });
      await chmod(socketPath, 0o600);
      this.server.on('error', this.serverError);
      if (this.stopping) { await this.cleanup(); throw new Error('terminal Session stopped during startup'); }
      const ready = new Promise<void>((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
      const deadline = setTimeout(() => this.rejectReady?.(new Error('Claude terminal did not report SessionStart; complete login or remaining setup prompts in the native CLI first')), this.options.startTimeoutMs);
      this.terminal = new xterm.Terminal({ cols: 120, rows: 40, scrollback: 100, allowProposedApi: true, logLevel: 'off' });
      try {
        this.child = spawn(this.options.bin, this.buildArgs(), {
          name: 'xterm-256color', cols: 120, rows: 40, cwd: this.spec.cwd,
          env: { ...process.env, ...this.spec.env, ...forkEnv(this.spec), BOSS_PTY_SESSION: this.id, BOSS_PTY_SOCKET: socketPath },
        });
        this.bindTerminal();
        await ready;
      } finally {
        clearTimeout(deadline);
        this.resolveReady = null;
        this.rejectReady = null;
      }
      this.schedulePump();
    } catch (error) {
      // A start Boss Agent ended itself leaves the Operator nothing to finish in Claude.
      if (!this.stopping) {
        this.diagnostic('terminal agent did not become ready', { agent_pid: this.pid,
          screen: this.terminal ? screenHeading(screenLines(this.terminal)) : null }, true);
        this.notice('notice.terminalStartUnconfirmed');
      }
      this.error(`terminal start failed: ${describe(error)}`);
      await this.stop('startup_unconfirmed');
      throw error;
    }
  }

  /** Listens on the agent and its emulator: output to the screen, the screen's answers back, the exit. */
  private bindTerminal(): void {
    const child = this.child!, terminal = this.terminal!;
    this.bindings.push(terminal.onData((data) => { if (this.running && !this.stopping) child.write(data); }));
    this.bindings.push(child.onData((data) => {
      if (!this.terminal) return;
      const bytes = Buffer.byteLength(data);
      this.outputPending += bytes;
      if (this.outputPending > 1024 * 1024) this.child?.pause();
      this.terminal.write(data, () => {
        this.outputPending -= bytes;
        if (this.running && this.outputPending < 256 * 1024) this.child?.resume();
        this.scheduleStartupDialog();
      });
    }));
    this.bindings.push(child.onExit(({ exitCode, signal }) => { void this.finish(exitCode, signalName(signal)); }));
  }

  private unbindTerminal(): void {
    for (const binding of this.bindings.splice(0)) binding.dispose();
  }

  /**
   * Whether nothing is in flight that a successor's code would have to pick up halfway:
   * standing by between Turns, every hook answered, the screen up to date, no timer set.
   * The pump after a Turn has nothing to send, an answered request is done with, and the
   * successor reads the transcript's title and model again, so none of them waits.
   */
  private handoverReady(): boolean {
    return this.ready && this.running && !this.stopping && !this.handedOver && !!this.terminal && !!this.server && !!this.directory
      && this.currentInput === null && this.queue.length === 0 && this.delivery === null && this.deferredSubmission === null
      && !this.accepted && !this.interrupting && !this.clearingDraft && !this.nativeRequest
      && ![...this.requests.values()].some((request) => !request.response)
      && this.sockets.size === 0 && this.pendingHooks === 0 && this.outputPending === 0 && this.titleState !== 'running'
      && !this.settleTimer && !this.settlePoll && !this.inputPoll && !this.turnPoll && !this.interruptTimer
      && !this.interruptPoll && !this.restorePoll && !this.requestRecoveryTimer && !this.startupInputTimer
      && !this.submissionTimer && !this.pasteTimer && !this.deliveryPoll;
  }

  /**
   * Lets go of a settled agent for the next generation's code to take over in the same
   * process (ADR-0021), or null while anything is in flight. Everything happens in one
   * synchronous turn with the successor's takeover, so no output or hook is missed.
   */
  exportForHandover(): ClaudePtyHandover | null {
    if (!this.handoverReady()) return null;
    const child = this.child!, terminal = this.terminal!, server = this.server!;
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.pumpTimer = null;
    child.pause();
    this.unbindTerminal();
    server.off('connection', this.connection);
    server.off('error', this.serverError);
    this.handedOver = true;
    return {
      contract: CLAUDE_PTY_HANDOVER, emulator: EMULATOR, hookFrame: HOOK_FRAME_VERSION,
      spec: this.spec, id: this.id, child, terminal, server, directory: this.directory!,
      state: {
        transcript: this.transcript, model: this.model, permissionMode: this.permissionMode,
        background: this.backgroundState, tasks: [...this.tasks], launches: this.launches,
        completedNativeTurns: [...this.completedNativeTurns], conversationStarted: this.conversationStarted,
        lastText: this.lastText, transcriptTitled: this.transcriptTitled, titleState: this.titleState, turn: this.turn,
        boxSeen: this.boxSeen,
      },
      restore: () => {
        if (!this.handedOver) return;
        this.handedOver = false;
        server.on('connection', this.connection);
        server.on('error', this.serverError);
        this.bindTerminal();
        child.resume();
      },
    };
  }

  /**
   * This release's code takes over the agent an earlier adapter runs (ADR-0021): null
   * when that one cannot hand it over now. An incompatible handover gives everything
   * back to the old adapter and throws.
   */
  static takeOver(from: AgentAdapter, options: ClaudePtyAdapterOptions = {}): ClaudePtyAdapter | null {
    const handover = from.exportForHandover?.() as ClaudePtyHandover | null | undefined;
    if (!handover) return null;
    try {
      if (handover.contract !== CLAUDE_PTY_HANDOVER || handover.emulator !== EMULATOR || handover.hookFrame !== HOOK_FRAME_VERSION) {
        throw new Error(`incompatible terminal handover ${String(handover.contract)} ${String(handover.emulator)}`);
      }
      const adapter = new ClaudePtyAdapter({ ...handover.spec, resumeSessionId: handover.id }, options);
      adapter.receiveHandover(handover);
      return adapter;
    } catch (error) {
      handover.restore();
      throw error;
    }
  }

  private receiveHandover(handover: ClaudePtyHandover): void {
    const { state } = handover;
    this.started = true;
    this.ready = true;
    this.startPromise = Promise.resolve();
    this.workspaceTrust = 'accepted';
    this.autoMode = 'accepted';
    this.child = handover.child;
    this.terminal = handover.terminal;
    this.server = handover.server;
    this.directory = handover.directory;
    this.transcript = state.transcript;
    this.model = state.model;
    this.permissionMode = state.permissionMode;
    this.backgroundState = state.background;
    this.tasks = new Set(state.tasks);
    this.launches = state.launches;
    this.completedNativeTurns = new Set(state.completedNativeTurns);
    this.conversationStarted = state.conversationStarted;
    this.lastText = state.lastText;
    this.transcriptTitled = state.transcriptTitled;
    this.titleState = state.titleState;
    this.turn = state.turn;
    // An earlier release does not say whether it saw the box; the screen it hands over does.
    this.boxSeen = state.boxSeen === true;
    this.readBox();
    try { this.inputBaseline = this.transcript ? statSync(this.transcript).size : 0; } catch { this.inputBaseline = 0; }
    this.probation = true;
    this.server.on('connection', this.connection);
    this.server.on('error', this.serverError);
    this.bindTerminal();
    this.child.resume();
    // What the old code may still have been reading when it let go.
    this.metadata = this.refreshMetadata();
  }

  /**
   * Ends what the adapter cannot confirm. Taken over by this code, until a whole Turn has
   * gone through it, a doubt ends the Turn and keeps the agent with its background work
   * and conversation for the Operator to decide; otherwise the agent is stopped.
   */
  private giveUp(reason: string, key: MessageKey | null): Promise<void> {
    if (this.probation && this.running && !this.stopping && this.currentInput !== null) {
      this.diagnostic('kept the agent after a takeover', { stop_reason: reason, agent_pid: this.pid }, true);
      this.notice('notice.terminalKeptAfterSwitch');
      return this.complete(null, true);
    }
    if (key) this.notice(key);
    return this.stop(reason);
  }

  private scheduleStartupDialog(): void {
    if (this.startupInputTimer) clearTimeout(this.startupInputTimer);
    this.startupInputTimer = null;
    if (!this.terminal || !this.running || this.stopping || this.ready) return;
    if (this.workspaceTrust === 'accepted' && (this.spec.mode !== 'auto' || this.autoMode === 'accepted')) return;
    // Native terminal negotiation can reset the initial menu selection. Allow
    // that and subsequent redraws to settle before interpreting or sending keys.
    this.startupInputTimer = setTimeout(() => {
      this.startupInputTimer = null;
      this.confirmStartupDialog();
    }, this.options.startupInputDelayMs);
  }

  private confirmStartupDialog(): void {
    if (!this.terminal || !this.running || this.stopping || this.ready || this.outputPending > 0) return;
    if (this.workspaceTrust !== 'accepted') {
      const key = workspaceTrustKey(this.terminal);
      if (key && (key === '\r' || this.workspaceTrust !== 'selecting')) {
        // A direction is sent once. Wait for a rendered selection of Yes before
        // Enter, since sending both in one input event can submit the old selection.
        this.workspaceTrust = key === '\r' ? 'accepted' : 'selecting';
        this.child!.write(key);
        return;
      }
    }
    if (this.spec.mode !== 'auto' || this.autoMode === 'accepted') return;
    const key = autoModeKey(this.terminal);
    if (!key || (key !== '\r' && this.autoMode === 'selecting')) return;
    this.autoMode = key === '\r' ? 'accepted' : 'selecting';
    this.child!.write(key);
  }

  submit(text: string, skill?: AgentSkill, title?: string, attachments: readonly AttachmentInfo[] = []): void {
    // These bytes are terminal controls, not prompt text. Never let a prompt
    // close bracketed paste or issue keys to a native permission dialog.
    // The native paste handler expands each tab to four spaces. Do it before
    // submission so confirmation compares the text the model actually receives.
    // Pictures are pasted as their paths, which Claude takes as pictures (ADR-0035);
    // every other file is named in the message for Claude to read.
    const prompt = withAttachedFiles(text, attachments.filter((file) => !file.image)).replace(/\r\n?/g, '\n').replace(/\t/g, '    ');
    const images = attachments.filter((file) => file.image).map((file) => file.path);
    if (this.stopping || this.exited || this.handedOver) throw new Error('terminal Session has exited');
    // eslint-disable-next-line no-control-regex -- A message of pictures alone still holds no terminal controls.
    const supported = images.length > 0 && !prompt.trim() ? !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(prompt) : claudePromptSupported(prompt, skill);
    this.queue.push({ prompt, images, unsupported: !supported, ...(title ? { title } : {}) });
    this.schedulePump();
  }

  onEvent(handler: (event: AgentEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /** Waits for the transcript read after a Turn and for a title being asked for, whichever exist. */
  async waitForTitle(signal: AbortSignal): Promise<void> {
    const pending = [this.metadata, this.titleJob].filter((work): work is Promise<void> => work !== null);
    if (pending.length === 0 || signal.aborted) return;
    await new Promise<void>((resolve) => {
      const done = () => { signal.removeEventListener('abort', done); resolve(); };
      signal.addEventListener('abort', done, { once: true });
      void Promise.allSettled(pending).then(done);
    });
  }

  answer(requestId: string, answer: AgentAnswer): void {
    const pending = this.requests.get(requestId);
    if (!pending || pending.response) return;
    this.respond(pending, { v: 1, kind: 'daemon.decision', approval_id: requestId,
      ...(answer.mode ? { mode: answer.mode } : {}),
      decision: answer.decision, message: answer.message, answers: answer.answers,
      updated_permissions: pending.frame.suggestions });
  }

  handBack(requestId: string, reason: string): void {
    const pending = this.requests.get(requestId);
    if (pending && !pending.response) {
      this.requestRecoveryNeeded = true;
      this.respond(pending, { v: 1, kind: 'daemon.hand_back', reason });
    }
  }

  interrupt(): boolean {
    if (!this.running || this.stopping || this.handedOver || this.currentInput === null) return false;
    if (this.interrupting) return true;
    this.interrupting = true;
    this.clearInputTimers();
    this.clearRequestRecovery();
    // No input draft is written while work/approval is in flight. Esc therefore
    // targets that work, never a second injected prompt. Completion still needs
    // a lifecycle hook or a transcript interruption marker.
    this.child!.write('\x1b');
    let baseline = 0;
    try { if (this.transcript) baseline = statSync(this.transcript).size; } catch {}
    this.interruptPoll = setInterval(() => {
      let changed = false;
      try { changed = !!this.transcript && statSync(this.transcript).size > baseline; } catch {}
      if (changed && this.transcript) void readClaudeTranscriptInterrupted(this.transcript, baseline).then((stopped) => {
        if (stopped && this.interrupting) void this.complete(null, false);
      });
    }, 100);
    this.interruptTimer = setTimeout(() => {
      this.error('terminal interrupt was not confirmed; stopping the agent');
      void this.giveUp('interrupt_unconfirmed', 'notice.terminalInterruptUnconfirmed');
    }, this.options.interruptGraceMs);
    this.watchRestore(Date.now() + this.options.interruptGraceMs);
    return true;
  }

  /**
   * Claude puts a message back in its box, and writes no interrupt mark, when a Stop
   * reaches it before any reply: while the request is on its way, or the model is still
   * thinking. It also takes the message out of the conversation. The box then holds the
   * message on a screen that has stopped changing, and the transcript holds no reply.
   */
  private watchRestore(until: number): void {
    if (this.restorePoll) clearInterval(this.restorePoll);
    this.restoreUntil = until;
    this.restoreScreen = '';
    this.restoreScreenAt = Date.now();
    this.restorePoll = setInterval(() => this.checkRestored(), Math.max(20, Math.min(100, this.options.screenSettleMs / 4)));
  }

  private clearRestoreWatch(): void {
    if (this.restorePoll) clearInterval(this.restorePoll);
    this.restorePoll = null;
  }

  private checkRestored(): void {
    if (Date.now() > this.restoreUntil) { this.clearRestoreWatch(); return; }
    const message = this.currentInput;
    if (!this.terminal || !this.running || this.stopping || !this.accepted || message === null || this.clearingDraft) return;
    const lines = screenLines(this.terminal);
    const screen = lines.join('\n');
    const now = Date.now();
    if (screen !== this.restoreScreen) { this.restoreScreen = screen; this.restoreScreenAt = now; return; }
    if (now - this.restoreScreenAt < this.options.screenSettleMs) return;
    const box = this.readBox(lines);
    if (box === null || !boxHoldsMessage(box, message)) return;
    this.clearingDraft = true;
    void this.clearRestored(message).finally(() => { this.clearingDraft = false; });
  }

  /**
   * Empties Claude's box of a message a Stop gave back, so the next paste does not join
   * it, and ends the Turn as stopped: the agent and its background work go on. Ctrl+C
   * clears a box that holds text; Claude asks to exit only when the box is already empty.
   */
  private async clearRestored(message: string): Promise<void> {
    const turn = this.turn;
    const current = () => this.turn === turn && this.currentInput === message && this.running && !this.stopping;
    const replied = this.transcript ? await readClaudeTurnReplied(this.transcript, this.inputBaseline) : null;
    if (replied !== false || !current()) return;
    this.diagnostic('stopped message back in the box', { agent_pid: this.pid }, true);
    this.child!.write('\x03');
    const deadline = Date.now() + Math.max(1_000, this.options.screenSettleMs * 2);
    while (Date.now() < deadline && current()) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      // An empty box may show a suggestion of Claude's own, so only the message going counts.
      const box = this.readBox();
      if (box === null || boxHoldsMessage(box, message)) continue;
      this.interrupting = true;
      await this.complete(null, false);
      return;
    }
    if (current()) this.diagnostic('stopped message still in the box', { agent_pid: this.pid }, true);
  }

  async stop(reason = 'requested'): Promise<void> {
    // Handed over, the agent is its successor's to stop: this code signals nothing.
    if (this.handedOver) return;
    if (!this.stopping) {
      this.stopReason = reason;
      if (reason !== 'requested' && this.running) {
        this.safetyStop = reason;
        // What Claude writes from here on is its answer to being stopped, not input.
        try { this.stopBaseline = this.transcript ? statSync(this.transcript).size : null; } catch { this.stopBaseline = null; }
      }
      this.diagnostic('stopping terminal agent', { stop_reason: reason, agent_pid: this.pid,
        agent_turn_id: this.nativeTurnId, input_accepted: this.accepted,
        transcript_path: this.transcript, input_baseline: this.inputBaseline }, reason !== 'requested');
    }
    this.stopping = true;
    this.titleAbort?.abort();
    this.clearTimers();
    this.rejectReady?.(new Error('terminal Session stopped during startup'));
    if (!this.child || this.exited) {
      if (!this.exited) await this.finish(null, null);
      await this.finalized;
      return;
    }
    this.signal('SIGTERM');
    const force = setTimeout(() => this.signal('SIGKILL'), this.options.stopGraceMs);
    try { await this.finalized; }
    finally { clearTimeout(force); }
  }

  findRecentToolUse(toolName: string, input: Record<string, unknown>): string | null {
    const key = stableKey(input);
    for (const [id, tool] of [...this.tools].reverse()) if (tool.name === toolName && tool.input === key) return id;
    return null;
  }

  private schedulePump(): void {
    if (this.pumpTimer || !this.ready || !this.running || this.stopping || this.currentInput !== null || this.nativeRequest) return;
    // Let the TUI render after a hook acknowledges startup or settlement.
    this.pumpTimer = setTimeout(() => { this.pumpTimer = null; this.pump(); }, this.options.pasteDelayMs);
  }

  private pump(): void {
    if (!this.ready || !this.running || this.stopping || this.currentInput !== null || this.nativeRequest) return;
    const queued = this.queue.shift();
    if (queued === undefined) return;
    const { prompt, images } = queued;
    this.turn++;
    this.currentInput = prompt;
    this.currentTitle = queued.title ?? null;
    this.accepted = false;
    this.inputQueued = false;
    this.nativeTurnId = null;
    this.interrupting = false;
    this.turnStartedAt = Date.now();
    try { this.inputBaseline = this.transcript ? statSync(this.transcript).size : 0; } catch { this.inputBaseline = 0; }
    this.lastText = null;
    this.messages.clear(); this.tools.clear(); this.requests.clear(); this.requestKeys.clear();
    if (queued.unsupported) {
      this.notice('notice.terminalInputUnsupported');
      void this.complete(null, true);
      return;
    }
    // Pictures go first, as a paste of their paths alone, which Claude reads as the
    // pictures; the words follow in a paste of their own, which it keeps as they are.
    if (images.length) {
      this.child!.write(`\x1b[200~${images.join('\n')}\x1b[201~`);
      this.watchDelivery(prompt, Date.now());
      this.wordsWhenTaken(prompt, images.length, Date.now());
    } else {
      this.child!.write(`\x1b[200~${prompt}\x1b[201~`);
      this.watchDelivery(prompt, Date.now());
      this.enterWhenTaken(prompt, Date.now());
    }
    // The pictures are read before the Enter goes, so their wait comes before the deadline's.
    this.armSubmission('input_unconfirmed', UNCONFIRMED, images.length ? PICTURE_READ_WAIT_MS + this.options.inputTimeoutMs : this.options.inputTimeoutMs);
  }

  /**
   * The Enter for a paste goes once Claude's box shows the message. A pasted Enter is part
   * of a paste in the native CLI, so it goes separately, after paste processing has had an
   * event-loop turn.
   *
   * A paste the box does not show went to whatever else holds the keys, such as a question
   * Claude stands over its box: an Enter would answer that for the Operator. Claude Code
   * asks one at the end of a Turn, with Yes chosen, and the Enter of the next message
   * started a setup wizard in place of the message (gpu-box, 2026-12-21). So no Enter goes:
   * the agent is stopped, and the message goes to a fresh one. A screen that has never
   * shown this code a box gets its Enter as before, since there is nothing to read it by.
   */
  private enterWhenTaken(message: string, pastedAt: number): void {
    this.pasteTimer = setTimeout(() => {
      this.pasteTimer = null;
      if (!this.running || this.stopping || this.interrupting || this.currentInput !== message) return;
      const box = this.readBox();
      if ((box !== null && boxShows(box, message)) || !this.boxSeen) { this.pressEnter(); return; }
      if (Date.now() - pastedAt < this.options.boxWaitMs) { this.enterWhenTaken(message, pastedAt); return; }
      this.diagnostic('terminal input not taken', this.screenState(), true);
      this.error(NOT_TAKEN);
      void this.giveUp('input_not_taken', null);
    }, this.options.pasteDelayMs);
  }

  /** Claude's box as the screen shows it now, or null; a box read once is remembered. */
  private readBox(lines = this.terminal ? screenLines(this.terminal) : null): string | null {
    const box = lines ? messageBoxText(lines) : null;
    if (box !== null) this.boxSeen = true;
    return box;
  }

  /**
   * Claude reads every pasted picture before the paste is done, and drops what arrives
   * while it reads. So the words wait until the box shows a mark for each picture. A
   * picture it could not read leaves its path in the box instead: once the box stands
   * still, the words go on a line of their own after it.
   */
  private wordsWhenTaken(message: string, pictures: number, pastedAt: number, box: string | null = null, boxAt = pastedAt): void {
    this.pasteTimer = setTimeout(() => {
      this.pasteTimer = null;
      if (!this.running || this.stopping || this.interrupting || this.currentInput !== message) return;
      const now = Date.now();
      const current = this.readBox();
      if (current !== box) { box = current; boxAt = now; }
      const taken = current !== null && pictureMarks(current) >= pictures;
      const stood = !!current && now - boxAt >= this.options.screenSettleMs;
      if (!taken && !stood && now - pastedAt < PICTURE_READ_WAIT_MS) { this.wordsWhenTaken(message, pictures, pastedAt, box, boxAt); return; }
      if (message) this.child!.write(`\x1b[200~${taken ? '' : '\n'}${message}\x1b[201~`);
      this.enterWhenTaken(message, Date.now());
      // The deadline runs from here: reading the pictures was not waiting for Claude to confirm.
      this.armSubmission('input_unconfirmed', UNCONFIRMED, this.options.inputTimeoutMs);
    }, this.options.pasteDelayMs);
  }

  /**
   * Gives up on a message no hook has confirmed: the agent is stopped, never handed the
   * paste again. A message Claude has queued is not given up on (`inputDeadline`).
   */
  private armSubmission(reason: string, detail: string, ms: number): void {
    if (this.submissionTimer) clearTimeout(this.submissionTimer);
    this.submissionTimer = setTimeout(() => {
      this.submissionTimer = null;
      void this.inputDeadline(reason, detail);
    }, ms);
  }

  /** Whether Claude's transcript shows this message queued since it was pasted. */
  private async queuedByAgent(message: string): Promise<boolean> {
    if (!this.transcript) return false;
    const queued = await readClaudeQueuedInputs(this.transcript, this.inputBaseline);
    return !!queued?.some((content) => content === null || isInput(content, message) || PASTED_TEXT.test(content));
  }

  /**
   * Claude queues a message it cannot take yet, as while it compacts an idle conversation,
   * and runs the input hook when it takes the message from the queue. Its transcript
   * records the queued message as it arrives. Stopping the agent then would end its
   * background work and leave the message unanswered, so the Turn waits for the hook.
   */
  private async inputDeadline(reason: string, detail: string): Promise<void> {
    const turn = this.turn;
    const message = this.currentInput;
    const waiting = () => message !== null && this.currentInput === message && this.turn === turn
      && !this.accepted && !this.stopping && !this.interrupting;
    if (!waiting()) return;
    const queued = await this.queuedByAgent(message!);
    if (!waiting()) return;
    if (queued) {
      this.inputQueued = true;
      // Claude has the message: no Enter goes to it again.
      if (this.deliveryPoll) { clearInterval(this.deliveryPoll); this.deliveryPoll = null; }
      this.diagnostic('terminal input queued by the agent', this.screenState(), true);
      return;
    }
    this.diagnostic('terminal input not confirmed', this.screenState(), true);
    this.error(detail);
    void this.giveUp(reason, null);
  }

  private pressEnter(): void {
    if (this.delivery) this.delivery.enterAt = Date.now();
    this.child!.write('\r');
  }

  /**
   * Watches the screen while a message waits for its hook: a message still standing in
   * Claude's box after its Enter, on a screen that has stopped changing, gets Enter once
   * more. Nothing is ever pasted twice.
   */
  private watchDelivery(message: string, pastedAt: number, enterSent = false): void {
    if (this.deliveryPoll) clearInterval(this.deliveryPoll);
    const now = Date.now();
    this.delivery = { message, pastedAt, enterAt: enterSent ? now : 0, retried: false, hookSeen: false, screen: '', screenAt: now };
    this.deliveryPoll = setInterval(() => this.checkDelivery(), Math.max(20, Math.min(250, this.options.screenSettleMs / 4)));
  }

  private checkDelivery(): void {
    const delivery = this.delivery;
    if (!delivery || !this.terminal || !this.running || this.stopping || this.accepted || this.interrupting || this.currentInput === null) return;
    const now = Date.now();
    const lines = screenLines(this.terminal);
    const screen = lines.join('\n');
    if (screen !== delivery.screen) { delivery.screen = screen; delivery.screenAt = now; }
    if (delivery.enterAt === 0 || delivery.retried || now - delivery.enterAt < this.options.enterRetryMs || now - delivery.screenAt < this.options.screenSettleMs) return;
    const box = this.readBox(lines);
    if (box === null || !boxHoldsMessage(box, delivery.message)) return;
    delivery.retried = true;
    this.diagnostic('pressing Enter again', { agent_pid: this.pid, since_enter_ms: now - delivery.enterAt }, true);
    this.pressEnter();
  }

  /**
   * Whether the transcript written since the paste, and Claude's own history, both show
   * that no message reached this conversation. Anything unreadable counts as arrived.
   */
  private async inputNeverArrived(pastedAt: number, message: string): Promise<boolean> {
    if (!this.transcript) return false;
    // A transcript shorter at the stop than at the paste is not the one pasted into: read it all.
    const stopped = this.stopBaseline !== null && this.stopBaseline >= this.inputBaseline ? this.stopBaseline : undefined;
    const arrived = await readClaudeInputArrived(this.transcript, this.inputBaseline, stopped);
    if (arrived !== false) return false;
    const configDir = this.spec.env.CLAUDE_CONFIG_DIR?.trim() || process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
    return await readClaudeHistorySince(join(configDir, 'history.jsonl'), this.id, pastedAt, message) === false;
  }

  /** Forgets the message in flight without a Turn result: it goes back to whoever sent it. */
  private dropInput(): void {
    for (const request of this.requests.values()) if (!request.response) {
      this.respond(request, { v: 1, kind: 'daemon.hand_back', reason: 'the terminal Turn ended' });
      this.emit({ type: 'agent.request_withdrawn', request_id: request.id });
    }
    this.currentInput = null;
    this.delivery = null;
    this.nativeTurnId = null;
    this.accepted = false;
    this.inputQueued = false;
    this.interrupting = false;
    this.nativeRequest = false;
    this.deferredSubmission = null;
  }

  /** What the screen showed when a message went unconfirmed, without its text. */
  private screenState(): Record<string, unknown> {
    if (!this.terminal) return { agent_pid: this.pid, screen: 'none' };
    const box = this.readBox();
    const message = this.delivery?.message ?? this.currentInput ?? '';
    return {
      agent_pid: this.pid,
      message_box: box === null ? 'absent' : box === '' ? 'empty' : boxHoldsMessage(box, message) ? 'holds_message' : 'other_text',
      enter_sent: (this.delivery?.enterAt ?? 0) > 0,
      enter_retried: this.delivery?.retried ?? false,
    };
  }

  private connectHook(socket: Socket): void {
    this.sockets.add(socket);
    const decoder = createLineDecoder({ maxLineBytes: 8 * 1024 * 1024 });
    socket.on('error', () => {});
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('data', (data: Buffer) => {
      try {
        for (const line of decoder.push(data)) {
          const frame = parseLine(line);
          if (!isHookFrame(frame) || frame.owner !== OWNER_SENTINEL || frame.agent_session_id !== this.id || this.stopping) {
            socket.end(encodeLine({ v: 1, kind: 'daemon.error', reason: 'unknown or stopped terminal Session' }));
            continue;
          }
          const received = performance.now();
          this.pendingHooks++;
          this.hookQueue = this.hookQueue.then(() => { if (!this.stopping) return this.receive(frame, socket, received); }).catch((error) => {
            if (frame.kind === 'hook.turn.started') this.diagnostic('input hook handler failed', {
              hook_pid: frame.pid, agent_turn_id: frame.agent_turn_id ?? null,
              elapsed_ms: Math.round(performance.now() - received), error: describe(error) }, true);
            this.error(`invalid terminal hook event: ${describe(error)}`); socket.destroy();
          }).finally(() => { this.pendingHooks--; });
        }
      } catch (error) {
        this.error(`invalid terminal hook event: ${describe(error)}`);
        socket.destroy();
      }
    });
  }

  private async receive(frame: HookFrame, socket: Socket, received: number): Promise<void> {
    const handling = performance.now();
    const reply = (response: DaemonFrame): void => {
      const writable = !socket.destroyed && !socket.writableEnded;
      if (writable) socket.write(encodeLine(response));
      if (frame.kind === 'hook.turn.started') {
        const ended = performance.now();
        this.diagnostic('input hook reply', { hook_pid: frame.pid, agent_turn_id: frame.agent_turn_id ?? null,
          queue_ms: Math.round(handling - received), handling_ms: Math.round(ended - handling),
          elapsed_ms: Math.round(ended - received), reply_kind: response.kind, socket_closed: !writable,
          ...(response.kind === 'daemon.error' ? { reason: response.reason } : {}) }, !writable || response.kind !== 'daemon.ack');
      }
    };
    const ack = () => reply({ v: 1, kind: 'daemon.ack', approval_id: null });
    if ('transcript_path' in frame && typeof frame.transcript_path === 'string') this.transcript = frame.transcript_path;
    if ('permission_mode' in frame && typeof frame.permission_mode === 'string' && frame.permission_mode) this.reportPermissionMode(frame.permission_mode);
    switch (frame.kind) {
      case 'hook.session.started':
        ack();
        if (!this.ready) {
          this.ready = true;
          this.emit({ type: 'agent.ready', agent_session_id: this.id, transcript_path: this.transcript });
          if (frame.model) this.reportModel(frame.model);
          this.resolveReady?.();
        }
        break;
      case 'hook.turn.started': {
        if (frame.agent_turn_id && this.completedNativeTurns.has(frame.agent_turn_id)) { ack(); break; }
        if (this.interrupting && !this.accepted && this.currentInput !== null && isInput(frame.input, this.currentInput)) {
          const message = this.currentInput;
          if (this.inputQueued || await this.queuedByAgent(message)) {
            // The Operator stopped a message Claude held in its queue. Their Esc ended
            // the work it waited behind, compaction say, and Claude hands the message
            // over now. It runs as a Turn they can stop: refusing it would leave it in
            // Claude's box, and an unconfirmed interrupt would end the agent and its
            // background work.
            if (this.interrupting && !this.accepted && this.currentInput === message) {
              // Should the Esc reach the message itself instead, Claude puts it back in its
              // box, and the restore watch started with the Stop still ends the Turn.
              this.inputQueued = true;
              this.interrupting = false;
              if (this.interruptTimer) clearTimeout(this.interruptTimer);
              if (this.interruptPoll) clearInterval(this.interruptPoll);
              this.interruptTimer = null; this.interruptPoll = null;
              this.diagnostic('stopped message taken from the agent queue', { agent_pid: this.pid, hook_pid: frame.pid, agent_turn_id: frame.agent_turn_id ?? null }, true);
            }
          }
        }
        if (this.accepted && this.currentInput !== null && (frame.agent_turn_id && this.nativeTurnId ? frame.agent_turn_id !== this.nativeTurnId : !isInput(frame.input, this.currentInput))) {
          // The next native input can arrive before the polling timer observes
          // the preceding Stop. Reconcile that boundary before acknowledging it.
          const proposal = this.stopProposal;
          const currentTurn = this.turn;
          const outcome = this.transcript ? await readClaudeStopOutcome(this.transcript, proposal?.baseline ?? this.inputBaseline) : null;
          if (outcome === 'completed' && currentTurn === this.turn) {
            // This incoming input proves the process is needed beyond the old
            // snapshot, even if that snapshot had no remaining resources.
            if (!retainsBackground(this.backgroundState)) this.setBackground({ tasks: 0, scheduled: 0, known: false, observed_at: Date.now() });
            if (proposal) await this.settled(proposal.frame);
            else {
              this.setBackground(keepBackgroundDetails({ tasks: this.backgroundState?.tasks ?? 0, scheduled: this.backgroundState?.scheduled ?? 0, known: false, observed_at: Date.now() }, this.backgroundState));
              await this.complete(this.lastText, false);
            }
          }
        }
        if (this.currentInput !== null && !this.accepted && typeof frame.input === 'string' && !isInput(frame.input, this.currentInput) && this.conversationStarted && retainsBackground(this.backgroundState)) {
          // The terminal has already received these bytes. Let its native input
          // queue deliver them after the wakeup; never paste them a second time.
          this.deferredSubmission = { prompt: this.currentInput, needsEnter: this.pasteTimer !== null, pastedAt: this.delivery?.pastedAt ?? this.turnStartedAt };
          this.clearInputTimers();
          this.currentInput = null;
        }
        if (this.currentInput === null && this.conversationStarted && typeof frame.input === 'string') {
          // A retained process may wake itself after a completed Turn. Record its
          // work before any output, independently of prompts awaiting their paste.
          this.turn++;
          this.nativeTurnId = frame.agent_turn_id ?? null;
          this.currentInput = frame.input;
          this.currentTitle = null;
          this.turnStartedAt = Date.now();
          this.accepted = true;
          this.lastText = null;
          this.messages.clear(); this.tools.clear(); this.requests.clear(); this.requestKeys.clear();
          this.emit({ type: 'agent.native_turn_started', native_turn_id: frame.agent_turn_id ?? randomUUID() });
        }
        if (this.currentInput === null || (!this.accepted && !isInput(frame.input, this.currentInput))) {
          if (this.delivery) this.delivery.hookSeen = true;
          reply({ v: 1, kind: 'daemon.error', reason: 'terminal input does not match the submitted message' });
          this.error('terminal input confirmation did not match the queued message');
          this.notice('notice.terminalInputMismatch');
          break;
        }
        // Background reports and scheduled wakeups also run the input hook. Only
        // the first input confirms our paste; later native input belongs to the
        // same unfinished Turn and must not be compared with that paste again.
        const confirmed = !this.accepted;
        if (confirmed || this.nativeTurnId === null) this.nativeTurnId = frame.agent_turn_id ?? null;
        if (this.accepted) {
          this.clearSettlement();
          if (frame.agent_turn_id) this.nativeTurnId = frame.agent_turn_id;
          try { this.inputBaseline = this.transcript ? statSync(this.transcript).size : 0; } catch {}
        }
        this.clearRequestRecovery();
        this.watchInputEnding();
        this.watchTurnEnding();
        this.accepted = true;
        this.conversationStarted = true;
        if (confirmed) this.emit({ type: 'agent.turn_accepted', native_turn_id: frame.agent_turn_id ?? null });
        this.clearInputTimers();
        ack();
        if (confirmed && this.currentInput !== null) this.requestTitle(this.currentTitle ?? this.currentInput);
        break;
      }
      case 'hook.progress':
        this.progress(frame);
        ack();
        break;
      case 'hook.approval.request':
        this.request(frame, socket);
        break;
      case 'hook.session.settled':
        if (frame.agent_turn_id && this.nativeTurnId && frame.agent_turn_id !== this.nativeTurnId) { ack(); break; }
        if (this.accepted && this.currentInput !== null) {
          const snapshot = validSessionBackground(frame.background) ? frame.background : undefined;
          if (snapshot?.known) this.tasks.clear();
          this.setBackground(snapshot ?? keepBackgroundDetails({ tasks: this.tasks.size, scheduled: 0, known: false, observed_at: Date.now() }, this.backgroundState));
          this.watchSettlement(frame);
        }
        ack();
        break;
      case 'hook.session.ended':
        ack();
        // The PTY exit is authoritative: a SessionEnd hook can precede it.
        break;
      case 'hook.audit':
        ack();
        break;
    }
  }

  private progress(frame: HookProgressFrame): void {
    if (frame.progress?.type === 'task') {
      const task = frame.progress;
      if (typeof task.task_id !== 'string' || !task.task_id.trim()) return;
      if (task.state === 'started') this.tasks.add(task.task_id);
      else if (task.state === 'stopped') this.tasks.delete(task.task_id);
      // Lifecycle reports can arrive while the foreground is already settled.
      // Only a complete registry replaces knowledge of shells and wakeups too.
      const snapshot = validSessionBackground(task.background) ? task.background : undefined;
      const observed = snapshot ?? keepBackgroundDetails({ tasks: this.tasks.size, scheduled: this.backgroundState?.scheduled ?? 0, known: false, observed_at: Date.now() }, this.backgroundState);
      // A stopped child is no longer counted, but its report can still be on its way
      // to the parent. That delivery window keeps the process until the parent's next
      // verified Stop snapshot, without showing the child as running.
      this.setBackground(task.state === 'stopped' ? { ...observed, report_pending: true }
        : { ...observed, known: observed.known && (observed.tasks > 0 || observed.scheduled > 0) });
      this.emit({ type: 'agent.background', task_id: task.task_id, state: task.state });
      return;
    }
    // A launch is kept whichever Turn it belongs to: a native wake-up can start work too.
    if (frame.progress?.type === 'tool_completed' && typeof frame.progress.launched?.task_id === 'string') {
      this.launches = recordBackgroundLaunch(this.launches, frame.progress.launched, Date.now());
    }
    if (!this.accepted || this.currentInput === null) return;
    if (frame.agent_turn_id && this.nativeTurnId && frame.agent_turn_id !== this.nativeTurnId) return;
    if (this.inputPoll) { clearInterval(this.inputPoll); this.inputPoll = null; }
    if (frame.progress?.type === 'tool_completed') {
      this.emit({ type: 'agent.tool_completed', tool_use_id: frame.progress.tool_use_id });
    } else if (frame.progress?.type === 'tool') {
      const tool = frame.progress;
      if (typeof tool.tool_name !== 'string' || typeof tool.input !== 'object' || !tool.input) return;
      if (tool.tool_use_id && this.tools.has(tool.tool_use_id)) return;
      this.clearRequestRecovery();
      this.nativeRequest = false;
      if (tool.tool_use_id) this.tools.set(tool.tool_use_id, { name: tool.tool_name, input: stableKey(tool.input) });
      this.emit({ type: 'agent.tool_use', tool_name: tool.tool_name, tool_use_id: tool.tool_use_id, input: tool.input });
    } else if (frame.progress?.type === 'text') {
      const part = frame.progress;
      if (typeof part.message_id !== 'string' || !Number.isSafeInteger(part.index) || part.index < 0 || typeof part.text !== 'string') return;
      let message = this.messages.get(part.message_id);
      if (!message) {
        if (this.messages.size >= 256) throw new Error('too many terminal messages in one Turn');
        message = { chunks: new Map(), next: 0, last: null, text: '', emitted: false };
        this.messages.set(part.message_id, message);
      }
      if (message.emitted || message.chunks.has(part.index)) return;
      this.clearRequestRecovery();
      if (message.text.length + part.text.length > 8 * 1024 * 1024 || message.chunks.size >= 16_384) throw new Error('terminal message exceeds the progress limit');
      message.chunks.set(part.index, part.text);
      if (part.final) message.last = part.index;
      while (message.chunks.has(message.next)) {
        const text = message.chunks.get(message.next++)!;
        message.text += text;
        if (text) this.emit({ type: 'agent.text_delta', text });
      }
      if (message.last !== null && message.next > message.last) this.flushMessage(message);
    }
  }

  private request(frame: HookApprovalRequestFrame, socket: Socket): void {
    if (!this.accepted || this.currentInput === null || typeof frame.tool_name !== 'string' || !frame.tool_input) {
      socket.end(encodeLine({ v: 1, kind: 'daemon.hand_back', reason: 'terminal is not running a confirmed Turn' }));
      return;
    }
    this.nativeRequest = true;
    if (this.requestRecoveryTimer) clearTimeout(this.requestRecoveryTimer);
    this.requestRecoveryTimer = null;
    const toolId = this.findRecentToolUse(frame.tool_name, frame.tool_input);
    const key = `${this.turn}:${toolId ?? frame.correlation_id ?? ''}:${frame.park_kind ?? ''}:${frame.tool_name}:${stableKey(frame.tool_input)}`;
    const existingId = this.requestKeys.get(key);
    let pending = existingId ? this.requests.get(existingId) : undefined;
    const fresh = !pending;
    if (!pending) {
      const id = randomUUID();
      pending = { id, frame, connections: new Set(), response: null };
      this.requests.set(id, pending); this.requestKeys.set(key, id);
    }
    pending.connections.add(socket);
    const request = pending;
    socket.on('close', () => {
      request.connections.delete(socket);
      if (!request.response && request.connections.size === 0) {
        this.emit({ type: 'agent.request_withdrawn', request_id: request.id });
        this.requests.delete(request.id);
        this.requestRecoveryNeeded = true;
        this.watchRequestRecovery();
      }
    });
    if (request.response) {
      socket.end(encodeLine(request.response));
      this.watchRequestRecovery();
      return;
    }
    socket.write(encodeLine({ v: 1, kind: 'daemon.ack', approval_id: request.id }));
    if (fresh) this.emit({ type: 'agent.request', request_id: request.id,
      ...(frame.plan ? { plan: frame.plan } : {}),
      kind: frame.park_kind ?? (frame.questions ? 'clarification' : 'approval'), tool_name: frame.tool_name,
      tool_input: frame.tool_input, suggestions: frame.suggestions ?? [], questions: frame.questions ?? null,
      session_scope: frame.session_scope === true });
  }

  private respond(request: PendingRequest, response: DaemonFrame): void {
    request.response = response;
    for (const connection of request.connections) connection.end(encodeLine(response));
    this.watchRequestRecovery();
    // A hand-back or an answer still has to reach the native dialog/tool. Only
    // progress or settlement can make the terminal ready for another message.
  }

  private async settled(frame: HookSettledFrame): Promise<void> {
    if (!this.accepted || this.currentInput === null) return;
    const result = typeof frame.last_message === 'string' ? frame.last_message : this.lastText;
    await this.complete(result, frame.failed === true);
  }

  private setBackground(observed: SessionBackground): void {
    const previous = this.backgroundState;
    if (previous && observed.observed_at < previous.observed_at) return;
    const background = withBackgroundLaunches(observed, this.launches);
    this.backgroundState = background;
    this.emit({ type: 'agent.background_changed', background });
  }

  private watchSettlement(frame: HookSettledFrame): void {
    this.clearRequestRecovery();
    this.clearSettlement();
    const generation = this.settleGeneration;
    // StopFailure cannot request another model turn. A normal Stop must wait
    // for the aggregate of the Operator's hooks, not just our own callback.
    if (frame.failed) {
      this.settleTimer = setTimeout(() => { this.settleTimer = null; void this.settled(frame); }, this.options.pasteDelayMs);
      return;
    }
    let baseline = 0;
    try { if (this.transcript) baseline = statSync(this.transcript).size; } catch {}
    this.stopProposal = { frame, baseline };
    let checking = false;
    const turn = this.turn;
    this.settleTimer = setTimeout(() => {
      this.error('native Stop hook outcome was not confirmed; stopping the agent');
      void this.giveUp('settlement_unconfirmed', 'notice.terminalSettlementUnconfirmed');
    }, this.options.settleTimeoutMs);
    this.settlePoll = setInterval(() => {
      if (!this.transcript || checking) return;
      checking = true;
      void readClaudeStopOutcome(this.transcript, baseline).then((outcome) => {
        if (!outcome || this.turn !== turn || generation !== this.settleGeneration || !this.settlePoll || this.stopping) return;
        this.clearSettlement();
        if (outcome === 'completed') void this.settled(frame);
      }).finally(() => { checking = false; });
    }, 100);
  }

  private watchInputEnding(): void {
    if (this.inputPoll) clearInterval(this.inputPoll);
    const turn = this.turn;
    let checkedSize = this.inputBaseline;
    let checking = false;
    this.inputPoll = setInterval(() => {
      if (!this.transcript || checking || this.stopping) return;
      let size: number;
      try { size = statSync(this.transcript).size; } catch { return; }
      if (size <= checkedSize) return;
      checkedSize = size;
      checking = true;
      void readClaudeInputBlocked(this.transcript, this.inputBaseline).then((blocked) => {
        if (blocked && turn === this.turn && this.currentInput !== null && !this.stopping) {
          this.error('a native input hook blocked this message; stopping the retained draft');
          void this.giveUp('input_hook_blocked', 'notice.terminalInputUnconfirmed');
        }
      }).finally(() => { checking = false; });
    }, 250);
  }

  /** Repair a missed completion hook from native evidence scoped to this input. */
  private watchTurnEnding(): void {
    if (this.turnPoll) clearInterval(this.turnPoll);
    const turn = this.turn;
    const baseline = this.inputBaseline;
    let checkedSize = baseline;
    let checking = false;
    this.turnPoll = setInterval(() => {
      if (!this.transcript || checking || this.stopping || !this.accepted || this.settlePoll || this.settleTimer) return;
      let size: number;
      try { size = statSync(this.transcript).size; } catch { return; }
      if (size <= checkedSize) return;
      checkedSize = size; checking = true;
      void Promise.all([readClaudeStopOutcome(this.transcript, baseline), readClaudeTranscriptInterrupted(this.transcript, baseline)]).then(([outcome, interrupted]) => {
        if (this.turn !== turn || !this.turnPoll || this.currentInput === null || this.stopping || this.settlePoll || this.settleTimer) return;
        if (outcome !== 'completed' && !interrupted) return;
        // Without the Stop snapshot, background residency is unknown. Preserve
        // the process while allowing an authoritatively finished Turn to close.
        this.setBackground({ tasks: this.backgroundState?.tasks ?? this.tasks.size, scheduled: this.backgroundState?.scheduled ?? 0, known: false, observed_at: Date.now() });
        if (interrupted) this.interrupting = true;
        void this.complete(this.lastText, false);
      }).finally(() => { checking = false; });
    }, 250);
  }

  private watchRequestRecovery(): void {
    if (this.requestRecoveryTimer || !this.requestRecoveryNeeded || this.stopping || this.interrupting || this.currentInput === null) return;
    // Another parallel request must remain answerable. Recheck when it resolves.
    if ([...this.requests.values()].some((request) => !request.response)) return;
    this.requestRecoveryTimer = setTimeout(() => {
      this.requestRecoveryTimer = null;
      this.error('native request ended without confirmed progress; stopping the agent for recovery');
      void this.giveUp('request_unconfirmed', 'notice.terminalRequestLost');
    }, this.options.requestRecoveryMs);
  }

  private clearRequestRecovery(): void {
    if (this.requestRecoveryTimer) clearTimeout(this.requestRecoveryTimer);
    this.requestRecoveryTimer = null;
    this.requestRecoveryNeeded = false;
  }

  private async complete(result: string | null, failed: boolean): Promise<void> {
    if (this.currentInput === null) return;
    // A whole Turn through this code ends the care taken after a takeover.
    if (this.probation && this.accepted && !failed && !this.interrupting) this.probation = false;
    this.delivery = null;
    if (this.nativeTurnId) {
      this.completedNativeTurns.add(this.nativeTurnId);
      if (this.completedNativeTurns.size > 256) this.completedNativeTurns.delete(this.completedNativeTurns.values().next().value!);
    }
    this.clearTimers();
    for (const message of this.messages.values()) this.flushMessage(message);
    const interrupted = this.interrupting;
    const duration = Math.max(0, Date.now() - this.turnStartedAt);
    const completionResult = result ?? this.lastText;
    this.currentInput = null;
    this.nativeTurnId = null;
    this.accepted = false;
    this.inputQueued = false;
    this.interrupting = false;
    this.nativeRequest = false;
    for (const request of this.requests.values()) if (!request.response) {
      this.respond(request, { v: 1, kind: 'daemon.hand_back', reason: 'the terminal Turn ended' });
      this.emit({ type: 'agent.request_withdrawn', request_id: request.id });
    }
    this.metadata = this.refreshMetadata();
    const deferred = this.deferredSubmission;
    this.deferredSubmission = null;
    if (deferred && this.running && !this.stopping) {
      this.turn++;
      this.currentInput = deferred.prompt;
      this.turnStartedAt = Date.now();
      this.lastText = null;
      this.messages.clear(); this.tools.clear(); this.requests.clear(); this.requestKeys.clear();
      try { this.inputBaseline = this.transcript ? statSync(this.transcript).size : 0; } catch { this.inputBaseline = 0; }
      this.watchDelivery(deferred.prompt, deferred.pastedAt, !deferred.needsEnter);
      if (deferred.needsEnter) this.pasteTimer = setTimeout(() => {
        this.pasteTimer = null;
        if (this.running && !this.stopping) this.pressEnter();
      }, this.options.pasteDelayMs);
      this.armSubmission('deferred_input_unconfirmed', 'queued native input was not confirmed after a background wakeup; stopping without replay', this.options.inputTimeoutMs);
    }
    this.emit({ type: 'agent.turn_completed', is_error: failed || interrupted, interrupted,
      result: completionResult, duration_ms: duration, cost_usd: null });
    this.schedulePump();
  }

  private flushMessage(message: DisplayMessage): void {
    if (message.emitted || !message.text) return;
    message.emitted = true;
    this.lastText = message.text;
    this.emit({ type: 'agent.text', text: message.text });
  }

  private async refreshMetadata(): Promise<void> {
    if (!this.transcript) return;
    const [title, model] = await Promise.all([readClaudeTranscriptTitle(this.transcript), readClaudeTranscriptModel(this.transcript)]);
    if (this.exited) return;
    if (title) this.noteTranscriptTitle(title);
    if (model) this.reportModel(model);
  }

  /** Claude's own title, from `/rename` or its terminal's titler, outranks any other. */
  private noteTranscriptTitle(title: string): void {
    this.transcriptTitled = true;
    if (!this.exited) this.emit({ type: 'agent.titled', title });
  }

  private async readTranscriptTitleNow(): Promise<boolean> {
    if (!this.transcript) return false;
    const title = await readClaudeTranscriptTitle(this.transcript);
    if (!title || this.exited) return false;
    this.noteTranscriptTitle(title);
    return true;
  }

  /**
   * Asks Claude's own titler about a Session's first usable prompt (ADR-0021). A prompt
   * too short to title leaves the next one to try. After one attempt the process asks no
   * more, as Claude's terminal does; a later resume of a still untitled Session asks again.
   */
  private requestTitle(prompt: string): void {
    if (this.titleState !== 'idle' || this.exited || this.stopping || !claudeTitleUsable(prompt)) return;
    this.titleState = 'running';
    const controller = new AbortController();
    this.titleAbort = controller;
    const deadline = Date.now() + this.options.nativeTitleWaitMs;
    this.titleJob = (async () => {
      try {
        if (await this.readTranscriptTitleNow()) return;
        const outcome = await this.options.titler({
          cwd: this.spec.cwd, description: prompt, env: this.spec.env, model: this.spec.model, signal: controller.signal,
        });
        if (controller.signal.aborted || this.exited) return;
        if (outcome.kind === 'titled') {
          if (!this.transcriptTitled) this.emit({ type: 'agent.titled', title: outcome.title });
        } else if (outcome.kind === 'native') {
          await this.waitForNativeTitle(deadline, controller.signal);
        } else {
          this.emit({ type: 'agent.stderr', text: outcome.kind === 'none' ? 'Claude made no title for this Session' : `could not ask Claude for a title: ${outcome.detail}` });
        }
      } catch (error) {
        if (!this.exited) this.emit({ type: 'agent.stderr', text: `could not ask Claude for a title: ${describe(error)}` });
      } finally {
        this.titleState = 'done';
        if (this.titleAbort === controller) this.titleAbort = null;
      }
    })();
  }

  /** Claude's terminal writes its own `ai-title` while the Turn runs; watch for it, bounded. */
  private async waitForNativeTitle(deadline: number, signal: AbortSignal): Promise<void> {
    let size = -1;
    while (!signal.aborted && !this.exited && !this.transcriptTitled && Date.now() < deadline) {
      let now = -1;
      try { if (this.transcript) now = statSync(this.transcript).size; } catch {}
      if (now !== size) {
        size = now;
        if (await this.readTranscriptTitleNow()) return;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, 500);
        function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
        signal.addEventListener('abort', done, { once: true });
      });
    }
  }

  private reportModel(model: string): void {
    if (this.model === model) return;
    this.model = model;
    this.emit({ type: 'agent.model', model });
  }

  /** The native permission mode its hooks name, reported once and on every change (ADR-0025). */
  private reportPermissionMode(mode: string): void {
    if (this.permissionMode === mode) return;
    this.permissionMode = mode;
    this.emit({ type: 'agent.permission_mode', mode });
  }

  private async finish(code: number | null, signal: string | null): Promise<void> {
    if (this.exited || this.handedOver) return;
    this.diagnostic('terminal agent exited', { agent_pid: this.pid, code, signal, stop_reason: this.stopReason });
    this.exited = true;
    this.titleAbort?.abort();
    this.rejectReady?.(new Error(`Claude terminal exited before startup (${signal ?? code ?? 'unknown'})`));
    const delivery = this.delivery;
    this.clearTimers();
    if (this.currentInput !== null) {
      // A message the agent never took, as its transcript and history both show now that
      // it has exited, is the caller's to deliver again; anything else is a failed Turn.
      const unconfirmed = this.safetyStop === 'input_unconfirmed' || this.safetyStop === 'deferred_input_unconfirmed' || this.safetyStop === 'input_not_taken';
      if (unconfirmed && !this.accepted && delivery?.hookSeen !== true && await this.inputNeverArrived(delivery?.pastedAt ?? this.turnStartedAt, this.currentInput)) {
        this.diagnostic('terminal input never arrived', { agent_pid: this.child?.pid ?? null, stop_reason: this.safetyStop }, true);
        this.dropInput();
        this.emit({ type: 'agent.input_undelivered' });
      } else {
        if (unconfirmed) this.notice('notice.terminalInputUnconfirmed');
        await this.complete(null, true);
      }
    }
    if (retainsBackground(this.backgroundState)) this.setBackground(backgroundGone(this.backgroundState!));
    await this.cleanup();
    // A stop of the adapter's own, rather than one asked of it, is not the agent crashing.
    this.emit({ type: 'agent.exited', code, signal, ...(this.safetyStop ? { stop_reason: this.safetyStop } : {}) });
    this.resolveFinalized();
  }

  private signal(signal: 'SIGTERM' | 'SIGKILL'): void {
    if (!this.child || this.exited || this.handedOver) return;
    this.diagnostic('signalling terminal agent', { agent_pid: this.child.pid, signal, stop_reason: this.stopReason });
    // forkpty starts a new session/process group. Reap tools and parked hooks
    // along with the agent instead of leaving them orphaned after a hard stop.
    try { process.kill(-this.child.pid, signal); }
    catch { try { this.child.kill(signal); } catch {} }
  }

  private async cleanup(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    const server = this.server; this.server = null;
    if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    this.terminal?.dispose(); this.terminal = null;
    if (this.directory) { await rm(this.directory, { recursive: true, force: true }); this.directory = null; }
  }

  private clearInputTimers(): void {
    if (this.submissionTimer) clearTimeout(this.submissionTimer);
    if (this.pasteTimer) clearTimeout(this.pasteTimer);
    if (this.deliveryPoll) clearInterval(this.deliveryPoll);
    // The delivery itself outlives its timers: what it saw decides, after the exit, whether it may go again.
    this.submissionTimer = null; this.pasteTimer = null; this.deliveryPoll = null;
  }

  private clearTimers(): void {
    this.clearRequestRecovery();
    this.clearInputTimers();
    this.clearSettlement();
    if (this.interruptTimer) clearTimeout(this.interruptTimer);
    if (this.interruptPoll) clearInterval(this.interruptPoll);
    this.clearRestoreWatch();
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    if (this.inputPoll) clearInterval(this.inputPoll);
    if (this.turnPoll) clearInterval(this.turnPoll);
    this.turnPoll = null;
    if (this.startupInputTimer) clearTimeout(this.startupInputTimer);
    this.inputPoll = null;
    this.startupInputTimer = null;
    this.interruptTimer = null; this.interruptPoll = null; this.pumpTimer = null;
  }

  private clearSettlement(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    if (this.settlePoll) clearInterval(this.settlePoll);
    this.settleTimer = null; this.settlePoll = null;
    this.stopProposal = null;
    this.settleGeneration++;
  }

  private error(detail: string): void { this.emit({ type: 'agent.protocol_error', detail }); }
  private diagnostic(message: string, fields: Record<string, unknown>, warning = false): void {
    this.emit({ type: 'agent.diagnostic', level: warning ? 'warn' : 'debug', message, fields });
  }
  private notice(key: MessageKey): void { this.emit({ type: 'agent.notice', key, text: english.t(key), level: 'warn' }); }
  private emit(event: AgentEvent): void { for (const handler of [...this.handlers]) handler(event); }
}

function describe(error: unknown): string { return error instanceof Error ? error.message : String(error); }

/**
 * What a side chat's Claude is told about the conversation it copies (ADR-0027): when the
 * source may still be mid-Turn, Claude's own mark of a copy taken from a live session, so
 * a call the copy has no result for reads "not in this copy" rather than interrupted
 * (docs/research/claude-code-control-surfaces.md §12).
 */
export function forkEnv(spec: AgentSpawnSpec, at = new Date()): Record<string, string> {
  const fork = spec.forkFrom;
  if (!fork || spec.resumeSessionId || !fork.sourceLive) return {};
  return { CLAUDE_CODE_RESUME_SOURCE_ALIVE: `|${at.toISOString()}|${fork.agentSessionId}` };
}

/**
 * Claude finds the conversation it copies, and later resumes the copy, under its own
 * configuration. A source whose transcript lives under another one cannot be copied
 * from here, and saying so now beats a start that never reports.
 */
function forkReachable(spec: AgentSpawnSpec): boolean {
  const fork = spec.forkFrom;
  if (!fork || spec.resumeSessionId) return true;
  const source = claudeConfigDirOf(fork.transcriptPath, fork.agentSessionId);
  const own = (spec.env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR)?.trim() || join(homedir(), '.claude');
  return source === null || resolve(source) === resolve(own);
}
/**
 * Whether an input hook reports this message. Claude drops the whitespace around what it
 * submits, so a message that ends in a newline, or starts with a space, comes back without it.
 * It stands its marks for the pictures it takes in their paths' place, and rebuilds the
 * words of a paste it took pictures from, dropping blank lines and breaking a line of
 * paths into one line each. It drops the invisible characters of any paste, and composes
 * its accents (`sameMessage`).
 */
function isInput(reported: string | undefined, message: string): boolean {
  return reported !== undefined && sameMessage(reported, message);
}
/** The longest an Enter waits for Claude to read a message's pictures. */
const PICTURE_READ_WAIT_MS = 30_000;
const UNCONFIRMED = 'Claude did not confirm the submitted prompt; stopping instead of pasting it again';
const NOT_TAKEN = 'Claude\'s message box did not take the pasted prompt; stopping without pressing Enter';
/** Claude's placeholder for a long paste, which can stand for the message in its queue. */
const PASTED_TEXT = /\[Pasted text #\d+/;
function signalName(signal: number | undefined): string | null {
  if (!signal) return null;
  return Object.entries(constants.signals).find(([, value]) => value === signal)?.[0] ?? String(signal);
}
