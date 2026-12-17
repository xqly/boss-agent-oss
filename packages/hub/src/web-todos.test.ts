import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { parseHTML } from 'linkedom';
import { english } from '@boss/i18n';

const { createTodos } = await import(new URL('../web/todos.js', import.meta.url).href);

const todo = (id: string, title: string, overrides: Record<string, unknown> = {}) =>
  ({ id, title, notes: '', created_at: 1_000, updated_at: 1_000, done_at: null as number | null, ...overrides });

/** The real view from index.html, with a fake Client API behind it. */
function page(answer: (method: string, path: string, body?: any) => { status: number; body?: unknown }) {
  const { document, window, Event } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  let focused: any = document.body;
  Object.defineProperty(document, 'activeElement', { get: () => focused });
  // eslint-disable-next-line @typescript-eslint/no-this-alias -- The DOM fixture records the element that received focus.
  window.HTMLElement.prototype.focus = function (this: any) { focused = this; };
  (window.HTMLElement.prototype as any).setSelectionRange = function (this: any, start: number, end: number) {
    this.selectionStart = start;
    this.selectionEnd = end;
  };
  const $ = (id: string): any => document.getElementById(id);
  const calls: any[] = [];
  const confirmation = (_columns: null, question: string, yes: string, onYes: () => void, onKeep: () => void) => {
    const row = document.createElement('div');
    row.className = 'confirm-row';
    row.textContent = question;
    for (const [role, label, handler] of [['confirm', yes, onYes], ['keep', 'Keep', onKeep]] as const) {
      const button = document.createElement('button');
      button.className = role;
      button.textContent = label;
      button.addEventListener('click', handler);
      row.append(button);
    }
    return row;
  };
  const todos = createTodos({
    elements: {
      list: $('todo-list'), doneList: $('todo-done-list'), done: $('todos-done'), doneCount: $('todos-done-count'),
      empty: $('todos-empty'), result: $('todos-result'), form: $('todo-add'), title: $('todo-add-title'),
      add: $('todo-add-submit'), addResult: $('todo-add-result'), count: $('todos-count'),
    },
    api: async (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      return answer(method, path, body);
    },
    t: english.t, errorText: (status: number) => `failed with ${status}`, confirmation, ago: () => 'now', when: () => 'today',
  });
  const control = (id: string, role: string) => $('todo-list').querySelector(`[data-todo="${id}"] [data-role="${role}"]`);
  const type = (field: any, value: string) => {
    field.value = value;
    field.dispatchEvent(new Event('input'));
  };
  const submit = (form: any) => form.dispatchEvent(new Event('submit', { cancelable: true }));
  return { $, todos, calls, control, type, submit, Event, focused: () => focused };
}

it('keeps an edit being written, and the caret in it, through a redraw from another change', async () => {
  let list = [todo('t_a', 'Write the notes'), todo('t_b', 'Renew the certificate')];
  const p = page((method, _path, body) => method === 'GET' ? { status: 200, body: { todos: list } }
    : { status: 200, body: { todo: { ...list[0], ...body, updated_at: 2_000 } } });
  await p.todos.load();
  p.control('t_a', 'edit').dispatchEvent(new p.Event('click'));
  assert.equal(p.focused(), p.control('t_a', 'title'));
  p.type(p.control('t_a', 'title'), 'Write the release notes');
  const notes = p.control('t_a', 'notes');
  p.type(notes, 'For 1.4\nand 1.5');
  notes.focus();
  notes.setSelectionRange(7, 7);

  // Another page marks the other Todo done, and this page reads the list again.
  list = [list[0]!, { ...list[1]!, done_at: 1_500 }];
  await p.todos.load();
  assert.equal(p.control('t_a', 'title').value, 'Write the release notes');
  assert.equal(p.control('t_a', 'notes').value, 'For 1.4\nand 1.5');
  assert.equal(p.control('t_a', 'notes'), notes, 'the field is not replaced, so an input method\'s composition goes on');
  assert.equal(p.focused(), notes, 'focus stays in the field being written in');
  assert.equal(notes.selectionStart, 7);

  p.submit(p.control('t_a', 'title').closest('form'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(p.calls.at(-1), { method: 'PATCH', path: '/api/v1/todos/t_a', body: { title: 'Write the release notes', notes: 'For 1.4\nand 1.5' } });
  assert.equal(p.control('t_a', 'title'), null, 'a saved edit closes');
});

it('keeps the words in the add box when the Hub refuses the add', async () => {
  let status = 503;
  const p = page((method, _path, body) => method === 'POST' && status === 201
    ? { status, body: { todo: todo('t_new', body.title) } }
    : { status, body: {} });
  p.$('todo-add-title').value = 'Rotate the Node token';
  p.submit(p.$('todo-add'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(p.$('todo-add-title').value, 'Rotate the Node token');
  assert.equal(p.$('todo-add-result').textContent, 'failed with 503');
  status = 201;
  p.submit(p.$('todo-add'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(p.$('todo-add-title').value, '');
  assert.ok(p.control('t_new', 'done'), 'the new Todo is listed');
});
