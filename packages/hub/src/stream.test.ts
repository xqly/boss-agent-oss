import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { event } from '@boss/protocol';
import { generateToken } from './tokens.js';
import { AUTH_LATE, CLOSE_UNAUTHORISED } from './wire.js';
import {
  StreamClient,
  call,
  connectNode,
  enrol,
  notice,
  refusedUpgrade,
  sleep,
  startHub,
  withTimeout,
} from './test-harness.js';
import type { Frame, TestHub } from './test-harness.js';

const isEvent = (type: string) => (frame: Frame) => frame.t === 'event' && frame.event.type === type;

describe('Client stream: authentication', () => {
  let hub: TestHub;

  before(async () => {
    hub = await startHub({ allowedOrigins: ['https://page.example'] });
  });
  after(async () => {
    await hub.stop();
  });

  it('closes with 4401 when no auth frame arrives in time', async () => {
    const client = await StreamClient.open(hub, { token: null });
    const closed = await withTimeout(client.closed, 'the auth timeout');
    assert.deepEqual(closed, { code: CLOSE_UNAUTHORISED, reason: AUTH_LATE });
    assert.equal(client.frames.length, 0);
  });

  it('closes with 4401 on a wrong token, a Node token, or a malformed frame', async () => {
    for (const token of [generateToken('user'), enrol(hub.store, 'alpha'), 'nonsense']) {
      const client = await StreamClient.open(hub, { token });
      const closed = await withTimeout(client.closed, 'the refusal');
      assert.equal(closed.code, CLOSE_UNAUTHORISED);
      assert.equal(client.frames.length, 0, 'nothing is said before auth');
    }
    const client = await StreamClient.open(hub, { token: null });
    client.socket.send('{"t":"hello"}');
    assert.equal((await withTimeout(client.closed, 'the refusal')).code, CLOSE_UNAUTHORISED);
  });

  it('says hello after auth', async () => {
    const client = await StreamClient.open(hub);
    try {
      const hello = await client.find((f) => f.t === 'hello', 'hello');
      assert.equal(hello.hub_epoch, hub.server.feed.epoch);
      assert.equal(hello.seq, hub.server.feed.seq);
      assert.equal(typeof hello.now, 'number');
      // A page cannot see the connection's own pings, so it asks, and only an HQ that says it answers.
      assert.equal(hello.pings, true);
      for (const said of ['nonsense', '{"t":"ping"}', '{"t":"auth","token":"x"}', '{"t":"ping","id":7}']) client.socket.send(said);
      assert.deepEqual(await client.find((f) => f.t === 'pong', 'pong'), { t: 'pong', id: 7 });
    } finally {
      await client.close();
    }
  });

  it('refuses a foreign Origin, and accepts its own and the allowed ones', async () => {
    assert.equal(await refusedUpgrade(`${hub.wsBase}/api/v1/stream`, { origin: 'https://evil.example' }), 403);
    assert.equal(await refusedUpgrade(`${hub.wsBase}/api/v1/stream`, { origin: `http://127.0.0.1:${hub.port + 1}` }), 403);
    for (const origin of [`http://127.0.0.1:${hub.port}`, 'https://page.example', undefined]) {
      const client = await StreamClient.open(hub, origin ? { origin } : {});
      try {
        await client.find((f) => f.t === 'hello', `hello with origin ${String(origin)}`);
      } finally {
        await client.close();
      }
    }
  });
});

