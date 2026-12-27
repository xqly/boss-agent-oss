import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);
const source = ts.createSourceFile('app.js', readFileSync(new URL('../web/app.js', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const names = ['loadTask', 'markTaskRead', 'applyReadReceipt'];
const functions = source.statements.filter((statement) => ts.isFunctionDeclaration(statement) && names.includes(statement.name!.text));
assert.equal(functions.length, names.length);

function page() {
  const summary = (id: string) => ({ node: 'alpha', session_id: 's_one', state: 'parked', runtime_state: 'settled', unread_result: id, parked_on: [] });
  const task: any = { node: 'alpha', session_id: 's_one', session: null, entries: [] };
  const state: any = { task, sessions: [summary('1')], listsRead: 0, history: [], activity: new Map() };
  const document = { hidden: false };
  const view = { hidden: false };
  const calls: any[] = [];
  const fixture: any = {
    ...logic, state, document, $: () => view, Date, enc: encodeURIComponent,
    renderTask: () => { fixture.rendered = true; },
    renderNodes() {}, renderApprovals() {}, renderSessions() {}, renderTaskHead() {}, scheduleRefresh() {}, scheduleOverview() {},
    errorText: () => 'Failed', t: () => 'Not found',
    api: async (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body, rendered: fixture.rendered });
      return method === 'GET'
        ? { status: 200, body: { session: summary('1'), entries: [{ kind: 'turn_end' }], truncated: false } }
        : { status: 200, body: { read: true } };
    },
  };
  const handlers = runInNewContext(`${functions.map((fn) => fn.getText(source)).join('\n')}\n({${names.join(',')}})`, fixture);
  return { summary, task, state, document, view, calls, fixture, ...handlers };
}

it('marks the loaded result read only after rendering the foreground conversation', async () => {
  const p = page();
  await p.loadTask();
  await nextTurn();
  assert.deepEqual(p.calls.map((c: any) => [c.method, c.rendered]), [['GET', undefined], ['POST', true]]);
  assert.equal(p.calls[1].body.result_id, '1');
  assert.equal(p.task.session.state, 'settled');
  assert.equal(p.state.sessions[0].state, 'settled');
  await p.markTaskRead();
  assert.equal(p.calls.length, 2);
});

it('leaves background tabs and other views unread until the loaded conversation becomes visible', async () => {
  for (const hidden of ['document', 'view'] as const) {
    const p = page();
    p[hidden].hidden = true;
    await p.loadTask();
    assert.equal(p.calls.length, 1);
    assert.equal(p.task.session.unread_result, '1');
    p[hidden].hidden = false;
    await p.markTaskRead();
    assert.equal(p.calls.length, 2);
    assert.equal(p.task.session.state, 'settled');
  }
});

it('never acknowledges a newer live result that was not in the rendered history', async () => {
  const p = page();
  const loading = p.loadTask();
  // The list is read again while the conversation is still on its way.
  p.state.sessions = [p.summary('2')];
  p.state.listsRead++;
  await loading;
  await nextTurn();
  assert.equal(p.calls[1].body.result_id, '1');
  assert.equal(p.state.sessions[0].unread_result, '2');
  assert.equal(p.state.sessions[0].state, 'parked');
  p.applyReadReceipt('alpha', 's_one', '2');
  assert.equal(p.state.sessions[0].state, 'settled', 'a receipt from another page clears only the same result');
});

it('keeps runtime controls current when Node snapshots replace an unread Hub summary', () => {
  const p = page();
  const unread = { ...p.summary('1'), last_turn: { result_id: '1' }, origin: 'daemon' };
  const snapshot = { state: 'settled', last_turn: { result_id: '1' } };
  assert.equal(logic.mergeSessionSnapshot(unread, snapshot).unread_result, '1');
  const working = logic.mergeSessionSnapshot(unread, { ...snapshot, state: 'working' });
  assert.equal(working.runtime_state, 'working');
  assert.equal(working.unread_result, null);
  assert.equal(logic.sessionActions(working).stop, true);
  const parked = logic.mergeSessionSnapshot(unread, { ...snapshot, state: 'parked', parked_on: ['a1'] });
  assert.equal(logic.sessionActions(parked).stop, true);
  assert.equal(parked.unread_result, null);
  assert.equal(logic.mergeSessionSnapshot(unread, { ...snapshot, archived_at: 123 }).unread_result, null);
});

it('does not mark failed, abandoned or superseded history requests read', async () => {
  const failed = page();
  failed.fixture.api = async () => ({ status: 503, body: {} });
  await failed.loadTask();
  assert.equal(failed.task.session, null);
  assert.equal(failed.task.error, 'Failed');

  const p = page();
  const replies: Array<(value: unknown) => void> = [];
  p.fixture.api = () => new Promise((resolve) => replies.push(resolve));
  const first = p.loadTask();
  const second = p.loadTask();
  const reply = { status: 200, body: { session: p.summary('1'), entries: [], truncated: false } };
  replies[0]!(reply);
  await first;
  p.state.task = null;
  replies[1]!(reply);
  await second;
  assert.equal(replies.length, 2, 'navigating away does not acknowledge the result');
});

// With answers slower than the work goes on, the conversation would stand still until the work does.
it('shows the lines of every answer in turn, and what is said of the Intern only from the last', async () => {
  const p = page();
  const replies: Array<(value: unknown) => void> = [];
  p.fixture.api = (method: string) => (method === 'GET' ? new Promise((resolve) => replies.push(resolve)) : { status: 200, body: { read: true } });
  const answer = (reading: number, line: string, more: object = {}) =>
    replies[reading]!({ status: 200, body: { session: { ...p.summary('1'), plan_confirmation: null, ...more }, entries: [{ kind: 'output', text: line }], truncated: false } });
  const readings = [p.loadTask(), p.loadTask()];
  answer(1, 'second');
  await readings[1];
  answer(0, 'first', { plan_confirmation: { plan_id: 'p_1' } });
  await readings[0];
  assert.equal(p.task.entries[0].text, 'second', 'an older response cannot replace newer history');
  readings.push(p.loadTask(), p.loadTask());
  answer(2, 'third', { plan_confirmation: { plan_id: 'p_1' } });
  await readings[2];
  assert.equal(p.task.entries[0].text, 'third');
  assert.equal(p.task.session.plan_confirmation, null, 'answered since');
  answer(3, 'fourth');
  await readings[3];
  assert.equal(p.task.entries[0].text, 'fourth');
});

it('retries a failed read without clearing attention or sending simultaneous requests', async () => {
  const p = page();
  p.task.session = p.summary('1');
  let finish!: (value: unknown) => void;
  p.fixture.api = () => { p.calls.push('POST'); return new Promise((resolve) => { finish = resolve; }); };
  const pending = p.markTaskRead();
  await p.markTaskRead();
  assert.equal(p.calls.length, 1);
  finish({ status: 0, body: {} });
  await pending;
  assert.equal(p.task.session.unread_result, '1');
  await p.markTaskRead();
  assert.equal(p.calls.length, 1, 'failed requests are throttled');
  p.task.readRetryAt = 0;
  p.fixture.api = async () => ({ status: 200, body: { read: true } });
  await p.markTaskRead();
  assert.equal(p.task.session.unread_result, null);
});
