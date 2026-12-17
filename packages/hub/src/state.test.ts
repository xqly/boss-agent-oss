import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ApprovalSummary, ControlEvent, SessionOrigin, SessionSummary } from '@boss/protocol';
import { HubState } from './state.js';

/**
 * The Hub's picture is keyed by `(node, id)` — an Approval id is unique only on the
 * Node that issued it — and is replaced wholesale when a Node reconnects, because the
 * Node is the authority.
 */

function created(sessionId: string, origin: SessionOrigin = 'daemon', ts = 1): ControlEvent {
  return {
    type: 'session.created',
    ts,
    session_id: sessionId,
    project: 'app',
    origin,
    cwd: '/work/app',
    agent_session_id: null,
    observed: false,
  };
}

function requested(sessionId: string, approvalId: string, ts = 2): ControlEvent {
  return {
    type: 'approval.requested',
    ts,
    session_id: sessionId,
    approval_id: approvalId,
    project: 'app',
    origin: 'daemon',
    kind: 'approval',
    tool_name: 'Bash',
    tool_input: { command: 'rm -rf build' },
    suggestions: [],
    questions: null,
    expires_at: null,
  };
}

function decided(sessionId: string, approvalId: string, ts = 3): ControlEvent {
  return {
    type: 'approval.decided',
    ts,
    session_id: sessionId,
    approval_id: approvalId,
    outcome: 'allow_once',
    decided_by: 'hub:operator',
    reason: null,
  };
}

function session(sessionId: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    session_id: sessionId,
    project: 'app',
    origin: 'daemon',
    cwd: '/work/app',
    state: 'settled',
    residency: 'warm',
    agent_session_id: null,
    created_at: 1,
    last_activity_at: 1,
    parked_on: [],
    ...overrides,
  };
}

function approval(sessionId: string, approvalId: string, requestedAt = 1): ApprovalSummary {
  return {
    approval_id: approvalId,
    session_id: sessionId,
    project: 'app',
    kind: 'approval',
    tool_name: 'Bash',
    tool_input: {},
    suggestions: [],
    questions: null,
    requested_at: requestedAt,
    expires_at: null,
    reminders_sent: 0,
  };
}

describe('HubState shared completion policy', () => {
  it('keeps background residency separate from foreground state through stream replay and reconnect', () => {
    const state = new HubState();
    const background = { tasks: 1, scheduled: 2, known: true, observed_at: 10 };
    state.replace('a', { sessions: [session('s1', { state: 'working' })], approvals: [] });
    state.apply('a', { type: 'session.background', ts: 10, session_id: 's1', background });
    state.apply('a', { type: 'turn.completed', ts: 11, session_id: 's1', turn_id: 't1', result: 'Send the code', is_error: false, interrupted: false, duration_ms: 1, cost_usd: null, pending_turns: 0 });
    assert.equal(state.session('a', 's1')?.state, 'settled');
    assert.deepEqual(state.session('a', 's1')?.background, background);
    state.replace('a', { sessions: [session('s1', { background })], approvals: [] });
    state.apply('a', created('s1', 'daemon', 12));
    assert.deepEqual(state.session('a', 's1')?.background, background);
    state.apply('a', { type: 'session.background', ts: 12, session_id: 's1', background: { tasks: 0, scheduled: 0, known: true, observed_at: 5 } });
    assert.deepEqual(state.session('a', 's1')?.background, background);
    state.apply('a', { type: 'turn.started', ts: 13, session_id: 's1', turn_id: 'native1', trigger: 'native' });
    assert.equal(state.session('a', 's1')?.state, 'working');
    assert.deepEqual(state.session('a', 's1')?.background, background);
  });
  for (const origin of ['daemon', 'terminal'] as const) {
    it(`keeps a ${origin} Session working while another Turn is queued and preserves its last result`, () => {
      const state = new HubState();
      state.replace('a', { sessions: [session('s1', { origin, state: 'working' })], approvals: [] });
      state.apply('a', {
        type: 'turn.completed', ts: 10, session_id: 's1', turn_id: 't1', result: 'First answer',
        is_error: false, interrupted: false, duration_ms: 50, cost_usd: 0.01, pending_turns: 1,
      });
      assert.equal(state.session('a', 's1')?.state, 'working');
      state.apply('a', {
        type: 'session.settled', ts: 20, session_id: 's1', summary: 'Final answer', outcome: 'failed', completion: true,
      });
      const completed = state.session('a', 's1')?.last_turn;
      assert.equal(state.session('a', 's1')?.detail, 'failed');
      assert.deepEqual(completed, { at: 20, text: 'Final answer', outcome: 'failed', duration_ms: null, cost_usd: null });
      state.apply('a', { type: 'session.settled', ts: 21, session_id: 's1', summary: null, completion: false });
      assert.deepEqual(state.session('a', 's1')?.last_turn, completed);
      state.apply('a', requested('s1', 'a1', 22));
      state.apply('a', { type: 'session.settled', ts: 23, session_id: 's1', summary: null, completion: false });
      assert.equal(state.session('a', 's1')?.state, 'parked');
    });
  }
});

