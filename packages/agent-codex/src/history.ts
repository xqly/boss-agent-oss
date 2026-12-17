import { createTranscriptHistoryReader, createTranscriptPullRequestReader, type TranscriptMessage } from '@boss/protocol';

/** Both native item records and older response records occur in saved rollouts. */
export function createCodexSessionHistoryReader() {
  return createTranscriptHistoryReader((records, session) => {
    const messages = new Map<string, TranscriptMessage>();
    const users: TranscriptMessage[] = [];
    const nativeUsers: TranscriptMessage[] = [];
    let turnId = '';
    for (const { value: row, offset } of records) {
      const owner = codexRolloutOwner(row);
      if (owner !== null && owner !== session.agentSessionId) return [];
      const payload = row.payload;
      if (!record(payload)) continue;
      if (typeof payload.turn_id === 'string') turnId = payload.turn_id;
      const said = codexMessage(row);
      if (!said) continue;
      const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
      const id = said.id ?? `offset:${offset}`;
      if (said.native) {
        const message: TranscriptMessage = { id, at, turn_id: turnId, role: said.role, text: said.text };
        if (said.role === 'user') nativeUsers.push(message);
        else messages.set(id, message);
      } else {
        if (!said.text) continue;
        const ownTurn = said.turn_id ?? turnId;
        if (said.role === 'user') {
          users.push({ id, at, turn_id: ownTurn, role: 'user', text: said.text });
        } else if (!messages.has(id)) messages.set(id, { id, at, turn_id: ownTurn, role: 'assistant', text: said.text });
      }
    }
    // A submitted prompt has different ids in model input and native UI records.
    // Keep both identities so a later append or a moving read window cannot duplicate it.
    const paired = new Set<TranscriptMessage>();
    for (const message of nativeUsers) {
      const original = users.find((user) => !paired.has(user) && user.text === message.text && (!user.turn_id || user.turn_id === message.turn_id));
      if (original) { paired.add(original); message.aliases = [original.id]; }
      messages.set(message.id, message);
    }
    for (const message of users) if (!paired.has(message)) messages.set(message.id, message);
    return [...messages.values()].sort((a, b) => a.at - b.at);
  }, (records, session) => {
    let work = false;
    let unknown = false;
    for (const { value: row } of records) {
      const payload = row.payload;
      if (!record(payload)) { unknown = true; continue; }
      if (row.type === 'session_meta' && payload.id !== session.agentSessionId) return null;
      if (row.type === 'event_msg' && ['user_message', 'agent_message', 'item_completed', 'task_started', 'task_complete',
        'exec_command_begin', 'exec_command_end', 'turn_aborted', 'error'].includes(String(payload.type))) work = true;
      if (row.type === 'response_item' && ['function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output'].includes(String(payload.type))) work = true;
      if (row.type === 'response_item' && payload.type === 'message') {
        const meta = record(payload.internal_chat_message_metadata_passthrough) ? payload.internal_chat_message_metadata_passthrough : null;
        const kinds = Array.isArray(meta?.content_item_kinds) ? meta.content_item_kinds : null;
        if (payload.role === 'assistant' || (payload.role === 'user' && (!kinds || kinds.some((kind) => typeof kind === 'string' && kind.startsWith('user.'))))) work = true;
      }
      if (!['session_meta', 'turn_context', 'response_item', 'event_msg', 'compacted'].includes(String(row.type))) unknown = true;
    }
    return work ? true : unknown ? null : false;
  });
}

/** The conversation a rollout file belongs to, from its `session_meta` record; null for any other record. */
export function codexRolloutOwner(row: Record<string, unknown>): string | null {
  return row.type === 'session_meta' && record(row.payload) && typeof row.payload.id === 'string' ? row.payload.id : null;
}

/**
 * What the conversation shows of one rollout record: the Operator's or the agent's own
 * words, from the native item (`native`) or the model-input copy of the same message.
 * Tool calls, their output and harness instructions are not part of it.
 */
export function codexMessage(row: Record<string, unknown>): { native: boolean; role: 'user' | 'assistant'; text: string; id: string | null; turn_id: string | null } | null {
  const payload = row.payload;
  if (!record(payload)) return null;
  if (row.type === 'event_msg' && payload.type === 'item_completed' && record(payload.item)) {
    const item = payload.item;
    const role = item.type === 'UserMessage' ? 'user' : item.type === 'AgentMessage' ? 'assistant' : null;
    if (!role) return null;
    return { native: true, role, text: contentText(item.content), id: typeof item.id === 'string' ? item.id : null, turn_id: null };
  }
  if (row.type === 'response_item' && payload.type === 'message' && (payload.role === 'user' || payload.role === 'assistant')) {
    const meta = record(payload.internal_chat_message_metadata_passthrough) ? payload.internal_chat_message_metadata_passthrough : null;
    // Harness instructions share the user role but are not Operator messages.
    const kinds = Array.isArray(meta?.content_item_kinds) ? meta.content_item_kinds : null;
    const content = Array.isArray(payload.content) ? payload.content.filter((_part, index) => payload.role !== 'user' || !kinds || (typeof kinds[index] === 'string' && kinds[index].startsWith('user.'))) : [];
    return { native: false, role: payload.role, text: contentText(content), id: typeof payload.id === 'string' ? payload.id : null,
      turn_id: typeof meta?.turn_id === 'string' ? meta.turn_id : null };
  }
  return null;
}

/** The pull requests a Codex conversation names (ADR-0030): links in what the Operator and the agent said. */
export function createCodexPullRequestReader() {
  return createTranscriptPullRequestReader({
    extract(row, session) {
      const owner = codexRolloutOwner(row);
      if (owner !== null) return owner === session.agentSessionId ? [] : null;
      const said = codexMessage(row);
      return said?.text ? [said.text] : [];
    },
    inspect: (line) => line.includes('"session_meta"'),
  });
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content.filter((part) => record(part) && ['text', 'Text', 'input_text', 'output_text'].includes(String(part.type)) && typeof part.text === 'string').map((part) => (part as { text: string }).text).join('\n');
}
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
