/**
 * Every conversation on the page is read the same way (ADR-0041): a task's, a side
 * chat's, the Secretary's and the Admin's Secretary's.
 *
 * - A conversation opens at its newest end unless its workspace tab kept a bookmark.
 * - Within FOLLOW_SLACK of the end, it follows what arrives, as a chat does.
 * - Scrolled away from the end, the line being read stays where it is on screen while
 *   the conversation is redrawn, and a round button brings the newest back.
 * - What the Boss sends is shown, wherever the conversation was.
 * - At the end, it stays at the end as its room changes: a phone's keyboard, a box that
 *   grows, requests docked beside it.
 * - While the Boss writes in a field inside the conversation (a Secretary's card), what
 *   arrives does not move it.
 *
 * Only this file reads where a conversation's end is; `pnpm lint` (boss/thread-scroll)
 * keeps any other page script from scrolling to it by itself.
 */

/** Within this many pixels of its end, a conversation follows what arrives. */
export const FOLLOW_SLACK = 48;

const EDITABLE = 'input, textarea, select, [contenteditable]';

/**
 * `scroller` is the element that scrolls; `list` holds the conversation's rows, as its
 * children, in it. A row keeps its place across a redraw by being the same node, or by
 * carrying the same `data-line`. `jump` is the round button, if there is one.
 */
export function createThread({ scroller, list = scroller, jump = null }) {
  const doc = scroller.ownerDocument;
  const view = doc.defaultView;
  /** Go to the newest end at the next redraw: just opened, sent to, or jumped. */
  let pending = true;
  /** At the end the last time it was looked at, so a change of room keeps it there. */
  let pinned = true;
  let lastTop = 0;

  const shown = () => scroller.isConnected !== false && !scroller.closest('[hidden]');

  function atEnd() {
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= FOLLOW_SLACK;
  }

  /** The Boss is writing in a field inside the conversation, as in a Secretary's card. */
  function editing() {
    const active = doc.activeElement;
    return !!active && active !== list && list.contains(active) && !!active.matches?.(EDITABLE);
  }

  /** Where the Boss is reading: the end, or a row and how far down the screen it is. */
  function position() {
    if (pending || (atEnd() && !editing())) return { end: true };
    const top = scroller.getBoundingClientRect().top;
    for (const row of list.children) {
      const box = row.getBoundingClientRect();
      if (box.bottom > top) return { end: false, row, key: row.dataset?.line, offset: box.top - top, y: scroller.scrollTop };
    }
    return { end: false, row: null, key: undefined, offset: 0, y: scroller.scrollTop };
  }

  /** A portable anchor for a workspace tab. No bookmark means follow the newest end. */
  function bookmark() {
    const at = position();
    return at.end ? null : { key: at.key, offset: at.offset, y: at.y };
  }

  function rowAgain(at) {
    if (at.row && at.row.parentNode === list) return at.row;
    if (at.key === undefined) return null;
    return [...list.children].find((child) => child.dataset?.line === at.key) ?? null;
  }

  function restore(at) {
    if (at.end) {
      scroller.scrollTop = scroller.scrollHeight;
    } else {
      const row = rowAgain(at);
      if (row) scroller.scrollTop = scroller.scrollTop + row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - at.offset;
      else scroller.scrollTop = at.y;
    }
    lastTop = scroller.scrollTop;
  }

  function renderJump() {
    if (jump) jump.hidden = !shown() || atEnd();
  }

  /**
   * Redraws the conversation through `redraw`, keeping the Boss where they were reading:
   * at the end, which follows, or at a line, which stays still on screen. A hidden
   * conversation is never moved; it goes to its end once it is shown and drawn again.
   */
  function keep(redraw, bookmark = null) {
    if (!shown()) return redraw();
    const at = bookmark ?? position();
    pending = false;
    const result = redraw();
    restore(at);
    pinned = at.end || atEnd();
    renderJump();
    return result;
  }

  /** The next redraw goes to the newest end: the conversation was opened, or sent to. */
  function follow() {
    pending = true;
  }

  /** The round button: back to the newest, and following again. */
  function toEnd() {
    pending = true;
    pinned = true;
    const smooth = view?.matchMedia?.('(prefers-reduced-motion: no-preference)').matches === true;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: smooth ? 'smooth' : 'instant' });
  }

  scroller.addEventListener('scroll', () => {
    const top = scroller.scrollTop;
    // Scrolled back by the Boss: the end they jumped to, or the one just opened, no longer holds.
    if (top < lastTop) pending = false;
    lastTop = top;
    pinned = atEnd();
    renderJump();
  }, { passive: true });
  jump?.addEventListener('click', toEnd);

  // Its room or its rows changed size without a redraw: a keyboard, a box, a picture loading.
  const Observer = view?.ResizeObserver;
  if (Observer) {
    const observer = new Observer(() => {
      if (!shown()) return;
      if ((pinned || pending) && !editing()) {
        scroller.scrollTop = scroller.scrollHeight;
        lastTop = scroller.scrollTop;
      }
      renderJump();
    });
    observer.observe(scroller);
    if (list !== scroller) observer.observe(list);
  }

  return { atEnd, keep, follow, toEnd, renderJump, bookmark };
}

/** What each row on the page was drawn from. */
const drawn = new WeakMap();

/**
 * Makes `rows` the children of `list`, in order. A row is `{ key, facts, draw }`: `key`
 * is its `data-line`, `facts` everything it shows, compared item by item, and `draw()`
 * makes its node. A row drawn before from the same facts stays the same node, so the
 * browser neither builds nor lays it out again; null facts draw it every time.
 */
export function drawRows(list, rows) {
  const before = new Map();
  for (const child of list.children) if (drawn.has(child)) before.set(child.dataset.line, child);
  const nodes = rows.map((row) => {
    const node = before.get(row.key);
    const facts = node && drawn.get(node);
    return row.facts && facts?.length === row.facts.length && facts.every((fact, at) => fact === row.facts[at]) ? node : null;
  });
  const kept = new Set(nodes);
  let next = list.firstChild;
  rows.forEach((row, at) => {
    while (next && !kept.has(next)) { const after = next.nextSibling; next.remove(); next = after; }
    let node = nodes[at];
    if (!node) { node = row.draw(); drawn.set(node, row.facts); }
    if (node === next) next = next.nextSibling;
    else list.insertBefore(node, next);
  });
  while (next) { const after = next.nextSibling; next.remove(); next = after; }
}
