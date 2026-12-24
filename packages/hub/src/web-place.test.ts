import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseHTML } from 'linkedom';

const { createPlace, forgetPlaces, reveal } = await import(new URL('../web/threads.js', import.meta.url).href);

/** The room the page is read through, and where it starts on the screen. */
const ROOM = 400;
const TOP = 60;
const ROW = 50;
const LONG = 600;

/** A list as the page draws one, laid out as a browser would: 50px a row but the one named `long`, and a scroll the rows can cut short. `tab` is what the browser tab keeps. */
function page(tab = new Map<string, string>()) {
  const { document, window } = parseHTML('<main><section><ul></ul></section></main>');
  const scroller: any = document.querySelector('main');
  const list: any = document.querySelector('ul');
  const frames: Array<() => void> = [];
  const leaving: Array<() => void> = [];
  let changed: () => void = () => {};
  let top = 0;
  const heights = (rows: any[]) => rows.reduce((sum, row) => sum + (row.dataset.key === 'long' ? LONG : ROW), 0);
  const all = () => heights([...list.children]);
  const floor = () => parseFloat(scroller.querySelector('.place-floor')?.style.top) || 0;
  /** What a browser makes of a scroll once the page is shorter. */
  const settled = () => (top = Math.max(0, Math.min(top, Math.max(all(), floor() + 1) - ROOM)));
  Object.defineProperty(scroller, 'clientHeight', { get: () => ROOM });
  Object.defineProperty(scroller, 'scrollHeight', { get: () => Math.max(ROOM, all(), floor() + 1) });
  Object.defineProperty(scroller, 'scrollTop', { get: settled, set: (next: number) => { top = next; settled(); scroller.dispatchEvent(new window.Event('scroll')); } });
  window.HTMLElement.prototype.getBoundingClientRect = function (this: any) {
    if (this === scroller) return { top: TOP, bottom: TOP + ROOM };
    const row = this.closest('li');
    const rows = [...list.children];
    const start = TOP - settled() + (row ? heights(rows.slice(0, rows.indexOf(row))) : 0);
    const end = start + (row ? heights([row]) : all());
    return this.localName === 'button' ? { top: end - 40, bottom: end - 10 } : { top: start, bottom: end };
  } as any;
  Object.defineProperty(window.HTMLElement.prototype, 'offsetParent', { get: () => scroller, configurable: true });
  Object.defineProperty(document, 'defaultView', { value: {
    getComputedStyle: () => ({ overflowY: 'auto', overflowX: 'visible' }),
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    MutationObserver: class { constructor(callback: any) { changed = () => callback([{ target: list }]); } observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} },
    addEventListener: (type: string, listener: () => void) => { if (type === 'pagehide') leaving.push(listener); },
    sessionStorage: { getItem: (key: string) => tab.get(key) ?? null, setItem: (key: string, value: string) => tab.set(key, value) },
  } });
  const place = createPlace({ scroller, key: 'place' });
  /** Drawn anew, as every list on the page is; the browser lays out what is left in between. */
  const draw = (names: string[]) => {
    while (list.firstChild) { list.firstChild.remove(); settled(); }
    for (const name of names) {
      const row = document.createElement('li');
      row.dataset.key = name;
      row.append(document.createElement('button'));
      list.append(row);
    }
    changed();
  };
  const row = (name: string): any => [...list.children].find((item: any) => item.dataset.key === name);
  const press = (name: string) => row(name).querySelector('button').dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  return {
    scroller, place, draw, row, press,
    on: (name: string) => row(name).getBoundingClientRect().top as number,
    paint: () => { for (const frame of frames.splice(0)) frame(); },
    leave: () => { for (const listener of leaving) listener(); },
  };
}

const names = Array.from({ length: 40 }, (_, i) => `r${i}`);
const without = (...gone: string[]) => names.filter((name) => !gone.includes(name));

