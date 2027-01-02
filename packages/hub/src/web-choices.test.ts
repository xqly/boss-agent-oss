import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { parseHTML } from 'linkedom';

const { afterLists, setChoices, wireLists } = await import(new URL('../web/choices.js', import.meta.url).href);

/**
 * The lists the page draws for its selects (ADR-0060). What is guarded: Enter taking another row
 * than the lit one, as a permission mode no one chose, and what arrives while a list is open being
 * lost, or taking the list away with it.
 */

function page() {
  const { document, window, Event } = parseHTML('<html><body><main><select></select></main><aside></aside></body></html>');
  const select: any = document.querySelector('select');
  Object.defineProperty(select, 'value', { value: '', writable: true });
  let focused: any = document.body;
  Object.defineProperty(document, 'activeElement', { get: () => focused });
  const focus = (to: any) => {
    const from = focused;
    focused = to;
    from.dispatchEvent(Object.assign(new Event('focusout', { bubbles: true }), { relatedTarget: to }));
  };
  (window.HTMLElement.prototype as any).focus = function () { focus(this); };
  const options = (...names: string[]) => names.map((name) => Object.assign(document.createElement('option'), { value: name, textContent: name }));
  setChoices(select, options('ask', 'edit', 'auto'), 'edit');
  return { document, Event, select, options, focus, row: (at: number) => select.children[at] as any, lit: () => focused.textContent as string };
}

it('keeps the lit row the one that Enter takes, under a mouse and when the choices change', () => {
  const p = page();
  wireLists(p.document, { opened() {}, closed() {} });
  p.focus(p.row(1));
  const move = (at: number, extra: object) => p.row(at).dispatchEvent(Object.assign(new p.Event('pointermove', { bubbles: true }), { pointerType: 'mouse', movementX: 0, movementY: 0, ...extra }));
  move(2, {});
  assert.equal(p.lit(), 'edit', 'a row that scrolls under a mouse at rest chooses nothing');
  move(2, { movementY: 3 });
  assert.equal(p.lit(), 'auto');
  const drawn = p.row(2);
  setChoices(p.select, p.options('ask', 'edit', 'auto'), 'edit');
  assert.equal(p.row(2) === drawn, true, 'the same choices leave an open list as it is');
  setChoices(p.select, p.options('plan', 'ask', 'edit', 'auto'), 'edit');
  assert.equal(p.lit(), 'auto');
  assert.equal(p.row(3) === p.document.activeElement, true);
});

it('draws what arrived while a list was open once it has closed, and only the last of it', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const p = page();
    const drawn: string[] = [];
    const draw = afterLists(p.document.querySelector('main'), (what: string) => drawn.push(what));
    const beside = afterLists(p.document.querySelector('aside'), (what: string) => drawn.push(what));
    p.focus(p.row(0));
    draw('first');
    draw('second');
    beside('beside');
    p.focus(p.row(1));
    mock.timers.tick(1000);
    assert.deepEqual(drawn, ['beside'], 'the arrows move inside the list, which is still open');
    p.focus(p.select);
    mock.timers.tick(0);
    assert.deepEqual(drawn, ['beside', 'second']);
    draw('third');
    assert.deepEqual(drawn, ['beside', 'second', 'third']);
  } finally {
    mock.timers.reset();
  }
});
