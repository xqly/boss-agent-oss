import assert from 'node:assert/strict';
import { it } from 'node:test';
import { silentLogger, type FileInfo } from '@boss/protocol';
import { DingTalkRobotApi } from './api.js';

it('uploads original files privately and supplies a measured native audio duration', async (t) => {
  const calls: Array<{ url: string; options: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('accessToken')) return Response.json({ accessToken: 'test-token', expireIn: 7200 });
    if (String(url).includes('media/upload')) return Response.json({ errcode: 0, media_id: '@private-media' });
    return Response.json({ processQueryKey: 'sent' });
  });
  const api = new DingTalkRobotApi({ clientId: 'client', clientSecret: 'secret', robotCode: 'client', apiBaseUrl: 'http://localhost.test', logger: silentLogger });
  const file: FileInfo = { path: '/x', name: 'source.ts', kind: 'text', mime: 'text/plain', size: 5, modified_at: 0, revision: 'v', language: 'typescript' };
  const data = Uint8Array.from([0, 255, 1, 2, 3]);
  assert.equal(await api.sendMedia('operator', file, data), 'file');
  const form = calls.find((c) => c.url.includes('media/upload'))!.options.body as FormData;
  assert.deepEqual(Buffer.from(await (form.get('media') as Blob).arrayBuffer()), Buffer.from(data));
  const sent = JSON.parse(String(calls.at(-1)!.options.body));
  assert.equal(sent.msgKey, 'sampleFile'); assert.equal(JSON.parse(sent.msgParam).mediaId, '@private-media');
  const mp3 = Buffer.alloc(417 * 100);
  for (let i = 0; i < 100; i++) Buffer.from('fffb9000', 'hex').copy(mp3, i * 417);
  assert.equal(await api.sendMedia('operator', { ...file, size: mp3.length, kind: 'audio', mime: 'audio/mpeg', name: 'sound.mp3' }, mp3), 'native');
  const voice = JSON.parse(String(calls.at(-1)!.options.body));
  assert.equal(voice.msgKey, 'sampleAudio'); assert.ok(Number(JSON.parse(voice.msgParam).duration) > 1000);
  const before = calls.length;
  assert.equal(await api.sendMedia('operator', { ...file, size: 25 * 1024 * 1024 }, data), 'unsupported'); assert.equal(calls.length, before);
});
