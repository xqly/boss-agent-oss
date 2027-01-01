import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseHTML } from 'linkedom';
const { addressAt, paging, wordAt } = await import(new URL('../web/shell-touch.js', import.meta.url).href);
const { change, createTyping } = await import(new URL('../web/shell-typing.js', import.meta.url).href);

const wide = (char: string) => char.charCodeAt(0) > 0x2e7f;

/** xterm.js's buffer, from rows of text: one that starts with `~` goes on from the row over it. */
function buffer(cols: number, rows: string[]) {
  const lines = rows.map((row) => {
    const text = row.replace(/^~/, '');
    const cells: { chars: string; width: number }[] = [];
    for (const char of text) {
      cells.push({ chars: char, width: wide(char) ? 2 : 1 });
      if (wide(char)) cells.push({ chars: '', width: 0 });
    }
    assert.ok(cells.length <= cols, row);
    return {
      isWrapped: row.startsWith('~'),
      getCell: (x: number) => ({ getWidth: () => cells[x]?.width ?? 1, getChars: () => cells[x]?.chars ?? '', isInverse: () => 0 }),
      translateToString: () => text,
    };
  });
  return { length: lines.length, baseY: 0, viewportY: 0, cursorX: 0, cursorY: 0, getLine: (y: number) => lines[y] };
}

describe('a finger on the terminal', () => {
  it('takes a web address whole, over the rows it wraps over and those a program broke it into', () => {
    const at = (rows: string[], x: number, y: number) => addressAt(buffer(20, rows), 20, { x, y })?.address ?? null;
    const wrapped = ['看：https://a.exampl', '~e/shop/runs/2?pr=4#a', '~b。完了'];
    for (const [x, y] of [[6, 0], [3, 1], [0, 2]] as const) assert.equal(at(wrapped, x, y), 'https://a.example/shop/runs/2?pr=4#ab');
    assert.equal(at(wrapped, 0, 0), null, 'the words before it are not the address');
    assert.equal(at(wrapped, 4, 2), null, 'nor are those after it');
    const broken = ['  https://a.example/', '  in?client=abc&d=1 ', '  to sign in'];
    assert.equal(at(broken, 5, 0), 'https://a.example/in?client=abc&d=1');
    assert.equal(at(['https://a.example/in', 'and then go on'], 5, 0), 'https://a.example/in', 'the next sentence is not its end');
  });

  it('leaves out the marks that end the sentence an address stands in', () => {
    const at = (row: string) => addressAt(buffer(60, [row]), 60, { x: 12, y: 0 })?.address ?? null;
    assert.equal(at('(see https://a.example/b).'), 'https://a.example/b');
    assert.equal(at('See  https://a.example/b_(c), then'), 'https://a.example/b_(c)');
    assert.equal(at('open file:///etc/passwd now'), null);
  });

  it('chooses the word under it, or the nearest one in the row', () => {
    const word = (x: number) => {
      const found = wordAt(buffer(40, ['cd ~/shop && 跑测试，再看 a_b-c.ts:12']), 40, { x, y: 0 });
      return found && [found.start.x, found.end.x];
    };
    assert.deepEqual(word(5), [3, 8]);
    assert.deepEqual(word(14), [13, 17], 'a Chinese comma ends a word');
    assert.deepEqual(word(28), [26, 36]);
    assert.deepEqual(word(39), [26, 36]);
    assert.equal(wordAt(buffer(40, ['']), 40, { x: 3, y: 0 }), null);
  });

  it('knows a pager from a prompt', () => {
    const term = (row: string, cursorX: number, inverse = false) => {
      const active = { ...buffer(40, ['', row]), cursorX, cursorY: 1 };
      const line = active.getLine;
      active.getLine = (y: number) => (y === 1 ? { ...line(1), getCell: (x: number) => ({ ...line(1)!.getCell(x), isInverse: () => (inverse && x < row.length ? 1 : 0) }) } : line(y)) as any;
      return { rows: 2, buffer: { active } };
    };
    assert.equal(paging(term(':', 1)), true);
    assert.equal(paging(term('(END)', 5, true)), true);
    assert.equal(paging(term('ann@node-a:~$', 14)), false);
    assert.equal(paging(term('', 0)), false);
  });
});

