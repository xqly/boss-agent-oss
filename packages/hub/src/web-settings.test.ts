import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { parseHTML } from 'linkedom';
import { english } from '@boss/i18n';

const { createSettingsEditor }: any = await import(new URL('../web/session-settings.js', import.meta.url).href);
const { setTranslator }: any = await import(new URL('../web/logic.js', import.meta.url).href);
setTranslator(english);

function page() {
  const { document, window } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  const root = document.getElementById('task-composer')!;
  const find = (id: string): any => document.getElementById('task-settings-' + id)!;
  for (const select of root.querySelectorAll('select')) {
    let value = '';
    Object.defineProperty(select, 'value', { get: () => value, set: (next) => { value = next; }, configurable: true });
  }
  const task: any = { node: 'alpha', session_id: 's1', settingsSupported: true, promptSettings: true };
  let currentTask = task;
  const session: any = { node: 'alpha', session_id: 's1', origin: 'daemon', agent: 'codex', state: 'settled', settings_revision: 0 };
  const requests: any[] = [], answers: Array<(v: any) => void> = [], saved: any[] = [];
  const editor = createSettingsEditor({ root, t: english.t, changed() {}, context: () => ({ task: currentTask, session, online: true }),
    api: (...args: any[]) => new Promise((done) => { requests.push(args); answers.push(done); }),
    saved: (value: any) => { saved.push(value); Object.assign(session, value.session); },
  });
  const snapshot = { revision: 0, active_turn_id: 't_existing', queued: 0, operation: null, session: { ...session, configured_model: 'old' },
    modes: ['read-only', 'auto'], options: { models: [{ id: 'deep', label: 'Deep', reasoning_efforts: ['high'], default_reasoning_effort: 'high' }], reasoning_efforts: ['high'], work_modes: ['default', 'plan'], default_model: 'old', default_reasoning_effort: null } };
  const fire = (id: string, name: string) => find(id).dispatchEvent(new window.Event(name, { bubbles: true, cancelable: true }));
  const flush = () => new Promise((done) => setImmediate(done));
  /** Opening the task renders the composer, and the choices load then. */
  const open = async () => { editor.render(); answers.shift()!({ status: 200, body: snapshot }); await flush(); };
  return { root, find, requests, answers, saved, editor, snapshot, fire, flush, open, window, task, session,
    switchTask: () => { currentTask = { ...task, session_id: 's2', settingsDraft: undefined }; editor.render(); } };
}

it('keeps choices local until message submission and clears incompatible effort after a model change', async () => {
  const p = page(); await p.open();
  p.find('model').value = 'deep'; p.fire('model', 'change');
  p.find('effort').value = 'high'; p.fire('effort', 'change');
  p.find('mode').value = 'read-only'; p.fire('mode', 'change');
  assert.deepEqual(p.editor.selection(), { model: 'deep', reasoning_effort: 'high', mode: 'read-only' });
  assert.equal(p.requests.length, 1, 'editing never saves settings or interrupts a Turn');
  assert.equal(p.saved.length, 0);
  p.find('model').value = 'old'; p.fire('model', 'change');
  assert.equal(p.editor.selection().reasoning_effort, undefined);
});

it('disables edits while running and ignores the permission draft in Claude Plan mode', async () => {
  const p = page(); p.session.agent = 'claude'; p.snapshot.session.agent = 'claude'; p.snapshot.modes = ['auto', 'plan'];
  await p.open();
  p.find('mode').value = 'auto'; p.fire('mode', 'change');
  p.task.nextMode = 'plan'; p.editor.render();
  assert.equal(p.find('mode').disabled, true);
  assert.deepEqual(p.editor.selection(), {});
  p.task.nextMode = 'default'; p.editor.render();
  assert.equal(p.editor.selection().mode, 'auto');
  p.session.state = 'working'; p.editor.render();
  assert.equal(p.find('model').disabled, true);
  p.session.state = 'settled'; p.editor.render();
  assert.equal(p.find('model').disabled, false);
});

it('retains a custom model across refresh and refuses an empty custom ID', async () => {
  const p = page(); await p.open();
  const other = [...p.find('model').querySelectorAll('option')].at(-1).value;
  p.find('model').value = other; p.fire('model', 'change');
  assert.equal(p.editor.selection(), null);
  p.find('model-id').value = 'provider/custom'; p.fire('model-id', 'input');
  p.fire('refresh', 'click');
  p.answers.shift()!({ status: 200, body: p.snapshot }); await p.flush();
  assert.deepEqual(p.editor.selection(), { model: 'provider/custom' });
  assert.equal(p.find('model-id').value, 'provider/custom');
});

it('does not offer unsupported message settings', () => {
  const p = page(); p.task.promptSettings = false;
  p.editor.render();
  assert.equal(p.requests.length, 0);
  assert.equal(p.find('panel').hidden, true);
  assert.equal(p.find('result').hidden, false, 'the Operator is told to update the Node');
});

it('loads the choices once, and leaves a failed load to Refresh', async () => {
  const p = page();
  p.editor.render(); p.editor.render();
  assert.equal(p.requests.length, 1, 'a render while loading starts no second discovery');
  p.answers.shift()!({ status: 0, body: {} }); await p.flush();
  p.editor.render(); p.editor.render();
  assert.equal(p.requests.length, 1, 'rendering never retries: each request lists models on the Node');
  assert.equal(p.find('result').hidden, false);
  assert.equal(p.find('model').disabled, true);
  p.fire('refresh', 'click');
  p.answers.shift()!({ status: 200, body: p.snapshot }); await p.flush();
  assert.equal(p.requests.length, 2);
  assert.equal(p.find('result').hidden, true);
  assert.equal(p.find('model').disabled, false);
});

it('does not let late discovery or a draft leak into another task', async () => {
  const p = page(); p.editor.render();
  p.task.settingsDraft = { model: 'first-task-model' };
  p.switchTask();
  assert.match(p.requests[1][1], /\/sessions\/s2\/settings$/);
  p.answers.shift()!({ status: 200, body: p.snapshot }); await p.flush();
  assert.equal(p.find('model').disabled, true, 'the other task has no choices yet');
  assert.deepEqual(p.editor.selection(), {});
});