describe('HubState archived work', () => {
  it('removes archived work from current lists and counts, then restores it from an authoritative event', () => {
    const state = new HubState();
    const done = session('s_done', { archived_at: 10 });
    state.replace('a', { sessions: [session('s_open'), done], approvals: [] });
    state.replace('b', { sessions: [session('s_done')], approvals: [] });
    assert.deepEqual(state.sessions('a').map((entry) => entry.session_id), ['s_open']);
    assert.equal(state.counts('a').total, 1);
    assert.equal(state.counts('b').total, 1, 'a marker belongs only to its Node');
    state.apply('a', { type: 'session.archived', ts: 11, session_id: 's_open', session: session('s_open', { archived_at: 11 }), request_id: 'r1' });
    assert.deepEqual(state.sessions('a'), []);
    state.replace('a', { sessions: [], approvals: [] });
    // Reconnect inventories omit archived work. A later native Turn must be able
    // to bring it back even though the Hub no longer has its row.
    state.apply('a', { type: 'session.unarchived', ts: 12, session_id: 's_done', session: { ...done, archived_at: null }, request_id: null });
    state.apply('a', { type: 'turn.started', ts: 13, session_id: 's_done', turn_id: 't1', observed: true });
    assert.equal(state.sessions('a')[0]?.state, 'working');
    assert.equal(state.sessions('a')[0]?.archived_at, null);
    assert.equal(state.counts('a').total, 1);
  });

  it('never hides a real pending request behind a stale completion marker', () => {
    const state = new HubState();
    state.replace('a', { sessions: [session('s_done', { archived_at: 10 })], approvals: [approval('s_done', 'a1')] });
    assert.equal(state.sessions('a')[0]?.state, 'parked');
    assert.equal(state.counts('a').states.parked, 1);
    assert.equal(state.approvals('a').length, 1);
  });
});

describe('HubState keys', () => {
  it('retains terminal prompt availability in both live events and inventory replacements', () => {
    const state = new HubState();
    state.apply('a', created('s_a', 'terminal'));
    state.apply('a', { ...requested('s_a', 'a_1'), terminal_prompt: true } as ControlEvent);
    assert.equal(state.approval('a', 'a_1')?.terminal_prompt, true);
    state.replace('a', { sessions: [session('s_a', { origin: 'terminal' })], approvals: [
      { ...approval('s_a', 'a_1'), terminal_prompt: false },
    ] });
    assert.equal(state.approval('a', 'a_1')?.terminal_prompt, false);
  });

  it('keeps the same approval id on two Nodes apart', () => {
    const state = new HubState();
    state.setOnline('a', true);
    state.setOnline('b', true);
    state.apply('a', created('s_a'));
    state.apply('b', created('s_b'));
    state.apply('a', requested('s_a', 'same1234', 5));
    state.apply('b', requested('s_b', 'same1234', 6));
    assert.deepEqual(state.approvals().map((a) => [a.node, a.session_id]), [['a', 's_a'], ['b', 's_b']]);
    assert.equal(state.approval('a', 'same1234')?.session_id, 's_a');

    state.apply('a', decided('s_a', 'same1234'));
    assert.equal(state.approval('a', 'same1234'), null);
    assert.equal(state.approval('b', 'same1234')?.session_id, 's_b');
    assert.equal(state.resolution('b', 'same1234'), null);
    assert.equal(state.pendingCount('a'), 0);
    assert.equal(state.pendingCount('b'), 1);
  });
});

describe('HubState.replace', () => {
  it('drops whatever the Node no longer reports, and marks it online', () => {
    const state = new HubState();
    state.apply('a', created('s_old'));
    state.apply('a', requested('s_old', 'old12345'));
    assert.equal(state.isOnline('a'), false);

    state.replace('a', { sessions: [session('s_new')], approvals: [approval('s_new', 'new12345')] });
    assert.equal(state.isOnline('a'), true);
    assert.deepEqual(state.sessions('a').map((s) => s.session_id), ['s_new']);
    assert.deepEqual(state.approvals('a').map((a) => a.approval_id), ['new12345']);
    assert.equal(state.session('a', 's_old'), null);
  });

  it('touches only the Node it names', () => {
    const state = new HubState();
    state.replace('a', { sessions: [session('s_a')], approvals: [] });
    state.replace('b', { sessions: [session('s_b')], approvals: [] });
    state.replace('a', { sessions: [], approvals: [] });
    assert.deepEqual(state.sessions().map((s) => s.node), ['b']);
  });
});

