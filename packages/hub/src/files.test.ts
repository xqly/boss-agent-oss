import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { event, FILE_CHUNK_LIMIT, type FileInfo } from '@boss/protocol';
import { parseHubServerConfig } from './config.js';
import { call, connectNode, enrol, signIn, startHub, type TestHub } from './test-harness.js';

describe('file API authorization and bounded node transport', () => {
  const hubs: TestHub[] = [];
  afterEach(async () => { for (const hub of hubs.splice(0)) await hub.stop(); });
  async function fixture() {
    const hub = await startHub(); hubs.push(hub);
    const token = enrol(hub.store, 'alpha');
    return { hub, token };
  }
  it('streams a file larger than one socket message without publishing its contents', async () => {
    const { hub, token } = await fixture();
    const bytes = Buffer.alloc(5 * 1024 * 1024, 179);
    const file: FileInfo = { path: '/work/汉 space.bin', name: '汉 space.bin', size: bytes.length, modified_at: 1, revision: 'v1', kind: 'binary', mime: 'application/octet-stream', language: null };
    const node = await connectNode(hub, 'alpha', token, { features: ['files.preview'], onCommand(c, node) {
      if (c.type !== 'files.query') return;
      const op = c.operation;
      node.send(event({ type: 'files.result', request_id: c.request_id, result: op.op === 'stat' ? { op: 'stat', file }
        : op.op === 'list' ? { op: 'list', path: '/work', parent: '/', entries: [{ name: file.name, path: file.path, kind: 'file', size: file.size }], truncated: false }
          : { op: 'read', revision: 'v1', offset: op.offset, bytes: op.length, data: bytes.subarray(op.offset, op.offset + op.length).toString('base64') } }));
    } });
    const path = `/api/v1/nodes/alpha/files`;
    assert.equal((await call(hub, 'GET', path)).json.entries[0].name, file.name);
    assert.equal((await call(hub, 'GET', `${path}/preview?path=${encodeURIComponent(file.path)}`)).json.text, null);
    const response = await fetch(hub.base + `${path}/content?path=${encodeURIComponent(file.path)}`, { headers: { Authorization: `Bearer ${hub.token}` } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-disposition')!, /filename\*=UTF-8/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    const reads = node.commands.filter((c) => c.type === 'files.query' && c.operation.op === 'read');
    assert.equal(reads.length, 20);
    assert.ok(reads.every((c) => c.type === 'files.query' && c.operation.op === 'read' && c.operation.length <= FILE_CHUNK_LIMIT));
    const events = await call(hub, 'GET', '/api/v1/events');
    assert.equal(JSON.stringify(events.json).includes('files.result'), false);
    await node.close();
  });
  it('refuses other Users, the Admin, missing tokens, old Nodes and offline Nodes', async () => {
    const { hub, token } = await fixture();
    const other = signIn(hub.store, 'other'); const admin = signIn(hub.store, 'admin', 'admin');
    const path = '/api/v1/nodes/alpha/files';
    assert.equal((await call(hub, 'GET', path, { token: null })).status, 401);
    assert.equal((await call(hub, 'GET', path, { token: other.token })).status, 404);
    assert.equal((await call(hub, 'GET', path, { token: admin.token })).status, 403);
    assert.equal((await call(hub, 'POST', path)).status, 405);
    assert.equal((await call(hub, 'GET', path + '/unexpected')).status, 404);
    assert.equal((await call(hub, 'GET', path + '/preview')).status, 400);
    assert.equal((await call(hub, 'GET', path)).status, 503);
    const node = await connectNode(hub, 'alpha', token);
    assert.equal((await call(hub, 'GET', path)).status, 409);
    assert.equal(node.commands.some((c) => c.type === 'files.query'), false);
    await node.close();
  });
  it('does not disclose a pending reply after the account is disabled', async () => {
    const { hub, token } = await fixture();
    const node = await connectNode(hub, 'alpha', token, { features: ['files.preview'], onCommand(c, node) {
      if (c.type !== 'files.query') return;
      hub.store.setDisabled(hub.user.id, true);
      node.send(event({ type: 'files.result', request_id: c.request_id, result: { op: 'list', path: '/secret', parent: null, entries: [], truncated: false } }));
    } });
    const result = await call(hub, 'GET', '/api/v1/nodes/alpha/files');
    assert.notEqual(result.status, 200); assert.equal(result.text.includes('/secret'), false);
    await node.close();
  });
  it('validates the optional public preview origin', () => {
    assert.equal(parseHubServerConfig({ publicUrl: 'https://example.test/' }).publicUrl, 'https://example.test');
    assert.equal(parseHubServerConfig({}).publicUrl, null);
    for (const publicUrl of ['javascript:evil()', 'https://user:pass@example.test', 'https://example.test/a', 'http://public.example.test']) assert.throws(() => parseHubServerConfig({ publicUrl }));
  });
  it('aborts an incomplete download when access is revoked between chunks', async () => {
    const { hub, token } = await fixture();
    const data = Buffer.alloc(FILE_CHUNK_LIMIT, 91);
    const file: FileInfo = { path: '/work/data', name: 'data', size: FILE_CHUNK_LIMIT * 3, modified_at: 1, revision: 'v', kind: 'binary', mime: 'application/octet-stream', language: null };
    let reads = 0;
    const node = await connectNode(hub, 'alpha', token, { features: ['files.preview'], onCommand(c, node) {
      if (c.type !== 'files.query') return;
      const op = c.operation;
      if (op.op === 'stat') node.send(event({ type: 'files.result', request_id: c.request_id, result: { op: 'stat', file } }));
      if (op.op === 'read') {
        if (++reads === 2) hub.store.setDisabled(hub.user.id, true);
        node.send(event({ type: 'files.result', request_id: c.request_id, result: { op: 'read', revision: 'v', offset: op.offset, bytes: data.length, data: data.toString('base64') } }));
      }
    } });
    await assert.rejects(async () => {
      const response = await fetch(hub.base + '/api/v1/nodes/alpha/files/content?path=/work/data', { headers: { Authorization: `Bearer ${hub.token}` } });
      await response.arrayBuffer();
    });
    assert.equal(reads, 2);
    await node.close();
  });
});
