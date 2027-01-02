/**
 * Where the Boss is reading, in a conversation and on every other page. Only this file
 * scrolls the page; `pnpm lint` (boss/thread-scroll, boss/page-place) keeps any other page
 * script from doing it by itself.
 *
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
 * - Opened at a place that was looked for (ADR-0061), it stays there until the Boss scrolls on.
 *
 * Every other page stays where the Boss has it (ADR-0051); see `createPlace`.
 */

/** Within this many pixels of its end, a conversation follows what arrives. */
export const FOLLOW_SLACK = 48;
/** The room a place that was looked for has above and below it. */
const SHOWN_ROOM = 24;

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
  /** The place the conversation was taken to, while the Boss has not scrolled on from it. */
  let held = null;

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
    if (pending || (atEnd() && !editing() && !held)) return { end: true };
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

  /** `from` is where the scroller began on the screen when `at` was taken: what stands above it may have grown since. */
  function restore(at, from = scroller.getBoundingClientRect().top) {
    if (at.end) {
      scroller.scrollTop = scroller.scrollHeight;
    } else {
      const row = rowAgain(at);
      if (row) scroller.scrollTop = scroller.scrollTop + row.getBoundingClientRect().top - from - at.offset;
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
    const from = bookmark ? undefined : scroller.getBoundingClientRect().top;
    pending = false;
    const result = redraw();
    restore(at, from);
    pinned = at.end || atEnd();
    renderJump();
    return result;
  }

  /** The next redraw goes to the newest end: the conversation was opened, or sent to. */
  function follow() {
    pending = true;
    held = null;
  }

  /**
   * Takes the conversation to a place in it, an element or a range, and keeps it in sight until the
   * Boss scrolls on. One that is well in sight already moves nothing.
   */
  function show(place) {
    // The row it was in has been drawn again: nothing moves until it is found there anew.
    if (place.collapsed ?? !place.isConnected) return;
    held = place;
    pending = false;
    for (let at = place.startContainer?.parentElement ?? place.parentElement; at && at !== scroller; at = at.parentElement) bringIn(at, place, SHOWN_ROOM);
    const room = scroller.getBoundingClientRect();
    const top = room.top + (parseFloat(view.getComputedStyle(scroller).scrollPaddingTop) || 0);
    const box = place.getBoundingClientRect();
    if (box.top < top + SHOWN_ROOM || box.bottom > room.bottom - SHOWN_ROOM) {
      scroller.scrollTop += box.top - top - Math.max(0, room.bottom - top - box.height) / 3;
    }
    lastTop = scroller.scrollTop;
    pinned = atEnd();
    renderJump();
  }

  /** The place shown is one like any other again. */
  function release() {
    held = null;
  }

  /** The round button: back to the newest, and following again. */
  function toEnd() {
    pending = true;
    pinned = true;
    held = null;
    const smooth = view?.matchMedia?.('(prefers-reduced-motion: no-preference)').matches === true;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: smooth ? 'smooth' : 'instant' });
  }

  scroller.addEventListener('scroll', () => {
    const top = scroller.scrollTop;
    // Scrolled back by the Boss: the end they jumped to, or the one just opened, no longer holds.
    if (top < lastTop) pending = false;
    if (Math.abs(top - lastTop) > 1) held = null;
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
      if (held) show(held);
      else if ((pinned || pending) && !editing()) {
        scroller.scrollTop = scroller.scrollHeight;
        lastTop = scroller.scrollTop;
      }
      renderJump();
    });
    observer.observe(scroller);
    if (list !== scroller) observer.observe(list);
  }

  return { atEnd, keep, follow, show, release, toEnd, renderJump, bookmark, get held() { return held !== null; } };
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

/**
 * What names a thing across a redraw: a row, a card, a control. An `id` does too. A row that stands
 * under another has its key, and a `data-part` that says what it is: a question, or the row's actions.
 */
const NAMES = ['data-key', 'data-part', 'data-todo', 'data-step', 'data-card', 'data-category', 'data-kind', 'data-topic', 'data-focus',
  'data-status-control', 'data-status-detail', 'data-navigation-key'];
