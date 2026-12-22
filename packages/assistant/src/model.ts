/**
 * A streaming client of an Anthropic-Messages-compatible API, as DeepSeek serves one
 * (docs/research/deepseek-anthropic-api.md).
 *
 * It returns whole content blocks, in order, exactly as the model sent them: thinking
 * blocks keep their signatures, because the API wants an assistant message resent
 * unchanged on the next round of a tool loop. A block the stream never finished, such
 * as a tool call cut by `max_tokens`, is dropped rather than half-run.
 */

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string };

export interface Message {
  role: 'user' | 'assistant';
  content: ContentBlock[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface ModelRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolDefinition[];
  /** `none` keeps the tools declared, for the history's sake, and asks for words only. */
  toolChoice: 'auto' | 'none';
  maxTokens: number;
  signal?: AbortSignal;
  /** Text as it streams, for a live draft. Thinking is never passed on. */
  onText?: (delta: string) => void;
}

export interface ModelReply {
  content: ContentBlock[];
  /** `end_turn`, `tool_use`, `max_tokens`, `refusal`, or whatever else the API says. */
  stopReason: string | null;
  usage: Usage;
  /** The API's own id for this reply, and the model it says answered, when it names them. */
  id?: string;
  model?: string;
}

/** `key` is a request never sent, because there was no key to send it with. */
export type ModelErrorKind = 'http' | 'stream' | 'aborted' | 'network' | 'timeout' | 'key';

export class ModelError extends Error {
  /** What a reply cut short had already used, as far as the stream said before it ended. */
  usage?: Usage;

  constructor(
    readonly kind: ModelErrorKind,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'ModelError';
  }
}

export interface ModelClient {
  send(request: ModelRequest): Promise<ModelReply>;
}

export interface DeepSeekOptions {
  /** Without the `/v1/messages` path, e.g. `https://api.deepseek.com/anthropic`. */
  baseUrl: string;
  /**
   * Read for every request, so a key changed on disk takes effect without a restart. One
   * that throws, as when there is none, fails the request as `key` before anything is sent.
   */
  key: () => string;
  fetch?: typeof fetch;
  /** A stream silent this long, keep-alives included, is given up. Default 120 s. */
  idleTimeoutMs?: number;
}

const DEFAULT_IDLE_MS = 120_000;

export function deepseekClient(options: DeepSeekOptions): ModelClient {
  const doFetch = options.fetch ?? fetch;
  const url = `${options.baseUrl.replace(/\/+$/, '')}/v1/messages`;
  const idleMs = options.idleTimeoutMs ?? DEFAULT_IDLE_MS;

  return {
    async send(request) {
      const controller = new AbortController();
      const outer = request.signal;
      const onAbort = () => controller.abort();
      if (outer?.aborted) throw new ModelError('aborted', 'stopped');
      outer?.addEventListener('abort', onAbort, { once: true });
      let idle: NodeJS.Timeout | null = null;
      let timedOut = false;
      const touch = () => {
        if (idle) clearTimeout(idle);
        idle = setTimeout(() => { timedOut = true; controller.abort(); }, idleMs);
      };
      let key: string;
      try {
        key = options.key();
      } catch (error) {
        outer?.removeEventListener('abort', onAbort);
        throw new ModelError('key', error instanceof Error ? error.message : String(error));
      }
      try {
        touch();
        let response: Response;
        try {
          response = await doFetch(url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-api-key': key,
              'anthropic-version': '2023-06-01',
            },
            body: JSON.stringify({
              model: request.model,
              max_tokens: request.maxTokens,
              system: request.system,
              messages: request.messages,
              tools: request.tools,
              tool_choice: { type: request.toolChoice },
              stream: true,
            }),
            signal: controller.signal,
          });
        } catch (error) {
          throw failure(error, outer, timedOut);
        }
        if (!response.ok || !response.body) {
          const text = await response.text().catch(() => '');
          throw new ModelError('http', httpMessage(response.status, text), response.status);
        }
        const parser = new ReplyParser(request.onText);
        const decoder = new TextDecoder();
        try {
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            touch();
            parser.push(decoder.decode(chunk, { stream: true }));
          }
          parser.push(decoder.decode());
        } catch (error) {
          const failed = error instanceof ModelError ? error : failure(error, outer, timedOut);
          // The tokens a reply cut short had used are spent all the same, so they are counted.
          const spent = parser.spent();
          if (spent) failed.usage = spent;
          throw failed;
        }
        try {
          return parser.finish();
        } catch (error) {
          const spent = parser.spent();
          if (error instanceof ModelError && spent) error.usage = spent;
          throw error;
        }
      } finally {
        if (idle) clearTimeout(idle);
        outer?.removeEventListener('abort', onAbort);
      }
    },
  };
}

function failure(error: unknown, outer: AbortSignal | undefined, timedOut: boolean): ModelError {
  if (outer?.aborted) return new ModelError('aborted', 'stopped');
  if (timedOut) return new ModelError('timeout', 'the model stopped answering');
  return new ModelError('network', error instanceof Error ? error.message : String(error));
}

