import { formatBytes } from './logic.js';

/**
 * Files sent with a message (ADR-0035): the tray above a box, a task's, a side chat's or a
 * new conversation's, where each file goes to its Leader the moment it is chosen, and the
 * cards a sent message shows them as.
 */

/** What a Leader takes and keeps of one message's files. */
export const ATTACHMENT_BYTES_LIMIT = 25 * 1024 * 1024;
export const ATTACHMENTS_PER_MESSAGE = 10;
export const ATTACHMENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function maker(doc) {
  return function el(tag, props = {}, ...children) {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'on') for (const [name, handler] of Object.entries(value)) node.addEventListener(name, handler);
      else if (key in node) node[key] = value;
      else node.setAttribute(key, String(value));
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(typeof child === 'string' ? doc.createTextNode(child) : child);
    }
    return node;
  };
}

/**
 * The files waiting to go with each box's next message, one list per box. A file
 * uploads as soon as it is added; a message waits for every upload, and a file that
 * failed is uploaded again or removed.
 */
export function createAttachmentTray({ list, t, icon, upload, changed = () => {}, url = globalThis.URL }) {
  const el = maker(list.ownerDocument);
  const trays = new Map();
  let current = null;
  let counter = 0;
  const items = () => trays.get(current) ?? [];
  const set = (next) => { if (next.length) trays.set(current, next); else trays.delete(current); };
  const drop = (item) => { if (item.preview) url.revokeObjectURL(item.preview); };
  const update = () => { render(); changed(); };
  const held = (item) => [...trays.values()].some((files) => files.includes(item));

  async function send(item) {
    item.status = 'uploading';
    item.error = null;
    // Only the newest upload of a file names it: one to a Leader left since may still answer.
    const attempt = item.attempt = (item.attempt ?? 0) + 1;
    const result = await upload(item.file, item.node);
    if (item.attempt !== attempt || !held(item)) return;
    if (result.ok) Object.assign(item, { status: 'ready', info: result.attachment });
    else Object.assign(item, { status: 'failed', error: result.error });
    if (items().includes(item)) update();
  }

  /** Adds files for a message on `node`, whose Leader takes each up to `limit` bytes, and says why any were left out. */
  function add(files, node, limit = ATTACHMENT_BYTES_LIMIT) {
    const next = [...items()];
    let refused = null;
    for (const file of files) {
      if (next.length >= ATTACHMENTS_PER_MESSAGE) { refused = t('attachments.tooMany', { count: ATTACHMENTS_PER_MESSAGE }); break; }
      if (file.size > ATTACHMENT_BYTES_LIMIT) { refused = t('attachments.tooLarge', { megabytes: ATTACHMENT_BYTES_LIMIT / 1024 / 1024 }); continue; }
      if (file.size > limit) { refused = t('attachments.tooLargeForLeader', { megabytes: limit / 1024 / 1024 }); continue; }
      const picture = /^image\//.test(file.type ?? '');
      const item = { key: `a${++counter}`, file, node, name: file.name || 'file', size: file.size, picture, status: 'uploading', info: null, error: null, preview: picture ? url.createObjectURL(file) : null };
      next.push(item);
      void send(item);
    }
    set(next);
    update();
    return refused;
  }

  function remove(item) {
    set(items().filter((entry) => entry !== item));
    drop(item);
    update();
  }

  function retry(item) {
    void send(item);
    update();
  }

  function chip(item) {
    const name = item.info?.name ?? item.name;
    return el('li', { class: `attachment ${item.status}`, title: item.error ?? name },
      item.preview ? el('img', { src: item.preview, alt: '' }) : icon('file-text', 'attachment-icon'),
      el('span', { class: 'attachment-name' }, name),
      el('span', { class: 'attachment-size' }, formatBytes(item.size)),
      item.status === 'uploading' ? el('span', { class: 'attachment-state', role: 'status', 'aria-label': t('attachments.uploading', { name }) }, icon('loader-circle', 'spin')) : null,
      item.status === 'failed' ? el('button', { type: 'button', class: 'ghost icon-button', title: item.error, 'aria-label': t('attachments.retry', { name }), on: { click: () => retry(item) } }, icon('refresh-cw')) : null,
      el('button', { type: 'button', class: 'ghost icon-button', title: t('attachments.remove', { name }), 'aria-label': t('attachments.remove', { name }), on: { click: () => remove(item) } }, icon('x')));
  }

  function render() {
    const shown = items();
    list.replaceChildren(...shown.map(chip));
    list.hidden = shown.length === 0;
  }

  return {
    add,
    render,
    /** Shows the files of the box now open; each box keeps its own. */
    select(key) { current = key; render(); },
    get items() { return items(); },
    /** A message cannot go while a file is still uploading or failed. */
    blocking: () => items().some((item) => item.status !== 'ready'),
    /** Whether any box has a file waiting: a reload would drop it. */
    holding: () => trays.size > 0,
    /** The form's Leader changed: each file shown goes to `node` again, as it went to the last. */
    retarget(node) {
      const moved = items().filter((item) => item.node !== node);
      for (const item of moved) {
        Object.assign(item, { node, info: null });
        void send(item);
      }
      if (moved.length) update();
    },
    /** The files waiting in box `from` become box `to`'s, ahead of any there, uploads and all. */
    move(from, to) {
      const moving = trays.get(from) ?? [];
      if (from === to || !moving.length) return;
      trays.delete(from);
      trays.set(to, [...moving, ...(trays.get(to) ?? [])]);
      if (from === current || to === current) update();
    },
    /** The files for a message being sent, leaving the tray empty. */
    take() { const taken = items(); set([]); update(); return taken; },
    /** Puts back the files of a message that was refused, ahead of any added since: in the box open now, or in `key`'s. */
    restore(taken, key = current) {
      const next = [...taken, ...(trays.get(key) ?? [])].slice(0, ATTACHMENTS_PER_MESSAGE);
      if (next.length) trays.set(key, next); else trays.delete(key);
      if (key === current) update();
    },
    /** Lets go of the files of a message that went. */
    release(taken) { taken.forEach(drop); },
    /** Forgets every box's files, as at sign-out. */
    reset() { for (const tray of trays.values()) tray.forEach(drop); trays.clear(); render(); },
  };
}