describe('HubState approvals', () => {
  it('flags an offline Node\'s approvals stale, without dropping them', () => {
    const state = new HubState();
    state.replace('a', { sessions: [session('s_1')], approvals: [approval('s_1', 'abcd2345')] });
    assert.equal(state.approvals()[0]?.stale, false);
    state.setOnline('a', false);
    assert.equal(state.approvals()[0]?.stale, true);
    assert.equal(state.approval('a', 'abcd2345')?.stale, true);
    assert.equal(state.isOnline('nobody'), false);
  });

  it('joins in origin from the Session, or null when the Hub never saw it', () => {
    const state = new HubState();
    state.replace('a', {
      sessions: [session('s_term', { origin: 'terminal' })],
      approvals: [approval('s_term', 'term2345', 1), approval('s_ghost', 'ghst2345', 2)],
    });
    assert.deepEqual(state.approvals().map((a) => [a.approval_id, a.origin]), [['term2345', 'terminal'], ['ghst2345', null]]);
  });

  it('parks the Session on a request, and records the resolution on decided', () => {
    const state = new HubState();
    state.apply('a', created('s_1'));
    state.apply('a', { type: 'turn.started', ts: 2, session_id: 's_1', turn_id: 't' });
    assert.equal(state.session('a', 's_1')?.state, 'working');
    state.apply('a', requested('s_1', 'abcd2345', 3));
    assert.equal(state.session('a', 's_1')?.state, 'parked');
    assert.deepEqual(state.session('a', 's_1')?.parked_on, ['abcd2345']);
    assert.equal(state.approval('a', 'abcd2345')?.requested_at, 3);

    state.apply('a', { type: 'approval.reminder', ts: 4, session_id: 's_1', approval_id: 'abcd2345', age_ms: 60_000, sequence: 2, expires_at: 99 });
    state.apply('a', { type: 'approval.reminder', ts: 5, session_id: 's_1', approval_id: 'abcd2345', age_ms: 30_000, sequence: 1, expires_at: 99 });
    assert.equal(state.approval('a', 'abcd2345')?.reminders_sent, 2);
    assert.equal(state.approval('a', 'abcd2345')?.expires_at, 99);

    assert.equal(state.resolution('a', 'abcd2345'), null);
    state.apply('a', decided('s_1', 'abcd2345', 7));
    assert.deepEqual(state.resolution('a', 'abcd2345'), { outcome: 'allow_once', decided_by: 'hub:operator', at: 7 });
    assert.equal(state.approval('a', 'abcd2345'), null);
    assert.equal(state.session('a', 's_1')?.state, 'working');
    assert.deepEqual(state.session('a', 's_1')?.parked_on, []);
  });

  it('forgets an earlier resolution when the same id is requested again', () => {
    const state = new HubState();
    state.apply('a', decided('s_1', 'abcd2345'));
    assert.ok(state.resolution('a', 'abcd2345'));
    state.apply('a', requested('s_1', 'abcd2345'));
    assert.equal(state.resolution('a', 'abcd2345'), null);
  });
});

