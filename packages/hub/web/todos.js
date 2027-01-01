/**
 * The User's Todos (ADR-0026): their own list on the Hub, belonging to no Node or
 * Project. Every change goes to `/api/v1/todos`. The stream's `todo.changed` tells each
 * of the User's pages to read the list again, so a phone and a desktop tab agree.
 *
 * A redraw never loses what the Operator is writing: an edit's words are kept here as
 * they are typed, not only in its fields, and focus goes back where it was.
 */
import { reveal } from './threads.js';

/** Open ones first, newest first; then done ones, most recently done first, as the Hub sends them. */
export function sortTodos(todos) {
  return [...todos].sort((a, b) =>
    Number(a.done_at !== null) - Number(b.done_at !== null)
    || (b.done_at ?? b.created_at) - (a.done_at ?? a.created_at)
    || b.created_at - a.created_at);
}

/** One line, as the Hub keeps a title. */
const oneLine = (value) => value.replace(/\s+/g, ' ').trim();

/**
 * `elements` are the view's own: `list` and `doneList` for the open and done Todos,
 * `done` (the section around `doneList`) and `doneCount`, `empty`, `result`, the add
 * `form` with its `title` field and `add` button and its `addResult`, and the
 * navigation's `count`. `ago` and `when` say a Hub timestamp's age and its date.
 */
