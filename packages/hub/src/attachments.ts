import type { IncomingMessage } from 'node:http';
import { ATTACHMENT_BYTES_LIMIT, ATTACHMENT_CHUNK_BYTES, ATTACHMENTS_PER_MESSAGE, isAttachmentId, type AttachmentErrorCode, type AttachmentInfo, type AttachmentResult } from '@boss/protocol';
import type { MessageKey } from '@boss/i18n';
import type { NodeRegistry } from './registry.js';

/** An upload the Hub could not take or pass on, with the words the page shows for it. */
export class AttachmentUploadError extends Error {
  constructor(readonly status: number, readonly code: string, readonly key: MessageKey, readonly params: Record<string, string | number> = {}) { super(code); }
}

const LIMIT = { megabytes: ATTACHMENT_BYTES_LIMIT / 1024 / 1024 };
/** What a Leader took before it announced `attachments.25mib`. */
const OLDER_BYTES_LIMIT = 10 * 1024 * 1024;

/** The largest file this Leader takes: an older one drops a larger one's chunks and answers none. */
export function attachmentLimit(registry: NodeRegistry, node: string): number {
  return registry.supports(node, 'attachments.25mib') ? ATTACHMENT_BYTES_LIMIT : OLDER_BYTES_LIMIT;
}

/** The body of an upload, whole: never more than one attachment may hold. */
export async function readUpload(req: IncomingMessage): Promise<Buffer> {
  const tooLarge = () => new AttachmentUploadError(413, 'too_large', 'attachments.tooLarge', LIMIT);
  if (Number(req.headers['content-length'] ?? 0) > ATTACHMENT_BYTES_LIMIT) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > ATTACHMENT_BYTES_LIMIT) throw tooLarge();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Hands a file to its Node a chunk at a time, each answered before the next goes, and
 * returns what the Node stored (ADR-0035). `allowed` runs after every answer, so a User
 * who loses the Node mid-upload sends it nothing more.
 */
export async function storeAttachment(registry: NodeRegistry, node: string, name: string, body: Buffer, allowed: () => void): Promise<AttachmentInfo> {
  const limit = attachmentLimit(registry, node);
  // One that is offline announces nothing, and the query below says so.
  if (body.length > limit && registry.isOnline(node)) throw new AttachmentUploadError(413, 'too_large', 'attachments.tooLargeForLeader', { megabytes: limit / 1024 / 1024 });
  let upload: string | null = null;
  let offset = 0;
  for (;;) {
    const data = body.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES).toString('base64');
    const { result }: { result: AttachmentResult } = await registry.query(node, { kind: 'attachment', chunk: { upload, name, size: body.length, offset, data } });
    allowed();
    if (result.status === 'stored') return result.attachment;
    if (result.status === 'error') throw refused(result.error);
    // Each answer must move forward, or the upload would never end.
    if (result.received <= offset || result.received > body.length || (upload !== null && result.upload !== upload)) throw refused('invalid');
    upload = result.upload;
    offset = result.received;
  }
}

function refused(error: AttachmentErrorCode): AttachmentUploadError {
  return error === 'too_large' ? new AttachmentUploadError(413, 'too_large', 'attachments.tooLarge', LIMIT) : new AttachmentUploadError(502, `attachment_${error}`, 'attachments.failed');
}

/** The ids a message names, checked: absent or empty for none. */
export function requestAttachments(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || !value.every(isAttachmentId) || new Set(value).size !== value.length) {
    throw new AttachmentUploadError(400, 'bad_request', 'attachments.missing');
  }
  if (value.length > ATTACHMENTS_PER_MESSAGE) throw new AttachmentUploadError(400, 'too_many', 'attachments.tooMany', { count: ATTACHMENTS_PER_MESSAGE });
  return value.length ? value : undefined;
}
