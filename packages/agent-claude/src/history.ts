import { createTranscriptHistoryReader, createTranscriptPullRequestReader, type SessionTranscript, type TranscriptMessage } from '@boss/protocol';

export function createClaudeSessionHistoryReader() {
  return createTranscriptHistoryReader((records, session) => {
    const messages: TranscriptMessage[] = [];
    for (const { value: row, offset } of records) {
      const message = claudeMessage(row, session);
      if (!message) continue;
      const id = typeof row.uuid === 'string' ? row.uuid : `offset:${offset}`;
      messages.push({ id, at: typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN,
        turn_id: typeof row.turnId === 'string' ? row.turnId : '', role: message.role, text: message.text });
    }
    return messages;
  }, (records, session) => {
    let unknown = false;
    for (const { value: row } of records) {
      if (typeof row.sessionId === 'string' && row.sessionId !== session.agentSessionId) { unknown = true; continue; }
      if (row.isSidechain === true || row.isMeta === true || row.isCompactSummary === true) continue;
      if ((row.type === 'user' || row.type === 'assistant') && record(row.message)) {
        if (row.type === 'user' && ranInClaudeCode(textOf(row.message.content))) continue;
        return true;
      }
      if (row.type === 'progress' || (row.type === 'system' && row.subtype === 'api_error')) return true;
      if (!['mode', 'permission-mode', 'system', 'cost-state', 'file-history-snapshot', 'queue-operation', 'last-prompt', 'custom-title', 'summary'].includes(String(row.type))) unknown = true;
    }
    return unknown ? null : false;
  });
}

/**
 * What the conversation shows of one transcript row: the Operator's or the agent's own
 * words. Tool calls and their results, injected context, other conversations' rows,
 * compaction summaries and what was run in Claude Code itself are not part of it.
 */
export function claudeMessage(row: Record<string, unknown>, session: Pick<SessionTranscript, 'agentSessionId'>): { role: 'user' | 'assistant'; text: string } | null {
  if (row.isSidechain === true || row.isMeta === true || row.isCompactSummary === true || (typeof row.sessionId === 'string' && row.sessionId !== session.agentSessionId)) return null;
  if ((row.type !== 'user' && row.type !== 'assistant') || !record(row.message)) return null;
  const text = textOf(row.message.content);
  if (!text.trim() || /^\[Request interrupted by user(?: for tool use)?\]$/.test(text.trim())) return null;
  if (row.type === 'user' && ranInClaudeCode(text)) return null;
  return { role: row.type === 'user' ? 'user' : 'assistant', text };
}

/**
 * The leading tags of the user rows Claude Code writes for what the Operator ran in it
 * without asking the agent: a local command such as `/mcp`, `/model` or `/clear`, its
 * output, and `!` shell input and output. Claude Code tells these rows apart by the
 * same tags. A prompt command such as a skill leads with `<command-message>` instead,
 * and goes to the agent. Research §13.
 */
const RAN_IN_CLAUDE_CODE = ['command-name', 'local-command-stdout', 'local-command-stderr', 'local-command-caveat', 'bash-input', 'bash-stdout', 'bash-stderr'].map((tag) => `<${tag}>`);

function ranInClaudeCode(text: string): boolean {
  return RAN_IN_CLAUDE_CODE.some((tag) => text.startsWith(tag));
}

function textOf(content: unknown): string {
  return typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter((part) => record(part) && part.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n') : '';
}

/**
 * The pull requests a Claude conversation names (ADR-0030): links in what was said, and
 * the `pr-link` rows Claude Code writes when a command links the session to a pull
 * request, as `gh pr create` does.
 */
export function createClaudePullRequestReader() {
  return createTranscriptPullRequestReader({
    extract(row, session) {
      if (row.type === 'pr-link') {
        if (typeof row.sessionId === 'string' && row.sessionId !== session.agentSessionId) return [];
        return typeof row.prUrl === 'string' ? [row.prUrl] : [];
      }
      const message = claudeMessage(row, session);
      return message ? [message.text] : [];
    },
  });
}

function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
