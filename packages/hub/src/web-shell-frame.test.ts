import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseHTML } from 'linkedom';
const { keySequence, startShellFrame, withControl } = await import(new URL('../web/shell-bridge.js', import.meta.url).href);

/** Enough of xterm.js to watch what the bridge asks of it. */
class FakeTerminal {
  static strings = { promptLabel: '', tooMuchOutput: '' };
  static last: FakeTerminal | null = null;
  cols = 80;
  rows = 24;
  buffer = { active: { type: 'normal' } };
  modes = { applicationCursorKeysMode: false };
  options: any;
  written: Uint8Array[] = [];
  pasted: string[] = [];
  resets = 0;
  focused = 0;
  selection = '';
  handlers: Record<string, (value: any) => void> = {};
  wheel: ((event: any) => boolean) | null = null;
  key: ((event: any) => boolean) | null = null;
  textarea = { label: '', setAttribute(_name: string, value: string) { this.label = value; } };
  constructor(options: any) {
    this.options = options;
    FakeTerminal.last = this;
  }
  loadAddon(addon: any) { addon.term = this; }
  open() {}
  attachCustomWheelEventHandler(handler: (event: any) => boolean) { this.wheel = handler; }
  attachCustomKeyEventHandler(handler: (event: any) => boolean) { this.key = handler; }
  onData(handler: (value: string) => void) { this.handlers.data = handler; }
  onBinary(handler: (value: string) => void) { this.handlers.binary = handler; }
  onResize(handler: (value: any) => void) { this.handlers.resize = handler; }
  onSelectionChange(handler: () => void) { this.handlers.selection = handler; }
  write(bytes: Uint8Array, done: () => void) { this.written.push(bytes); done(); }
  reset() { this.resets++; }
  input(data: string) { this.handlers.data!(data); }
  paste(text: string) { this.pasted.push(text); }
  focus() { this.focused++; }
  hasSelection() { return this.selection !== ''; }
  getSelection() { return this.selection; }
}

class FakeFit {
  term: FakeTerminal | null = null;
  proposal: { cols: number; rows: number } | undefined = { cols: 100, rows: 30 };
  proposeDimensions() { return this.proposal; }
  fit() {
    const { cols, rows } = this.proposal!;
    this.term!.cols = cols;
    this.term!.rows = rows;
    this.term!.handlers.resize?.({ cols, rows });
  }
}

function frame() {
  const { document } = parseHTML('<!doctype html><html><body><div id="terminal"></div></body></html>');
  const posted: any[] = [];
  const parent = { postMessage: (message: any, origin: string) => posted.push({ ...message, origin }) };
  let listener: ((event: any) => void) | null = null;
  const fits: FakeFit[] = [];
  const window: any = {
    location: { origin: 'https://hub.example' },
    parent,
    addEventListener: (type: string, handler: (event: any) => void) => { if (type === 'message') listener = handler; },
  };
  FakeTerminal.last = null;
  const started = startShellFrame({ window, document, Terminal: FakeTerminal, FitAddon: class extends FakeFit { constructor() { super(); fits.push(this); } } });
  const send = (data: any, from: { origin?: string; source?: any } = {}) => listener!({ origin: from.origin ?? 'https://hub.example', source: from.source ?? parent, data: { boss: 'shell', v: 1, ...data } });
  const of = (type: string) => posted.filter((message) => message.type === type);
  return { document, posted, of, send, started, get fit() { return fits.at(-1)!; } };
}

const init = { type: 'init', theme: { background: '#171717' }, fontFamily: 'monospace', fontSize: 13, label: 'Shell input' };

describe('the Shell frame', () => {
  it('does nothing when it is not framed, and speaks only to the page that framed it', () => {
    const { document } = parseHTML('<html><body><div id="terminal"></div></body></html>');
    const alone: any = { location: { origin: 'https://hub.example' }, addEventListener() {} };
    alone.parent = alone;
    assert.equal(startShellFrame({ window: alone, document, Terminal: FakeTerminal, FitAddon: FakeFit }), null);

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
    f.fit.proposal = { cols: 2, rows: 1 };
    f.send({ type: 'visibility', visible: true });
    f.fit.proposal = undefined;
    f.send({ type: 'visibility', visible: true });
    assert.equal(f.of('resize').length, 1);
  });

  it('draws output, tells the page how much it has drawn, and starts over on a reset', () => {
    const f = frame();
    f.send({ ...init, visible: true });
    const term = FakeTerminal.last!;
    f.send({ type: 'output', data: new Uint8Array(70 * 1024).buffer });
    assert.equal(term.written.length, 1);
    assert.deepEqual(f.of('processed').map(({ bytes }) => bytes), [70 * 1024]);
    f.send({ type: 'output', data: 'not bytes' });
    assert.equal(term.written.length, 1);
    f.send({ type: 'reset' });
    f.send({ type: 'output', data: new Uint8Array(65 * 1024).buffer });
    assert.equal(term.resets, 1);
    assert.deepEqual(f.of('processed').map(({ bytes }) => bytes), [70 * 1024, 65 * 1024]);
  });

  it('sends the extra keys as the terminal\'s mode wants them, and Ctrl once', () => {
    const f = frame();
    f.send({ ...init, visible: true });
    const term = FakeTerminal.last!;
    f.send({ type: 'key', key: 'up' });
    term.modes.applicationCursorKeysMode = true;
    f.send({ type: 'key', key: 'up' });
    f.send({ type: 'key', key: 'escape' });
    f.send({ type: 'key', key: 'nonsense' });
    assert.deepEqual(f.of('data').map(({ data }) => data), ['\x1b[A', '\x1bOA', '\x1b']);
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
    assert.equal(keySequence('tab', false), '\t');
    assert.equal(keySequence('enter', false), null);
    assert.deepEqual(['a', 'C', 'z', '[', '\\', ']', '^', '_', ' ', '@', '?'].map(withControl), ['\x01', '\x03', '\x1a', '\x1b', '\x1c', '\x1d', '\x1e', '\x1f', '\x00', '\x00', '\x7f']);
    assert.equal(withControl('1'), null);
    assert.equal(withControl('ab'), null);
    assert.equal(withControl('汉'), null);
  });
});