/** Long text is laid out anew when its width changes: each piece of it is told by its order in what holds it. */
const TEXT = '[data-document] > *, [data-document] li, [data-document] tr, [data-topic] li';
const MARKS = ['[id]', ...NAMES.map((name) => `[${name}]`), TEXT].join();
const CONTROLS = 'button, a, summary, input, select, textarea, label, [tabindex]';
/** These scroll a page wherever the focus is, as finding a word on it does. */
const SCROLL_KEYS = ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Tab'];
/** What was pressed holds the page still for this long; then what the screen begins with does. */
const PRESS_MS = 5_000;
/** A page opened again goes to where it was left as its rows arrive, for this long or until the Boss moves it. */
const RETURN_MS = 10_000;
/** A page whose rows are being read again may be empty for this long before it goes to what there is, until they are here. */
const BLANK_MS = 1_000;
/** The room left beside what `reveal` brings into view. */
const REVEAL_ROOM = 12;

/** For each scroller kept by `createPlace`, the function that shows a node in it. */
const kept = new WeakMap();
const forgets = new Set();

/** Somebody signed out: nobody after them is taken to where they were. */
export function forgetPlaces() {
  for (const forget of forgets) forget();
}

/**
 * Keeps a page where the Boss has it, whatever they press and whatever happens elsewhere (ADR-0051):
 *
 * - What was pressed stays where it is on the screen. If the press took it away, or sorted it
 *   elsewhere, what stood beside it stays.
 * - Otherwise what the screen begins with stays, except at the page's top, where what arrives is seen.
 * - A page that gets shorter leaves the screen where it is: `floor` holds the room down to the
 *   screen's end, and gives it back as the Boss scrolls up.
 * - A page opened again is where it was left; one opened for the first time is at its top.
 * - A box inside the page with a scroll of its own, as a file's code has, keeps it when it is drawn again.
 *
 * After a redraw a thing is found again by its `id` or an attribute in NAMES, so every row and every
 * such box that is redrawn carries one. `scroller` holds the pages as its children, and `turn` names
 * the one it shows. What is in `except` does not scroll with the rest, and marks no place; nor does
 * `said`, a page's own line on what a press did, which the page makes room for only at its top. `key`
 * is where the browser tab keeps the places, for the page to find when it is loaded again.
 */
