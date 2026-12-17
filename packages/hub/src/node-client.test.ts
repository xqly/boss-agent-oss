import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createLinkPair, createLogger, event } from '@boss/protocol';
import type { ControlCommand, ControlEvent, DaemonSideLink, UpstreamSideLink } from '@boss/protocol';
import { hubEndpoints } from './config.js';
import { HubClient } from './node-client.js';
import type { HubClientOptions } from './node-client.js';
import { HubStore } from './store.js';
import { generateToken } from './tokens.js';
import { StreamClient, call, enrol, notice, silent, sleep, startHub, until } from './test-harness.js';
import type { Frame, TestHub } from './test-harness.js';

/** The Daemon's end of the link: answers inventory and creates, records the rest. */
function fakeDaemon(): { daemon: DaemonSideLink; upstream: UpstreamSideLink; commands: ControlCommand[] } {
  const { daemon, upstream } = createLinkPair();
  const commands: ControlCommand[] = [];
  daemon.onMessage((c) => {
    commands.push(c);
    if (c.type === 'inventory.query') {
      daemon.send(event({ type: 'inventory.result', request_id: c.request_id, sessions: [], approvals: [] }));
    } else if (c.type === 'session.create') {
      daemon.send(
        event({
          type: 'session.created',
          session_id: c.session_id,
          project: c.project ?? c.cwd ?? '',
          origin: 'daemon',
          cwd: '/work/demo',
          agent_session_id: null,
          observed: false,
        }),
      );
    }
  });
  return { daemon, upstream, commands };
}

function hubClient(port: number, token: string, link: UpstreamSideLink, options: Partial<HubClientOptions> = {}): HubClient {
  const url = `http://127.0.0.1:${port}`;
  return new HubClient({
    link,
    config: { url, ...hubEndpoints(url, false), token, tokenPath: null, caPath: null, allowInsecure: false },
    logger: silent,
    version: 'node-test',
    minBackoffMs: 50,
    maxBackoffMs: 200,
    pingIntervalMs: 1_000,
    flushTimeoutMs: 200,
    ...options,
  });
}

function output(text: string): ControlEvent {
  return event({ type: 'turn.output', session_id: 's_1', turn_id: 't_1', text });
}

/** The Control events a Hub's feed holds for a Node after a cursor, in order. */
function fed(hub: TestHub, node: string, since = 0): ControlEvent[] {
  return hub.server.feed
    .since(since, hub.user.id)
    .frames.filter((f): f is Extract<typeof f, { t: 'event' }> => f.t === 'event' && f.node === node)
    .map((f) => f.event);
}

function texts(events: ControlEvent[]): string[] {
  return events.map((e) => ('text' in e ? e.text : e.type));
}

