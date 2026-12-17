/**
 * Inside a Shell's frame (ADR-0024). xterm.js draws what the page relays, and what is
 * typed goes back to the page. The page holds the connection, the sign-in and every
 * word the Operator reads; this document holds the terminal alone, and speaks only to
 * the page that framed it, on its own origin.
 *
 * Messages are `{Boss Agent: 'shell', v: 1, type, ...}` both ways.
 * - From the page: init, visibility, reset, output, theme, label, focus, key, ctrl,
 *   paste, copy.
 * - To the page: ready, opened, data, binary, resize, processed, selection, ctrl, copied.
 */

/** Smaller than this, a fit is a layout in progress, not a size to give the Shell. */
const MIN_COLS = 20;
const MIN_ROWS = 5;
/** How much the frame draws between reports of it, at most. */
const REPORT_BYTES = 64 * 1024;
const REPORT_IDLE_MS = 100;
/** The most selected text handed to the page for its Copy button. */
const SELECTION_LIMIT = 1024 * 1024;

/** What a key on the page's extra-keys bar sends, as xterm would, in either cursor-key mode. */
export function keySequence(key, applicationCursor) {
  switch (key) {
    case 'escape': return '\x1b';
    case 'tab': return '\t';
    case 'up': return applicationCursor ? '\x1bOA' : '\x1b[A';
    case 'down': return applicationCursor ? '\x1bOB' : '\x1b[B';
    case 'right': return applicationCursor ? '\x1bOC' : '\x1b[C';
    case 'left': return applicationCursor ? '\x1bOD' : '\x1b[D';
    default: return null;
  }
}

/** One typed character as it is sent with Ctrl held, or null where Ctrl changes nothing. */
export function withControl(data) {
  if (typeof data !== 'string' || data.length !== 1) return null;
  if (data === ' ' || data === '@') return '\x00';
  if (data === '?') return '\x7f';
  const code = data.toUpperCase().charCodeAt(0);
  return code >= 65 && code <= 95 ? String.fromCharCode(code - 64) : null;
}

export function startShellFrame({ window, document, Terminal, FitAddon }) {
  const parent = window.parent;
  // Opened on its own, nothing frames it, and there is nothing to draw for.
  if (!parent || parent === window) return null;
  const origin = window.location.origin;
  const post = (type, fields = {}) => parent.postMessage({ boss: 'shell', v: 1, type, ...fields }, origin);
  const container = document.getElementById('terminal');
  let term = null;
  let fit = null;
  let visible = false;
  let ctrl = false;
  /** Output bytes drawn since the last reset, and how many of them the page was told of. */
  let drawn = 0;
  let reported = 0;
  let reportTimer = null;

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

  // A hidden or collapsing frame measures as a sliver; fitting to it would shrink the
  // Shell for every viewer.
  const refit = () => {
    if (!term || !fit || !visible) return;
    const proposed = fit.proposeDimensions();
    if (!proposed || proposed.cols < MIN_COLS || proposed.rows < MIN_ROWS) return;
    if (proposed.cols !== term.cols || proposed.rows !== term.rows) fit.fit();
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
  };

  const open = (init) => {
    if (term) return;
    Terminal.strings.promptLabel = init.label;
    term = new Terminal({
      theme: init.theme,
      fontFamily: init.fontFamily,
      fontSize: init.fontSize,
      scrollback: 10_000,
      cursorBlink: true,
      // An OSC 8 link would otherwise be confirmed in English and opened in a new window.
      linkHandler: { activate: () => {} },
    });
    fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);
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
      post('data', { data: typed });
    });
    term.onBinary((data) => post('binary', { data }));
    term.onResize(({ cols, rows }) => post('resize', { cols, rows }));
    term.onSelectionChange(() => post('selection', { text: term.getSelection().slice(0, SELECTION_LIMIT) }));
    if (window.ResizeObserver) new window.ResizeObserver(() => refit()).observe(container);
    refit();
    post('opened', { cols: term.cols, rows: term.rows });
  };

  window.addEventListener('message', (event) => {
    if (event.origin !== origin || event.source !== parent) return;
    const message = event.data;
    if (!message || message.boss !== 'shell' || message.v !== 1) return;
    switch (message.type) {
      case 'init':
        visible = message.visible === true;
        open(message);
        return;
      case 'visibility':
        visible = message.visible === true;
        refit();
        return;
      case 'reset':
        term?.reset();
        drawn = 0;
        reported = 0;
        return;
      case 'output': {
        if (!term || !(message.data instanceof ArrayBuffer)) return;
        const bytes = new Uint8Array(message.data);
        term.write(bytes, () => {
          drawn += bytes.length;
          report();
        });
        return;
      }
      case 'theme':
        if (term) term.options.theme = message.theme;
        paint(message.theme);
        return;
      case 'label':
        Terminal.strings.promptLabel = message.label;
        term?.textarea?.setAttribute('aria-label', message.label);
        return;
      case 'focus':
        term?.focus();
        return;
      case 'key': {
        const sequence = keySequence(message.key, term?.modes.applicationCursorKeysMode === true);
        if (term && sequence) term.input(sequence, true);
        return;
      }
      case 'ctrl':
        ctrl = message.armed === true;
        return;
      case 'paste':
        if (term && typeof message.text === 'string') term.paste(message.text);
        return;
      case 'copy':
        copySelection();
        return;
      default:
    }
  });
  post('ready');
  return { get terminal() { return term; } };
}
