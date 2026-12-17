import { command } from './control.js';
import { newRequestId } from './ids.js';
import type { UpstreamSideLink } from './link.js';

export const FILE_BYTES_LIMIT = 25 * 1024 * 1024;
export const TEXT_PREVIEW_LIMIT = 1024 * 1024;
export const FILE_CHUNK_LIMIT = 256 * 1024;
export const FILE_LIST_LIMIT = 500;

export type FileErrorCode = 'invalid' | 'unavailable' | 'changed' | 'too_large' | 'unsupported' | 'offline' | 'forbidden';
export class FileAccessError extends Error {
  constructor(readonly code: FileErrorCode) { super(`File access: ${code}`); }
}
export interface FileInfo {
  path: string;
  name: string;
  size: number;
  modified_at: number;
  revision: string;
  kind: 'text' | 'image' | 'audio' | 'binary';
  mime: string;
  language: string | null;
}
export interface FileListing {
  path: string;
  parent: string | null;
  entries: Array<{ name: string; path: string; kind: 'directory' | 'file'; size: number | null }>;
  truncated: boolean;
}
export interface FilePreview { file: FileInfo; text: string | null; truncated: boolean }
export type FileOperation =
  | { op: 'list'; path: string | null }
  | { op: 'stat'; path: string }
  | { op: 'read'; path: string; revision: string; offset: number; length: number };
export type FileResult =
  | ({ op: 'list' } & FileListing)
  | { op: 'stat'; file: FileInfo }
  | { op: 'read'; revision: string; offset: number; bytes: number; data: string }
  | { op: 'error'; error: FileErrorCode };
export type FileRequester = (operation: FileOperation, signal?: AbortSignal) => Promise<FileResult>;
/** The composition layer supplies routing and authorization; readers know only a target. */
export interface FileAccess {
  publicUrl?: string | null;
  nodes(): Promise<Array<{ name: string; online: boolean }>>;
  request(node: string | null, operation: FileOperation, signal?: AbortSignal): Promise<FileResult>;
}

export function validFileOperation(value: unknown): value is FileOperation {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const path = typeof v.path === 'string' && v.path.length > 0 && v.path.length <= 16384 && !v.path.includes('\0');
  if (v.op === 'list') return v.path === null || path;
  if (v.op === 'stat') return path;
  return v.op === 'read' && path && typeof v.revision === 'string' && v.revision.length <= 256
    && Number.isSafeInteger(v.offset) && Number(v.offset) >= 0
    && Number.isSafeInteger(v.length) && Number(v.length) > 0 && Number(v.length) <= FILE_CHUNK_LIMIT;
}

export function validFileResult(value: unknown): value is FileResult {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, any>;
  if (v.op === 'error') return ['invalid', 'unavailable', 'changed', 'too_large', 'unsupported', 'offline', 'forbidden'].includes(v.error);
  if (v.op === 'list') return typeof v.path === 'string' && (v.parent === null || typeof v.parent === 'string')
    && typeof v.truncated === 'boolean' && Array.isArray(v.entries) && v.entries.length <= FILE_LIST_LIMIT
    && v.entries.every((e: any) => e && typeof e.name === 'string' && typeof e.path === 'string'
      && ['directory', 'file'].includes(e.kind) && (e.size === null || Number.isSafeInteger(e.size) && e.size >= 0));
  if (v.op === 'stat') { const f = v.file; return !!f && ['path', 'name', 'revision', 'mime'].every((k) => typeof f[k] === 'string')
    && Number.isSafeInteger(f.size) && f.size >= 0 && Number.isFinite(f.modified_at)
    && ['text', 'image', 'audio', 'binary'].includes(f.kind) && (f.language === null || typeof f.language === 'string'); }
  return v.op === 'read' && typeof v.revision === 'string' && Number.isSafeInteger(v.offset) && v.offset >= 0
    && Number.isSafeInteger(v.bytes) && v.bytes >= 0 && v.bytes <= FILE_CHUNK_LIMIT && typeof v.data === 'string'
    && v.data.length === 4 * Math.ceil(v.bytes / 3) && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(v.data);
}