export function createPlace({ scroller, key, except = null, said = null }) {
  const doc = scroller.ownerDocument;
  const view = doc.defaultView;
  const outside = ['details:not([open]) > :not(summary)', except, said].filter(Boolean).join();
  const floor = doc.createElement('div');
  floor.className = 'place-floor';
  floor.setAttribute('aria-hidden', 'true');
  scroller.classList.add('keeps-place');
  scroller.append(floor);

  /** The page shown, by name; null while it scrolls by itself, or not at all. */
  let page = '';
  /** Where each page was left. */
  const left = new Map();
  /** Where the page was when `form` opened at its top: `back` goes there. */
  let detour = null;
  /** Every mark on the page as last laid out, in the order it is read: `{ node, name, y, end, around }`. */
  let marks = [];
  /** What the Boss pressed: `{ control, name, y, end, until }`; `name` is of the mark it is in, if it is in one. */
  let pressed = null;
  /**
   * The place a page opened again is being taken to, and `until` when; `at`, how far down that is once
   * it seems to be there; `framed`, whether the browser has drawn a frame since.
   */
  let returning = null;
  /** The page's own boxes that were scrolled, by name: `{ node, top }`. */
  let boxes = new Map();
  let blankTimer = 0;
  let innerTimer = 0;

  const style = () => view.getComputedStyle(scroller);
  /** Hidden, or at a width where something else scrolls, there is no place to keep. */
  const scrolls = () => page !== null && scroller.clientHeight > 0 && /auto|scroll/.test(style().overflowY);
  /** The height of a phone's bars, which lie over the page. */
  const bars = () => parseFloat(style().scrollPaddingTop) || 0;
  const start = () => scroller.getBoundingClientRect().top - scroller.scrollTop;
  /** How far the page is scrolled. Safari lets a finger pull it past its ends, which is no place on it. */
  const scrolled = () => Math.max(0, Math.min(scroller.scrollTop, scroller.scrollHeight - scroller.clientHeight));
  /** Whether a thing scrolls with the page: a panel in it may be fixed to the screen. */
  const flows = (node) => { while (node && node !== scroller) node = node.offsetParent; return !!node; };

  /** Where a box lies from the page's start, however far that is scrolled. */
  function place(node, from = start()) {
    const box = node.getBoundingClientRect();
    return { y: box.top - from, end: box.bottom - from };
  }

  function scan() {
    const from = start();
    // A card on its way in is drawn beside its place, not in it.
    const moving = new Set((doc.getAnimations?.() ?? []).filter((it) => it.animationName && it.playState === 'running').map((it) => it.effect?.target));
    const found = [];
    const counts = new Map();
    let around = -1;
    let apart = null;
    for (const node of scroller.querySelectorAll(`${MARKS}, ${outside}`)) {
      if (apart?.contains(node)) continue;
      apart = node.hidden || moving.has(node) || node.matches(outside) || node.offsetParent === null ? node : null;
      const { y, end } = place(node, from);
      if (apart || y === end) continue;
      while (around !== -1 && !found[around].node.contains(node)) around = found[around].around;
      const names = NAMES.map((key) => node.getAttribute(key));
      const own = names.some((value) => value !== null) ? names : [found[around]?.name];
      const name = node.id || [node.localName, ...own].join(' ');
      // Those with one name are told apart by their order.
      counts.set(name, (counts.get(name) ?? 0) + 1);
      found.push({ node, name: `${name} ${counts.get(name)}`, y, end, around });
      around = found.length - 1;
    }
    return found;
  }

  /** Which of `before` are still in the order they were in: the others were sorted, ticked or answered away. */
  function inOrder(before, order, apart) {
    const ends = [];
    const previous = [];
    before.forEach(({ name }, i) => {
      if (name === apart || !order.has(name)) return;
      let low = 0;
      let high = ends.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (order.get(before[ends[middle]].name) < order.get(name)) low = middle + 1;
        else high = middle;
      }
      previous[i] = low ? ends[low - 1] : -1;
      ends[low] = i;
    });
    const still = new Set();
    for (let i = ends.at(-1) ?? -1; i !== -1; i = previous[i]) still.add(i);
    return still;
  }

  /** The mark the screen begins with: the first on it, or one that reaches into it from above and holds none of those. */
  function first(all, top, still = null) {
    const from = top + bars();
    const reaches = (i) => i !== -1 && all[i].end > from;
    let above = -1;
    for (let i = 0; i < all.length; i++) {
      if (still && !still.has(i)) continue;
      if (all[i].y <= from) {
        if (reaches(i) || !reaches(above)) above = i;
      } else if (all[i].y < top + scroller.clientHeight) {
        let holder = i;
        while (holder !== -1 && holder !== above) holder = all[holder].around;
        return reaches(above) && holder === -1 ? above : i;
      }
    }
    return above;
  }

  /** Which of `before` is to stay where it is on the screen, and how far it was moved from there. */
  function stays(before, top) {
    const order = new Map(marks.map((mark, i) => [mark.name, i]));
    const still = inOrder(before, order, pressed?.name);
    const answer = (i) => ({ name: before[i].name, by: marks[order.get(before[i].name)].y - before[i].y });
    const seen = pressed && pressed.end > top + bars() && pressed.y < top + scroller.clientHeight;
    const at = seen ? before.findIndex((mark) => mark.name === pressed.name) : -1;
    /** What was pressed began above the screen, and is gone: what stands at `y` in its place is seen from its start. */
    const from = (held, y) => (y < top + held.by + bars() ? { by: Math.min(y - bars() - REVEAL_ROOM, lowest()) - top, over: true } : held);
    if (seen && at === -1 && pressed.control?.isConnected) return { by: place(pressed.control).y - pressed.y };
    if (at !== -1) {
      const near = (step) => {
        let i = at + step;
        while (before[i] && !still.has(i)) i += step;
        return before[i] ? i : -1;
      };
      const [above, below, now] = [near(-1), near(1), order.get(pressed.name)];
      const rose = now !== undefined && above !== -1 && now < order.get(before[above].name);
      const fell = now !== undefined && below !== -1 && now > order.get(before[below].name);
      if (now !== undefined && !rose && !fell) {
        if (pressed.control?.isConnected) return { name: pressed.name, by: place(pressed.control).y - pressed.y };
        // Cut short, it may have ended above the screen.
        const held = answer(at);
        return marks[now].end > top + held.by + bars() ? held : from(held, marks[now].y);
      }
      // What it passed moved to fill its place; what it did not pass stands where it did.
      const beside = (rose ? [below, above] : [above, below]).find((i) => i !== -1);
      if (beside !== undefined) {
        const held = answer(beside);
        if (rose) return held;
        let gone = at;
        while (before[gone].around !== -1 && !order.has(before[before[gone].around].name)) gone = before[gone].around;
        const next = below === -1 ? Infinity : marks[order.get(before[below].name)].y;
        return from(held, beside === below ? next : Math.min(before[gone].y + held.by, next));
      }
    }
    const i = top > FOLLOW_SLACK ? first(before, top, still) : -1;
    return i === -1 ? null : answer(i);
  }

  /** Where the page's own content ends. */
  function contentEnd() {
    let end = 0;
    for (const child of scroller.children) {
      if (child !== floor && child.offsetParent !== null && !(except && child.matches(except))) end = Math.max(end, place(child).end);
    }
    return end;
  }

  /** As far down as the page's own content goes. */
  const lowest = () => Math.max(0, contentEnd() + (parseFloat(style().paddingBottom) || 0) - scroller.clientHeight);
  const blank = () => scrolled() > 0 && contentEnd() <= scrolled() + bars();

  /** Holds the room down to the end of a screen that begins at `top`. */
  const hold = (top) => { floor.style.top = `${Math.ceil(top) + scroller.clientHeight - 1}px`; };

  function go(top) {
    const to = Math.max(0, top);
    hold(to);
    if (scrolled() !== to) scroller.scrollTop = to;
  }

  /**
   * A place on the page: how far down it is, and what is on the screen there, each by its name and
   * how far below the screen's top it begins. Of things within each other the largest that fits the
   * screen stands for the rest. At the page's top, nothing is: whatever has come there since is seen.
   */
  function placeIn(all, top) {
    const seen = [];
    const within = new Set();
    if (top > FOLLOW_SLACK) all.forEach(({ name, y, end, around }, i) => {
      if (!within.has(around)) {
        if (end <= top + bars() || y >= top + scroller.clientHeight || end - y > scroller.clientHeight) return;
        seen.push([name, y - top]);
      }
      within.add(i);
    });
    return { top, seen };
  }

  const here = () => placeIn(marks = scan(), scrolled());

  /** Keeps where the page shown is now. Left again while its rows were still on their way, it keeps the place it had. */
  function leave() {
    if (scrolls() && !returning) left.set(page, { ...here(), boxes: [...boxes].map(([name, { top }]) => [name, top]) });
  }

  /** The page shown now was left as `was`, or is opened for the first time. */
  function open(was) {
    boxes = new Map(was?.boxes.map(([name, top]) => [name, { node: null, top }]));
    bring(was);
  }

  /** Starts taking the page to a place it had, or to its top. */
  function bring(was) {
    pressed = null;
    go(0);
    const to = returning = { top: 0, ...was, until: Date.now() + RETURN_MS, at: null, framed: false };
    // Before the next frame the browser goes to the element the address names, if there is one: no place the Boss chose.
    view.requestAnimationFrame(() => {
      if (returning !== to) return;
      settle();
      to.framed = true;
    });
  }

  /**
   * Takes the page to a place, as far as its rows are here. Most of what was on the screen says where
   * that is: a row that has been sorted to the top since is alone. True when it seems to be there:
   * the end of a list may come before what stands above it, so it is asked again at every change.
   */
  function goTo({ top, seen = [] }) {
    const now = new Map(marks.map(({ name, y }) => [name, y]));
    const tops = seen.filter(([name]) => now.has(name)).map(([name, offset]) => now.get(name) - offset).sort((a, b) => a - b);
    const most = tops.length * 2 >= seen.length;
    const to = Math.max(0, most && tops.length ? tops[tops.length >> 1] : top);
    go(Math.min(to, lowest()));
    return most && lowest() >= to;
  }

  function goBack() {
    returning.at = null;
    const there = goTo(returning);
    returning.at = there ? scrolled() : null;
  }

  /** The page was where it had been left, and something on it has moved since: the Boss moved it, by whatever means. */
  function moved() {
    if (returning?.framed && returning.at !== null) returning = null;
  }

  /** The page has changed: before the screen shows it, it goes back to where the Boss had it. */
  function settle() {
    if (!scrolls()) return;
    const before = marks;
    marks = scan();
    for (const { node, name } of marks) {
      const box = boxes.get(name);
      if (!box || box.node === node) continue;
      box.node = node;
      node.scrollTop = box.top;
    }
    if (returning && Date.now() < returning.until) {
      goBack();
      return;
    }
    returning = null;
    // The field being written in is held for as long as it is.
    if (pressed && Date.now() > pressed.until && !(pressed.control === doc.activeElement && pressed.control.matches(EDITABLE))) pressed = null;
    const top = scrolled();
    const held = stays(before, top);
    // At the top, a request that arrives is seen; a line above what was pressed is made up for, all but the page's own, at the very top.
    const told = top < 1 && said && [...scroller.querySelectorAll(said)].some((line) => line.offsetParent !== null);
    const by = !held || Math.abs(held.by) < 1 || (top <= FOLLOW_SLACK && held.by > (told ? 0 : FOLLOW_SLACK)) ? 0 : held.by;
    go(top + by);
    if (held?.over) pressed = null;
    if (pressed) {
      const mark = marks.find((entry) => entry.name === pressed.name) ?? marks.find((entry) => entry.name === held?.name);
      if (pressed.control?.isConnected) Object.assign(pressed, place(pressed.control));
      else pressed = mark ? { control: null, name: mark.name, y: mark.y, end: mark.end, until: pressed.until } : null;
    }
    if (!blank()) {
      clearTimeout(blankTimer);
      blankTimer = 0;
    } else if (!blankTimer) {
      const was = placeIn(before, top);
      blankTimer = setTimeout(() => {
        blankTimer = 0;
        if (!scrolls() || !blank()) return;
        returning = { ...was, until: Date.now() + RETURN_MS, framed: true };
        goBack();
      }, BLANK_MS);
    }
  }

  function press(event) {
    returning = null;
    pressed = null;
    const control = event.target.closest?.(CONTROLS);
    if (!control || !scrolls()) return;
    if (!flows(control) || (except && control.closest(except))) return;
    marks = scan();
    const mark = marks.findLast((entry) => entry.node.contains(control));
    pressed = { control, name: mark?.name, ...place(control), until: Date.now() + PRESS_MS };
  }

  // Back and Forward: here too the browser goes to what the address names, as `#nodes` names the sidebar's list.
  view.addEventListener('popstate', () => {
    const [was, to] = [page, returning];
    const at = scrolls() && (to ?? here());
    if (at) view.requestAnimationFrame(() => {
      if (page !== was || (returning && returning !== to) || !scrolls()) return;
      marks = scan();
      goTo(at);
    });
  });

  const changed = () => { if (!doc.hidden) settle(); };
  const changes = new view.MutationObserver((records) => { if (records.some((record) => record.target !== floor)) changed(); });
  const watch = () => changes.observe(scroller, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'open'] });
  const sizes = new view.ResizeObserver(changed);
  for (const node of [scroller, ...scroller.children]) sizes.observe(node);
  watch();
  doc.addEventListener('visibilitychange', changed);
  for (const type of ['pointerdown', 'keydown', 'click', 'change']) scroller.addEventListener(type, press, { capture: true, passive: true });
  scroller.addEventListener('pointercancel', () => { pressed = null; }, { capture: true, passive: true });
  // The Boss scrolls: a page still on its way back goes no further.
  for (const type of ['wheel', 'touchmove']) scroller.addEventListener(type, () => { returning = null; }, { capture: true, passive: true });
  doc.addEventListener('keydown', ({ key, ctrlKey, metaKey }) => {
    if (SCROLL_KEYS.includes(key) || (key === 'f' && (ctrlKey || metaKey))) returning = null;
  }, { capture: true, passive: true });
  scroller.addEventListener('scroll', (event) => {
    if (event.target === scroller) {
      if (returning && Math.abs(scrolled() - returning.at) > 1) moved();
      if (page !== null) hold(scrolled());
      return;
    }
    // A box inside the page scrolled: only what is in it moved, and not because the page changed.
    const box = marks.find((mark) => mark.node === event.target);
    if (box) {
      if (boxes.get(box.name)?.top !== box.node.scrollTop) moved();
      boxes.set(box.name, { node: box.node, top: box.node.scrollTop });
    }
    clearTimeout(innerTimer);
    innerTimer = setTimeout(() => { if (scrolls()) marks = scan(); }, 100);
  }, { capture: true, passive: true });

  forgets.add(() => { left.clear(); page = null; });
  try {
    for (const [name, was] of JSON.parse(view.sessionStorage.getItem(key)) ?? []) left.set(name, was);
    if (left.has(page)) open(left.get(page));
  } catch { /* Nothing kept, or nothing reachable: every page opens at its top. */ }
  view.addEventListener('pagehide', () => {
    leave();
    try { view.sessionStorage.setItem(key, JSON.stringify([...left])); } catch { /* Refused: as if nothing were kept. */ }
  });

  kept.set(scroller, (node, where) => {
    if (!scrolls() || !flows(node)) return false;
    settle();
    returning = null;
    const { y, end } = place(node);
    const top = scrolled();
    const from = top + Math.max(bars() + REVEAL_ROOM, parseFloat(view.getComputedStyle(node).scrollMarginTop) || 0);
    const to = top + scroller.clientHeight - REVEAL_ROOM;
    const by = where === 'start' || y < from ? y - from : where === 'center' ? Math.min(y - from, (y + end - from - to) / 2) : Math.min(y - from, Math.max(0, end - to));
    go(by > 0 ? Math.min(top + by, Math.max(top, lowest())) : top + by);
    return true;
  });

  return {
    /**
     * Another page is about to show, by name: this one's place is kept for when it opens again.
     * With `top`, the page opens at its top however it was left. True when it goes back to
     * where something was being read. Call it before the pages change.
     */
    turn(next, { top = false } = {}) {
      const read = (was) => !!was && (was.top > 0 || was.boxes.length > 0);
      if (next === page && !top) return read({ top: scrolled(), boxes: [...boxes] });
      leave();
      const to = top ? undefined : left.get(next);
      page = next;
      marks = [];
      detour = null;
      clearTimeout(blankTimer);
      blankTimer = 0;
      changes.disconnect();
      if (page !== null) watch();
      open(to);
      return read(to);
    },
    /** `form` is about to open at the page's top, over what is being read. */
    away(form) {
      detour ??= { ...(returning ?? here()), form };
      bring(null);
    },
    /** The form is about to close: the page goes back to where it was, unless the Boss has read on past the form. */
    back() {
      if (detour && place(detour.form).end > scrolled() + bars()) bring(detour);
      detour = null;
    },
  };
}

