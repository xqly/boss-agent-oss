import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { event, sessionActions, type LastTurn, type SessionSummary } from '@boss/protocol';
import { HubState } from './state.js';
import { HubStore } from './store.js';
import { approvalSummary, call, connectNode, enrol, sessionSummary, signIn, startHub } from './test-harness.js';

function result(id: string): LastTurn {
  return { result_id: id, at: 100, outcome: 'completed', text: 'Done', duration_ms: 10, cost_usd: null };
}

it('keeps completed work waiting until its exact result is read, across inventory refreshes', () => {
  const read = new Set<string>();
  const state = new HubState((_node, _session, id) => read.has(id));
  const summary = sessionSummary('s_one', { state: 'working' });
  state.replace('alpha', { sessions: [summary], approvals: [] });
  const complete = (id: string, pending = 0) => state.apply('alpha', event({
    type: 'turn.completed', session_id: 's_one', turn_id: 't_' + id, result_id: id,
    is_error: false, interrupted: false, result: 'Done', duration_ms: 10, cost_usd: null, pending_turns: pending,
  }));
  complete('1');
  assert.equal(state.session('alpha', 's_one')?.state, 'parked');
  assert.equal(state.session('alpha', 's_one')?.runtime_state, 'settled');
  assert.equal(state.session('alpha', 's_one')?.unread_result, '1');
  assert.deepEqual(state.counts('alpha').states, { parked: 1 });
  assert.equal(sessionActions(state.session('alpha', 's_one')!).stop, false, 'there is no running Turn to stop');
  read.add('1');
  assert.equal(state.session('alpha', 's_one')?.state, 'settled');
  complete('2');
  assert.equal(state.session('alpha', 's_one')?.unread_result, '2');
  state.replace('alpha', { sessions: [{ ...summary, state: 'settled', last_turn: result('2') }], approvals: [] });
  assert.equal(state.session('alpha', 's_one')?.state, 'parked', 'reconnect does not clear unread work');
  read.add('2');
  state.setOnline('alpha', false);
  assert.equal(state.session('alpha', 's_one')?.state, 'settled');
  assert.equal(state.session('alpha', 's_one')?.stale, true);
  complete('3', 1);
  assert.equal(state.session('alpha', 's_one')?.state, 'working', 'queued work still runs');
  assert.equal(state.session('alpha', 's_one')?.unread_result, null);
});

it('does not resolve real approvals by reading, and keeps empty, archived and exited sessions out of unread attention', () => {
  const state = new HubState(() => true);
  const summary = sessionSummary('s_one', { state: 'settled', last_turn: result('1') });
  state.replace('alpha', { sessions: [summary], approvals: [approvalSummary('a_one', 's_one')] });
  assert.equal(state.session('alpha', 's_one')?.state, 'parked');
  assert.deepEqual(state.session('alpha', 's_one')?.waiting_on, ['approval']);
  assert.equal(state.approvals('alpha').length, 1);

  const unread = new HubState();
  unread.replace('alpha', { sessions: [
    sessionSummary('s_empty', { state: 'settled' }),
    { ...summary, session_id: 's_archived', archived_at: 200 },
    { ...summary, session_id: 's_exited', state: 'exited', last_activity_at: Date.now() },
  ], approvals: [] });
  assert.equal(unread.session('alpha', 's_empty')?.state, 'settled');
  assert.equal(unread.session('alpha', 's_archived')?.unread_result, null);
  assert.equal(unread.session('alpha', 's_exited')?.state, 'exited');
  assert.equal(unread.sessions('alpha').length, 1);
});

it('tracks native terminal completions and preserves failure details without manufacturing results at rest', () => {
  const state = new HubState();
  state.replace('alpha', { sessions: [sessionSummary('s_term', { state: 'working', origin: 'terminal' })], approvals: [] });
  state.apply('alpha', event({ type: 'session.settled', session_id: 's_term', summary: null, completion: false }));
  assert.equal(state.session('alpha', 's_term')?.state, 'settled');
  state.apply('alpha', event({ type: 'session.settled', session_id: 's_term', summary: 'Failed', completion: true, outcome: 'failed', result_id: '8' }));
  assert.equal(state.session('alpha', 's_term')?.state, 'parked');
  assert.equal(state.session('alpha', 's_term')?.detail, 'failed');
  state.apply('alpha', event({ type: 'session.settled', session_id: 's_term', summary: null, completion: false }));
  assert.equal(state.session('alpha', 's_term')?.unread_result, '8');
});

