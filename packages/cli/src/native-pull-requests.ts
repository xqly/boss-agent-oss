import { createClaudePullRequestReader } from '@boss/agent-claude';
import { createCodexPullRequestReader } from '@boss/agent-codex';
import type { SessionPullRequestReader } from '@boss/protocol';
import { nativeTranscriptPath } from './native-history.js';

/** The pull requests a registered conversation names, from its agent's own record (ADR-0030). */
export function createNativePullRequestReader(env: NodeJS.ProcessEnv = process.env): SessionPullRequestReader {
  const claude = createClaudePullRequestReader();
  const codex = createCodexPullRequestReader();
  return async (session) => {
    // Older hooks omitted agent identity; the trusted files they registered are Claude's.
    if (session.agent == null && session.transcriptPath) return claude(session);
    if (session.agent !== 'claude' && session.agent !== 'codex') return null;
    const transcriptPath = await nativeTranscriptPath(session, env);
    if (transcriptPath === 'missing') return [];
    if (transcriptPath === null) return null;
    return (session.agent === 'claude' ? claude : codex)({ ...session, transcriptPath });
  };
}
