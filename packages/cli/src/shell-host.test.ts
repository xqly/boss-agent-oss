import assert from 'node:assert/strict';
import { execFileSync, spawn as spawnProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { describe, it, type TestContext } from 'node:test';
import { command, createLinkPair, event, silentLogger, SHELL_LIMIT, type ControlEvent, type ShellCommand } from '@boss/protocol';
import { HubClient, HubServer, HubStore, generateToken, hashToken, hubEndpoints, parseHubServerConfig } from '@boss/hub';
import { composeGatewayLink } from './start.js';
import { ShellHost, shellSession } from './shell-host.js';
import { TERMINAL_HOST_OPTIONS } from './terminal.js';

function tmuxVersion(): [number, number] | null {
  try {
    const found = /tmux (?:next-)?(\d+)\.(\d+)/.exec(execFileSync('tmux', ['-V'], { encoding: 'utf8' }));
    return found ? [Number(found[1]), Number(found[2])] : null;
  } catch {
    return null;
  }
}
const version = tmuxVersion();
const skip = process.platform !== 'linux' || !version || version[0] < 3 || (version[0] === 3 && version[1] < 4) ? 'needs Linux and tmux 3.4 or newer' : false;

const env = { ...process.env };
for (const key of ['TMUX', 'TMUX_PANE', 'BOSS_PTY_SESSION', 'BOSS_PTY_SOCKET']) delete env[key];

async function until<T>(fn: () => T | undefined | false, message: string, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value !== undefined && value !== false) return value;
    await delay(25);
  }
  throw new Error(message);
}

/** A private terminal host, as `boss terminal start` runs one, and a ShellHost on it. */
async function rig(t: TestContext, options: { enabled?: boolean; buffered?: () => number } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'sh-'));
  const home = join(base, 'home');
  mkdirSync(home, { mode: 0o700 });
  const root = join(base, 'terminal-test');
  mkdirSync(root, { mode: 0o700 });
  const config = join(root, 'tmux.conf');
  writeFileSync(config, [...TERMINAL_HOST_OPTIONS, "bind-key w detach-client -E 'echo reclaimed'"].join('\n') + '\n');
  const socket = join(root, 'server.sock');
  const server = spawnProcess('tmux', ['-D', '-S', socket, '-f', config], { stdio: 'ignore', env: { ...env, HOME: home, ENV: '' } });
  const tmux = (...args: string[]) => execFileSync('tmux', ['-S', socket, '-N', ...args], { encoding: 'utf8', env, timeout: 3_000, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => {
    try { tmux('kill-server'); } catch { /* Stopped by the test. */ }
    server.kill('SIGTERM');
  });
  await until(() => { try { tmux('display-message', '-p', '#{pid}'); return true; } catch { return false; } }, 'the terminal host did not start');
  const events: ControlEvent[] = [];
  const host = new ShellHost({
    root, enabled: options.enabled ?? true, emit: (e) => events.push(e), bufferedAmount: options.buffered ?? (() => 0),
    logger: silentLogger, shell: '/bin/sh', home, umask: '0022',
  });
  t.after(() => host.stop());
  const results = (id: string) => events.find((e) => e.type === 'shells.result' && e.request_id === id) as Extract<ControlEvent, { type: 'shells.result' }> | undefined;
  const ask = async (c: ShellCommand) => { await host.handle(c); };
  const open = async (shellId: string, extra: { cwd?: string | null; cols?: number; rows?: number } = {}) => {
    const requestId = 'open-' + Math.random().toString(16).slice(2);
    await ask(command({ type: 'shell.open', request_id: requestId, shell_id: shellId, cwd: extra.cwd ?? null, cols: extra.cols ?? 80, rows: extra.rows ?? 24 }) as ShellCommand);
    return results(requestId)!;
  };
  /** Everything one viewer was sent, as text. */
  const printed = (attachId: string) => Buffer.concat(events
    .filter((e): e is Extract<ControlEvent, { type: 'shell.output' }> => e.type === 'shell.output' && e.attach_id === attachId)
    .map((e) => Buffer.from(e.data, 'base64'))).toString('utf8');
  const detached = (attachId: string) => events.find((e) => e.type === 'shell.detached' && e.attach_id === attachId) as Extract<ControlEvent, { type: 'shell.detached' }> | undefined;
  const attach = async (shellId: string, attachId: string, extra: { history?: number; cols?: number; rows?: number } = {}) => {
    await ask(command({ type: 'shell.attach', attach_id: attachId, shell_id: shellId, cols: extra.cols ?? 80, rows: extra.rows ?? 24, history: extra.history ?? 0 }) as ShellCommand);
    await until(() => events.some((e) => e.type === 'shell.attached' && e.attach_id === attachId) || detached(attachId), 'the viewer did not attach');
  };
  const type = (attachId: string, text: string) => ask(command({ type: 'shell.input', attach_id: attachId, data: Buffer.from(text).toString('base64') }) as ShellCommand);
  return { base, root, home, socket, server, tmux, host, events, results, open, attach, type, printed, detached, ask };
}

