import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createClaudeSessionHistoryReader } from '@boss/agent-claude';
import { createCodexSessionHistoryReader } from '@boss/agent-codex';
import type { SessionHistoryReader, SessionTranscript, TranscriptHistory } from '@boss/protocol';

/** Only trusted, registered identities are resolved; a missing source is not an I/O failure. */
export function createNativeHistoryReader(env: NodeJS.ProcessEnv = process.env): SessionHistoryReader {
  const claude = createClaudeSessionHistoryReader();
  const codex = createCodexSessionHistoryReader();
  const missing = (): TranscriptHistory => ({ messages: [], truncated: false, status: 'missing' });
  return async (session) => {
    // Older hooks omitted agent identity. Preserve their trusted-file text enrichment,
    // but an empty result without a known agent must never authorize automatic cleanup.
    if (session.agent == null && session.transcriptPath) {
      const history = await claude(session);
      return history ? { ...history, status: 'unavailable' } : null;
    }
    if (session.agent !== 'claude' && session.agent !== 'codex') return null;
    const transcriptPath = await nativeTranscriptPath(session, env);
    if (transcriptPath === 'missing') return missing();
    if (transcriptPath === null) return null;
    return (session.agent === 'claude' ? claude : codex)({ ...session, transcriptPath });
  };
}

/**
 * Where a registered Claude or Codex conversation's own record is: its saved path, else
 * where that agent keeps it. `missing` when the agent has none; null when it cannot be known.
 */
export async function nativeTranscriptPath(session: SessionTranscript, env: NodeJS.ProcessEnv = process.env): Promise<string | 'missing' | null> {
  if (session.transcriptPath) return session.transcriptPath;
  if (!/^[a-zA-Z0-9_-]+$/.test(session.agentSessionId)) return null;
  if (session.agent === 'claude') {
    if (!session.cwd) return null;
    return join(env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude'), 'projects',
      session.cwd.replace(/[^a-zA-Z0-9]/g, '-'), session.agentSessionId + '.jsonl');
  }
  if (session.agent !== 'codex') return null;
  const root = join(env.CODEX_HOME?.trim() || join(homedir(), '.codex'), 'sessions');
  try {
    const paths = await readdir(root, { recursive: true });
    const found = paths.find((path) => path.endsWith('-' + session.agentSessionId + '.jsonl'));
    return found ? join(root, found) : 'missing';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : null;
  }
}
