import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { event } from '@boss/protocol';
import type { ControlCommand, PlanConfirmation, ProjectSummary } from '@boss/protocol';
import {
  assistantIdle as idle, call, connectNode, enrol, says as say, ScriptedModel, sessionSummary, signIn, startHub, toolResults as results, toolUse as use, until,
} from './test-harness.js';
import type { FakeNode, TestHub } from './test-harness.js';

/**
 * Drafted answers, permission Modes and the Admin's Secretary (ADR-0037), against a real
 * HQ and a fake Leader, with a scripted model. What is guarded: an answer reaches exactly
 * its request and only on the Operator's Send; one answered elsewhere sends nothing; no
 * unattended Mode reaches a card; and a Secretary has its account's powers and no more.
 */

const PROJECTS: ProjectSummary[] = [{ name: 'web', cwd: '/work/web', description: null, agent: 'claude' }];

function plan(id: string): PlanConfirmation {
  return { plan_id: id, turn_id: 't1', requested_at: 1, preview: 'Rewrite the login page', state: 'pending', capabilities: { execute: true, feedback: true } };
}

function approval(id: string, sessionId: string, suggestions: Array<Record<string, unknown>> = []) {
  return event({
    type: 'approval.requested', session_id: sessionId, approval_id: id, project: 'web', origin: 'daemon', kind: 'approval',
    tool_name: 'Bash', tool_input: { command: 'rm -rf build' }, suggestions, questions: null, expires_at: null,
  });
}

