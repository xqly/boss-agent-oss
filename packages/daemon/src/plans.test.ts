import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { type ControlEvent, type SessionSummary } from '@boss/protocol';
import { EventLog } from './eventlog.js';
import { PlanRegistry } from './plans.js';

it('persists the exact plan choice, clears reminders without a model turn, and rejects old Execute taps', async (t) => {
  const log = new EventLog(join(mkdtempSync(join(tmpdir(), 'plans-')), 'state.db'));
  t.after(() => log.close());
  const events: ControlEvent[] = [];
  let delivered = 0;
  let available = true;
  const deps = { log, emit: (event: ControlEvent) => { events.push(event); }, session: () => ({ state: 'settled' }) as SessionSummary,
    available: () => available, deliver: async () => { delivered++; } };
  let plans = new PlanRegistry(deps);
  plans.ready('s1', 'turn:one', 'one', '# First plan');
  const first = plans.snapshot('s1')!;
  await plans.respond({ type: 'plan.respond', ts: 1, session_id: 's1', plan_id: first.plan_id, action: 'continue_planning', decided_by: 'web', request_id: 'continue' });
  assert.equal(delivered, 0);
  plans = new PlanRegistry(deps);
  plans.ready('s1', 'turn:one', 'one', '# First plan');
  assert.equal(plans.snapshot('s1')?.state, 'editing');
  assert.equal(plans.snapshot('s1')?.capabilities.execute, false);
  const respond = (action: 'execute' | 'revise', plan_id = first.plan_id) => plans.respond({ type: 'plan.respond', ts: 1, session_id: 's1', plan_id, action, text: 'Revise the second step', decided_by: 'phone', request_id: action });
  await assert.rejects(respond('execute'), { key: 'notice.planGone' });
  available = false;
  await assert.rejects(respond('revise'), { key: 'notice.planUnavailable' });
  available = true;
  await respond('revise');
  await respond('revise');
  assert.equal(delivered, 1);
  assert.equal(plans.snapshot('s1'), null);
  plans.ready('s1', 'turn:two', 'two', '# Revised plan');
  assert.notEqual(plans.snapshot('s1')?.plan_id, first.plan_id);
  await assert.rejects(respond('execute'), { key: 'notice.planGone' });
  assert.equal(events.filter((event) => event.type === 'plan.ready').length, 2);
});

it('serializes competing replies and survives a new plan reported during delivery', async (t) => {
  const log = new EventLog(':memory:');
  t.after(() => log.close());
  let release!: () => void;
  let calls = 0;
  const plans = new PlanRegistry({ log, emit() {}, available: () => true, session: () => ({ state: 'settled' }) as SessionSummary,
    deliver: async () => { calls++; await new Promise<void>((done) => { release = done; }); plans.ready('s1', 'request:next', null, '# Revised'); },
  });
  plans.ready('s1', 'request:one', null, '# First', 'a1');
  const response = { type: 'plan.respond' as const, ts: 1, session_id: 's1', plan_id: plans.snapshot('s1')!.plan_id, action: 'revise' as const, text: 'Changes', request_id: 'r', decided_by: 'web' };
  const first = plans.respond(response);
  await assert.rejects(plans.respond(response), { key: 'notice.planBusy' });
  release();
  await first;
  assert.equal(calls, 1);
  assert.equal(plans.snapshot('s1')?.preview, '# Revised');
  assert.equal(plans.snapshot('s1')?.state, 'pending');
});


it('retires an interrupted delivery on restart without replaying the operation', async (t) => {
  const log = new EventLog(':memory:');
  t.after(() => log.close());
  let release!: () => void;
  let calls = 0;
  const deps = { log, emit() {}, available: () => true, session: () => ({ state: 'settled' }) as SessionSummary,
    deliver: async () => { calls++; await new Promise<void>((done) => { release = done; }); } };
  const plans = new PlanRegistry(deps);
  plans.ready('s1', 'turn:one', 'one', '# A plan');
  const result = plans.respond({ type: 'plan.respond', ts: 1, session_id: 's1', plan_id: plans.snapshot('s1')!.plan_id, action: 'execute', decided_by: 'web', request_id: 'execute' });
  const restored = new PlanRegistry(deps);
  restored.restore(['s1']);
  assert.equal(restored.snapshot('s1'), null);
  assert.equal(calls, 1);
  release();
  await result;
});


