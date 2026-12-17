import { open } from 'node:fs/promises';

/** Agent-owned files are read only for Sessions already registered by trusted hooks. */
export interface SessionTranscript {
  agent: string | null;
  agentSessionId: string;
  transcriptPath: string | null;
  /** Registered working directory, used by the composer to locate older native records. */
  cwd?: string;
}

export interface TranscriptMessage {
  id: string;
  /** Other native record representations of this same message. */
  aliases?: string[];
  at: number;
  turn_id: string;
  role: 'user' | 'assistant';
  text: string;
}

export interface TranscriptHistory {
  messages: TranscriptMessage[];
  truncated: boolean;
  /** Missing is a verified ENOENT; null readers and incomplete reads prove nothing. */
  status?: 'complete' | 'missing' | 'unavailable';
  /** Native work can contain tools or attachments without any displayable text. */
  has_work?: boolean;
}

export type SessionHistoryReader = (session: SessionTranscript) => Promise<TranscriptHistory | null>;
export interface TranscriptRecord { offset: number; value: Record<string, unknown> }

/** Bound disk reads independently of the much smaller messages kept for display. */
export const TRANSCRIPT_READ_BYTES = 8 * 1024 * 1024;
export const TRANSCRIPT_MESSAGE_BYTES = 2 * 1024 * 1024;
export const TRANSCRIPT_MESSAGE_LIMIT = 2_000;

/** Shared file mechanics; only the supplied adapter understands the records. */
export function createTranscriptHistoryReader(
  parse: (records: readonly TranscriptRecord[], session: SessionTranscript) => TranscriptMessage[],
  inspectWork?: (records: readonly TranscriptRecord[], session: SessionTranscript) => boolean | null,
): SessionHistoryReader {
  // Cache display text, never raw tool results. Concurrent polls share the same read.
  const cache = new Map<string, { fingerprint: string; result: TranscriptHistory }>();
  const pending = new Map<string, Promise<TranscriptHistory | null>>();
  return (session) => {
    if (!session.transcriptPath) return Promise.resolve(null);
    const key = JSON.stringify([session.agentSessionId, session.transcriptPath]);
    const running = pending.get(key);
    if (running) return running;
    const read = (async (): Promise<TranscriptHistory | null> => {
      const file = await open(session.transcriptPath!, 'r');
      try {
        const info = await file.stat();
        if (!info.isFile()) return null;
        const fingerprint = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
        const saved = cache.get(key);
        if (saved?.fingerprint === fingerprint) return saved.result;
        const start = Math.max(0, info.size - TRANSCRIPT_READ_BYTES);
        const buffer = Buffer.alloc(Math.min(info.size, TRANSCRIPT_READ_BYTES));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
        const records: TranscriptRecord[] = [];
        let incomplete = false;
        let offset = start > 0 ? buffer.indexOf(10) + 1 : 0;
        if (start > 0 && offset === 0) offset = bytesRead;
        while (offset < bytesRead) {
          const newline = buffer.indexOf(10, offset);
          const end = newline < 0 || newline > bytesRead ? bytesRead : newline;
          try {
            const value: unknown = JSON.parse(buffer.toString('utf8', offset, end));
            if (value && typeof value === 'object' && !Array.isArray(value)) records.push({ offset: start + offset, value: value as Record<string, unknown> });
            else incomplete = true;
          } catch { incomplete = true; /* Keep other messages, but do not infer emptiness. */ }
          offset = end + 1;
        }
        const parsed = parse(records, session).filter((message) => message.id && Number.isFinite(message.at) && message.at >= 0 && message.text.trim());
        const messages = [...new Map(parsed.map((message) => [message.id, message])).values()].sort((a, b) => a.at - b.at);
        let bytes = 0;
        let first = messages.length;
        while (first > 0 && messages.length - first < TRANSCRIPT_MESSAGE_LIMIT) {
          const size = Buffer.byteLength(JSON.stringify(messages[first - 1]));
          if (bytes + size > TRANSCRIPT_MESSAGE_BYTES) break;
          bytes += size;
          first--;
        }
        const work = inspectWork?.(records, session);
        const result: TranscriptHistory = { messages: messages.slice(first), truncated: start > 0 || first > 0,
          ...(work != null ? { has_work: work } : {}),
          ...(incomplete || work === null ? { status: 'unavailable' as const } : {}) };
        cache.delete(key);
        cache.set(key, { fingerprint, result });
        if (cache.size > 8) cache.delete(cache.keys().next().value!);
        return result;
      } finally { await file.close(); }
    })().catch((error) => (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { messages: [], truncated: false, status: 'missing' as const } : null).finally(() => { pending.delete(key); });
    pending.set(key, read);
    return read;
  };
}
