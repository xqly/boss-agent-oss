import { open } from 'node:fs/promises';
import type { TranscriptModelReader, TranscriptTailReader, TranscriptTitleReader } from '@boss/protocol';

/**
 * Reading what a Terminal-origin Session last said, and what it is called.
 *
 * This is the one place in Boss Agent that parses Claude Code's transcript, and it lives
 * here for the same reason the hook owns the permission schema: `agent-claude` is
 * the component whose job is knowing Claude's formats, so a second agent is a second
 * implementation rather than a change anywhere else.
 *
 * **The format is documented as internal and unstable**
 * (docs/research/claude-code-control-surfaces.md §6), so every path here degrades to
 * `null` rather than throwing, and the caller falls back to a bare "settled" notice.
 * The supported alternative — the Agent SDK's `getSessionMessages()` — was measured
 * and rejected: it pulls 99 packages and 500 MB, including Express and the whole MCP
 * server stack, into a project whose entire claim is that it runs no server. Five
 * megabytes of HTTP framework to read one string is the wrong trade.
 */

/**
 * How much of the tail to read.
 *
 * A long transcript is tens of megabytes and the interesting entry is the last one,
 * so reading the whole file would cost the Operator a slow notification for nothing.
 * 512 KB comfortably holds the final assistant turn even when it is a long one.
 */
const TAIL_BYTES = 512 * 1024;

/** Never let a pathological file hold up a notification. */
const READ_TIMEOUT_MS = 2_000;

export const readClaudeTranscriptTail: TranscriptTailReader = async (transcriptPath) => {
  try {
    return await withTimeout(lastAssistantText(transcriptPath), READ_TIMEOUT_MS);
  } catch {
    return null;
  }
};

async function lastAssistantText(transcriptPath: string): Promise<string | null> {
  const lines = await readLines(transcriptPath, 'tail', TAIL_BYTES);
  for (let index = lines.length - 1; index >= 0; index--) {
    const text = assistantTextOf(lines[index]!);
    if (text !== null) return text;
  }
  return null;
}

/**
 * The whole lines within `bytes` of one end of the file. Reading from an offset
 * almost always cuts a line in two; the fragment would not parse anyway, but dropping
 * it explicitly keeps the intent obvious.
 */
async function readLines(transcriptPath: string, end: 'head' | 'tail', bytes: number): Promise<string[]> {
  const handle = await open(transcriptPath, 'r');
  try {
    const { size } = await handle.stat();
    const start = end === 'tail' ? Math.max(0, size - bytes) : 0;
    const buffer = Buffer.alloc(Math.min(size, bytes));
    if (buffer.length === 0) return [];
    await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    if (start + buffer.length < size) lines.pop();
    return lines;
  } finally {
    await handle.close();
  }
}

/**
 * How much of the head to read when the tail holds no title. Claude Code titles a
 * Session after its first prompt, so the first title sits near the top.
 */
const HEAD_BYTES = 256 * 1024;

/**
 * The Title Claude Code gave a Terminal-origin Session: the one the Operator set with
 * `/rename` (`custom-title`) or else the one it generated (`ai-title`), the last of
 * each winning, as in Claude Code itself. It re-writes both near the end as the
 * transcript grows, so the tail usually has them; the head is the fallback.
 */
export const readClaudeTranscriptTitle: TranscriptTitleReader = async (transcriptPath) => {
  try {
    return await withTimeout(transcriptTitle(transcriptPath), READ_TIMEOUT_MS);
  } catch {
    return null;
  }
};

async function transcriptTitle(transcriptPath: string): Promise<string | null> {
  const fromTail = titleIn(await readLines(transcriptPath, 'tail', TAIL_BYTES));
  if (fromTail !== undefined) return fromTail;
  return titleIn(await readLines(transcriptPath, 'head', HEAD_BYTES)) ?? null;
}

/** Undefined when these lines say nothing about a title; null when they clear it. */
function titleIn(lines: string[]): string | null | undefined {
  let custom: string | undefined;
  let generated: string | undefined;
  for (let index = lines.length - 1; index >= 0 && (custom === undefined || generated === undefined); index--) {
    const line = lines[index]!;
    // Most lines are long and never a title, so look before parsing.
    if (custom === undefined && line.includes('"custom-title"')) custom = titleField(line, 'custom-title', 'customTitle');
    if (generated === undefined && line.includes('"ai-title"')) generated = titleField(line, 'ai-title', 'aiTitle');
  }
  if (custom === undefined && generated === undefined) return undefined;
  // An empty custom title is a /rename cleared, which hands back to the generated one.
  return custom || generated || null;
}

