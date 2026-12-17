import { codexPromptInput } from './skills.js';
import { withAttachedFiles, type AgentSkill, type AttachmentInfo } from '@boss/protocol';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  createLineDecoder,
  formContent,
  formQuestions,
  type AgentAdapter,
  type AgentAnswer,
  type AgentEvent,
  type AgentRequest,
  type AgentSpawnSpec,
  type ClarificationQuestion,
} from '@boss/protocol';
import {
  METHOD,
  type ApprovalsReviewer,
  type AskForApproval,
  type CommandApprovalParams,
  type ElicitationParams,
  type FileChangeApprovalParams,
  type SandboxMode,
  type ThreadInfo,
  type ThreadItem,
  type ThreadResponse,
  type TurnPayload,
  type TurnStartResponse,
  type UserInputParams,
} from './app-server.js';
import { JsonRpcPeer } from './jsonrpc.js';
import { promptRequest, requestCodexThreadTitle, type CodexThreadTitler } from './thread-title.js';
import { completedPlanText } from './turn-output.js';
import { CODEX_WORK_MODES } from './options.js';

export interface CodexAdapterOptions {
  /** Path to the Codex executable. */
  bin?: string;
  /** How long to wait for a graceful exit before escalating. */
  stopGraceMs?: number;
  /** How long an interrupt may take before the process is stopped instead. */
  interruptGraceMs?: number;
  /**
   * Name a thread that has no name after a prompt, as Codex's own terminal does
   * (ADR-0021). Off unless the composer passes the Operator's `agent.titleTasks`.
   */
  titleTasks?: boolean;
  /** How the name is asked for; tests pass a fake. */
  titleThread?: CodexThreadTitler;
}

/**
 * The request Codex is blocked on, kept so the answer can be written in its terms.
 */
interface PendingRequest {
  rpcId: number | string;
  method: string;
  params: unknown;
  /** For `requestUserInput`: the question ids, in the order the questions were asked. */
  questionIds?: string[];
}

interface CodexPreset {
  approvalPolicy: AskForApproval;
  sandbox: SandboxMode;
  approvalsReviewer?: ApprovalsReviewer;
}

/**
 * Codex's own permission presets. The original three were captured from `/approvals`
 * in 0.147.0; Approve for me follows `--approve-for-me` in 0.166.0, including its
 * native reviewer. A task started without a preset sends no overrides, leaving
 * Codex's own `config.toml` to decide (ADR-0011).
 *
 * Copied, not chosen: a pairing Codex does not offer is not on this list.
 */
