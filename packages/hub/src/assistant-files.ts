import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ATTACHMENT_BYTES_LIMIT } from '@boss/protocol';
import type { AssistantFileRow, HubStore } from './store.js';

/**
 * Files the Operator sends their Secretary on the page (ADR-0038). HQ keeps each for
 * seven days, under the HQ home's `assistant-files/<id>/<name>`, readable by HQ's account
 * alone, so a card can hand it to the Leader of the intern it is for: at a step's Start
 * or a follow-up's Send, not before, since until then nobody knows which Leader that is.
 */

export const ASSISTANT_FILE_KEEP_MS = 7 * 24 * 60 * 60_000;
/** What one User may keep on HQ at once, so a small box is never filled. */
export const ASSISTANT_FILES_PER_USER = 200 * 1024 * 1024;

export class AssistantFileError extends Error {
  constructor(readonly status: number, readonly code: string, readonly key: string, readonly params: Record<string, string | number> = {}) {
    super(code);
  }
}

export class AssistantFiles {
  constructor(private readonly root: string | null, private readonly store: HubStore) {}

  get available(): boolean {
    return this.root !== null;
  }

  async save(ownerId: string, rawName: string, bytes: Buffer, now = Date.now()): Promise<AssistantFileRow> {
    if (!this.root) throw new AssistantFileError(503, 'files_unavailable', 'attachments.failed');
    // eslint-disable-next-line no-control-regex -- A file name carries no control characters.
    const name = basename(rawName.replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
    if (!name || name === '.' || name === '..') throw new AssistantFileError(400, 'bad_request', 'attachments.failed');
    if (bytes.length > ATTACHMENT_BYTES_LIMIT) throw new AssistantFileError(413, 'too_large', 'attachments.tooLarge', { megabytes: ATTACHMENT_BYTES_LIMIT / 1024 / 1024 });
    if (this.store.assistantFileBytes(ownerId) + bytes.length > ASSISTANT_FILES_PER_USER) throw new AssistantFileError(409, 'files_full', 'web.assistant.filesFull');
    const id = `f_${randomBytes(12).toString('base64url')}`;
    const folder = join(this.root, id);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, name), bytes, { mode: 0o600 });
    const picture = pictureType(bytes);
    const row: AssistantFileRow = {
      id, owner_id: ownerId, name, size: bytes.length,
      mime: picture ?? (looksLikeText(bytes) ? 'text/plain; charset=utf-8' : 'application/octet-stream'), image: picture ? 1 : 0, created_at: now,
    };
    this.store.addAssistantFile(row);
    return row;
  }

  /** One of a User's files with its bytes; null when it is not theirs or is gone. */
  async read(ownerId: string, id: string): Promise<{ row: AssistantFileRow; bytes: Buffer } | null> {
    const row = this.store.assistantFile(ownerId, id);
    if (!row || !this.root) return null;
    const bytes = await readFile(join(this.root, row.id, row.name)).catch(() => null);
    return bytes ? { row, bytes } : null;
  }

  /** Removes files kept past seven days, and folders no row names. */
  async sweep(now = Date.now()): Promise<number> {
    if (!this.root) return 0;
    let removed = 0;
    for (const row of this.store.assistantFilesBefore(now - ASSISTANT_FILE_KEEP_MS)) {
      await rm(join(this.root, row.id), { recursive: true, force: true });
      this.store.removeAssistantFile(row.id);
      removed++;
    }
    const known = this.store.allAssistantFileIds();
    for (const entry of await readdir(this.root).catch(() => [] as string[])) {
      if (/^f_[A-Za-z0-9_-]+$/.test(entry) && !known.has(entry)) await rm(join(this.root, entry), { recursive: true, force: true });
    }
    return removed;
  }
}

function pictureType(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

function looksLikeText(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head.length === bytes.length ? head : head.subarray(0, Math.max(0, head.length - 4)));
    return true;
  } catch {
    return false;
  }
}