const id = (n: number) => n.toString(16).padStart(32, '0');
const viewer = (n: number) => 'f' + n.toString(16).padStart(31, '0');

describe('ShellHost', { skip }, () => {
  it('says why it cannot open Shells, and never starts a terminal host itself', async (t) => {
    const r = await rig(t);
    assert.equal(await r.host.status(), 'ready');
    const missing = join(r.base, 'nowhere');
    mkdirSync(missing, { mode: 0o700 });
    const quiet = { emit: () => {}, bufferedAmount: () => 0, logger: silentLogger };
    assert.equal(await new ShellHost({ ...quiet, root: missing, enabled: true }).status(), 'host_stopped');
    assert.equal(existsSync(join(missing, 'server.sock')), false);
    assert.equal(await new ShellHost({ ...quiet, root: r.root, enabled: false }).status(), 'disabled');
    assert.equal(await new ShellHost({ ...quiet, root: r.root, enabled: true, platform: 'darwin' }).status(), 'unsupported');
    assert.equal(await new ShellHost({ ...quiet, root: r.root, enabled: true, tmux: join(r.base, 'no-tmux') }).status(), 'tmux_missing');
  });

  it('opens Shells with their own options, lists and closes only its own, and keeps the host\'s defaults', async (t) => {
    const r = await rig(t);
    // A persistent Claude terminal on the same host, which Shells must never touch.
    r.tmux('new-session', '-d', '-s', 'boss-' + '1'.repeat(8) + '-1111-1111-1111-' + '1'.repeat(12), '/bin/sh');
    const opened = await r.open(id(1), { cols: 90, rows: 20 });
    assert.deepEqual([opened.status, opened.created, opened.error, opened.shells.map((shell) => shell.shell_id)], ['ready', true, undefined, [id(1)]]);
    assert.equal(opened.shells[0]!.cwd, r.home);
    const target = '=' + shellSession(id(1)) + ':';
    const options = r.tmux('show-options', '-t', target);
    for (const line of ['status off', 'prefix None', 'prefix2 None', 'mouse off', 'detach-on-destroy on', `@boss_shell ${id(1)}`]) assert.ok(options.includes(line), line);
    assert.equal(r.tmux('show-options', '-wv', '-t', target, 'remain-on-exit').trim(), 'off');
    assert.equal(r.tmux('display-message', '-p', '-t', target, '#{history_limit} #{window_width}x#{window_height}').trim(), '5000 90x20');
    assert.equal(r.tmux('show-options', '-gv', 'history-limit').trim(), '1000');
    assert.equal(r.tmux('show-options', '-sv', 'escape-time').trim(), '10');

    const again = await r.open(id(1));
    assert.deepEqual([again.created, again.shells.length], [false, 1]);
    const gone = await r.open(id(2), { cwd: join(r.base, 'no-such-folder') });
    assert.deepEqual([gone.error, gone.path], ['cwd_unavailable', join(r.base, 'no-such-folder')]);
    const elsewhere = await r.open(id(3), { cwd: r.base });
    assert.equal(elsewhere.shells.find((shell) => shell.shell_id === id(3))?.cwd, r.base);

    await r.ask(command({ type: 'shells.query', request_id: 'list' }) as ShellCommand);
    assert.deepEqual(r.results('list')!.shells.map((shell) => shell.shell_id), [id(1), id(3)]);
    await r.ask(command({ type: 'shell.close', request_id: 'close', shell_id: id(1) }) as ShellCommand);
    assert.deepEqual([r.results('close')!.error, r.results('close')!.shells.map((shell) => shell.shell_id)], [undefined, [id(3)]]);
    await r.ask(command({ type: 'shell.close', request_id: 'close-again', shell_id: id(1) }) as ShellCommand);
    assert.equal(r.results('close-again')!.error, 'missing');
    assert.match(r.tmux('list-sessions', '-F', '#{session_name}'), /^boss-1{8}-/m);
  });

  it('refuses a Shell past the limit, and every request when turned off', async (t) => {
    const r = await rig(t);
    for (let n = 1; n <= SHELL_LIMIT; n++) assert.equal((await r.open(id(n))).created, true);
    assert.equal((await r.open(id(99))).error, 'limit');
    const off = new ShellHost({ root: r.root, enabled: false, emit: (e) => r.events.push(e), bufferedAmount: () => 0, logger: silentLogger });
    await off.handle(command({ type: 'shell.open', request_id: 'off', shell_id: id(100), cwd: null, cols: 80, rows: 24 }) as ShellCommand);
    assert.deepEqual([r.results('off')!.status, r.results('off')!.error, r.results('off')!.shells], ['disabled', 'unavailable', []]);
    await off.handle(command({ type: 'shell.attach', attach_id: viewer(1), shell_id: id(1), cols: 80, rows: 24, history: 0 }) as ShellCommand);
    assert.deepEqual([r.detached(viewer(1))?.reason, r.detached(viewer(1))?.status], ['unavailable', 'disabled']);
  });

  it('carries bytes both ways, with the Shell\'s own environment and keys', async (t) => {
    const r = await rig(t);
    await r.open(id(1));
    await r.attach(id(1), viewer(1));
    await until(() => r.printed(viewer(1)).includes('$'), 'no prompt');
    assert.match(r.tmux('list-clients', '-F', '#{client_termname} #{client_utf8}'), /^xterm-boss 1$/m);
    await r.type(viewer(1), 'echo "T=${TMUX-unset} U=$(umask) L=$LANG"\r');
    await until(() => /T=unset U=0022 L=\S*utf-?8/i.test(r.printed(viewer(1))), 'the environment was not the Shell\'s own');
    // tmux takes no prefix key here: Ctrl-b reaches the program.
    await r.type(viewer(1), 'cat -v\r');
    await delay(200);
    await r.type(viewer(1), '\x02x\r');
    await until(() => r.printed(viewer(1)).includes('^Bx'), 'Ctrl-b did not reach the Shell');
    await r.type(viewer(1), '\x03');
    await r.ask(command({ type: 'shell.resize', attach_id: viewer(1), cols: 100, rows: 30 }) as ShellCommand);
    await until(() => r.tmux('display-message', '-p', '-t', '=' + shellSession(id(1)) + ':', '#{window_width}x#{window_height}').trim() === '100x30', 'the Shell was not resized');
  });

  it('sends a viewer the scrollback first, and none when there is none', async (t) => {
    const r = await rig(t);
    await r.open(id(1));
    await r.attach(id(1), viewer(1), { history: 5000 });
    await until(() => r.printed(viewer(1)).includes('$'), 'no prompt');
    assert.equal(r.printed(viewer(1)).includes('\x1b[0m' + '\r\n'.repeat(24)), false, 'an empty scrollback was sent');
    await r.type(viewer(1), 'seq 1 300\r');
    await until(() => Number(r.tmux('display-message', '-p', '-t', '=' + shellSession(id(1)) + ':', '#{history_size}').trim()) > 200, 'no scrollback');
    await r.attach(id(1), viewer(2), { history: 5000 });
    const first = r.events.find((e) => e.type === 'shell.output' && e.attach_id === viewer(2)) as Extract<ControlEvent, { type: 'shell.output' }>;
    const history = Buffer.from(first.data, 'base64').toString('utf8');
    assert.ok(history.includes('\r\n150\r\n'), 'the scrollback is missing');
    assert.ok(history.endsWith('\x1b[0m' + '\r\n'.repeat(24)), 'the scrollback was not pushed off the screen');
    assert.equal(history.includes('\r\n300\r\n'), false, 'the screen was sent as scrollback too');
  });

  it('tells a viewer why it left: an exit, a close, or its own detach', async (t) => {
    const r = await rig(t);
    await r.open(id(1));
    await r.open(id(2));
    await r.open(id(3));
    await r.attach(id(1), viewer(1));
    await r.attach(id(2), viewer(2));
    await r.attach(id(3), viewer(3));
    await until(() => r.printed(viewer(1)).includes('$'), 'no prompt');
    await r.type(viewer(1), 'exit\r');
    assert.equal((await until(() => r.detached(viewer(1)), 'the exit was not reported')).reason, 'ended');
    assert.equal(r.printed(viewer(1)).includes('[exited]'), false, 'tmux\'s banner reached the viewer');
    await r.ask(command({ type: 'shell.close', request_id: 'close', shell_id: id(2) }) as ShellCommand);
    assert.equal((await until(() => r.detached(viewer(2)), 'the close was not reported')).reason, 'closed');
    await r.ask(command({ type: 'shell.detach', attach_id: viewer(3) }) as ShellCommand);
    assert.equal((await until(() => r.detached(viewer(3)), 'the detach was not reported')).reason, 'detached');
    assert.equal(r.tmux('display-message', '-p', '-t', '=' + shellSession(id(3)) + ':', '#{session_attached}').trim(), '0');
    assert.equal(r.host.attached, 0);
  });

  it('pauses a viewer that falls behind, or a busy Hub link, until it catches up', async (t) => {
    let buffered = 0;
    const r = await rig(t, { buffered: () => buffered });
    // On a small screen tmux itself skips most of a flood, and what is left may never fill a viewer.
    await r.open(id(1), { cols: 200, rows: 60 });
    await r.attach(id(1), viewer(1), { cols: 200, rows: 60 });
    await until(() => r.printed(viewer(1)).includes('$'), 'no prompt');
    const sent = () => r.events.filter((e) => e.type === 'shell.output' && e.attach_id === viewer(1))
      .reduce((total, e) => total + Buffer.from((e as Extract<ControlEvent, { type: 'shell.output' }>).data, 'base64').length, 0);
    // It floods until it is told to stop: tmux skips what a slow reader misses, so a flood of a set length can end short of the limit.
    const caughtUp = join(r.home, 'caught-up');
    await r.type(viewer(1), 'until [ -e caught-up ]; do yes 0123456789abcdefghijklmnopqrstuvwxyz | head -n 20000; done; echo DONE\r');
    await until(() => sent() > 1024 * 1024, 'no output', 20_000);
    await delay(500);
    const stalled = sent();
    await delay(500);
    assert.ok(sent() - stalled < 64 * 1024, `kept sending to a viewer that drew nothing (${sent() - stalled} bytes)`);
    buffered = 3 * 1024 * 1024;
    await r.ask(command({ type: 'shell.ack', attach_id: viewer(1), bytes: sent() }) as ShellCommand);
    await delay(300);
    const busy = sent();
    await delay(300);
    assert.ok(sent() - busy < 64 * 1024, 'kept sending while the Hub link was full');
    buffered = 0;
    writeFileSync(caughtUp, '');
    // Each acknowledgement lets it run again; tmux redraws and the Shell finishes.
    await until(() => {
      void r.ask(command({ type: 'shell.ack', attach_id: viewer(1), bytes: sent() }) as ShellCommand);
      return r.tmux('capture-pane', '-p', '-t', '=' + shellSession(id(1)) + ':').includes('DONE') || undefined;
    }, 'the Shell did not finish once the viewer caught up', 20_000);
  });

  it('lets every viewer go on a lost link and serves the same Shells after a restart', async (t) => {
    const r = await rig(t);
    await r.open(id(1));
    await r.attach(id(1), viewer(1));
    await r.attach(id(1), viewer(2));
    r.host.detachAll();
    await until(() => r.detached(viewer(1)) && r.detached(viewer(2)), 'the viewers did not leave');
    assert.equal(r.tmux('display-message', '-p', '-t', '=' + shellSession(id(1)) + ':', '#{session_attached}').trim(), '0');
    const events: ControlEvent[] = [];
    const later = new ShellHost({ root: r.root, enabled: true, emit: (e) => events.push(e), bufferedAmount: () => 0, logger: silentLogger, shell: '/bin/sh', home: r.home });
    t.after(() => later.stop());
    await later.handle(command({ type: 'shells.query', request_id: 'list' }) as ShellCommand);
    assert.deepEqual((events[0] as Extract<ControlEvent, { type: 'shells.result' }>).shells.map((shell) => shell.shell_id), [id(1)]);
    await later.handle(command({ type: 'shell.attach', attach_id: viewer(3), shell_id: id(1), cols: 80, rows: 24, history: 0 }) as ShellCommand);
    assert.ok(events.some((e) => e.type === 'shell.attached' && e.attach_id === viewer(3)));
  });
});

