import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { it } from 'node:test';
import { silentLogger, type FileInfo } from '@boss/protocol';
import { LarkApi } from './api.js';

it('uploads binary images, Opus audio and source attachments through the SDK', async (t) => {
  const messages: any[] = []; const uploads: Buffer[] = [];
  const failures: unknown[] = [];
  const receive = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    let result: unknown;
    if (req.url?.includes('tenant_access_token')) result = { code: 0, tenant_access_token: 'media-test-token', expire: 7200 };
    else if (req.url?.includes('/images')) { uploads.push(body); result = { code: 0, data: { image_key: 'image-test' } }; }
    else if (req.url?.includes('/files')) { uploads.push(body); result = { code: 0, data: { file_key: 'file-test' } }; }
    else { messages.push(JSON.parse(body.toString())); result = { code: 0, data: { message_id: 'message-test' } }; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  };
  const server = createServer((req, res) => {
    void receive(req, res).catch((error) => { failures.push(error); res.writeHead(500).end(); });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }));
  const api = new LarkApi({ appId: 'cli_binary_media_test', appSecret: 'test-secret', domain: 'feishu', apiBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, logger: silentLogger });
  const info: FileInfo = { path: '/x', name: '汉字.png', size: 10, modified_at: 1, revision: 'v', kind: 'image', mime: 'image/png', language: null };
  const bytes = Uint8Array.from([137, 80, 78, 71, 0, 255, 42, 13, 10, 0]);
  assert.equal(await api.sendMedia('ou_operator', info, bytes), 'native');
  assert.ok(uploads[0]!.includes(Buffer.from(bytes)));
  assert.equal(messages[0].msg_type, 'image'); assert.deepEqual(JSON.parse(messages[0].content), { image_key: 'image-test' });
  assert.equal(await api.sendMedia('ou_operator', { ...info, kind: 'audio', mime: 'audio/ogg', name: 'sound.opus' }, Buffer.from('OggS0000OpusHead000')), 'native');
  assert.equal(messages[1].msg_type, 'audio');
  assert.equal(await api.sendMedia('ou_operator', { ...info, kind: 'text', mime: 'text/plain', name: 'source.ts' }, Buffer.from('const x=1;')), 'file');
  assert.equal(messages[2].msg_type, 'file'); assert.ok(uploads[2]!.includes(Buffer.from('const x=1;')));
  assert.deepEqual(failures, []);
});
