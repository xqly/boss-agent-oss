import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createLinkPair, createMemoryStore, type ControlCommand, type PlanConfirmation } from '@boss/protocol';
import { english } from '@boss/i18n';
import { PlanInbox } from './plans.js';

it('routes versioned text replies, restores editing without re-alerting, and refuses stale or offline actions', async () => {
  const { daemon, upstream } = createLinkPair();
  const commands: ControlCommand[] = [];
  daemon.onMessage((c) => commands.push(c));
  const store = createMemoryStore();
  const shown: string[] = [];
  const closed: string[] = [];
  const deps = { link: upstream, store, i18n: english, actor: () => 'operator', show: async (v: { plan: PlanConfirmation }) => { shown.push(v.plan.state); }, close: async (v: { plan: PlanConfirmation }) => { closed.push(v.plan.plan_id); }, say: async () => {} };
  let inbox = new PlanInbox(deps);
  const plan: PlanConfirmation = { plan_id: 'plan-12345678~alpha', turn_id: 't1', requested_at: 1, preview: 'A plan', state: 'pending', capabilities: { execute: true, feedback: true } };
  await inbox.handle({ type: 'plan.ready', ts: 1, session_id: 's1~alpha', plan, plan_text: 'A full plan' });
  await inbox.handle({ type: 'plan.ready', ts: 1, session_id: 's1~alpha', plan });
  assert.equal(shown.length, 1);
  await inbox.text('/answer', plan.plan_id);
  assert.equal(commands[0]?.type, 'plan.respond');
  assert.equal((commands[0] as any).action, 'continue_planning');
  const editing = { ...plan, state: 'editing' as const, capabilities: { execute: false, feedback: true } };
  await inbox.handle({ type: 'plan.updated', ts: 2, session_id: 's1~alpha', plan: editing });
  inbox = new PlanInbox(deps);
  await inbox.handle({ type: 'plan.updated', ts: 2, session_id: 's1~alpha', plan: editing });
  assert.equal(shown.length, 2, 'recovering the same state does not notify again');
  await inbox.text('/approve', plan.plan_id);
  assert.equal(commands.length, 1);
  await inbox.text('/answer', `${plan.plan_id} Keep line one\n\nand line two`);
  assert.equal((commands[1] as any).text, 'Keep line one\n\nand line two');
  await inbox.handle({ type: 'plan.resolved', ts: 3, session_id: 's1~alpha', plan_id: plan.plan_id, outcome: 'revised', decided_by: 'web' });
  await inbox.text('/approve', plan.plan_id);
  assert.equal(commands.length, 2);
  assert.deepEqual(closed, [plan.plan_id]);
  assert.equal(inbox.pending().length, 0);
});


it('keeps feedback typed before the Continue acknowledgement and delivers it once afterwards', async () => {
  const { daemon, upstream } = createLinkPair();
  const commands: ControlCommand[] = [];
  daemon.onMessage((c) => commands.push(c));
  const inbox = new PlanInbox({ link: upstream, store: createMemoryStore(), i18n: english, actor: () => 'phone', show: async () => {}, close: async () => {}, say: async () => {} });
  const plan: PlanConfirmation = { plan_id: 'plan-12345678', turn_id: 'one', requested_at: 1, preview: '# Plan', state: 'pending', capabilities: { execute: true, feedback: true } };
  await inbox.handle({ type: 'plan.ready', ts: 1, session_id: 's1', plan });
  await inbox.respond(plan.plan_id, 'continue_planning');
  await inbox.text('/answer', `${plan.plan_id} Retain my immediate feedback`);
  assert.equal(commands.length, 1);
  await inbox.handle({ type: 'plan.updated', ts: 2, session_id: 's1', plan: { ...plan, state: 'editing', capabilities: { execute: false, feedback: true } } });
  assert.equal(commands.length, 2);
  assert.equal((commands[1] as any).action, 'revise');
  assert.equal((commands[1] as any).text, 'Retain my immediate feedback');
});