it('persists read receipts across Hub restarts and isolates sessions, Nodes and owners', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'session-read-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'hub.db');
  let store = new HubStore(file);
  const owner = signIn(store, 'operator').user.id;
  enrol(store, 'alpha', owner);
  enrol(store, 'beta', owner);
  assert.equal(store.readResult('alpha', owner, 's_one', '1'), true);
  assert.equal(store.readResult('alpha', owner, 's_one', '1'), false);
  store.close();
  store = new HubStore(file);
  t.after(() => store.close());
  assert.equal(store.hasReadResult('alpha', 's_one', '1'), true);
  assert.equal(store.hasReadResult('alpha', 's_one', '2'), false);
  assert.equal(store.hasReadResult('alpha', 's_other', '1'), false);
  assert.equal(store.hasReadResult('beta', 's_one', '1'), false);
  const state = new HubState((node, session, id) => store.hasReadResult(node, session, id));
  state.replace('alpha', { sessions: [sessionSummary('s_one', { state: 'settled', last_turn: result('1') })], approvals: [] });
  assert.equal(state.session('alpha', 's_one')?.state, 'settled');
  store.removeNode('alpha');
  enrol(store, 'alpha', signIn(store, 'other').user.id);
  assert.equal(store.hasReadResult('alpha', 's_one', '1'), false);
});

it('only explicit owner receipts clear unread results; history queries and late receipts cannot', async (t) => {
  const hub = await startHub();
  t.after(() => hub.stop());
  let summary: SessionSummary = sessionSummary('s_one', { state: 'settled', last_turn: result('1') });
  const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
    inventory: { sessions: [summary] },
    onCommand(command, fake) {
      if (command.type === 'history.query') fake.send(event({ type: 'history.result', request_id: command.request_id,
        session_id: command.session_id, session: command.session_id === 's_one' ? summary : null, entries: [], truncated: false }));
      if (command.type === 'sessions.query') fake.send(event({ type: 'sessions.result', request_id: command.request_id, sessions: [summary] }));
    },
  });
  t.after(() => node.close());
  const base = '/api/v1/nodes/alpha/sessions/s_one';
  assert.equal((await call(hub, 'GET', base + '/history')).json.session.state, 'parked');
  assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/history')).json.sessions[0].state, 'parked');
  assert.equal((await call(hub, 'GET', '/api/v1/sessions?state=parked')).json.sessions.length, 1);
  assert.equal(hub.store.hasReadResult('alpha', 's_one', '1'), false);
  const other = signIn(hub.store, 'other');
  assert.equal((await call(hub, 'POST', base + '/read', { token: other.token, body: { result_id: '1' } })).status, 404);
  assert.equal((await call(hub, 'POST', base + '/read', { body: {} })).status, 400);
  assert.equal((await call(hub, 'POST', base + '/read', { body: { result_id: '99' } })).json.read, false);
  const cursor = hub.server.feed.seq;
  assert.equal((await call(hub, 'POST', base + '/read', { body: { result_id: '1' } })).json.read, true);
  assert.equal((await call(hub, 'GET', '/api/v1/sessions?state=settled')).json.sessions.length, 1);
  assert.equal((await call(hub, 'GET', base + '/history')).json.session.unread_result, null);
  const frames = hub.server.feed.since(cursor, hub.user.id).frames.filter((frame) => frame.t === 'session.read');
  assert.equal(frames.length, 1, 'other pages receive the receipt');
  assert.equal(hub.server.feed.since(cursor, other.user.id).frames.length, 0);
  const afterRead = hub.server.feed.seq;
  await call(hub, 'POST', base + '/read', { body: { result_id: '1' } });
  assert.equal(hub.server.feed.seq, afterRead, 'repeated reads are idempotent');

  summary = { ...summary, last_turn: result('2') };
  hub.server.state.replace('alpha', { sessions: [summary], approvals: [] });
  assert.equal((await call(hub, 'POST', base + '/read', { body: { result_id: '1' } })).json.read, false);
  assert.equal(hub.server.state.session('alpha', 's_one')?.unread_result, '2');
  hub.server.state.replace('alpha', { sessions: [summary], approvals: [approvalSummary('a_one', 's_one')] });
  await call(hub, 'POST', base + '/read', { body: { result_id: '2' } });
  assert.equal(hub.server.state.session('alpha', 's_one')?.state, 'parked');
  assert.equal(hub.server.state.approvals('alpha').length, 1);
  assert.equal(node.commands.some((command) => command.type === 'approval.decide'), false);
});
