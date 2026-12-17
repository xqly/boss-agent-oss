import type { ContentBlock, Message, ModelClient, ToolDefinition, Usage } from './model.js';

/**
 * One turn of the conversation: model, tools, model, until the model answers in words.
 *
 * Every reply and every set of tool results is recorded as it happens, so a turn cut
 * short by Stop or a restart leaves a window the next request can be built from.
 */

export const MAX_ROUNDS = 10;
const TOOL_TIMEOUT_MS = 15_000;

/**
 * How a tool call ended: it answered (a refusal included, as `Error: …` text), threw,
 * ran out of time, or was never run because the turn had been stopped.
 */
export type ToolOutcome = 'done' | 'failed' | 'timeout' | 'stopped';

export interface ToolResult {
  tool_use_id: string;
  content: string;
  /** For the log only; the model is sent `tool_use_id` and `content`. */
  ms: number;
  outcome: ToolOutcome;
}

export type Recorded =
  | {
    kind: 'model'; content: ContentBlock[]; stopReason: string | null; usage: Usage;
    /** Which request of the turn this answers, from 1, and how long it took. */
    round: number; ms: number;
    id?: string; model?: string;
  }
  | { kind: 'tools'; results: ToolResult[] };

export interface TurnOptions {
  client: ModelClient;
  model: string;
  maxTokens: number;
  system: string;
  tools: ToolDefinition[];
  /** The request's messages, rebuilt from what has been recorded so far. */
  messages: () => Message[];
  execute: (name: string, input: unknown, signal: AbortSignal) => Promise<string>;
  concurrent: (name: string) => boolean;
  record: (entry: Recorded) => void;
  onText?: (delta: string) => void;
  /** The tool being run, or null once none is. */
  onActivity?: (tool: string | null) => void;
  signal: AbortSignal;
  maxRounds?: number;
  toolTimeoutMs?: number;
  /** A tool's own time limit, for one that does more than read; the default for any it does not name. */
  timeoutFor?: (name: string) => number | undefined;
}

export interface TurnResult {
  rounds: number;
  stopReason: string | null;
}

export async function runTurn(options: TurnOptions): Promise<TurnResult> {
  const maxRounds = options.maxRounds ?? MAX_ROUNDS;
  for (let round = 1; ; round++) {
    const last = round >= maxRounds;
    const asked = Date.now();
    const reply = await options.client.send({
      model: options.model,
      system: options.system,
      messages: options.messages(),
      tools: options.tools,
      // The last round may not call tools, so a model that keeps asking still answers.
      toolChoice: last ? 'none' : 'auto',
      maxTokens: options.maxTokens,
      signal: options.signal,
      ...(options.onText ? { onText: options.onText } : {}),
    });
    options.record({
      kind: 'model', content: reply.content, stopReason: reply.stopReason, usage: reply.usage, round, ms: Date.now() - asked,
      ...(reply.id ? { id: reply.id } : {}), ...(reply.model ? { model: reply.model } : {}),
    });
    const calls = reply.content.filter((b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use');
    if (reply.stopReason !== 'tool_use' || calls.length === 0 || last) return { rounds: round, stopReason: reply.stopReason };

    const results = new Array<ToolResult>(calls.length);
    const run = async (index: number) => {
      const call = calls[index]!;
      if (options.signal.aborted) {
        results[index] = { tool_use_id: call.id, content: STOPPED, ms: 0, outcome: 'stopped' };
        return;
      }
      options.onActivity?.(call.name);
      const started = Date.now();
      const limit = options.timeoutFor?.(call.name) ?? options.toolTimeoutMs ?? TOOL_TIMEOUT_MS;
      const answer = await withTimeout((signal) => options.execute(call.name, call.input, signal), options.signal, limit);
      results[index] = { tool_use_id: call.id, ...answer, ms: Date.now() - started };
    };
    try {
      const reads = calls.map((call, index) => ({ call, index })).filter(({ call }) => options.concurrent(call.name));
      await Promise.all(reads.map(({ index }) => run(index)));
      for (let index = 0; index < calls.length; index++) {
        if (!options.concurrent(calls[index]!.name)) await run(index);
      }
    } finally {
      options.onActivity?.(null);
    }
    // Recorded even when stopped: a card the model proposed exists, and the next turn must know.
    options.record({ kind: 'tools', results });
    if (options.signal.aborted) throw new DOMException('stopped', 'AbortError');
  }
}

const STOPPED = 'Error: not run, because the turn was stopped.';

/**
 * Runs one call with a signal that aborts when the turn stops or the call runs out of
 * time, so work that outlives its answer, a card above all, can see it should not happen.
 */
async function withTimeout(
  work: (signal: AbortSignal) => Promise<string>, turn: AbortSignal, ms: number,
): Promise<{ content: string; outcome: ToolOutcome }> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  turn.addEventListener('abort', stop, { once: true });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ content: string; outcome: ToolOutcome }>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ content: 'Error: this tool took too long to answer, and did nothing; try again or ask for less.', outcome: 'timeout' });
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal).then((content) => ({ content, outcome: 'done' as const })), timeout]);
  } catch (error) {
    return { content: `Error: ${error instanceof Error ? error.message : String(error)}`, outcome: 'failed' };
  } finally {
    clearTimeout(timer);
    turn.removeEventListener('abort', stop);
  }
}
