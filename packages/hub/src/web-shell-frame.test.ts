import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseHTML } from 'linkedom';
const { keySequence, startShellFrame, withControl } = await import(new URL('../web/shell-bridge.js', import.meta.url).href);

/** A cell of the fake terminal, in pixels. */
const CELL = { width: 10, height: 20 };
const bytes = (text: string) => new TextEncoder().encode(text).buffer;
/** How tmux begins to draw a Shell for a terminal it meets. */
const TMUX = '\x1b[?1h\x1b=\x1b[H\x1b[2J';

/** Enough of xterm.js to watch what the bridge asks of it. Each line end moves a line into its history. */
class FakeTerminal {
  static strings = { promptLabel: '', tooMuchOutput: '' };
  static last: FakeTerminal | null = null;
  cols = 80;
  rows = 24;
  buffer = { active: { type: 'normal', baseY: 0, viewportY: 0, cursorX: 0, cursorY: 0 } };
  modes = { applicationCursorKeysMode: false, mouseTrackingMode: 'none' };
  options: any;
  written: string[] = [];
  pasted: string[] = [];
  focused = 0;
  selection = '';
  handlers: Record<string, (value?: any) => void> = {};
  element: any = null;
  textarea = { label: '', setAttribute(_name: string, value: string) { this.label = value; } };
  constructor(options: any) {
    this.options = options;
    FakeTerminal.last = this;
  }
  open(container: any) {
    const screen = container.ownerDocument.createElement('div');
    screen.className = 'xterm-screen';
    container.append(screen);
    this.element = container;
    this.lay();
  }
  lay() { Object.assign(this.element.querySelector('.xterm-screen').style, { width: `${this.cols * CELL.width}px`, height: `${this.rows * CELL.height}px` }); }
  attachCustomWheelEventHandler() {}
  attachCustomKeyEventHandler() {}
  onData(handler: (value: string) => void) { this.handlers.data = handler; }
  onBinary(handler: (value: string) => void) { this.handlers.binary = handler; }
  onResize(handler: (value: any) => void) { this.handlers.resize = handler; }
  onSelectionChange(handler: () => void) { this.handlers.selection = handler; }
  onRender(handler: () => void) { const other = this.handlers.render; this.handlers.render = () => { other?.(); handler(); }; }
  onCursorMove() {}
  write(data: Uint8Array | string, done?: () => void) {
    const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
    if (text) this.written.push(text);
    const { active } = this.buffer;
    const following = active.viewportY === active.baseY;
    if (text === '\x1bc') active.baseY = active.viewportY = 0;
    active.baseY += text.split('\n').length - 1;
    if (following || text === '\x1bc') active.viewportY = active.baseY;
    done?.();
  }
  scrollLines(lines: number) {
    const { active } = this.buffer;
    active.viewportY = Math.max(0, Math.min(active.baseY, active.viewportY + lines));
  }
  scrollToBottom() { this.scrollLines(Infinity); }
  resize(cols: number, rows: number) {
    Object.assign(this, { cols, rows });
    this.lay();
    this.handlers.resize?.({ cols, rows });
  }
  input(data: string) { this.handlers.data!(data); }
  paste(text: string) { this.pasted.push(text); }
  focus() { this.focused++; }
  hasSelection() { return this.selection !== ''; }
  getSelection() { return this.selection; }
}

