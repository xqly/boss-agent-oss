/**
 * Inside a Shell's frame (ADR-0024). xterm.js draws what the page relays, and what is
 * typed goes back to the page. The page holds the connection, the sign-in and every
 * word the Operator reads; this document holds the terminal alone, and speaks only to
 * the page that framed it, on its own origin.
 *
 * What a finger does is in shell-touch.js, and what a touch keyboard writes in
 * shell-typing.js (ADR-0058).
 *
 * Messages are `{boss: 'shell', v: 1, type, ...}` both ways.
 * - From the page: init, visibility, reset, output, theme, label, text, focus, key, ctrl,
 *   paste, copy, newest, all, clear.
 * - To the page: ready, opened, data, binary, resize, processed, selection, text, place,
 *   history, ctrl, copied.
 */
import { touchKeyboard } from './boxes.js';
import { createTouch } from './shell-touch.js';
import { createTyping } from './shell-typing.js';

/** Smaller than this, a fit is a layout in progress, not a size to give the Shell. */
const MIN_COLS = 20;
const MIN_ROWS = 5;
/** Lines that do not wrap have this many columns at least, and the screen moves along them. */
const LONG_LINES = 120;
/** Lines, blocks and marks that a phone's own monospace has not: a font in shell-frame.css. */
const MARKS = "'Terminal marks'";
/** What xterm.js's scrollbar lies over. A finger scrolls without one. */
const SCROLLBAR = 14;
/** The text's size, in pixels, at its smallest and largest. */
const TEXT_MIN = 8;
const TEXT_MAX = 20;
/** The screen is this much shorter with a keyboard over it. */
const KEYBOARD = 140;
/** What is typed is followed along a long line for this long. */
const FOLLOW_MS = 1_500;
/**
 * A connection starts with the Shell's whole history, then its screen as tmux draws it for a terminal
 * it meets, which begins so. They are drawn together, in place of what is there, once tmux has been
 * still for this long, and never later than this.
 */
const TMUX_BEGINS = '\x1b[?1h';
const WHOLE_MS = 50;
const WHOLE_LATEST_MS = 1_500;
/** Changes nothing on a terminal that shows its usual screen. */
const LEAVE_OTHER_SCREEN = '\x1b[?1047l';
/** How much the frame draws between reports of it, at most. */
const REPORT_BYTES = 64 * 1024;
const REPORT_IDLE_MS = 100;
/** The most selected text handed to the page for its Copy button. */
const SELECTION_LIMIT = 1024 * 1024;

const CURSOR_KEYS = { up: 'A', down: 'B', right: 'C', left: 'D', home: 'H', end: 'F' };
const KEYS = { escape: '\x1b', tab: '\t', backtab: '\x1b[Z', return: '\r', interrupt: '\x03', pageup: '\x1b[5~', pagedown: '\x1b[6~' };

/** What a key on the page's extra-keys bar sends, as xterm would, in either cursor-key mode and with Ctrl. */
export function keySequence(key, applicationCursor, control = false) {
  const cursor = CURSOR_KEYS[key];
  if (cursor) return control ? `\x1b[1;5${cursor}` : `\x1b${applicationCursor ? 'O' : '['}${cursor}`;
  return KEYS[key] ?? null;
}

/** One typed character as it is sent with Ctrl held, or null where Ctrl changes nothing. */
export function withControl(data) {
  if (typeof data !== 'string' || data.length !== 1) return null;
  if (data === ' ' || data === '@') return '\x00';
  if (data === '?') return '\x7f';
  const code = data.toUpperCase().charCodeAt(0);
  return code >= 65 && code <= 95 ? String.fromCharCode(code - 64) : null;
}

