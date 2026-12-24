import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLogger } from '@boss/protocol';
import type { ControlEvent, SessionSummary } from '@boss/protocol';
import { translator } from '@boss/i18n';
import { PushDispatcher } from './push.js';
import type { PushMessage, PushSender } from './push.js';
import { HubState } from './state.js';
import { HubStore } from './store.js';
import type { DeviceRow } from './store.js';

/**
 * A push payload crosses Apple's or Google's servers, so it must never carry
 * `tool_input`. And a phone rings only for news: not for a Node's inventory being
 * replaced on reconnect, and not twice for a daemon Session finishing.
 */

class RecordingSender implements PushSender {
  readonly sent: { device: DeviceRow; message: PushMessage }[] = [];
  async send(device: DeviceRow, message: PushMessage): Promise<void> {
    this.sent.push({ device, message });
  }
}

const SECRET = 'curl -H "Authorization: Bearer sk-live-hunter2"';

function setup(sender: PushSender = new RecordingSender(), i18n = translator(null)) {
  const store = new HubStore(':memory:');
  const owner = store.addUser({ username: 'ann', role: 'user', passwordHash: 'x' }).id;
  store.addDevice({ userId: owner, platform: 'apns', token: 'phone-token', label: 'phone' });
  const state = new HubState();
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', json: true, write: (line) => lines.push(line) });
  const dispatcher = new PushDispatcher({ store, state, sender, logger, i18n });
  return { store, state, dispatcher, lines, owner };
}

function session(sessionId: string, origin: SessionSummary['origin']): SessionSummary {
  return {
    session_id: sessionId,
    project: 'app',
    origin,
    cwd: '/work/app',
    state: 'working',
    residency: 'warm',
    agent_session_id: null,
    created_at: 1,
    last_activity_at: 1,
    parked_on: [],
  };
}

const requested: ControlEvent = {
  type: 'approval.requested',
  ts: 1,
  session_id: 's_1',
  approval_id: 'abcd2345',
  project: 'app',
  origin: 'daemon',
  kind: 'approval',
  tool_name: 'Bash',
  tool_input: { command: SECRET },
  suggestions: [],
  questions: null,
  expires_at: 1000,
};

const settled = (sessionId: string): ControlEvent => ({ type: 'session.settled', ts: 2, session_id: sessionId, summary: SECRET });

