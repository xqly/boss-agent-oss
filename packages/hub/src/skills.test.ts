import assert from 'node:assert/strict';
import { it } from 'node:test';
import { event } from '@boss/protocol';
import { call, connectNode, enrol, startHub } from './test-harness.js';

it('queries the addressed Node and carries a selected skill through create, prompt and plan', async (t) => {
  const hub = await startHub(); t.after(() => hub.stop());
  const skill = { id: '/project/review/SKILL.md', name: 'review', description: 'Review', invocation: '$review' };
  const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['agent.skills', 'session.plan'], onCommand(c, fake) {
    if (c.type === 'agent.skills.query') fake.send(event({ type: 'agent.skills.result', request_id: c.request_id, agent: c.agent, skills: [skill], error: false }));
    if (c.type === 'session.create') {
      fake.send(event({ type: 'notice', session_id: c.session_id, request_id: c.request_id, key: 'skills.changed', text: 'Changed', level: 'warn' }));
    }
    if (c.type === 'prompt.submit') fake.send(event({ type: 'turn.started', session_id: c.session_id, turn_id: 't1', request_id: c.request_id }));
    if (c.type === 'plan.respond') fake.send(event({ type: 'plan.resolved', session_id: c.session_id, plan_id: c.plan_id, outcome: 'revised', decided_by: c.decided_by, request_id: c.request_id }));
  } });
  const catalog = await call(hub, 'GET', '/api/v1/nodes/alpha/agent-skills?agent=codex&cwd=%2Fproject&refresh=1');
  assert.equal(catalog.status, 200); assert.deepEqual(catalog.json.skills, [skill]);
  assert.equal(node.of('agent.skills.query')[0]!.refresh, true);
  const selection = { id: skill.id };
  const created = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', { body: { project: 'app', prompt: '$review', skill: selection } });
  assert.equal(created.status, 422); assert.equal(created.json.error.key, 'skills.changed');
  assert.deepEqual(node.of('session.create')[0]!.skill, selection);
  const sent = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s1/prompt', { body: { text: '$review changes', skill: selection } });
  assert.equal(sent.status, 200); assert.deepEqual(node.of('prompt.submit')[0]!.skill, selection);
  const plan = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s1/plan', { body: { plan_id: 'plan-12345678', action: 'revise', text: '$review plan', skill: selection } });
  assert.equal(plan.status, 200); assert.deepEqual(node.of('plan.respond')[0]!.skill, selection);
  assert.equal((await call(hub, 'GET', '/skills.js')).status, 200);
});

it('refuses legacy Nodes and malformed references before any command is sent', async (t) => {
  const hub = await startHub(); t.after(() => hub.stop());
  const node = await connectNode(hub, 'old', enrol(hub.store, 'old'), { features: [] });
  assert.equal((await call(hub, 'GET', '/api/v1/nodes/old/agent-skills?agent=claude&cwd=%2Frepo')).status, 409);
  assert.equal((await call(hub, 'POST', '/api/v1/nodes/old/sessions/s1/prompt', { body: { text: '/review', skill: { id: 'review' } } })).status, 409);
  for (const skill of [{ id: '' }, { id: '\n' }, null, []]) {
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/old/sessions/s1/prompt', { body: { text: '/review', skill } })).status, 400);
  }
  assert.equal(node.of('agent.skills.query').length, 0); assert.equal(node.of('prompt.submit').length, 0);
});
