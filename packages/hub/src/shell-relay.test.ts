import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { afterEach, describe, it } from 'node:test';
import { event, SHELL_INPUT_CHUNK } from '@boss/protocol';
import type { ControlCommand, ShellStatus, ShellSummary } from '@boss/protocol';
import type { Accounts } from './accounts.js';
import type { NodeRegistry, ShellRoute } from './registry.js';
import { closeFor, ShellRelay } from './shell-relay.js';
import type { HubStore } from './store.js';
import { call, connectNode, enrol, FakeNode, refusedUpgrade, ShellClient, signIn, silent, startHub, StreamClient, until, type TestHub } from './test-harness.js';
import {
  CLOSE_FORBIDDEN, CLOSE_SHELL_BUSY, CLOSE_SHELL_ENDED, CLOSE_SHELL_INVALID, CLOSE_SHELL_OFFLINE, CLOSE_SHELL_UNAVAILABLE,
  CLOSE_SHELL_UNKNOWN, CLOSE_UNAUTHORISED,
} from './wire.js';

/** What a gateway does with Shell commands, enough to drive the Hub's side of them. */
function gateway(options: { status?: ShellStatus; answer?: boolean } = {}) {
  const shells = new Map<string, ShellSummary>();
  const list = () => [...shells.values()];
  const onCommand = (c: ControlCommand, node: FakeNode) => {
    if (options.answer === false) return;
    const status = options.status ?? 'ready';
    // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- A fake gateway answers only what a Hub asks of its Shells.
    switch (c.type) {
      case 'shells.query':
        node.send(event({ type: 'shells.result', request_id: c.request_id, status, shells: list(), limit: 16 }));
        return;
      case 'shell.open': {
        if (status !== 'ready') {
          node.send(event({ type: 'shells.result', request_id: c.request_id, status, shells: list(), limit: 16, shell_id: c.shell_id, error: 'unavailable' }));
          return;
        }
        if (c.cwd === '/gone') {
          node.send(event({ type: 'shells.result', request_id: c.request_id, status, shells: list(), limit: 16, shell_id: c.shell_id, error: 'cwd_unavailable', path: '/gone' }));
          return;
        }
        const created = !shells.has(c.shell_id);
        if (created) shells.set(c.shell_id, { shell_id: c.shell_id, created_at: Date.now(), activity_at: null, attached: 0, command: 'bash', cwd: c.cwd ?? '/home/ann' });
        node.send(event({ type: 'shells.result', request_id: c.request_id, status, shells: list(), limit: 16, shell_id: c.shell_id, created }));
        return;
      }
      case 'shell.close': {
        const existed = shells.delete(c.shell_id);
        node.send(event({ type: 'shells.result', request_id: c.request_id, status, shells: list(), limit: 16, shell_id: c.shell_id, ...(existed ? {} : { error: 'missing' as const }) }));
        return;
      }
      case 'shell.attach':
        if (!shells.has(c.shell_id)) {
          node.send(event({ type: 'shell.detached', attach_id: c.attach_id, reason: 'missing' }));
          return;
        }
        node.send(event({ type: 'shell.attached', attach_id: c.attach_id, shell_id: c.shell_id }));
        node.send(event({ type: 'shell.output', attach_id: c.attach_id, data: Buffer.from('$ ').toString('base64') }));
        return;
      case 'shell.input':
        // Echoed, as a terminal does.
        node.send(event({ type: 'shell.output', attach_id: c.attach_id, data: c.data }));
        return;
      default:
    }
  };
  return { shells, onCommand };
}