describe('PushDispatcher payloads', () => {
  it('announces success, failure and interruption under the same rule for both origins', () => {
    const { state, dispatcher } = setup();
    for (const origin of ['daemon', 'terminal'] as const) {
      state.replace('edge', { sessions: [session('s1', origin)], approvals: [] });
      for (const outcome of ['completed', 'failed', 'interrupted'] as const) {
        const message = dispatcher.messageFor('edge', {
          type: 'session.settled', ts: 2, session_id: 's1', summary: SECRET, outcome, completion: true,
        });
        assert.equal(message?.title, `${outcome === 'failed' ? 'Failed' : outcome === 'interrupted' ? 'Halted' : 'Done'} · edge`);
        assert.doesNotMatch(JSON.stringify(message), /hunter2/);
      }
      assert.equal(dispatcher.messageFor('edge', {
        type: 'session.settled', ts: 3, session_id: 's1', summary: null, completion: false,
      }), null);
    }
  });

  it('never carries tool_input, for any kind', () => {
    const { state, dispatcher } = setup();
    state.replace('edge', { sessions: [session('s_1', 'terminal')], approvals: [] });
    state.apply('edge', requested);
    const events: ControlEvent[] = [
      requested,
      { type: 'approval.reminder', ts: 2, session_id: 's_1', approval_id: 'abcd2345', age_ms: 1, sequence: 1, expires_at: 1000 },
      { type: 'approval.decided', ts: 3, session_id: 's_1', approval_id: 'abcd2345', outcome: 'deny', decided_by: null, reason: null },
      { type: 'turn.completed', ts: 4, session_id: 's_1', turn_id: 't', is_error: false, interrupted: false, result: SECRET, duration_ms: 1, cost_usd: null },
      settled('s_1'),
    ];
    for (const e of events) {
      const message = dispatcher.messageFor('edge', e);
      assert.ok(message, e.type);
      assert.equal('tool_input' in message, false, e.type);
      assert.doesNotMatch(JSON.stringify(message), /hunter2/, e.type);
    }
  });

  it('describes an Approval by tool name, collapsing on node and id', () => {
    const { dispatcher } = setup();
    const message = dispatcher.messageFor('edge', requested);
    assert.deepEqual(message, {
      kind: 'approval.requested',
      collapse_id: 'edge:abcd2345',
      node: 'edge',
      session_id: 's_1',
      approval_id: 'abcd2345',
      project: 'app',
      tool_name: 'Bash',
      park_kind: 'approval',
      outcome: null,
      expires_at: 1000,
      title: 'Approval needed · edge',
      body: 'app: Bash',
    });
  });

  it('fills a reminder from the state, and survives not knowing the Approval', () => {
    const { state, dispatcher } = setup();
    const reminder: ControlEvent = { type: 'approval.reminder', ts: 2, session_id: 's_1', approval_id: 'abcd2345', age_ms: 1, sequence: 1, expires_at: 500 };
    assert.equal(dispatcher.messageFor('edge', reminder)?.tool_name, null);
    state.apply('edge', requested);
    const message = dispatcher.messageFor('edge', reminder);
    assert.equal(message?.tool_name, 'Bash');
    assert.equal(message?.collapse_id, 'edge:abcd2345');
    assert.equal(message?.expires_at, 500);
  });

  it('supports legacy settlements and uses the id when session metadata is unavailable', () => {
    const { state, dispatcher } = setup();
    state.replace('edge', { sessions: [session('s_term', 'terminal'), session('s_daemon', 'daemon')], approvals: [] });
    assert.equal(dispatcher.messageFor('edge', settled('s_daemon')), null);
    assert.equal(dispatcher.messageFor('edge', settled('s_unknown'))?.body, 's_unknown');
    assert.equal(dispatcher.messageFor('edge', settled('s_term'))?.collapse_id, 'edge:s_term');
  });

  it('uses the saved folder in approval and reminder text without changing their routing metadata', () => {
    const { state, dispatcher } = setup();
    state.replace('edge', { sessions: [{ ...session('s_1', 'daemon'), project: 'home-codex', cwd: '/work/boss-agent' }], approvals: [] });
    const approval = { ...requested, project: 'home-codex' };
    state.apply('edge', approval);
    const first = dispatcher.messageFor('edge', approval);
    const reminder = dispatcher.messageFor('edge', { type: 'approval.reminder', ts: 2, session_id: 's_1', approval_id: 'abcd2345', age_ms: 1, sequence: 1, expires_at: null });
    for (const message of [first, reminder]) {
      assert.equal(message?.body, 'boss-agent: Bash');
      assert.equal(message?.project, 'home-codex');
    }
  });
});

