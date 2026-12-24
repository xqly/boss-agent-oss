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

  const output = (turnId: string, text = 'hi') => event({ type: 'turn.output', session_id: 's_1', turn_id: turnId, text });
  const completed = (turnId: string, how: { result?: string; is_error?: boolean; interrupted?: boolean } = {}) => event({
    type: 'turn.completed', session_id: 's_1', turn_id: turnId, is_error: false, interrupted: false, result: 'hi', duration_ms: 1, cost_usd: null, ...how,
  });
  const long = '\u5b57'.repeat(300);

  it('tells a Turn the agent started itself from one the Operator started', () => {
    const gate = new NotificationGate();
    gate.observe(event({ type: 'turn.started', session_id: 's_1', turn_id: 't_wake', trigger: 'native' }));
    gate.observe(event({ type: 'turn.started', session_id: 's_1', turn_id: 't_asked' }));
    assert.equal(gate.category(output('t_wake', long)), 'agent_turn');
    assert.equal(gate.category(completed('t_wake', { is_error: true })), 'agent_turn');
    assert.equal(gate.filesCategory(completed('t_wake')), 'agent_turn');
    assert.equal(gate.category(output('t_asked', long)), 'output');
    assert.equal(gate.category(completed('t_asked')), 'done');
    assert.equal(gate.category(completed('t_asked', { is_error: true })), 'failed');
    assert.equal(gate.filesCategory(completed('t_asked')), 'files');
    // The same Turn id on another Node is another Turn.
    assert.equal(gate.category(output('t_wake', long), 'other-node'), 'output');
    // A Turn whose start was never seen is the Operator's.
    assert.equal(gate.category(output('t_unseen', long)), 'output');
  });

  it('calls a passing word progress, and nothing else an agent says (ADR-0052)', () => {
    // Progress starts off for every channel: anything wrongly called that is never sent.
    const gate = new NotificationGate();
    gate.observe(event({ type: 'turn.started', session_id: 's_1', turn_id: 't_wake', trigger: 'native' }));
    for (const passing of ['The image is built; I start it once before I replace the old one.', '\u5b57'.repeat(299), '\u{1f600}'.repeat(299), '-5 degrees, 3 * 4 = 12, a | b']) {
      assert.deepEqual([gate.category(output('t_asked', passing)), gate.category(output('t_wake', passing))], ['progress', 'progress'], passing);
    }
    for (const read of [long, 'Two ways:\n- this\n- that', '1. this one', '## Found it', '| a | b |\n|---|---|', 'Run this:\n```sh\nls\n```']) {
      assert.deepEqual([gate.category(output('t_asked', read)), gate.category(output('t_wake', read))], ['output', 'agent_turn'], read);
    }
  });

  it('lets a Turn the agent started pass as progress only while its background work goes on', () => {
    const gate = new NotificationGate();
    const background = (tasks: number, extra: object = {}) => event({
      type: 'session.background', session_id: 's_1', background: { tasks, scheduled: 0, known: true, observed_at: 1, ...extra },
    });
    const wakeUp = (recurring: boolean) => ({ scheduled: 1, details: { at: 1, tasks: [], scheduled: [{ id: 'c_1', schedule: '5 * * * *', recurring, prompt: 'look again' }] } });
    gate.observe(event({ type: 'turn.started', session_id: 's_1', turn_id: 't_wake', trigger: 'native' }));
    const categories = () => [gate.category(completed('t_wake')), gate.filesCategory(completed('t_wake')), gate.running(completed('t_wake'))];

    gate.observe(background(2));
    assert.deepEqual(categories(), ['progress', 'progress', 2]);
    assert.equal(gate.category(completed('t_wake', { result: long })), 'agent_turn', 'a report worth reading is sent, whatever goes on');
    assert.equal(gate.category(completed('t_wake', { is_error: true })), 'agent_turn', 'and so is a failure');
    assert.equal(gate.category(completed('t_asked')), 'done', 'the Operator\'s own instruction is always answered');
    assert.equal(gate.running(completed('t_asked'), 'other-node'), 0);

    gate.observe(background(0, wakeUp(false)));
    assert.deepEqual(categories(), ['progress', 'progress', 1], 'it wakes itself once more to go on');
    // These never end, or are nobody's word: calling the report progress would hide it for good.
    for (const left of [background(0, wakeUp(true)), background(2, { known: false }), background(0)]) {
      gate.observe(left);
      assert.deepEqual(categories(), ['agent_turn', 'agent_turn', 0]);
    }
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
