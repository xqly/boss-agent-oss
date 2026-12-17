import { randomBytes } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import {
  ATTACHMENT_CHUNK_BYTES, ATTACHMENT_NAME_BYTES, ATTACHMENT_RETENTION_MS, ATTACHMENTS_PER_MESSAGE,
  imageType, isAttachmentId, validAttachmentChunk, type AttachmentChunk, type AttachmentInfo, type AttachmentResult,
} from '@boss/protocol';

/** An upload that stops arriving is given up after this long. */
export const ATTACHMENT_UPLOAD_IDLE_MS = 60 * 60 * 1000;
/** The file an upload is written to until its last byte arrives. */
const PARTIAL = '.upload';
const PICTURE_EXTENSION = /^\.(png|jpe?g|gif|webp|heic|heif|avif|bmp|tiff?)$/i;

/** A message names a file this Node cannot hand over, or a task that cannot take one. */
export class AttachmentError extends Error {
  constructor(readonly key: string, message: string, readonly params: Record<string, string | number> = {}) { super(message); }
}

interface Upload { id: string; name: string; size: number; received: number; at: number }

/**
 * The files the Operator attaches to messages (ADR-0035): one folder per file, named by
 * its id, holding the file under the name it was given. Kept for a week from arrival.
 */
export class AttachmentStore {
  private readonly uploads = new Map<string, Upload>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(readonly dir: string, private readonly now: () => number = Date.now) {}

  /** Writes one chunk; chunks are taken one at a time, whatever order they arrive in. */
  put(chunk: AttachmentChunk): Promise<AttachmentResult> {
    const run = this.chain.then(() => this.write(chunk)).catch((): AttachmentResult => ({ status: 'error', error: 'unavailable' }));
    this.chain = run;
    return run;
  }

  private async write(chunk: AttachmentChunk): Promise<AttachmentResult> {
    if (!validAttachmentChunk(chunk)) return { status: 'error', error: 'invalid' };
    const data = Buffer.from(chunk.data, 'base64');
    if (data.length > ATTACHMENT_CHUNK_BYTES) return { status: 'error', error: 'invalid' };
    let upload: Upload;
    if (chunk.upload === null) {
      if (chunk.offset !== 0) return { status: 'error', error: 'invalid' };
      const id = `a${randomBytes(8).toString('hex')}`;
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await mkdir(join(this.dir, id), { mode: 0o700 });
      upload = { id, name: storedName(chunk.name), size: chunk.size, received: 0, at: this.now() };
      this.uploads.set(id, upload);
    } else {
      const known = this.uploads.get(chunk.upload);
      if (!known) return { status: 'error', error: 'unknown' };
      // A chunk repeated after a lost answer is answered again, not written twice.
      if (chunk.size === known.size && chunk.offset + data.length === known.received && known.received < known.size) {
        return { status: 'partial', upload: known.id, received: known.received };
      }
      if (chunk.size !== known.size || chunk.offset !== known.received) return { status: 'error', error: 'invalid' };
      upload = known;
    }
    if (upload.received + data.length > upload.size || (data.length === 0 && upload.received < upload.size)) {
      await this.abandon(upload);
      return { status: 'error', error: 'invalid' };
    }
    const file = await open(join(this.dir, upload.id, PARTIAL), upload.received === 0 ? 'w' : 'r+', 0o600);
    try { await file.write(data, 0, data.length, upload.received); } finally { await file.close(); }
    upload.received += data.length;
    upload.at = this.now();
    if (upload.received < upload.size) return { status: 'partial', upload: upload.id, received: upload.received };
    this.uploads.delete(upload.id);
    return { status: 'stored', attachment: await this.finish(upload) };
  }

  private async abandon(upload: Upload): Promise<void> {
    this.uploads.delete(upload.id);
    await rm(join(this.dir, upload.id), { recursive: true, force: true });
  }

