import { MAX_ROUNDS } from '@boss/assistant';
import { cardForPage } from './assistant-host.js';
import type { AssistantEvent } from './assistant-host.js';
import type { AssistantEntryKind, AssistantEntryRow, HubStore, TodoStepRow } from './store.js';

/**
 * The Secretary's log: one turn read back from the window's own rows, which carry the
 * model's every reply and tool result as the model saw them, and a `trace` of times,
 * usage and outcomes beside them (`assistant-host.ts`). The page shows a turn's id under
 * the Operator's messages; `boss hq secretary-log <id>` prints this on HQ's machine.
 */

/** How a turn ended. `unfinished` is one running now, or cut short when HQ stopped. */
export type TurnOutcome = 'answered' | 'stopped' | 'failed' | 'unfinished';

export interface LoggedEntry {
  seq: number;
  kind: AssistantEntryKind;
  at: number;
  surface: string | null;
  body: Record<string, unknown>;
}

export interface AssistantTurnLog {
  turn: string;
  owner_id: string;
  username: string | null;
  /** When its context was written, and its last entry. */
  began: number;
  ended: number;
  outcome: TurnOutcome;
  /** Every entry, oldest first: the messages and events it answered, its context, replies and tool results. */
  entries: LoggedEntry[];
  /** The cards it opened, as they stand now, each with the steps the Operator started from it. */
  cards: Array<{ card: Record<string, unknown>; started: TodoStepRow[] }>;
  /** What the Operator did with those cards afterwards, and which turn read it. */
  later: Array<{ seq: number; at: number; turn: string | null; event: AssistantEvent }>;
}

export interface AssistantTurnSummary {
  turn: string;
  owner_id: string;
  username: string | null;
  began: number;
  outcome: TurnOutcome;
  rounds: number;
  /** The Operator's words it answered. */
  text: string;
}

export interface WaitingMessage {
  seq: number;
  owner_id: string;
  username: string | null;
  at: number;
  surface: string | null;
  text: string;
}

/** How far past a turn its cards' fates are looked for. */
const LATER_ENTRIES = 1_000;

export function assistantTurnLog(store: HubStore, turn: string): AssistantTurnLog | null {
  const rows = store.assistantTurnEntries(turn);
  const first = rows[0];
  const last = rows.at(-1);
  if (!first || !last) return null;
  const ownerId = first.owner_id;
  const entries = rows.map(logged);
  const began = entries.find((entry) => entry.kind === 'context')?.at ?? first.at;
  const cards = store.assistantCardsOpened(ownerId, began, last.at);
  const numbers = new Set(cards.map((card) => card.number));
  const later = numbers.size === 0 ? [] : store.assistantEntriesAfter(ownerId, last.seq, LATER_ENTRIES)
    .filter((row) => row.kind === 'event')
    .map((row) => ({ seq: row.seq, at: row.at, turn: row.turn, event: JSON.parse(row.body) as AssistantEvent }))
    .filter(({ event }) => 'card' in event && numbers.has(event.card));
  return {
    turn,
    owner_id: ownerId,
    username: store.user(ownerId)?.username ?? null,
    began,
    ended: last.at,
    outcome: turnOutcome(entries),
    entries,
    cards: cards.map((card) => ({
      card: cardForPage(card, card.todo_id ? store.todo(ownerId, card.todo_id)?.title ?? null : null),
      // As started, after the Operator's edits, which the card's own steps do not show.
      started: card.todo_id ? store.todoSteps(ownerId, card.todo_id).filter((step) => step.card_id === card.id) : [],
    })),
    later,
  };
}

/** Every User's newest turns, newest first. */
export function recentAssistantTurns(store: HubStore, limit: number): AssistantTurnSummary[] {
  return store.assistantRecentTurns(limit).map(({ owner_id: ownerId, turn, began }) => {
    const entries = store.assistantTurnEntries(turn).map(logged);
    return {
      turn,
      owner_id: ownerId,
      username: store.user(ownerId)?.username ?? null,
      began,
      outcome: turnOutcome(entries),
      rounds: entries.filter((entry) => entry.kind === 'model' && !trace(entry)?.partial).length,
      text: entries.filter((entry) => entry.kind === 'operator').map((entry) => String(entry.body.text ?? '')).join('\n'),
    };
  });
}

/** Messages no turn has answered yet, which have no id to give. */
export function waitingAssistantMessages(store: HubStore): WaitingMessage[] {
  return store.unansweredAssistantMessages().map((row) => ({
    seq: row.seq,
    owner_id: row.owner_id,
    username: store.user(row.owner_id)?.username ?? null,
    at: row.at,
    surface: row.surface,
    text: String((JSON.parse(row.body) as { text?: unknown }).text ?? ''),
  }));
}

/**
 * Read from the turn's own entries, those after its context: a reply that calls no tool
 * ends it, as does a Stop or a failure. Rows from before the log kept a trace have no
 * stop reason, so a reply without tool calls is the answer.
 */
export function turnOutcome(entries: readonly LoggedEntry[]): TurnOutcome {
  const context = entries.findIndex((entry) => entry.kind === 'context');
  const last = context === -1 ? undefined : entries.slice(context + 1).at(-1);
  if (!last) return 'unfinished';
  if (last.kind === 'event') return last.body.type === 'failed' ? 'failed' : last.body.type === 'stopped' ? 'stopped' : 'unfinished';
  const stop = last.kind === 'model' ? trace(last) : null;
  if (last.kind !== 'model' || stop?.partial) return 'unfinished';
  const calls = Array.isArray(last.body.content) && (last.body.content as Array<{ type?: unknown }>).some((block) => block?.type === 'tool_use');
  if (!calls || (stop && (stop.stop_reason !== 'tool_use' || Number(stop.round) >= MAX_ROUNDS))) return 'answered';
  return 'unfinished';
}

function trace(entry: LoggedEntry): Record<string, unknown> | null {
  const value = entry.body.trace;
  return value && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function logged(row: AssistantEntryRow): LoggedEntry {
  return { seq: row.seq, kind: row.kind, at: row.at, surface: row.surface, body: JSON.parse(row.body) as Record<string, unknown> };
}