export function startShellFrame({ window, document, Terminal }) {
  const parent = window.parent;
  // Opened on its own, nothing frames it, and there is nothing to draw for.
  if (!parent || parent === window) return null;
  const origin = window.location.origin;
  const post = (type, fields = {}) => parent.postMessage({ boss: 'shell', v: 1, type, ...fields }, origin);
  const container = document.getElementById('terminal');
  /** No mouse and no keyboard but the one on the screen. */
  const touch = touchKeyboard(window);
  let term = null;
  let finger = null;
  let typing = null;
  let visible = false;
  let wrap = true;
  let ctrl = false;
  /** The screen's height without a keyboard, at the width it has, and whether one was over it when it last changed. */
  let tallest = { width: 0, height: 0 };
  let keyboard = false;
  let typedAt = 0;
  /** Output bytes drawn since the last reset, and how many of them the page was told of. */
  let drawn = 0;
  let reported = 0;
  let reportTimer = null;
  /** Which connection's output is drawn, and what a new one has sent so far: `{chunks, begun, still, latest}`. */
  let turn = 0;
  let fresh = null;
  /** What it sent is being drawn. */
  let redrawing = false;
  /** The lines that have left the top of the screen since, where the history ended, and whether the page was asked for it whole. */
  let passed = 0;
  let base = 0;
  let asked = false;
  /** Select all waits for the history. */
  let everything = null;

  const report = (now = false) => {
    if (reportTimer) clearTimeout(reportTimer);
    reportTimer = null;
    if (drawn === reported) return;
    if (now || drawn - reported >= REPORT_BYTES) {
      reported = drawn;
      post('processed', { bytes: drawn });
      return;
    }
    reportTimer = setTimeout(() => report(true), REPORT_IDLE_MS);
  };

  const draw = (bytes) => {
    const mine = turn;
    term.write(bytes, () => {
      const { baseY } = term.buffer.active;
      passed += Math.max(0, baseY - base);
      base = baseY;
      if (mine !== turn) return;
      drawn += bytes.length;
      report();
    });
  };

  const dropFresh = () => {
    window.clearTimeout(fresh?.still);
    window.clearTimeout(fresh?.latest);
    fresh = null;
  };

  /** Draws what a new connection has sent in place of everything, and stays as far from the newest line as it was. */
  const drawWhole = () => {
    const { chunks } = fresh;
    dropFresh();
    redrawing = true;
    const { baseY, viewportY } = term.buffer.active;
    const chooseAgain = finger.redraw();
    // A reset in the stream, so that what is still to be drawn of the last connection goes too.
    term.write('\x1bc');
    for (const bytes of chunks) draw(bytes);
    term.write('', () => {
      if (baseY > viewportY) term.scrollLines(viewportY - baseY);
      passed = 0;
      redrawing = false;
      if (everything) chooseAll();
      else chooseAgain();
    });
    typing?.startOver();
  };

  /** A piece of what a new connection sends first. */
  const gather = (bytes) => {
    fresh.chunks.push(bytes);
    fresh.begun ||= new TextDecoder('latin1').decode(bytes).includes(TMUX_BEGINS);
    if (!fresh.begun) return;
    window.clearTimeout(fresh.still);
    fresh.still = window.setTimeout(drawWhole, WHOLE_MS);
  };

  /**
   * tmux draws a screen at a time: of a program that prints faster, the lines in between never
   * come, though the Leader keeps them. Whoever scrolls back is given the history whole. What a
   * finger has chosen is chosen again in it; what a mouse has would be gone.
   */
  const askHistory = () => {
    if (asked || fresh || passed < term.rows || (term.hasSelection() && !finger.choosing)) return;
    asked = true;
    post('history');
  };

  /** Chooses every line, once those that may be missing have come, or have not in time. */
  const chooseAll = () => {
    window.clearTimeout(everything);
    everything = null;
    if (!finger.choosing) return;
    if (passed < term.rows) {
      finger.all();
      return;
    }
    everything = window.setTimeout(() => {
      everything = null;
      if (finger.choosing) finger.all();
    }, WHOLE_LATEST_MS);
    asked = false;
    askHistory();
  };

  /** The size of one cell, as xterm.js has laid them out. */
  const cell = () => {
    const { width, height } = container.querySelector('.xterm-screen').style;
    return { width: parseFloat(width) / term.cols, height: parseFloat(height) / term.rows };
  };

  /** The room round the text, across or down. */
  const room = (...sides) => {
    const style = window.getComputedStyle(term.element);
    return sides.reduce((sum, side) => sum + (parseFloat(style.getPropertyValue(`padding-${side}`)) || 0), 0);
  };

  // A hidden or collapsing frame measures as a sliver; fitting to it would shrink the
  // Shell for every viewer.
  const refit = () => {
    if (!term || !visible) return;
    const { width, height } = cell();
    const fit = Math.floor((container.clientWidth - room('left', 'right') - (touch ? 0 : SCROLLBAR)) / width);
    const rows = Math.floor((container.clientHeight - room('top', 'bottom')) / height);
    if (!(fit >= MIN_COLS && rows >= MIN_ROWS)) return;
    const cols = wrap ? fit : Math.max(fit, LONG_LINES);
    container.classList.toggle('long', cols > fit);
    if (cols === fit) container.scrollLeft = 0;
    if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
  };

  const keyboardUp = () => tallest.height - window.innerHeight > KEYBOARD;

  /** A keyboard comes or goes, or the phone is turned. */
  const resized = () => {
    const { innerWidth: width, innerHeight: height } = window;
    const turned = tallest.width !== width;
    tallest = { width, height: turned ? height : Math.max(tallest.height, height) };
    if (turned) return;
    const was = keyboard;
    keyboard = keyboardUp();
    // One that is put away leaves the field its focus, and a press anywhere on the page would bring it again.
    if (touch && was && !keyboard) term.blur();
  };

  /** Puts the keyboard in the Shell. Only a field that gains the focus brings one. */
  const focus = () => {
    if (touch && !keyboardUp()) term.blur();
    term.focus();
  };

  /** Types, and says whether Ctrl took the letter. */
  const type = (data) => {
    const taken = ctrl && withControl(data) !== null;
    term.input(data, true);
    return taken;
  };

  const press = (key) => {
    const sequence = keySequence(key, term.modes.applicationCursorKeysMode, ctrl);
    if (sequence) term.input(sequence, true);
    else if (key?.length === 1) type(key);
    typing?.startOver();
  };

  const copySelection = () => {
    let ok = false;
    if (term?.hasSelection()) {
      try {
        // xterm.js answers the copy event with its selection, which a secure context is not needed for.
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
    }
    post('copied', { ok });
  };

  const paint = (theme) => {
    document.body.style.background = theme?.background ?? '';
    document.body.style.setProperty('--handle', theme?.handle ?? 'currentColor');
  };

  /** `size` is the text's; `wrap` whether a line goes on in the next row at the screen's edge. */
  const text = ({ size, wrap: wraps }) => {
    if (typeof wraps === 'boolean') wrap = wraps;
    if (Number.isFinite(size)) term.options.fontSize = Math.max(TEXT_MIN, Math.min(TEXT_MAX, Math.round(size)));
    refit();
    post('text', { size: term.options.fontSize });
  };

  /** Where lines do not wrap, what is typed stays in sight. */
  const follow = () => {
    if (wrap || Date.now() - typedAt > FOLLOW_MS) return;
    const { width } = cell();
    const from = term.buffer.active.cursorX * width;
    const shown = container.clientWidth - 4 * width;
    if (from < container.scrollLeft) container.scrollLeft = from < shown ? 0 : from - 4 * width;
    else if (from > container.scrollLeft + shown) container.scrollLeft = from - shown;
  };

  const open = (init) => {
    if (term) return;
    Terminal.strings.promptLabel = init.label;
    if (init.wrap === false) wrap = false;
    term = new Terminal({
      theme: init.theme,
      fontFamily: init.fontFamily,
      fontSize: init.fontSize,
      scrollback: 10_000,
      cursorBlink: true,
      // A program's pale yellow is for a dark screen: on a light one it is made dark enough to read.
      minimumContrastRatio: 4.5,
      // An OSC 8 link would otherwise be confirmed in English and opened in a new window.
      linkHandler: { activate: () => {} },
    });
    container.classList.toggle('touch', touch);
    // A phone may draw all text larger than the page asks. xterm.js would measure its letters on a canvas, which is not told.
    if (touch) window.OffscreenCanvas = undefined;
    term.open(container);
    // Named once it is here: xterm.js measures each mark once, as the fonts are that it is told of.
    if (touch) document.fonts?.load(`12px ${MARKS}`, '─').then(() => { term.options.fontFamily = `${MARKS}, ${init.fontFamily}`; }, () => {});
    // xterm.js draws no cursor before it has had the focus, or has left the other screen, and a phone gives it the focus only with a keyboard.
    if (touch) term.write(LEAVE_OTHER_SCREEN);
    paint(init.theme);
    // Without scrollback the wheel would become arrow keys, walking the shell's history.
    term.attachCustomWheelEventHandler(() => term.buffer.active.type !== 'alternate');
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown' || !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return true;
      if (event.code === 'KeyC') {
        event.preventDefault();
        copySelection();
        return false;
      }
      // The browser pastes; xterm.js takes the paste event, bracketing it where asked.
      return event.code !== 'KeyV';
    });
    term.onData((data) => {
      let typed = data;
      if (ctrl) {
        ctrl = false;
        post('ctrl', { armed: false });
        typed = withControl(data) ?? data;
      }
      typedAt = Date.now();
      finger.stop();
      post('data', { data: typed });
    });
    term.onBinary((data) => post('binary', { data }));
    term.onResize(({ cols, rows }) => {
      // Lines wrapped anew, or a keyboard over the screen, move where the history ends.
      base = term.buffer.active.baseY;
      post('resize', { cols, rows });
    });
    term.onCursorMove(follow);
    const chose = (chosen) => post('selection', { text: (chosen?.text ?? '').slice(0, SELECTION_LIMIT), finger: !!chosen, address: chosen?.address ?? null });
    term.onSelectionChange(() => {
      if (!finger?.choosing) chose(term.hasSelection() ? { text: term.getSelection() } : null);
    });
    let newest = true;
    term.onRender(() => {
      if (redrawing) return;
      const { viewportY, baseY } = term.buffer.active;
      if (newest !== viewportY >= baseY) post('place', { newest: (newest = !newest) });
      if (newest) asked = false;
      else askHistory();
    });
    finger = createTouch({
      window, box: container, term, cell, focus, chose,
      arrow: (key, times) => term.input(keySequence(key, term.modes.applicationCursorKeysMode).repeat(times), true),
      size: () => term.options.fontSize,
      sized: (size, done) => (done ? text({}) : (term.options.fontSize = Math.max(TEXT_MIN, Math.min(TEXT_MAX, size)))),
    });
    if (touch) typing = createTyping({ root: container, field: term.textarea, send: type, paste: (words) => term.paste(words) });
    if (window.ResizeObserver) new window.ResizeObserver(refit).observe(container);
    window.addEventListener('resize', resized);
    resized();
    refit();
    post('opened', { cols: term.cols, rows: term.rows });
  };

  const handlers = {
    visibility: ({ visible: shown }) => {
      visible = shown === true;
      refit();
    },
    reset: () => {
      turn++;
      drawn = 0;
      reported = 0;
      dropFresh();
      fresh = { chunks: [], begun: false, still: null, latest: window.setTimeout(drawWhole, WHOLE_LATEST_MS) };
    },
    output: ({ data }) => {
      if (!(data instanceof ArrayBuffer)) return;
      const bytes = new Uint8Array(data);
      if (fresh) gather(bytes);
      else draw(bytes);
    },
    theme: ({ theme }) => {
      term.options.theme = theme;
      paint(theme);
    },
    label: ({ label }) => {
      Terminal.strings.promptLabel = label;
      term.textarea?.setAttribute('aria-label', label);
    },
    text,
    focus,
    key: ({ key }) => press(key),
    ctrl: ({ armed }) => { ctrl = armed === true; },
    paste: ({ text: words }) => {
      if (typeof words !== 'string') return;
      term.paste(words);
      typing?.startOver();
    },
    copy: copySelection,
    newest: () => {
      finger.stop();
      term.scrollToBottom();
    },
    all: chooseAll,
    clear: () => finger.clear(),
  };

  window.addEventListener('message', (event) => {
    if (event.origin !== origin || event.source !== parent) return;
    const message = event.data;
    if (!message || message.boss !== 'shell' || message.v !== 1) return;
    if (message.type === 'init') {
      visible = message.visible === true;
      open(message);
    } else if (message.type === 'visibility' && !term) visible = message.visible === true;
    else if (term && Object.hasOwn(handlers, message.type)) handlers[message.type](message);
  });
  post('ready');
  return { get terminal() { return term; } };
}
