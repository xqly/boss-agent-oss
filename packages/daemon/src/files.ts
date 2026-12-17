import { constants } from 'node:fs';
import { access, open, opendir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { FileAccessError, FILE_CHUNK_LIMIT, FILE_LIST_LIMIT, validFileOperation, type FileInfo, type FileOperation, type FileResult } from '@boss/protocol';

const languages: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx', ts: 'typescript', tsx: 'tsx', py: 'python', go: 'go', rs: 'rust',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp', java: 'java', sh: 'bash', bash: 'bash', zsh: 'bash', html: 'markup', htm: 'markup',
  xml: 'markup', svg: 'markup', css: 'css', json: 'json', jsonc: 'json', yaml: 'yaml', yml: 'yaml', sql: 'sql', md: 'markdown', toml: 'toml', ini: 'ini',
};
async function canonical(path: string): Promise<string> {
  const expanded = path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
  if (!isAbsolute(expanded) || expanded.includes('\0')) throw new FileAccessError('invalid');
  return realpath(expanded);
}
function classify(bytes: Buffer, path: string): Pick<FileInfo, 'kind' | 'mime' | 'language'> {
  const hex = bytes.subarray(0, 12).toString('hex');
  const head = bytes.subarray(0, 64).toString('latin1');
  let mime: string | null = null;
  if (hex.startsWith('89504e470d0a1a0a')) mime = 'image/png';
  else if (hex.startsWith('ffd8ff')) mime = 'image/jpeg';
  else if (/^GIF8[79]a/.test(head)) mime = 'image/gif';
  else if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') mime = 'image/webp';
  else if (head.startsWith('BM')) mime = 'image/bmp';
  else if (hex.startsWith('00000100')) mime = 'image/x-icon';
  else if (head.slice(4, 8) === 'ftyp' && /^(avif|avis)$/.test(head.slice(8, 12))) mime = 'image/avif';
  if (mime) return { kind: 'image', mime, language: null };
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WAVE') mime = 'audio/wav';
  else if (head.startsWith('OggS')) mime = 'audio/ogg';
  else if (head.startsWith('fLaC')) mime = 'audio/flac';
  else if (head.startsWith('ID3') || bytes.length > 1 && bytes[0] === 255 && (bytes[1]! & 0xe0) === 0xe0) mime = extname(path).toLowerCase() === '.aac' ? 'audio/aac' : 'audio/mpeg';
  else if (head.slice(4, 8) === 'ftyp' && ['.m4a', '.aac'].includes(extname(path).toLowerCase())) mime = 'audio/mp4';
  else if (head.startsWith('#!AMR')) mime = 'audio/amr';
  if (mime) return { kind: 'audio', mime, language: null };
  try {
    if (bytes.includes(0)) throw new Error('binary');
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
    const name = basename(path);
    return { kind: 'text', mime: 'text/plain; charset=utf-8', language: name === 'Dockerfile' ? 'docker' : name === 'Makefile' ? 'makefile' : languages[extname(path).slice(1).toLowerCase()] ?? null };
  } catch { return { kind: 'binary', mime: 'application/octet-stream', language: null }; }
}
/** Every operation is bounded and uses an opened regular file, including after a link changes. */
export async function readFiles(operation: FileOperation): Promise<FileResult> {
  if (!validFileOperation(operation)) return { op: 'error', error: 'invalid' };
  try {
    const path = await canonical(operation.path ?? homedir());
    if (operation.op === 'list') {
      await access(path, constants.R_OK | constants.X_OK);
      const entries: Extract<FileResult, { op: 'list' }>['entries'] = [];
      let truncated = false;
      for await (const child of await opendir(path)) {
        const childPath = join(path, child.name);
        const info = await stat(childPath).catch(() => null);
        if (!info || !info.isDirectory() && !info.isFile()) continue;
        if (entries.length === FILE_LIST_LIMIT) { truncated = true; break; }
        entries.push({ name: child.name, path: childPath, kind: info.isDirectory() ? 'directory' : 'file', size: info.isFile() ? info.size : null });
      }
      entries.sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name));
      return { op: 'list', path, parent: dirname(path) === path ? null : dirname(path), entries, truncated };
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (!before.isFile() || !Number.isSafeInteger(before.size)) return { op: 'error', error: 'unsupported' };
      const revision = `${before.dev}:${before.ino}:${before.size}:${before.mtimeMs}:${before.ctimeMs}`;
      if (operation.op === 'read') {
        if (operation.revision !== revision) return { op: 'error', error: 'changed' };
        const bytes = Buffer.alloc(Math.min(operation.length, FILE_CHUNK_LIMIT));
        const result = await file.read(bytes, 0, bytes.length, operation.offset);
        const after = await file.stat();
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) return { op: 'error', error: 'changed' };
        return { op: 'read', revision, offset: operation.offset, bytes: result.bytesRead, data: bytes.subarray(0, result.bytesRead).toString('base64') };
      }
      const bytes = Buffer.alloc(Math.min(8192, before.size));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      return { op: 'stat', file: { path, name: basename(path), size: before.size, modified_at: before.mtimeMs, revision, ...classify(bytes.subarray(0, bytesRead), path) } };
    } finally { await file.close(); }
  } catch (error) { return { op: 'error', error: error instanceof FileAccessError ? error.code : 'unavailable' }; }
}