describe('Shells through the Hub', () => {
  const hubs: TestHub[] = [];
  const closers: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close().catch(() => {});
    for (const hub of hubs.splice(0)) await hub.stop();
  });

  async function fixture(options: { status?: ShellStatus; answer?: boolean; features?: string[] } = {}) {
    const hub = await startHub();
    hubs.push(hub);
    const token = enrol(hub.store, 'alpha');
    const fake = gateway(options);
    const node = await connectNode(hub, 'alpha', token, { features: options.features ?? ['shell', 'durable.execution'], onCommand: fake.onCommand });
    closers.push(() => node.close());
    return { hub, token, node, fake };
  }

  async function opened(hub: TestHub): Promise<string> {
    const response = await call(hub, 'POST', '/api/v1/nodes/alpha/shells', { body: {} });
    assert.equal(response.status, 201);
    return response.json.shell.shell_id as string;
  }

  async function viewer(hub: TestHub, shell: string, options: Parameters<typeof ShellClient.open>[3] = {}): Promise<ShellClient> {
    const client = await ShellClient.open(hub, 'alpha', shell, options);
    closers.push(() => client.close());
    return client;
  }

  it('lists, opens and closes a Node\'s Shells, idempotently and without queueing anything', async () => {
    const { hub, node } = await fixture();
    const nodes = await call(hub, 'GET', '/api/v1/nodes');
    assert.equal(nodes.json.nodes.find((entry: { name: string }) => entry.name === 'alpha').shell_supported, true);
    assert.deepEqual((await call(hub, 'GET', '/api/v1/nodes/alpha/shells')).json.shells, []);

    const first = await call(hub, 'POST', '/api/v1/nodes/alpha/shells', { body: { cols: 100, rows: 30, cwd: '/work/汉' }, headers: { 'idempotency-key': 'k1' } });
    assert.equal(first.status, 201);
    assert.match(first.json.shell.shell_id, /^[a-f0-9]{32}$/);
    assert.equal(first.json.shell.cwd, '/work/汉');
    const open = node.of('shell.open')[0]!;
    assert.deepEqual([open.cols, open.rows, open.cwd], [100, 30, '/work/汉']);
    const retried = await call(hub, 'POST', '/api/v1/nodes/alpha/shells', { body: { cols: 100, rows: 30, cwd: '/work/汉' }, headers: { 'idempotency-key': 'k1' } });
    assert.equal(retried.status, 200);
    assert.equal(retried.json.created, false);
    assert.equal(retried.json.shell.shell_id, first.json.shell.shell_id);

    const listed = await call(hub, 'GET', '/api/v1/nodes/alpha/shells');
    assert.deepEqual([listed.json.status, listed.json.limit, listed.json.shells.length], ['ready', 16, 1]);
    const id = first.json.shell.shell_id as string;
    assert.equal((await call(hub, 'DELETE', `/api/v1/nodes/alpha/shells/${id}`)).status, 204);
    const again = await call(hub, 'DELETE', `/api/v1/nodes/alpha/shells/${id}`);
    assert.deepEqual([again.status, again.json.error.code, again.json.error.key], [404, 'unknown_shell', 'web.shell.missing']);
    assert.equal((await call(hub, 'DELETE', '/api/v1/nodes/alpha/shells/not-a-shell')).status, 404);

    // A Node with durable execution still never has a Shell command queued for replay.
    assert.deepEqual(hub.store.pendingCommands('alpha', hub.user.id), []);
    assert.equal(JSON.stringify((await call(hub, 'GET', '/api/v1/events')).json).includes('shell'), false);
  });

  it('refuses other Users, the Admin and old or offline Nodes, and says why a Node cannot open one', async () => {
    const hub = await startHub();
    hubs.push(hub);
    const token = enrol(hub.store, 'alpha');
    const path = '/api/v1/nodes/alpha/shells';
    assert.equal((await call(hub, 'GET', path)).status, 503);

    const old = await connectNode(hub, 'alpha', token);
    const outdated = await call(hub, 'GET', path);
    assert.deepEqual([outdated.status, outdated.json.error.code, outdated.json.error.key], [409, 'shell_unsupported', 'web.shell.unsupported']);
    assert.equal(old.commands.some((c) => c.type === 'shells.query'), false);
    await old.close();

    const stopped = gateway({ status: 'host_stopped' });
    const node = await connectNode(hub, 'alpha', token, { features: ['shell'], onCommand: stopped.onCommand });
    closers.push(() => node.close());
    const listed = await call(hub, 'GET', path);
    assert.deepEqual([listed.status, listed.json.status], [200, 'host_stopped']);
    const refused = await call(hub, 'POST', path, { body: {} });
    assert.deepEqual([refused.status, refused.json.error.code, refused.json.status, refused.json.error.key], [409, 'shell_unavailable', 'host_stopped', 'web.shell.status.hostStopped']);

    const other = signIn(hub.store, 'other');
    const admin = signIn(hub.store, 'admin', 'admin');
    assert.equal((await call(hub, 'GET', path, { token: other.token })).status, 404);
    assert.equal((await call(hub, 'GET', path, { token: admin.token })).status, 403);
    assert.equal((await call(hub, 'POST', path, { body: { cols: 1, rows: 24 } })).status, 400);
    assert.equal((await call(hub, 'POST', path, { body: { cwd: 'a\0b' } })).status, 400);
    assert.equal((await call(hub, 'PATCH', path)).status, 405);
  });

  it('reports a folder it cannot use and a Node that does not answer', async () => {
    const { hub } = await fixture();
    const gone = await call(hub, 'POST', '/api/v1/nodes/alpha/shells', { body: { cwd: '/gone' } });
    assert.deepEqual([gone.status, gone.json.error.code, gone.json.error.params.path], [422, 'directory_unavailable', '/gone']);
    const silentHub = await startHub();
    hubs.push(silentHub);
    const token = enrol(silentHub.store, 'alpha');
    const mute = gateway({ answer: false });
    const node = await connectNode(silentHub, 'alpha', token, { features: ['shell'], onCommand: mute.onCommand });
    closers.push(() => node.close());
    assert.equal((await call(silentHub, 'GET', '/api/v1/nodes/alpha/shells')).status, 504);
  });

  it('relays each viewer\'s bytes exactly and only to that viewer', async () => {
    const { hub, node } = await fixture();
    const shell = await opened(hub);
    const stream = await StreamClient.open(hub);
    closers.push(() => stream.close());
    const a = await viewer(hub, shell);
    await a.attached();
    await a.until(() => a.printed === '$ ', 'the prompt');
    const attach = node.of('shell.attach')[0]!;
    assert.deepEqual([attach.shell_id, attach.cols, attach.rows, attach.history], [shell, 80, 24, 100]);

    const bytes = Buffer.from([0x1b, 0x5b, 0x41, 0xff, 0x00, 0xe6, 0xb1]);
    a.type(bytes);
    await a.until(() => Buffer.concat(a.output).subarray(2).equals(bytes), 'the echoed bytes');
    assert.deepEqual(Buffer.from(node.of('shell.input')[0]!.data, 'base64'), bytes);

    const b = await viewer(hub, shell);
    await b.attached();
    b.type('only b');
    await b.until(() => b.printed.endsWith('only b'), 'b\'s echo');
    assert.equal(a.printed.includes('only b'), false);
    // Output for no viewer, or one this connection did not attach, goes nowhere.
    node.send(event({ type: 'shell.output', attach_id: 'c'.repeat(32), data: Buffer.from('lost').toString('base64') }));

    a.control({ t: 'resize', cols: 120, rows: 40 });
    a.control({ t: 'ack', bytes: 9 });
    a.control({ t: 'resize', cols: 0, rows: 40 });
    await node.next('shell.ack');
    const resize = node.of('shell.resize');
    assert.deepEqual(resize.map((c) => [c.cols, c.rows]), [[120, 40]]);
    assert.equal(node.of('shell.ack')[0]!.bytes, 9);
    assert.equal(a.printed.includes('lost') || b.printed.includes('lost'), false);

    await a.close();
    const detach = await node.next('shell.detach');
    assert.equal(detach.attach_id, attach.attach_id);
    node.send(event({ type: 'shell.detached', attach_id: node.of('shell.attach')[1]!.attach_id, reason: 'ended' }));
    assert.deepEqual(await b.closed, { code: CLOSE_SHELL_ENDED, reason: 'ended' });

    assert.equal(stream.frames.some((frame) => String(frame.event?.type ?? '').startsWith('shell')), false);
    assert.deepEqual(hub.store.pendingCommands('alpha', hub.user.id), []);
  });

  it('refuses a Shell connection that is not the signed-in owner\'s', async () => {
    const hub = await startHub();
    hubs.push(hub);
    const token = enrol(hub.store, 'alpha');
    const shell = 'a'.repeat(32);
    assert.equal(await refusedUpgrade(`${hub.wsBase}/api/v1/shell`, { origin: 'https://evil.example' }), 403);
    assert.equal((await (await viewer(hub, shell, { token: null })).closed).code, CLOSE_UNAUTHORISED);
    assert.equal((await (await viewer(hub, shell, { token: 'bau_wrong' })).closed).code, CLOSE_UNAUTHORISED);
    assert.equal((await (await viewer(hub, shell, { token: signIn(hub.store, 'admin', 'admin').token })).closed).code, CLOSE_FORBIDDEN);
    assert.equal((await (await viewer(hub, shell, { token: signIn(hub.store, 'other').token })).closed).code, CLOSE_SHELL_UNKNOWN);
    assert.equal((await (await viewer(hub, 'boss-' + shell)).closed).code, CLOSE_SHELL_INVALID);
    assert.equal((await (await viewer(hub, shell, { auth: { cols: 9000 } })).closed).code, CLOSE_SHELL_INVALID);
    assert.equal((await (await viewer(hub, shell)).closed).code, CLOSE_SHELL_OFFLINE);

    const old = await connectNode(hub, 'alpha', token);
    assert.deepEqual(await (await viewer(hub, shell)).closed, { code: CLOSE_SHELL_UNAVAILABLE, reason: 'update' });
    await old.close();
    const fake = gateway();
    const node = await connectNode(hub, 'alpha', token, { features: ['shell'], onCommand: fake.onCommand });
    closers.push(() => node.close());
    assert.deepEqual(await (await viewer(hub, shell)).closed, { code: CLOSE_SHELL_ENDED, reason: 'missing' });
  });

  it('ends a viewer\'s connection when its sign-in ends or its Node goes away', async () => {
    const { hub, token, node } = await fixture();
    const shell = await opened(hub);
    const own = signIn(hub.store, 'operator');
    const leaving = await viewer(hub, shell, { token: own.token });
    await leaving.attached();
    assert.equal((await call(hub, 'POST', '/api/v1/signout', { token: own.token })).status, 204);
    assert.equal((await leaving.closed).code, CLOSE_UNAUTHORISED);

    const replaced = await viewer(hub, shell);
    await replaced.attached();
    const newer = await FakeNode.connect(hub.wsBase, token, { features: ['shell'], onCommand: gateway().onCommand });
    closers.push(() => newer.close());
    assert.equal((await replaced.closed).code, CLOSE_SHELL_OFFLINE);
    await node.closed;

    // The newer connection's gateway lost the Shell list above; open one there.
    const again = await opened(hub);
    const dropped = await viewer(hub, again);
    await dropped.attached();
    await newer.close();
    assert.equal((await dropped.closed).code, CLOSE_SHELL_OFFLINE);
    await until(() => hub.server.shells.size === 0, 'every viewer to be gone');
  });
});