function titleField(line: string, type: string, field: string): string | undefined {
  try {
    const entry: unknown = JSON.parse(line);
    if (!isRecord(entry) || entry.type !== type || typeof entry[field] !== 'string') return undefined;
    return (entry[field] as string).trim();
  } catch {
    return undefined;
  }
}

/**
 * The model a Terminal-origin Session last answered with: the one on its last assistant
 * entry, which follows a `/model` switch. A subagent's entries are left out, since they
 * may run on another model, and so are Claude Code's own `<synthetic>` ones, which no
 * model wrote.
 */
export const readClaudeTranscriptModel: TranscriptModelReader = async (transcriptPath) => {
  try {
    return await withTimeout(lastAssistantModel(transcriptPath), READ_TIMEOUT_MS);
  } catch {
    return null;
  }
};

async function lastAssistantModel(transcriptPath: string): Promise<string | null> {
  const lines = await readLines(transcriptPath, 'tail', TAIL_BYTES);
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    // Most lines are never an assistant's, so look before parsing.
    if (!line.includes('"model"')) continue;
    const model = assistantModelOf(line);
    if (model !== null) return model;
  }
  return null;
}

function assistantModelOf(line: string): string | null {
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(entry) || entry.type !== 'assistant' || entry.isSidechain === true) return null;
  const model = isRecord(entry.message) ? entry.message.model : undefined;
  if (typeof model !== 'string' || model.trim() === '' || model.startsWith('<')) return null;
  return model.trim();
}

/** Enough of the tail to hold the last entry, which is all an interrupt leaves. */
const LAST_ENTRY_BYTES = 64 * 1024;

/**
 * Claude 2.1.321 writes some queued entries to the transcript without ever starting the
 * model on them. One is a background subagent's task-notification whose report the
 * subagent already handed back: it lands right after the Stop hooks of the Turn that
 * report woke. Such an entry is neither new work nor the Operator's interrupt.
 */
function transcriptOnly(entry: Record<string, unknown>): boolean {
  return entry.queueTranscriptOnly === true;
}

/**
 * Stop is a proposal: another hook can make the agent continue. The native
 * transcript records the aggregate after every Stop hook has returned. This
 * internal format was checked against Claude 2.1.316 with a local fake model.
 * Unknown formats deliberately do not confirm completion.
 */
export async function readClaudeStopOutcome(path: string, since: number): Promise<'completed' | 'continued' | null> {
  try {
    return await withTimeout((async () => {
      for (const line of (await readNewLines(path, since)).reverse()) {
        let entry: unknown;
        try { entry = JSON.parse(line); } catch { continue; }
        // An older aggregate cannot close work that subsequently continued.
        if (isRecord(entry) && entry.isSidechain !== true && entry.isMeta !== true && !transcriptOnly(entry) && (entry.type === 'assistant' || entry.type === 'user')) return null;
        if (!isRecord(entry) || entry.isSidechain === true || entry.type !== 'system' || entry.subtype !== 'stop_hook_summary' || entry.hookLabel !== undefined) continue;
        if (!Number.isSafeInteger(entry.hookCount) || (entry.hookCount as number) < 1 || typeof entry.preventedContinuation !== 'boolean') continue;
        if (!Array.isArray(entry.hookErrors) || !entry.hookErrors.every((item) => typeof item === 'string')) continue;
        if (entry.hookAdditionalContext !== undefined && (!Array.isArray(entry.hookAdditionalContext) || !entry.hookAdditionalContext.every((item) => typeof item === 'string'))) continue;
        // continue:false stops the agent even when another hook has feedback.
        if (entry.preventedContinuation) return 'completed';
        return entry.hookErrors.length > 0 || (Array.isArray(entry.hookAdditionalContext) && entry.hookAdditionalContext.length > 0) ? 'continued' : 'completed';
      }
      return null;
    })(), READ_TIMEOUT_MS);
  } catch { return null; }
}

