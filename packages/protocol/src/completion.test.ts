import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { turnCompletion } from './completion.js';
import { event } from './control.js';
import { canSubmitPrompt, isSessionArchived, sessionActions, type SessionSummary } from './session.js';

describe('Session policy independent of creation entry point', () => {
  for (const origin of ['daemon', 'terminal'] as const) {
    it(`uses advertised controls and the same archive rules for ${origin} Sessions`, () => {
      const session = { origin, state: 'working', controls: { interrupt: true, kill: true, prompt: true } } as const;
      assert.equal(canSubmitPrompt(session), true);
      assert.deepEqual(sessionActions(session), { stop: true, kill: true });
      const unavailable = { ...session, controls: { interrupt: false, kill: false, prompt: false } };
      assert.equal(canSubmitPrompt(unavailable), false);
      assert.deepEqual(sessionActions(unavailable), { stop: false, kill: false });
      const archived = { ...session, state: 'settled' as const, archived_at: 1 };
      assert.equal(isSessionArchived(archived), true);
      assert.equal(canSubmitPrompt(archived), false);
      assert.deepEqual(sessionActions(archived), { stop: false, kill: false });
      assert.equal(isSessionArchived({ ...archived, parked_on: ['a1'] }), false);
      assert.equal(isSessionArchived({ ...archived, waiting_on: ['approval'] }), false);
      assert.equal(canSubmitPrompt(session, false), false);
      assert.deepEqual(sessionActions(session, false), { stop: false, kill: false });
    });

    it(`normalizes every ${origin} completion without inventing metrics or repeating a result`, () => {
      for (const outcome of ['completed', 'failed', 'interrupted'] as const) {
        const observed = event({ type: 'session.settled', session_id: 's1', summary: 'Answer', outcome, completion: true });
        const driven = event({
          type: 'turn.completed', session_id: 's1', turn_id: 't1', result: 'Answer',
          interrupted: outcome === 'interrupted', is_error: outcome !== 'completed', duration_ms: 10, cost_usd: 0.01,
        });
        assert.deepEqual(turnCompletion(observed, origin), { ...turnCompletion(driven, origin), duration_ms: null, cost_usd: null });
        assert.equal(turnCompletion(event({ type: 'session.settled', session_id: 's1', summary: null, completion: false }), origin), null);
      }
    });
  }

  it('keeps old Node compatibility below the explicit control and completion rules', () => {
    const old = event({ type: 'session.settled', session_id: 's1', summary: 'Legacy answer' });
    assert.equal(turnCompletion(old, 'daemon'), null);
    assert.equal(turnCompletion(old, 'terminal')?.result, 'Legacy answer');
    for (const origin of ['daemon', 'terminal'] as const) {
      assert.equal(canSubmitPrompt({ origin, state: 'settled' } as SessionSummary), origin === 'daemon');
    }
  });
});
