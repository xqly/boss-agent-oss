import type { ContentBlock, Message } from './model.js';

/**
 * The window as stored, and the request built from it.
 *
 * The window is one conversation that never ends, so a request carries only its newest
 * turns, cut at whole turns. A turn is the Operator's messages and events it answered,
 * its context block, and every model reply and tool result of its rounds. Messages
 * that arrive while a turn runs belong to the next one: they are left out until that
 * turn claims them, so they never land between a tool call and its result.
 *
 * Old turns teach the model by example, so they are left out once they are older than
 * `since`, past the newest few (ADR-0039): what it needs from before, it reads again.
 */

/** `at`: when the entry was stored, where the window knows it. */
export type Entry =
  | { kind: 'operator'; seq: number; turn: string | null; text: string; at?: number }
  | { kind: 'event'; seq: number; turn: string | null; text: string; at?: number }
  | { kind: 'context'; seq: number; turn: string; text: string; at?: number }
  | { kind: 'model'; seq: number; turn: string; content: ContentBlock[]; at?: number }
  | { kind: 'tools'; seq: number; turn: string; results: Array<{ tool_use_id: string; content: string }>; at?: number };

/** What a tool call the window holds no result for is answered with. */
export const NOT_RUN = 'Error: this tool call was not run.';

export interface BuildOptions {
  /** A rough bound on the request's size, in characters of JSON. The newest turn is always sent. */
  budget: number;
  /** Turns that began before this are left out, once `keep` newer ones are in. */
  since?: number;
  /** How many of the newest turns are sent however old they are; 1 without one. */
  keep?: number;
}

export interface BuiltRequest {
  messages: Message[];
  /** The turns the messages hold, oldest first: where the budget cut the window. */
  turns: string[];
}

export function buildMessages(entries: readonly Entry[], options: BuildOptions): Message[] {
  return buildRequest(entries, options).messages;
}

export function buildRequest(entries: readonly Entry[], options: BuildOptions): BuiltRequest {
  const turns = new Map<string, Entry[]>();
  const order: string[] = [];
  for (const entry of [...entries].sort((a, b) => a.seq - b.seq)) {
    if (entry.turn === null) continue;
    let list = turns.get(entry.turn);
    if (!list) {
      list = [];
      turns.set(entry.turn, list);
      order.push(entry.turn);
    }
    list.push(entry);
  }

  const built = order.map((turn) => turnMessages(turns.get(turn)!));
  const keep = Math.max(1, options.keep ?? 1);
  const chosen: Message[][] = [];
  const sent: string[] = [];
  let size = 0;
  for (let i = built.length - 1; i >= 0; i--) {
    const messages = built[i]!;
    const cost = JSON.stringify(messages).length;
    if (chosen.length > 0 && size + cost > options.budget) break;
    if (options.since !== undefined && sent.length >= keep && began(turns.get(order[i]!)!) < options.since) break;
    chosen.unshift(messages);
    if (messages.length > 0) sent.unshift(order[i]!);
    size += cost;
  }
  return { messages: merge(chosen.flat()), turns: sent };
}

/** When a turn began: its first entry the window knows the time of; a turn with none counts as new. */
function began(entries: Entry[]): number {
  const times = entries.map((entry) => entry.at).filter((at): at is number => at !== undefined);
  return times.length ? Math.min(...times) : Number.POSITIVE_INFINITY;
}

function turnMessages(entries: Entry[]): Message[] {
  const said: ContentBlock[] = [];
  let context: string | null = null;
  const rounds: Entry[] = [];
  for (const entry of entries) {
    if (entry.kind === 'operator') said.push({ type: 'text', text: entry.text });
    else if (entry.kind === 'event') said.push({ type: 'text', text: `[Event] ${entry.text}` });
    else if (entry.kind === 'context') context = entry.text;
    else rounds.push(entry);
  }
  if (context !== null) said.push({ type: 'text', text: context });
  // Every turn opens with its context; one without is the cut-off tail of an older
  // turn, whose tool results would answer calls the request no longer holds.
  if (said.length === 0) return [];
  const messages: Message[] = [{ role: 'user', content: said }];

  for (let i = 0; i < rounds.length; i++) {
    const entry = rounds[i]!;
    if (entry.kind === 'model') {
      if (entry.content.length === 0) continue;
      messages.push({ role: 'assistant', content: entry.content });
      const calls = entry.content.filter((b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use');
      if (calls.length === 0) continue;
      const next = rounds[i + 1];
      const answered = new Map(next?.kind === 'tools' ? next.results.map((r) => [r.tool_use_id, r.content]) : []);
      // Results first, in the order of the calls: DeepSeek wants them before any text.
      messages.push({
        role: 'user',
        content: calls.map((call) => ({ type: 'tool_result', tool_use_id: call.id, content: answered.get(call.id) ?? NOT_RUN })),
      });
      if (next?.kind === 'tools') i++;
    }
    // A tools entry with no model reply before it answers nothing that was asked.
  }
  return messages;
}

/** Joins neighbours of the same role, tool results ahead of text, as the API requires. */
function merge(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (const message of messages) {
    const last = out[out.length - 1];
    if (last && last.role === message.role) {
      const content = [...last.content, ...message.content];
      last.content = message.role === 'user'
        ? [...content.filter((b) => b.type === 'tool_result'), ...content.filter((b) => b.type !== 'tool_result')]
        : content;
    } else {
      out.push({ role: message.role, content: [...message.content] });
    }
  }
  while (out.length && out[0]!.role !== 'user') out.shift();
  return out;
}
