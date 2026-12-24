import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { english } from '@boss/i18n';
import { parseHTML } from 'linkedom';
import ts from 'typescript';

const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);
logic.setTranslator(english);

/** Real account rows and save handlers, with deferred API replies. */
function page() {
  const { document, window } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  let focused: any = document.body;
  Object.defineProperty(document, 'activeElement', { get: () => focused });
  // eslint-disable-next-line @typescript-eslint/no-this-alias -- The DOM fixture records the element that received focus.
  window.HTMLElement.prototype.focus = function () { focused = this; };
  const table = document.getElementById('users')!;
  Object.defineProperty(table, 'tBodies', { get: () => [table.querySelector('tbody')] });
  Object.defineProperty(table.querySelector('tbody'), 'rows', { get: () => [...table.querySelectorAll('tbody tr')] });
  const source = ts.createSourceFile('app.js', readFileSync(new URL('../web/app.js', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const names = ['el', 'clear', 'setResult', 'renderUsers', 'focusedIn', 'onceUnder', 'fillRows', 'loadUsers', 'nodeTitle', 'setUpdatePermission', 'userFailed', 'moreButton', 'actionsOpen', 'actionsRow', 'rowControl'];
  const functions = source.statements.filter((node) => ts.isFunctionDeclaration(node) && names.includes(node.name!.text));
  assert.equal(functions.length, names.length);
  const user = (username: string, role = 'user', update = false) => ({
    id: username, username, role, permissions: { update }, nodes: [], disabled: false, last_signin_at: null,
  });
  const state = {
    users: [user('boss', 'admin', true), user('ann'), user('bob')], confirmUser: null,
    permissionRequests: new Map(), usersRequest: 0, userError: null, once: null,
  };
  const sent: any[] = [];
  let answer: (method: string, path: string, body: any) => any = () => assert.fail('unexpected API request');
  const context = {
    ...logic, document, state, Date, $: (id: string) => document.getElementById(id), enc: encodeURIComponent,
    CSS: { escape: (value: string) => value },
    icon: () => document.createElement('span'), scheduleUserLayout: () => {},
    api: async (method: string, path: string, body: any) => {
      sent.push(JSON.parse(JSON.stringify({ method, path, body })));
      return answer(method, path, body);
    },
  };
  const handlers = runInNewContext(`${functions.map((node) => node.getText(source)).join('\n')}\n({renderUsers, loadUsers, setUpdatePermission});`, context);
  const checkbox = (username: string): any => table.querySelector(`tr[data-key="${username}"] input`);
  // linkedom lacks the browser's checked property on newly created inputs.
  const isChecked = (username: string) => checkbox(username).checked ?? checkbox(username).hasAttribute('checked');
  const change = (username: string, allowed: boolean) => {
    const input = checkbox(username);
    input.checked = allowed;
    input.dispatchEvent(new window.Event('change'));
  };
  handlers.renderUsers();
  return { ...handlers, state, sent, table, document, checkbox, isChecked, change, answer: (callback: typeof answer) => { answer = callback; } };
}

async function settle() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

describe('granting Hub updates from the accounts page', () => {
  it('saves multiple independent switches, disables each pending save and preserves account details', async () => {
    const p = page();
    assert.equal(p.checkbox('boss'), null, 'the Admin’s built-in capability has no switch');
    assert.equal(p.isChecked('ann'), false, 'unchecked by default');
    assert.equal(p.checkbox('ann').getAttribute('aria-label'), english.t('web.admin.updatePermissionFor', { username: 'ann' }));
    const replies = new Map<string, (value: any) => void>();
    p.answer((_method: string, path: string) => new Promise((resolve) => { replies.set(path, resolve); }));
    p.change('ann', true);
    p.change('bob', true);
    await settle();
    assert.equal(p.checkbox('ann').disabled, true);
    assert.equal(p.checkbox('bob').disabled, true);
    await p.setUpdatePermission('ann', true);
    assert.equal(p.sent.length, 2, 'a second click cannot send a duplicate request');
    assert.deepEqual(p.sent[0], { method: 'PUT', path: '/api/v1/users/ann/permissions', body: { update: true } });
    for (const username of ['ann', 'bob']) {
      replies.get(`/api/v1/users/${username}/permissions`)!(
        { status: 200, body: { user: { id: username, username, role: 'user', permissions: { update: true } } } },
      );
      await settle();
      assert.equal(p.isChecked(username), true);
      assert.equal(p.checkbox(username).disabled, false);
      assert.equal(p.state.users.find((user: any) => user.username === username)!.nodes.length, 0);
    }
    p.answer(async () => ({ status: 200, body: { user: { id: 'ann', username: 'ann', role: 'user', permissions: { update: false } } } }));
    await p.setUpdatePermission('ann', false);
    assert.equal(p.isChecked('ann'), false);
    assert.equal(p.isChecked('bob'), true);
    assert.equal(p.document.getElementById('admin-announcer')!.textContent, english.t('web.admin.updateRevoked', { username: 'ann' }));
  });

  it('restores the saved value and shows a translated error when a save fails', async () => {
    const p = page();
    p.answer(async () => ({ status: 500, body: { error: { code: 'internal', message: 'failed' } } }));
    p.change('ann', true);
    await settle();
    assert.equal(p.state.users.find((user: any) => user.username === 'ann')!.permissions.update, false);
    assert.equal(p.isChecked('ann'), false);
    assert.equal(p.checkbox('ann').disabled, false);
    assert.equal(p.table.querySelector('tr[data-key="ann"] .error')!.textContent, english.t('web.apiError.internal'), 'said in the row, wherever the page is');
  });

  it('ignores an older list reply while a permission is being saved', async () => {
    const p = page();
    let listReply!: (value: any) => void;
    let saveReply!: (value: any) => void;
    p.answer((method: string) => new Promise((resolve) => {
      if (method === 'GET') listReply = resolve;
      else saveReply = resolve;
    }));
    const list = p.loadUsers();
    const saving = p.setUpdatePermission('ann', true);
    listReply({ status: 200, body: { users: [] } });
    await list;
    assert.equal(p.state.users.length, 3);
    saveReply({ status: 200, body: { user: { id: 'ann', username: 'ann', role: 'user', permissions: { update: true } } } });
    await saving;
    assert.equal(p.state.users.length, 3);
    assert.equal(p.isChecked('ann'), true);
  });
});