describe('Client stream: the feed', () => {
  let hub: TestHub;
  let token: string;

  before(async () => {
    hub = await startHub();
    token = enrol(hub.store, 'alpha');
  });
  after(async () => {
    await hub.stop();
  });

  it('reports a Node coming and going, then carries its events live', async () => {
    const client = await StreamClient.open(hub);
    try {
      await client.find((f) => f.t === 'hello', 'hello');
      const node = await connectNode(hub, 'alpha', token);
      const online = await client.find((f) => f.t === 'node.status' && f.online, 'online status');
      assert.equal(online.node, 'alpha');
      assert.equal(online.resynced, true);
      assert.equal(online.hub_epoch, hub.server.feed.epoch);
      assert.equal(typeof online.seq, 'number');

      node.send(notice('s_1', 'warn', 'hello, Operator'));
      const envelope = await client.find(isEvent('notice'), 'the notice');
      assert.equal(envelope.node, 'alpha');
      assert.equal(envelope.seq, online.seq + 1);
      assert.equal(envelope.event.text, 'hello, Operator');
      assert.equal(typeof envelope.received_at, 'number');

      node.send(event({ type: 'turn.delta', session_id: 's_1', turn_id: 't_1', text: 'partial' }));
      const delta = await client.find(isEvent('turn.delta'), 'the delta');
      assert.equal(delta.seq, null, 'live progress has no sequence number');

      await node.close();
      const offline = await client.find((f) => f.t === 'node.status' && !f.online, 'offline status');
      assert.equal(offline.node, 'alpha');
      assert.equal(offline.resynced, false);
      assert.equal(offline.seq, envelope.seq + 1);
    } finally {
      await client.close();
    }
  });

  it('marks a Node that did not answer its inventory as online but not resynced', async () => {
    const client = await StreamClient.open(hub);
    const node = await connectNode(hub, 'alpha', token, { answerInventory: false });
    try {
      const status = await client.find((f) => f.t === 'node.status' && f.online, 'online status', 2_000);
      assert.equal(status.resynced, false);
    } finally {
      await node.close();
      await client.close();
    }
  });

  it('replays what followed since, in order and without progress', async () => {
    const node = await connectNode(hub, 'alpha', token);
    try {
      const start = hub.server.feed.seq;
      node.send(notice(null, 'info', 'one'));
      node.send(event({ type: 'turn.delta', session_id: 's_1', turn_id: 't_1', text: 'never kept' }));
      node.send(notice(null, 'info', 'two'));
      const deadline = Date.now() + 2_000;
      while (hub.server.feed.seq < start + 2 && Date.now() < deadline) await sleep(10);

      const epoch = hub.server.feed.epoch;
      const client = await StreamClient.open(hub, { query: `?since=${start}&epoch=${epoch}` });
      try {
        await client.find((f) => f.t === 'event' && f.event.text === 'two', 'the replay');
        const replayed = client.frames.filter((f) => f.t === 'event');
        assert.deepEqual(
          replayed.map((f) => [f.seq, f.event.text]),
          [
            [start + 1, 'one'],
            [start + 2, 'two'],
          ],
        );
        assert.equal(client.frames[0]!.t, 'hello', 'hello comes first');
        assert.ok(!client.frames.some((f) => f.t === 'resync'));

        node.send(notice(null, 'info', 'three'));
        const live = await client.find((f) => f.t === 'event' && f.event.text === 'three', 'the live event after replay');
        assert.equal(live.seq, start + 3);
      } finally {
        await client.close();
      }

      const upToDate = await StreamClient.open(hub, { query: `?since=${hub.server.feed.seq}&epoch=${epoch}` });
      try {
        await upToDate.find((f) => f.t === 'hello', 'hello');
        await sleep(30);
        assert.deepEqual(
          upToDate.frames.map((f) => f.t),
          ['hello'],
          'nothing to replay',
        );
      } finally {
        await upToDate.close();
      }
    } finally {
      await node.close();
    }
  });

  it('tells a client from another epoch, or from the future, to resync', async () => {
    for (const query of ['?since=1&epoch=another-hub', `?since=${hub.server.feed.seq + 50}&epoch=${hub.server.feed.epoch}`]) {
      const client = await StreamClient.open(hub, { query });
      try {
        const resync = await client.find((f) => f.t === 'resync', `resync for ${query}`);
        assert.equal(resync.hub_epoch, hub.server.feed.epoch);
        assert.equal(resync.seq, hub.server.feed.seq);
        assert.deepEqual(
          client.frames.map((f) => f.t),
          ['hello', 'resync'],
        );
      } finally {
        await client.close();
      }
    }
  });

  it('serves the same feed over REST', async () => {
    const res = await call(hub, 'GET', `/api/v1/events?since=0&epoch=${hub.server.feed.epoch}`);
    assert.equal(res.status, 200);
    assert.equal(res.json.hub_epoch, hub.server.feed.epoch);
    assert.equal(res.json.resync, false);
    assert.equal(res.json.next, hub.server.feed.seq);
    assert.ok(res.json.events.every((f: Frame) => typeof f.seq === 'number'));

    const foreign = await call(hub, 'GET', '/api/v1/events?since=0&epoch=another-hub');
    assert.equal(foreign.json.resync, true);
    const bad = await call(hub, 'GET', '/api/v1/events?since=-1');
    assert.equal(bad.status, 400);
  });
});
