import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { FileClient, FileAccessError, FILE_BYTES_LIMIT, FILE_CHUNK_LIMIT, TEXT_PREVIEW_LIMIT, type FileOperation } from '@boss/protocol';
import { readFiles } from './files.js';

describe('bounded reads on the actual Node filesystem', () => {
  let root: string;
  let client: FileClient;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'node-files-')); client = new FileClient(readFiles); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  it('lists hidden names, Unicode and links, and resolves files outside the project', async () => {
    mkdirSync(join(root, '.folder'));
    writeFileSync(join(root, '代码 with spaces.ts'), 'const 汉字 = "<script>";');
    symlinkSync(join(root, '代码 with spaces.ts'), join(root, 'linked'));
    symlinkSync(join(root, 'absent'), join(root, 'broken'));
    const listing = await client.list(root);
    assert.equal(listing.entries[0]!.kind, 'directory');
    assert.equal(listing.entries.length, 3);
    const preview = await client.preview(join(root, 'linked'));
    assert.equal(preview.file.path, join(root, '代码 with spaces.ts'));
    assert.equal(preview.file.language, 'typescript');
    assert.equal(preview.text, 'const 汉字 = "<script>";');
  });
  it('keeps HTML and SVG as source and detects media from bytes', async () => {
    for (const name of ['test.html', 'test.svg']) { writeFileSync(join(root, name), '<svg onload="evil()"></svg>'); assert.equal((await client.preview(join(root, name))).file.kind, 'text'); }
    writeFileSync(join(root, 'not-an-extension'), Buffer.from('89504e470d0a1a0a0000', 'hex'));
    const picture = await client.preview(join(root, 'not-an-extension'));
    assert.equal(picture.file.mime, 'image/png'); assert.equal(picture.text, null);
    writeFileSync(join(root, 'sound.wav'), Buffer.from('RIFF0000WAVEdata'));
    assert.equal((await client.stat(join(root, 'sound.wav'))).kind, 'audio');
  });
  it('reads large UTF-8 source in bounded chunks without splitting a final character', async () => {
    const path = join(root, 'large.ts');
    writeFileSync(path, '汉'.repeat(Math.ceil(TEXT_PREVIEW_LIMIT / 3) + 20));
    const lengths: number[] = [];
    const reader = new FileClient(async (op) => { if (op.op === 'read') lengths.push(op.length); return readFiles(op); });
    const result = await reader.preview(path);
    assert.equal(result.truncated, true);
    assert.equal(Buffer.byteLength(result.text!), TEXT_PREVIEW_LIMIT - TEXT_PREVIEW_LIMIT % 3);
    assert.equal(result.text!.includes('\ufffd'), false);
    assert.ok(lengths.length > 1 && lengths.every((n) => n <= FILE_CHUNK_LIMIT));
    assert.deepEqual(Buffer.from((await reader.content(path)).data), Buffer.from('汉'.repeat(Math.ceil(TEXT_PREVIEW_LIMIT / 3) + 20)));
  });
  it('refuses changed files, oversized downloads, invalid paths and special files', async () => {
    const path = join(root, 'file'); writeFileSync(path, 'original');
    const info = await client.stat(path); writeFileSync(path, 'changed contents');
    assert.deepEqual(await readFiles({ op: 'read', path, revision: info.revision, offset: 0, length: 3 }), { op: 'error', error: 'changed' });
    truncateSync(path, FILE_BYTES_LIMIT + 1);
    await assert.rejects(client.content(path), (e: unknown) => e instanceof FileAccessError && e.code === 'too_large');
    assert.deepEqual(await readFiles({ op: 'stat', path: '\0' }), { op: 'error', error: 'invalid' });
    assert.deepEqual(await readFiles({ op: 'read', path, revision: '', offset: -1, length: 1 }), { op: 'error', error: 'invalid' });
    assert.equal((await readFiles({ op: 'stat', path: '/dev/null' })).op, 'error');
    if (process.platform !== 'win32') {
      const fifo = join(root, 'pipe'); execFileSync('mkfifo', [fifo]);
      assert.deepEqual(await readFiles({ op: 'stat', path: fifo }), { op: 'error', error: 'unsupported' });
    }
  });
  it('bounds directory results and stops querying on cancellation', async () => {
    for (let i = 0; i < 501; i++) writeFileSync(join(root, `file-${i}`), 'x');
    assert.equal((await client.list(root)).entries.length, 500);
    assert.equal((await client.list(root)).truncated, true);
    assert.equal((await client.preview(join(root, 'file-500'))).text, 'x');
    const path = join(root, 'data'); writeFileSync(path, 'a'.repeat(FILE_CHUNK_LIMIT * 2));
    const abort = new AbortController(); const reads: FileOperation[] = [];
    const reader = new FileClient(async (op) => { reads.push(op); const result = await readFiles(op); if (op.op === 'read') abort.abort(); return result; });
    await assert.rejects(reader.content(path, abort.signal));
    assert.equal(reads.filter((op) => op.op === 'read').length, 1);
  });
  it('honors the Node account permissions', async (t) => {
    if (process.getuid?.() === 0) { t.skip('root bypasses read permissions'); return; }
    const path = join(root, 'private'); writeFileSync(path, 'private'); chmodSync(path, 0);
    assert.deepEqual(await readFiles({ op: 'stat', path }), { op: 'error', error: 'unavailable' });
    const folder = join(root, 'no-traverse'); mkdirSync(folder); chmodSync(folder, 0o400);
    try { assert.deepEqual(await readFiles({ op: 'list', path: folder }), { op: 'error', error: 'unavailable' }); }
    finally { chmodSync(folder, 0o700); }
  });
});