/**
 * Shows what a press opened or an address names, its page moving no further than it must; `where`
 * can be `start` or `center`. What stands in no kept page, as a heading in a conversation or a
 * choice in a list does, is shown by the boxes it is in.
 */
export function reveal(node, where = 'near') {
  if (node?.offsetParent === null) return;
  for (let at = node?.parentElement; at; at = at.parentElement) {
    if (kept.get(at)?.(node, where)) return;
    bringIn(at, node);
  }
  node?.scrollIntoView?.({ block: where === 'near' ? 'nearest' : where });
}

/** Moves a row of controls that is wider than its box, or a list that is taller, until `node` is in it, with `room` beside it. */
function bringIn(box, node, room = 0) {
  const [wide, tall] = [box.scrollWidth > box.clientWidth, box.scrollHeight > box.clientHeight];
  if (!wide && !tall) return;
  const { overflowX, overflowY } = box.ownerDocument.defaultView.getComputedStyle(box);
  const [at, around] = [node.getBoundingClientRect(), box.getBoundingClientRect()];
  if (wide && /auto|scroll/.test(overflowX) && at.width < around.width) box.scrollLeft += Math.min(0, at.left - room - around.left) || Math.max(0, at.right + room - around.right);
  if (tall && /auto|scroll/.test(overflowY) && at.height < around.height) box.scrollTop += Math.min(0, at.top - room - around.top) || Math.max(0, at.bottom + room - around.bottom);
}

/** Opens a box of code with `line` near its top. Its lines are as tall as each other, drawn or not. */
export function showLine(box, line) {
  const height = parseFloat(box.ownerDocument.defaultView?.getComputedStyle?.(box).lineHeight) || 22.4;
  box.scrollTop = Math.max(0, line - 3) * height;
}