/** A phone's keyboard on the field: each step is what it writes there, and how it says so. */
function keyboard() {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"><textarea></textarea></div></body></html>');
  const field: any = document.querySelector('textarea');
  const sent: string[] = [];
  const pasted: string[] = [];
  let ctrl = false;
  let value = '';
  let cursor = 0;
  /** Letters that the keyboard has not written yet. It drops them when its cursor moves by anything but its own writing. */
  let held = '';
  Object.defineProperties(field, {
    value: { get: () => value, set: (text: string) => { value = text; cursor = text.length; held = ''; } },
    selectionStart: { get: () => cursor },
    selectionEnd: { get: () => cursor },
    setSelectionRange: { value: (at: number) => { cursor = at; held = ''; } },
  });
  createTyping({
    root: document.getElementById('root'), field,
    send: (data: string) => { sent.push(data); const taken = ctrl; ctrl = false; return taken; },
    paste: (text: string) => pasted.push(text),
  });
  const fire = (type: string, fields: Record<string, unknown> = {}) => {
    const event = Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), fields);
    field.dispatchEvent(event);
    return event;
  };
  const become = (text: string, at: number, inputType: string, data: string | null = null) => {
    fire('keydown', { key: 'Unidentified', keyCode: 229 });
    value = text;
    cursor = at;
    fire('input', { inputType, data });
  };
  const ran = () => value.slice(0, value.lastIndexOf('\n') + 1);
  return {
    sent, pasted,
    /** The field's own words, without the lines before them. */
    get words() { return value.slice(ran().length); },
    /** What its last line becomes. */
    writes(words: string, inputType = 'insertCompositionText') { become(ran() + words, ran().length + words.length, inputType, words); },
    /** What goes in where its cursor is, all at once. */
    puts(text: string) { become(value.slice(0, cursor) + text + value.slice(cursor), cursor + text.length, 'insertText', text); },
    holds(letters: string) { held += letters; },
    writesHeld() { const letters = held; held = ''; this.puts(letters); },
    enter() {
      // xterm.js empties its field for an Enter that reaches it.
      if (!fire('keydown', { key: 'Enter', keyCode: 13 }).cancelBubble) field.value = '';
      if (fire('beforeinput', { inputType: 'insertLineBreak', data: null }).defaultPrevented) return;
      value = `${value.slice(0, cursor)}\n${value.slice(cursor)}`;
      cursor++;
      held = '';
      fire('input', { inputType: 'insertLineBreak', data: null });
    },
    erases(characters = 1) { become(value.slice(0, Math.max(0, cursor - characters)) + value.slice(cursor), Math.max(0, cursor - characters), 'deleteContentBackward'); },
    /** Its own cursor keys. */
    goesTo(at: number) { cursor = at; },
    arm() { ctrl = true; },
  };
}

describe('a phone keyboard in the terminal', () => {
  it('has each change in the Shell as it is made, and a word it puts right put right there', () => {
    assert.deepEqual(change('ab你', 'ab好c'), { erased: 1, typed: '好c' });
    const k = keyboard();
    k.writes('g');
    k.writes('gti');
    k.writes('git ');
    assert.deepEqual(k.sent, ['g', 'ti', '\x7f\x7f', 'it ']);
    k.erases(9);
    assert.deepEqual(k.sent.slice(4), ['\x7f'.repeat(5)], 'what was in the Shell before the word could not be erased');
    k.writes('ls');
    assert.equal(k.sent.at(-1), 'ls');
  });

  it('gives Ctrl its letter while the word is still being written, and starts the next one afresh', () => {
    const k = keyboard();
    k.arm();
    k.writes('c');
    assert.deepEqual([k.sent, k.words], [['c'], '']);
    k.writes('l');
    assert.deepEqual(k.sent, ['c', 'l']);
  });

  it('runs a line only for Enter: several lines at once are pasted', () => {
    const k = keyboard();
    k.writes('ls');
    k.enter();
    assert.deepEqual([k.sent, k.pasted, k.words], [['ls', '\r'], [], '']);
    k.writes('rm -r build\nrm -r dist\n', 'insertText');
    k.writes('one line with its end\n', 'insertFromPaste');
    assert.deepEqual(k.sent.slice(2), []);
    assert.deepEqual(k.pasted, ['rm -r build\nrm -r dist\n', 'one line with its end\n']);
  });

  it('keeps the letters that the keyboard holds while Enter runs the line before them', () => {
    const k = keyboard();
    for (const word of ['ls', 'git status', '你好']) {
      k.puts(word);
      k.holds('ec');
      k.enter();
      k.holds('ho');
      k.writesHeld();
      k.enter();
      assert.deepEqual(k.sent.splice(0), [word, '\r', 'echo', '\r']);
    }
    k.erases();
    k.erases();
    k.puts('ls');
    assert.deepEqual(k.sent.splice(0), ['\x7f', '\x7f', 'ls'], 'the Shell may have a line that the keyboard did not write');
  });

  it('gives a keyboard that changes its words a new line for the next one', () => {
    const k = keyboard();
    k.puts('你好');
    for (const letter of 'ls') k.puts(letter);
    k.enter();
    assert.equal(k.words, '', 'or it would take them for one word, and put that right');
  });

  it('changes the open line alone, wherever the keyboard goes in those that ran', () => {
    const k = keyboard();
    k.writes('ls');
    k.enter();
    k.writes('ab');
    k.sent.length = 0;
    k.goesTo(2);
    k.puts('x');
    assert.deepEqual(k.sent.splice(0), ['x']);
    k.writes('ls');
    k.enter();
    k.sent.length = 0;
    k.erases();
    k.erases(4);
    assert.deepEqual(k.sent, ['\x7f', '\x7f']);
  });
});
