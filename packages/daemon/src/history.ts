import { turnOutcomeOf, validAttachmentInfo, type ApprovalOutcome, type AttachmentInfo, type HistoryEntry, type ParkKind, type TurnActivity, type TurnActivityStep } from '@boss/protocol';
import type { EventLog } from './eventlog.js';

/**
 * How many events a history answer is built from. The answer crosses a WebSocket to
 * the Hub, and the newest events are the ones the Operator came back for.
 */
export const HISTORY_EVENT_LIMIT = 2_000;

/**
 * The most bytes of entries one answer carries. The Hub's Node socket takes 4 MiB a
 * frame; the rest is headroom for the envelope and escaping.
 */
export const HISTORY_BYTE_BUDGET = 2 * 1024 * 1024;

/** The longest string kept from a tool input. A Write's whole file is not history. */
export const HISTORY_INPUT_STRING_MAX = 2_000;

/** The kinds history is made of. `turn.activity` is not one, and a long task has thousands. */
const HISTORY_KINDS = ['session.message', 'turn.accepted', 'turn.started', 'turn.output', 'turn.completed', 'session.settled', 'approval.requested', 'approval.decided', 'session.exited', 'plan.ready', 'plan.updated', 'plan.resolved', 'execution.recovery', 'agent.unavailable'] as const;

/** Those whose payload holds what the Operator or the agent said: a prompt's or an output's words. */
export const SPOKEN_KINDS = ['session.message', 'turn.accepted', 'turn.started', 'turn.output', 'turn.completed', 'session.settled', 'plan.ready'] as const;

/**
 * What happened in one Session, as a surface shows it when the Operator opens it:
 * their prompts, the agent's replies, how each Turn ended, and what was asked of them.
 *
 * Tool activity is left out. It is progress, and there is a lot of it.
 */