describe('the gateway\'s link', () => {
  it('answers Shell commands itself and never passes them to the Runtime', async () => {
    const { upstream, daemon } = createLinkPair();
    const runtime: string[] = [];
    daemon.onMessage((c) => runtime.push(c.type));
    const handled: string[] = [];
    const runtimeLink = {
      get closed() { return upstream.closed; }, close: () => upstream.close(), onClose: (handler: () => void) => upstream.onClose(handler),
      onMessage: (handler: (e: ControlEvent) => unknown) => upstream.onMessage(handler), send: (c: Parameters<typeof upstream.send>[0]) => upstream.send(c), deliver: () => {},
    };
    const link = composeGatewayLink({ runtime: runtimeLink, updater: null, logDirectory: '/nonexistent', shells: { handle: async (c) => { handled.push(c.type); } } });
    link.send(command({ type: 'shells.query', request_id: 'r' }));
    link.send(command({ type: 'shell.input', attach_id: viewer(1), data: 'eA==' }));
    link.send(command({ type: 'inventory.query', request_id: 'i' }));
    await delay(10);
    assert.deepEqual(handled, ['shells.query', 'shell.input']);
    assert.deepEqual(runtime, ['inventory.query']);
    const without = composeGatewayLink({ runtime: runtimeLink, updater: null, logDirectory: '/nonexistent', shells: null });
    without.send(command({ type: 'shell.open', request_id: 'o', shell_id: id(1), cwd: null, cols: 80, rows: 24 }));
    await delay(10);
    assert.deepEqual(runtime, ['inventory.query']);
  });
});

