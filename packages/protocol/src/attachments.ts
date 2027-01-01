/**
 * Files the Operator attaches to a message (ADR-0035). The bytes live only on the Node
 * that runs the agent; a message names them by id, and the agent is handed each one
 * where the Node keeps it.
 */

/**
 * The largest file one attachment may be: as large as the file API reads back
 * (`FILE_BYTES_LIMIT`), so a file that was sent can be opened and downloaded.
 */
export const ATTACHMENT_BYTES_LIMIT = 25 * 1024 * 1024;
/** How many files one message may carry. */
export const ATTACHMENTS_PER_MESSAGE = 10;
/** How long a Node keeps an attached file, from when it arrived. */
export const ATTACHMENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Bytes per upload chunk. As base64 it stays far below the Hub's 4 MiB frame. */
export const ATTACHMENT_CHUNK_BYTES = 1024 * 1024;
/** The longest name, in UTF-8 bytes, a Node gives a stored file. */
export const ATTACHMENT_NAME_BYTES = 200;

const ATTACHMENT_ID = /^a[0-9a-f]{16}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function isAttachmentId(value: unknown): value is string {
  return typeof value === 'string' && ATTACHMENT_ID.test(value);
}

/** One stored file, as the Node describes it. */
export interface AttachmentInfo {
  id: string;
  /** The name the Node stored it under, from the name it was given. */
  name: string;
  /** Where it is on the Node: the path the agent is handed. */
  path: string;
  size: number;
  mime: string;
  /** A PNG, JPEG, GIF or WebP, which agents take as a picture rather than a file to read. */
  image: boolean;
}

/**
 * One piece of an upload. The first names no upload and starts one; the Node answers
 * with the id the rest must carry, each at the offset it has received up to.
 */
export interface AttachmentChunk {
  upload: string | null;
  name: string;
  size: number;
  offset: number;
  /** Base64, at most `ATTACHMENT_CHUNK_BYTES` once decoded. */
  data: string;
}

export type AttachmentErrorCode = 'invalid' | 'too_large' | 'unknown' | 'unavailable';
export type AttachmentResult =
  | { status: 'partial'; upload: string; received: number }
  | { status: 'stored'; attachment: AttachmentInfo }
  | { status: 'error'; error: AttachmentErrorCode };

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const size = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= ATTACHMENT_BYTES_LIMIT;
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0');

export function validAttachmentChunk(value: unknown): value is AttachmentChunk {
  if (!isRecord(value)) return false;
  return (value.upload === null || isAttachmentId(value.upload)) && text(value.name, 1024)
    && size(value.size) && size(value.offset) && (value.offset as number) <= (value.size as number)
    && typeof value.data === 'string' && value.data.length <= 4 * Math.ceil(ATTACHMENT_CHUNK_BYTES / 3) && BASE64.test(value.data);
}

export function validAttachmentInfo(value: unknown): value is AttachmentInfo {
  return isRecord(value) && isAttachmentId(value.id) && text(value.name, 1024) && text(value.path, 4096)
    && size(value.size) && text(value.mime, 200) && typeof value.image === 'boolean';
}

export function validAttachmentResult(value: unknown): value is AttachmentResult {
  if (!isRecord(value)) return false;
  if (value.status === 'partial') return isAttachmentId(value.upload) && size(value.received);
  if (value.status === 'stored') return validAttachmentInfo(value.attachment);
  return value.status === 'error' && ['invalid', 'too_large', 'unknown', 'unavailable'].includes(value.error as string);
}

/** What a picture's first bytes say it is, for the four kinds agents take as pictures. */
export function imageType(head: Uint8Array): { mime: string; extensions: readonly string[] } | null {
  const at = (offset: number, ...bytes: number[]) => bytes.every((byte, index) => head[offset + index] === byte);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { mime: 'image/png', extensions: ['.png'] };
  if (at(0, 0xff, 0xd8, 0xff)) return { mime: 'image/jpeg', extensions: ['.jpg', '.jpeg'] };
  if (at(0, 0x47, 0x49, 0x46, 0x38) && (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61) return { mime: 'image/gif', extensions: ['.gif'] };
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return { mime: 'image/webp', extensions: ['.webp'] };
  return null;
}

/**
 * A message as an agent reads it with files it opens itself: the Operator's words, then
 * one line naming each file. The agent reads these words, so they stay English (ADR-0009).
 */
export function withAttachedFiles(text: string, files: ReadonlyArray<Pick<AttachmentInfo, 'path'>>): string {
  if (files.length === 0) return text;
  const lines = files.map((file) => `Attached file: ${file.path}`).join('\n');
  return text.trim() ? `${text}\n\n${lines}` : lines;
}
