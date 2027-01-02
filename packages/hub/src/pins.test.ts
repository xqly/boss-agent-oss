import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { event } from '@boss/protocol';
import type { SessionSummary } from '@boss/protocol';
import { HubStore } from './store.js';
import { StreamClient, call, connectNode, enrol, sessionSummary, signIn, sleep, startHub, until } from './test-harness.js';
import type { Frame, TestHub } from './test-harness.js';

/**
 * Pinned Interns (ADR-0059). What is guarded: each User's pins are theirs alone; and a pin
 * shows its Intern as it was last when HQ's own picture has lost it, never as it no longer is.
 */

const pins = async (hub: TestHub, token?: string): Promise<Frame[]> => (await call(hub, 'GET', '/api/v1/pins', token ? { token } : {})).json.pins;
const pin = (hub: TestHub, id: string, how: 'pin' | 'unpin' = 'pin', token?: string) =>
  call(hub, 'POST', `/api/v1/nodes/node-a/sessions/${id}/${how}`, { body: {}, ...(token ? { token } : {}) });

describe('Client API: pinned Interns', () => {
  it('keeps each User\'s pins their own, in the order they were pinned, an archived one in its place', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const bob = signIn(hub.store, 'bob').token;
    const node = await connectNode(hub, 'node-a', enrol(hub.store, 'node-a'), {
      inventory: { sessions: ['s_1', 's_2', 's_3'].map((id) => sessionSummary(id, { state: 'settled' })).concat(sessionSummary('s_side', { state: 'settled', side_of: 's_1' })) },
    });
    const mine = await StreamClient.open(hub);
    const theirs = await StreamClient.open(hub, { token: bob });
    await theirs.find((frame) => frame.t === 'hello');

    for (const id of ['s_2', 's_1', 's_3', 's_2']) assert.equal((await pin(hub, id)).status, 200);
    assert.deepEqual((await pins(hub)).map((entry) => entry.session_id), ['s_2', 's_1', 's_3'], 'pinned again, it stays where it is');
    await until(() => mine.frames.filter((frame) => frame.t === 'pins.changed').length === 3, 'each new pin told to the owner');
    assert.equal((await pin(hub, 's_side')).json.error.code, 'side_chat');

    assert.deepEqual(await pins(hub, bob), []);
    for (const how of ['pin', 'unpin'] as const) assert.equal((await pin(hub, 's_1', how, bob)).json.error.code, 'unknown_node');
    await sleep(50);
    assert.deepEqual(theirs.frames.filter((frame) => frame.t === 'pins.changed'), [], 'nothing of another User\'s pins reaches this stream');

    node.send(event({ type: 'session.archived', session_id: 's_1', request_id: 'r_1', session: sessionSummary('s_1', { state: 'settled', archived_at: 5 }) }));
    await until(() => hub.server.state.session('node-a', 's_1')?.archived_at === 5, 'the archive');
    assert.deepEqual((await pins(hub)).map((entry) => [entry.session_id, entry.session.archived_at ?? null]), [['s_2', null], ['s_1', 5], ['s_3', null]]);

    assert.equal((await pin(hub, 's_2', 'unpin')).json.pinned_at, null);
    await pin(hub, 's_2');
    assert.deepEqual((await pins(hub)).map((entry) => entry.session_id), ['s_1', 's_3', 's_2'], 'pinned anew, it goes last');
    hub.store.removeNode('node-a');
    assert.deepEqual(await pins(hub), [], 'gone with their Leader');
  });

  it('shows a pinned Intern as it was last known while its Leader is away, and what became of it once the Leader is back', async (t) => {
    const store = new HubStore(':memory:');
    const hubs: TestHub[] = [];
    t.after(async () => {
      for (const hub of hubs) await hub.stop();
      store.close();
    });
    const sessions: SessionSummary[] = ['s_done', 's_kept', 's_lost'].map((id) => sessionSummary(id, { state: 'working', title: id }));
    const before = await startHub({ store });
    hubs.push(before);
    const token = enrol(store, 'node-a');
    const node = await connectNode(before, 'node-a', token, { inventory: { sessions } });
    for (const { session_id: id } of sessions) await pin(before, id);
    // What came after the pin counts, not what the Intern was when it was pinned.
    node.send(event({
      type: 'turn.completed', session_id: 's_kept', turn_id: 't_1', result: 'Shipped the fix.', is_error: false, interrupted: false, duration_ms: 1, cost_usd: 0,
    }));
    await until(() => before.server.state.session('node-a', 's_kept')?.runtime_state === 'settled', 'the result');
    await before.stop();

    const after = await startHub({ store });
    hubs.push(after);
    const known = await pins(after);
    assert.deepEqual(known.map(({ session }) => [session.title, session.runtime_state, session.stale]), [
      ['s_done', 'working', true], ['s_kept', 'settled', true], ['s_lost', 'working', true],
    ]);
    assert.equal(known[1]!.session.last_turn.text, 'Shipped the fix.');

    // While HQ was down one ended and was archived, which an inventory leaves out, and one is no longer there at all.
    const page = await StreamClient.open(after);
    await connectNode(after, 'node-a', token, {
      inventory: { sessions: [sessionSummary('s_kept', { state: 'settled', title: 's_kept' })] },
      onCommand: (c, back) => {
        if (c.type !== 'history.query') return;
        const session = c.session_id === 's_done' ? sessionSummary('s_done', { state: 'exited', title: 's_done', archived_at: 7 }) : null;
        back.send(event({ type: 'history.result', request_id: c.request_id, session_id: c.session_id, session, entries: [], truncated: false }));
      },
    });
    await until(() => page.frames.filter((frame) => frame.t === 'pins.changed').length === 2, 'both told to the page');
    assert.deepEqual((await pins(after)).map(({ session }) => [session.title, session.state, session.archived_at ?? null, session.stale]), [
      ['s_done', 'exited', 7, false], ['s_kept', 'settled', null, false],
    ]);
  });
});