describe('PushDispatcher sending', () => {
  it('sends to every device of the User whose Node it is, and to nobody else\'s', () => {
    const sender = new RecordingSender();
    const { store, dispatcher, owner } = setup(sender);
    store.addDevice({ userId: owner, platform: 'fcm', token: 'tablet', label: null });
    const bob = store.addUser({ username: 'bob', role: 'user', passwordHash: 'x' }).id;
    store.addDevice({ userId: bob, platform: 'apns', token: 'bobs-phone', label: null });
    dispatcher.handle('edge', owner, requested);
    assert.deepEqual(sender.sent.map((s) => s.device.token).sort(), ['phone-token', 'tablet']);
  });

  it('sends nothing to a disabled User', () => {
    const sender = new RecordingSender();
    const { store, dispatcher, owner } = setup(sender);
    store.setDisabled(owner, true);
    dispatcher.handle('edge', owner, requested);
    assert.equal(sender.sent.length, 0);
    store.setDisabled(owner, false);
    dispatcher.handle('edge', owner, requested);
    assert.equal(sender.sent.length, 1);
  });

  it('sends what the User switched off to no phone, but every Approval and its decision', () => {
    const sender = new RecordingSender();
    const { store, state, dispatcher, owner } = setup(sender);
    state.replace('edge', { sessions: [session('s_1', 'daemon')], approvals: [] });
    store.setNotification(owner, 'reminder', false);
    store.setNotification(owner, 'agent_turn', false);
    const done = (turnId: string): ControlEvent => ({
      type: 'turn.completed', ts: 4, session_id: 's_1', turn_id: turnId, is_error: false, interrupted: false, result: 'ok', duration_ms: 1, cost_usd: null,
    });
    dispatcher.handle('edge', owner, { type: 'turn.started', ts: 3, session_id: 's_1', turn_id: 't_wake', trigger: 'native' });
    dispatcher.handle('edge', owner, done('t_wake'));
    dispatcher.handle('edge', owner, { type: 'approval.reminder', ts: 2, session_id: 's_1', approval_id: 'abcd2345', age_ms: 1, sequence: 1, expires_at: 1000 });
    assert.equal(sender.sent.length, 0, 'a wake-up\'s result and a reminder were switched off');
    dispatcher.handle('edge', owner, requested);
    dispatcher.handle('edge', owner, { type: 'approval.decided', ts: 5, session_id: 's_1', approval_id: 'abcd2345', outcome: 'abandoned', decided_by: null, reason: 'agent_park_cap' });
    dispatcher.handle('edge', owner, { type: 'turn.started', ts: 6, session_id: 's_1', turn_id: 't_asked' });
    dispatcher.handle('edge', owner, done('t_asked'));
    assert.deepEqual(sender.sent.map((s) => s.message.kind), ['approval.requested', 'approval.decided', 'turn.completed']);
  });

  it('rings no phone for an intern reporting in while its own work goes on, even with progress switched on', () => {
    const sender = new RecordingSender();
    const { store, state, dispatcher, owner } = setup(sender);
    state.replace('edge', { sessions: [session('s_1', 'daemon')], approvals: [] });
    store.setNotification(owner, 'progress', true);
    const done = (turnId: string): ControlEvent => ({
      type: 'turn.completed', ts: 4, session_id: 's_1', turn_id: turnId, is_error: false, interrupted: false, result: 'ok', duration_ms: 1, cost_usd: null,
    });
    const background = (tasks: number): ControlEvent => ({ type: 'session.background', ts: 3, session_id: 's_1', background: { tasks, scheduled: 0, known: true, observed_at: 1 } });
    dispatcher.handle('edge', owner, { type: 'turn.started', ts: 3, session_id: 's_1', turn_id: 't_wake', trigger: 'native' });
    dispatcher.handle('edge', owner, background(2));
    dispatcher.handle('edge', owner, done('t_wake'));
    assert.equal(sender.sent.length, 0);
    // The Operator's own instruction is answered whatever goes on, and says that something does.
    dispatcher.handle('edge', owner, done('t_asked'));
    dispatcher.handle('edge', owner, background(0));
    dispatcher.handle('edge', owner, done('t_wake'));
    const note = translator(null).t('common.stillRunning', { count: 2 });
    assert.deepEqual(sender.sent.map((s) => s.message.body.includes(note)), [true, false], 'nothing goes on any more, so the last is the result');
  });

  it('sends nothing when a Node\'s inventory replaces the picture', () => {
    const sender = new RecordingSender();
    const { state } = setup(sender);
    state.replace('edge', {
      sessions: [session('s_1', 'terminal')],
      approvals: [
        {
          approval_id: 'abcd2345',
          session_id: 's_1',
          project: 'app',
          kind: 'approval',
          tool_name: 'Bash',
          tool_input: {},
          suggestions: [],
          questions: null,
          requested_at: 1,
          expires_at: null,
          reminders_sent: 0,
        },
      ],
    });
    assert.equal(sender.sent.length, 0);
  });

  it('logs a failed send and carries on', async () => {
    const failing: PushSender = { send: async () => Promise.reject(new Error('apns down')) };
    const { dispatcher, lines, owner } = setup(failing);
    dispatcher.handle('edge', owner, requested);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /push failed/);
    assert.match(lines[0]!, /apns down/);
  });
});