function frame() {
  const { document } = parseHTML('<!doctype html><html><body><div id="terminal"></div></body></html>');
  const room = { width: 1000 + 14, height: 600 };
  const container: any = document.getElementById('terminal');
  Object.defineProperties(container, { clientWidth: { get: () => room.width }, clientHeight: { get: () => room.height } });
  const posted: any[] = [];
  const parent = { postMessage: (message: any, origin: string) => posted.push({ ...message, origin }) };
  let listener: ((event: any) => void) | null = null;
  let timers: { at: number; run: () => void }[] = [];
  let now = 0;
  const window: any = {
    location: { origin: 'https://hub.example' },
    parent, document, innerWidth: 400, innerHeight: 700,
    addEventListener: (type: string, handler: (event: any) => void) => { if (type === 'message') listener = handler; },
    getComputedStyle: () => ({ getPropertyValue: () => '0px' }),
    setTimeout: (run: () => void, ms: number) => { const timer = { at: now + ms, run }; timers.push(timer); return timer; },
    clearTimeout: (timer: any) => { timers = timers.filter((other) => other !== timer); },
  };
  FakeTerminal.last = null;
  const started = startShellFrame({ window, document, Terminal: FakeTerminal });
  const send = (data: any, from: { origin?: string; source?: any } = {}) => listener!({ origin: from.origin ?? 'https://hub.example', source: from.source ?? parent, data: { boss: 'shell', v: 1, ...data } });
  const of = (type: string) => posted.filter((message) => message.type === type);
  const pass = (ms: number) => {
    now += ms;
    const due = timers.filter((timer) => timer.at <= now);
    timers = timers.filter((timer) => timer.at > now);
    for (const timer of due) timer.run();
  };
  return { document, posted, of, send, started, room, pass };
}

const init = { type: 'init', theme: { background: '#171717' }, fontFamily: 'monospace', fontSize: 13, label: 'Shell input' };