describe('HubClient against a real Hub', () => {
  let hub: TestHub;
  let token: string;

  before(async () => {
    hub = await startHub();
    token = enrol(hub.store, 'alpha');
  });
  after(async () => {
    await hub.stop();
  });

  it('carries events up and commands down', async () => {
    const { daemon, upstream, commands } = fakeDaemon();
    const client = hubClient(hub.port, token, upstream);
    const stream = await StreamClient.open(hub);
    try {
      await client.start();
      await until(() => client.connected, 'the client to be welcomed');
      assert.equal(client.node, 'alpha');
      await stream.find((f) => f.t === 'node.status' && f.online && f.resynced, 'the Hub to take the inventory');
      assert.ok(commands.some((c) => c.type === 'inventory.query'), 'the Hub\'s query reached the Daemon');

      daemon.send(notice('s_1', 'warn', 'from the Daemon'));
      const envelope = await stream.find((f: Frame) => f.t === 'event' && f.event.text === 'from the Daemon', 'the event');
      assert.equal(envelope.node, 'alpha');

      const created = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', { body: { project: 'demo', prompt: 'go' } });
      assert.equal(created.status, 201, 'the Daemon\'s answer came back up the same way');
      const create = commands.find((c) => c.type === 'session.create');
      assert.equal(create?.type === 'session.create' && create.session_id, created.json.session_id);

      const kill = await call(hub, 'POST', `/api/v1/nodes/alpha/sessions/${created.json.session_id}/kill`);
      assert.equal(kill.status, 202);
      await until(() => commands.some((c) => c.type === 'session.kill'), 'the kill to reach the Daemon');
    } finally {
      await client.stop();
      await stream.close();
    }
    await until(() => !hub.server.registry.isOnline('alpha'), 'the Hub to see the Node leave');
  });

  it('diagnoses a good token, a bad one, and no Hub', async () => {
    const good = await hubClient(hub.port, token, createLinkPair().upstream).diagnose();
    assert.deepEqual(good, { ok: true, hub: `http://127.0.0.1:${hub.port}`, hubVersion: 'test-version', node: 'alpha', problems: [] });

    const bad = await hubClient(hub.port, generateToken('node'), createLinkPair().upstream).diagnose();
    assert.equal(bad.ok, false);
    assert.equal(bad.hubVersion, 'test-version');
    assert.equal(bad.node, null);
    assert.match(bad.problems[0] ?? '', /does not recognise this Node's token/);

    const signedIn = await hubClient(hub.port, hub.token, createLinkPair().upstream).diagnose();
    assert.equal(signedIn.ok, false);
    assert.match(signedIn.problems[0] ?? '', /refused this Node's token \(403\)/);

    const away = await startHub();
    const port = away.port;
    await away.stop();
    const none = await hubClient(port, token, createLinkPair().upstream).diagnose(1_000);
    assert.equal(none.ok, false);
    assert.equal(none.hubVersion, null);
    assert.match(none.problems[0] ?? '', /cannot reach the Hub/);
  });

  it('backs off the longest when the Hub refuses its token', async () => {
    for (const refused of [generateToken('node'), hub.token]) {
      const client = hubClient(hub.port, refused, createLinkPair().upstream, { minBackoffMs: 50, maxBackoffMs: 60_000 });
      try {
        assert.equal(client.nextBackoffMs, 50);
        await client.start();
        await until(() => client.nextBackoffMs === 60_000, 'the client to give up for a while');
        assert.equal(client.connected, false);
      } finally {
        await client.stop();
      }
    }
  });

  it('backs off the longest when another process takes over its Node', async () => {
    const first = fakeDaemon();
    const second = fakeDaemon();
    const older = hubClient(hub.port, token, first.upstream, { maxBackoffMs: 60_000 });
    const newer = hubClient(hub.port, token, second.upstream, { maxBackoffMs: 60_000 });
    try {
      await older.start();
      await until(() => older.connected, 'the first client');
      await newer.start();
      await until(() => newer.connected && !older.connected, 'the second client to take over');
      assert.equal(older.nextBackoffMs, 60_000, 'the superseded client does not race back');
      await sleep(100);
      assert.equal(newer.connected, true);
    } finally {
      await older.stop();
      await newer.stop();
    }
  });

  it('backs off the longest when its Node is removed', async () => {
    const removed = enrol(hub.store, 'removed');
    const { upstream } = fakeDaemon();
    const client = hubClient(hub.port, removed, upstream, { maxBackoffMs: 60_000 });
    try {
      await client.start();
      await until(() => client.connected, 'the client');
      hub.store.removeNode('removed');
      await until(() => !client.connected && client.nextBackoffMs === 60_000, 'the sweep to cut the Node off');
    } finally {
      await client.stop();
    }
  });
});

describe('HubClient while the Hub is away', () => {
  let store: HubStore;
  let token: string;

  before(() => {
    store = new HubStore(':memory:');
    token = enrol(store, 'alpha');
    enrol(store, 'beta');
  });
  after(() => {
    store.close();
  });

  it('holds what the Daemon says, and delivers it when the Hub returns', async () => {
    let hub = await startHub({ store });
    const port = hub.port;
    const { daemon, upstream } = fakeDaemon();
    const client = hubClient(port, token, upstream);
    try {
      await client.start();
      await until(() => client.connected, 'the client');
      daemon.send(notice(null, 'info', 'before'));
      await until(() => texts(fed(hub, 'alpha')).includes('before'), 'the first event');

      await hub.stop();
      await until(() => !client.connected, 'the client to notice');
      daemon.send(notice('s_1', 'warn', 'while away'));
      daemon.send(event({ type: 'turn.delta', session_id: 's_1', turn_id: 't_1', text: 'live only' }));
      daemon.send(output('the whole reply'));
      assert.equal(client.held, 2, 'progress is never held');

      const lines: string[] = [];
      hub = await startHub({ store, port, logger: createLogger({ json: true, write: (line) => lines.push(line) }) });
      await until(() => client.connected, 'the client to reconnect', 5_000);
      await until(() => texts(fed(hub, 'alpha')).includes('the whole reply'), 'the held events');
      assert.deepEqual(texts(fed(hub, 'alpha')), ['before', 'while away', 'the whole reply']);
      assert.equal(client.held, 0);
      const hello = lines.map((line) => JSON.parse(line) as Frame).find((entry) => entry.msg === 'Node connected');
      assert.equal(hello?.gap, false, 'nothing was dropped');
    } finally {
      await client.stop();
      await hub.stop();
    }
  });

  it('never holds a Shell viewer\'s events, and says when its link to the Hub comes and goes', async () => {
    let hub = await startHub({ store });
    const port = hub.port;
    const { daemon, upstream } = fakeDaemon();
    const links: boolean[] = [];
    const client = hubClient(port, token, upstream, { onLink: (up) => links.push(up), localFeatures: ['shell'] });
    try {
      await client.start();
      await until(() => links.length === 1, 'the link to come up');
      assert.equal(client.bufferedAmount, 0);
      await hub.stop();
      await until(() => links.length === 2, 'the link to go down');
      const attach = 'b'.repeat(32);
      daemon.send(event({ type: 'shell.attached', attach_id: attach, shell_id: 'a'.repeat(32) }));
      daemon.send(event({ type: 'shell.output', attach_id: attach, data: 'aGk=' }));
      daemon.send(event({ type: 'shell.detached', attach_id: attach, reason: 'stopping' }));
      assert.equal(client.held, 0);
      hub = await startHub({ store, port });
      await until(() => links.length === 3, 'the link to come back', 5_000);
      assert.deepEqual(links, [true, false, true]);
      assert.equal(hub.server.registry.supports('alpha', 'shell'), true);
    } finally {
      await client.stop();
      await hub.stop();
    }
    assert.deepEqual(links, [true, false, true, false]);
  });

  it('drops the oldest non-notice when it holds too much, and says there is a gap', async () => {
    const { upstream } = fakeDaemon();
    const client = hubClient(0, token, upstream, { outboxLimit: 3 });
    client.hold(notice(null, 'warn', 'n1'));
    client.hold(output('o1'));
    client.hold(output('o2'));
    client.hold(output('o3'));
    client.hold(event({ type: 'turn.delta', session_id: 's_1', turn_id: 't_1', text: 'd' }));
    client.hold(event({ type: 'turn.activity', session_id: 's_1', turn_id: 't_1', tool_name: 'Shell' }));
    client.hold(event({ type: 'inventory.result', request_id: 'r_old', sessions: [], approvals: [] }));
    client.hold(event({ type: 'project.removed', request_id: 'r_old', project: 'app' }));
    assert.equal(client.held, 3);

    const lines: string[] = [];
    const hub = await startHub({ store, logger: createLogger({ json: true, write: (line) => lines.push(line) }) });
    const since = hub.server.feed.seq;
    const flushed = hubClient(hub.port, token, upstream, { outboxLimit: 3 });
    // The same held events, on a client that points at the running Hub.
    for (const e of [notice(null, 'warn', 'n1'), output('o1'), output('o2'), output('o3')]) flushed.hold(e);
    try {
      await flushed.start();
      await until(() => flushed.connected && fed(hub, 'alpha', since).length >= 3, 'the flush');
      assert.deepEqual(texts(fed(hub, 'alpha', since)), ['n1', 'o2', 'o3']);
      const hello = lines.map((line) => JSON.parse(line) as Frame).find((entry) => entry.msg === 'Node connected');
      assert.equal(hello?.gap, true, 'the hello reported the gap');
    } finally {
      await flushed.stop();
      await hub.stop();
    }
  });

  it('drops the oldest notice when there is nothing else to drop, and minds bytes too', () => {
    const notices = hubClient(0, token, createLinkPair().upstream, { outboxLimit: 2 });
    for (const text of ['n1', 'n2', 'n3']) notices.hold(notice(null, 'warn', text));
    assert.equal(notices.held, 2);

    const bytes = hubClient(0, token, createLinkPair().upstream, { outboxBytes: 600 });
    for (let index = 0; index < 5; index++) bytes.hold(output('x'.repeat(200)));
    assert.ok(bytes.held <= 2, `held ${bytes.held}`);
    assert.ok(bytes.held >= 1);
  });
});