describe('HubState sessions', () => {
  it('follows a Session through its life', () => {
    const state = new HubState();
    state.apply('a', created('s_1', 'daemon', 1));
    assert.equal(state.session('a', 's_1')?.state, 'working');
    state.apply('a', { type: 'turn.completed', ts: 4, session_id: 's_1', turn_id: 't', is_error: false, interrupted: false, result: null, duration_ms: 1, cost_usd: null });
    assert.equal(state.session('a', 's_1')?.state, 'settled');
    assert.equal(state.session('a', 's_1')?.last_activity_at, 4);

    state.apply('a', { type: 'session.exited', ts: 5, session_id: 's_1', reason: 'evicted', detail: null });
    assert.equal(state.session('a', 's_1')?.residency, 'cold');
    state.apply('a', { type: 'session.exited', ts: 6, session_id: 's_1', reason: 'killed', detail: null });
    // Over, and kept for a day: listed only when asked for.
    assert.deepEqual([state.session('a', 's_1')?.state, state.session('a', 's_1')?.detail], ['exited', 'killed']);
    assert.equal(state.sessions('a', { now: 7 }).length, 0);
    assert.equal(state.sessions('a', { includeExited: true, now: 7 }).length, 1);
    assert.equal(state.sessions('a', { includeExited: true, now: 6 + 24 * 60 * 60 * 1000 + 1 }).length, 0, 'gone after a day');
  });

  it('takes the agent\'s Title, keeps it through a resumption, and is not moved by it', () => {
    const state = new HubState();
    state.apply('a', created('s_1', 'daemon', 1));
    assert.equal(state.session('a', 's_1')?.title, null);
    state.apply('a', { type: 'session.titled', ts: 9, session_id: 's_1', project: 'app', title: 'Fix the login bug' });
    assert.equal(state.session('a', 's_1')?.title, 'Fix the login bug');
    // A name is not activity: the list order stays put.
    assert.equal(state.session('a', 's_1')?.last_activity_at, 1);
    state.apply('a', { ...created('s_1', 'daemon', 10), resumed: true } as ControlEvent);
    assert.equal(state.session('a', 's_1')?.title, 'Fix the login bug');
    // One the Hub never saw is not invented from a title alone.
    state.apply('a', { type: 'session.titled', ts: 11, session_id: 's_2', project: 'app', title: 'Other' });
    assert.equal(state.session('a', 's_2'), null);
  });

  it('keeps terminal control availability live without treating a connection as task activity', () => {
    const state = new HubState();
    state.apply('a', { ...created('s_1', 'terminal', 1), controls: { interrupt: false, kill: false } } as ControlEvent);
    state.apply('a', { type: 'session.controls', ts: 9, session_id: 's_1', controls: { interrupt: true, kill: true } });
    assert.deepEqual(state.session('a', 's_1')?.controls, { interrupt: true, kill: true });
    assert.equal(state.session('a', 's_1')?.last_activity_at, 1);
    state.apply('a', { type: 'session.controls', ts: 10, session_id: 's_1', controls: { interrupt: false, kill: false } });
    assert.deepEqual(state.session('a', 's_1')?.controls, { interrupt: false, kill: false });
    state.apply('a', { type: 'session.controls', ts: 11, session_id: 's_missing', controls: { interrupt: true, kill: true } });
    assert.equal(state.session('a', 's_missing'), null);
  });

  it('keeps who runs a terminal Session and why a message cannot reach it, through its exit (ADR-0025)', () => {
    const state = new HubState();
    state.apply('a', { ...created('s_1', 'terminal', 1), execution: 'observed',
      controls: { interrupt: false, kill: true, prompt: false, prompt_reason: 'terminal_live' } } as ControlEvent);
    assert.equal(state.session('a', 's_1')?.execution, 'observed');
    assert.equal(state.session('a', 's_1')?.controls?.prompt_reason, 'terminal_live');
    // Its terminal exits; the Node then says the conversation can be continued here.
    state.apply('a', { type: 'session.exited', ts: 5, session_id: 's_1', reason: 'ended', detail: null } as ControlEvent);
    state.apply('a', { type: 'session.controls', ts: 5, session_id: 's_1', execution: 'runtime', controls: { interrupt: false, kill: false, prompt: true } });
    assert.deepEqual(state.session('a', 's_1')?.controls, { interrupt: false, kill: false, prompt: true });
    assert.equal(state.session('a', 's_1')?.execution, 'runtime');
    // A message brings it back, announced with its own origin.
    state.apply('a', { ...created('s_1', 'terminal', 6), resumed: true, state: 'settled', execution: 'runtime',
      controls: { interrupt: true, kill: true, prompt: true } } as ControlEvent);
    assert.equal(state.session('a', 's_1')?.origin, 'terminal');
    assert.equal(state.session('a', 's_1')?.execution, 'runtime');
  });

  it('keeps how the last Turn ended, and a Daemon-origin settle does not blank it', () => {
    const state = new HubState();
    state.replace('a', { sessions: [session('s_old')], approvals: [] });
    assert.equal(state.session('a', 's_old')?.last_turn, null, 'an older Daemon sends none');

    state.apply('a', created('s_1', 'daemon', 1));
    state.apply('a', { type: 'turn.completed', ts: 4, session_id: 's_1', turn_id: 't', is_error: true, interrupted: false, result: '  it broke  ', duration_ms: 7, cost_usd: 0.01 });
    state.apply('a', { type: 'session.settled', ts: 4, session_id: 's_1', summary: null });
    assert.deepEqual(state.session('a', 's_1')?.last_turn, { at: 4, outcome: 'failed', text: 'it broke', duration_ms: 7, cost_usd: 0.01 });

    state.apply('a', created('s_2', 'terminal', 1));
    state.apply('a', { type: 'session.settled', ts: 5, session_id: 's_2', summary: 'Fixed the test.' });
    assert.deepEqual(state.session('a', 's_2')?.last_turn, { at: 5, outcome: 'completed', text: 'Fixed the test.', duration_ms: null, cost_usd: null });
  });

  it('forgets a removed Node entirely', () => {
    const state = new HubState();
    state.replace('a', { sessions: [session('s_1')], approvals: [approval('s_1', 'abcd2345')] });
    state.forget('a');
    assert.deepEqual(state.sessions(), []);
    assert.deepEqual(state.approvals(), []);
    assert.equal(state.isOnline('a'), false);
  });
});

