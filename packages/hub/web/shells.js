/**
 * The page's Shells (ADR-0024): each Node's list of them, and up to four live views,
 * each an iframe that draws one Shell beside a WebSocket the page holds for it.
 *
 * A Shell lives on the Node, in its terminal host, whatever the page does. A view stays
 * connected while the Operator looks elsewhere on the page, so what it prints keeps
 * arriving; one let go, or the page reloaded, attaches again and is sent the Shell's
 * scrollback first. The frame draws and nothing more: it holds no sign-in, no socket
 * and no words, and every message to or from it is checked against this origin and
 * that frame.
 */
import { touchKeyboard } from './boxes.js';
import { backoff, closeOutcome, errorText, shellLabel, shellUrl } from './logic.js';

/** Views kept connected at once; showing another lets the least recently shown go. */
export const LIVE_VIEWS = 4;
/** Each Node's list is asked again at most this often while the page is open. */
const LIST_REFRESH_MS = 60_000;
/** A frame that never says it is ready is one the Hub did not serve. */
const FRAME_READY_MS = 15_000;
/** Typed or pasted bytes, in pieces well inside the Hub's 64 KiB frame. */
const SEND_CHUNK = 32 * 1024;
const HISTORY_LINES = 5000;
/** Where this browser keeps how the terminals' text is shown: `{size, wrap}`. */
const TEXT_KEY = 'boss.hub.terminalText';
/** Its size, in pixels: a phone's is the smallest that reads well, for the columns it leaves room for. */
const TEXT_SIZE = { phone: 11, wide: 13 };
/** What a phone has beside a terminal's rows and columns: the bar, the extra keys and the room round the text. */
const PHONE_ROOM = { across: 10, down: 48 + 45 + 6 };
/** A key that is held down types again and again, as a keyboard's does. */
const HELD_MS = 400;
const AGAIN_MS = 60;
const REPEATS = new Set(['up', 'down', 'left', 'right', 'pageup', 'pagedown']);

const STATE_KEYS = {
  connecting: 'web.shell.state.connecting',
  connected: 'web.shell.state.connected',
  reconnecting: 'web.shell.state.reconnecting',
  offline: 'web.shell.state.offline',
  ended: 'web.shell.state.ended',
  unavailable: 'web.shell.state.unavailable',
};
/** The page's state hues for a link: blue while it starts, green while connected, amber while it reconnects, red when it cannot be, muted when its Node is away or the Shell is over. */
const STATE_TONES = { connecting: 'state-working', connected: 'state-settled', reconnecting: 'tone-warn', offline: 'tone-stale', ended: 'state-cold', unavailable: 'tone-error' };

/** The terminal's colours, from the page's own tokens in either scheme. */
const THEME = {
  background: '--term-bg', foreground: '--term-fg', cursor: '--term-cursor', cursorAccent: '--term-bg', handle: '--live',
  selectionBackground: '--term-selection', selectionForeground: '--term-selection-fg',
  black: '--term-black', red: '--term-red', green: '--term-green', yellow: '--term-yellow', blue: '--term-blue', magenta: '--term-magenta', cyan: '--term-cyan', white: '--term-white',
  brightBlack: '--term-bright-black', brightRed: '--term-bright-red', brightGreen: '--term-bright-green', brightYellow: '--term-bright-yellow',
  brightBlue: '--term-bright-blue', brightMagenta: '--term-bright-magenta', brightCyan: '--term-bright-cyan', brightWhite: '--term-bright-white',
};

