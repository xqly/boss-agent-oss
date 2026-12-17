import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import { ATTACHMENT_BYTES_LIMIT, ATTACHMENT_CHUNK_BYTES, event, type AttachmentInfo, type ControlCommand } from '@boss/protocol';
import { call, connectNode, enrol, signIn, startHub, type FakeNode, type TestHub } from './test-harness.js';

/** A Node that keeps what it is sent, as the Daemon's store does, and starts a Turn for a message. */
function keeper(received: Buffer[] = []) {
  return (c: ControlCommand, node: FakeNode) => {
    if (c.type === 'attachment.put') {
      const data = Buffer.from(c.chunk.data, 'base64');
      received.push(data);
      const total = received.reduce((sum, chunk) => sum + chunk.length, 0);
      const stored: AttachmentInfo = { id: 'a00000000000000aa', name: c.chunk.name, path: `/home/u/.boss/attachments/a00000000000000aa/${c.chunk.name}`, size: total, mime: 'image/png', image: true };
      node.send(event({ type: 'attachment.result', request_id: c.request_id, result: total < c.chunk.size ? { status: 'partial', upload: 'a00000000000000bb', received: total } : { status: 'stored', attachment: stored } }));
    }
    if (c.type === 'prompt.submit') node.send(event({ type: 'turn.started', session_id: c.session_id, turn_id: 't_1' }));
  };
}

async function upload(hub: TestHub, body: Buffer, options: { token?: string | null; name?: string | null } = {}) {
  const token = options.token === undefined ? hub.token : options.token;
  const name = options.name === undefined ? 'shot one.png' : options.name;
  const response = await fetch(`${hub.base}/api/v1/nodes/alpha/attachments${name === null ? '' : `?name=${encodeURIComponent(name)}`}`, {
    method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  return { status: response.status, json: await response.json().catch(() => null) as any };
}

describe('files attached to a message, through HQ to its Leader (ADR-0035)', () => {
  const hubs: TestHub[] = [];
  afterEach(async () => { for (const hub of hubs.splice(0)) await hub.stop(); });
  async function fixture() {
    const hub = await startHub(); hubs.push(hub);
    return { hub, token: enrol(hub.store, 'alpha') };
  }

  it('hands a file to its Leader in bounded chunks, in order, and the message names it', async () => {
    const { hub, token } = await fixture();
    const received: Buffer[] = [];
    const node = await connectNode(hub, 'alpha', token, { features: ['prompt.attachments'], onCommand: keeper(received) });
    const bytes = randomBytes(ATTACHMENT_CHUNK_BYTES * 2 + 1000);
    const stored = await upload(hub, bytes);
    assert.equal(stored.status, 200);
    assert.equal(stored.json.attachment.id, 'a00000000000000aa');
    assert.deepEqual(Buffer.concat(received), bytes);
    const puts = node.of('attachment.put');
    assert.deepEqual(puts.map((c) => [c.chunk.upload, c.chunk.offset]), [[null, 0], ['a00000000000000bb', ATTACHMENT_CHUNK_BYTES], ['a00000000000000bb', ATTACHMENT_CHUNK_BYTES * 2]]);
    assert.ok(puts.every((c) => c.chunk.name === 'shot one.png' && c.chunk.size === bytes.length));
    // A file is the Operator's alone: nothing of it reaches the feed.
    assert.equal(JSON.stringify((await call(hub, 'GET', '/api/v1/events')).json).includes('attachment'), false);

    // Files alone are a message.
    const sent = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_1/prompt', { body: { text: '', attachments: ['a00000000000000aa'] } });
    assert.equal(sent.status, 200);
    const prompt = node.of('prompt.submit')[0]!;
    assert.deepEqual([prompt.text, prompt.attachments], ['', ['a00000000000000aa']]);
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_1/prompt', { body: { text: '' } })).status, 400);
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_1/prompt', { body: { text: 'x', attachments: ['../../etc/passwd'] } })).status, 400);
    const tooMany = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_1/prompt', { body: { text: 'x', attachments: Array.from({ length: 11 }, (_, i) => `a${String(i).padStart(16, '0')}`) } });
    assert.deepEqual([tooMany.status, tooMany.json.error.key], [400, 'attachments.tooMany']);
    assert.equal(node.of('prompt.submit').length, 1);
    await node.close();
  });

  it('refuses other Users, a missing name, files over the limit, older Leaders and offline ones', async () => {
    const { hub, token } = await fixture();
    const other = signIn(hub.store, 'other');
    const small = Buffer.from('hello');
    assert.equal((await upload(hub, small)).status, 503);
    const old = await connectNode(hub, 'alpha', token);
    const refused = await upload(hub, small);
    assert.deepEqual([refused.status, refused.json.error.key], [409, 'attachments.unsupported']);
    const prompt = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_1/prompt', { body: { text: 'look', attachments: ['a00000000000000aa'] } });
    assert.deepEqual([prompt.status, prompt.json.error.key], [409, 'attachments.unsupported']);
    assert.equal(old.commands.some((c) => c.type === 'attachment.put' || c.type === 'prompt.submit'), false);
    await old.close();

    const node = await connectNode(hub, 'alpha', token, { features: ['prompt.attachments'], onCommand: keeper() });
    assert.equal((await upload(hub, small, { token: null })).status, 401);
    assert.equal((await upload(hub, small, { token: other.token })).status, 404);
    assert.equal((await upload(hub, small, { name: null })).status, 400);
    const large = await upload(hub, Buffer.alloc(ATTACHMENT_BYTES_LIMIT + 1));
    assert.deepEqual([large.status, large.json.error.key], [413, 'attachments.tooLarge']);
    assert.equal(node.of('attachment.put').length, 0);
    await node.close();
  });

  it('stops handing a file over once its User loses the Leader mid-upload', async () => {
    const { hub, token } = await fixture();
    const received: Buffer[] = [];
    const store = keeper(received);
    const node = await connectNode(hub, 'alpha', token, { features: ['prompt.attachments'], onCommand(c, fake) {
      if (c.type === 'attachment.put' && received.length === 0) hub.store.setDisabled(hub.user.id, true);
      store(c, fake);
    } });
    const result = await upload(hub, Buffer.alloc(ATTACHMENT_CHUNK_BYTES * 3));
    assert.notEqual(result.status, 200);
    assert.equal(node.of('attachment.put').length, 1);
    await node.close();
  });
});
