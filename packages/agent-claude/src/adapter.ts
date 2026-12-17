import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createLineDecoder, encodeLine, parseLine } from '@boss/protocol';
import type { AgentAdapter, AgentEvent, AgentSpawnSpec } from '@boss/protocol';
import { serialiseInlineSettings } from './settings.js';
import {
  contentBlocks,
  interruptRequest,
  isAssistant,
  isControlResponse,
  isInit,
  isResult,
  textDelta,
  titleRequest,
  userInput,
  type ContentBlockToolUse,
  type StreamControlResponse,
  type StreamEvent,
} from './stream.js';

/** Our `control_request` ids, by kind, so an answer can be told apart by its id. */
const INTERRUPT_REQUEST = 'boss_interrupt_';
const TITLE_REQUEST = 'boss_title_';

/**
 * How long Claude Code lets one of its own hooks stay parked before cancelling it.
 *
 * Measured, not documented: a real Approval died on its own at 599.4 s against a real
 * bot, and at 599.8 s reproduced in isolation, against 2.1.266 — see
 * docs/research/claude-code-control-surfaces.md §2.1. Two environments, one number, so
 * the constant is evidently 600 000 ms.
 *
 * Nothing enforces this value. The Daemon uses it to tell a socket that closed at the
 * agent's deadline apart from one that closed because something died, because the
 * cancellation arrives as a bare EOF with no reason attached (ADR-0004). If a Claude
 * Code upgrade moves the cap, `BOSS_PARK=1` reports the new number.
 */
export const CLAUDE_HOOK_PARK_CAP_MS = 600_000;

export interface ClaudeAdapterOptions {
  /** Path to the Claude Code executable. */
  bin?: string;
  /** How long to wait for a graceful exit before escalating. */
  stopGraceMs?: number;
  /** Cap on remembered tool calls for Approval correlation. */
  toolUseHistory?: number;
  /**
   * How long an interrupted Turn may take to end before the process is stopped
   * instead. The agent ends one in well under a second when it honours the request;
   * this is for when it does not, because a Stop button that does nothing is worse
   * than one that costs a cold start.
   */
  interruptGraceMs?: number;
}

interface RecordedToolUse {
  id: string | null;
  name: string;
  inputKey: string;
  at: number;
}

/**
 * Drives one Session as a long-lived `claude -p` process in stream-json mode.
 *
 * The whole reason this holds a process open rather than spawning one per
 * message: the first Turn costs ~6 s, subsequent Turns on the same pipe start
 * responding in ~80 ms, and the `session_id` and context carry across them with
 * no `--resume`. A project that spawns per message cannot park an Approval
 * either, because there is nobody left alive to park it with.
 */
