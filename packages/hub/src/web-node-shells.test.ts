import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it, type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { english } from '@boss/i18n';
const logic = await import(new URL('../web/logic.js', import.meta.url).href);
const { createShellViews, LIVE_VIEWS } = await import(new URL('../web/shells.js', import.meta.url).href);

const ORIGIN = 'https://hub.example';
const id = (n: number) => n.toString(16).padStart(32, '0');
const summary = (n: number, overrides: Record<string, unknown> = {}) => ({ shell_id: id(n), created_at: n, activity_at: null, attached: 0, command: 'bash', cwd: '/home/ann/boss-agent', ...overrides });

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  binaryType = '';
  sent: any[] = [];
  closedWith: number | null = null;
  private listeners: Record<string, ((event: any) => void)[]> = {};
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  addEventListener(type: string, handler: (event: any) => void) { (this.listeners[type] ??= []).push(handler); }
  emit(type: string, event: any = {}) { for (const handler of this.listeners[type] ?? []) handler(event); }
  open() { this.readyState = 1; this.emit('open'); }
  send(data: unknown) { this.sent.push(data); }
  close(code?: number) { this.closedWith = code ?? 1000; this.readyState = 3; }
  receive(data: unknown) { this.emit('message', { data }); }
  drop(code: number, reason = '') { this.readyState = 3; this.emit('close', { code, reason }); }
  /** The JSON control frames sent, parsed. */
  get control() { return this.sent.filter((data) => typeof data === 'string').map((data) => JSON.parse(data)); }
  get bytes() { return this.sent.filter((data) => data instanceof Uint8Array); }
}