it('leaves the page where it is when a press takes a row away, the last ones included', () => {
  for (const [scrolled, pressed, beside] of [[600, 'r15', 'r14'], [1600, 'r38', 'r37']] as const) {
    const p = page();
    p.draw(names);
    p.scroller.scrollTop = scrolled;
    const before = p.on(beside);
    p.press(pressed);
    p.draw(without(pressed));
    assert.equal(p.on(beside), before);
    assert.equal(p.scroller.scrollTop, scrolled);
  }
});

it('shows from its start what comes in the place of a request longer than the screen', () => {
  const p = page();
  p.draw(['r0', 'long', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9']);
  p.scroller.scrollTop = 400;
  p.press('long');
  p.draw(names);
  assert.equal(p.on('r1'), TOP + 12);
});

it('does not go along with a row that a press sorts to the top', () => {
  const p = page();
  p.draw(names);
  p.scroller.scrollTop = 600;
  const before = p.on('r16');
  p.press('r15');
  p.draw(['r15', ...without('r15')]);
  assert.equal(p.on('r16'), before);
});

it('keeps the line being read as rows arrive above it, and shows them at the top of the page', () => {
  const p = page();
  p.draw(names);
  p.scroller.scrollTop = 620;
  const before = p.on('r13');
  p.draw(['new', ...names]);
  assert.equal(p.on('r13'), before);
  p.scroller.scrollTop = 0;
  p.draw(['newer', 'new', ...names]);
  assert.equal(p.scroller.scrollTop, 0);
});

it('opens another page at its top, and goes back to where this one was left once its rows are here', () => {
  // What is here first is the list's start, or its end: most of what was on the screen, but not where it was.
  for (const [scrolled, first, row] of [[620, names.slice(0, 3), 'r12'], [1580, names.slice(-6), 'r32']] as const) {
    const p = page();
    p.place.turn('list');
    p.draw(names);
    p.paint();
    p.scroller.scrollTop = scrolled;
    const before = p.on(row);
    p.place.turn('other');
    p.draw(names);
    p.paint();
    assert.equal(p.scroller.scrollTop, 0);
    p.place.turn('list');
    p.draw([...first]);
    p.paint();
    // One more has come since, so the same row stands lower.
    p.draw(['new', ...names]);
    assert.equal(p.on(row), before);
  }
});

it('goes back to where it was although the row its screen began with has gone to the top since', () => {
  const p = page();
  p.place.turn('list');
  p.draw(names);
  p.paint();
  p.scroller.scrollTop = 620;
  const before = p.on('r15');
  p.place.turn('other');
  p.draw([]);
  p.paint();
  p.place.turn('list');
  p.draw(['r12', ...without('r12')]);
  p.paint();
  assert.equal(p.on('r15'), before);
});

it('comes back to its place when its rows took long to be read again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const p = page();
  p.draw(names);
  p.scroller.scrollTop = 620;
  p.draw([]);
  t.mock.timers.tick(2_000);
  assert.equal(p.scroller.scrollTop, 0);
  p.draw(names);
  assert.equal(p.scroller.scrollTop, 620);
});

it('is where it was once the browser has loaded the page again, unless somebody signed out', () => {
  const tab = new Map<string, string>();
  const opened = () => {
    const p = page(tab);
    p.place.turn('list');
    p.draw(names);
    p.paint();
    return p;
  };
  const p = opened();
  p.scroller.scrollTop = 620;
  p.leave();
  const again = opened();
  assert.equal(again.scroller.scrollTop, 620);
  forgetPlaces();
  again.leave();
  assert.equal(opened().scroller.scrollTop, 0);
});

it('moves no further than it must to show what a press opened', () => {
  const p = page();
  p.draw(names);
  p.scroller.scrollTop = 600;
  reveal(p.row('r15'));
  assert.equal(p.scroller.scrollTop, 600);
  reveal(p.row('r20'));
  assert.equal(p.on('r20') + ROW, TOP + ROOM - 12);
});
