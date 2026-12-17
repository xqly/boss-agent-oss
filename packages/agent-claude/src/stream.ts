/**
 * The `claude -p --output-format stream-json` envelope.
 *
 * ⚠️ This is not a stable public contract (ROADMAP open risks). It was captured
 * from Claude Code v2.1.266, re-checked on 2.1.283 when partial messages and the
 * interrupt control request were added, and every field below is optional-by-assumption:
 * the parser's job is to extract the four things we need and to be uninterested
 * in everything else, so that an added field is a non-event and a removed one
 * degrades to a `agent.protocol_error` rather than a crash.
 */

export const VERIFIED_AGAINST_CLAUDE_CODE = '2.1.283';

export interface StreamInitEvent {
  type: 'system';
  subtype: 'init';
  session_id?: string;
  tools?: string[];
  model?: string;
}

export interface ContentBlockText {
  type: 'text';
  text?: string;
}

export interface ContentBlockToolUse {
  type: 'tool_use';
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

export type ContentBlock = ContentBlockText | ContentBlockToolUse | { type: string };

export interface StreamAssistantEvent {
  type: 'assistant';
  session_id?: string;
  message?: {
    role?: string;
    content?: ContentBlock[] | string;
  };
}

export interface StreamResultEvent {
  type: 'result';
  subtype?: string;
  session_id?: string;
  is_error?: boolean;
  /** The agent's closing text for the Turn. */
  result?: string;
  duration_ms?: number;
  num_turns?: number;
  total_cost_usd?: number;
}

/**
 * One raw API streaming event, emitted only under `--include-partial-messages`.
 * Captured from 2.1.283. Only text deltas are read; message and block boundaries,
 * tool-input deltas and anything added later pass by untouched.
 */
export interface StreamPartialEvent {
  type: 'stream_event';
  /** Set when the stream belongs to a subagent working inside a tool call. */
  parent_tool_use_id?: string | null;
  event?: {
    type?: string;
    delta?: { type?: string; text?: string };
  };
}

/** The answer to a `control_request` we wrote. Captured from 2.1.283. */
export interface StreamControlResponse {
  type: 'control_response';
  response?: {
    subtype?: 'success' | 'error' | string;
    request_id?: string;
    error?: string;
    /** What a `generate_session_title` request answers with; null when it made none. */
    response?: { title?: string | null };
  };
}

export type StreamEvent =
  | StreamInitEvent
  | StreamAssistantEvent
  | StreamResultEvent
  | StreamPartialEvent
  | StreamControlResponse
  | { type: string; [key: string]: unknown };

/** One newline-terminated line of `--input-format stream-json`. */
export interface StreamUserInput {
  type: 'user';
  message: { role: 'user'; content: [{ type: 'text'; text: string }] };
  parent_tool_use_id: null;
  /** Ignored by the CLI, which assigns and reports its own. Required anyway. */
  session_id: string;
}

export function userInput(text: string): StreamUserInput {
  return {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    session_id: 'placeholder',
  };
}

/**
 * Asks the agent to abandon the Turn in flight and keep the process.
 *
 * Measured against 2.1.283 (docs/research/claude-code-control-surfaces.md §1a): it is
 * acknowledged within ~50 ms, the Turn still ends with an ordinary `result` line
 * (`subtype: "error_during_execution"`), a running tool is stopped and a parked hook is
 * sent SIGTERM, and the next Turn on the same pipe works. With no Turn in flight it is
 * acknowledged and nothing else happens — no `result` follows — so it must only be
 * sent mid-Turn.
 */
export function interruptRequest(requestId: string): { type: 'control_request'; request_id: string; request: { subtype: 'interrupt' } } {
  return { type: 'control_request', request_id: requestId, request: { subtype: 'interrupt' } };
}

/**
 * Asks the agent to title the Session from `description` — a prompt. With `persist` it
 * also records the title in its transcript, exactly as its own terminal UI does after
 * the first prompt; a headless run never does that by itself.
 *
 * Measured against 2.1.283: answered in a few seconds with `{ title }`, concurrently
 * with any Turn, and the transcript gains the same `ai-title` entry an interactive
 * session writes. `title` is null for a prompt too short to title.
 *
 * Read from 2.1.316: without `persist` the handler only asks Claude Code's own titler
 * and returns its answer, writing nothing. That titler is not behind
 * `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, unlike the interactive one, and its null
 * means either a prompt under ten characters or a failed model call.
 */
export function titleRequest(
  requestId: string,
  description: string,
  persist = true,
): { type: 'control_request'; request_id: string; request: { subtype: 'generate_session_title'; description: string; persist: boolean } } {
  return { type: 'control_request', request_id: requestId, request: { subtype: 'generate_session_title', description, persist } };
}

export function isInit(event: StreamEvent): event is StreamInitEvent {
  return event.type === 'system' && (event as StreamInitEvent).subtype === 'init';
}

export function isAssistant(event: StreamEvent): event is StreamAssistantEvent {
  return event.type === 'assistant';
}

/**
 * A `result` line ends a Turn. Note that each Turn emits its own `init` *and*
 * its own `result`, and `num_turns` resets to 1 every time — it counts turns
 * within one request, not within the Session. Do not treat it as a Session
 * counter.
 */
export function isResult(event: StreamEvent): event is StreamResultEvent {
  return event.type === 'result';
}

/** Content blocks, tolerating the string form of `message.content`. */
export function contentBlocks(event: StreamAssistantEvent): ContentBlock[] {
  const content = event.message?.content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : [];
}

/**
 * The text of a top-level text delta, or null for any other streaming event —
 * including a subagent's, whose prose is not the Session's answer.
 */
export function textDelta(event: StreamEvent): string | null {
  if (event.type !== 'stream_event') return null;
  const partial = event as StreamPartialEvent;
  if (partial.parent_tool_use_id) return null;
  if (partial.event?.type !== 'content_block_delta' || partial.event.delta?.type !== 'text_delta') return null;
  const text = partial.event.delta.text;
  return typeof text === 'string' && text.length > 0 ? text : null;
}

export function isControlResponse(event: StreamEvent): event is StreamControlResponse {
  return event.type === 'control_response';
}
