import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeSession } from './status.js';
import type { SessionSummary } from './session.js';

function session(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    session_id: 's_1',
    project: 'boss-agent',
    origin: 'daemon',
    cwd: '/srv/boss',
    state: 'settled',
    residency: 'cold',
    agent_session_id: 'a-1',
    created_at: 1_000,
    last_activity_at: 2_000,
    parked_on: [],
    last_turn: null,
    ...overrides,
  };
}

const turn = (outcome: 'completed' | 'failed' | 'interrupted', at = 5_000) => ({
  at,
  outcome,
  text: null,
  duration_ms: null,
  cost_usd: null,
});

describe('describeSession', () => {
  it('reads a Settled Session with a completed Turn as Settled and nothing more', () => {
    assert.deepEqual(describeSession(session({ last_turn: turn('completed') }), { online: true }), {
      state: 'settled',
      detail: null,
      waiting_on: [],
      stale: false,
    });
  });

  it('says why a Settled Session stopped: a failed or an interrupted Turn', () => {
    assert.equal(describeSession(session({ last_turn: turn('failed') }), { online: true }).detail, 'failed');
    assert.equal(describeSession(session({ last_turn: turn('interrupted') }), { online: true }).detail, 'interrupted');
  });

  it('puts a crash ahead of the Turn it cut short, and a later Turn ahead of the crash', () => {
    const crashed = { reason: 'crashed' as const, detail: 'exit 1', at: 6_000 };
    assert.equal(describeSession(session({ last_turn: turn('failed', 5_900), exit: crashed }), { online: true }).detail, 'crashed');
    assert.equal(describeSession(session({ last_turn: turn('completed', 9_000), exit: crashed }), { online: true }).detail, null);
  });

  it('does not call an evicted or a completed agent anything: the Session simply rests', () => {
    for (const reason of ['evicted', 'completed', 'daemon_shutdown'] as const) {
      const status = describeSession(session({ exit: { reason, detail: null, at: 6_000 } }), { online: true });
      assert.equal(status.detail, null, reason);
    }
  });

  it('says how an exited Session ended', () => {
    for (const reason of ['killed', 'ended', 'vanished'] as const) {
      const status = describeSession(session({ state: 'exited', exit: { reason, detail: null, at: 6_000 } }), { online: true });
      assert.deepEqual([status.state, status.detail], ['exited', reason]);
    }
  });

  it('reads a Session with a pending Approval as Parked, even when its record says working', () => {
    const status = describeSession(session({ state: 'working', parked_on: ['ap1', 'ap2'] }), {
      online: true,
      approvals: [
        { approval_id: 'ap2', session_id: 's_1', kind: 'clarification', requested_at: 20 },
        { approval_id: 'ap1', session_id: 's_1', kind: 'approval', requested_at: 10 },
        { approval_id: 'ap9', session_id: 's_other', kind: 'elicitation', requested_at: 5 },
      ],
    });
    assert.deepEqual(status, { state: 'parked', detail: null, waiting_on: ['approval', 'clarification'], stale: false });
  });

  it('marks everything stale while the Node is offline, keeping the last known state', () => {
    const status = describeSession(session({ state: 'working' }), { online: false });
    assert.deepEqual([status.state, status.stale], ['working', true]);
  });
});