export function createTodos({ elements, api, t, errorText, confirmation, ago, when, plan, openTask, stateLabel, loaded, icon = null }) {
  const { list, doneList, done, doneCount, empty, result, form, title, add, addResult, count } = elements;
  const doc = list.ownerDocument;
  /** A change's or a step's failure in the page's language: its key's words, else its code's, else its own. */
  const failureText = (failure) => errorText(0, { error: { code: failure.code, message: failure.text, key: failure.key, params: failure.params } });
  const state = {
    todos: [],
    loaded: false,
    /** What the view says over the list: a read that failed, or a Todo gone elsewhere. */
    notice: null,
    /** Every read and every change applied here moves it on, so an older read cannot undo a newer change. */
    request: 0,
    /** The Todo being edited and the words written so far: `{id, title, notes}`. */
    editing: null,
    /** The Todo whose Delete waits to be confirmed. */
    confirming: null,
    /** On a phone, the Todo whose buttons are open under it from its ⋯ (ADR-0045). */
    unfolded: null,
    confirmTimer: null,
    /** Todos with a change on its way, and what it asks for, by id. */
    busy: new Map(),
    /** What failed for one Todo, by id. */
    failures: new Map(),
    adding: false,
    timer: null,
  };

  function el(tag, props = {}, ...children) {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'on') for (const [event, handler] of Object.entries(value)) node.addEventListener(event, handler);
      else if (key in node) node[key] = value;
      else node.setAttribute(key, String(value));
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(typeof child === 'string' ? doc.createTextNode(child) : child);
    }
    return node;
  }

  const setResult = (node, tone, text) => {
    node.className = `result ${tone ?? ''}`;
    node.textContent = text ?? '';
  };
  const path = (id) => `/api/v1/todos/${encodeURIComponent(id)}`;
  const rowOf = (id) => [...list.children, ...doneList.children].find((row) => row.dataset.todo === id) ?? null;
  const focusIn = (id, role) => rowOf(id)?.querySelector(`[data-role="${role}"]`)?.focus({ preventScroll: true });

  async function load() {
    const request = ++state.request;
    const res = await api('GET', '/api/v1/todos');
    if (request !== state.request) return;
    if (res.status === 200) {
      state.todos = sortTodos(res.body.todos);
      state.loaded = true;
      if (state.notice?.read) state.notice = null;
    } else if (res.status !== 0 || !state.loaded) {
      // HQ out of reach takes nothing from a list already here, and the page says that it is.
      state.notice = { tone: 'error', text: errorText(res.status, res.body), read: true };
    }
    if (state.editing && !state.todos.some((todo) => todo.id === state.editing.id)) state.editing = null;
    render();
    loaded?.();
  }

  /** A change was announced: read the list once, however many arrive together. */
  function schedule() {
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      void load();
    }, 150);
  }

  function apply(todo) {
    state.request++;
    state.todos = sortTodos([...state.todos.filter((item) => item.id !== todo.id), todo]);
    render();
  }

  /** Deleted, here or elsewhere: whatever was being done to it ends with it. */
  function drop(id) {
    state.request++;
    state.todos = state.todos.filter((item) => item.id !== id);
    if (state.editing?.id === id) state.editing = null;
    if (state.confirming === id) state.confirming = null;
    state.failures.delete(id);
    render();
  }

  function gone(id) {
    state.notice = { tone: 'error', text: t('web.apiError.unknown_todo') };
    drop(id);
  }

  /** The Operator has moved on: what a Todo gone elsewhere left to say is said. A failed read still stands. */
  function quiet() {
    if (state.notice && !state.notice.read) state.notice = null;
  }

  async function addTodo(event) {
    event.preventDefault();
    const words = oneLine(title.value);
    if (!words || state.adding) return;
    state.adding = true;
    add.disabled = true;
    quiet();
    setResult(addResult, '', '');
    const res = await api('POST', '/api/v1/todos', { title: words });
    state.adding = false;
    add.disabled = false;
    if (res.status !== 201) return setResult(addResult, 'error', errorText(res.status, res.body));
    // Words typed while it was being added are the next Todo's.
    if (oneLine(title.value) === words) title.value = '';
    apply(res.body.todo);
  }

  async function change(todo, body, after) {
    state.busy.set(todo.id, body);
    state.failures.delete(todo.id);
    quiet();
    render();
    const res = await api('PATCH', path(todo.id), body);
    state.busy.delete(todo.id);
    if (res.status === 200) {
      after?.();
      apply(res.body.todo);
    } else if (res.status === 404) {
      gone(todo.id);
    } else {
      state.failures.set(todo.id, errorText(res.status, res.body));
      render();
    }
    return res.status;
  }

  /**
   * Where a Todo stands now, as a function that gives focus to the one that takes its place
   * once it has left the list. The Operator may be writing elsewhere by then, and goes on.
   */
  function placeOf(id, from) {
    const index = [...from.children].findIndex((item) => item.dataset.todo === id);
    return () => {
      const active = doc.activeElement;
      if (active && active !== doc.body && !from.contains(active)) return;
      const next = from.children[Math.min(index, from.children.length - 1)];
      (next?.querySelector('[data-role="done"]') ?? title).focus({ preventScroll: true });
    };
  }

  /** A Todo that moves to the other list leaves focus where it stood in this one. */
  async function setDone(todo, isDone) {
    const from = isDone ? list : doneList;
    const focusNext = placeOf(todo.id, from);
    await change(todo, { done: isDone });
    if (rowOf(todo.id)?.parentNode === from) return focusIn(todo.id, 'done');
    focusNext();
  }

  /** A step of a Todo its card started (ADR-0032): ticked, retried, or opened. */
  async function stepChange(todo, step, method, suffix = '', body) {
    const key = `${todo.id}/${step.id}`;
    state.busy.set(key, body ?? null);
    state.failures.delete(todo.id);
    render();
    const res = await api(method, `${path(todo.id)}/steps/${encodeURIComponent(step.id)}${suffix}`, body);
    state.busy.delete(key);
    if (res.status === 404 && res.body?.error?.code === 'unknown_todo') return gone(todo.id);
    if (res.status >= 300) state.failures.set(todo.id, errorText(res.status, res.body));
    void load();
  }

  async function planTodo(todo) {
    if (!plan) return;
    state.failures.delete(todo.id);
    const answer = await plan(todo);
    if (!answer.ok) {
      state.failures.set(todo.id, answer.text);
      render();
    }
  }

  function stepRow(todo, step) {
    const key = `${todo.id}/${step.id}`;
    const busy = state.busy.has(key);
    const ticked = typeof state.busy.get(key)?.done === 'boolean' ? state.busy.get(key).done : step.done_at !== null;
    const error = step.start_error;
    const label = step.status ? stateLabel(step.status) : step.node_removed ? t('web.todos.stepNodeRemoved')
      : error ? t('web.todos.stepNotStarted') : step.session_id ? t('web.todos.stepUnknown') : t('web.todos.stepStarting');
    return el('li', { class: `todo-step${step.done_at === null ? '' : ' done'}`, 'data-step': step.id },
      el('input', { type: 'checkbox', class: 'todo-check', checked: ticked, disabled: busy, 'aria-label': step.prompt,
        on: { change: (event) => void stepChange(todo, step, 'PATCH', '', { done: event.target.checked }) } }),
      el('div', { class: 'todo-step-text' },
        el('span', { class: 'todo-step-where' }, `${step.node} · ${step.project}`,
          el('span', { class: `chip ${step.status ?? (error ? 'error' : '')}` }, label)),
        el('span', { class: 'todo-step-prompt', title: step.prompt }, step.prompt),
        error ? el('span', { class: 'result error' }, failureText(error)) : null),
      el('div', { class: 'todo-actions' },
        step.session_id
          ? el('button', { type: 'button', class: 'ghost todo-step-open', on: { click: () => openTask(step.node, step.session_id) } },
            el('span', {}, t('web.card.viewSession')), icon ? icon('chevron-right') : null)
          : error && !step.node_removed ? el('button', { type: 'button', class: 'ghost', disabled: busy, on: { click: () => void stepChange(todo, step, 'POST', '/start') } }, t('web.todos.retry')) : null));
  }

  function startEdit(todo) {
    state.editing = { id: todo.id, title: todo.title, notes: todo.notes };
    state.confirming = null;
    state.failures.delete(todo.id);
    quiet();
    render();
    focusIn(todo.id, 'title');
    reveal(rowOf(todo.id));
  }

  function cancelEdit() {
    const id = state.editing?.id;
    state.editing = null;
    render();
    if (id) focusIn(id, 'edit');
  }

  async function save(event) {
    event.preventDefault();
    const draft = state.editing;
    const todo = draft && state.todos.find((item) => item.id === draft.id);
    if (!todo || state.busy.has(todo.id) || !oneLine(draft.title)) return;
    const status = await change(todo, { title: oneLine(draft.title), notes: draft.notes }, () => {
      if (state.editing === draft) state.editing = null;
    });
    if (status === 200) focusIn(todo.id, 'edit');
  }

  function askDelete(todo) {
    if (state.editing?.id === todo.id) state.editing = null;
    state.confirming = todo.id;
    quiet();
    render();
    const question = rowOf(todo.id)?.querySelector('.confirm-row');
    question?.querySelector('.keep').focus({ preventScroll: true });
    reveal(question);
    clearTimeout(state.confirmTimer);
    state.confirmTimer = setTimeout(() => {
      if (state.confirming !== todo.id) return;
      state.confirming = null;
      render();
    }, 15_000);
  }

  function keep(todo) {
    state.confirming = null;
    render();
    focusIn(todo.id, 'delete');
  }

  function unfold(todo) {
    state.unfolded = state.unfolded === todo.id ? null : todo.id;
    render();
    focusIn(todo.id, 'more');
    if (state.unfolded) reveal(rowOf(todo.id));
  }

  async function remove(todo) {
    const focusNext = placeOf(todo.id, todo.done_at === null ? list : doneList);
    state.confirming = null;
    state.busy.set(todo.id, null);
    render();
    const res = await api('DELETE', path(todo.id));
    state.busy.delete(todo.id);
    if (res.status === 204 || res.status === 404) {
      drop(todo.id);
      focusNext();
      return;
    }
    state.failures.set(todo.id, errorText(res.status, res.body));
    render();
  }

  function editor(draft, busy) {
    return el('form', { class: 'todo-edit', on: {
      submit: (event) => void save(event),
      keydown: (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        cancelEdit();
      },
    } },
    el('label', {}, el('span', {}, t('web.todos.titleField')),
      el('input', { type: 'text', 'data-role': 'title', required: true, maxLength: 200, autocomplete: 'off', value: draft.title, readOnly: busy,
        on: { input: (event) => { draft.title = event.target.value; } } })),
    el('label', {}, el('span', {}, t('web.todos.notes')),
      el('textarea', { 'data-role': 'notes', 'data-enter': 'newline', rows: 4, maxLength: 4000, value: draft.notes, readOnly: busy,
        on: { input: (event) => { draft.notes = event.target.value; } } })),
    el('div', { class: 'actions' },
      el('button', { type: 'submit', class: 'primary', 'data-role': 'save', disabled: busy }, t(busy ? 'web.todos.saving' : 'web.todos.save')),
      el('button', { type: 'button', class: 'ghost', 'data-role': 'cancel', on: { click: cancelEdit } }, t('web.todos.cancel'))));
  }

  function row(todo) {
    const busy = state.busy.has(todo.id);
    // A box just ticked stays ticked while the Hub is asked.
    const ticked = typeof state.busy.get(todo.id)?.done === 'boolean' ? state.busy.get(todo.id).done : todo.done_at !== null;
    const draft = state.editing?.id === todo.id ? state.editing : null;
    const at = todo.done_at ?? todo.created_at;
    const failure = state.failures.get(todo.id);
    const unfolded = state.unfolded === todo.id;
    const item = el('li', { class: `${todo.done_at === null ? 'todo' : 'todo done'}${unfolded ? ' unfolded' : ''}`, 'data-todo': todo.id });
    if (draft) {
      item.dataset.editor = editorState(todo.id);
      item.append(editor(draft, busy));
    } else {
      item.append(
        el('label', { class: 'todo-toggle' },
          el('input', { type: 'checkbox', class: 'todo-check', 'data-role': 'done', checked: ticked, disabled: busy, 'aria-label': todo.title,
            on: { change: (event) => void setDone(todo, event.target.checked) } })),
        el('div', { class: 'todo-text' },
          el('span', { class: 'todo-title' }, todo.title),
          todo.notes ? el('span', { class: 'todo-notes' }, todo.notes) : null),
        el('span', { class: 'todo-age', 'data-at': String(at), title: when(at) }, ago(at)),
        el('div', { class: 'todo-actions' },
          plan && todo.done_at === null ? el('button', { type: 'button', class: 'ghost', 'data-role': 'plan', disabled: busy, on: { click: () => void planTodo(todo) } }, t('web.todos.plan')) : null,
          el('button', { type: 'button', class: 'ghost', 'data-role': 'edit', disabled: busy, on: { click: () => startEdit(todo) } }, t('web.todos.edit')),
          el('button', { type: 'button', class: 'ghost danger', 'data-role': 'delete', disabled: busy, on: { click: () => askDelete(todo) } }, t('web.todos.delete'))),
        // A phone has no room for the buttons beside the title: they open under it.
        el('button', {
          type: 'button', class: 'ghost icon-button todo-more', 'data-role': 'more', 'aria-expanded': String(unfolded),
          'aria-label': t('web.sessions.actions'), title: t('web.sessions.actions'),
          on: { click: () => unfold(todo) },
        }, icon ? icon('ellipsis') : null),
      );
    }
    if (!draft && todo.steps?.length) item.append(el('ol', { class: 'todo-steps' }, todo.steps.map((step) => stepRow(todo, step))));
    if (state.confirming === todo.id) {
      item.append(confirmation(null, t('web.todos.confirmDelete', { title: todo.title }), t('web.todos.delete'), () => void remove(todo), () => keep(todo)));
    }
    if (failure) item.append(el('p', { class: 'result error', role: 'status' }, failure));
    return item;
  }

  /** What an open editor shows besides the words being written in it, its language included. */
  const editorState = (id) => JSON.stringify([state.busy.has(id), state.failures.get(id) ?? null, t('web.todos.save')]);

  /** Where focus was, by Todo and control, with the caret of a field being written in. */
  function remember() {
    const active = doc.activeElement;
    const item = active?.closest?.('[data-todo]');
    if (!item || !(list.contains(item) || doneList.contains(item))) return null;
    return { id: item.dataset.todo, role: active.dataset.role, start: active.selectionStart, end: active.selectionEnd };
  }

  function restore(focus) {
    if (!focus?.role) return;
    const control = rowOf(focus.id)?.querySelector(`[data-role="${focus.role}"]`);
    if (!control || control === doc.activeElement) return;
    control.focus({ preventScroll: true });
    if (typeof focus.start === 'number' && control.setSelectionRange) control.setSelectionRange(focus.start, focus.end);
  }

  /**
   * Redraws a list around an open editor that has nothing new to show, rather than
   * through it: taking its fields out of the page would end an input method's
   * composition, and lose focus, under the Operator's fingers.
   */
  function fill(root, todos) {
    const id = state.editing?.id;
    const kept = [...root.children].find((item) => item.dataset.todo === id && item.dataset.editor === editorState(id)) ?? null;
    for (const child of [...root.children]) if (child !== kept) child.remove();
    let before = kept !== null;
    for (const todo of todos) {
      if (todo.id === kept?.dataset.todo) {
        before = false;
        continue;
      }
      if (before) root.insertBefore(row(todo), kept);
      else root.append(row(todo));
    }
    // It has moved to the other list, or is gone.
    if (kept && before) kept.remove();
  }

  function render() {
    const open = state.todos.filter((todo) => todo.done_at === null);
    const finished = state.todos.filter((todo) => todo.done_at !== null);
    count.textContent = open.length > 0 ? String(open.length) : '';
    const focus = remember();
    fill(list, open);
    fill(doneList, finished);
    done.hidden = finished.length === 0;
    doneCount.textContent = String(finished.length);
    empty.hidden = !state.loaded || state.todos.length > 0;
    setResult(result, state.notice?.tone, state.notice?.text);
    restore(focus);
  }

  form.addEventListener('submit', (event) => void addTodo(event));
  return { state, load, schedule, render };
}
