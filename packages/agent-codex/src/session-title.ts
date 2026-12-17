import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

/**
 * Codex's terminal UI records its native names here, independently of Stop hooks.
 * Never write the agent's files or launch an app-server just to recover a name.
 * Cache one scan per file version, shared by all Sessions on this Node.
 */
export function createCodexSessionTitleReader(
  home = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'),
  onError?: (error: unknown) => void,
) {
  const path = join(home, 'session_index.jsonl');
  let fingerprint: string | null = null;
  let titles = new Map<string, string>();
  let scanning: Promise<void> | null = null;

  async function scan(): Promise<void> {
    const info = await stat(path);
    const next = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    if (next === fingerprint) return;
    const input = createReadStream(path, { encoding: 'utf8', signal: AbortSignal.timeout(2_000) });
    const lines = createInterface({ input, crlfDelay: Infinity });
    const found = new Map<string, string>();
    try {
      for await (const line of lines) {
        let row: { id?: unknown; thread_name?: unknown };
        try { row = JSON.parse(line); } catch { continue; }
        if (!row || typeof row.id !== 'string' || typeof row.thread_name !== 'string' || !row.thread_name.trim()) continue;
        // The index is append-only: the last non-empty name for an id wins.
        found.set(row.id, row.thread_name);
      }
      titles = found;
      fingerprint = next;
    } finally {
      lines.close();
      input.destroy();
    }
  }

  return async (sessionId: string): Promise<string | null> => {
    try {
      scanning ??= scan().catch((error: unknown) => { onError?.(error); }).finally(() => { scanning = null; });
      await scanning;
    } catch {
      // A missing file, a concurrent rewrite or a newer format loses no known name.
    }
    return titles.get(sessionId) ?? null;
  };
}