export const CODEX_PRESETS: Readonly<Record<string, CodexPreset>> = {
  'read-only': { approvalPolicy: 'on-request', sandbox: 'read-only' },
  auto: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
  'approve-for-me': { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' },
  'full-access': { approvalPolicy: 'never', sandbox: 'danger-full-access' },
};

export const CODEX_MODES: readonly string[] = Object.keys(CODEX_PRESETS);

/** A JSON-RPC error that tells Codex Boss Agent is not answering, and lets it carry on its own way. */
const CANNOT_ANSWER = -32601;

/**
 * Drives one Session as a `codex app-server` process.
 *
 * Why not `codex exec`, the obvious headless mode: it answers any escalation with
 * "Approval escalation is unavailable in this environment" and never asks anybody, so
 * a task started from the phone could never ask the phone for permission — which is
 * the product. The app-server is Codex's own rich-client protocol (its IDE extension
 * speaks it), and it asks in-band: approvals, the agent's own questions and MCP forms
 * all arrive as JSON-RPC requests to this adapter, which raises them as `agent.request`
 * and answers them when the Operator does (ADR-0007).
 *
 * One process per Session, one thread per process; Turns are serialised like Claude's.
 * The thread id is the agent session id, and `thread/resume` takes it back.
 */
export class CodexAdapter implements AgentAdapter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private peer: JsonRpcPeer | null = null;
  private handlers = new Set<(event: AgentEvent) => void>();
  private queue: Array<{ text: string; skill?: AgentSkill; title?: string; images?: string[] }> = [];
  private ready = false;
  private started = false;
  private exited = false;
  private finalized = false;
  private readonly whenFinalized: Promise<void>;
  private resolveFinalized!: () => void;
  private threadId: string | null;
  private turnInFlight = false;
  private turnId: string | null = null;
  private turnGeneration = 0;
  private turnStartedAt = 0;
  private model: string | null = null;
  private reasoningEffort: string | null = null;
  private finalText: string | null = null;
  private planText: string | null = null;
  /** Where the Title passed on so far came from; a name outranks a preview. */
  private titledBy: 'name' | 'preview' | null = null;
  /**
   * A fork's name and preview are its source's (ADR-0027): a side chat is never titled by
   * them. Undefined for a thread that is not a fork made by this adapter.
   */
  private inherited: { name: string | null } | undefined;
  private titleRead: Promise<void> | null = null;
  private titleReadAgain = false;
  /** A name being asked for; one at a time, retried on a later prompt while the thread has none. */
  private naming: Promise<void> | null = null;
  private namingAbort: AbortController | null = null;
  private turnPrompt: string | null = null;
  private modelProvider: string | null = null;
  private permissionProfile: string | null = null;
  /** Whether this Session names its thread when Codex has not (ADR-0021). */
  readonly titleTasks: boolean;
  private readonly titleThread: CodexThreadTitler;
  private interrupting = false;
  private interruptFallback: NodeJS.Timeout | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly items = new Map<string, ThreadItem>();
  private readonly bin: string;
  private readonly policy: CodexPreset | null;
  private readonly stopGraceMs: number;
  private readonly interruptGraceMs: number;

  /**
   * Codex was not seen to give up on a parked request: an approval and a question were
   * each answered after 900 s and the Turn carried on (docs/research/codex-app-server.md).
   * So nothing is predicted, and the reminders run on their uncapped schedule.
   */
  readonly requestParkCapMs = null;

  // Global permission hooks can run before native automatic review. They must
  // abstain so Codex can review first and send only human requests over our peer.
  readonly approvalRequestSource = 'adapter' as const;

  constructor(
    private readonly spec: AgentSpawnSpec,
    options: CodexAdapterOptions = {},
  ) {
    this.bin = options.bin ?? 'codex';
    const policy = spec.mode === null ? null : CODEX_PRESETS[spec.mode];
    // The Daemon only starts a task in a mode this agent listed, so this is a bug.
    if (policy === undefined) throw new Error(`not a Codex mode: ${spec.mode}`);
    if (spec.workMode && !CODEX_WORK_MODES.includes(spec.workMode)) throw new Error(`not a Codex work mode: ${spec.workMode}`);
    this.policy = policy;
    this.stopGraceMs = options.stopGraceMs ?? 5_000;
    this.interruptGraceMs = options.interruptGraceMs ?? 15_000;
    this.titleTasks = options.titleTasks ?? false;
    this.titleThread = options.titleThread ?? ((request) => requestCodexThreadTitle(request, { bin: this.bin }));
    this.threadId = spec.resumeSessionId ?? null;
    this.whenFinalized = new Promise((resolve) => {
      this.resolveFinalized = resolve;
    });
  }

  get agentSessionId(): string | null {
    return this.threadId;
  }

  get running(): boolean {
    return this.child !== null && !this.exited;
  }

  get queueDepth(): number {
    return this.queue.length;
  }

  buildArgs(): string[] {
    return [
      'app-server',
      // The agent's own questions (`request_user_input`) exist only in plan mode
      // unless this is on, and plan mode does not carry out the work. Marked "under
      // development" in 0.147.0; measured working.
      '--enable',
      'default_mode_request_user_input',
      ...this.spec.extraArgs,
    ];
  }

  /** Spawns the server, then waits for the thread to exist, so a submit right after lands. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    const child = spawn(this.bin, this.buildArgs(), {
      cwd: this.spec.cwd,
      env: { ...process.env, ...this.spec.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    this.child = child;

    const peer = new JsonRpcPeer((line) => child.stdin.write(line), {
      onNotification: (method, params) => this.onNotification(method, params),
      onRequest: (id, method, params) => this.onRequest(id, method, params),
      onGarbage: (line) => this.emit({ type: 'agent.protocol_error', detail: `unparseable app-server line: ${truncate(line)}` }),
    });
    this.peer = peer;

    child.on('error', (error) => {
      this.emit({ type: 'agent.protocol_error', detail: `spawn failed: ${describe(error)}` });
      this.finalize(null, null);
    });
    const stdout = createLineDecoder();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      let lines: string[];
      try {
        lines = stdout.push(chunk);
      } catch (error) {
        this.emit({ type: 'agent.protocol_error', detail: describe(error) });
        return;
      }
      for (const line of lines) peer.receive(line);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      const text = chunk.trimEnd();
      if (text) this.emit({ type: 'agent.stderr', text });
    });
    child.on('exit', () => {
      this.exited = true;
    });
    child.on('close', (code, signal) => this.finalize(code, signal));
    child.stdin.on('error', () => {});

    try {
      await peer.request('initialize', {
        clientInfo: { name: 'boss-agent', title: 'Boss Agent', version: '0.1.0' },
        // `experimentalApi` is what makes the agent's own questions reach a client.
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      peer.notify(METHOD.initialized);
      const thread = await this.openThread(peer);
      const id = thread.thread?.id;
      if (!id) throw new Error('the app-server started a thread without an id');
      if (this.spec.requireResume && this.threadId && id !== this.threadId) throw new Error('the app-server did not resume the original thread');
      // A resume that fell back to a fresh thread has a new id.
      this.threadId = id;
      this.emit({ type: 'agent.ready', agent_session_id: id, ...(typeof thread.thread?.path === 'string' ? { transcript_path: thread.thread.path } : {}) });
      const model = str(thread.model?.trim());
      this.model = model ?? this.spec.model;
      this.reasoningEffort = this.spec.reasoningEffort ?? thread.reasoningEffort ?? null;
      if (this.spec.workMode && !this.model) throw new Error('Codex did not report the model required to select a work mode');
      if (model) this.emit({ type: 'agent.model', model });
      this.modelProvider = str(thread.modelProvider?.trim());
      this.permissionProfile = str(thread.activePermissionProfile?.id?.trim());
      this.takeTitle(thread.thread);
    } catch (error) {
      this.emit({ type: 'agent.protocol_error', detail: `could not open a thread: ${describe(error)}` });
      await this.stop();
      throw error;
    }
    this.ready = true;
    this.pump();
  }

  /** Resumes the thread when there is one to resume, and starts afresh if it is gone. */
  private async openThread(peer: JsonRpcPeer): Promise<ThreadResponse> {
    const settings = {
      cwd: this.spec.cwd,
      ...(this.policy ?? {}),
      ...(this.spec.model ? { model: this.spec.model } : {}),
      ...(this.spec.reasoningEffort ? { config: { model_reasoning_effort: this.spec.reasoningEffort } } : {}),
    };
    const fork = this.spec.forkFrom;
    if (fork && !this.threadId) {
      // A side chat: a copy of the source's thread, which stays its own server's alone.
      // Never a fresh thread in its place, which would answer without the conversation.
      const forked = await peer.request<ThreadResponse>(METHOD.threadFork, { threadId: fork.agentSessionId, ...settings });
      if (forked.thread?.id === fork.agentSessionId) throw new Error('the app-server did not fork the thread');
      this.inherited = { name: str(forked.thread?.name?.trim()) };
      return forked;
    }
    if (this.threadId) {
      try {
        return await peer.request<ThreadResponse>(METHOD.threadResume, { threadId: this.threadId, ...settings });
      } catch (error) {
        if (this.spec.requireResume) throw error;
        // A thread that cannot be resumed — rolled over, deleted — is not a reason to
        // refuse the Operator's next task; say so and start a new one.
        this.emit({ type: 'agent.protocol_error', detail: `could not resume thread ${this.threadId}, starting a new one: ${describe(error)}` });
      }
    }
    return peer.request<ThreadResponse>(METHOD.threadStart, settings);
  }

  /**
   * Passes on the thread's name, or else Codex's preview of it. A preview never
   * replaces a name.
   */
  private takeTitle(thread: ThreadInfo | undefined): void {
    const name = str(thread?.name?.trim());
    if (this.inherited) {
      // Only a name the fork was given since, by Codex or by the title helper.
      if (name && name !== this.inherited.name) {
        this.titledBy = 'name';
        this.emit({ type: 'agent.titled', title: name, source: 'name' });
      }
      return;
    }
    if (name) {
      this.titledBy = 'name';
      this.emit({ type: 'agent.titled', title: name, source: 'name' });
      return;
    }
    const preview = str(thread?.preview?.trim());
    if (preview && this.titledBy === null) {
      this.titledBy = 'preview';
      this.emit({ type: 'agent.titled', title: preview, source: 'preview' });
    }
  }

  /**
   * Nothing announces a preview: read after a prompt is accepted and again at its
   * completion. A preview must not prevent a later read from discovering a name.
   */
  private readTitle(): void {
    const peer = this.peer;
    const threadId = this.threadId;
    if (this.titledBy === 'name' || !peer || !threadId || this.finalized) return;
    if (this.titleRead) {
      this.titleReadAgain = true;
      return;
    }
    this.titleRead = (async () => {
      do {
        this.titleReadAgain = false;
        try {
          const read: { thread?: ThreadInfo } = await peer.request(METHOD.threadRead, { threadId });
          if (this.titledBy !== 'name' && read.thread?.id === threadId) this.takeTitle(read.thread);
        } catch (error) {
          if (!this.finalized) this.emit({ type: 'agent.stderr', text: `could not read thread title: ${describe(error)}` });
        }
      } while (this.titleReadAgain && this.titledBy !== 'name' && !this.exited);
    })().finally(() => { this.titleRead = null; });
  }

  /**
   * Waits for a preview still being read while the Session has no Title, and for a name
   * still being asked for even when a preview is showing.
   */
  waitForTitle(signal: AbortSignal): Promise<void> {
    const work = [this.titledBy === null ? this.titleRead : null, this.naming].filter((pending): pending is Promise<void> => pending !== null);
    if (work.length === 0 || signal.aborted || this.titledBy === 'name') return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        signal.removeEventListener('abort', done);
        unsubscribe();
        resolve();
      };
      const unsubscribe = this.onEvent((event) => {
        if (event.type === 'agent.exited' || (event.type === 'agent.titled' && (event.source === 'name' || !this.naming))) done();
      });
      signal.addEventListener('abort', done, { once: true });
      void Promise.allSettled(work).then(done);
    });
  }

  /** Read afresh after an await: a name can arrive at any time. */
  private named(): boolean {
    return this.titledBy === 'name';
  }

  /**
   * Asks Codex's own titling, in a helper, to name a thread that has none, then saves the
   * name with `thread/name/set` so Codex keeps it as its own (ADR-0021). A name that
   * arrives meanwhile, or one already saved when the answer comes, is never replaced.
   */
  private nameThread(prompt: string | null): void {
    const peer = this.peer;
    const threadId = this.threadId;
    if (!this.titleTasks || !prompt || !promptRequest(prompt) || this.named() || this.naming || this.finalized || !peer || !threadId) return;
    const controller = new AbortController();
    this.namingAbort = controller;
    this.naming = (async () => {
      try {
        const title = await this.titleThread({
          cwd: this.spec.cwd, userMessage: prompt, env: this.spec.env, model: this.model,
          modelProvider: this.modelProvider, activePermissionProfile: this.permissionProfile, signal: controller.signal,
        });
        if (!title || controller.signal.aborted || this.named() || this.finalized) return;
        const read: { thread?: ThreadInfo } = await peer.request(METHOD.threadRead, { threadId, includeTurns: false });
        if (controller.signal.aborted || this.finalized) return;
        const current = str(read.thread?.name?.trim());
        if (current && current !== this.inherited?.name) {
          this.takeTitle(read.thread);
          return;
        }
        await peer.request(METHOD.threadSetName, { threadId, name: title });
        if (!controller.signal.aborted && !this.finalized && !this.named()) this.takeTitle({ name: title });
      } catch (error) {
        if (!controller.signal.aborted && !this.finalized) this.emit({ type: 'agent.stderr', text: `could not name the thread: ${describe(error)}` });
      } finally {
        if (this.namingAbort === controller) this.namingAbort = null;
        this.naming = null;
      }
    })();
  }

  submit(text: string, skill?: AgentSkill, title?: string, attachments: readonly AttachmentInfo[] = []): void {
    // Pictures go to Codex as pictures; every other file is named for it to read (ADR-0035).
    const images = attachments.filter((file) => file.image).map((file) => file.path);
    this.queue.push({ text: withAttachedFiles(text, attachments.filter((file) => !file.image)), ...(skill ? { skill } : {}), ...(title ? { title } : {}), ...(images.length ? { images } : {}) });
    this.pump();
  }

  onEvent(handler: (event: AgentEvent) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  interrupt(): boolean {
    if (!this.running || !this.turnInFlight) return false;
    if (this.interrupting) return true;
    this.interrupting = true;
    // The turn id arrives with the turn/start response; an interrupt pressed before it
    // is sent the moment it does.
    if (this.turnId) this.sendInterrupt(this.turnId);
    const child = this.child;
    this.interruptFallback = setTimeout(() => {
      this.interruptFallback = null;
      if (!this.interrupting || this.exited) return;
      this.emit({ type: 'agent.protocol_error', detail: 'interrupt was not honoured in time; stopping the agent instead' });
      child?.kill('SIGTERM');
    }, this.interruptGraceMs);
    this.interruptFallback.unref?.();
    return true;
  }

  private sendInterrupt(turnId: string): void {
    if (!this.peer || !this.threadId) return;
    this.peer.request(METHOD.turnInterrupt, { threadId: this.threadId, turnId }).catch((error: unknown) => {
      this.emit({ type: 'agent.protocol_error', detail: `turn/interrupt failed: ${describe(error)}` });
    });
  }

  answer(requestId: string, answer: AgentAnswer): void {
    const request = this.pending.get(requestId);
    if (!request || !this.peer) return;
    this.pending.delete(requestId);
    const response = responseFor(request, answer);
    if (response === null) this.peer.fail(request.rpcId, CANNOT_ANSWER, `Boss Agent cannot deliver the Operator's ${answer.decision} to ${request.method}`);
    else this.peer.respond(request.rpcId, response);
  }

  handBack(requestId: string, reason: string): void {
    const request = this.pending.get(requestId);
    if (!request || !this.peer) return;
    this.pending.delete(requestId);
    this.peer.fail(request.rpcId, CANNOT_ANSWER, reason);
  }

  async stop(): Promise<void> {
    this.namingAbort?.abort();
    const child = this.child;
    if (!child) {
      this.exited = true;
      return;
    }
    if (this.exited) {
      await this.whenFinalized;
      return;
    }
    this.queue = [];
    // Closing stdin ends a JSON-RPC stdio server; mid-Turn, do not wait on it.
    try {
      child.stdin.end();
    } catch {
      // Already closed.
    }
    if (this.turnInFlight) child.kill('SIGTERM');
    const escalation = setTimeout(() => {
      if (!this.exited) child.kill('SIGTERM');
    }, this.stopGraceMs);
    const force = setTimeout(() => {
      if (!this.exited) child.kill('SIGKILL');
    }, this.stopGraceMs * 2);
    try {
      await this.whenFinalized;
    } finally {
      clearTimeout(escalation);
      clearTimeout(force);
    }
  }

  /** In-band requests carry their own ids, so there is nothing to correlate. */
  findRecentToolUse(): string | null {
    return null;
  }

  /* ── the stream ──────────────────────────────────────────────────────── */

  private pump(): void {
    if (!this.ready || this.turnInFlight || this.exited || !this.peer || !this.threadId) return;
    const next = this.queue.shift();
    if (next === undefined) return;
    // The thread is named by the Operator's words, not by what was added to them.
    this.turnPrompt = next.title ?? next.text;
    const generation = ++this.turnGeneration;
    this.turnInFlight = true;
    this.turnId = null;
    this.finalText = null;
    this.planText = null;
    this.turnStartedAt = Date.now();
    this.peer
      .request<TurnStartResponse>(METHOD.turnStart, {
        threadId: this.threadId,
        input: codexPromptInput(next.text, next.skill, next.images),
        ...(this.spec.reasoningEffort ? { effort: this.spec.reasoningEffort } : {}),
        // A work mode overrides the top-level model and effort. Carry both inside
        // its native settings as well, and let Codex supply its built-in instructions.
        ...(this.spec.workMode ? {
          collaborationMode: {
            mode: this.spec.workMode,
            settings: { model: this.model, reasoning_effort: this.reasoningEffort, developer_instructions: null },
          },
        } : {}),
      })
      .then((response) => {
        // A completion in the same stdout chunk can already have pumped the next Turn.
        if (generation !== this.turnGeneration) return;
        const id = response?.turn?.id;
        if (id && this.turnInFlight && !this.turnId) this.adoptTurn(id);
        this.readTitle();
        this.nameThread(next.title ?? next.text);
      })
      .catch((error: unknown) => {
        if (generation !== this.turnGeneration || !this.turnInFlight) return;
        this.completeTurn({ status: 'failed', error: { message: describe(error) } });
      });
  }

  private adoptTurn(id: string): void {
    this.turnId = id;
    this.emit({ type: 'agent.turn_accepted', native_turn_id: id });
    if (this.interrupting) this.sendInterrupt(id);
  }

  private onNotification(method: string, params: unknown): void {
    const p = (isRecord(params) ? params : {}) as Record<string, unknown>;
    switch (method) {
      case METHOD.turnStarted: {
        const id = isRecord(p.turn) ? str(p.turn.id) : null;
        if (id && this.turnInFlight && !this.turnId) this.adoptTurn(id);
        return;
      }
      case METHOD.messageDelta:
      case METHOD.planDelta: {
        const delta = str(p.delta);
        if (delta) this.emit({ type: 'agent.text_delta', text: delta });
        return;
      }
      case METHOD.itemStarted: {
        const item = (isRecord(p.item) ? p.item : {}) as ThreadItem;
        if (item.id) this.items.set(item.id, item);
        const tool = toolOf(item);
        if (tool) this.emit({ type: 'agent.tool_use', tool_name: tool.name, tool_use_id: item.id ?? null, input: tool.input });
        return;
      }
      case METHOD.itemCompleted: {
        const item = (isRecord(p.item) ? p.item : {}) as ThreadItem;
        if (item.id && toolOf(item)) this.emit({ type: 'agent.tool_completed', tool_use_id: item.id });
        if (item.id) this.items.delete(item.id);
        if (item.type === 'agentMessage' || item.type === 'plan') {
          const text = str(item.text)?.trim();
          if (text) {
            this.emit({ type: 'agent.text', text });
            if (item.type === 'plan') this.planText = text;
            else if (item.phase === 'final_answer') this.finalText = text;
          }
        }
        return;
      }
      case METHOD.turnCompleted: {
        const turn = (isRecord(p.turn) ? p.turn : {}) as TurnPayload;
        if (!this.turnInFlight || (this.turnId && turn.id && turn.id !== this.turnId)) return;
        this.completeTurn(turn);
        return;
      }
      case METHOD.threadNameUpdated: {
        if (p.threadId !== this.threadId) return;
        // A name given elsewhere, such as Codex's own terminal, wins over one being asked for.
        if (str(p.threadName)?.trim()) this.namingAbort?.abort();
        // A name taken away leaves the last Title standing: there is no better one.
        this.takeTitle({ name: str(p.threadName) });
        return;
      }
      case METHOD.requestResolved: {
        // Codex answering its own request — because the Turn it belonged to was
        // interrupted, say. If we still hold it, the Operator never answered.
        const id = p.requestId;
        const key = id === undefined ? null : String(id);
        if (key && this.pending.delete(key)) this.emit({ type: 'agent.request_withdrawn', request_id: key });
        return;
      }
      case METHOD.error: {
        this.emit({ type: 'agent.protocol_error', detail: `app-server error: ${truncate(JSON.stringify(params))}` });
        return;
      }
      default:
        // Everything else — progress updates, diffs, token counts, reasoning, and whatever is
        // added next — is ignored on purpose. An added notification must not break us.
        return;
    }
  }

  private completeTurn(turn: TurnPayload): void {
    this.turnInFlight = false;
    const asked = this.endInterrupt();
    const interrupted = turn.status === 'interrupted' || asked;
    this.turnId = null;
    // Register the read and the naming before completion: its handler may immediately release us.
    this.readTitle();
    this.nameThread(this.turnPrompt);
    this.emit({
      type: 'agent.turn_completed',
      plan: completedPlanText(turn.items) ?? this.planText,
      is_error: turn.status !== 'completed',
      interrupted,
      result: completedPlanText(turn.items) ?? this.planText ?? this.finalText ?? turn.error?.message ?? null,
      duration_ms: typeof turn.durationMs === 'number' ? turn.durationMs : Date.now() - this.turnStartedAt,
      // The app-server reports tokens, not money.
      cost_usd: null,
    });
    this.finalText = null;
    this.planText = null;
    this.pump();
  }

  private endInterrupt(): boolean {
    const was = this.interrupting;
    this.interrupting = false;
    if (this.interruptFallback) clearTimeout(this.interruptFallback);
    this.interruptFallback = null;
    return was;
  }

  /* ── requests the agent makes of us ──────────────────────────────────── */

  private onRequest(id: number | string, method: string, params: unknown): void {
    const requestId = String(id);
    const raised = requestFor(method, params, (item) => this.items.get(item));
    if (!raised) {
      // A request we cannot put to the Operator faithfully — a permission profile, a
      // dynamic tool call, an auth refresh, a form we cannot draw. It goes back
      // unanswered, and what that means is Codex's to decide; any answer we wrote in
      // its place would be Boss Agent deciding (ADR-0011).
      this.peer?.fail(id, CANNOT_ANSWER, `Boss Agent cannot answer ${method}`);
      this.emit({ type: 'agent.protocol_error', detail: `handed back an app-server request Boss Agent cannot forward: ${method}` });
      return;
    }
    this.pending.set(requestId, { rpcId: id, method, params, ...(raised.questionIds ? { questionIds: raised.questionIds } : {}) });
    this.emit({ type: 'agent.request', request_id: requestId, ...raised.request });
  }

  private finalize(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.finalized) return;
    this.finalized = true;
    this.namingAbort?.abort();
    this.exited = true;
    this.ready = false;
    this.peer?.close(new Error('the app-server exited'));
    if (this.turnInFlight) {
      this.turnInFlight = false;
      this.emit({
        type: 'agent.turn_completed',
        is_error: true,
        interrupted: this.endInterrupt(),
        result: null,
        duration_ms: Date.now() - this.turnStartedAt,
        cost_usd: null,
      });
    }
    this.pending.clear();
    this.emit({ type: 'agent.exited', code, signal });
    this.resolveFinalized();
  }

  private emit(event: AgentEvent): void {
    for (const handler of [...this.handlers]) handler(event);
  }
}