function fixture(t: TestContext, options: { list?: unknown[]; status?: string; secure?: boolean } = {}) {
  logic.setTranslator(english);
  const { document } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  // The page gives its whole frame: a Shell's state and buttons stand in the bar, its frames in the work.
  const root: any = document.getElementById('app');
  const listeners: ((event: any) => void)[] = [];
  const copied: string[] = [];
  const win: any = {
    location: { origin: ORIGIN, protocol: 'https:', host: 'hub.example' },
    addEventListener: (type: string, handler: (event: any) => void) => { if (type === 'message') listeners.push(handler); },
    getComputedStyle: () => ({ getPropertyValue: (name: string) => ({ '--term-bg': ' #171717', '--term-fg': '#e5e5e5', '--mono': 'ui-monospace' } as Record<string, string>)[name] ?? '' }),
    isSecureContext: options.secure === true,
    navigator: options.secure ? { clipboard: { writeText: async (text: string) => { copied.push(text); }, readText: async () => 'pasted text' } } : {},
  };
  const calls: { method: string; path: string; body: unknown; key: unknown }[] = [];
  let shells = options.list ?? [summary(1)];
  const api = async (method: string, path: string, body?: unknown, key?: unknown) => {
    calls.push({ method, path, body, key });
    if (method === 'GET') return { status: 200, body: { node: 'alpha', status: options.status ?? 'ready', shells, limit: 16 } };
    if (method === 'POST') {
      shells = [...shells, summary(9)];
      return { status: 201, body: { shell: summary(9), created: true } };
    }
    if (method === 'DELETE') {
      shells = (shells as any[]).filter((shell) => !path.endsWith(shell.shell_id));
      return { status: 204, body: null };
    }
    return { status: 500, body: null };
  };
  const frames: any[] = [];
  const createFrame = () => {
    const frame: any = document.createElement('iframe');
    const posted: any[] = [];
    const contentWindow = { postMessage: (message: any, origin: string, transfer: unknown[]) => posted.push({ ...message, origin, transfer }) };
    Object.defineProperty(frame, 'contentWindow', { value: contentWindow });
    frame.posted = posted;
    frames.push(frame);
    return frame;
  };
  const closed: string[][] = [];
  let signedOut = 0;
  const confirm = (question: string, yes: string, onYes: () => void, onKeep: () => void) => {
    const row = document.createElement('div');
    const words = document.createElement('p');
    words.textContent = question;
    const ok = document.createElement('button');
    ok.dataset.role = 'confirm';
    ok.textContent = yes;
    ok.addEventListener('click', onYes);
    const keep = document.createElement('button');
    keep.dataset.role = 'keep';
    keep.addEventListener('click', onKeep);
    row.append(words, ok, keep);
    return row;
  };
  FakeSocket.all = [];
  const views = createShellViews({
    root, t: (key: string, params?: Record<string, unknown>) => logic.t(key, params), api, getToken: () => 'bau_page', confirm,
    submissionId: () => 'submission-1', onChange: () => {}, onClosed: (node: string, shellId: string) => closed.push([node, shellId]),
    unauthorized: () => { signedOut++; }, window: win, document, WebSocketImpl: FakeSocket, createFrame,
  });
  t.after(() => views.dispose());
  const fromFrame = (frame: any, data: Record<string, unknown>, from: { origin?: string; source?: unknown } = {}) => {
    for (const listener of listeners) listener({ origin: from.origin ?? ORIGIN, source: from.source ?? frame.contentWindow, data: { boss: 'shell', v: 1, ...data } });
  };
  const part = (name: string) => root.querySelector(`[data-shell="${name}"]`);
  /** Shows a Shell and brings its frame and connection up, as a browser would. */
  const attach = (n: number) => {
    views.visible(true);
    views.show('alpha', id(n));
    const frame = frames.at(-1);
    fromFrame(frame, { type: 'ready' });
    fromFrame(frame, { type: 'opened', cols: 90, rows: 28 });
    const socket = FakeSocket.all.at(-1)!;
    socket.open();
    socket.receive(JSON.stringify({ t: 'attached', shell: id(n) }));
    return { frame, socket };
  };
  return { views, root, part, frames, fromFrame, calls, closed, copied, attach, get signedOut() { return signedOut; } };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the page\'s Shells', () => {
  it('lists each Node\'s Shells when it can have them, and asks again only when it is due', async (t) => {
    const f = fixture(t);
    f.views.refreshNodes([{ name: 'alpha', online: true, shell_supported: true }, { name: 'beta', online: false, shell_supported: true }, { name: 'old', online: true }]);
    await settle();
    assert.deepEqual(f.calls.map(({ method, path }) => `${method} ${path}`), ['GET /api/v1/nodes/alpha/shells']);
    f.views.refreshNodes([{ name: 'alpha', online: true, shell_supported: true }]);
    await settle();
    assert.equal(f.calls.length, 1);
    f.views.refreshNodes([{ name: 'alpha', online: true, shell_supported: true }], true);
    await settle();
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.views.list('alpha').shells.map((shell: any) => shell.shell_id), [id(1)]);
    assert.equal(f.views.list('beta'), null);
  });

  it('attaches a shown Shell once its frame is ready, with the page\'s sign-in and the frame\'s size', async (t) => {
    const f = fixture(t);
    await f.views.refresh('alpha');
    f.views.visible(true);
    f.views.show('alpha', id(1));
    const frame = f.frames[0];
    assert.equal(frame.title, 'Terminal on alpha');
    assert.equal(f.part('frames').children.length, 1);
    assert.equal(f.part('title').textContent, 'boss-agent · bash');
    f.fromFrame(frame, { type: 'ready' });
    const init = frame.posted.find((message: any) => message.type === 'init');
    assert.deepEqual([init.label, init.visible, init.theme.background, init.fontFamily, init.origin], ['Terminal input', true, '#171717', 'ui-monospace', ORIGIN]);
    assert.equal(FakeSocket.all.length, 0, 'connected before the frame knew its size');
    f.fromFrame(frame, { type: 'opened', cols: 90, rows: 28 });
    const socket = FakeSocket.all[0]!;
    assert.equal(socket.url, 'wss://hub.example/api/v1/shell');
    assert.equal(socket.binaryType, 'arraybuffer');
    assert.equal(f.part('state').textContent, 'Connecting…');
    socket.open();
    assert.deepEqual(socket.control[0], { t: 'auth', token: 'bau_page', node: 'alpha', shell: id(1), cols: 90, rows: 28, history: 5000 });
    socket.receive(JSON.stringify({ t: 'attached', shell: id(1) }));
    assert.equal(f.part('state').textContent, 'Connected');
    assert.ok(frame.posted.some((message: any) => message.type === 'reset'));
    const output = new Uint8Array([104, 105]).buffer;
    socket.receive(output);
    const drawn = frame.posted.find((message: any) => message.type === 'output');
    assert.equal(drawn.data, output);
    assert.deepEqual(drawn.transfer, [output]);
  });

  it('sends what is typed as bytes, and passes on the size and how much was drawn', (t) => {
    const f = fixture(t);
    const { frame, socket } = f.attach(1);
    f.fromFrame(frame, { type: 'data', data: '汉a' });
    f.fromFrame(frame, { type: 'binary', data: '\xff\x00' });
    assert.deepEqual(socket.bytes.map((bytes) => [...bytes]), [[230, 177, 137, 97], [255, 0]]);
    f.fromFrame(frame, { type: 'data', data: 'x'.repeat(70 * 1024) });
    assert.deepEqual(socket.bytes.slice(2).map((bytes) => bytes.length), [32 * 1024, 32 * 1024, 6 * 1024]);
    f.fromFrame(frame, { type: 'processed', bytes: 1234 });
    f.fromFrame(frame, { type: 'resize', cols: 120, rows: 40 });
    assert.deepEqual(socket.control.slice(1), [{ t: 'ack', bytes: 1234 }, { t: 'resize', cols: 120, rows: 40 }]);
  });

  it('says why a connection ended, reconnects only where that helps, and signs out on 4401', async (t) => {
    const f = fixture(t);
    const { socket } = f.attach(1);
    socket.drop(4503, 'node offline');
    assert.equal(f.part('state').textContent, 'Leader offline');
    f.views.nodeStatus('alpha', true);
    assert.equal(FakeSocket.all.length, 2, 'did not reconnect when the Node came back');
    const second = FakeSocket.all[1]!;
    second.open();
    second.drop(4409, 'update');
    assert.equal(f.part('note').textContent, 'Update Boss Agent on this Leader to use terminals.');
    assert.equal(f.part('retry').hidden, false);
    f.part('retry').click();
    const third = FakeSocket.all[2]!;
    third.open();
    third.receive(JSON.stringify({ t: 'attached', shell: id(1) }));
    third.drop(4410, 'closed');
    assert.equal(f.part('state').textContent, 'Ended');
    assert.equal(f.part('note').textContent, 'The terminal was closed.');
    assert.equal(f.part('close').disabled, true);
    await settle();
    assert.ok(f.calls.some(({ method }) => method === 'GET'), 'the list was not asked again');
    assert.equal(FakeSocket.all.length, 3, 'reconnected to a Shell that ended');
    const other = f.attach(2).socket;
    other.drop(4401, 'signed out');
    assert.equal(f.signedOut, 1);
  });

  it('fetches the history whole over a second connection, which takes over with nothing typed lost', (t) => {
    const f = fixture(t);
    const { frame, socket } = f.attach(1);
    const typed = (from: FakeSocket) => from.bytes.map((bytes) => new TextDecoder().decode(bytes)).join('');
    f.fromFrame(frame, { type: 'history' });
    f.fromFrame(frame, { type: 'history' });
    assert.equal(FakeSocket.all.length, 2, 'asked twice at once');
    const second = FakeSocket.all[1]!;
    second.open();
    f.fromFrame(frame, { type: 'data', data: 'a' });
    f.fromFrame(frame, { type: 'resize', cols: 52, rows: 26 });
    assert.deepEqual([typed(socket), socket.closedWith], ['a', null]);
    second.receive(JSON.stringify({ t: 'attached', shell: id(1) }));
    assert.equal(socket.closedWith, 1000);
    assert.deepEqual(second.control.slice(1), [{ t: 'resize', cols: 52, rows: 26 }], 'it drew for a size that is gone');
    f.fromFrame(frame, { type: 'data', data: 'b' });
    assert.equal(typed(second), 'b');
    const outputs = () => frame.posted.filter((message: any) => message.type === 'output').length;
    socket.receive(new ArrayBuffer(1));
    assert.equal(outputs(), 0, 'the last connection was drawn into the new one');
    socket.drop(1000);
    assert.equal(f.part('state').textContent, 'Connected');
    // One that is refused changes nothing.
    f.fromFrame(frame, { type: 'history' });
    FakeSocket.all[2]!.drop(4429, 'busy');
    assert.equal(f.part('state').textContent, 'Connected');
    second.receive(new ArrayBuffer(1));
    assert.equal(outputs(), 1);
  });

  it('opens a web page from the terminal, and no other kind of address', (t) => {
    const f = fixture(t);
    const { frame } = f.attach(1);
    const chosen = (address: string) => {
      f.fromFrame(frame, { type: 'selection', text: 'chosen', finger: true, address });
      return f.part('address').hidden ? null : f.part('address').getAttribute('href');
    };
    for (const address of ['javascript:alert(1)', 'data:text/html,x', 'intent://x#Intent;end', 'no address']) assert.equal(chosen(address), null, address);
    assert.equal(chosen('https://a.example/in?code=1'), 'https://a.example/in?code=1');
  });

  it('keeps at most four views connected and never moves a frame', (t) => {
    const f = fixture(t);
    const first = f.attach(1);
    for (let n = 2; n <= LIVE_VIEWS; n++) f.attach(n);
    assert.equal(f.part('frames').children.length, LIVE_VIEWS);
    f.views.show('alpha', id(2));
    assert.equal(f.frames.length, LIVE_VIEWS, 'showing a live view made another frame');
    f.attach(LIVE_VIEWS + 1);
    assert.equal(f.part('frames').children.length, LIVE_VIEWS);
    assert.equal(first.socket.closedWith, 1000);
    assert.ok(first.frame.parentNode === null);
    const current = f.frames.filter((frame: any) => frame.classList.contains('current'));
    assert.deepEqual(current, [f.frames.at(-1)]);
    f.views.visible(false);
    assert.equal(f.frames.filter((frame: any) => frame.classList.contains('current')).length, 0);
    assert.ok(f.frames.at(-1).posted.some((message: any) => message.type === 'visibility' && message.visible === false));
  });

  it('ignores a message from another origin or from no frame of its own', (t) => {
    const f = fixture(t);
    f.views.visible(true);
    f.views.show('alpha', id(1));
    const frame = f.frames[0];
    f.fromFrame(frame, { type: 'ready' }, { origin: 'https://evil.example' });
    f.fromFrame(frame, { type: 'ready' }, { source: {} });
    assert.equal(frame.posted.length, 0);
    f.fromFrame(frame, { type: 'ready' });
    assert.equal(frame.posted.filter((message: any) => message.type === 'init').length, 1);
  });

  it('closes a Shell only once the Operator confirms, and lets its view go', async (t) => {
    const f = fixture(t);
    await f.views.refresh('alpha');
    const { frame, socket } = f.attach(1);
    f.part('close').click();
    const row = f.part('confirm');
    assert.equal(row.hidden, false);
    assert.equal(row.querySelector('p').textContent, 'Close this terminal? Programs running in it are ended.');
    row.querySelector('[data-role="keep"]').click();
    assert.equal(f.part('confirm').hidden, true);
    assert.ok(!f.calls.some(({ method }) => method === 'DELETE'));
    f.part('close').click();
    f.part('confirm').querySelector('[data-role="confirm"]').click();
    await settle();
    await settle();
    assert.ok(f.calls.some(({ method, path }) => method === 'DELETE' && path === `/api/v1/nodes/alpha/shells/${id(1)}`));
    assert.deepEqual(f.closed, [['alpha', id(1)]]);
    assert.ok(frame.parentNode === null);
    assert.equal(socket.closedWith, 1000);
    assert.deepEqual(f.views.list('alpha').shells, []);
  });

  it('opens a Shell with one submission, so a retried click opens nothing twice', async (t) => {
    const f = fixture(t);
    const opened = await f.views.open('alpha', '/work');
    assert.deepEqual(opened, { shellId: id(9) });
    const post = f.calls.find(({ method }) => method === 'POST')!;
    assert.deepEqual([post.path, post.body, post.key], ['/api/v1/nodes/alpha/shells', { cwd: '/work' }, 'submission-1']);
  });

  it('gives the extra keys and Copy to the Shell, and keeps the keyboard there', async (t) => {
    const f = fixture(t, { secure: true });
    const { frame } = f.attach(1);
    f.part('keys').querySelector('[data-key="ctrl"]').click();
    assert.equal(f.part('keys').querySelector('[data-key="ctrl"]').getAttribute('aria-pressed'), 'true');
    f.part('keys').querySelector('[data-key="up"]').click();
    const sent = frame.posted.filter((message: any) => ['ctrl', 'key', 'focus'].includes(message.type)).map((message: any) => message.type === 'ctrl' ? `ctrl:${message.armed}` : message.type === 'key' ? `key:${message.key}` : 'focus');
    assert.deepEqual(sent.filter((entry: string) => entry !== 'focus'), ['ctrl:true', 'key:up']);
    f.fromFrame(frame, { type: 'ctrl', armed: false });
    assert.equal(f.part('keys').querySelector('[data-key="ctrl"]').getAttribute('aria-pressed'), 'false');
    f.part('copy').click();
    await settle();
    assert.equal(f.part('note').textContent, 'Select text in the terminal first.');
    f.fromFrame(frame, { type: 'selection', text: 'chosen words' });
    f.part('copy').click();
    await settle();
    assert.deepEqual(f.copied, ['chosen words']);
    assert.equal(f.part('note').textContent, 'Copied');
    assert.equal(f.part('paste').hidden, false);
    f.part('paste').click();
    await settle();
    assert.ok(frame.posted.some((message: any) => message.type === 'paste' && message.text === 'pasted text'));
  });
});