  /** A picture's name ends as its kind, so an agent that goes by the name takes it as one. */
  private async finish(upload: Upload): Promise<AttachmentInfo> {
    const folder = join(this.dir, upload.id);
    const picture = imageType(await head(join(folder, PARTIAL)));
    const name = picture ? withExtension(upload.name, picture.extensions) : upload.name;
    const path = join(folder, name);
    await rename(join(folder, PARTIAL), path);
    return { id: upload.id, name, path, size: upload.size, mime: picture?.mime ?? mimeOf(name), image: picture !== null };
  }

  /** The stored files a message names, in its order. One that is gone refuses the message. */
  async resolve(ids: readonly string[]): Promise<AttachmentInfo[]> {
    const gone = () => new AttachmentError('attachments.missing', 'An attached file is no longer on this Node. Attach it again.');
    if (ids.length > ATTACHMENTS_PER_MESSAGE || new Set(ids).size !== ids.length || !ids.every(isAttachmentId)) throw gone();
    return Promise.all(ids.map(async (id) => {
      const folder = join(this.dir, id);
      const names = (await readdir(folder).catch(() => [] as string[])).filter((name) => name !== PARTIAL);
      if (names.length !== 1) throw gone();
      const path = join(folder, names[0]!);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) throw gone();
      const picture = imageType(await head(path));
      return { id, name: names[0]!, path, size: info.size, mime: picture?.mime ?? mimeOf(names[0]!), image: picture !== null };
    }));
  }

  /** Removes the files kept past their week, and uploads that stopped arriving. */
  async sweep(): Promise<number> {
    const now = this.now();
    for (const [id, upload] of this.uploads) if (now - upload.at > ATTACHMENT_UPLOAD_IDLE_MS) this.uploads.delete(id);
    const entries = await readdir(this.dir, { withFileTypes: true }).catch(() => []);
    let removed = 0;
    for (const entry of entries) {
      // Only folders this store made; anything else someone put here is theirs.
      if (!entry.isDirectory() || !isAttachmentId(entry.name) || this.uploads.has(entry.name)) continue;
      const folder = join(this.dir, entry.name);
      const kept = await stat(folder).catch(() => null);
      const partial = await stat(join(folder, PARTIAL)).catch(() => null);
      if (!kept) continue;
      if (now - kept.mtimeMs > ATTACHMENT_RETENTION_MS || (partial && now - partial.mtimeMs > ATTACHMENT_UPLOAD_IDLE_MS)) {
        await rm(folder, { recursive: true, force: true });
        removed++;
      }
    }
    return removed;
  }
}

async function head(path: string): Promise<Buffer> {
  const bytes = Buffer.alloc(16);
  const file = await open(path, 'r');
  try { return bytes.subarray(0, (await file.read(bytes, 0, bytes.length, 0)).bytesRead); } finally { await file.close(); }
}

/** The last part of a name, without control characters or separators, short enough to keep. */
export function storedName(raw: string): string {
  const last = raw.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex -- A name never holds terminal controls.
  const name = last.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').trim();
  return fit(name || 'file');
}

function withExtension(name: string, extensions: readonly string[]): string {
  const ext = extname(name);
  if (extensions.includes(ext.toLowerCase())) return name;
  const stem = PICTURE_EXTENSION.test(ext) ? name.slice(0, -ext.length) : name;
  return fit(`${stem || 'image'}${extensions[0]}`);
}

function fit(name: string): string {
  if (Buffer.byteLength(name) <= ATTACHMENT_NAME_BYTES) return name;
  const ext = extname(name);
  const keep = ext && Buffer.byteLength(ext) <= 16 ? ext : '';
  const chars = Array.from(name.slice(0, name.length - keep.length));
  while (chars.length && Buffer.byteLength(chars.join('') + keep) > ATTACHMENT_NAME_BYTES) chars.pop();
  return chars.join('') + keep;
}

const MIME: Record<string, string> = {
  '.pdf': 'application/pdf', '.json': 'application/json', '.zip': 'application/zip', '.csv': 'text/csv',
  '.txt': 'text/plain', '.md': 'text/markdown', '.log': 'text/plain', '.html': 'text/html', '.svg': 'image/svg+xml',
};
function mimeOf(name: string): string {
  return MIME[extname(name).toLowerCase()] ?? 'application/octet-stream';
}