/** Enough of a ws WebSocket for the relay. */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: unknown[] = [];
  closedWith: [number, string] | null = null;
  terminated = false;
  send(data: unknown): void { this.sent.push(data); }
  close(code: number, reason: string): void { this.closedWith = [code, reason]; this.readyState = 3; this.emit('close'); }
  terminate(): void { this.terminated = true; this.readyState = 3; this.emit('close'); }
  ping(): void {}
}

describe('ShellRelay', () => {
  function relay(options: { backlogBytes?: number; perUser?: number } = {}) {
    const routes: { attachId: string; route: ShellRoute }[] = [];
    const sent: { attachId: string; message: Record<string, unknown> }[] = [];
    const registry = {
      isOnline: () => true,
      supports: () => true,
      attachShell: (_node: string, _owner: string, attach: { attach_id: string }, route: ShellRoute) => { routes.push({ attachId: attach.attach_id, route }); },
      sendShell: (attachId: string, message: Record<string, unknown>) => { sent.push({ attachId, message }); return true; },
      releaseShell: () => {},
    } as unknown as NodeRegistry;
    const accounts = { authenticate: () => ({ user: { id: 'u1', role: 'user' }, tokenHash: 'h' }), stillSignedIn: () => true } as unknown as Accounts;
    const store = { node: () => ({ owner_id: 'u1' }) } as unknown as HubStore;
    return { relay: new ShellRelay({ registry, accounts, store, logger: silent, ...options }), routes, sent };
  }

  function connect(relay: ShellRelay): FakeSocket {
    const socket = new FakeSocket();
    relay.accept(socket as never);
    socket.emit('message', Buffer.from(JSON.stringify({ t: 'auth', token: 'bau_x', node: 'alpha', shell: 'a'.repeat(32), cols: 80, rows: 24 })), false);
    return socket;
  }

  it('splits a long paste into Node-sized pieces and drops a viewer that falls too far behind', () => {
    const { relay: shells, routes, sent } = relay({ backlogBytes: 100 });
    const socket = connect(shells);
    const { attachId, route } = routes[0]!;
    socket.emit('message', Buffer.from('typed before attaching'), true);
    assert.equal(sent.length, 0);
    route.deliver(event({ type: 'shell.attached', attach_id: attachId, shell_id: 'a'.repeat(32) }) as never);
    const paste = Buffer.alloc(2 * SHELL_INPUT_CHUNK + 7, 0x61);
    socket.emit('message', paste, true);
    const pieces = sent.map(({ message }) => Buffer.from(message.data as string, 'base64'));
    assert.deepEqual(pieces.map((piece) => piece.length), [SHELL_INPUT_CHUNK, SHELL_INPUT_CHUNK, 7]);
    assert.ok(Buffer.concat(pieces).equals(paste));

    route.deliver(event({ type: 'shell.output', attach_id: attachId, data: 'aGk=' }) as never);
    assert.ok(Buffer.isBuffer(socket.sent.at(-1)));
    socket.bufferedAmount = 101;
    route.deliver(event({ type: 'shell.output', attach_id: attachId, data: 'aGk=' }) as never);
    assert.equal(socket.terminated, true);
  });

  it('holds each User to a number of connections', () => {
    const { relay: shells } = relay({ perUser: 1 });
    connect(shells);
    assert.deepEqual(connect(shells).closedWith, [CLOSE_SHELL_BUSY, 'busy']);
  });

  it('closes a viewer with a code that says whether reconnecting can help', () => {
    assert.deepEqual(closeFor('ended'), [CLOSE_SHELL_ENDED, 'ended']);
    assert.deepEqual(closeFor('closed'), [CLOSE_SHELL_ENDED, 'closed']);
    assert.deepEqual(closeFor('missing'), [CLOSE_SHELL_ENDED, 'missing']);
    assert.deepEqual(closeFor('host_stopped'), [CLOSE_SHELL_ENDED, 'host_stopped']);
    assert.deepEqual(closeFor('unavailable', 'disabled'), [CLOSE_SHELL_UNAVAILABLE, 'disabled']);
    assert.deepEqual(closeFor('busy'), [CLOSE_SHELL_BUSY, 'busy']);
    assert.deepEqual(closeFor('stopping'), [CLOSE_SHELL_OFFLINE, 'stopping']);
    assert.deepEqual(closeFor('failed'), [1011, 'failed']);
    assert.deepEqual(closeFor('detached'), [1000, 'detached']);
  });
});
