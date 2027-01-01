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
  createTyping({
    root: document.getElementById('root'), field,
    send: (data: string) => { sent.push(data); const taken = ctrl; ctrl = false; return taken; },
    paste: (text: string) => pasted.push(text),
  });
  const fire = (type: string, fields: Record<string, unknown> = {}) => field.dispatchEvent(Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), fields));
  return {
    sent, pasted,
    /** The field's own words, without what stands for all before them. */
    get words() { return field.value.slice(1); },
    /** What the field becomes, from the words on. */
    writes(words: string, inputType = 'insertCompositionText') {
      fire('keydown', { key: 'Unidentified', keyCode: 229 });
      field.value = field.value[0] + words;
      fire('input', { inputType });
    },
    erasesAll() {
      field.value = '';
      fire('input', { inputType: 'deleteContentBackward' });
    },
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
    k.erasesAll();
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
    k.writes('ls\n', 'insertLineBreak');
    assert.deepEqual([k.sent, k.pasted, k.words], [['ls', '\r'], [], '']);
    k.writes('rm -r build\nrm -r dist\n', 'insertText');
    k.writes('one line with its end\n', 'insertFromPaste');
    assert.deepEqual(k.sent.slice(2), []);
    assert.deepEqual(k.pasted, ['rm -r build\nrm -r dist\n', 'one line with its end\n']);
  });
});
