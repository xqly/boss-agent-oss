/**
 * Side chats beside a task (ADR-0027). Each one is a Session of its own that its Node
 * forked from the task's conversation: it starts knowing what the task knew, and adds
 * nothing to it. They are listed only here, with their task, docked beside it on a wide
 * screen and over it on a phone. Their requests are answered here too, on the same
 * cards as everywhere else.
 */
import { wireDrop, wirePaste } from './attachments.js';
import { escapePressed, fitToText, keepDraft, putBack, readDraft } from './boxes.js';
import { createThread, drawRows } from './threads.js';
import { activityOf, activityStep, canArchive, changesHistory, historyLines, isArchived, sessionActions, sessionAtWork, sessionRuntimeState, tabStorage } from './logic.js';

const keyOf = (node, id) => `${node}\u0000${id}`;
const enc = encodeURIComponent;

/** A task's side chats, oldest first: the order they were opened in. */
export function sideChatsOf(sessions, node, taskId) {
  return sessions
    .filter((session) => session.node === node && session.side_of === taskId && !isArchived(session))
    .sort((a, b) => a.created_at - b.created_at);
}

export function createSideChats({
  root, toggle, count, api, t, errorText, announce = () => {}, icon, messageRow, messageFacts = () => null, renderState, agentName,
  context, newId, modal, bringBack, timeOf, docked = () => {}, tray = null, lines = (all) => all,
  storage = tabStorage(), draftPrefix = () => 'boss.hub.draft:side:',
}) {
  const doc = root.ownerDocument;
  const find = (part) => doc.getElementById(`task-side-${part}`);
  /** The shown side chat's conversation, read as every conversation on the page is (ADR-0041). */
  const thread = createThread({ scroller: find('lines'), jump: find('jump') });
  /** Which side chat the conversation last drew: another one opens at its newest end. */
  let drawn = null;
  /** Per task: which side chat is shown, `null` for a new one. */
  const views = new Map();
  /** Per side chat: its history as last read, the reply being written, and a message on its way. */
  const chats = new Map();
  let openKey = null;
  let frame = 0;
  /** Which box's files the tray shows: each side chat keeps its own, and so does a new one (ADR-0035). */
  let trayShown = null;

  function el(tag, props = {}, ...children) {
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
  }

  const taskKey = (task) => (task ? keyOf(task.node, task.session_id) : null);
  /** Each side chat's unsent words, and a new one's, kept in this tab under its task (ADR-0040). */
  const draftKey = (key, sideId) => `${draftPrefix()}${key.replace('\u0000', '/')}/${sideId ?? 'new'}`;
  const kept = (key, sideId) => readDraft(storage, draftKey(key, sideId));
  const keep = (key, sideId, text) => keepDraft(storage, draftKey(key, sideId), text);
  const trayKey = (key, sideId) => `${key}\u0000${sideId ?? 'new'}`;

  function viewOf(task) {
    const key = taskKey(task);
    let view = views.get(key);
    if (!view) {
      view = { selected: null, started: new Set(), seen: false };
      views.set(key, view);
    }
    return view;
  }

  function chatOf(node, id) {
    const key = keyOf(node, id);
    let chat = chats.get(key);
    if (!chat) {
      chat = { node, id, entries: [], session: null, error: null, draft: '', pending: null, loaded: false, request: 0, timer: 0, retry: null };
      chats.set(key, chat);
    }
    return chat;
  }

  /** Whether a side chat can be started from the open task: its Node can, and there is a conversation to copy. */
  function available() {
    const { task, session } = context();
    return !!(task?.sideChats && session && !session.side_of && ['claude', 'codex'].includes(session.agent) && session.agent_session_id);
  }

  function listed() {
    const { task, sessions } = context();
    return task ? sideChatsOf(sessions, task.node, task.session_id) : [];
  }

  /**
   * Whether the box shown takes files: a side chat's where its Leader keeps them for a
   * message, a new one's where its Leader starts a conversation with them.
   */
  function attachable() {
    const { task, online } = context();
    if (!tray || !task || !online || openKey === null || openKey !== taskKey(task)) return false;
    const selected = viewOf(task).selected;
    if (selected === null) return available() && task.sessionAttachments === true;
    const session = listed().find((entry) => entry.session_id === selected) ?? chatOf(task.node, selected).session;
    return task.attachmentsSupported === true && !!session && sessionAcceptsPrompt(session, online);
  }

  /** The tray shows the files of the box shown. */
  function showTray(task) {
    const key = trayKey(taskKey(task), viewOf(task).selected);
    if (!tray || trayShown === key) return;
    trayShown = key;
    tray.select(key);
  }

  function attach(files) {
    const { task } = context();
    if (!files.length || !task || !attachable()) return;
    showTray(task);
    const refused = tray.add(files, task.node, task.attachmentLimit);
    setResult(refused ? 'error' : '', refused ?? '');
    render();
  }

  function isOpen() {
    return openKey !== null;
  }

  /** The side chat whose requests the panel shows, for the page's cards to be docked in. */
  function dock() {
    const { task } = context();
    if (openKey === null || !task || openKey !== taskKey(task)) return null;
    const selected = viewOf(task).selected;
    return selected ? { node: task.node, session_id: selected, container: find('requests') } : null;
  }

  /** False when HQ gave no answer. */
  async function load(chat) {
    const request = ++chat.request;
    const { status, body } = await api('GET', `/api/v1/nodes/${enc(chat.node)}/sessions/${enc(chat.id)}/history`);
    const last = request === chat.request;
    if (request < (chat.answered ?? 0) || !last && status !== 200) return;
    if (status === 200) {
      chat.answered = request;
      chat.entries = body.entries;
      // One asked before the last shows its lines (as in app.js), and what it says of the Intern may be old.
      if (last || !chat.loaded) chat.session = { ...body.session, node: chat.node };
      chat.error = null;
      chat.loaded = true;
      if (chat.torn) chat.draft = chat.draft.slice(chat.torn);
      chat.torn = 0;
      if (chat.pending && body.entries.some((entry) => entry.kind === 'prompt' && entry.at >= chat.pending.at - 60_000 && entry.text === chat.pending.text)) chat.pending = null;
      if (last) void markRead(chat);
    } else if (status !== 0 || !chat.loaded) {
      chat.error = status === 404 ? null : errorText(status, body);
    }
    render();
    return status !== 0;
  }

  /**
   * The page was not told of everything (ADR-0054): the side chat shown is read again now, the
   * others as they are shown. What was written of a reply by now has a hole in it, and goes then.
   * False when HQ gave no answer.
   */
  async function reread() {
    for (const chat of chats.values()) chat.torn = chat.draft.length;
    const chat = [...chats.values()].find(shown);
    return chat ? load(chat) : true;
  }

  function scheduleLoad(chat, ms = 200) {
    clearTimeout(chat.timer);
    chat.timer = setTimeout(() => void load(chat), ms);
  }

  /** A side chat's answer shown here is read; an unread one would read as waiting on the Operator. */
  async function markRead(chat) {
    const resultId = chat.session?.unread_result;
    if (!resultId || !shown(chat) || doc.hidden) return;
    await api('POST', `/api/v1/nodes/${enc(chat.node)}/sessions/${enc(chat.id)}/read`, { result_id: resultId });
  }

  function shown(chat) {
    const { task } = context();
    return openKey !== null && !!task && task.node === chat.node && viewOf(task).selected === chat.id;
  }

  function open(sideId = null, { focus = true } = {}) {
    const { task } = context();
    if (!task) return;
    const view = viewOf(task);
    if (sideId === null && !available()) return;
    view.selected = sideId;
    view.seen = true;
    openKey = taskKey(task);
    root.hidden = false;
    modal.set(true);
    thread.follow();
    if (sideId) void load(chatOf(task.node, sideId));
    find('text').value = kept(openKey, sideId);
    fitToText(find('text'));
    render();
    // The shown side chat's requests are answered here; the cards move with it.
    docked();
    if (focus) find('text').focus({ preventScroll: true });
  }

  /** Closes the panel; what was written in each side chat's box stays for when it opens again. */
  function close(restoreFocus = true) {
    if (openKey === null) return;
    const view = views.get(openKey);
    if (view) keep(openKey, view.selected, find('text').value);
    openKey = null;
    const focused = root.contains(doc.activeElement);
    root.hidden = true;
    modal.set(false);
    toggle.setAttribute('aria-expanded', 'false');
    docked();
    if (restoreFocus && focused && !toggle.hidden) toggle.focus({ preventScroll: true });
  }

  function select(sideId) {
    const { task } = context();
    if (!task) return;
    const view = viewOf(task);
    keep(taskKey(task), view.selected, find('text').value);
    open(sideId);
  }

  /**
   * Sends what the side chat's box holds, its files too: to the side chat shown, or as
   * the first question of a new one, which the Node forks from the task. One started
   * from the task's box is handed that box's files.
   */
  async function send(text = find('text').value, { fromTask = false, files = [] } = {}) {
    const { task, online } = context();
    if (!task || !online) return false;
    const view = viewOf(task);
    const selected = fromTask ? null : view.selected;
    if (!fromTask) showTray(task);
    const own = !fromTask && attachable() ? tray.items : [];
    const attached = fromTask ? files : own;
    // A new side chat starts with a question; one already open takes files alone too.
    if (selected === null ? !text.trim() : !text.trim() && !attached.length) return false;
    if (own.length && tray.blocking()) return false;
    if (selected === null && !available()) return false;
    const target = selected ? chatOf(task.node, selected) : null;
    // One message at a time, as in the task's box: a second one sent now would fork a second chat.
    if (target ? target.pending : view.sending) return false;
    const ids = attached.map((file) => file.info.id);
    const identity = JSON.stringify([task.node, task.session_id, selected, text, ids]);
    const pending = { text, at: Date.now(), ...(attached.length ? { attachments: attached.map((file) => file.info) } : {}) };
    const retry = view.retry?.identity === identity ? view.retry : { identity, key: newId() };
    view.retry = retry;
    const taken = own.length ? tray.take() : [];
    if (!fromTask) {
      find('text').value = '';
      fitToText(find('text'));
      keep(taskKey(task), selected, '');
    }
    setResult('', '');
    if (target) {
      target.pending = pending;
      thread.follow();
    } else {
      view.sending = pending;
      if (fromTask) open(null, { focus: false });
    }
    render();
    const path = selected
      ? `/api/v1/nodes/${enc(task.node)}/sessions/${enc(selected)}/prompt`
      : `/api/v1/nodes/${enc(task.node)}/sessions/${enc(task.session_id)}/side`;
    const words = selected ? { text } : { prompt: text };
    const { status, body } = await api('POST', path, { ...words, ...(ids.length ? { attachments: ids } : {}) }, retry.key);
    if (status === 200 || status === 201 || status === 202 || status >= 400 && status < 500) view.retry = null;
    if (status === 200 || status === 201 || status === 202) {
      if (taken.length) tray.release(taken);
      if (!selected && body?.session_id) {
        view.sending = null;
        view.started.add(body.session_id);
        const chat = chatOf(task.node, body.session_id);
        chat.pending = pending;
        if (openKey === taskKey(task) && viewOf(task).selected === null) {
          view.selected = body.session_id;
          // Words and files added while it started are now that chat's, not the next new one's.
          keep(openKey, body.session_id, find('text').value);
          keep(openKey, null, '');
          tray?.move(trayKey(openKey, null), trayKey(openKey, body.session_id));
          scheduleLoad(chat, 0);
        }
      } else if (target) scheduleLoad(target, 0);
      if (status === 202) setResult('info', t('web.task.sentPending'));
      render();
      return true;
    }
    if (target) target.pending = null;
    else view.sending = null;
    if (!fromTask) giveBack(task, selected, text, taken);
    setResult('error', errorText(status, body));
    render();
    return false;
  }

  /** A message that did not go returns to the box of the side chat it was written in, ahead of anything written since. */
  function giveBack(task, sideId, text, taken) {
    const key = taskKey(task);
    if (taken.length) tray.restore(taken, trayKey(key, sideId));
    if (openKey === key && viewOf(task).selected === sideId) {
      const box = find('text');
      box.value = putBack(text, box.value);
      fitToText(box);
      keep(key, sideId, box.value);
    } else {
      keep(key, sideId, putBack(text, kept(key, sideId)));
    }
  }

  async function stop(session) {
    const { status, body } = await api('POST', `/api/v1/nodes/${enc(session.node)}/sessions/${enc(session.session_id)}/interrupt`);
    if (status !== 202 && status !== 200) setResult('error', errorText(status, body));
  }

  async function archive(session) {
    const { task } = context();
    const { status, body } = await api('POST', `/api/v1/nodes/${enc(session.node)}/sessions/${enc(session.session_id)}/archive`);
    if (status !== 200 && status !== 202) { setResult('error', errorText(status, body)); return; }
    if (task) {
      const view = viewOf(task);
      view.started.delete(session.session_id);
      if (view.selected === session.session_id) view.selected = null;
    }
    session.archived_at = body?.session?.archived_at ?? Date.now();
    render();
  }

  function setResult(tone, text) {
    const node = find('result');
    node.className = `result ${tone ?? ''}`;
    node.textContent = text ?? '';
  }

  function label(session) {
    return session.title || t('web.side.untitled', { time: timeOf(session.created_at) });
  }

  function tab(session, selected) {
    return el('button', {
      type: 'button', class: `side-tab${selected ? ' selected' : ''}`, 'aria-pressed': String(selected), title: label(session),
      on: { click: () => select(session.session_id) },
    }, el('span', { class: `side-dot state-${sessionRuntimeState(session)}`, 'aria-hidden': 'true' }), el('span', { class: 'side-tab-label' }, label(session)));
  }

  /** The chat's rows for `drawRows`: a line drawn before from the same facts is not drawn again. */
  function lineRows(chat, session, task) {
    const agent = agentName(session?.agent ?? context().session?.agent ?? 'agent');
    const ctx = { node: chat.node, session: { cwd: session?.cwd ?? task.session?.cwd } };
    const said = historyLines(chat.entries, context().mine);
    if (chat.pending) said.push({ role: 'you', at: chat.pending.at, text: chat.pending.text, attachments: chat.pending.attachments, pending: true, key: 'pending' });
    const rows = lines(said).map((line) => ({
      key: line.key, facts: messageFacts(line, agent, ctx),
      draw: () => {
        const row = messageRow(line, agent, ctx);
        // An answer can be taken back to the task, to edit and send there.
        if (line.role === 'agent') {
          row.querySelector('.message-meta')?.prepend(el('button', {
            type: 'button', class: 'ghost side-back', on: { click: () => { bringBack(line.text); if (modal.covers()) close(false); } },
          }, t('web.side.addToTask')));
        }
        return row;
      },
    }));
    const activity = sessionAtWork(session) ? activityOf(context().activity, chat.node, chat.id) : null;
    if (activity?.steps.length) {
      const step = activity.steps.at(-1);
      const line = activityStep(step.tool_name, step.tool_input, session.cwd);
      rows.push({ key: 'doing', facts: null, draw: () => el('li', { class: 'doing side-doing', 'data-line': 'doing' },
        el('div', { class: 'doing-head' }, el('span', { class: 'live-dot', 'aria-hidden': 'true' }), el('span', { class: 'name' }, agent),
          el('span', { class: 'doing-count' }, t('web.task.working', { count: activity.count }))),
        el('ol', { class: 'doing-steps', 'aria-label': t('web.task.activityLabel') },
          el('li', { class: 'step current', title: line.title }, icon.tool(step.tool_name, 'step-icon'),
            el('span', { class: 'tool' }, line.tool), el('span', { class: 'detail' }, line.detail)))) });
    }
    if (chat.draft) {
      const draft = { role: 'agent', at: 0, text: chat.draft.length > 20_000 ? `…${chat.draft.slice(-20_000)}` : chat.draft, key: 'draft' };
      rows.push({ key: 'draft', facts: messageFacts(draft, agent, ctx), draw: () => el('li', { class: 'agent draft', 'data-line': 'draft' },
        el('div', { class: 'who' }, el('span', { class: 'avatar' }, icon('bot')), el('span', { class: 'name' }, agent), el('span', { class: 'at' }, t('web.feed.writing'))),
        messageRow({ ...draft, at: Date.now() }, agent, ctx).querySelector('.text')) });
    }
    return rows;
  }

  function render() {
    const { task, online } = context();
    const can = available();
    const list = listed();
    toggle.hidden = !(can || list.length);
    count.textContent = list.length ? String(list.length) : '';
    if (openKey !== null && (openKey !== taskKey(task) || !(can || list.length))) close(false);
    toggle.setAttribute('aria-expanded', String(openKey !== null));
    if (openKey === null) return;
    const view = viewOf(task);
    // One archived or gone leaves for a new one; one just started is not listed yet.
    if (view.selected && !list.some((session) => session.session_id === view.selected) && !view.started.has(view.selected)) view.selected = null;
    if (view.selected === null && !can && list.length) view.selected = list.at(-1).session_id;

    find('tabs').replaceChildren(...list.map((session) => tab(session, session.session_id === view.selected)),
      ...(view.selected && !list.some((session) => session.session_id === view.selected) ? [el('span', { class: 'side-tab selected' }, el('span', { class: 'side-dot state-working', 'aria-hidden': 'true' }), el('span', { class: 'side-tab-label' }, t('web.side.new')))] : []),
      ...(can ? [el('button', { type: 'button', class: `side-tab side-new${view.selected === null ? ' selected' : ''}`, 'aria-pressed': String(view.selected === null), on: { click: () => select(null) } }, t('web.side.new'))] : []));

    const session = view.selected ? list.find((entry) => entry.session_id === view.selected) ?? chatOf(task.node, view.selected).session : null;
    const chat = view.selected ? chatOf(task.node, view.selected) : null;
    const head = find('head');
    head.hidden = !session;
    if (session) {
      renderState(find('state'), session);
      const actions = sessionActions(session, online);
      find('stop').hidden = !actions.stop;
      find('archive').hidden = !canArchive(session, online);
    }

    const lines = find('lines');
    const showing = `${openKey}\u0000${view.selected ?? ''}`;
    const another = showing !== drawn;
    if (another) thread.follow();
    drawn = showing;
    thread.keep(() => {
      const focusedLine = lines.contains(doc.activeElement) ? doc.activeElement.closest('li')?.dataset.line : undefined;
      if (another) lines.replaceChildren();
      const sending = { role: 'you', at: view.sending?.at, text: view.sending?.text, attachments: view.sending?.attachments, pending: true, key: 'pending' };
      const ctx = { node: task.node, session: task.session };
      const agent = agentName(context().session?.agent ?? 'agent');
      drawRows(lines, chat ? lineRows(chat, session, task) : view.sending ? [{ key: 'pending', facts: messageFacts(sending, agent, ctx), draw: () => messageRow(sending, agent, ctx) }] : []);
      if (chat?.error) lines.append(el('li', { class: 'event tone-error' }, icon('octagon-x'), el('span', { class: 'event-text' }, chat.error)));
      if (focusedLine !== undefined && !lines.contains(doc.activeElement)) lines.querySelector(`li[data-line="${CSS.escape(focusedLine)}"] button`)?.focus({ preventScroll: true });
    });

    const field = find('text');
    const sending = !!view.sending || !!chat?.pending;
    field.disabled = !online;
    showTray(task);
    find('attach').hidden = !attachable();
    find('attach').title = t('attachments.attach');
    // Send waits for every file chosen to reach the Leader.
    find('send').disabled = !online || sending || (view.selected === null ? !can : session ? !sessionAcceptsPrompt(session, online) : true)
      || (attachable() && !!tray?.blocking());
  }

  function sessionAcceptsPrompt(session, online) {
    const controls = session.controls ?? { prompt: session.origin === 'daemon' };
    return online && controls.prompt !== false && !isArchived(session) && !session.recovery;
  }

  /** Stream events for side chats: the reply grows in place, anything else reads the history again. */
  function onEvent(node, event) {
    const chat = chats.get(keyOf(node, event.session_id));
    if (event.type === 'session.created' && event.side_of) {
      schedule();
      return;
    }
    if (!chat) return;
    if (event.type === 'turn.delta') {
      chat.draft += event.text;
      if (shown(chat)) schedule();
      return;
    }
    if (event.type === 'turn.activity') {
      if (shown(chat)) schedule();
      return;
    }
    if (event.type === 'turn.output' || event.type === 'turn.completed' || event.type === 'session.exited') {
      chat.draft = '';
      chat.torn = 0;
    }
    if (!changesHistory(event)) return;
    if (shown(chat)) scheduleLoad(chat);
    else chat.loaded = false;
    if (event.type === 'turn.completed' && shown(chat) && !doc.hidden) announce(t('web.feed.turnComplete'));
  }

  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = 0; render(); });
  }

  /**
   * `/btw` or `/side` in the task's box: the question starts a side chat, with the files
   * handed over from that box; none opens an empty one.
   */
  async function start(question, files = []) {
    if (!available()) return false;
    if (!question.trim()) {
      open(null);
      return true;
    }
    return send(question, { fromTask: true, files });
  }

  /** Whether a side chat started now takes the task's files with its question. */
  function startsWithFiles() {
    const { task } = context();
    return !!tray && available() && task?.sessionAttachments === true;
  }

  /** Sign-out: nothing of one account's side chats stays for the next. */
  function forget() {
    close(false);
    for (const chat of chats.values()) clearTimeout(chat.timer);
    chats.clear();
    views.clear();
    tray?.reset();
    trayShown = null;
  }

  find('close').addEventListener('click', () => close());
  find('form').addEventListener('submit', (event) => { event.preventDefault(); void send(); });
  // Files come from the paperclip, a paste or a drop onto the box, where the box shown takes them.
  find('attach').addEventListener('click', () => find('attach-input').click());
  find('attach-input').addEventListener('change', () => {
    attach([...find('attach-input').files]);
    find('attach-input').value = '';
  });
  wirePaste(find('text'), attachable, attach);
  wireDrop(find('form'), attachable, attach);
  // The send key is the page's own (boxes.js); the words are kept as they are written.
  find('text').addEventListener('input', () => {
    if (openKey !== null) keep(openKey, views.get(openKey)?.selected ?? null, find('text').value);
  });
  find('stop').addEventListener('click', () => {
    const { task } = context();
    const selected = task ? viewOf(task).selected : null;
    const session = selected ? listed().find((entry) => entry.session_id === selected) : null;
    if (session) void stop(session);
  });
  find('archive').addEventListener('click', () => {
    const { task } = context();
    const selected = task ? viewOf(task).selected : null;
    const session = selected ? listed().find((entry) => entry.session_id === selected) : null;
    if (session) void archive(session);
  });
  root.addEventListener('keydown', (event) => {
    if (escapePressed(event)) close();
  });
  toggle.addEventListener('click', () => {
    if (openKey !== null) { close(); return; }
    const { task } = context();
    if (!task) return;
    // Where the Operator left it, or else the newest one; a new one where there is none.
    const view = viewOf(task);
    const listedNow = listed();
    const target = view.seen && (view.selected === null || listedNow.some((session) => session.session_id === view.selected))
      ? view.selected : listedNow.at(-1)?.session_id ?? null;
    if (target !== null || available()) open(target);
  });

  return { available, startsWithFiles, render, open, close, isOpen, dock, onEvent, reread, start, forget, schedule, keep: thread.keep };
}