export function readHistory(log: EventLog, sessionId: string, limit = HISTORY_EVENT_LIMIT): { entries: HistoryEntry[]; truncated: boolean } {
  const events = log.recentEvents(sessionId, limit, HISTORY_KINDS, 'at');
  const messages = events.filter((row) => row.kind === 'session.message').map((row) => {
    const p = record(row.payload);
    return { seq: row.seq, at: row.at, role: p.role, text: p.text, turn_id: p.turn_id };
  });
  const importedMessage = (role: string, text: string, turnId: string, at: number) => messages.filter((message) =>
    message.role === role && typeof message.text === 'string' && message.text.trim() === text.trim()
    && ((turnId && message.turn_id === turnId) || ((!turnId || !message.turn_id) && Math.abs(message.at - at) < 60_000)))
    .sort((a, b) => Math.abs(a.at - at) - Math.abs(b.at - at))[0];
  const sourceTurns = new Map<number, string>();
  for (const row of events) {
    if (row.kind !== 'session.settled') continue;
    const p = record(row.payload);
    if (typeof p.summary !== 'string' || typeof p.agent_turn_id !== 'string') continue;
    const source = importedMessage('assistant', p.summary, p.agent_turn_id, row.at);
    if (source && !source.turn_id) sourceTurns.set(source.seq, p.agent_turn_id);
  }
  const nativeTurn = (id: string) => { try { return log.execution.turn(id)?.native_turn_id || id; } catch { return id; } };
  const entries: HistoryEntry[] = [];
  const nativeEndings = new Set<HistoryEntry>();
  const approvals = new Map<string, Extract<HistoryEntry, { kind: 'approval' }>>();
  const output = new Set<string>();

  for (const row of events) {
    const p = record(row.payload);
    switch (row.kind) {
      case 'session.message':
        if (typeof p.text === 'string' && (p.role === 'user' || p.role === 'assistant')) {
          entries.push({ kind: p.role === 'user' ? 'prompt' : 'output', at: row.at, turn_id: str(p.turn_id) || sourceTurns.get(row.seq) || '', text: p.text });
        }
        break;
      case 'plan.ready':
        if (typeof p.text === 'string' && !importedMessage('assistant', p.text, str(p.turn_id), row.at) && (!p.turn_id || !entries.some((entry) => entry.kind === 'output' && entry.turn_id === p.turn_id && entry.text === p.text))) {
          entries.push({ kind: 'output', at: row.at, turn_id: str(p.turn_id), text: p.text });
        }
        break;
      case 'plan.updated':
      case 'plan.resolved':
        entries.push({ kind: 'plan', at: row.at, plan_id: str(p.plan_id), outcome: typeof p.outcome === 'string' ? p.outcome : 'editing' });
        break;
      case 'execution.recovery':
        entries.push({ kind: 'recovery', at: row.at, turn_id: str(p.turn_id), status: p.status as Extract<HistoryEntry, { kind: 'recovery' }>['status'], reason: str(p.reason) });
        break;
      case 'execution.cancelled':
        entries.push({ kind: 'recovery', at: row.at, turn_id: str(p.turn_id), status: 'cancelled', reason: 'runtime_restart' });
        break;
      case 'turn.accepted':
        if (typeof p.text === 'string' && importedMessage('user', p.text, nativeTurn(str(p.turn_id)), row.at)) break;
        if (events.some((event) => event.kind === 'turn.started' && record(event.payload).turn_id === p.turn_id)) break;
        if (typeof p.text === 'string') entries.push({ kind: 'prompt', at: row.at, turn_id: str(p.turn_id), text: p.text, ...attachmentsOf(p) });
        break;
      case 'turn.started':
        if (typeof p.text === 'string' && !importedMessage('user', p.text, nativeTurn(str(p.turn_id)), row.at)) entries.push({ kind: 'prompt', at: row.at, turn_id: str(p.turn_id), text: p.text, ...attachmentsOf(p) });
        break;
      case 'turn.output':
        if (typeof p.text === 'string') {
          output.add(str(p.turn_id));
          if (!importedMessage('assistant', p.text, str(p.turn_id), row.at)) entries.push({ kind: 'output', at: row.at, turn_id: str(p.turn_id), text: p.text });
        }
        break;
      case 'turn.completed':
        if (!output.has(str(p.turn_id)) && typeof p.result === 'string' && p.result.trim() && !importedMessage('assistant', p.result, str(p.turn_id), row.at)) {
          entries.push({ kind: 'output', at: row.at, turn_id: str(p.turn_id), text: p.result });
        }
        entries.push({
          kind: 'turn_end',
          at: row.at,
          turn_id: str(p.turn_id),
          outcome: turnOutcomeOf(p),
          duration_ms: typeof p.duration_ms === 'number' ? p.duration_ms : null,
          cost_usd: typeof p.cost_usd === 'number' ? p.cost_usd : null,
        });
        break;
      case 'session.settled': {
        if (p.completion === false) break;
        const imported = typeof p.summary === 'string' ? importedMessage('assistant', p.summary, str(p.agent_turn_id), row.at) : null;
        if (typeof p.summary === 'string' && p.summary.trim() && !imported) {
          entries.push({ kind: 'output', at: row.at, turn_id: str(p.agent_turn_id), text: p.summary });
        }
        const ending: HistoryEntry = {
          kind: 'turn_end', at: Math.max(row.at, imported?.at ?? row.at), turn_id: str(p.agent_turn_id),
          outcome: turnOutcomeOf(p), duration_ms: null, cost_usd: null,
        };
        entries.push(ending);
        // Stop can arrive just before the final message is flushed to disk.
        if (imported) nativeEndings.add(ending);
        break;
      }
      case 'approval.requested': {
        const entry: Extract<HistoryEntry, { kind: 'approval' }> = {
          kind: 'approval',
          at: row.at,
          approval_id: str(p.approval_id),
          park_kind: (typeof p.kind === 'string' ? p.kind : 'approval') as ParkKind,
          tool_name: str(p.tool_name),
          tool_input: clipInput(record(p.tool_input)),
          outcome: null,
          decided_by: null,
        };
        approvals.set(entry.approval_id, entry);
        entries.push(entry);
        break;
      }
      case 'approval.decided': {
        const entry = approvals.get(str(p.approval_id));
        if (!entry) break;
        entry.outcome = p.outcome as ApprovalOutcome;
        entry.decided_by = typeof p.decided_by === 'string' ? p.decided_by : null;
        break;
      }
      case 'agent.unavailable':
        // Its agent could not start, and why, with the remedy the page offers beside it (ADR-0050).
        entries.push({ kind: 'problem', at: row.at, key: str(p.key), params: Object.fromEntries(Object.entries(record(p.params)).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) });
        break;
      case 'session.exited':
        // Every finished task is released, which is recorded as an eviction; it says
        // nothing the Turn's end did not. Only an ending that meant something is shown.
        if (p.reason === 'evicted') break;
        entries.push({ kind: 'exited', at: row.at, reason: typeof p.reason === 'string' ? p.reason : p.code === 0 ? 'completed' : 'crashed' });
        break;
    }
  }
  entries.sort((a, b) => a.at - b.at || Number(nativeEndings.has(a)) - Number(nativeEndings.has(b)));
  // The oldest entries go first, as they do past the event limit.
  let bytes = entries.reduce((sum, entry) => sum + size(entry), 0);
  let start = 0;
  while (bytes > HISTORY_BYTE_BUDGET && start < entries.length) bytes -= size(entries[start++]!);
  return { entries: start > 0 ? entries.slice(start) : entries, truncated: start > 0 || events.length >= limit };
}

