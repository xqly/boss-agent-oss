import { open } from 'node:fs/promises';
import { TRANSCRIPT_READ_BYTES, type SessionTranscript } from './transcript.js';

/**
 * The GitHub pull requests a Session's conversation names (ADR-0030): full links on
 * github.com in what the Operator and the agent said, and the links an agent recorded
 * itself. Their title and state come from the Node's own `gh` login.
 */

/** Where a pull request stands; `unavailable` when it does not exist or cannot be seen. */
export type PullRequestState = 'open' | 'draft' | 'merged' | 'closed' | 'unavailable';
export const PULL_REQUEST_STATES: readonly PullRequestState[] = ['open', 'draft', 'merged', 'closed', 'unavailable'];

/** Why no state could be read: `gh` is not installed, not logged in, or anything else failed. */
export type PullRequestLookupError = 'gh_missing' | 'gh_auth' | 'gh_failed';
export const PULL_REQUEST_LOOKUP_ERRORS: readonly PullRequestLookupError[] = ['gh_missing', 'gh_auth', 'gh_failed'];

export interface PullRequestRef {
  /** `owner/repo` on github.com: GitHub's own spelling once looked up, else as first written. */
  repository: string;
  number: number;
  /** Absent until GitHub has answered for it. */
  title?: string;
  state?: PullRequestState;
}

/** A safety bound; the conversations measured for ADR-0030 named at most eight. */
export const PULL_REQUESTS_MAX = 50;
export const PULL_REQUEST_TITLE_MAX = 300;

/** GitHub's own limits: owners are letters, digits and single inner hyphens; repositories also take `.` and `_`. */
export const PULL_REQUEST_REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const PULL_REQUEST_LINK = /(?<![\w.@/-])(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})\/pull\/([1-9]\d{0,9})(?![\w-])/gi;

/** One pull request, whatever spelling, scheme or suffix (`/files`, `#discussion…`) its link had. */
export function pullRequestKey(ref: Pick<PullRequestRef, 'repository' | 'number'>): string {
  return `${ref.repository.toLowerCase()}#${ref.number}`;
}

/** Every full pull request link in some text, first appearance first. Numbers alone (`#12`) are not links. */
export function pullRequestsIn(text: string): PullRequestRef[] {
  const found = new Map<string, PullRequestRef>();
  for (const match of text.matchAll(PULL_REQUEST_LINK)) {
    const number = Number(match[3]);
    const repository = `${match[1]}/${match[2]}`;
    if (!Number.isSafeInteger(number) || number > 2 ** 31 - 1 || !PULL_REQUEST_REPOSITORY.test(repository)) continue;
    const ref = { repository, number };
    if (!found.has(pullRequestKey(ref))) found.set(pullRequestKey(ref), ref);
  }
  return [...found.values()];
}

export interface TranscriptPullRequestAdapter {
  /**
   * What the conversation shows of one record (the Operator's and the agent's words)
   * and any pull request link the agent recorded in it. Null when the record shows
   * that the file is another conversation's, which then names nothing.
   */
  extract(record: Record<string, unknown>, session: SessionTranscript): readonly string[] | null;
  /** Records to read although no GitHub link is in them, such as the one naming the file's conversation. */
  inspect?(line: string): boolean;
}

/** Null when nothing can be said: no known file, or it could not be read. */
export type SessionPullRequestReader = (session: SessionTranscript) => Promise<PullRequestRef[] | null>;

/**
 * Titles and states for these pull requests, in the same order, and why any could not
 * be read. `refresh` reads again those read over a minute ago, as when a task is opened.
 */
export type PullRequestLookup = (refs: readonly PullRequestRef[], options: { refresh: boolean }) =>
  Promise<{ pull_requests: PullRequestRef[]; error: PullRequestLookupError | null }>;

interface ScanState { ino: number; offset: number; foreign: boolean; found: Map<string, PullRequestRef> }
const SCANS_KEPT = 64;
const MENTIONS_GITHUB = /github\.com/i;

/**
 * Reads the whole native record once, in bounded chunks, then only what was appended:
 * every pull request a conversation ever named stays listed, however long it grows.
 */
export function createTranscriptPullRequestReader(adapter: TranscriptPullRequestAdapter): SessionPullRequestReader {
  const scans = new Map<string, ScanState>();
  const pending = new Map<string, Promise<PullRequestRef[] | null>>();
  return (session) => {
    const path = session.transcriptPath;
    if (!path) return Promise.resolve(null);
    const key = JSON.stringify([session.agentSessionId, path]);
    const running = pending.get(key);
    if (running) return running;
    const read = (async (): Promise<PullRequestRef[] | null> => {
      const file = await open(path, 'r');
      try {
        const info = await file.stat();
        if (!info.isFile()) return null;
        let scan = scans.get(key);
        // A replaced or shortened file is another record: read it from the start.
        if (!scan || scan.ino !== info.ino || info.size < scan.offset) scan = { ino: info.ino, offset: 0, foreign: false, found: new Map() };
        scans.delete(key);
        scans.set(key, scan);
        if (scans.size > SCANS_KEPT) scans.delete(scans.keys().next().value!);
        const take = (text: string): void => {
          if (scan!.foreign || (!MENTIONS_GITHUB.test(text) && !adapter.inspect?.(text))) return;
          let value: unknown;
          try { value = JSON.parse(text); } catch { return; /* A line still being written, or the rest of one too long to keep. */ }
          if (!value || typeof value !== 'object' || Array.isArray(value)) return;
          const said = adapter.extract(value as Record<string, unknown>, session);
          if (said === null) { scan!.foreign = true; scan!.found.clear(); return; }
          for (const part of said) {
            for (const ref of pullRequestsIn(part)) {
              if (scan!.found.size >= PULL_REQUESTS_MAX) return;
              if (!scan!.found.has(pullRequestKey(ref))) scan!.found.set(pullRequestKey(ref), ref);
            }
          }
        };
        const buffer = Buffer.alloc(Math.min(TRANSCRIPT_READ_BYTES, Math.max(1, info.size - scan.offset)));
        while (!scan.foreign && scan.offset < info.size) {
          const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, info.size - scan.offset), scan.offset);
          if (bytesRead === 0) break;
          let start = 0;
          for (let newline = buffer.indexOf(10, start); newline >= 0 && newline < bytesRead; newline = buffer.indexOf(10, start)) {
            take(buffer.toString('utf8', start, newline));
            start = newline + 1;
          }
          const atEnd = scan.offset + bytesRead >= info.size;
          if (start === 0 && !atEnd) {
            // One line longer than a whole read cannot be conversation text: pass over it.
            scan.offset += bytesRead;
            continue;
          }
          // The last line may still be being written: look at it, but read it again next time.
          if (atEnd && start < bytesRead) take(buffer.toString('utf8', start, bytesRead));
          scan.offset += start;
          if (atEnd) break;
        }
        return [...scan.found.values()].map((ref) => ({ ...ref }));
      } finally { await file.close(); }
    })().catch((error) => (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null).finally(() => { pending.delete(key); });
    pending.set(key, read);
    return read;
  };
}