// The CLI does not depend on `ws`; the Hub does, so borrow its copy for the page's socket.
const requireFromHub = createRequire(fileURLToPath(import.meta.resolve('@boss/hub')));
interface PageSocket {
  on(event: 'message', listener: (data: Buffer, binary: boolean) => void): void;
  once(event: 'close', listener: (code: number) => void): void;
  once(event: 'open', listener: () => void): void;
  once(event: 'error', listener: (error: Error) => void): void;
  send(data: string | Buffer, options?: { binary: boolean }): void;
  close(): void;
}
const { WebSocket } = requireFromHub('ws') as { WebSocket: new (url: string) => PageSocket };

describe('a Shell from the Hub page to the terminal host', { skip }, () => {
  it('opens, types into, reattaches to and closes a Shell through a real Hub', async (t) => {
    const r = await rig(t);
    const store = new HubStore(':memory:');
    const user = store.addUser({ username: 'ann', role: 'user', passwordHash: 'unset' });
    const signIn = generateToken('user');
    store.addSignIn(hashToken(signIn), user.id, Date.now() + 60_000);
    const nodeToken = generateToken('node');
    store.addNode('alpha', user.id, hashToken(nodeToken));
    const hub = new HubServer({ config: parseHubServerConfig({ listen: '127.0.0.1:0' }, { configPath: null }), store, logger: silentLogger, version: 'test' });
    const { port } = await hub.start();
    t.after(async () => { await hub.stop(); store.close(); });

    const pair = createLinkPair();
    pair.daemon.onMessage((c) => {
      if (c.type === 'inventory.query') pair.daemon.send(event({ type: 'inventory.result', request_id: c.request_id, sessions: [], approvals: [] }));
    });
    let client: HubClient | null = null;
    const shells = new ShellHost({ root: r.root, enabled: true, logger: silentLogger, shell: '/bin/sh', home: r.home,
      emit: (e) => { if (client?.connected) pair.daemon.send(e); }, bufferedAmount: () => client?.bufferedAmount ?? 0 });
    const runtime = {
      get closed() { return pair.upstream.closed; }, close: () => pair.upstream.close(), onClose: (handler: () => void) => pair.upstream.onClose(handler),
      onMessage: (handler: (e: ControlEvent) => unknown) => pair.upstream.onMessage(handler), send: (c: Parameters<typeof pair.upstream.send>[0]) => pair.upstream.send(c),
      deliver: (e: ControlEvent) => pair.daemon.send(e),
    };
    const url = `http://127.0.0.1:${port}`;
    client = new HubClient({
      link: composeGatewayLink({ runtime, updater: null, logDirectory: r.base, shells }),
      config: { url, ...hubEndpoints(url, false), token: nodeToken, tokenPath: null, caPath: null, allowInsecure: false },
      logger: silentLogger, version: 'test', localFeatures: ['shell'], onLink: (up) => { if (!up) shells.detachAll(); },
    });
    await client.start();
    t.after(async () => { await shells.stop(); await client!.stop(); });
    await until(() => hub.registry.supports('alpha', 'shell'), 'the Node did not connect');

    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(url + path, { method, headers: { Authorization: `Bearer ${signIn}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, json: response.status === 204 ? {} : await response.json() as Record<string, any> };
    };
    const opened = await api('POST', '/api/v1/nodes/alpha/shells', { cols: 80, rows: 24 });
    assert.equal(opened.status, 201);
    const shell = opened.json.shell.shell_id as string;

    const view = () => new Promise<{ socket: PageSocket; output: () => string; closed: Promise<number> }>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/shell`);
      const chunks: Buffer[] = [];
      const closed = new Promise<number>((done) => socket.once('close', (code) => done(code)));
      socket.on('message', (data, binary) => {
        if (binary) chunks.push(data);
        else if (JSON.parse(String(data)).t === 'attached') resolve({ socket, output: () => Buffer.concat(chunks).toString('utf8'), closed });
      });
      socket.once('error', reject);
      socket.once('open', () => socket.send(JSON.stringify({ t: 'auth', token: signIn, node: 'alpha', shell, cols: 80, rows: 24, history: 5000 })));
    });
    const first = await view();
    await until(() => first.output().includes('$'), 'no prompt through the Hub');
    first.socket.send(Buffer.from('echo through-the-$((6*7))-hub\r'), { binary: true });
    await until(() => first.output().includes('through-the-42-hub'), 'the Shell did not answer through the Hub');
    first.socket.close();
    await first.closed;
    await until(() => r.tmux('display-message', '-p', '-t', '=' + shellSession(shell) + ':', '#{session_attached}').trim() === '0', 'the viewer stayed attached');

    // The page comes back: the same Shell, its history first.
    const second = await view();
    await until(() => second.output().includes('through-the-42-hub'), 'the Shell\'s history did not come back');
    assert.equal((await api('GET', '/api/v1/nodes/alpha/shells')).json.shells.length, 1);
    assert.equal((await api('DELETE', `/api/v1/nodes/alpha/shells/${shell}`)).status, 204);
    assert.equal(await second.closed, 4410);
    assert.deepEqual((await api('GET', '/api/v1/nodes/alpha/shells')).json.shells, []);
  });
});