it('recovers an explicit managed plan once while preserving an already-recorded decision', async (t) => {
  const log = new EventLog(':memory:');
  t.after(() => log.close());
  log.append('turn.completed', 's1', { turn_id: 'old-turn', result: 'Ready for review', plan: '# Saved plan', is_error: false, interrupted: false });
  const events: ControlEvent[] = [];
  const deps = { log, emit: (e: ControlEvent) => { events.push(e); }, available: () => true, deliver: async () => {},
    session: (): SessionSummary => ({ session_id: 's1', project: 'app', cwd: '/work/app', origin: 'daemon', state: 'settled', residency: 'cold', agent_session_id: null, created_at: 1, last_activity_at: 1, parked_on: [], work_mode: 'plan', last_turn: { outcome: 'completed', at: 1, text: '# Saved plan', duration_ms: 1, cost_usd: null } }) };
  let plans = new PlanRegistry(deps);
  plans.restore(['s1']);
  const id = plans.snapshot('s1')!.plan_id;
  assert.equal(plans.snapshot('s1')?.preview, '# Saved plan');
  await plans.respond({ type: 'plan.respond', ts: 2, session_id: 's1', plan_id: id, action: 'continue_planning', decided_by: 'web', request_id: 'continue' });
  plans = new PlanRegistry(deps);
  plans.restore(['s1']);
  assert.equal(plans.snapshot('s1')?.plan_id, id);
  assert.equal(plans.snapshot('s1')?.state, 'editing');
  assert.equal(events.filter((e) => e.type === 'plan.ready').length, 1);
});

it('does not restore a planning reply or a legacy inferred reminder as an executable plan', async (t) => {
  const log = new EventLog(':memory:');
  t.after(() => log.close());
  const events: ControlEvent[] = [];
  let delivered = 0;
  const session: SessionSummary = { session_id: 's1', project: 'app', cwd: '/work/app', origin: 'daemon', state: 'settled', residency: 'cold', agent_session_id: null, created_at: 1, last_activity_at: 1, parked_on: [], mode: 'plan', last_turn: { outcome: 'completed', at: 1, text: 'Still waiting for the planning agent.', duration_ms: 1, cost_usd: null } };
  const deps = { log, emit: (e: ControlEvent) => { events.push(e); }, available: () => true, deliver: async () => { delivered++; }, session: () => session };
  log.append('turn.completed', 's1', { turn_id: 'progress', result: session.last_turn!.text, is_error: false, interrupted: false });
  let plans = new PlanRegistry(deps);
  plans.restore(['s1']);
  assert.equal(plans.snapshot('s1'), null);
  assert.equal(events.length, 0);

  // A snapshot written by the old mode-based readiness rule has no explicit evidence.
  const plan = { plan_id: 'plan-legacy', turn_id: 'progress', requested_at: 1, preview: session.last_turn!.text, state: 'pending', capabilities: { execute: true, feedback: true } };
  log.keyValueStore('session_plans').set('s1', JSON.stringify({ plan, source: 'turn:progress', text: plan.preview, approvalId: null, outcome: null, decidedBy: null, continued: false }));
  plans = new PlanRegistry(deps);
  plans.restore(['s1']);
  assert.equal(plans.snapshot('s1'), null);
  await assert.rejects(plans.respond({ type: 'plan.respond', ts: 2, session_id: 's1', plan_id: plan.plan_id, action: 'execute', decided_by: 'web', request_id: 'stale' }), { key: 'notice.planGone' });
  assert.equal(delivered, 0);
  assert.ok(events.some((e) => e.type === 'plan.resolved' && e.plan_id === plan.plan_id && e.outcome === 'unavailable'));
  plans = new PlanRegistry(deps);
  plans.restore(['s1']);
  assert.equal(plans.snapshot('s1'), null);
});

it('keeps legacy native plan evidence and recorded decisions across restarts', (t) => {
  const log = new EventLog(':memory:');
  t.after(() => log.close());
  for (const [id, source, approvalId, outcome] of [
    ['request', 'request:a1', 'a1', null],
    ['native', 'native:t1', null, null],
    ['decided', 'turn:t2', null, 'executed'],
  ] as const) {
    const plan = { plan_id: `plan-${id}`, turn_id: approvalId ? null : 't1', requested_at: 1, preview: '# Plan', state: 'pending', capabilities: { execute: true, feedback: true } };
    log.keyValueStore('session_plans').set(id, JSON.stringify({ plan, source, text: '# Plan', approvalId, outcome, decidedBy: null, continued: false }));
  }
  const events: ControlEvent[] = [];
  const plans = new PlanRegistry({ log, emit: (e) => { events.push(e); }, available: () => true, deliver: async () => {}, session: () => ({ state: 'settled' }) as SessionSummary });
  plans.restore(['request', 'native', 'decided']);
  assert.equal(plans.snapshot('request')?.plan_id, 'plan-request');
  assert.equal(plans.snapshot('native')?.plan_id, 'plan-native');
  assert.equal(plans.snapshot('decided'), null);
  assert.equal(events.length, 0);
});