export function createShellViews(options) {
  const { root, t, api, getToken, confirm, onChange, onClosed, onLayer, unauthorized, submissionId } = options;
  const win = options.window ?? globalThis.window;
  const doc = options.document ?? root.ownerDocument;
  const WebSocketImpl = options.WebSocketImpl ?? win.WebSocket;
  const location = options.location ?? win.location;
  const createFrame = options.createFrame ?? (() => {
    const frame = doc.createElement('iframe');
    frame.src = new URL('./shell.html', import.meta.url).href;
    return frame;
  });
  const readClipboard = options.readClipboard ?? (() => win.navigator.clipboard.readText());
  const storage = options.storage ?? win.localStorage;
  /** The one keyboard is on the screen, and takes half of it: it opens when the Boss asks for it. */
  const touch = touchKeyboard(win);
  const part = (name) => root.querySelector(`[data-shell="${name}"]`);
  const encoder = new TextEncoder();
  /** Each Node's Shells as it last said: `{status, shells, limit, at, error, loading}`. */
  const lists = new Map();
  const views = new Map();
  let current = null;
  let visible = false;
  let suspended = false;
  let confirming = false;
  let pasting = false;
  let flash = null;
  let flashTimer = null;
  const text = readText();

  /* ── how the text is shown ─────────────────────────────────────────── */

  const onPhone = () => win.matchMedia?.('(max-width: 760px)').matches === true;

  function readText() {
    let kept = null;
    try {
      kept = JSON.parse(storage?.getItem(TEXT_KEY) ?? 'null');
    } catch {
      // What cannot be read is as if it had never been kept.
    }
    return { size: Number.isFinite(kept?.size) ? kept.size : null, wrap: kept?.wrap !== false };
  }

  const textSize = () => text.size ?? (onPhone() ? TEXT_SIZE.phone : TEXT_SIZE.wide);

  /** Every live terminal shows its text the same way, and so does the next one. */
  function setText(change, from = null) {
    Object.assign(text, change);
    try {
      storage?.setItem(TEXT_KEY, JSON.stringify(text));
    } catch {
      // A full or refused store keeps it for this page only.
    }
    for (const view of views.values()) if (view !== from && view.opened) toFrame(view, 'text', { size: textSize(), wrap: text.wrap });
    renderText();
  }

  function renderText() {
    part('size').textContent = String(textSize());
    part('wrap').setAttribute('aria-pressed', String(text.wrap));
  }

  /**
   * The size a phone shows a new terminal at, so that it prints its first lines for it. A Shell
   * that is made narrower afterwards has its prompt twice: bash writes it again under what it wrapped over.
   */
  function startSize() {
    if (!onPhone()) return {};
    const probe = doc.createElement('span');
    Object.assign(probe.style, { position: 'absolute', visibility: 'hidden', whiteSpace: 'pre', lineHeight: 'normal', fontFamily: font(), fontSize: `${textSize()}px` });
    probe.textContent = 'W'.repeat(100);
    doc.body.append(probe);
    const { width, height } = probe.getBoundingClientRect();
    probe.remove();
    const cols = Math.floor((win.innerWidth - PHONE_ROOM.across) / (width / 100));
    const rows = Math.floor((win.innerHeight - PHONE_ROOM.down) / Math.ceil(height));
    return cols >= 20 && rows >= 5 ? { cols: Math.min(500, text.wrap ? cols : Math.max(cols, 120)), rows: Math.min(200, rows) } : {};
  }

  /* ── lists ─────────────────────────────────────────────────────────── */

  async function refresh(node) {
    const entry = lists.get(node) ?? { status: null, shells: [], limit: 0, at: 0, error: null, loading: false };
    entry.loading = true;
    lists.set(node, entry);
    const response = await api('GET', `/api/v1/nodes/${encodeURIComponent(node)}/shells`);
    entry.loading = false;
    entry.at = Date.now();
    if (response.status === 200) {
      entry.status = response.body.status;
      entry.shells = response.body.shells;
      entry.limit = response.body.limit;
      entry.error = null;
    } else entry.error = response.status === 0 ? null : errorText(response.status, response.body);
    render();
    onChange?.();
    return entry;
  }

  /** Asks every connected Node that can have Shells, unless asked recently. */
  function refreshNodes(nodes, force = false) {
    for (const node of nodes) {
      if (!node.online || !node.shell_supported) continue;
      const entry = lists.get(node.name);
      if (!force && entry && (entry.loading || Date.now() - entry.at < LIST_REFRESH_MS)) continue;
      void refresh(node.name);
    }
  }

  function shellOf(node, shellId) {
    return lists.get(node)?.shells.find((shell) => shell.shell_id === shellId) ?? null;
  }

  /* ── views ─────────────────────────────────────────────────────────── */

  function viewOf(node, shellId) {
    const key = `${node}/${shellId}`;
    let view = views.get(key);
    if (!view) {
      view = {
        key, node, shellId, frame: null, socket: null, refill: null, ready: false, opened: false, attached: false, everAttached: false,
        state: 'connecting', note: null, retry: false, attempt: 0, timer: null, frameTimer: null,
        size: { cols: 120, rows: 32 }, selection: '', chosen: null, all: null, allChosen: null, newest: true, ctrl: false, used: 0, closing: false, error: null,
      };
      views.set(key, view);
      mount(view);
    }
    view.used = Date.now();
    for (const stale of [...views.values()].filter((other) => other.key !== key).sort((a, b) => a.used - b.used)) {
      if (views.size <= LIVE_VIEWS) break;
      release(stale);
    }
    return view;
  }

  function mount(view) {
    const frame = createFrame();
    frame.className = 'shell-frame';
    frame.title = t('web.shell.frameTitle', { node: view.node });
    frame.inert = true;
    view.frame = frame;
    // Appended once and never moved: moving a frame reloads it.
    part('frames').append(frame);
    view.frameTimer = setTimeout(() => {
      if (view.ready) return;
      view.state = 'unavailable';
      view.note = 'web.shell.frameFailed';
      render();
    }, FRAME_READY_MS);
  }

  function release(view) {
    views.delete(view.key);
    clearTimeout(view.frameTimer);
    hangUp(view);
    view.frame?.remove();
    if (current === view.key) current = null;
  }

  const toFrame = (view, type, fields = {}, transfer = []) =>
    view.frame?.contentWindow?.postMessage({ boss: 'shell', v: 1, type, ...fields }, location.origin, transfer);

  function theme() {
    const style = win.getComputedStyle(doc.documentElement);
    return Object.fromEntries(Object.entries(THEME).map(([key, name]) => [key, style.getPropertyValue(name).trim()]).filter(([, value]) => value));
  }

  /** Puts the keyboard back in the terminal, where that does not bring one up over it. */
  function refocus(view) {
    if (!touch) toFrame(view, 'focus');
  }

  function font() {
    return win.getComputedStyle(doc.documentElement).getPropertyValue('--mono').trim() || 'monospace';
  }

  function shows(view) {
    return visible && current === view.key;
  }

  function applyVisibility() {
    for (const view of views.values()) {
      const shown = shows(view);
      view.frame.classList.toggle('current', shown);
      view.frame.inert = !shown;
      if (view.ready) toFrame(view, 'visibility', { visible: shown });
    }
  }

  /* ── the connection ────────────────────────────────────────────────── */

  function connect(view) {
    clearTimeout(view.timer);
    view.timer = null;
    if (suspended || !view.opened || view.socket || !views.has(view.key)) return;
    view.attached = false;
    view.state = view.everAttached ? 'reconnecting' : 'connecting';
    view.note = null;
    view.error = null;
    view.retry = false;
    view.socket = dial(view);
    render();
  }

  /** The frame's history may have gaps. Another connection brings it whole, and takes over from this one. */
  function refill(view) {
    if (!suspended && view.attached && !view.refill) view.refill = dial(view);
  }

  function hangUp(view) {
    clearTimeout(view.timer);
    const sockets = [view.socket, view.refill];
    view.socket = null;
    view.refill = null;
    view.attached = false;
    for (const socket of sockets) socket?.close(1000);
  }

  function dial(view) {
    const socket = new WebSocketImpl(shellUrl(location));
    socket.binaryType = 'arraybuffer';
    let size = null;
    socket.addEventListener('open', () => {
      if (view.socket !== socket && view.refill !== socket) return;
      size = view.size;
      socket.send(JSON.stringify({ t: 'auth', token: getToken(), node: view.node, shell: view.shellId, cols: size.cols, rows: size.rows, history: HISTORY_LINES }));
    });
    socket.addEventListener('message', (event) => {
      if (view.socket !== socket && view.refill !== socket) return;
      if (typeof event.data === 'string') {
        let frame;
        try { frame = JSON.parse(event.data); } catch { return; }
        if (frame?.t !== 'attached') return;
        if (view.refill === socket) {
          const last = view.socket;
          view.refill = null;
          view.socket = socket;
          last?.close(1000);
        }
        view.attached = true;
        view.everAttached = true;
        view.attempt = 0;
        view.state = 'connected';
        // What follows is the Shell's whole scrollback, then its screen, in place of what is there.
        toFrame(view, 'reset');
        // A keyboard may have come or gone since it was asked for.
        if (view.size.cols !== size.cols || view.size.rows !== size.rows) socket.send(JSON.stringify({ t: 'resize', ...view.size }));
        render();
        return;
      }
      if (event.data instanceof ArrayBuffer && view.socket === socket) toFrame(view, 'output', { data: event.data }, [event.data]);
    });
    socket.addEventListener('close', (event) => {
      if (view.refill === socket) view.refill = null;
      if (view.socket !== socket) return;
      view.socket = null;
      view.attached = false;
      if (!views.has(view.key)) return;
      const outcome = closeOutcome(event.code, event.reason);
      if (outcome.state === 'signedOut') {
        unauthorized();
        return;
      }
      view.state = outcome.state;
      view.note = outcome.note ?? null;
      view.retry = outcome.retry === true;
      if (outcome.state === 'ended') void refresh(view.node);
      if (outcome.reconnect && !suspended) view.timer = setTimeout(() => connect(view), backoff(view.attempt++));
      render();
    });
    return socket;
  }

  function send(view, bytes) {
    const socket = view.socket;
    if (!view.attached || !socket || socket.readyState !== 1) return;
    for (let offset = 0; offset < bytes.length; offset += SEND_CHUNK) socket.send(bytes.subarray(offset, offset + SEND_CHUNK));
  }

  win.addEventListener('message', (event) => {
    if (event.origin !== location.origin) return;
    const message = event.data;
    if (!message || message.boss !== 'shell' || message.v !== 1) return;
    const view = [...views.values()].find((entry) => entry.frame?.contentWindow === event.source);
    if (!view) return;
    switch (message.type) {
      case 'ready':
        view.ready = true;
        clearTimeout(view.frameTimer);
        toFrame(view, 'init', { theme: theme(), fontFamily: font(), fontSize: textSize(), wrap: text.wrap, label: t('web.shell.input'), visible: shows(view) });
        return;
      case 'opened':
        if (Number.isInteger(message.cols) && Number.isInteger(message.rows)) view.size = { cols: message.cols, rows: message.rows };
        view.opened = true;
        if (shows(view)) refocus(view);
        connect(view);
        return;
      case 'data':
        if (typeof message.data === 'string') send(view, encoder.encode(message.data));
        return;
      case 'binary':
        if (typeof message.data === 'string') send(view, Uint8Array.from(message.data, (char) => char.charCodeAt(0) & 0xff));
        return;
      case 'resize':
        if (!Number.isInteger(message.cols) || !Number.isInteger(message.rows)) return;
        view.size = { cols: message.cols, rows: message.rows };
        if (view.attached) view.socket.send(JSON.stringify({ t: 'resize', cols: message.cols, rows: message.rows }));
        return;
      case 'processed':
        if (view.attached && Number.isSafeInteger(message.bytes)) view.socket.send(JSON.stringify({ t: 'ack', bytes: message.bytes }));
        return;
      case 'selection':
        view.selection = typeof message.text === 'string' ? message.text : '';
        view.allChosen?.();
        choose(view, message.finger === true && view.selection ? { address: webAddress(message.address) } : null);
        return;
      case 'place':
        view.newest = message.newest !== false;
        render();
        return;
      case 'history':
        refill(view);
        return;
      case 'text':
        if (Number.isFinite(message.size) && message.size !== textSize()) setText({ size: message.size }, view);
        return;
      case 'ctrl':
        view.ctrl = message.armed === true;
        renderKeys();
        return;
      case 'copied':
        say(message.ok ? 'web.once.copied' : 'web.shell.selectFirst');
        return;
      default:
    }
  });

  /* ── the view's own controls ───────────────────────────────────────── */

  function currentView() {
    return current ? views.get(current) ?? null : null;
  }

  function say(key) {
    flash = key;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flash = null;
      render();
    }, 2_500);
    render();
  }

  /** An address the page may open: a web page's, whatever the terminal says it is. */
  function webAddress(address) {
    try {
      const { protocol, href, host } = new URL(address);
      return ['http:', 'https:'].includes(protocol) ? { href, host } : null;
    } catch {
      return null;
    }
  }

  /** What a finger has chosen can be copied or opened from the row of keys; Back lets it go first. */
  function choose(view, chosen) {
    const was = !!view.chosen;
    view.chosen = chosen;
    if (!shows(view)) return;
    if (!!chosen !== was) onLayer?.('shell-chosen', !!chosen, () => letGo(view));
    render();
  }

  function letGo(view) {
    toFrame(view, 'clear');
    choose(view, null);
  }

  async function copy() {
    const view = currentView();
    // Select all may still wait for lines the terminal had not been sent.
    if (view?.all) await view.all;
    if (!view?.selection) return say('web.shell.selectFirst');
    try {
      if (win.isSecureContext && win.navigator.clipboard?.writeText) await win.navigator.clipboard.writeText(view.selection);
      else {
        // Without a secure context there is no clipboard API, only the old copy command.
        const holder = doc.createElement('textarea');
        holder.value = view.selection;
        holder.setAttribute('readonly', '');
        holder.style.position = 'fixed';
        holder.style.opacity = '0';
        doc.body.append(holder);
        holder.select();
        const copied = doc.execCommand('copy');
        holder.remove();
        if (!copied) throw new Error('copy refused');
      }
      say('web.once.copied');
    } catch {
      say('web.once.copyFailed');
    }
    if (view.chosen) letGo(view);
    refocus(view);
  }

  async function paste() {
    const view = currentView();
    if (!view) return;
    try {
      const words = await readClipboard();
      if (words) toFrame(view, 'paste', { text: words });
      else say('web.shell.pasteEmpty');
    } catch {
      // The Boss can still paste into a box, and the box into the terminal.
      if (touch) return askPaste();
      say('web.shell.pasteFailed');
    }
    refocus(view);
  }

  function askPaste(open = true) {
    pasting = open;
    part('pasted').value = '';
    render();
    if (open) part('pasted').focus({ preventScroll: true });
  }

  function pasteIn(words) {
    const view = currentView();
    askPaste(false);
    if (view && words) toFrame(view, 'paste', { text: words });
  }

  function askClose() {
    confirming = true;
    render();
    part('confirm').querySelector('[data-role="keep"]')?.focus({ preventScroll: true });
  }

  async function closeShell() {
    const view = currentView();
    if (!view || view.closing) return;
    view.closing = true;
    confirming = false;
    render();
    const response = await api('DELETE', `/api/v1/nodes/${encodeURIComponent(view.node)}/shells/${view.shellId}`);
    view.closing = false;
    if (response.status === 204 || response.status === 404) {
      const { node, shellId } = view;
      release(view);
      await refresh(node);
      onClosed?.(node, shellId);
      return;
    }
    view.error = response.status === 0 ? t('web.outcome.offlineNotSent') : errorText(response.status, response.body);
    render();
  }

  function renderKeys() {
    const view = currentView();
    part('keys').hidden = pasting || !!view?.chosen;
    part('keys').querySelector('[data-key="ctrl"]').setAttribute('aria-pressed', String(view?.ctrl === true));
    part('pasting').hidden = !pasting;
    part('chosen').hidden = pasting || !view?.chosen;
    const address = view?.chosen?.address ?? null;
    part('address').hidden = !address;
    if (address) {
      part('address').href = address.href;
      part('address').textContent = t('web.shell.openAddress', { host: address.host });
    }
  }

  function render() {
    const view = currentView();
    if (!view) return;
    const shell = shellOf(view.node, view.shellId);
    part('node').textContent = view.node;
    part('title').textContent = shell ? shellLabel(shell, t) : t('web.shell.untitled', { id: view.shellId.slice(0, 4) });
    const chip = part('state');
    chip.textContent = t(STATE_KEYS[view.state] ?? STATE_KEYS.connecting);
    chip.className = `session-state ${STATE_TONES[view.state] ?? ''}`;
    const note = flash ? t(flash) : view.error ?? (view.note ? t(view.note) : '');
    part('note').textContent = note;
    part('notice').hidden = !note;
    part('retry').hidden = !view.retry;
    // What is typed into it now goes nowhere.
    part('stage').classList.toggle('away', view.state !== 'connected');
    part('newest').hidden = view.newest;
    part('close').disabled = view.closing || view.state === 'ended';
    part('paste').hidden = !(win.isSecureContext && win.navigator.clipboard?.readText);
    renderText();
    const holder = part('confirm');
    while (holder.firstChild) holder.firstChild.remove();
    holder.hidden = !confirming;
    if (confirming) holder.append(confirm(t('web.shell.closeAsk'), t('web.shell.close'), () => void closeShell(), () => {
      confirming = false;
      render();
      part('close').focus({ preventScroll: true });
    }));
    renderKeys();
  }

  part('close').addEventListener('click', askClose);
  part('copy').addEventListener('click', () => void copy());
  part('paste').addEventListener('click', () => void paste());
  part('retry').addEventListener('click', () => {
    const view = currentView();
    if (!view) return;
    view.attempt = 0;
    view.state = 'connecting';
    if (!view.opened) return render();
    connect(view);
  });
  part('newest').addEventListener('click', () => {
    const view = currentView();
    if (view) toFrame(view, 'newest');
  });
  part('smaller').addEventListener('click', () => setText({ size: Math.max(8, textSize() - 1) }));
  part('larger').addEventListener('click', () => setText({ size: Math.min(20, textSize() + 1) }));
  part('wrap').addEventListener('click', () => setText({ wrap: !text.wrap }));

  /* A press on the row of keys leaves the keyboard as it is: in the terminal, or put away. */
  let held = null;
  const lifted = () => {
    clearTimeout(held);
    held = null;
  };
  const pressed = (event) => event.target.closest?.('button[data-key]');
  const again = (key) => {
    const view = currentView();
    if (view) toFrame(view, 'key', { key });
    held = setTimeout(() => again(key), AGAIN_MS);
  };
  let repeated = false;
  for (const name of ['keys', 'chosen']) {
    part(name).addEventListener('pointerdown', (event) => { if (event.target.closest?.('button')) event.preventDefault(); });
    part(name).addEventListener('contextmenu', (event) => { if (touch) event.preventDefault(); });
  }
  part('keys').addEventListener('pointerdown', (event) => {
    const key = pressed(event)?.dataset.key;
    lifted();
    repeated = false;
    if (REPEATS.has(key)) held = setTimeout(() => { repeated = true; again(key); }, HELD_MS);
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) part('keys').addEventListener(type, lifted);
  part('keys').addEventListener('click', (event) => {
    const button = pressed(event);
    const view = currentView();
    if (!button || !view) return;
    const { key } = button.dataset;
    if (repeated) repeated = false;
    else if (key === 'paste') void paste();
    else if (key === 'ctrl') {
      view.ctrl = !view.ctrl;
      toFrame(view, 'ctrl', { armed: view.ctrl });
      renderKeys();
      // The letter it goes with has to be typed.
      if (view.ctrl) toFrame(view, 'focus');
    } else toFrame(view, 'key', { key });
    if (key !== 'paste') refocus(view);
  });
  part('chosen').addEventListener('click', (event) => {
    const action = event.target.closest?.('button[data-chosen]')?.dataset.chosen;
    const view = currentView();
    if (!view || !action) return;
    if (action === 'copy') void copy();
    else if (action === 'all') {
      view.all = new Promise((resolve) => { view.allChosen = resolve; });
      toFrame(view, 'all');
    } else letGo(view);
  });
  part('address').addEventListener('click', () => {
    const view = currentView();
    // The link's own press comes first.
    if (view) setTimeout(() => letGo(view), 0);
  });
  part('pasted').addEventListener('paste', (event) => {
    event.preventDefault();
    pasteIn(event.clipboardData?.getData('text/plain') ?? '');
  });
  part('paste-in').addEventListener('click', () => pasteIn(part('pasted').value));
  part('paste-cancel').addEventListener('click', () => askPaste(false));

  return {
    /** A Node's Shells as last listed, or null when never asked. */
    list: (node) => lists.get(node) ?? null,
    refresh,
    refreshNodes,
    /** Opens a new Shell on a Node, in `cwd` or its home: `{shellId}` or `{error}`. */
    /** `login` names an agent whose own sign-in the new Shell starts with (ADR-0050). */
    async open(node, cwd = null, login = null) {
      const response = await api('POST', `/api/v1/nodes/${encodeURIComponent(node)}/shells`, { cwd, ...startSize(), ...(login ? { login } : {}) }, submissionId?.());
      if (response.status !== 200 && response.status !== 201) return { error: response.status === 0 ? t('web.outcome.offlineNotSent') : errorText(response.status, response.body) };
      void refresh(node);
      return { shellId: response.body.shell.shell_id };
    },
    /** Shows a Shell, attaching it if it is not live already. */
    show(node, shellId) {
      confirming = false;
      pasting = false;
      const view = viewOf(node, shellId);
      current = view.key;
      applyVisibility();
      render();
      if (view.ready) refocus(view);
      return view;
    },
    /** Whether the Shell view is on screen; its views stay connected either way. */
    visible(shown) {
      const view = currentView();
      if (!shown && view?.chosen) letGo(view);
      visible = shown;
      if (!shown) {
        confirming = false;
        pasting = false;
      }
      applyVisibility();
    },
    get current() {
      const view = currentView();
      return view ? { node: view.node, shellId: view.shellId } : null;
    },
    /** A Node came or went: its views reconnect at once when it is back. */
    nodeStatus(node, online) {
      if (!online) return;
      void refresh(node);
      for (const view of views.values()) if (view.node === node && view.state === 'offline' && !view.socket) connect(view);
    },
    /** The page is going into the back-forward cache, or coming back from it. */
    suspend() {
      suspended = true;
      for (const view of views.values()) hangUp(view);
    },
    resume() {
      suspended = false;
      for (const view of views.values()) if (view.state !== 'ended') connect(view);
    },
    relabel() {
      for (const view of views.values()) {
        view.frame.title = t('web.shell.frameTitle', { node: view.node });
        toFrame(view, 'label', { label: t('web.shell.input') });
      }
      render();
    },
    retheme() {
      const colours = theme();
      for (const view of views.values()) toFrame(view, 'theme', { theme: colours });
    },
    /** Signing out: every connection closes and every frame goes. The Shells stay. */
    dispose() {
      for (const view of [...views.values()]) release(view);
      lists.clear();
      current = null;
    },
  };
}