function httpMessage(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown; type?: unknown } };
    if (typeof parsed.error?.message === 'string') return `${status}: ${parsed.error.message}`;
  } catch { /* not JSON */ }
  return `${status}: ${body.slice(0, 300) || 'no body'}`;
}

interface OpenBlock {
  block: ContentBlock;
  json: string | null;
  done: boolean;
}

/**
 * Server-sent events in, whole blocks out. Exported for its tests: the stream is
 * another program's output, and the corners are where a loop would go wrong.
 */
export class ReplyParser {
  private buffer = '';
  private readonly blocks = new Map<number, OpenBlock>();
  private stopReason: string | null = null;
  private usage: Usage = {};
  private id: string | null = null;
  private model: string | null = null;
  private stopped = false;
  private started = false;

  constructor(private readonly onText?: (delta: string) => void) {}

  push(text: string): void {
    this.buffer += text;
    for (;;) {
      const match = /\r?\n\r?\n/.exec(this.buffer);
      if (!match) return;
      const frame = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      this.frame(frame);
    }
  }

  /** What the stream has said it used so far; null before it said anything. */
  spent(): Usage | null {
    return this.started && Object.keys(this.usage).length ? { ...this.usage } : null;
  }

  finish(): ModelReply {
    if (this.buffer.trim()) this.frame(this.buffer);
    this.buffer = '';
    if (!this.started || !this.stopped) throw new ModelError('stream', 'the model\'s answer was cut off');
    const content: ContentBlock[] = [];
    for (const index of [...this.blocks.keys()].sort((a, b) => a - b)) {
      const open = this.blocks.get(index)!;
      if (!open.done) continue;
      if (open.block.type === 'tool_use') {
        if (open.json === null) continue;
        try {
          open.block.input = open.json.trim() ? JSON.parse(open.json) : {};
        } catch {
          continue;
        }
      }
      content.push(open.block);
    }
    return {
      content, stopReason: this.stopReason, usage: this.usage,
      ...(this.id ? { id: this.id } : {}), ...(this.model ? { model: this.model } : {}),
    };
  }

  private frame(frame: string): void {
    let event: string | null = null;
    const data: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line === '' || line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (!data.length) return;
    let value: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(data.join('\n'));
      if (!parsed || typeof parsed !== 'object') return;
      value = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const type = typeof value.type === 'string' ? value.type : event;
    if (type === 'error' || (type === null && value.error !== undefined)) {
      const error = value.error as { message?: unknown } | undefined;
      throw new ModelError('stream', typeof error?.message === 'string' ? error.message : 'the model reported an error');
    }
    switch (type ?? '') {
      case 'message_start': {
        this.started = true;
        const message = value.message as { id?: unknown; model?: unknown; usage?: Usage } | undefined;
        if (message?.usage) this.usage = { ...this.usage, ...message.usage };
        if (typeof message?.id === 'string') this.id = message.id.slice(0, 200);
        if (typeof message?.model === 'string') this.model = message.model.slice(0, 200);
        return;
      }
      case 'content_block_start': {
        const index = value.index as number;
        const block = value.content_block as ContentBlock | undefined;
        if (!Number.isInteger(index) || !block || typeof block !== 'object') return;
        const copy = structuredClone(block);
        this.blocks.set(index, { block: copy, json: copy.type === 'tool_use' ? '' : null, done: false });
        return;
      }
      case 'content_block_delta': {
        const open = this.blocks.get(value.index as number);
        const delta = value.delta as Record<string, unknown> | undefined;
        if (!open || !delta) return;
        const { block } = open;
        if (delta.type === 'text_delta' && block.type === 'text' && typeof delta.text === 'string') {
          block.text += delta.text;
          this.onText?.(delta.text);
        } else if (delta.type === 'thinking_delta' && block.type === 'thinking' && typeof delta.thinking === 'string') {
          block.thinking += delta.thinking;
        } else if (delta.type === 'signature_delta' && block.type === 'thinking' && typeof delta.signature === 'string') {
          block.signature = (block.signature ?? '') + delta.signature;
        } else if (delta.type === 'input_json_delta' && open.json !== null && typeof delta.partial_json === 'string') {
          open.json += delta.partial_json;
        }
        return;
      }
      case 'content_block_stop': {
        const open = this.blocks.get(value.index as number);
        if (open) open.done = true;
        return;
      }
      case 'message_delta': {
        const delta = value.delta as { stop_reason?: unknown } | undefined;
        if (typeof delta?.stop_reason === 'string') this.stopReason = delta.stop_reason;
        const usage = value.usage as Usage | undefined;
        if (usage) this.usage = { ...this.usage, ...usage };
        return;
      }
      case 'message_stop':
        this.stopped = true;
        return;
      default:
        return;
    }
  }
}

/**
 * A reply's words without the tool-call markup DeepSeek sometimes writes as text when a
 * request allows no tools (`<｜DSML｜ calls>…`): from the first such mark to the end of
 * that text. What is left is what the Operator reads.
 */
export function wordsOf(text: string): string {
  const mark = text.search(/<[|｜]+\s*DSML\s*[|｜]+/u);
  return (mark < 0 ? text : text.slice(0, mark)).trim();
}
