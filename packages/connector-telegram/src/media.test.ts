import assert from 'node:assert/strict';
import { it } from 'node:test';
import { silentLogger, type FileInfo } from '@boss/protocol';
import { BotApi } from './api.js';

it('uploads media bytes using native methods and falls back to documents by capability', async () => {
  const calls: Array<{ address: string; body: FormData }> = [];
  const api = new BotApi({ token: 'private-token', logger: silentLogger, fetchImpl: (async (address, options) => {
    calls.push({ address: String(address), body: options!.body as FormData });
    return Response.json({ ok: true, result: { message_id: 1, chat: { id: 42 } } });
  }) as typeof fetch });
  const bytes = Uint8Array.from([0, 255, 13, 10, 128]);
  const file: FileInfo = { path: '/x', name: 'image.png', kind: 'image', mime: 'image/png', size: bytes.length, modified_at: 0, revision: 'v', language: null };
  assert.equal(await api.sendMedia(42, file, bytes), 'native');
  assert.ok(calls[0]!.address.endsWith('/sendPhoto'));
  assert.deepEqual(Buffer.from(await (calls[0]!.body.get('photo') as Blob).arrayBuffer()), Buffer.from(bytes));
  assert.equal(await api.sendMedia(42, { ...file, kind: 'audio', mime: 'audio/mpeg', name: 'sound.mp3' }, bytes), 'native');
  assert.ok(calls[1]!.address.endsWith('/sendAudio'));
  assert.equal(await api.sendMedia(42, { ...file, kind: 'audio', mime: 'audio/wav', name: 'sound.wav' }, bytes), 'file');
  assert.ok(calls[2]!.address.endsWith('/sendDocument'));
  const broken = new BotApi({ token: 'private-token', logger: silentLogger, fetchImpl: (async () => { throw new Error('https://api.telegram.org/botprivate-token/sendPhoto'); }) as typeof fetch });
  await assert.rejects(broken.sendMedia(42, file, bytes), (error: Error) => !error.message.includes('private-token'));
});
