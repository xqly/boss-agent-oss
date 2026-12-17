import { scrollToAnchor } from './markdown.js';

/** A Markdown file opens formatted, and a text file can be (ADR-0043). */
const formatOf = (name) => (/\.(?:md|markdown)$/i.test(name) ? 'markdown' : /\.txt$/i.test(name) ? 'text' : null);

/**
 * Files are fetched with the existing sign-in, then displayed as text or private blobs.
 * `markdown(text, { node, folder, breaks })` draws a file as a document, or returns null when it is too large.
 */
export function createFileViewer({ root, t, getToken, nodes, show, unauthorized, hash: fileHash, markdown = null, changed = () => {},
  push = (address) => globalThis.history?.pushState(null, '', address),
  workerFactory = () => new Worker('/file-highlight-worker.js', { type: 'module' }), url = globalThis.URL }) {
  const doc = root.ownerDocument;
  const $ = (name) => root.querySelector(`[data-file="${name}"]`);
  let current = null;
  let controller = null;
  let blobUrl = null;
  let worker = null;
  let highlightTimer = null;
  let previewText = '';
  const node = (tag, text, className) => {
    const item = doc.createElement(tag);
    if (text !== undefined) item.textContent = text;
    if (className) item.className = className;
    return item;
  };
  const message = (key) => { $('result').textContent = key ? t(key) : ''; };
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
    for (const media of root.querySelectorAll('audio')) { media.pause(); media.removeAttribute('src'); media.load(); }
    if (blobUrl) url.revokeObjectURL(blobUrl);
    blobUrl = null; current = null; previewText = '';
    $('content').replaceChildren();
    $('entries').replaceChildren();
    $('views').hidden = true;
  }
  async function request(path, signal) {
    const response = await fetch(path, { cache: 'no-store', headers: { Authorization: `Bearer ${getToken()}` }, signal });
    if (response.status === 401) unauthorized();
    return response;
  }
  async function checked(response) {
    if (response.ok) return response;
    const body = await response.json().catch(() => null);
    throw new Error(t(body?.error?.key ?? 'files.loadFailed'));
  }
  function entry(label, path, kind) {
    const item = node('li');
    item.append(button(label, () => void open(current.node, path, null, true, kind)));
    return item;
  }
  function warn(key) {
    $('warning').textContent = [$('warning').textContent, t(key)].filter(Boolean).join(' ');
  }
  /** Reading draws the document; Source is the text with its line numbers. Both copy the text. */
  function display(text, file, format, view, line, anchor, signal) {
    worker?.terminate(); worker = null; clearTimeout(highlightTimer);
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
    codeView(text, file.language, line, signal);
  }
  function jump(pre, code, line) {
    if (!line) return;
    const height = parseFloat(globalThis.getComputedStyle?.(code).lineHeight) || 22.4;
    pre.scrollTop = Math.max(0, line - 3) * height;
  }
  function codeView(text, language, line, signal) {
    previewText = text;
    const pre = node('pre', undefined, 'file-code');
    const gutter = node('span', Array.from({ length: text.split('\n').length }, (_, i) => i + 1).join('\n'), 'file-gutter');
    gutter.setAttribute('aria-hidden', 'true');
    const code = node('code', text);
    pre.append(gutter, code); $('content').append(pre);
    jump(pre, code, line);
    if (!language) return;
    const fallback = () => { if (signal.aborted) return; worker?.terminate(); worker = null; clearTimeout(highlightTimer); if (!signal.aborted) warn('files.highlightFallback'); };
    try {
      worker = workerFactory();
      highlightTimer = setTimeout(fallback, 3000);
      worker.onerror = fallback;
      worker.onmessage = (event) => {
        if (signal.aborted) return;
        clearTimeout(highlightTimer);
        if (!event.data?.tokens) { fallback(); return; }
        try {
          const fragment = doc.createDocumentFragment();
          let budget = 50000;
          let rendered = '';
          const append = (target, value, depth = 0) => {
            if (--budget < 0 || depth > 64) throw new Error();
            if (typeof value === 'string') { rendered += value; target.append(doc.createTextNode(value)); }
            else if (Array.isArray(value)) for (const part of value) append(target, part, depth + 1);
            else {
              const span = node('span');
              const classes = [value.type, ...(Array.isArray(value.alias) ? value.alias : [value.alias])].filter((name) => typeof name === 'string' && /^[a-z][a-z\d_-]*$/i.test(name));
              span.className = ['token', ...classes].join(' ');
              append(span, value.content, depth + 1); target.append(span);
            }
          };
          append(fragment, event.data.tokens);
          if (rendered !== text) throw new Error();
          code.replaceChildren(fragment);
          jump(pre, code, line);
          worker?.terminate(); worker = null;
        } catch { fallback(); }
      };
      worker.postMessage({ text, language });
    } catch { fallback(); }
  }
  /** `anchor` names a heading to show; `view` keeps Reading or Source across a refresh. */
  async function open(selected, path = null, line = null, navigate = true, kind = 'auto', { anchor = null, view = null } = {}) {
    close();
    const available = nodes();
    if (!selected && available.length === 1) selected = available[0].name;
    current = { node: selected, path, line, anchor, view: null };
    const active = controller = new AbortController();
    $('node').replaceChildren();
    const choose = node('option', t('files.chooseNode')); choose.value = ''; $('node').append(choose);
    for (const target of available) { const option = node('option', target.name); option.value = target.name; $('node').append(option); }
    $('node').value = selected ?? '';
    $('path').value = path ?? '~';
    $('info').textContent = ''; $('warning').textContent = '';
    $('download').disabled = true; $('copy').disabled = true; $('up').disabled = true;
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
        changed();
        $('up').disabled = !listing.parent;
        $('up').onclick = () => void open(selected, listing.parent, null, true, 'directory');
        $('entries').replaceChildren(...listing.entries.map((item) => entry(`${item.kind === 'directory' ? '📁 ' : ''}${item.name}`, item.path, item.kind)));
        message(listing.entries.length ? null : 'files.empty');
        $('warning').textContent = listing.truncated ? t('files.directoryTruncated') : '';
        return;
      }
      const preview = await (await checked(await request(`${base}/preview${suffix}`, active.signal))).json();
      if (active.signal.aborted) return;
      const file = preview.file;
      current.path = file.path; $('path').value = file.path;
      changed();
      $('info').textContent = t('files.metadata', { name: file.name, size: file.size });
      $('up').disabled = false;
      $('up').onclick = () => void open(selected, file.path.slice(0, file.path.lastIndexOf('/')) || '/', null, true, 'directory');
      $('download').disabled = file.size > 25 * 1024 * 1024;
      $('download').onclick = () => void download(selected, file, active.signal);
      message(null);
      if (preview.text !== null) {
        $('copy').disabled = false;
        $('copy').onclick = async () => {
          try { await navigator.clipboard.writeText(previewText); if (!active.signal.aborted) message('files.copied'); }
          catch { if (!active.signal.aborted) message('files.loadFailed'); }
        };
        if (preview.truncated) $('warning').textContent = t('files.textTruncated') + (file.size > 25 * 1024 * 1024 ? ' ' + t('files.limit') : '');
        const format = markdown ? formatOf(file.name) : null;
        const draw = (next, at) => display(preview.text, file, format, next, line, at, active.signal);
        $('reading').onclick = () => { if (current && current.view !== 'reading') draw('reading', null); };
        $('source').onclick = () => { if (current && current.view !== 'source') draw('source', null); };
        draw(format && (view ?? (format === 'markdown' && !line ? 'reading' : 'source')), anchor);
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
  $('refresh').addEventListener('click', () => void open(current?.node, current?.path, current?.line, false, 'auto', { anchor: current?.anchor, view: current?.view }));
  return {
    open, close,
    refresh: () => current && open(current.node, current.path, current.line, false, 'auto', { view: current.view }),
    matches: (selected, path, line, anchor = null) => current?.node === selected && current?.path === path && current?.line === line && current?.anchor === anchor,
    /** The open file's or folder's own name. */
    label: () => (current?.path ? current.path.replace(/(.)\/+$/, '$1').split('/').at(-1) || current.path : ''),
  };
}
