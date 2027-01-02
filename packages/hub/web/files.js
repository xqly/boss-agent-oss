import { scrollToAnchor } from './markdown.js';
import { showLine } from './threads.js';

/** A Markdown file opens formatted, and a text file can be (ADR-0043). */
const formatOf = (name) => (/\.(?:md|markdown)$/i.test(name) ? 'markdown' : /\.txt$/i.test(name) ? 'text' : null);

/** Lines in a block of Source. app.css gives a block off screen the height of this many. */
const BLOCK = 50;
/** Coloured blocks kept; past this, the ones longest off screen go back to plain text. */
const KEEP = 40;
/** A block that needs more spans than this, a minified line, stays plain. */
const BLOCK_SPANS = 20000;
/** Milliseconds of colouring in one frame. */
const FRAME_BUDGET = 8;

/**
 * Files are fetched with the existing sign-in, then displayed as text or private blobs.
 * `icon(name)` draws one of the page's icons.
 * `markdown(text, { node, folder, breaks })` draws a file as a document, or returns null when it is too large.
 * `turn(name, { top })` says that another folder or file is about to show; true when it goes back to where one was being read.
 * `send` is `fetch`, over a connection to HQ that works (`createReader` in logic.js).
 */
export function createFileViewer({ root, t, icon, getToken, nodes, show, unauthorized, hash: fileHash, markdown = null, changed = () => {}, turn = () => false,
  send = (path, options) => fetch(path, options),
  push = (address) => globalThis.history?.pushState(null, '', address),
  workerFactory = () => new Worker(new URL('./file-highlight-worker.js', import.meta.url), { type: 'module' }), url = globalThis.URL,
  frame = (callback) => (globalThis.requestAnimationFrame ?? setTimeout)(callback), Observer = globalThis.IntersectionObserver }) {
  const doc = root.ownerDocument;
  const $ = (name) => root.querySelector(`[data-file="${name}"]`);
  let current = null;
  let controller = null;
  let blobUrl = null;
  let worker = null;
  let highlightTimer = null;
  let source = null;
  let previewText = '';
  const node = (tag, text, className) => {
    const item = doc.createElement(tag);
    if (text !== undefined) item.textContent = text;
    if (className) item.className = className;
    return item;
  };
  const message = (key) => { $('result').textContent = key ? t(key) : ''; };
  /** What a press has done, said anew each time: a phone shows it over the file, and only for a moment (app.css). */
  const done = (key) => $('result').replaceChildren(node('span', t(key), 'file-done'));
  /** The path's folders and its own name, without a slash at its end. */
  const steps = () => (current?.path ?? '').replace(/(.)\/+$/, '$1').split('/');
  /** The open file's or folder's own name. */
  const label = () => steps().at(-1) || (current?.path ?? '');
  /** What is open, and the folder and the Leader it is on: a phone's head says it in place of the path. */
  function sayHead() {
    $('name').textContent = label() || t('files.title');
    $('place').textContent = [steps().at(-2), current?.node].filter(Boolean).join(' · ');
  }
  const button = (label, action) => {
    const item = node('button', label);
    item.type = 'button';
    item.addEventListener('click', action);
    return item;
  };
  function close() {
    controller?.abort(); controller = null;
    worker?.terminate(); worker = null;
    clearTimeout(highlightTimer);
    source?.stop(); source = null;
    for (const media of root.querySelectorAll('audio')) { media.pause(); media.removeAttribute('src'); media.load(); }
    if (blobUrl) url.revokeObjectURL(blobUrl);
    blobUrl = null; current = null; previewText = '';
    $('content').replaceChildren();
    $('entries').replaceChildren();
    $('views').hidden = true; $('actions').hidden = true;
  }
  async function request(path, signal) {
    const asked = current;
    const response = await send(path, { cache: 'no-store', headers: { Authorization: `Bearer ${getToken()}` }, signal }).catch(() => {
      if (asked) asked.unheard = true;
      throw new Error(t('web.login.unreachable'));
    });
    if (response.status === 401) unauthorized();
    return response;
  }
  async function checked(response) {
    if (response.ok) return response;
    const body = await response.json().catch(() => null);
    throw new Error(t(body?.error?.key ?? 'files.loadFailed'));
  }
  function entry({ name, path, kind }) {
    const item = node('li');
    item.dataset.key = path;
    const way = button(name, () => void open(current.node, path, null, true, kind));
    way.prepend(icon(kind === 'directory' ? 'folder' : 'file-text'));
    item.append(way);
    return item;
  }
  function warn(key) {
    $('warning').textContent = [$('warning').textContent, t(key)].filter(Boolean).join(' ');
  }
  /** Reading draws the document; Source is the text with its line numbers. Both copy the text. */
  function display(text, file, format, view, line, anchor, signal) {
    worker?.terminate(); worker = null; clearTimeout(highlightTimer);
    source?.stop(); source = null;
    $('content').replaceChildren();
    previewText = text;
    $('views').hidden = !format;
    if (view === 'reading') {
      const folder = file.path.slice(0, file.path.lastIndexOf('/')) || '/';
      const page = markdown(text, { node: current.node, folder, breaks: format === 'text' });
      if (page) {
        current.view = 'reading';
        $('reading').setAttribute('aria-pressed', 'true'); $('source').setAttribute('aria-pressed', 'false');
        $('content').append(page);
        if (anchor) scrollToAnchor(page, anchor);
        return;
      }
      $('views').hidden = true;
      warn('files.renderLimit');
    }
    current.view = format ? 'source' : null;
    $('reading').setAttribute('aria-pressed', 'false'); $('source').setAttribute('aria-pressed', 'true');
    source = codeView(text, file.language, line, signal);
  }
  /**
   * Source, in blocks of BLOCK lines. The browser lays out only the blocks near the
   * screen, and only those are coloured, as they come near: a long file opens at once.
   * Every line stays in the page, so finding, selecting and copying work as before.
   */
  function codeView(text, language, line, signal) {
    previewText = text;
    const starts = [0];
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) starts.push(at + 1);
    // A final newline ends the last line; it starts none.
    if (starts.length > 1 && starts.at(-1) === text.length) starts.pop();
    const lines = starts.length;
    const end = text.endsWith('\n') ? text.length - 1 : text.length;
    const digits = String(lines).length;
    const pre = node('pre', undefined, 'file-code');
    pre.dataset.key = 'code';
    const all = node('span', undefined, 'file-lines');
    const blocks = [];
    for (let first = 0; first < lines; first += BLOCK) {
      const last = Math.min(lines, first + BLOCK);
      const block = { from: starts[first], to: last < lines ? starts[last] - 1 : end, painted: false };
      block.element = node('span', undefined, 'file-block');
      const gutter = node('span', Array.from({ length: last - first }, (_, i) => String(first + i + 1).padStart(digits)).join('\n'), 'file-gutter');
      gutter.setAttribute('aria-hidden', 'true');
      block.code = node('code', text.slice(block.from, block.to));
      block.element.append(gutter, block.code);
      blocks.push(block);
    }
    all.append(...blocks.map((block) => block.element));
    pre.append(all); $('content').append(pre);
    if (line) showLine(pre, line);
    if (!language) return null;

    let colours = null;
    let stopped = false;
    let scheduled = false;
    const near = new Set(Observer ? [] : blocks);
    const painted = [];
    const plain = (block) => {
      block.code.replaceChildren(doc.createTextNode(text.slice(block.from, block.to)));
      block.painted = false;
    };
    const paint = (block) => {
      block.painted = true;
      painted.push(block);
      const { classes, runs, starts: at } = colours;
      // The last run that starts at or before the block.
      let low = 0; let high = at.length - 2;
      while (low < high) { const mid = (low + high + 1) >> 1; if (at[mid] <= block.from) low = mid; else high = mid - 1; }
      const fragment = doc.createDocumentFragment();
      let spans = 0;
      for (let run = low; run < at.length - 1 && at[run] < block.to; run++) {
        const piece = doc.createTextNode(text.slice(Math.max(at[run], block.from), Math.min(at[run + 1], block.to)));
        const tone = runs[2 * run + 1];
        if (!tone) { fragment.append(piece); continue; }
        if (++spans > BLOCK_SPANS) return;
        const span = node('span', undefined, classes[tone - 1]);
        span.append(piece);
        fragment.append(span);
      }
      block.code.replaceChildren(fragment);
    };
    const draw = () => {
      scheduled = false;
      if (stopped || signal.aborted) return;
      const until = performance.now() + FRAME_BUDGET;
      for (const block of near) {
        if (block.painted) continue;
        if (performance.now() > until) { schedule(); break; }
        paint(block);
      }
      // The blocks longest off screen go back to plain text, so a long read keeps no more than KEEP coloured.
      for (let i = 0; painted.length > KEEP && i < painted.length;) {
        if (near.has(painted[i])) i++;
        else plain(painted.splice(i, 1)[0]);
      }
    };
    const schedule = () => {
      if (scheduled || !colours) return;
      scheduled = true;
      frame(draw);
    };
    const byElement = new Map(blocks.map((block) => [block.element, block]));
    const observer = Observer ? new Observer((entries) => {
      for (const entry of entries) {
        const block = byElement.get(entry.target);
        if (entry.isIntersecting) near.add(block); else near.delete(block);
      }
      schedule();
    }, { root: pre, rootMargin: '100% 0px' }) : null;
    for (const block of blocks) observer?.observe(block.element);

    const fallback = () => { if (signal.aborted) return; worker?.terminate(); worker = null; clearTimeout(highlightTimer); if (!signal.aborted) warn('files.highlightFallback'); };
    try {
      worker = workerFactory();
      // A long file takes the worker longer; the text is there to read meanwhile.
      highlightTimer = setTimeout(fallback, Math.max(3000, text.length / 100));
      worker.onerror = fallback;
      worker.onmessage = (event) => {
        if (signal.aborted) return;
        clearTimeout(highlightTimer);
        worker?.terminate(); worker = null;
        colours = readColours(event.data, text.length);
        if (colours) schedule(); else fallback();
      };
      worker.postMessage({ text, language });
    } catch { fallback(); }
    return { stop: () => { stopped = true; observer?.disconnect(); } };
  }
  /** `anchor` names a heading to show; `again`, from a refresh, keeps the place and `view`, Reading or Source. */
  async function open(selected, path = null, line = null, navigate = true, kind = 'auto', { anchor = null, view = null, again = false } = {}) {
    const available = nodes();
    if (!selected && available.length === 1) selected = available[0].name;
    // A link to a line or a heading shows it; Back and a refresh show what was being read, once there was something to read.
    const left = again ? current?.drawn : turn(JSON.stringify([selected, path ?? '~', line, anchor]), { top: navigate && !!(line || anchor) });
    close();
    current = { node: selected, path, line, anchor, view: null, drawn: false };
    const active = controller = new AbortController();
    $('node').replaceChildren();
    const choose = node('option', t('files.chooseNode')); choose.value = ''; choose.hidden = true; $('node').append(choose);
    for (const target of available) { const option = node('option', target.name); option.value = target.name; $('node').append(option); }
    $('node').value = selected ?? '';
    $('path').value = path ?? '~';
    $('info').textContent = ''; $('warning').textContent = '';
    $('download').disabled = true; $('copy').disabled = true; $('up').disabled = true;
    sayHead();
    show();
    if (navigate && selected) push(fileHash(selected, path ?? '~', line) + (anchor ? `&anchor=${encodeURIComponent(anchor)}` : ''));
    if (!selected) { message('files.chooseNode'); return; }
    message('files.loading');
    const base = `/api/v1/nodes/${encodeURIComponent(selected)}/files`;
    const suffix = path === null ? '' : `?path=${encodeURIComponent(path)}`;
    try {
      let listing = null;
      if (kind !== 'file') {
        const response = await request(base + suffix, active.signal);
        if (response.ok) listing = await response.json();
        else if (kind === 'directory' || path === null) await checked(response);
      }
      if (active.signal.aborted) return;
      if (listing) {
        current.path = listing.path; $('path').value = listing.path;
        sayHead();
        changed();
        $('up').disabled = !listing.parent;
        $('up').onclick = () => void open(selected, listing.parent, null, true, 'directory');
        $('entries').replaceChildren(...listing.entries.map(entry));
        message(listing.entries.length ? null : 'files.empty');
        $('warning').textContent = listing.truncated ? t('files.directoryTruncated') : '';
        return;
      }
      const preview = await (await checked(await request(`${base}/preview${suffix}`, active.signal))).json();
      if (active.signal.aborted) return;
      const file = preview.file;
      current.path = file.path; $('path').value = file.path;
      sayHead();
      changed();
      $('actions').hidden = false;
      $('info').textContent = t('files.metadata', { name: file.name, size: file.size });
      $('up').disabled = false;
      $('up').onclick = () => void open(selected, file.path.slice(0, file.path.lastIndexOf('/')) || '/', null, true, 'directory');
      $('download').disabled = file.size > 25 * 1024 * 1024;
      $('download').onclick = () => void download(selected, file, active.signal);
      message(null);
      if (preview.text !== null) {
        $('copy').disabled = false;
        $('copy').onclick = async () => {
          try { await navigator.clipboard.writeText(previewText); if (!active.signal.aborted) done('files.copied'); }
          catch { if (!active.signal.aborted) message('files.loadFailed'); }
        };
        if (preview.truncated) $('warning').textContent = t('files.textTruncated') + (file.size > 25 * 1024 * 1024 ? ' ' + t('files.limit') : '');
        const format = markdown ? formatOf(file.name) : null;
        const draw = (next, at, heading) => display(preview.text, file, format, next, at, heading, active.signal);
        $('reading').onclick = () => { if (current && current.view !== 'reading') draw('reading', null, null); };
        $('source').onclick = () => { if (current && current.view !== 'source') draw('source', line, null); };
        draw(format && (view ?? (format === 'markdown' && !line ? 'reading' : 'source')), left ? null : line, left ? null : anchor);
        current.drawn = true;
      } else if (file.kind === 'image' || file.kind === 'audio') {
        if (file.size > 25 * 1024 * 1024) { message('files.limit'); return; }
        message('files.mediaLoading');
        const blob = await (await checked(await request(`${base}/content${suffix}`, active.signal))).blob();
        if (active.signal.aborted) return;
        blobUrl = url.createObjectURL(blob);
        const media = node(file.kind === 'image' ? 'img' : 'audio');
        media.src = blobUrl;
        media.addEventListener('error', () => { if (!active.signal.aborted) message('files.mediaFailed'); });
        if (file.kind === 'audio') media.controls = true;
        else { media.alt = file.name; const zoom = button(t('files.zoom'), () => media.classList.toggle('file-image-full')); $('content').append(zoom); }
        $('content').append(media); message(null);
      } else message(file.size > 25 * 1024 * 1024 ? 'files.limit' : 'files.mediaFailed');
    } catch (error) { if (!active.signal.aborted) $('result').textContent = error.message || t('files.loadFailed'); }
  }
  async function download(selected, file, signal) {
    try {
      const response = await checked(await request(`/api/v1/nodes/${encodeURIComponent(selected)}/files/content?path=${encodeURIComponent(file.path)}`, signal));
      const blob = await response.blob();
      if (signal.aborted) return;
      const address = url.createObjectURL(blob);
      const link = node('a'); link.href = address; link.download = file.name; root.append(link); link.click(); link.remove();
      setTimeout(() => url.revokeObjectURL(address), 1000);
    } catch (error) { if (!signal.aborted) $('result').textContent = error.message || t('files.loadFailed'); }
  }
  $('form').addEventListener('submit', (event) => { event.preventDefault(); void open($('node').value, $('path').value); });
  $('node').addEventListener('change', () => void open($('node').value));
  $('home').addEventListener('click', () => void open(current?.node));
  $('refresh').addEventListener('click', () => void open(current?.node, current?.path, current?.line, false, 'auto', { anchor: current?.anchor, view: current?.view, again: true }));
  const refresh = () => current && open(current.node, current.path, current.line, false, 'auto', { view: current.view, again: true });
  return {
    open, close, refresh, label,
    /** What HQ could not be asked for is asked for now. */
    again: () => { if (current?.unheard) void refresh(); },
    matches: (selected, path, line, anchor = null) => current?.node === selected && current?.path === path && current?.line === line && current?.anchor === anchor,
  };
}

/**
 * The worker's runs (file-highlight-worker.js), with where each starts; null unless they
 * cover the text exactly in tones it names.
 */
function readColours(data, length) {
  const { tones, runs } = data ?? {};
  if (!Array.isArray(tones) || !tones.every((name) => typeof name === 'string' && /^[a-z][a-z\d-]*$/.test(name))) return null;
  if (!(runs instanceof Uint32Array) || runs.length % 2) return null;
  const starts = new Float64Array(runs.length / 2 + 1);
  for (let run = 0; run < runs.length / 2; run++) {
    if (runs[2 * run + 1] > tones.length) return null;
    starts[run + 1] = starts[run] + runs[2 * run];
  }
  return starts.at(-1) === length ? { classes: tones.map((name) => `token ${name}`), runs, starts } : null;
}
