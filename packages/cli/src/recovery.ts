import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RecoveryInspector } from '@boss/daemon';
import { readOnlyTool, verifyInterruptedTool } from './recovery-probes.js';

const READ_LIMIT = 8 * 1024 * 1024;

/** Inspection runs no model and never executes a recorded shell command. */
export const inspectExecution: RecoveryInspector = async (session, turn, tools, transcriptPath) => {
  if (!session.agent_session_id) return { status: 'confirmation', reason: 'delivery_uncertain' };
  const path = transcriptPath ?? await nativeTranscript(session.agent_kind, session.agent_session_id, session.cwd);
  if (!path) return { status: 'missing', reason: 'native_session_missing' };
  const file = await open(path, 'r').catch(() => null);
  if (!file) return { status: 'missing', reason: 'native_session_missing' };
  let raw: string;
  let truncated: boolean;
  try {
    const size = (await file.stat()).size;
    const start = Math.max(0, size - READ_LIMIT); truncated = start > 0;
    const buffer = Buffer.alloc(Math.min(READ_LIMIT, size));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    raw = buffer.toString('utf8', 0, bytesRead);
    if (start > 0) raw = raw.slice(raw.indexOf('\n') + 1);
  } finally { await file.close(); }
  const rows: Record<string, any>[] = [];
  for (const line of raw.split('\n')) {
    try {
      const row = JSON.parse(line);
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      if (row.sessionId && row.sessionId !== session.agent_session_id) return { status: 'missing', reason: 'native_session_mismatch' };
      if (row.type === 'session_meta' && row.payload?.id !== session.agent_session_id) return { status: 'missing', reason: 'native_session_mismatch' };
      if (row.isSidechain === true || row.isMeta === true || row.isCompactSummary === true) continue;
      const at = Date.parse(row.timestamp);
      if (Number.isFinite(at) && at < turn.created_at) continue;
      rows.push(row);
    } catch { /* A partial final native write supplies no completion evidence. */ }
  }
  if (!rows.length) return { status: 'confirmation', reason: 'delivery_uncertain' };
  const matchesPrompt = (text: string) => {
    const normalize = (value: string) => session.agent_kind === 'claude' ? value.replace(/\r\n?/g, '\n').replace(/\t/g, '    ') : value;
    return normalize(text) === normalize(turn.text) || (text.startsWith('The host or execution service restarted during this task.') && normalize(text).endsWith('Original request: ' + normalize(turn.text)));
  };
  let start = -1;
  let end = rows.length;
  for (let at = 0; at < rows.length; at++) {
    const row = rows[at]!;
    const p = row.payload;
    const nativeId = p?.turn_id ?? row.turnId;
    const content = row.type === 'user' ? row.message?.content : null;
    const text = row.type === 'event_msg' && p?.type === 'user_message' ? p.message
      : typeof content === 'string' ? content
      : Array.isArray(content) ? content.filter((part) => part.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n') : null;
    if (typeof text === 'string' && text && !text.startsWith('[Request interrupted by user')) {
      if (turn.source === 'native' && turn.native_turn_id && nativeId === turn.native_turn_id) start = at;
      else if (matchesPrompt(text) && (!turn.native_turn_id || !nativeId || nativeId === turn.native_turn_id)) start = at;
      else if (start >= 0) { end = at; break; }
    } else if (turn.native_turn_id && row.type === 'event_msg' && p?.type === 'task_started') {
      if (nativeId === turn.native_turn_id) start = at;
      else if (start >= 0) { end = at; break; }
    }
  }
  const scoped = start >= 0;
  const nativeCompleted = new Set<string>();
  const nativePending = new Map<string, { name: string; input: Record<string, unknown> }>();
  let result: string | null = null;
  let complete = false;
  const promptSeen = scoped || turn.phase === 'accepted' || turn.native_turn_id !== null;
  for (const row of rows.slice(Math.max(0, start), end)) {
    const p = row.payload;
    if (row.type === 'event_msg' && p) {
      if (turn.native_turn_id && p.turn_id && p.turn_id !== turn.native_turn_id) continue;
      if (p.type === 'task_complete' && typeof p.last_agent_message === 'string' && (scoped || (turn.native_turn_id && p.turn_id === turn.native_turn_id))) { complete = true; result = p.last_agent_message; }
    }
    if (row.type === 'response_item' && p) {
      if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        complete = false;
        if (typeof p.call_id === 'string') {
          let input = p.arguments ?? p.input;
          try { if (typeof input === 'string') input = JSON.parse(input); } catch {}
          nativePending.set(p.call_id, { name: p.name ?? 'unknown', input: input && typeof input === 'object' ? { ...input, command: input.command ?? input.cmd } : { command: input } });
        }
      }
      if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') nativeCompleted.add(p.call_id);
    }
    if (row.message) {
      if (row.type === 'assistant') complete = false;
      const parts = row.message.content;
      if (Array.isArray(parts)) for (const part of parts) {
        if (part.type === 'tool_use') nativePending.set(part.id, { name: part.name, input: part.input ?? {} });
        if (part.type === 'tool_result') nativeCompleted.add(part.tool_use_id);
        if (row.type === 'assistant' && part.type === 'text') result = part.text;
      }
    }
    if (scoped && row.type === 'system' && row.subtype === 'stop_hook_summary' && row.hookLabel === undefined && row.isSidechain !== true
      && Number.isSafeInteger(row.hookCount) && row.hookCount >= 1 && Array.isArray(row.hookErrors)
      && row.hookErrors.every((item: unknown) => typeof item === 'string')
      && (row.hookAdditionalContext === undefined || (Array.isArray(row.hookAdditionalContext) && row.hookAdditionalContext.every((item: unknown) => typeof item === 'string')))
      && typeof row.preventedContinuation === 'boolean') {
      complete = row.preventedContinuation || (!row.hookErrors.length && !row.hookAdditionalContext?.length);
    }
  }
  // Background resources can outlive an authoritatively completed foreground
  // Turn. They must not force that user input to be replayed after a restart.
  if (complete && promptSeen) return { status: 'completed', result };
  if (turn.source === 'native') return { status: 'confirmation', reason: 'native_turn_interrupted' };
  if (end < rows.length) return { status: 'confirmation', reason: 'delivery_uncertain' };
  if (tools.some((tool) => tool.name === 'background_agent' && !tool.completed)) return { status: 'confirmation', reason: 'write_outcome_uncertain' };
  if (!promptSeen) return { status: 'confirmation', reason: 'delivery_uncertain' };

  const pending = new Map(tools.filter((tool) => !tool.completed).map((tool) => [tool.id, tool]));
  for (const [id, tool] of nativePending) {
    if (!tools.some((record) => record.id === id && record.completed)) pending.set(id, { id, ...tool, completed: false });
  }
  const evidence: string[] = [];
  for (const [id, tool] of pending) {
    if (nativeCompleted.has(id) || readOnlyTool(tool.name, tool.input)) continue;
    const verified = await verifyInterruptedTool(session.cwd, turn.created_at, tool.name, tool.input);
    if (!verified) return { status: 'confirmation', reason: 'write_outcome_uncertain' };
    evidence.push(verified);
  }
  // Only the newest 8 MiB are read. When the input itself is among them, so is all that
  // followed it; a long conversation alone is no reason to ask the Boss.
  if (truncated && !scoped && !turn.native_turn_id) return { status: 'confirmation', reason: 'history_incomplete' };
  return { status: 'continue', reason: 'verified_progress', ...(evidence.length ? { evidence } : {}) };
};

async function nativeTranscript(agent: string | null, id: string, cwd: string): Promise<string | null> {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return null;
  if (agent === 'claude') return join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude'), 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
  const root = join(process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'), 'sessions');
  try {
    const paths = await readdir(root, { recursive: true });
    const found = paths.find((path) => path.endsWith('-' + id + '.jsonl'));
    return found ? join(root, found) : null;
  } catch { return null; }
}