export class ClaudeAdapter implements AgentAdapter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private handlers = new Set<(event: AgentEvent) => void>();
  private queue: string[] = [];
  private turnInFlight = false;
  private started = false;
  private exited = false;
  private finalized = false;
  private readonly whenFinalized: Promise<void>;
  private resolveFinalized!: () => void;
  private sessionId: string | null;
  /** The model the agent last said it runs on, so that only a change is passed on. */
  private model: string | null = null;
  private toolUses: RecordedToolUse[] = [];
  private turnStartedAt = 0;
  /** Set by interrupt() until the Turn it interrupted has ended. */
  private interrupting = false;
  private interruptFallback: NodeJS.Timeout | null = null;
  private controlRequests = 0;
  /** Whether the agent has titled this Session, or can't; see `requestTitle`. */
  private titled: boolean;
  private titleInFlight = false;
  private titlePending: Promise<void> | null = null;
  private resolveTitle: (() => void) | null = null;
  /** The latest prompt sent while a title request was out, to ask about if that one fails. */
  private titleNext: string | null = null;
  private readonly bin: string;
  private readonly stopGraceMs: number;
  private readonly toolUseHistory: number;
  private readonly interruptGraceMs: number;

  constructor(
    private readonly spec: AgentSpawnSpec,
    options: ClaudeAdapterOptions = {},
  ) {
    this.bin = options.bin ?? 'claude';
    this.stopGraceMs = options.stopGraceMs ?? 5_000;
    this.toolUseHistory = options.toolUseHistory ?? 64;
    this.interruptGraceMs = options.interruptGraceMs ?? 15_000;
    this.sessionId = spec.resumeSessionId ?? null;
    // A resumed Session had its chance on its first run, unless told it came to nothing.
    this.titled = spec.titled ?? spec.resumeSessionId !== null;
    this.whenFinalized = new Promise((resolve) => {
      this.resolveFinalized = resolve;
    });
  }

  get agentSessionId(): string | null {
    return this.sessionId;
  }

  get running(): boolean {
    return this.child !== null && !this.exited;
  }

  get queueDepth(): number {
    return this.queue.length;
  }

  buildArgs(): string[] {
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      // Required alongside stream-json output on the bare CLI.
      '--verbose',
      // Text deltas as they are generated, for a live preview. The whole message
      // still arrives as an `assistant` line, which stays the record.
      '--include-partial-messages',
      // What makes the permission hook fire at all. At the default (`host`) with no
      // host attached, the CLI short-circuits to deny without consulting
      // PermissionRequest hooks (ARCHITECTURE §4.1).
      '--permission-prompts',
      'none',
      '--settings',
      serialiseInlineSettings({ hookCommand: this.spec.hookCommand }),
    ];
    // The Operator's pick, verbatim. None picked, no flag: Claude Code's own settings
    // decide (ADR-0011).
    if (this.spec.mode) args.push('--permission-mode', this.spec.mode);
    if (this.spec.resumeSessionId) args.push('--resume', this.spec.resumeSessionId);
    if (this.spec.model) args.push('--model', this.spec.model);
    if (this.spec.reasoningEffort) args.push('--effort', this.spec.reasoningEffort);
    args.push(...this.spec.extraArgs);
    return args;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    const child = spawn(this.bin, this.buildArgs(), {
      cwd: this.spec.cwd,
      env: { ...process.env, ...this.spec.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    this.child = child;

    child.on('error', (error) => {
      this.emit({ type: 'agent.protocol_error', detail: `spawn failed: ${describe(error)}` });
      // No `close` follows a failed spawn, so finalize here.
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
      for (const line of lines) this.consume(line);
    });
    child.stdout.on('end', () => {
      const rest = stdout.flush();
      if (rest) this.consume(rest);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      const text = chunk.trimEnd();
      if (text) this.emit({ type: 'agent.stderr', text });
    });

    // `exit` only marks the process gone. The Turn is closed out on `close`,
    // once the last of stdout has been delivered: `exit` can fire with a final
    // `result` line still buffered in the pipe, and closing the Turn then would
    // mislabel a completed Turn as a failure and drop its text.
    child.on('exit', () => {
      this.exited = true;
    });
    child.on('close', (code, signal) => this.finalize(code, signal));

    // stdin stays open for the life of the Session: closing it is what makes the
    // process exit. An EPIPE here means the child is already gone, which the
    // `exit` handler above reports.
    child.stdin.on('error', () => {});

    this.pump();
  }

  submit(text: string): void {
    this.queue.push(text);
    this.pump();
  }

  onEvent(handler: (event: AgentEvent) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  waitForTitle(signal: AbortSignal): Promise<void> {
    const pending = this.titlePending;
    if (!pending || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        signal.removeEventListener('abort', done);
        resolve();
      };
      signal.addEventListener('abort', done, { once: true });
      void pending.then(done);
    });
  }

  /** Claude Code asks through its hook, never in-band, so there is nothing to answer here. */
  answer(): void {}

  /** Claude Code asks only through the hook, which the Daemon hands back itself. */
  handBack(): void {}

  readonly requestParkCapMs = null;

  interrupt(): boolean {
    const child = this.child;
    if (!child || this.exited || !this.turnInFlight) return false;
    if (this.interrupting) return true;
    this.interrupting = true;
    this.controlRequests++;
    child.stdin.write(encodeLine(interruptRequest(`${INTERRUPT_REQUEST}${this.controlRequests}`)));
    this.interruptFallback = setTimeout(() => {
      this.interruptFallback = null;
      if (!this.interrupting || this.exited) return;
      this.emit({ type: 'agent.protocol_error', detail: 'interrupt was not honoured in time; stopping the agent instead' });
      child.kill('SIGTERM');
    }, this.interruptGraceMs);
    this.interruptFallback.unref?.();
    return true;
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) {
      this.exited = true;
      return;
    }
    if (this.exited) {
      // The process is gone but its last stdout may still be draining. Wait for
      // the finalize on `close`, so a caller that detaches after stop() cannot
      // miss the closing events.
      await this.whenFinalized;
      return;
    }
    this.queue = [];

    if (this.turnInFlight) {
      // Mid-Turn there may be a hook blocked on an Approval. SIGTERM reaps the
      // whole tree including grandchildren; SIGKILL orphans it to PID 1 instead
      // (ARCHITECTURE §4.5), so always try the polite signal first.
      child.kill('SIGTERM');
    } else {
      // At rest, closing stdin is the documented clean shutdown: exit 0 in ~0.3s.
      try {
        child.stdin.end();
      } catch {
        child.kill('SIGTERM');
      }
    }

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

  /**
   * The one place the adapter declares the process over: closes out a Turn that
   * was in flight when it died (or the Session hangs in `working` forever) and
   * emits `agent.exited`. Reached from `close` normally, from `error` when the
   * spawn itself failed; whichever comes first wins.
   */
  private finalize(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.finalized) return;
    this.finalized = true;
    this.exited = true;
    this.finishTitle();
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
    this.emit({ type: 'agent.exited', code, signal });
    this.resolveFinalized();
  }

  /** Clears any interrupt in progress, and says whether there was one. */
  private endInterrupt(): boolean {
    const was = this.interrupting;
    this.interrupting = false;
    if (this.interruptFallback) clearTimeout(this.interruptFallback);
    this.interruptFallback = null;
    return was;
  }

  findRecentToolUse(toolName: string, input: Record<string, unknown>): string | null {
    const key = stableKey(input);
    for (let i = this.toolUses.length - 1; i >= 0; i--) {
      const candidate = this.toolUses[i]!;
      if (candidate.name === toolName && candidate.inputKey === key) return candidate.id;
    }
    return null;
  }

  private pump(): void {
    if (this.turnInFlight || this.exited) return;
    const child = this.child;
    if (!child) return;
    const next = this.queue.shift();
    if (next === undefined) return;
    this.turnInFlight = true;
    this.turnStartedAt = Date.now();
    child.stdin.write(encodeLine(userInput(next)));
    this.requestTitle(next);
  }

  /**
   * Asks Claude to title a new Session from its prompt, as its terminal UI does. A prompt
   * too short to title gets none, so the next one is tried; an agent that refuses the
   * request is not asked again.
   */
  private requestTitle(prompt: string): void {
    if (this.titled || !this.child) return;
    if (this.titleInFlight) {
      this.titleNext = prompt;
      return;
    }
    this.titleInFlight = true;
    this.titlePending ??= new Promise((resolve) => { this.resolveTitle = resolve; });
    this.controlRequests++;
    this.child.stdin.write(encodeLine(titleRequest(`${TITLE_REQUEST}${this.controlRequests}`, prompt)));
  }

  private onTitle(response: NonNullable<StreamControlResponse['response']>): void {
    this.titleInFlight = false;
    if (response.subtype === 'error') {
      // An older Claude Code, without the request. The Session keeps its id for a label.
      this.titled = true;
      this.titleNext = null;
      this.finishTitle();
      return;
    }
    const title = response.response?.title;
    if (typeof title !== 'string' || title.trim() === '') {
      // A Turn can end before its title comes back, so a later prompt may be waiting.
      const next = this.titleNext;
      this.titleNext = null;
      if (next !== null) this.requestTitle(next);
      else this.finishTitle();
      return;
    }
    this.titled = true;
    this.titleNext = null;
    this.emit({ type: 'agent.titled', title });
    this.finishTitle();
  }

  private finishTitle(): void {
    this.resolveTitle?.();
    this.resolveTitle = null;
    this.titlePending = null;
  }

  private consume(line: string): void {
    const parsed = parseLine<StreamEvent>(line);
    if (!parsed || typeof parsed.type !== 'string') {
      this.emit({ type: 'agent.protocol_error', detail: `unparseable stream line: ${truncate(line)}` });
      return;
    }

    if (isInit(parsed)) {
      // Every Turn re-emits its own init. Only the first one tells us anything.
      if (parsed.session_id && parsed.session_id !== this.sessionId) {
        this.sessionId = parsed.session_id;
        this.emit({ type: 'agent.ready', agent_session_id: parsed.session_id });
      }
      const model = typeof parsed.model === 'string' ? parsed.model.trim() : '';
      if (model && model !== this.model) {
        this.model = model;
        this.emit({ type: 'agent.model', model });
      }
      return;
    }

    const delta = textDelta(parsed);
    if (delta !== null) {
      this.emit({ type: 'agent.text_delta', text: delta });
      return;
    }

    if (isControlResponse(parsed)) {
      if (parsed.response?.request_id?.startsWith(TITLE_REQUEST)) {
        this.onTitle(parsed.response);
        return;
      }
      // Otherwise it answers an interrupt. A refusal leaves the fallback in
      // interrupt() to do the job.
      if (parsed.response?.subtype === 'error') {
        this.emit({ type: 'agent.protocol_error', detail: `control request refused: ${parsed.response.error ?? 'no reason given'}` });
      }
      return;
    }

    if (isAssistant(parsed)) {
      for (const block of contentBlocks(parsed)) {
        if (block.type === 'text') {
          const text = (block as { text?: string }).text?.trim();
          if (text) this.emit({ type: 'agent.text', text });
        } else if (block.type === 'tool_use') {
          const tool = block as ContentBlockToolUse;
          const name = tool.name ?? 'unknown';
          const input = tool.input ?? {};
          this.recordToolUse(name, tool.id ?? null, input);
          this.emit({ type: 'agent.tool_use', tool_name: name, tool_use_id: tool.id ?? null, input });
        }
      }
      return;
    }

    if (isResult(parsed)) {
      this.turnInFlight = false;
      this.emit({
        type: 'agent.turn_completed',
        is_error: parsed.is_error === true,
        interrupted: this.endInterrupt(),
        result: typeof parsed.result === 'string' ? parsed.result : null,
        duration_ms: typeof parsed.duration_ms === 'number' ? parsed.duration_ms : Date.now() - this.turnStartedAt,
        cost_usd: typeof parsed.total_cost_usd === 'number' ? parsed.total_cost_usd : null,
      });
      this.pump();
    }
    // Everything else — tool results, unknown future event types — is ignored on
    // purpose. An added event type must not be a breaking change.
  }

  private recordToolUse(name: string, id: string | null, input: Record<string, unknown>): void {
    this.toolUses.push({ id, name, inputKey: stableKey(input), at: Date.now() });
    if (this.toolUses.length > this.toolUseHistory) {
      this.toolUses.splice(0, this.toolUses.length - this.toolUseHistory);
    }
  }

  private emit(event: AgentEvent): void {
    for (const handler of [...this.handlers]) handler(event);
  }
}

/** Key-order-independent serialisation, so correlation survives re-encoding. */
export function stableKey(value: unknown): string {
  return JSON.stringify(normalise(value));
}

function normalise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalise);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries.map(([key, inner]) => [key, normalise(inner)]));
  }
  return value;
}

function truncate(text: string, max = 200): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