/** The lines written from `since` on, and before `until` when that is given. */
async function readNewLines(path: string, since: number, until = Number.POSITIVE_INFINITY): Promise<string[]> {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const end = Math.min(size, until);
    const start = Math.max(0, since, end - TAIL_BYTES);
    if (start >= end) return [];
    const buffer = Buffer.alloc(end - start);
    await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    if (start > since) lines.shift();
    return lines;
  } finally { await handle.close(); }
}

/**
 * A sibling input hook can reject a prompt after our own hook acknowledged it.
 * Claude 2.1.316 records that outcome without starting a model Turn. Only inspect
 * bytes written since this input was submitted: an older rejection is not evidence
 * about the next message. The format is internal, so unfamiliar entries abstain.
 */
export async function readClaudeInputBlocked(path: string, since: number): Promise<boolean> {
  try {
    return await withTimeout((async () => {
      for (const line of (await readNewLines(path, since)).reverse()) {
        let entry: unknown;
        try { entry = JSON.parse(line); } catch { continue; }
        if (!isRecord(entry) || entry.isSidechain === true || entry.type !== 'system') continue;
        if (entry.preventContinuation !== true || !isRecord(entry.promptSubmitEnding)) continue;
        const ending = entry.promptSubmitEnding.ending;
        if (isRecord(ending) && ending.kind === 'blocked_by_hook') return true;
      }
      return false;
    })(), READ_TIMEOUT_MS);
  } catch { return false; }
}

/** Entries Claude Code writes once it takes a message, or starts the model on one. */
const INPUT_ENTRY_TYPES = new Set(['user', 'assistant', 'system', 'attachment', 'api-request', 'queue-operation']);

/**
 * Whether anything shows Claude taking input since `since`: a user, assistant, system or
 * attachment entry, a model request or a queued message. Bookkeeping such as `mode` is
 * not. Null when the transcript cannot be read; a transcript not yet written is empty.
 *
 * `until` leaves out what came after it. What Claude writes once it is told to stop is
 * not input: as it ends, it queues a notification for each background task the stop
 * killed, and that entry hid every message it never took from being delivered again.
 */
