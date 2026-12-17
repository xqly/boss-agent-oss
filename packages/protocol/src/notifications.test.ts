import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { event, type ApprovalRequestedEvent } from './control.js';
import { AUTO_UPDATE_NOTICE, NotificationGate, parseNotificationsOff } from './notifications.js';

const approval = event({
  type: 'approval.requested', session_id: 's_1', approval_id: 'a_1', project: 'p', origin: 'daemon',
  kind: 'approval', tool_name: 'Bash', tool_input: { command: 'ls' }, suggestions: [], questions: null, expires_at: null,
}) as ApprovalRequestedEvent;

describe('NotificationGate', () => {
  it('lets a request that stops the agent through, whatever the User switched off', () => {
    // Switching these off would leave an agent waiting on an Operator who never hears.
    const gate = new NotificationGate(() => false);
    assert.equal(gate.permits(approval), true);
    assert.equal(gate.permits({ ...approval, kind: 'clarification' }), true);
    assert.equal(gate.permits(event({ type: 'plan.updated', session_id: 's_1', plan: null as never })), true);
    assert.equal(gate.permits(event({ type: 'approval.reminder', session_id: 's_1', approval_id: 'a_1', sequence: 1, age_ms: 1, expires_at: null })), false);
    // A failing preference read costs a message, never an answer.
    assert.equal(new NotificationGate(() => { throw new Error('store gone'); }).allows('output'), true);
  });

  it('tells a Turn the agent started itself from one the Operator started', () => {
    const gate = new NotificationGate();
    gate.observe(event({ type: 'turn.started', session_id: 's_1', turn_id: 't_wake', trigger: 'native' }));
    gate.observe(event({ type: 'turn.started', session_id: 's_1', turn_id: 't_asked' }));
    const output = (turnId: string) => event({ type: 'turn.output', session_id: 's_1', turn_id: turnId, text: 'hi' });
    const completed = (turnId: string, isError: boolean) => event({
      type: 'turn.completed', session_id: 's_1', turn_id: turnId, is_error: isError, interrupted: false, result: 'hi', duration_ms: 1, cost_usd: null,
    });
    assert.equal(gate.category(output('t_wake')), 'agent_turn');
    assert.equal(gate.category(completed('t_wake', true)), 'agent_turn');
    assert.equal(gate.filesCategory(completed('t_wake', false)), 'agent_turn');
    assert.equal(gate.category(output('t_asked')), 'output');
    assert.equal(gate.category(completed('t_asked', false)), 'done');
    assert.equal(gate.category(completed('t_asked', true)), 'failed');
    assert.equal(gate.filesCategory(completed('t_asked', false)), 'files');
    // The same Turn id on another Node is another Turn.
    assert.equal(gate.category(output('t_wake'), 'other-node'), 'output');
    // A Turn whose start was never seen is the Operator's.
    assert.equal(gate.category(output('t_unseen')), 'output');
  });

  it('keeps HQ\'s automatic update failures apart from the Leaders\' other warnings', () => {
    const notice = (key?: string) => event({ type: 'notice', session_id: null, level: 'error', text: 'x', request_id: null, ...(key ? { key } : {}) });
    const gate = new NotificationGate((category) => category !== 'warning');
    assert.equal(gate.category(notice(AUTO_UPDATE_NOTICE)), 'auto_update');
    assert.deepEqual([gate.permits(notice(AUTO_UPDATE_NOTICE)), gate.permits(notice('notice.hubQueryFailed'))], [true, false]);
  });
});

describe('parseNotificationsOff', () => {
  it('keeps only known categories that may be switched off', () => {
    assert.deepEqual(parseNotificationsOff(JSON.stringify(['online', 'output', 'approval', 'nonsense', 'output', 3])), ['output', 'online']);
    for (const stored of [null, '', 'not json', '{"output":true}', '"output"']) assert.deepEqual(parseNotificationsOff(stored), []);
  });
});