/** Correlated, ephemeral reads on an existing link; never subscribe to a history feed. */
export function fileRequester(link: UpstreamSideLink): FileRequester {
  return (operation, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    if (link.closed) return reject(new FileAccessError('offline'));
    const id = newRequestId();
    const done = (error: unknown, result?: FileResult) => { clearTimeout(timer); off(); closed(); signal?.removeEventListener('abort', abort); if (error) reject(error); else resolve(result!); };
    const abort = () => done(signal?.reason ?? new Error('Aborted'));
    const timer = setTimeout(() => done(new FileAccessError('offline')), 8000);
    timer.unref();
    const off = link.onMessage((e) => { if (e.type === 'files.result' && e.request_id === id) done(null, e.result); });
    const closed = link.onClose(() => done(new FileAccessError('offline')));
    signal?.addEventListener('abort', abort, { once: true });
    link.send(command({ type: 'files.query', request_id: id, operation }));
  });
}

export class FileClient {
  constructor(readonly request: FileRequester) {}
  private async ask(operation: FileOperation, signal?: AbortSignal): Promise<Exclude<FileResult, { op: 'error' }>> {
    signal?.throwIfAborted();
    const result = await this.request(operation, signal);
    signal?.throwIfAborted();
    if (!validFileResult(result)) throw new FileAccessError('invalid');
    if (result.op === 'error') throw new FileAccessError(result.error);
    if (result.op !== operation.op) throw new FileAccessError('invalid');
    return result;
  }
  async list(path: string | null, signal?: AbortSignal): Promise<FileListing> {
    return await this.ask({ op: 'list', path }, signal) as FileListing;
  }
  async stat(path: string, signal?: AbortSignal): Promise<FileInfo> {
    return (await this.ask({ op: 'stat', path }, signal) as Extract<FileResult, { op: 'stat' }>).file;
  }
  async *chunks(file: FileInfo, limit = FILE_BYTES_LIMIT, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
    const end = Math.min(file.size, limit);
    for (let offset = 0; offset < end;) {
      const length = Math.min(FILE_CHUNK_LIMIT, end - offset);
      const result = await this.ask({ op: 'read', path: file.path, revision: file.revision, offset, length }, signal) as Extract<FileResult, { op: 'read' }>;
      if (result.offset !== offset || result.revision !== file.revision || result.bytes <= 0 || result.bytes > length) throw new FileAccessError('changed');
      const data = Uint8Array.from(atob(result.data), (c) => c.charCodeAt(0));
      if (data.length !== result.bytes) throw new FileAccessError('invalid');
      yield data;
      offset += result.bytes;
    }
  }
  async preview(path: string, signal?: AbortSignal): Promise<FilePreview> {
    const file = await this.stat(path, signal);
    if (file.kind !== 'text') return { file, text: null, truncated: false };
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '';
    try {
      for await (const data of this.chunks(file, TEXT_PREVIEW_LIMIT, signal)) text += decoder.decode(data, { stream: true });
      if (file.size <= TEXT_PREVIEW_LIMIT) text += decoder.decode();
    } catch (error) { if (error instanceof TypeError) throw new FileAccessError('unsupported'); throw error; }
    return { file, text, truncated: file.size > TEXT_PREVIEW_LIMIT };
  }
  async content(path: string, signal?: AbortSignal): Promise<{ file: FileInfo; data: Uint8Array }> {
    const file = await this.stat(path, signal);
    if (file.size > FILE_BYTES_LIMIT) throw new FileAccessError('too_large');
    const data = new Uint8Array(file.size);
    let offset = 0;
    for await (const chunk of this.chunks(file, FILE_BYTES_LIMIT, signal)) { data.set(chunk, offset); offset += chunk.length; }
    return { file, data };
  }
}