describe('the Shell frame', () => {
  it('does nothing when it is not framed, and speaks only to the page that framed it', () => {
    const { document } = parseHTML('<html><body><div id="terminal"></div></body></html>');
    const alone: any = { location: { origin: 'https://hub.example' }, addEventListener() {} };
    alone.parent = alone;
    assert.equal(startShellFrame({ window: alone, document, Terminal: FakeTerminal }), null);

    const f = frame();
    assert.deepEqual(f.of('ready').map((message) => message.origin), ['https://hub.example']);
    f.send(init, { origin: 'https://evil.example' });
    f.send(init, { source: {} });
    assert.equal(FakeTerminal.last, null, 'a message from elsewhere opened the terminal');
    f.send({ ...init, visible: true });
    assert.ok(FakeTerminal.last);
  });

  it('opens xterm.js with the page\'s words and colours, and never links out on its own', () => {
    const f = frame();
    f.send({ ...init, visible: true });
    const term = FakeTerminal.last!;
    assert.equal(FakeTerminal.strings.promptLabel, 'Shell input');
    assert.equal(term.options.scrollback, 10_000);
    assert.equal(term.options.theme.background, '#171717');
    assert.equal(f.document.body.style.background, '#171717');
    assert.equal(term.options.linkHandler.activate(), undefined);
    f.send({ type: 'label', label: 'Shell 输入' });
    assert.deepEqual([FakeTerminal.strings.promptLabel, term.textarea.label], ['Shell 输入', 'Shell 输入']);
    f.send({ type: 'theme', theme: { background: '#ffffff' } });
    assert.equal(term.options.theme.background, '#ffffff');
  });

  it('fits only while it shows, and never to a sliver that would shrink the Shell', () => {
    const f = frame();
    f.send({ ...init, visible: false });
    assert.deepEqual(f.of('opened').map(({ cols, rows }) => [cols, rows]), [[80, 24]]);
    f.send({ type: 'visibility', visible: true });
    assert.deepEqual(f.of('resize').map(({ cols, rows }) => [cols, rows]), [[100, 30]]);
    Object.assign(f.room, { width: 30, height: 20 });
    f.send({ type: 'visibility', visible: true });
    assert.equal(f.of('resize').length, 1);
    Object.assign(f.room, { width: 500 + 14, height: 600 });
    f.send({ type: 'text', wrap: false });
    assert.deepEqual(f.of('resize').slice(1).map(({ cols, rows }) => [cols, rows]), [[120, 30]], 'long lines were broken at the screen\'s edge');
  });

  it('draws a connection\'s history and screen together, tells the page how much, and counts afresh for the next', () => {
    const f = frame();
    f.send({ ...init, visible: true });
    const term = FakeTerminal.last!;
    f.send({ type: 'reset' });
    f.send({ type: 'output', data: bytes('old line\r\n'.repeat(7000)) });
    f.pass(200);
    assert.equal(term.written.length, 0, 'the history was drawn without its screen');
    f.send({ type: 'output', data: bytes(`${TMUX}prompt`) });
    f.pass(50);
    assert.deepEqual(term.written.map((text) => text.slice(0, 8)), ['\x1bc', 'old line', TMUX.slice(0, 8)]);
    assert.deepEqual(f.of('processed').map((message) => message.bytes), [70_000]);
    f.send({ type: 'output', data: 'not bytes' });
    f.send({ type: 'output', data: bytes('more') });
    assert.equal(term.written.at(-1), 'more');
    // One whose drawing never comes is shown as far as it came.
    f.send({ type: 'reset' });
    f.send({ type: 'output', data: bytes('x'.repeat(65 * 1024)) });
    f.pass(1_500);
    assert.deepEqual(f.of('processed').map((message) => message.bytes), [70_000, 65 * 1024]);
  });

  it('asks for the whole history once the Boss scrolls back to where tmux may have left lines out, and holds the place', () => {
    const f = frame();
    f.send({ ...init, visible: true });
    const term = FakeTerminal.last!;
    const back = (lines: number) => { term.scrollLines(-lines); term.handlers.render!(); };
    f.send({ type: 'reset' });
    f.send({ type: 'output', data: bytes(`${'history\r\n'.repeat(200)}${TMUX}`) });
    f.pass(50);
    f.send({ type: 'output', data: bytes('\r\n'.repeat(term.rows - 1)) });
    back(5);
    assert.deepEqual([f.of('place').map(({ newest }) => newest), f.of('history').length], [[false], 0], 'asked, though less than a screen had passed');
    f.send({ type: 'newest' });
    term.handlers.render!();
    f.send({ type: 'output', data: bytes('\r\n') });
    back(5);
    back(3);
    assert.equal(f.of('history').length, 1);
    // What comes has lines this one had not.
    f.send({ type: 'reset' });
    f.send({ type: 'output', data: bytes(`${'history\r\n'.repeat(900)}${TMUX}`) });
    f.pass(50);
    const { active } = term.buffer;
    assert.deepEqual([active.baseY, active.baseY - active.viewportY], [900, 8]);
    back(1);
    assert.equal(f.of('history').length, 1, 'asked again for what it has');
  });

  it('sends the extra keys as the terminal\'s mode wants them, and Ctrl once', () => {
    const f = frame();
    f.send({ ...init, visible: true });
    const term = FakeTerminal.last!;
    f.send({ type: 'key', key: 'up' });
    term.modes.applicationCursorKeysMode = true;
    f.send({ type: 'key', key: 'up' });
    f.send({ type: 'key', key: 'escape' });
    f.send({ type: 'key', key: '|' });
    f.send({ type: 'key', key: 'nonsense' });
    assert.deepEqual(f.of('data').map(({ data }) => data), ['\x1b[A', '\x1bOA', '\x1b', '|']);
    f.send({ type: 'ctrl', armed: true });
    term.handlers.data!('c');
    term.handlers.data!('c');
    assert.deepEqual(f.of('data').slice(-2).map(({ data }) => data), ['\x03', 'c']);
    assert.deepEqual(f.of('ctrl').map(({ armed }) => armed), [false]);
    f.send({ type: 'paste', text: '多行\n文本' });
    assert.deepEqual(term.pasted, ['多行\n文本']);
  });
});

describe('Shell keys', () => {
  it('match what xterm sends for them', () => {
    assert.deepEqual(['up', 'down', 'right', 'left'].map((key) => keySequence(key, false)), ['\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D']);
    assert.deepEqual(['up', 'down', 'right', 'left'].map((key) => keySequence(key, true)), ['\x1bOA', '\x1bOB', '\x1bOC', '\x1bOD']);
    assert.equal(keySequence('left', true, true), '\x1b[1;5D');
    assert.equal(keySequence('tab', false), '\t');
    assert.equal(keySequence('enter', false), null);
    assert.deepEqual(['a', 'C', 'z', '[', '\\', ']', '^', '_', ' ', '@', '?'].map(withControl), ['\x01', '\x03', '\x1a', '\x1b', '\x1c', '\x1d', '\x1e', '\x1f', '\x00', '\x00', '\x7f']);
    assert.equal(withControl('1'), null);
    assert.equal(withControl('ab'), null);
    assert.equal(withControl('汉'), null);
  });
});