/**
 * What an app-server request looks like parked, or null when it cannot be put to the
 * Operator faithfully.
 *
 * Tool names follow Codex's own hooks (`Bash`, `apply_patch`), so a Codex Approval
 * reads the same on a card whichever way it arrived.
 */
export function requestFor(
  method: string,
  params: unknown,
  itemById: (id: string) => ThreadItem | undefined = () => undefined,
): { request: Omit<AgentRequest, 'request_id'>; questionIds?: string[] } | null {
  const p = (isRecord(params) ? params : {}) as Record<string, unknown>;
  switch (method) {
    case METHOD.commandApproval: {
      const c = p as CommandApprovalParams;
      const inner = c.commandActions?.map((action) => action.command).filter((command): command is string => !!command);
      return {
        request: {
          kind: 'approval',
          tool_name: 'Bash',
          tool_input: {
            command: inner && inner.length > 0 ? inner.join(' && ') : (c.command ?? ''),
            ...(c.reason ? { description: c.reason } : {}),
            ...(c.cwd ? { cwd: c.cwd } : {}),
          },
          suggestions: [],
          questions: null,
          // Only this prompt's own offer. The rule-writing `acceptWithExecpolicyAmendment`
          // it may offer instead persists past the Session, so it is not this.
          session_scope: offersSession(c),
        },
      };
    }
    case METHOD.fileChangeApproval: {
      const f = p as FileChangeApprovalParams;
      const item = f.itemId ? itemById(f.itemId) : undefined;
      const files = (item?.changes ?? []).map((change) => change.path).filter((path): path is string => !!path);
      return {
        request: {
          kind: 'approval',
          tool_name: 'apply_patch',
          tool_input: {
            ...(files.length > 0 ? { files } : {}),
            ...(f.reason ? { description: f.reason } : {}),
            ...(f.grantRoot ? { grant_root: f.grantRoot } : {}),
          },
          suggestions: [],
          questions: null,
          // A file change always takes `acceptForSession` (app-server protocol).
          session_scope: true,
        },
      };
    }
    case METHOD.userInput: {
      const u = p as UserInputParams;
      const raw = u.questions ?? [];
      if (raw.length === 0) return null;
      const questions: ClarificationQuestion[] = raw.map((q) => {
        const options = (q.options ?? []).flatMap((option) =>
          option.label ? [{ label: option.label, description: option.description ?? null }] : [],
        );
        return {
          question: q.question ?? q.header ?? '',
          header: q.header || q.question || 'Question',
          options,
          multiSelect: false,
          // No options means the agent wants words, not a pick.
          ...(options.length === 0 ? { freeText: 'text' } : {}),
        };
      });
      return {
        request: {
          kind: 'clarification',
          tool_name: 'request_user_input',
          tool_input: { questions: raw },
          suggestions: [],
          questions,
          session_scope: false,
        },
        questionIds: raw.map((q, index) => q.id ?? String(index)),
      };
    }
    case METHOD.elicitation: {
      const e = p as ElicitationParams;
      if (e.mode !== 'form') return null;
      const questions = formQuestions(e.requestedSchema);
      if (!questions) return null;
      const server = e.serverName ?? 'unknown';
      return {
        request: {
          kind: 'elicitation',
          tool_name: `mcp__${server}`,
          tool_input: { server, message: e.message ?? '', requested_schema: e.requestedSchema ?? null },
          suggestions: [],
          questions,
          session_scope: false,
        },
      };
    }
    default:
      return null;
  }
}