describe('Shell words and outcomes', () => {
  it('names a Shell by where it is and what runs there', () => {
    logic.setTranslator(english);
    assert.equal(logic.shellLabel(summary(1), logic.t), 'boss-agent · bash');
    assert.equal(logic.shellLabel(summary(1, { cwd: '/' }), logic.t), '/ · bash');
    assert.equal(logic.shellLabel(summary(1, { cwd: null, command: null }), logic.t), 'Terminal 0000');
    assert.equal(logic.shellHash('alpha', id(1)), `#shell=alpha/${id(1)}`);
    assert.ok(logic.SHELL_HASH.test(`#shell=alpha/${id(1)}`));
    assert.equal(logic.SHELL_HASH.test('#shell=alpha/../x'), false);
  });

  it('reconnects after a dropped link or an absent Node, and not after an end or a refusal', () => {
    for (const code of [1000, 1001, 1006, 1011, 4504]) assert.equal(logic.closeOutcome(code, '').reconnect, true, String(code));
    assert.deepEqual(logic.closeOutcome(4503, ''), { state: 'offline', reconnect: true });
    for (const code of [4400, 4401, 4404, 4409, 4410, 4429]) assert.equal(logic.closeOutcome(code, '').reconnect, undefined, String(code));
    assert.equal(logic.closeOutcome(4410, 'host_stopped').note, 'web.shell.hostEnded');
    assert.equal(logic.closeOutcome(4409, 'tmux_missing').note, 'web.shell.status.tmuxMissing');
    assert.equal(logic.statusKey('ready'), null);
  });
});