describe('HubState status', () => {
  it('keeps a crashed task, cold and continuable, and says it crashed', () => {
    const state = new HubState();
    state.setOnline('a', true);
    state.apply('a', created('s_1', 'daemon', 1));
    state.apply('a', { type: 'turn.completed', ts: 2, session_id: 's_1', turn_id: 't', is_error: true, interrupted: false, result: null, duration_ms: 1, cost_usd: null });
    state.apply('a', { type: 'session.exited', ts: 3, session_id: 's_1', reason: 'crashed', detail: 'exit 1' });
    const session = state.session('a', 's_1');
    assert.deepEqual([session?.state, session?.residency, session?.detail, session?.exit?.detail], ['settled', 'cold', 'crashed', 'exit 1']);
    assert.equal(state.sessions('a').length, 1, 'still listed: it can be continued');
  });

  it('starts a terminal Session in the state it says, and keeps it cold through a Turn seen there', () => {
    const state = new HubState();
    state.apply('a', { ...created('s_t', 'terminal', 1), state: 'settled' } as ControlEvent);
    assert.deepEqual([state.session('a', 's_t')?.state, state.session('a', 's_t')?.residency], ['settled', 'cold']);
    state.apply('a', { type: 'turn.started', ts: 2, session_id: 's_t', turn_id: 't', observed: true });
    assert.deepEqual([state.session('a', 's_t')?.state, state.session('a', 's_t')?.residency], ['working', 'cold']);
  });

  it('brings an ended terminal Session back when it is picked up again', () => {
    const state = new HubState();
    state.apply('a', created('s_t', 'terminal', 1));
    state.apply('a', { type: 'session.exited', ts: 2, session_id: 's_t', reason: 'ended', detail: 'clear' });
    assert.equal(state.session('a', 's_t')?.state, 'exited');
    state.apply('a', { ...created('s_t', 'terminal', 3), state: 'settled' } as ControlEvent);
    assert.equal(state.session('a', 's_t')?.state, 'settled');
  });

  it('says what a Parked Session waits on, and that an offline Node\'s Sessions are stale', () => {
    const state = new HubState();
    state.setOnline('a', true);
    state.apply('a', created('s_1'));
    state.apply('a', requested('s_1', 'abcd2345', 3));
    assert.deepEqual(state.session('a', 's_1')?.waiting_on, ['approval']);
    assert.equal(state.session('a', 's_1')?.stale, false);
    state.setOnline('a', false);
    assert.equal(state.session('a', 's_1')?.stale, true);
    assert.deepEqual(state.counts('a').states, { parked: 1 });
  });

  it('keeps at most a day\'s and a hundred ended Sessions per Node', () => {
    const state = new HubState();
    for (let index = 0; index < 105; index++) {
      state.apply('a', created(`s_${index}`, 'terminal', index));
      state.apply('a', { type: 'session.exited', ts: 1_000 + index, session_id: `s_${index}`, reason: 'ended', detail: null });
    }
    const kept = state.sessions('a', { includeExited: true, now: 2_000 });
    assert.equal(kept.length, 100);
    assert.equal(kept.some((s) => s.session_id === 's_0'), false, 'the oldest go first');
  });
});

describe('HubState terminal Turns', () => {
  it('says a terminal Turn failed, or was stopped, when its rest says so', () => {
    const state = new HubState();
    state.setOnline('a', true);
    state.apply('a', { ...created('s_t', 'terminal', 1), state: 'working' } as ControlEvent);
    state.apply('a', { type: 'session.settled', ts: 2, session_id: 's_t', summary: 'API Error', outcome: 'failed' });
    assert.deepEqual([state.session('a', 's_t')?.state, state.session('a', 's_t')?.detail], ['settled', 'failed']);
    state.apply('a', { type: 'turn.started', ts: 3, session_id: 's_t', turn_id: 't2', observed: true });
    state.apply('a', { type: 'session.settled', ts: 4, session_id: 's_t', summary: null, outcome: 'interrupted' });
    assert.equal(state.session('a', 's_t')?.detail, 'interrupted');
  });
});