/**
 * The Operator's answer, in the response shape of the request it answers — or null when
 * it has none that says what the Operator said: an "Allow for session" this prompt never
 * offered, a form left short of what it requires, a decision this build does not know.
 * Null goes back to Codex as an error, unanswered, rather than as some nearby answer
 * Boss Agent picked (ADR-0011).
 */
export function responseFor(request: { method: string; params: unknown; questionIds?: string[] }, answer: AgentAnswer): unknown {
  const { decision } = answer;
  switch (request.method) {
    case METHOD.commandApproval:
      if (decision === 'deny') return { decision: 'decline' };
      if (decision === 'allow_once') return { decision: 'accept' };
      if (decision === 'allow_session' && offersSession(request.params as CommandApprovalParams)) return { decision: 'acceptForSession' };
      return null;
    case METHOD.fileChangeApproval:
      if (decision === 'deny') return { decision: 'decline' };
      if (decision === 'allow_once') return { decision: 'accept' };
      if (decision === 'allow_session') return { decision: 'acceptForSession' };
      return null;
    case METHOD.userInput: {
      if (decision !== 'answer' && decision !== 'deny') return null;
      // A real answer channel, unlike Claude Code's deny-carrying-the-answer: the
      // labels go back as the answers, keyed by question id. A deny is the Operator
      // declining to answer, which is an empty answer, not an unanswered request.
      const ids = request.questionIds ?? [];
      const given = decision === 'answer' ? (answer.answers ?? []) : [];
      const answers: Record<string, { answers: string[] }> = {};
      ids.forEach((id, index) => {
        const labels = given[index] ?? [];
        if (labels.length > 0) answers[id] = { answers: labels };
      });
      return { answers };
    }
    case METHOD.elicitation: {
      if (decision === 'deny') return { action: 'decline', content: null, _meta: null };
      if (decision !== 'answer') return null;
      const form = formContent((request.params as ElicitationParams).requestedSchema, answer.answers ?? []);
      return form.complete ? { action: 'accept', content: form.content, _meta: null } : null;
    }
    default:
      return null;
  }
}

function offersSession(params: CommandApprovalParams): boolean {
  return (params.availableDecisions ?? []).includes('acceptForSession');
}

/** A thread item as a tool call, for the "still working" indicator. */
function toolOf(item: ThreadItem): { name: string; input: Record<string, unknown> } | null {
  // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- Unknown or absent remote item tags have no tool display.
  switch (item.type) {
    case 'commandExecution': {
      const inner = item.commandActions?.map((action) => action.command).filter(Boolean).join(' && ');
      return { name: 'Bash', input: { command: inner || item.command || '' } };
    }
    case 'fileChange':
      return { name: 'apply_patch', input: { files: (item.changes ?? []).map((change) => change.path) } };
    case 'mcpToolCall':
      return { name: `mcp__${item.server ?? '?'}__${item.tool ?? '?'}`, input: isRecord(item.arguments) ? item.arguments : {} };
    case 'webSearch':
      return { name: 'WebSearch', input: {} };
    default:
      return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function truncate(text: string, max = 200): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