export async function readClaudeInputArrived(path: string, since: number, until?: number): Promise<boolean | null> {
  try {
    return await withTimeout((async () => {
      let lines: string[];
      try { lines = await readNewLines(path, since, until); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
      for (const line of lines) {
        let entry: unknown;
        try { entry = JSON.parse(line); } catch { continue; }
        if (isRecord(entry) && typeof entry.type === 'string' && INPUT_ENTRY_TYPES.has(entry.type)) return true;
      }
      return false;
    })(), READ_TIMEOUT_MS);
  } catch { return null; }
}

/**
 * What Claude Code has queued since `since`: each `enqueue` entry's content, or null for
 * an entry that names none. Claude 2.1.321 queues a message it cannot take yet, as while
 * it compacts the conversation, writes the entry as the message arrives, and runs the
 * input hook only once it takes the message from the queue. Null when the transcript
 * cannot be read; a transcript not yet written has queued nothing.
 */
export async function readClaudeQueuedInputs(path: string, since: number): Promise<Array<string | null> | null> {
  try {
    return await withTimeout((async () => {
      let lines: string[];
      try { lines = await readNewLines(path, since); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
      const queued: Array<string | null> = [];
      for (const line of lines) {
        let entry: unknown;
        try { entry = JSON.parse(line); } catch { continue; }
        if (isRecord(entry) && entry.type === 'queue-operation' && entry.operation === 'enqueue') queued.push(typeof entry.content === 'string' ? entry.content : null);
      }
      return queued;
    })(), READ_TIMEOUT_MS);
  } catch { return null; }
}

/**
 * Whether the model has answered since `since`: any reply of the main conversation,
 * which an interrupt mark always follows. A Stop before that gets no mark: Claude
 * 2.1.321 puts the message back in its box instead. Null when the transcript cannot be read.
 */
export async function readClaudeTurnReplied(path: string, since: number): Promise<boolean | null> {
  try {
    return await withTimeout((async () => {
      let lines: string[];
      try { lines = await readNewLines(path, since); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
      for (const line of lines) {
        let entry: unknown;
        try { entry = JSON.parse(line); } catch { continue; }
        if (isRecord(entry) && entry.isSidechain !== true && entry.type === 'assistant') return true;
      }
      return false;
    })(), READ_TIMEOUT_MS);
  } catch { return null; }
}

/** Claude Code's prompt history is small and appended to; its tail holds the latest submissions. */
const HISTORY_TAIL_BYTES = 1024 * 1024;

/**
 * Whether Claude Code's prompt history (`history.jsonl`, written as a message is
 * submitted) holds an entry for this conversation from `since` on that can be this
 * message. Claude records a command it was made to run as the command: a dialog's Yes
 * that starts one is recorded so, and a slash command is never a message that does not
 * start with one. Null when it cannot be read; a history not yet written is empty.
 */
export async function readClaudeHistorySince(path: string, sessionId: string, since: number, message?: string): Promise<boolean | null> {
  const command = (display: unknown) => typeof display === 'string' && display.startsWith('/');
  try {
    return await withTimeout((async () => {
      let lines: string[];
      try { lines = await readLines(path, 'tail', HISTORY_TAIL_BYTES); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
      for (const line of lines) {
        let entry: unknown;
        try { entry = JSON.parse(line); } catch { continue; }
        // A second's slack for a clock read on each side of the paste.
        if (!isRecord(entry) || entry.sessionId !== sessionId || typeof entry.timestamp !== 'number' || entry.timestamp < since - 1000) continue;
        if (message !== undefined && command(entry.display) && !command(message.trimStart())) continue;
        return true;
      }
      return false;
    })(), READ_TIMEOUT_MS);
  } catch { return null; }
}

/**
 * The words Claude Code writes in the Operator's name when they stop a Turn with Esc:
 * `[Request interrupted by user]`, or `… for tool use]` when a tool was running.
 */
const INTERRUPT_MARK = '[Request interrupted by user';

/**
 * Whether a Terminal-origin Session's last Turn was stopped at the keyboard: whether
 * the last of this Session's own user and assistant entries is Claude Code's interrupt
 * mark. No hook runs for an interrupt, so the transcript is the only witness.
 */
export async function readClaudeTranscriptInterrupted(transcriptPath: string, since?: number): Promise<boolean> {
  try {
    return await withTimeout(endedByInterrupt(transcriptPath, since), READ_TIMEOUT_MS);
  } catch {
    return false;
  }
}

async function endedByInterrupt(transcriptPath: string, since?: number): Promise<boolean> {
  const lines = since === undefined ? await readLines(transcriptPath, 'tail', LAST_ENTRY_BYTES) : await readNewLines(transcriptPath, since);
  for (let index = lines.length - 1; index >= 0; index--) {
    let entry: unknown;
    try {
      entry = JSON.parse(lines[index]!);
    } catch {
      continue;
    }
    if (!isRecord(entry) || entry.isSidechain === true || transcriptOnly(entry)) continue;
    if (entry.type === 'assistant') return false;
    if (entry.type !== 'user' || !isRecord(entry.message)) continue;
    const content = entry.message.content;
    const texts =
      typeof content === 'string'
        ? [content]
        : Array.isArray(content)
          ? content.flatMap((block) =>
              isRecord(block) && typeof block.text === 'string' ? [block.text] : isRecord(block) && typeof block.content === 'string' ? [block.content] : [],
            )
          : [];
    return texts.some((text) => text.trimStart().startsWith(INTERRUPT_MARK));
  }
  return false;
}

/**
 * Pulls the prose out of one transcript line, or null if there is none in it.
 *
 * The last assistant entry is frequently a tool call with no prose at all — the agent
 * ran something and then stopped — so the scan has to keep walking back rather than
 * give up on the first assistant entry it meets.
 */
function assistantTextOf(line: string): string | null {
  if (line.trim() === '') return null;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(entry) || entry.type !== 'assistant') return null;
  // A sidechain entry is a subagent talking, not this Session's answer.
  if (entry.isSidechain === true) return null;
  const message = entry.message;
  if (!isRecord(message) || !Array.isArray(message.content)) return null;

  const parts: string[] = [];
  for (const block of message.content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  const joined = parts.join('\n').trim();
  return joined === '' ? null : joined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`transcript read exceeded ${ms}ms`)), ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
