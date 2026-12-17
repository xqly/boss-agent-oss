import assert from 'node:assert/strict';
import { it } from 'node:test';
import { event, type PlanConfirmation } from '@boss/protocol';
import { call, connectNode, enrol, sessionSummary, startHub } from './test-harness.js';

const plan: PlanConfirmation = { plan_id: 'plan-12345678', turn_id: 't1', requested_at: 1, preview: '# Plan', state: 'pending', capabilities: { execute: true, feedback: true } };

it('confirms the exact plan operation, preserves ownership, and reports unsupported or obsolete choices', async (t) => {
  const hub = await startHub();
  t.after(() => hub.stop());
  const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
    features: ['session.plan'], inventory: { sessions: [sessionSummary('s1', { plan_confirmation: plan })], approvals: [] },
    onCommand(c, fake) {
      if (c.type !== 'plan.respond') return;
      if (c.plan_id !== plan.plan_id) fake.send(event({ type: 'notice', session_id: c.session_id, request_id: c.request_id, level: 'warn', text: 'Obsolete', key: 'notice.planGone', params: {} }));
      else if (c.action === 'continue_planning') fake.send(event({ type: 'plan.updated', session_id: c.session_id, plan: { ...plan, state: 'editing' } }));
      else fake.send(event({ type: 'plan.resolved', session_id: c.session_id, plan_id: c.plan_id, outcome: c.action === 'execute' ? 'executed' : 'revised', request_id: c.request_id, decided_by: c.decided_by }));
    },
  });
  const old = await connectNode(hub, 'old', enrol(hub.store, 'old'));
  t.after(async () => { await node.close(); await old.close(); });
  const path = '/api/v1/nodes/alpha/sessions/s1/plan';
  const inventory = await call(hub, 'GET', '/api/v1/sessions');
  assert.equal(inventory.json.sessions[0].plan_confirmation.plan_id, plan.plan_id);
  assert.equal((await call(hub, 'POST', path, { body: { plan_id: plan.plan_id, action: 'continue_planning' } })).status, 200);
  assert.equal((await call(hub, 'POST', path, { body: { plan_id: plan.plan_id, action: 'revise', text: 'Changes' } })).status, 200);
  const rejected = await call(hub, 'POST', path, { body: { plan_id: 'plan-87654321', action: 'execute' } });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.json.error.key, 'notice.planGone');
  assert.equal((await call(hub, 'POST', path, { body: { plan_id: plan.plan_id, action: 'revise', text: '' } })).status, 400);
  assert.equal((await call(hub, 'POST', '/api/v1/nodes/old/sessions/s1/plan', { body: { plan_id: plan.plan_id, action: 'execute' } })).status, 409);
  assert.ok(node.of('plan.respond').every((c) => c.decided_by === 'hub:operator'));
});
