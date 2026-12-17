import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HubStore } from './store.js';
import { StreamClient, call, connectNode, enrol, notice, signIn, startHub, until } from './test-harness.js';
import type { FakeNode, Frame, TestHub } from './test-harness.js';

const texts = (frames: Frame[]): string[] => frames.filter((frame) => frame.t === 'event' && frame.event.type === 'notice').map((frame) => frame.event.text);
const hasText = (text: string) => (frame: Frame) => frame.t === 'event' && frame.event.type === 'notice' && frame.event.text === text;
const recorded = (hub: TestHub, text: string, owner = hub.user.id) =>
  until(() => hub.server.feed.recent(owner).frames.some(hasText(text)), `saved activity: ${text}`);

describe('Hub saved activity', () => {
  it('recovers activity on opening, refreshing and signing in after events arrived with no page open', async () => {
    const hub = await startHub();
    let node: FakeNode | null = null;
    let client: StreamClient | null = null;
    try {
      node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'));
      node.send(notice(null, 'info', 'before opening'));
      await recorded(hub, 'before opening');

      client = await StreamClient.open(hub, { query: '?recent=300' });
      await client.find(hasText('before opening'), 'activity before opening');
      node.send(notice(null, 'info', 'while open'));
      await client.find(hasText('while open'), 'live activity after the backlog');
      assert.deepEqual(texts(client.frames), ['before opening', 'while open']);
      await client.close();
      client = null;

      assert.equal((await call(hub, 'POST', '/api/v1/signout')).status, 204);
      node.send(notice(null, 'info', 'while signed out'));
      await recorded(hub, 'while signed out');
      assert.equal((await call(hub, 'GET', '/api/v1/events')).status, 401);
      const login = signIn(hub.store, 'operator');

      for (let visit = 0; visit < 2; visit++) {
        client = await StreamClient.open(hub, { query: '?recent=300', token: login.token });
        await client.find(hasText('while signed out'), 'saved activity after signing in or refreshing');
        assert.deepEqual(texts(client.frames), ['before opening', 'while open', 'while signed out']);
        const frames = client.frames.filter((frame) => frame.seq != null);
        assert.equal(new Set(frames.map((frame) => `${frame.t}:${frame.seq}`)).size, frames.length);
        await client.close();
        client = null;
      }
    } finally {
      await client?.close();
      await node?.close();
      await hub.stop();
    }
  });

  it('restores the newest activity after buffer rollover, then switches to live events without duplicates', async () => {
    const hub = await startHub({ eventBufferSize: 10 });
    let node: FakeNode | null = null;
    let client: StreamClient | null = null;
    try {
      node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'));
      for (let i = 0; i < 15; i++) node.send(notice(null, 'info', `message ${i}`));
      await recorded(hub, 'message 14');
      const old = await call(hub, 'GET', '/api/v1/events?since=0');
      assert.equal(old.json.resync, true);

      const recent = await call(hub, 'GET', '/api/v1/events?limit=3');
      assert.equal(recent.status, 200);
      assert.equal(recent.json.resync, false);
      assert.deepEqual(texts(recent.json.events), ['message 12', 'message 13', 'message 14']);

      client = await StreamClient.open(hub, { query: `?since=0&epoch=${hub.server.feed.epoch}&recent=3` });
      await client.find(hasText('message 14'), 'recent activity after a resync');
      assert.deepEqual(client.frames.slice(0, 2).map((frame) => frame.t), ['hello', 'resync']);
      assert.deepEqual(texts(client.frames), ['message 12', 'message 13', 'message 14']);
      node.send(notice(null, 'info', 'live'));
      const last = await client.find(hasText('live'), 'live activity');
      assert.deepEqual(texts(client.frames), ['message 12', 'message 13', 'message 14', 'live']);
      await client.close();
      client = await StreamClient.open(hub, { query: `?since=${last.seq}&epoch=${last.hub_epoch}&recent=3` });
      await client.find((frame) => frame.t === 'hello', 'resumed stream');
      node.send(notice(null, 'info', 'after reconnect'));
      await client.find(hasText('after reconnect'), 'activity after reconnect');
      assert.deepEqual(texts(client.frames), ['after reconnect'], 'a valid cursor does not repeat the recent backlog');
    } finally {
      await client?.close();
      await node?.close();
      await hub.stop();
    }
  });

  it('survives closing the database and restarting the Hub, with the original owner of a reused Node name', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-activity-')), 'hub.db');
    let store = new HubStore(path);
    let hub: TestHub | null = null;
    let node: FakeNode | null = null;
    let client: StreamClient | null = null;
    try {
      hub = await startHub({ store });
      node = await connectNode(hub, 'alpha', enrol(store, 'alpha'));
      node.send(notice(null, 'info', 'original owner\'s answer'));
      await recorded(hub, 'original owner\'s answer');
      const cursor = { seq: hub.server.feed.seq, epoch: hub.server.feed.epoch };
      await node.close();
      node = null;
      store.removeNode('alpha');

      const bob = signIn(store, 'bob');
      node = await connectNode(hub, 'alpha', enrol(store, 'alpha', bob.user.id));
      node.send(notice(null, 'info', 'new owner\'s answer'));
      await recorded(hub, 'new owner\'s answer', bob.user.id);
      await node.close();
      node = null;
      await hub.stop();
      hub = null;
      store.close();

      store = new HubStore(path);
      hub = await startHub({ store });
      assert.equal((await call(hub, 'GET', '/api/v1/events', { token: null })).status, 401);
      const original = await call(hub, 'GET', '/api/v1/events');
      const current = await call(hub, 'GET', '/api/v1/events', { token: bob.token });
      assert.deepEqual(texts(original.json.events), ['original owner\'s answer']);
      assert.deepEqual(texts(current.json.events), ['new owner\'s answer']);

      client = await StreamClient.open(hub, { query: `?since=${cursor.seq}&epoch=${cursor.epoch}&recent=300` });
      await client.find(hasText('original owner\'s answer'), 'saved activity after restart');
      assert.deepEqual(client.frames.slice(0, 2).map((frame) => frame.t), ['hello', 'resync']);
      assert.deepEqual(texts(client.frames), ['original owner\'s answer']);
      assert.ok(client.frames.every((frame) => frame.hub_epoch === hub!.server.feed.epoch));
      await client.close();

      client = await StreamClient.open(hub, { query: '?recent=300', token: bob.token });
      await client.find(hasText('new owner\'s answer'), 'new owner\'s own saved activity');
      assert.deepEqual(texts(client.frames), ['new owner\'s answer']);
    } finally {
      await client?.close();
      await node?.close();
      await hub?.stop();
      store.close();
    }
  });
});
