/**
 * A finger on the terminal (ADR-0058). xterm.js 6 is made for a mouse: a finger neither scrolls
 * it nor chooses text in it.
 *
 * - A drag scrolls: what the Shell has printed, a pager's text by its arrow keys, or whatever a
 *   program that follows the mouse makes of a wheel. Let go, it runs on and slows down.
 * - A tap opens the keyboard. On a web address it chooses the address instead.
 * - A long press chooses a word; the finger that stays down chooses on, and two handles move the
 *   ends afterwards.
 * - Two fingers size the text.
 *
 * The page names what can be done with the chosen text: this document holds no words.
 */

/** A finger may stray this far and still be pressing. */
const SLOP = 8;
const HOLD_MS = 450;
/** A finger that has rested this long before it lifts throws nothing. */
const REST_MS = 60;
/** What is thrown keeps this much of its speed each 16 ms, and stops under this many pixels a millisecond: a row at a time, slower is a stutter. */
const FRICTION = 0.972;
const SLOWEST = 0.08;
/** Choosing text past the first or the last row scrolls, a row at a time: the room round the text is this wide. */
const EDGE = 4;
const EDGE_STEP_MS = 60;
/** A turn of a mouse's wheel moves most programs three rows. */
const WHEEL_ROWS = 3;
/** The rows an address may wrap over, either way from the finger. */
const REACH = 30;
/** A program that breaks its own lines may leave this much room at their end. */
const LOOSE_END = 4;