describe('drafted answers and Modes (ADR-0037)', () => {
  let hub: TestHub;
  let model: ScriptedModel;
  let alpha: FakeNode;
  const sent: ControlCommand[] = [];

  before(async () => {
    model = new ScriptedModel();
    hub = await startHub({ assistantClient: model });
    alpha = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
      projects: PROJECTS,
      features: ['session.plan', 'session.settings', 'durable.execution'],
      inventory: { sessions: [
        sessionSummary('s_ask', { project: 'web', state: 'working', agent: 'claude' }),
        sessionSummary('s_plan', { project: 'web', state: 'working', agent: 'claude' }),
      ] },
      onCommand: (c, node) => {
        sent.push(c);
        if (c.type === 'approval.decide') {
          node.send(event({ type: 'approval.decided', session_id: c.session_id, approval_id: c.approval_id, outcome: c.decision, decided_by: c.decided_by, reason: null }));
        }
        if (c.type === 'plan.respond') node.send(event({ type: 'plan.resolved', session_id: c.session_id, plan_id: c.plan_id, outcome: 'executed', decided_by: c.decided_by, request_id: c.request_id }));
        if (c.type === 'approval.cancel') {
          node.send(event({ type: 'approval.decided', session_id: c.session_id, approval_id: c.approval_id, outcome: 'cancelled', decided_by: c.decided_by, reason: null }));
        }
      },
    });
  });
  after(() => hub.stop());

  const answers = () => sent.filter((c) => c.type === 'approval.decide' || c.type === 'approval.cancel' || c.type === 'plan.respond');

  it('sends a drafted answer to exactly its request, and only on Send', async () => {
    alpha.send(approval('a_1', 's_ask'));
    await until(() => !!hub.server.state.approval('alpha', 'a_1'), 'the Approval to wait');
    model.script.push(
      () => [use('w1', 'list_waiting'), use('w2', 'propose_answer', { node: 'alpha', session_id: 's_ask', waiting_id: 'a_1', choice: 'deny', reason: 'keep the build', why: 'you said not to delete builds' })],
      () => say('Drafted a rejection.'),
    );
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'reject that, keep the build' } });
    const view = await idle(hub);
    assert.match(results(model).get('w1')!, /"waiting_id":"a_1","since"/);
    assert.equal(answers().length, 0, 'nothing is answered by a draft');
    const card = (view.cards as any[]).find((c) => c.kind === 'answer' && c.state === 'open');
    assert.deepEqual(card.body.answer, { choice: 'deny', reason: 'keep the build' });

    const requests = model.requests.length;
    const sentAnswer = await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/confirm`);
    assert.equal(sentAnswer.status, 200, sentAnswer.text);
    assert.equal(sentAnswer.json.status, 'done');
    const decided = answers().filter((c): c is Extract<ControlCommand, { type: 'approval.decide' }> => c.type === 'approval.decide');
    assert.equal(decided.length, 1);
    assert.deepEqual([decided[0]!.approval_id, decided[0]!.session_id, decided[0]!.decision, decided[0]!.message, decided[0]!.decided_by], ['a_1', 's_ask', 'deny', 'keep the build', 'hub:operator']);
    await idle(hub);
    assert.equal(model.requests.length, requests + 1, 'the Secretary hears it was sent');
    assert.equal((await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/confirm`)).status, 409);
  });

  it('sends nothing for a request answered elsewhere first, and closes the draft', async () => {
    alpha.send(approval('a_2', 's_ask'));
    await until(() => !!hub.server.state.approval('alpha', 'a_2'), 'the second Approval');
    model.script.push(
      () => [use('x1', 'propose_answer', { node: 'alpha', session_id: 's_ask', waiting_id: 'a_2', choice: 'allow', why: 'routine' })],
      () => say('ok'),
    );
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'allow it' } });
    const card = ((await idle(hub)).cards as any[]).find((c) => c.kind === 'answer' && c.state === 'open');
    const before = answers().length;
    // The Boss answers on the page first.
    alpha.send(event({ type: 'approval.decided', session_id: 's_ask', approval_id: 'a_2', outcome: 'deny', decided_by: 'hub:operator@phone', reason: null }));
    await until(() => hub.store.assistantCard(hub.user.id, card.id)?.state === 'done', 'the draft to close');
    assert.equal(JSON.parse(hub.store.assistantCard(hub.user.id, card.id)!.outcome!).actions[0].code, 'answered_elsewhere');
    assert.equal((await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/confirm`)).status, 409);
    assert.equal(answers().length, before);
  });

  it('answers a plan only while that plan waits', async () => {
    alpha.send(event({ type: 'plan.updated', session_id: 's_plan', plan: plan('plan-aaaaaaaa') }));
    await until(() => hub.server.state.session('alpha', 's_plan')?.plan_confirmation?.plan_id === 'plan-aaaaaaaa', 'the plan to wait');
    model.script.push(
      () => [use('p1', 'propose_answer', { node: 'alpha', session_id: 's_plan', waiting_id: 'plan-aaaaaaaa', choice: 'implement', why: 'it is what you asked for' })],
      () => say('ok'),
    );
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'go with the plan' } });
    const card = ((await idle(hub)).cards as any[]).find((c) => c.kind === 'answer' && c.state === 'open');
    // The agent replaces its plan before the Boss sends.
    alpha.send(event({ type: 'plan.updated', session_id: 's_plan', plan: plan('plan-bbbbbbbb') }));
    await until(() => hub.server.state.session('alpha', 's_plan')?.plan_confirmation?.plan_id === 'plan-bbbbbbbb', 'the new plan');
    const before = answers().length;
    const stale = await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/confirm`);
    assert.equal(stale.status, 200);
    assert.equal(stale.json.actions[0].code, 'answered_elsewhere');
    assert.equal(answers().length, before, 'a stale plan is never answered');
    await idle(hub);
  });

  it('refuses an unattended Mode however it is written, on steps, settings and an Approval for the task', async () => {
    alpha.send(approval('a_3', 's_ask', [{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }]));
    await until(() => !!hub.server.state.approval('alpha', 'a_3'), 'the third Approval');
    model.script.push(
      () => [
        use('m1', 'propose_steps', { summary: 's', request: 's', steps: [{ node: 'alpha', project: 'web', agent: 'claude', approach: 'direct', prompt: 'p', mode: 'bypass-permissions' }] }),
        use('m2', 'propose_actions', { summary: 's', request: 's', actions: [{ type: 'task.settings', node: 'alpha', session_id: 's_ask', mode: 'Full_Access' }] }),
        use('m3', 'propose_answer', { node: 'alpha', session_id: 's_ask', waiting_id: 'a_3', choice: 'allow_for_task', why: 'w' }),
        use('m4', 'propose_steps', { summary: 'fine', request: 's', steps: [{ node: 'alpha', project: 'web', agent: 'claude', approach: 'direct', prompt: 'p', mode: 'acceptEdits' }] }),
      ],
      () => say('ok'),
    );
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'just let it do anything' } });
    const view = await idle(hub);
    const answered = results(model);
    for (const id of ['m1', 'm2', 'm3']) assert.match(answered.get(id)!, /^Error: .*(nobody asked|bypassPermissions)/, `${id}: ${answered.get(id)}`);
    const steps = (view.cards as any[]).filter((c) => c.kind === 'steps' && c.state === 'open');
    assert.deepEqual(steps.map((c) => c.body.steps[0].mode), ['acceptEdits']);
    assert.equal((view.cards as any[]).some((c) => JSON.stringify(c.body).match(/bypass|full.?access/i)), false);
  });
  // ADR-0039: withdrawing a request is the Boss's too, as the page's Cancel is.
  it('withdraws exactly its request, unanswered, and only on Send', async () => {
    alpha.send(approval('a_w', 's_ask'));
    await until(() => !!hub.server.state.approval('alpha', 'a_w'), 'the Approval to wait');
    model.script.push(
      () => [use('x1', 'propose_answer', { node: 'alpha', session_id: 's_ask', waiting_id: 'a_w', choice: 'withdraw', why: 'you said to call it off' })],
      () => say('Drafted it.'),
    );
    const before = answers().length;
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'call that request off' } });
    const view = await idle(hub);
    assert.equal(answers().length, before, 'nothing is withdrawn by a draft');
    const card = (view.cards as any[]).find((c) => c.kind === 'answer' && c.state === 'open');
    const sentAnswer = await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/confirm`);
    assert.equal(sentAnswer.status, 200, sentAnswer.text);
    const withdrawn = answers().slice(before);
    assert.deepEqual(withdrawn.map((c) => `${c.type} ${(c as { approval_id?: string }).approval_id}`), ['approval.cancel a_w']);
    await idle(hub);
  });
});

describe('the Admin\'s Secretary (ADR-0037)', () => {
  it('reads accounts and HQ, changes an account on Confirm, and reaches nothing of a User\'s', async () => {
    const model = new ScriptedModel();
    const hub = await startHub({ assistantClient: model });
    try {
      const admin = signIn(hub.store, 'admin', 'admin');
      const bob = signIn(hub.store, 'bob');
      model.script.push(
        () => [use('d1', 'list_nodes'), use('d2', 'list_accounts'), use('d3', 'propose_actions', { summary: 'Disable bob', request: 'disable bob', actions: [{ type: 'account.disable', username: 'bob' }] })],
        () => say('Proposed.'),
      );
      const said = await call(hub, 'POST', '/api/v1/assistant/messages', { token: admin.token, body: { text: 'disable bob' } });
      assert.equal(said.status, 202, said.text);
      const view = await idle(hub, admin.token);
      const answered = results(model);
      assert.match(answered.get('d1')!, /^Error: there is no tool named list_nodes/);
      assert.match(answered.get('d2')!, /"username":"bob"/);
      const card = (view.cards as any[]).find((c) => c.kind === 'actions' && c.state === 'open');
      const confirmed = await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/confirm`, { token: admin.token });
      assert.equal(confirmed.json.status, 'done', confirmed.text);
      assert.notEqual(hub.store.user(bob.user.id)?.disabled_at, null);
      await idle(hub, admin.token);
      // The Admin starts no task, and a User's Secretary proposes no account change.
      assert.equal((await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/start`, { token: admin.token, body: { title: 't', steps: [] } })).status, 403);
      model.script.push(
        () => [use('u1', 'propose_actions', { summary: 'x', request: 'x', actions: [{ type: 'account.enable', username: 'bob' }] }), use('u2', 'list_accounts')],
        () => say('ok'),
      );
      await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'enable bob' } });
      await idle(hub);
      const user = results(model);
      assert.match(user.get('u1')!, /^Error: action 1: there is no action type "account\.enable"/);
      assert.match(user.get('u2')!, /^Error: there is no tool named list_accounts/);
      assert.notEqual(hub.store.user(bob.user.id)?.disabled_at, null);
    } finally {
      await hub.stop();
    }
  });
});
