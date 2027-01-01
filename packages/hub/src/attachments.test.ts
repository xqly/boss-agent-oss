import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import { ATTACHMENT_BYTES_LIMIT, ATTACHMENT_CHUNK_BYTES, event, type AttachmentInfo, type ControlCommand } from '@boss/protocol';
import { call, connectNode, enrol, sessionSummary, signIn, startHub, type FakeNode, type TestHub } from './test-harness.js';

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

/** A Leader that confirms each new conversation and starts a Turn for each message. */
function starter(c: ControlCommand, node: FakeNode) {
  if (c.type === 'session.create') {
    node.send(event({ type: 'session.created', session_id: c.session_id, project: 'app', origin: 'daemon', cwd: '/srv/app',
      agent_session_id: null, observed: false, agent: 'claude', ...(c.side_of ? { side_of: c.side_of } : {}), state: 'working' }));
  }
  if (c.type === 'prompt.submit') node.send(event({ type: 'turn.started', session_id: c.session_id, turn_id: 't_1' }));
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

  // An older Leader drops every chunk of a larger file and answers none of them.
  it('hands a file over 10 MiB only to a Leader that says it takes one', async () => {
    const { hub, token } = await fixture();
    const bytes = randomBytes(10 * 1024 * 1024 + 1);
    const old = await connectNode(hub, 'alpha', token, { features: ['prompt.attachments'], onCommand: keeper() });
    const refused = await upload(hub, bytes);
    assert.deepEqual([refused.status, refused.json.error.key, refused.json.error.params], [413, 'attachments.tooLargeForLeader', { megabytes: 10 }]);
    assert.equal(old.of('attachment.put').length, 0);
    assert.equal((await upload(hub, bytes.subarray(1))).status, 200);
    await old.close();

    const received: Buffer[] = [];
    const node = await connectNode(hub, 'alpha', token, { features: ['prompt.attachments', 'attachments.25mib'], onCommand: keeper(received) });
    assert.equal((await upload(hub, bytes)).status, 200);
    assert.equal(Buffer.concat(received).equals(bytes), true);
    await node.close();
  });

  // An older Leader would start the conversation and drop its files without a word.
  it('starts a conversation with its files, beside the words or alone as its first message, and never on an older Leader', async () => {
    const { hub, token } = await fixture();
    const files = ['a00000000000000aa'];
    const old = await connectNode(hub, 'alpha', token, { features: ['prompt.attachments'] });
    const refused = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', { body: { project: 'app', prompt: 'Look', attachments: files } });
    assert.deepEqual([refused.status, refused.json.error.key], [409, 'attachments.unsupported']);
    assert.equal(old.of('session.create').length, 0);
    await old.close();

    const node = await connectNode(hub, 'alpha', token, { features: ['prompt.attachments', 'session.attachments'], onCommand: starter });
    const together = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', { body: { project: 'app', prompt: 'Look', attachments: files } });
    assert.equal(together.status, 201);
    assert.deepEqual(node.of('session.create').map((c) => [c.prompt, c.attachments]), [['Look', files]]);
    assert.equal(node.of('prompt.submit').length, 0);

    // A Leader starts a first message only for words: files alone follow the create as that message.
    const alone = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', { body: { project: 'app', prompt: ' ', attachments: files } });
    assert.equal(alone.status, 201);
    const created = node.of('session.create')[1]!;
    assert.deepEqual([created.session_id, created.prompt, created.attachments], [alone.json.session_id, null, undefined]);
    assert.deepEqual(node.of('prompt.submit').map((c) => [c.session_id, c.text, c.attachments]), [[alone.json.session_id, '', files]]);
    await node.close();
  });

  it('sends files alone once their conversation is confirmed, and the same request again sends them to it', async () => {
    const { hub, token } = await fixture();
    let confirm = false;
    const node = await connectNode(hub, 'alpha', token, {
      features: ['prompt.attachments', 'session.attachments'],
      onCommand(c, fake) { if (c.type !== 'session.create' || confirm) starter(c, fake); },
    });
    const request = { body: { project: 'app', prompt: null, attachments: ['a00000000000000aa'] }, headers: { 'Idempotency-Key': 'create-1' } };
    const unconfirmed = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', request);
    assert.deepEqual([unconfirmed.status, unconfirmed.json.error.code], [504, 'node_timeout']);
    assert.equal(node.of('prompt.submit').length, 0);
    confirm = true;
    const again = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', request);
    assert.equal(again.status, 201);
    // The same command and task id, which a Leader answers without making a second task.
    const [first, second] = node.of('session.create');
    assert.deepEqual([second!.command_id, second!.session_id], [first!.command_id, first!.session_id]);
    assert.deepEqual(node.of('prompt.submit').map((c) => [c.session_id, c.attachments]), [[again.json.session_id, ['a00000000000000aa']]]);
    await node.close();
  });

  it('starts a side chat with files only on a Leader that starts conversations with them', async () => {
    const { hub, token } = await fixture();
    const inventory = { sessions: [sessionSummary('s_task', { agent: 'claude', agent_session_id: 'a1' })] };
    const body = { prompt: 'What does this say?', attachments: ['a00000000000000aa'] };
    const old = await connectNode(hub, 'alpha', token, { features: ['session.side', 'prompt.attachments'], inventory });
    const refused = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_task/side', { body });
    assert.deepEqual([refused.status, refused.json.error.key], [409, 'attachments.unsupported']);
    assert.equal(old.of('session.create').length, 0);
    await old.close();

    const node = await connectNode(hub, 'alpha', token, { features: ['session.side', 'prompt.attachments', 'session.attachments'], inventory, onCommand: starter });
    const created = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_task/side', { body });
    assert.equal(created.status, 201);
    assert.deepEqual(node.of('session.create').map((c) => [c.side_of, c.prompt, c.attachments]), [['s_task', 'What does this say?', ['a00000000000000aa']]]);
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
