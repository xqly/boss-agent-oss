import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ATTACHMENT_BYTES_LIMIT, ATTACHMENT_CHUNK_BYTES, ATTACHMENT_RETENTION_MS, type AttachmentChunk, type AttachmentInfo, type AttachmentResult } from '@boss/protocol';
import { ATTACHMENT_UPLOAD_IDLE_MS, AttachmentError, AttachmentStore } from './attachments.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

/** Sends a file the way the Hub does: a chunk at a time, each at the offset last answered. */
async function upload(store: AttachmentStore, name: string, bytes: Buffer): Promise<AttachmentInfo> {
  let upload: string | null = null;
  let offset = 0;
  for (;;) {
    const result: AttachmentResult = await store.put({ upload, name, size: bytes.length, offset, data: bytes.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES).toString('base64') });
    if (result.status === 'stored') return result.attachment;
    assert.equal(result.status, 'partial', JSON.stringify(result));
    if (result.status !== 'partial') throw new Error('unreachable');
    upload = result.upload;
    offset = result.received;
  }
}

describe('files attached to messages, as the Node keeps them', () => {
  let root: string;
  let store: AttachmentStore;
  let now: number;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'attachments-')); now = Date.now(); store = new AttachmentStore(join(root, 'attachments'), () => now); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('reassembles a file sent in chunks, in its own folder, byte for byte', async () => {
    const bytes = Buffer.alloc(ATTACHMENT_CHUNK_BYTES * 2 + 123, 7);
    const stored = await upload(store, 'build log.txt', bytes);
    assert.equal(stored.name, 'build log.txt');
    assert.equal(stored.image, false);
    assert.equal(stored.size, bytes.length);
    assert.equal(dirname(dirname(stored.path)), join(root, 'attachments'));
    assert.deepEqual(readFileSync(stored.path), bytes);
    assert.deepEqual(readdirSync(dirname(stored.path)), ['build log.txt']);
  });

  it('keeps a hostile name inside the file\'s folder, without controls, and names a picture by its kind', async () => {
    const escaping = await upload(store, '../../.ssh/authorized_keys\u001b[31m', Buffer.from('ssh-ed25519 AAAA'));
    assert.equal(escaping.name, 'authorized_keys[31m');
    assert.equal(dirname(dirname(escaping.path)), join(root, 'attachments'));
    const hidden = await upload(store, '..', Buffer.from('x'));
    assert.equal(hidden.name, 'file');
    // A phone's photo can arrive named for what it was before the browser converted it.
    const picture = await upload(store, 'IMG_0042.HEIC', PNG);
    assert.equal(picture.image, true);
    assert.equal(picture.mime, 'image/png');
    assert.equal(picture.name, 'IMG_0042.png');
    const named = await upload(store, 'screenshot', PNG);
    assert.equal(named.name, 'screenshot.png');
    const long = await upload(store, `${'名'.repeat(300)}.pdf`, Buffer.from('%PDF'));
    assert.ok(Buffer.byteLength(long.name) <= 200 && long.name.endsWith('.pdf'));
  });

  it('refuses an oversized file before writing anything, and a chunk that skips ahead or overruns', async () => {
    assert.deepEqual(await store.put({ upload: null, name: 'big.bin', size: ATTACHMENT_BYTES_LIMIT + 1, offset: 0, data: '' }), { status: 'error', error: 'invalid' });
    const first = await store.put({ upload: null, name: 'a.bin', size: 10, offset: 0, data: Buffer.alloc(4).toString('base64') }) as Extract<AttachmentResult, { status: 'partial' }>;
    assert.equal(first.status, 'partial');
    const skipping: AttachmentChunk = { upload: first.upload, name: 'a.bin', size: 10, offset: 6, data: Buffer.alloc(4).toString('base64') };
    assert.deepEqual(await store.put(skipping), { status: 'error', error: 'invalid' });
    const overrun: AttachmentChunk = { upload: first.upload, name: 'a.bin', size: 10, offset: 4, data: Buffer.alloc(7).toString('base64') };
    assert.deepEqual(await store.put(overrun), { status: 'error', error: 'invalid' });
    // An overrun abandons the upload: nothing half-written is left to hand to an agent.
    assert.deepEqual(readdirSync(join(root, 'attachments')), []);
    assert.deepEqual(await store.put({ ...overrun, data: Buffer.alloc(6).toString('base64') }), { status: 'error', error: 'unknown' });
  });

  it('answers a repeated chunk again rather than writing it twice', async () => {
    const chunk = { upload: null, name: 'a.txt', size: 6, offset: 0, data: Buffer.from('abc').toString('base64') };
    const first = await store.put(chunk) as Extract<AttachmentResult, { status: 'partial' }>;
    assert.deepEqual(await store.put({ ...chunk, upload: first.upload }), { status: 'partial', upload: first.upload, received: 3 });
    const done = await store.put({ ...chunk, upload: first.upload, offset: 3, data: Buffer.from('def').toString('base64') });
    assert.equal(done.status, 'stored');
    assert.equal(readFileSync((done as Extract<AttachmentResult, { status: 'stored' }>).attachment.path, 'utf8'), 'abcdef');
  });

  it('hands over the files a message names, in its order, and refuses one that is gone', async () => {
    const picture = await upload(store, 'shot.png', PNG);
    const notes = await upload(store, 'notes.md', Buffer.from('# notes'));
    assert.deepEqual(await store.resolve([notes.id, picture.id]), [notes, picture]);
    await assert.rejects(store.resolve([picture.id, 'a0000000000000000']), (error) => error instanceof AttachmentError && error.key === 'attachments.missing');
    await assert.rejects(store.resolve(['../../etc']), (error) => error instanceof AttachmentError);
    await assert.rejects(store.resolve([picture.id, picture.id]), (error) => error instanceof AttachmentError);
  });

  it('removes files past their week and stalled uploads, and leaves the rest and anything not its own', async () => {
    const old = await upload(store, 'old.txt', Buffer.from('old'));
    const fresh = await upload(store, 'fresh.txt', Buffer.from('fresh'));
    const stalled = await store.put({ upload: null, name: 'stalled.bin', size: 10, offset: 0, data: Buffer.alloc(2).toString('base64') }) as Extract<AttachmentResult, { status: 'partial' }>;
    mkdirSync(join(root, 'attachments', 'someone-elses'));
    writeFileSync(join(root, 'attachments', 'someone-elses', 'keep.txt'), 'keep');
    const weekAgo = (now - ATTACHMENT_RETENTION_MS - 60_000) / 1000;
    utimesSync(dirname(old.path), weekAgo, weekAgo);
    const hourAgo = (now - ATTACHMENT_UPLOAD_IDLE_MS - 60_000) / 1000;
    utimesSync(join(root, 'attachments', stalled.upload, '.upload'), hourAgo, hourAgo);
    now += ATTACHMENT_UPLOAD_IDLE_MS + 60_000;
    assert.equal(await store.sweep(), 2);
    assert.deepEqual(readdirSync(join(root, 'attachments')).sort(), [fresh.id, 'someone-elses'].sort());
    await assert.rejects(store.resolve([old.id]), AttachmentError);
    assert.deepEqual(await store.resolve([fresh.id]), [fresh]);
  });
});