const ADDRESS = /https?:\/\/[\w\-.~:/?#[\]@!$&'()*+,;=%]+/gi;
const ADDRESS_ONLY = /^[\w\-.~:/?#[\]@!$&'()*+,;=%]+$/;
/** A mark that the rest of an address has, and a plain word that follows one has not. */
const ADDRESS_MARK = /[/?&=%#]/;
/** What ends a word: space, quotes, brackets, and the marks between Chinese clauses. */
const BREAK = /[\s"'`()[\]{}<>|;,，。；、：！？（）「」『』【】《》“”‘’\u2500-\u257f]/;

/** The characters of rows `first` to `last`, and the cell each of them stands in. */
function read(buffer, cols, first, last) {
  let text = '';
  const cells = [];
  for (let y = first; y <= last; y++) {
    const line = buffer.getLine(y);
    for (let x = 0; line && x < cols; x++) {
      const cell = line.getCell(x);
      const width = cell?.getWidth() ?? 1;
      // The right half of a wide character is a cell of its own, with nothing in it.
      if (width === 0) continue;
      const chars = cell?.getChars() || ' ';
      for (let i = 0; i < chars.length; i++) cells.push({ x, y, width });
      text += chars;
    }
  }
  return { text, cells };
}

const at = (cells, { x, y }) => cells.findIndex((cell) => cell.y === y && x >= cell.x && x < cell.x + cell.width);

/** The rows a line is wrapped over, around row `y`. */
function wrapped(buffer, y) {
  let first = y;
  let last = y;
  while (first > 0 && y - first < REACH && buffer.getLine(first)?.isWrapped) first--;
  while (last - y < REACH && buffer.getLine(last + 1)?.isWrapped) last++;
  return [first, last];
}

/** The word in a cell, as its first and last cells, or null where there is none. */
export function wordAt(buffer, cols, place) {
  const { text, cells } = read(buffer, cols, ...wrapped(buffer, place.y));
  let index = at(cells, place);
  if (index < 0) return null;
  if (!text[index].trim()) {
    // A finger is wider than a letter: the nearest one in the row will do.
    const near = cells.flatMap((cell, i) => (cell.y === place.y && text[i].trim() ? [i] : []));
    if (near.length === 0) return null;
    index = near.reduce((best, i) => (Math.abs(cells[i].x - place.x) < Math.abs(cells[best].x - place.x) ? i : best));
  }
  let start = index;
  let end = index;
  if (!BREAK.test(text[index])) {
    while (start > 0 && !BREAK.test(text[start - 1])) start--;
    while (end < text.length - 1 && !BREAK.test(text[end + 1])) end++;
  }
  return { start: cells[start], end: cells[end] };
}

/** An address without the marks that end the sentence it stands in. */
function trimmed(address) {
  let kept = address;
  for (;;) {
    const last = kept.at(-1);
    const opens = { ')': '(', ']': '[' }[last];
    const alone = opens && kept.split(last).length > kept.split(opens).length;
    if (!alone && !/[.,;:!?'*]/.test(last)) return kept;
    kept = kept.slice(0, -1);
  }
}

/**
 * The web address in a cell: its first and last cells, and the address whole. One wraps over
 * several rows on a phone, and a program that breaks its own lines, as an agent's sign-in does,
 * leaves each part on a line of its own.
 */
export function addressAt(buffer, cols, place) {
  const rowOf = (y) => {
    const { text, cells } = read(buffer, cols, y, y);
    const from = text.length - text.trimStart().length;
    const to = text.trimEnd().length;
    return { text: text.slice(from, to), cells: cells.slice(from, to), from, full: to > 0 && cells[to - 1].x + cells[to - 1].width >= cols - LOOSE_END };
  };
  /** Whether row `y` may go on with what the one over it holds. */
  const goesOn = (y) => {
    if (buffer.getLine(y)?.isWrapped) return true;
    const over = rowOf(y - 1);
    const row = rowOf(y);
    const [word] = row.text.split(' ', 1);
    return over.full && row.from <= over.from + LOOSE_END && ADDRESS_ONLY.test(word) && !/^https?:/i.test(word)
      && (word === row.text || ADDRESS_MARK.test(word));
  };
  let first = place.y;
  let last = place.y;
  while (first > 0 && place.y - first < REACH && goesOn(first)) first--;
  while (last - place.y < REACH && last + 1 < buffer.length && goesOn(last + 1)) last++;
  let text = '';
  const cells = [];
  for (let y = first; y <= last; y++) {
    const row = rowOf(y);
    text += row.text;
    cells.push(...row.cells);
    // Two words on one wrapped line may have had a space at the row's end.
    if (y < last && buffer.getLine(y + 1)?.isWrapped && row.cells.length > 0 && row.cells.at(-1).x + row.cells.at(-1).width < cols) {
      text += ' ';
      cells.push(row.cells.at(-1));
    }
  }
  const index = at(cells, place);
  if (index < 0) return null;
  for (const match of text.matchAll(ADDRESS)) {
    const address = trimmed(match[0]);
    if (index >= match.index && index < match.index + address.length) {
      return { start: cells[match.index], end: cells[match.index + address.length - 1], address };
    }
  }
  return null;
}

/** Whether a pager such as `less` waits at the foot of the screen: the arrow keys move its text, and the history has none of it. */
export function paging(term) {
  const buffer = term.buffer.active;
  if (buffer.cursorY !== term.rows - 1) return false;
  const line = buffer.getLine(buffer.baseY + buffer.cursorY);
  const prompt = line?.translateToString(true).trimEnd() ?? '';
  if (prompt === ':') return true;
  // Its other prompts, "(END)" or a file's name, are the whole row in reverse, with the cursor after them.
  return prompt.length > 0 && !!line.getCell(0)?.isInverse() && !!line.getCell(buffer.cursorX - 1)?.isInverse();
}

/**
 * `cell()` is the size of one, `arrow(key, times)` types an arrow key, `focus()` opens the
 * keyboard, `chose(choice)` tells the page what is chosen, or null, and `sized(size, done)` the
 * text's new size while two fingers change it and once they are done.
 */
export function createTouch({ window, box, term, cell, arrow, focus, chose, size, sized }) {
  const document = window.document;
  const root = document.body;
  const screen = () => box.querySelector('.xterm-screen');
  const fingers = new Map();
  /** What the fingers on the screen are doing: pressing, scrolling, choosing, moving an end or sizing. */
  let act = null;
  let choosing = false;
  let address = null;
  /** The text is being drawn anew: what was chosen in it is gone for the moment, and not let go. */
  let redrawn = false;
  /** The part of a row that a drag has not moved yet, and the rows that have not turned the wheel. */
  let owed = 0;
  let turned = 0;
  let running = 0;

  const piece = (name) => {
    const element = document.createElement('div');
    element.className = name;
    root.append(element);
    return element;
  };
  const handles = ['start', 'end'].map((end) => piece(`shell-handle ${end}`));
  for (const handle of handles) handle.hidden = true;
  /** Where in the history the screen stands, shown while it moves. */
  const mark = piece('shell-place');
  let markTimer = 0;

  const within = (value, most) => Math.max(0, Math.min(most, value));

  /** The cell under a point of the screen, kept inside what is shown. */
  function placeAt(x, y) {
    const frame = screen().getBoundingClientRect();
    return {
      x: within(Math.floor((x - frame.left) / cell().width), term.cols - 1),
      y: term.buffer.active.viewportY + within(Math.floor((y - frame.top) / cell().height), term.rows - 1),
    };
  }

  /** The middle of a cell, as a point of the screen. */
  function pointOf({ x, y }) {
    const frame = screen().getBoundingClientRect();
    return { x: frame.left + (x + 0.5) * cell().width, y: frame.top + (y - term.buffer.active.viewportY + 0.5) * cell().height };
  }

  /* ── scrolling ─────────────────────────────────────────────────────────── */

  /** Moves the text by rows, a positive number towards the newest. False when it is at its end. */
  function roll(rows, x, y) {
    if (!['none', 'x10'].includes(term.modes.mouseTrackingMode)) {
      for (turned += rows; Math.abs(turned) >= WHEEL_ROWS; turned -= Math.sign(turned) * WHEEL_ROWS) {
        screen().dispatchEvent(new window.WheelEvent('wheel', { deltaY: Math.sign(turned), deltaMode: 1, clientX: x, clientY: y, bubbles: true, cancelable: true }));
      }
      return true;
    }
    if (paging(term)) {
      arrow(rows > 0 ? 'down' : 'up', Math.abs(rows));
      return true;
    }
    const from = term.buffer.active.viewportY;
    term.scrollLines(rows);
    return term.buffer.active.viewportY !== from;
  }

  /** The finger has moved this many pixels down, or right. False when nothing is left to show that way. */
  function drag({ across, x, y }, pixels) {
    if (across) {
      const from = box.scrollLeft;
      box.scrollLeft -= pixels;
      return box.scrollLeft !== from;
    }
    owed -= pixels / cell().height;
    const rows = Math.trunc(owed);
    owed -= rows;
    return rows === 0 || roll(rows, x, y);
  }

  function stop() {
    if (!running) return false;
    window.cancelAnimationFrame(running);
    running = 0;
    return true;
  }

  function runOn(thrown) {
    let { speed } = thrown;
    let last = window.performance.now();
    const step = (now) => {
      const passed = within(now - last, 50);
      last = now;
      speed *= FRICTION ** (passed / 16);
      running = Math.abs(speed) >= SLOWEST && drag(thrown, speed * passed) ? window.requestAnimationFrame(step) : 0;
    };
    running = window.requestAnimationFrame(step);
  }

  function showPlace() {
    const { baseY, viewportY } = term.buffer.active;
    const share = Math.max(8, (term.rows / (baseY + term.rows)) * 100);
    mark.style.height = `${share}%`;
    mark.style.top = `${(viewportY / Math.max(1, baseY)) * (100 - share)}%`;
    mark.classList.add('moving');
    window.clearTimeout(markTimer);
    markTimer = window.setTimeout(() => mark.classList.remove('moving'), 700);
  }

  /* ── choosing ──────────────────────────────────────────────────────────── */

  const before = (a, b) => a.y < b.y || (a.y === b.y && a.x <= b.x);
  const widthAt = ({ x, y }) => term.buffer.active.getLine(y)?.getCell(x)?.getWidth() ?? 1;

  /** Chooses from one cell to another, both of them included, in either order. */
  function choose(a, b) {
    const [start, end] = before(a, b) ? [a, b] : [b, a];
    choosing = true;
    term.select(start.x, start.y, (end.y - start.y) * term.cols + end.x - start.x + (widthAt(end) || 1));
  }

  /** The finger is done choosing: the page hears what it chose, and the ends can be moved. */
  function chosen() {
    if (redrawn) return;
    const text = term.getSelection();
    const whole = text.trim();
    const alone = whole && trimmed(whole) === whole && whole.match(ADDRESS)?.[0] === whole;
    // An address that wraps is chosen with its line ends, and copied without them.
    chose(address ? { text: address, address } : { text, address: alone ? whole : null });
    place();
  }

  function clear() {
    choosing = false;
    address = null;
    redrawn = false;
    place();
    if (term.hasSelection()) term.clearSelection();
    chose(null);
  }

  /** The cells at the two ends of what is chosen. */
  function ends() {
    const range = choosing ? term.getSelectionPosition() : null;
    if (!range) return null;
    const { start, end } = range;
    return [start, end.x > 0 ? { x: end.x - 1, y: end.y } : { x: term.cols - 1, y: end.y - 1 }];
  }

  /**
   * All the text is about to be drawn anew, with the lines that were missing. What this gives back
   * chooses in it what was chosen: the end that stays is as far from the newest line as it was, or
   * further by what has been printed since.
   */
  function redraw() {
    const cells = ends();
    if (!cells) return () => {};
    const row = (y) => term.buffer.active.getLine(y)?.translateToString(true) ?? '';
    const { baseY, viewportY } = term.buffer.active;
    const stays = act?.kept?.end ?? cells[1];
    const rows = [0, 1, 2].map((up) => row(stays.y - up));
    const there = (y, count) => rows.slice(0, count).every((text, up) => row(y - up) === text);
    redrawn = true;
    return () => {
      redrawn = false;
      if (!choosing) return;
      let y = term.buffer.active.baseY - baseY + stays.y;
      if (!there(y, 1)) while (y >= 0 && !there(y, rows.length)) y--;
      if (y < 0) {
        // It is not there any more: a finger that is still on it has nothing to move.
        window.clearInterval(act?.edge);
        if (act?.kept) act = null;
        return clear();
      }
      const moved = (cell) => ({ ...cell, y: Math.max(0, cell.y + y - stays.y) });
      if (viewportY < baseY) term.scrollToLine(moved({ y: viewportY }).y);
      if (act?.kept) {
        act.kept = { start: moved(act.kept.start), end: moved(act.kept.end) };
        reach(act.x, act.y);
      } else {
        choose(moved(cells[0]), moved(cells[1]));
        chosen();
      }
    };
  }

  /** A handle hangs from each end, or stands on it where there is no room under it, while that end is in sight. */
  function place() {
    const cells = act?.kind === 'choose' ? null : ends();
    const top = term.buffer.active.viewportY;
    handles.forEach((handle, index) => {
      const end = cells?.[index];
      handle.hidden = !end || end.y < top || end.y >= top + term.rows;
      if (handle.hidden) return;
      const { width: wide, height: high } = cell();
      const { offsetWidth: size } = handle;
      const point = pointOf(end);
      const over = point.y + high / 2 + size > window.innerHeight;
      handle.classList.toggle('over', over);
      // At the screen's edge it stays whole, and a finger can reach it.
      handle.style.left = `${index === 0 ? Math.max(size, point.x - wide / 2) : Math.min(window.innerWidth - size, point.x + wide / 2)}px`;
      handle.style.top = `${point.y + (over ? -high : high) / 2}px`;
    });
  }

  /** Chooses as far as the cell at a point. */
  function reach(x, y) {
    const point = placeAt(x - act.off.x, y - act.off.y);
    // Half of a wide character is all of it.
    while (point.x > 0 && widthAt(point) === 0) point.x--;
    const { start, end } = act.kept;
    if (before(point, start)) choose(point, end);
    else choose(start, before(end, point) ? point : end);
  }

  /** Past an edge, the text scrolls on under the finger. */
  function watchEdge() {
    window.clearInterval(act.edge);
    const way = act.y < EDGE ? -1 : act.y > window.innerHeight - EDGE ? 1 : 0;
    if (way === 0) return;
    const moved = act;
    act.edge = window.setInterval(() => {
      if (act !== moved) return;
      term.scrollLines(way);
      reach(moved.x, moved.y);
    }, EDGE_STEP_MS);
  }

  /** A long press: the word under it, which stays chosen whole while the finger goes on. */
  function hold(press) {
    const word = act === press && wordAt(term.buffer.active, term.cols, placeAt(press.x, press.y));
    if (!word) return;
    window.navigator.vibrate?.(10);
    address = null;
    act = { ...press, kind: 'choose', kept: word, off: { x: 0, y: 0 } };
    choose(word.start, word.end);
    place();
  }

  /** A finger on a handle moves that end; the other stays. */
  function grab(press, index) {
    const cells = ends();
    if (!cells) return press;
    const point = pointOf(cells[index]);
    const other = cells[1 - index];
    address = null;
    return { ...press, kind: 'end', kept: { start: other, end: other }, off: { x: press.x - point.x, y: press.y - point.y } };
  }

  /* ── fingers ───────────────────────────────────────────────────────────── */

  function tap(x, y) {
    if (choosing) return clear();
    const found = addressAt(term.buffer.active, term.cols, placeAt(x, y));
    if (found) {
      address = found.address;
      choose(found.start, found.end);
      return chosen();
    }
    if (term.modes.mouseTrackingMode !== 'none') {
      const mouse = { clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true };
      screen().dispatchEvent(new window.MouseEvent('mousedown', { ...mouse, buttons: 1 }));
      screen().dispatchEvent(new window.MouseEvent('mouseup', mouse));
    }
    focus();
  }

  const apart = () => {
    const [a, b] = [...fingers.values()];
    return Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
  };

  function down(event) {
    if (event.pointerType !== 'touch') return;
    // No mouse event is to follow: xterm.js would take the finger for one and choose text with it.
    event.preventDefault();
    event.stopPropagation();
    const finger = { x: event.clientX, y: event.clientY };
    fingers.set(event.pointerId, finger);
    // xterm.js draws its rows anew under the finger, and the one it came down on is gone.
    root.setPointerCapture?.(event.pointerId);
    if (fingers.size > 1) {
      leave();
      if (fingers.size === 2) act = { kind: 'size', apart: apart(), from: size() };
      return;
    }
    const press = { kind: 'press', ...finger, stopped: stop() };
    const index = handles.indexOf(event.target);
    act = index < 0 ? press : grab(press, index);
    if (act === press) press.timer = window.setTimeout(() => hold(press), HOLD_MS);
  }

  function move(event) {
    const finger = fingers.get(event.pointerId);
    if (!finger) return;
    event.stopPropagation();
    finger.x = event.clientX;
    finger.y = event.clientY;
    if (!act) return;
    if (act.kind === 'size') return sized(Math.round(act.from * apart() / act.apart), false);
    const [dx, dy] = [finger.x - act.x, finger.y - act.y];
    if (act.kind === 'press') {
      if (Math.hypot(dx, dy) < SLOP) return;
      window.clearTimeout(act.timer);
      owed = 0;
      turned = 0;
      act = { kind: 'scroll', across: Math.abs(dx) > Math.abs(dy) && box.scrollWidth > box.clientWidth, ...finger, at: event.timeStamp, speed: 0 };
      return;
    }
    act.x = finger.x;
    act.y = finger.y;
    if (act.kind === 'scroll') {
      const pixels = act.across ? dx : dy;
      act.speed = act.speed * 0.55 + (pixels / Math.max(1, event.timeStamp - act.at)) * 0.45;
      act.at = event.timeStamp;
      drag(act, pixels);
    } else {
      reach(finger.x, finger.y);
      watchEdge();
    }
  }

  /** What the fingers were doing is over, because they lifted or another came. */
  function leave() {
    const done = act;
    act = null;
    if (!done) return;
    window.clearTimeout(done.timer);
    window.clearInterval(done.edge);
    if (done.kind === 'size') sized(null, true);
    if (done.kind === 'choose' || done.kind === 'end') chosen();
  }

  function up(event) {
    if (!fingers.delete(event.pointerId)) return;
    event.stopPropagation();
    const done = act;
    leave();
    if (!done || event.type === 'pointercancel') return;
    if (done.kind === 'press' && !done.stopped) tap(done.x, done.y);
    if (done.kind === 'scroll' && event.timeStamp - done.at < REST_MS) runOn(done);
  }

  const on = (type, handler) => root.addEventListener(type, handler, { capture: true, passive: false });
  // Or the browser takes a drag for a throw of its own, and a press on the page soon after it for the one that stops it.
  // The first press of all is left to it: no other gives the app's page the focus, and so a keyboard.
  on('touchstart', (event) => { if (window.parent.document.hasFocus()) event.preventDefault(); });
  on('touchmove', (event) => event.preventDefault());
  on('pointerdown', down);
  on('pointermove', move);
  on('pointerup', up);
  on('pointercancel', up);
  // A long press would also open the browser's own menu, and xterm.js would make room for it.
  on('contextmenu', (event) => {
    if (event.pointerType !== 'touch' && fingers.size === 0) return;
    event.preventDefault();
    event.stopPropagation();
  });

  let shown = null;
  term.onRender(() => {
    const top = term.buffer.active.viewportY;
    if (top !== shown && (running || act?.kind === 'scroll')) showPlace();
    shown = top;
    if (choosing) place();
  });
  // Typing, or a new size, takes the choice away.
  term.onSelectionChange(() => {
    if (choosing && !redrawn && !term.hasSelection()) clear();
  });

  return {
    clear,
    redraw,
    /** The text that still runs on after a drag stands still. */
    stop,
    /** What is chosen was chosen by a finger, and the page hears of it once the finger is done. */
    get choosing() { return choosing; },
    /** Chooses all there is, to the last line with anything in it. */
    all() {
      const buffer = term.buffer.active;
      let last = buffer.length - 1;
      while (last > 0 && !buffer.getLine(last)?.translateToString(true).trim()) last--;
      address = null;
      redrawn = false;
      choose({ x: 0, y: 0 }, { x: term.cols - 1, y: last });
      chosen();
    },
  };
}
