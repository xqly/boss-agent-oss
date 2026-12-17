import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { english } from '@boss/i18n';

const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);
const boxes: any = await import(new URL('../web/boxes.js', import.meta.url).href);
logic.setTranslator(english);
const source = ts.createSourceFile('app.js', readFileSync(new URL('../web/app.js', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const state = source.statements.flatMap((statement) => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
  .find((declaration) => declaration.name.getText(source) === 'state')!.initializer!.getText(source);

/** Run the page's real handlers and event bindings without starting an agent. */
function page() {
  const elements = new Map<string, any>();
  const $ = (id: string) => {
    if (!elements.has(id)) elements.set(id, { value: '', focus() {}, listeners: new Map(),
      addEventListener(name: string, handler: any) { this.listeners.set(name, handler); } });
    return elements.get(id);
  };
  const names = ['taskSession', 'renderTaskPlanning', 'sendPrompt', 'respondToPlan', 'applyPlanEvent', 'setResult', 'loadTask', 'markTaskRead', 'newSubmissionId', 'composerChanged', 'draftKey', 'keepUnsent'];
  const functions = source.statements.filter((statement) => ts.isFunctionDeclaration(statement) && names.includes(statement.name!.text));
  assert.equal(functions.length, names.length);
  const bindings = source.statements.filter((statement) => ts.isExpressionStatement(statement)
    && /^\$\('task-(mode|implement|keep-planning)'\)\.addEventListener/.test(statement.getText(source)));
  assert.equal(bindings.length, 3);
  const requests: any[] = [];
  const answers: Array<(result: any) => void> = [];
  const context: any = { ...logic, ...boxes, $, enc: encodeURIComponent, crypto: webcrypto,
    nodeOnline: () => context.online,
    attachmentsAvailable: () => false,
    online: true,
    sessionSettingsEditor: { selection: () => ({ ...context.view.state.task.settingsDraft }), render() {} },
    api: (...args: any[]) => new Promise((done) => { requests.push(args); answers.push(done); }),
    renderTask: () => context.view.renderTaskPlanning(),
    renderAll: () => context.view.renderTaskPlanning(),
    finishApproval() {},
    scheduleRefresh() {},
    keyOf: (item: any) => `${item.node}/${item.approval_id}`,
    DRAFT_KEY: 'boss.hub.draft',
    domKey: (item: any) => `${item.node}/${item.session_id}`,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    CSS: { supports: () => true },
    fitToText() {},
    taskThread: { follow() {}, keep: (redraw: () => unknown) => redraw() },
  };
  const view = runInNewContext(`
    const state = ${state};
    ${functions.map((statement) => statement.getText(source)).join('\n')}
    ${bindings.map((statement) => statement.getText(source)).join('\n')}
    ({ state, ${names.join(', ')} });
  `, context);
  context.view = view;
  view.state.task = { node: 'alpha', session_id: 's1', promptOptions: true,
    session: { node: 'alpha', session_id: 's1', origin: 'daemon', agent: 'codex', work_mode: 'plan', mode: 'read-only', state: 'settled', parked_on: [],
      plan_confirmation: { plan_id: 'plan-1', turn_id: 'plan-1', preview: '# Proposed plan', state: 'pending', capabilities: { execute: true, feedback: true } } },
    entries: [
      { kind: 'prompt', at: 1, turn_id: 'plan-1', text: 'Plan this change' },
      { kind: 'output', at: 2, turn_id: 'plan-1', text: '# Proposed plan\n\n1. Implement.\n2. Verify.' },
      { kind: 'turn_end', at: 3, turn_id: 'plan-1', outcome: 'completed' },
    ],
  };
  const click = (id: string) => $(id).listeners.get('click')({ preventDefault() {} });
  return { view, context, $, requests, answers, click };
}

describe('web planning and execution', () => {
  it('sends settings with the message, preserving both and the operation identity after a lost response', async () => {
    const { view, $, requests, answers } = page();
    view.state.task.session.plan_confirmation = null;
    view.state.task.settingsDraft = { model: 'new-model', reasoning_effort: 'high', mode: 'auto' };
    view.state.task.nextMode = 'default';
    $('task-text').value = 'Continue with these settings';
    const first = view.sendPrompt({ preventDefault() {} });
    assert.deepEqual(JSON.parse(JSON.stringify(requests[0][2])), {
      text: 'Continue with these settings', model: 'new-model', reasoning_effort: 'high', mode: 'auto', work_mode: 'default',
    });
    answers.shift()!({ status: 0, body: {} }); await first;
    assert.equal($('task-text').value, 'Continue with these settings');
    assert.equal(view.state.task.settingsDraft.model, 'new-model');
    // The stream can confirm the settings while the HTTP response is lost.
    // Recomputing overrides here would omit work_mode and execute a new message.
    view.state.task.session.work_mode = 'default';
    const retry = view.sendPrompt({ preventDefault() {} });
    assert.deepEqual(requests[1], requests[0]);
    answers.shift()!({ status: 202, body: {} }); await retry;
    assert.equal(view.state.task.settingsDraft, null);
    assert.equal(view.state.task.nextMode, null);
  });

  it('offers an explicit plan and sends continued planning and revisions to that exact version', async () => {
    const { view, $, requests, answers, click } = page();
    view.renderTaskPlanning();
    assert.equal($('task-plan').hidden, false);
    assert.equal($('task-mode').value, 'plan');
    assert.equal(requests.length, 0, 'rendering never starts execution');
    click('task-keep-planning');
    assert.deepEqual(JSON.parse(JSON.stringify(requests[0][2])), { plan_id: 'plan-1', action: 'continue_planning' });
    const editing = { ...view.state.task.session.plan_confirmation, state: 'editing', capabilities: { execute: false, feedback: true } };
    answers.shift()!({ status: 200, body: { plan: { type: 'plan.updated', session_id: 's1', plan: editing } } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal($('task-plan').hidden, true);
    $('task-text').value = 'Revise step two';
    const sending = view.sendPrompt({ preventDefault() {} });
    assert.deepEqual(JSON.parse(JSON.stringify(requests[1][2])), { plan_id: 'plan-1', action: 'revise', text: 'Revise step two' });
    answers.shift()!({ status: 422, body: { error: { message: 'Try again' } } });
    await sending;
    assert.equal($('task-text').value, 'Revise step two');
    view.applyPlanEvent('alpha', { type: 'plan.ready', session_id: 's1', plan: { ...editing, plan_id: 'plan-2', state: 'pending', capabilities: { execute: true, feedback: true } } });
    view.renderTaskPlanning();
    assert.equal($('task-plan').hidden, false, 'a revised plan asks again');
  });

  it('executes once in the same conversation, keeps a typed draft and waits for confirmation', async () => {
    const { view, $, requests, answers } = page();
    $('task-text').value = 'An unfinished follow-up';
    const first = view.sendPrompt({ preventDefault() {} }, true);
    await view.sendPrompt({ preventDefault() {} }, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0][1], '/api/v1/nodes/alpha/sessions/s1/plan');
    assert.deepEqual(JSON.parse(JSON.stringify(requests[0][2])), { plan_id: 'plan-1', action: 'execute' });
    assert.equal($('task-text').value, 'An unfinished follow-up');
    assert.equal($('task-implement').disabled, true);
    answers.shift()!({ status: 202, body: { status: 'sent' } });
    await first;
    await view.sendPrompt({ preventDefault() {} }, true);
    assert.equal(requests.length, 1, 'a timeout does not allow a second execution');
    assert.match($('task-result').textContent, /not confirmed/);
  });

  it('switches a custom follow-up to execution and restores its draft when refused', async () => {
    const { view, $, requests, answers } = page();
    view.state.task.session.plan_confirmation = null;
    $('task-mode').value = 'default';
    $('task-mode').listeners.get('change')();
    $('task-text').value = 'Implement only the first step';
    const sending = view.sendPrompt({ preventDefault() {} });
    assert.equal(requests[0][2].work_mode, 'default');
    answers.shift()!({ status: 422, body: { error: { key: 'notice.sessionModeBusy' } } });
    await sending;
    assert.equal($('task-text').value, 'Implement only the first step');
    assert.equal($('task-plan').hidden, true);
    assert.equal($('task-mode').value, 'default');
  });

  it('restores the question from history on refresh, then retires it when execution starts', async () => {
    const { view, requests, answers, $ } = page();
    const task = view.state.task;
    const reading = view.loadTask();
    assert.match(requests[0][1], /\/history$/);
    answers.shift()!({ status: 200, body: { session: task.session, entries: task.entries, prompt_options: true, truncated: false } });
    await reading;
    assert.equal($('task-plan').hidden, false);
    view.applyPlanEvent('alpha', { type: 'plan.resolved', session_id: 's1', plan_id: 'plan-1', outcome: 'executed', session: { ...task.session, work_mode: 'default', state: 'working', plan_confirmation: null } });
    view.renderTaskPlanning();
    assert.equal($('task-plan').hidden, true);
    assert.equal($('task-mode').disabled, true);
    assert.equal($('task-mode').value, 'default');
  });

  it('never infers readiness from a completed planning reply, even for an older Node', async () => {
    for (const agent of ['claude', 'codex']) {
      const { view, $, requests } = page();
      const task = view.state.task;
      Object.assign(task.session, { agent, mode: 'plan', background: { tasks: 2, scheduled: 0, known: true } });
      task.entries[1].text = 'I am waiting for the background review before submitting the plan.';
      delete task.session.plan_confirmation;
      view.renderTaskPlanning();
      assert.equal($('task-plan').hidden, true);
      await view.sendPrompt({ preventDefault() {} }, true);
      assert.equal(requests.length, 0, 'a stale Execute click must not submit a generic implementation prompt');
      task.session.background.tasks = 0;
      view.renderTaskPlanning();
      assert.equal($('task-plan').hidden, true);
    }
  });

  it('disables unavailable plan actions and keeps explicit mode selection for older Nodes', async () => {
    const { view, context, $, requests, answers } = page();
    context.online = false;
    view.renderTaskPlanning();
    assert.equal($('task-implement').disabled, true);
    await view.sendPrompt({ preventDefault() {} }, true);
    assert.equal(requests.length, 0);
    context.online = true;
    view.state.task.session.plan_confirmation.capabilities.execute = false;
    view.renderTaskPlanning();
    assert.equal($('task-implement').disabled, true);
    await view.sendPrompt({ preventDefault() {} }, true);
    assert.equal(requests.length, 0);
    delete view.state.task.session.plan_confirmation;
    view.state.task.promptOptions = false;
    view.renderTaskPlanning();
    assert.equal($('task-mode').disabled, true);
    assert.match($('task-mode-hint').textContent, /Update this Leader/);
    view.state.task.promptOptions = true;
    Object.assign(view.state.task.session, { agent: 'claude', mode: 'plan', work_mode: null });
    $('task-mode').value = 'default';
    $('task-mode').listeners.get('change')();
    $('task-text').value = 'Implement only the first step';
    const sending = view.sendPrompt({ preventDefault() {} });
    assert.deepEqual(JSON.parse(JSON.stringify(requests[0][2])), { text: 'Implement only the first step', mode: 'auto' });
    answers.shift()!({ status: 422, body: {} });
    await sending;
  });
});