/** Files dropped onto a box's form are attached to its next message, where `can()` says it takes files. */
export function wireDrop(form, can, add) {
  const dragging = (event) => {
    if (!can() || !event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    form.classList.add('dropping');
  };
  form.addEventListener('dragenter', dragging);
  form.addEventListener('dragover', dragging);
  form.addEventListener('dragleave', (event) => { if (!form.contains(event.relatedTarget)) form.classList.remove('dropping'); });
  form.addEventListener('drop', (event) => {
    form.classList.remove('dropping');
    if (!can() || !event.dataTransfer?.files.length) return;
    event.preventDefault();
    add([...event.dataTransfer.files]);
  });
}

/** A paste holding pictures or files attaches them, where `can()` says the box takes files; pasted words stay words. */
export function wirePaste(box, can, add) {
  box.addEventListener('paste', (event) => {
    const files = [...(event.clipboardData?.files ?? [])];
    if (!files.length || !can()) return;
    event.preventDefault();
    add(files);
  });
}

/**
 * Pictures from a Leader, kept as object URLs for the conversation to show. A sent
 * picture is seeded from the file the Operator chose, so it is never fetched back.
 */
export function createThumbnails({ load, url = globalThis.URL, limit = 40 }) {
  const kept = new Map();
  const keyOf = (node, path) => `${node}\u0000${path}`;
  function keep(key, entry) {
    kept.delete(key);
    kept.set(key, entry);
    while (kept.size > limit) {
      const [oldest, value] = kept.entries().next().value;
      if (value.src) url.revokeObjectURL(value.src);
      kept.delete(oldest);
    }
  }
  return {
    seed(node, path, blob) { keep(keyOf(node, path), { src: url.createObjectURL(blob), gone: false, waiting: [] }); },
    /** Calls `show(src)` with the picture, now or once it arrives; `null` when it is gone. */
    show(node, path, show) {
      const key = keyOf(node, path);
      const entry = kept.get(key);
      if (entry && !entry.waiting.length && (entry.src || entry.gone)) { show(entry.src); return; }
      if (entry) { entry.waiting.push(show); return; }
      const fresh = { src: null, gone: false, waiting: [show] };
      keep(key, fresh);
      void Promise.resolve().then(() => load(node, path)).catch(() => null).then((blob) => {
        if (blob) fresh.src = url.createObjectURL(blob);
        else fresh.gone = true;
        const waiting = fresh.waiting;
        fresh.waiting = [];
        for (const callback of waiting) callback(fresh.src);
      });
    },
  };
}

/**
 * A sent message's files, under its words. A picture shows itself and a file its name
 * and size; either opens in the file viewer. After the Leader's week, a card says so.
 */
export function attachmentCards(attachments, { doc = globalThis.document, t, icon, node, at, now = Date.now(), thumbnails, open }) {
  const el = maker(doc);
  const expired = now - at > ATTACHMENT_RETENTION_MS;
  const card = (attachment) => {
    const label = t('attachments.open', { name: attachment.name });
    if (expired) {
      return el('li', { class: 'attachment expired', title: attachment.name },
        icon('file-text', 'attachment-icon'), el('span', { class: 'attachment-name' }, attachment.name),
        el('span', { class: 'attachment-size' }, t('attachments.expired')));
    }
    if (attachment.image) {
      const picture = el('img', { alt: attachment.name });
      const button = el('button', { type: 'button', class: 'attachment-picture', title: attachment.name, 'aria-label': label, on: { click: () => open(node, attachment.path) } }, picture);
      thumbnails.show(node, attachment.path, (src) => {
        if (src) picture.src = src;
        else button.replaceWith(el('span', { class: 'attachment expired', title: attachment.name }, icon('file-text', 'attachment-icon'),
          el('span', { class: 'attachment-name' }, attachment.name), el('span', { class: 'attachment-size' }, t('attachments.expired'))));
      });
      return el('li', {}, button);
    }
    return el('li', {}, el('button', { type: 'button', class: 'attachment', title: attachment.name, 'aria-label': label, on: { click: () => open(node, attachment.path) } },
      icon('file-text', 'attachment-icon'), el('span', { class: 'attachment-name' }, attachment.name), el('span', { class: 'attachment-size' }, formatBytes(attachment.size))));
  };
  return el('ul', { class: 'message-attachments', 'aria-label': t('attachments.list') }, attachments.map(card));
}