function size(entry: HistoryEntry): number {
  return Buffer.byteLength(JSON.stringify(entry));
}

/** How many of an unfinished Turn's tool calls a history answer carries. */
export const ACTIVITY_STEPS = 30;

/** The longest string kept from a tool input for activity: enough to name what it touches. */
export const ACTIVITY_INPUT_STRING_MAX = 240;

/** How many fields, and how many items of a list, activity keeps from a tool input. */
const ACTIVITY_INPUT_FIELDS = 8;
const ACTIVITY_INPUT_ITEMS = 5;

/**
 * A tool call's input cut down to what says what it acts on: a command, a path, a
 * pattern, a URL. Strings are clipped, a list keeps its first few short items, and
 * nested values are dropped, so a file being written never travels or is kept here.
 * Null when nothing is left.
 *
 * Which fields matter is the surface's business; this keeps them all, small.
 */
export function activityInput(input: Record<string, unknown>): Record<string, unknown> | null {
  const clip = (value: string) => value.length > ACTIVITY_INPUT_STRING_MAX ? `${value.slice(0, ACTIVITY_INPUT_STRING_MAX - 1)}…` : value;
  const out: Record<string, unknown> = {};
  let fields = 0;
  for (const [key, value] of Object.entries(input)) {
    if (fields >= ACTIVITY_INPUT_FIELDS) break;
    if (typeof value === 'string') out[key] = clip(value);
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' || typeof item === 'number')) {
      out[key] = value.slice(0, ACTIVITY_INPUT_ITEMS).map((item) => typeof item === 'string' ? clip(item) : item);
    } else continue;
    fields++;
  }
  return fields > 0 ? out : null;
}

/**
 * The tool calls of the Session's latest Turn, when it has not ended: what a surface
 * opened mid-Turn shows until the next `turn.activity` arrives. Null when the newest
 * call belongs to a Turn that has since completed, or there is none.
 */
export function readTurnActivity(log: EventLog, sessionId: string, limit = ACTIVITY_STEPS): TurnActivity | null {
  const recent = log.recentEvents(sessionId, limit, ['turn.activity']);
  const newest = recent.at(-1);
  if (!newest) return null;
  const turnId = str(record(newest.payload).turn_id);
  if (!turnId) return null;
  const ended = log.recentEvents(sessionId, 1, ['turn.completed', 'session.exited']).at(-1);
  if (ended && ended.seq > newest.seq) return null;
  const steps: TurnActivityStep[] = [];
  for (const row of recent) {
    const p = record(row.payload);
    if (str(p.turn_id) !== turnId || typeof p.tool_name !== 'string') continue;
    const input = record(p.tool_input);
    steps.push({ at: row.at, tool_name: p.tool_name, ...(Object.keys(input).length > 0 ? { tool_input: input } : {}) });
  }
  return { turn_id: turnId, steps, count: Math.max(steps.length, log.countTurnActivity(sessionId, turnId)) };
}

function clipInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    out[key] = typeof value === 'string' && value.length > HISTORY_INPUT_STRING_MAX ? `${value.slice(0, HISTORY_INPUT_STRING_MAX - 1)}…` : value;
  }
  return out;
}

/** The files a prompt carried, as its Turn recorded them (ADR-0035). */
function attachmentsOf(payload: Record<string, unknown>): { attachments?: AttachmentInfo[] } {
  const attachments = Array.isArray(payload.attachments) ? payload.attachments.filter(validAttachmentInfo) : [];
  return attachments.length ? { attachments } : {};
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
