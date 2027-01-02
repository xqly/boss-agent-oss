import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { event, type ControlCommand, type SearchHit } from '@boss/protocol';
import {
  assistantIdle, call, connectNode, enrol, says, ScriptedModel, sessionSummary, signIn, startHub, toolResults, toolUse,
} from './test-harness.js';
import type { FakeNode } from './test-harness.js';
import { isWellFormedEvent } from './wire.js';

const hit = (id: string, more: Partial<SearchHit> = {}): SearchHit => ({
  session: sessionSummary(id, { state: 'settled' }), named: false, said: { kind: 'output', at: 5, text: 'The login page.' }, places: 2, ...more,
});

describe('Client API: searching a Leader', () => {
  it('is the owner’s alone, and sends nothing to a Leader that cannot answer', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const old = await connectNode(hub, 'old', enrol(hub.store, 'old'), { features: ['session.archive'] });
    const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['session.search'] });
    enrol(hub.store, 'away');
    t.after(() => Promise.all([old.close(), node.close()]));
    const other = signIn(hub.store, 'other');
    const admin = signIn(hub.store, 'admin', 'admin');
    const path = '/api/v1/nodes/alpha/search?q=login';
    assert.equal((await call(hub, 'GET', path, { token: null })).status, 401);
    assert.equal((await call(hub, 'GET', path, { token: other.token })).status, 404);
    assert.equal((await call(hub, 'GET', path, { token: admin.token })).status, 403);
    const unsupported = await call(hub, 'GET', '/api/v1/nodes/old/search?q=login');
    assert.equal(unsupported.status, 409);
    assert.equal(unsupported.json.error.code, 'search_unsupported');
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/away/search?q=login')).status, 503);
    for (const query of ['', '?q=', '?q=%20', `?q=${'x'.repeat(201)}`, '?q=login&archive=other']) {
      assert.equal((await call(hub, 'GET', `/api/v1/nodes/alpha/search${query}`)).status, 400, query);
    }
    assert.equal(old.of('search.query').length + node.of('search.query').length, 0);
  });

  it('asks for what was typed and where, and answers as the lists describe a task', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
      features: ['session.search'],
      onCommand(c, fake) {
        if (c.type !== 'search.query') return;
        // Another question's answer is not this one's.
        fake.send(event({ type: 'search.result', request_id: 'another', hits: [hit('s_wrong')], more: false }));
        fake.send(event({ type: 'search.result', request_id: c.request_id, hits: [hit('s_named', { named: true, said: null, places: 0 }), hit('s_said')], more: true }));
      },
    });
    t.after(() => node.close());
    const answer = await call(hub, 'GET', '/api/v1/nodes/alpha/search?q=%20log%20in%20&archive=all&project=app&repository=example.com%2Fteam%2Fapp&limit=9');
    assert.equal(answer.status, 200);
    const asked = node.of('search.query').at(-1)!;
    assert.deepEqual([asked.text, asked.archive, asked.project, asked.repository, asked.limit], ['log in', 'all', 'app', 'example.com/team/app', 9]);
    assert.deepEqual(answer.json.hits.map((found: SearchHit) => [found.session.session_id, found.named, found.said, found.places]), [
      ['s_named', true, null, 0], ['s_said', false, { kind: 'output', at: 5, text: 'The login page.' }, 2],
    ]);
    assert.equal(answer.json.more, true);
    assert.equal(answer.json.hits[0].session.node, 'alpha');
  });

  it('is the Secretary’s too: in the Boss’s own Leaders, naming those that did not look', async (t) => {
    const model = new ScriptedModel();
    const hub = await startHub({ assistantClient: model });
    t.after(() => hub.stop());
    const finds = (hits: SearchHit[]) => ({
      features: ['session.search'],
      onCommand(c: ControlCommand, fake: FakeNode) {
        if (c.type === 'search.query') fake.send(event({ type: 'search.result', request_id: c.request_id, hits, more: false }));
      },
    });
    const found = (id: string, at: number, more: Partial<SearchHit> = {}) => hit(id, { session: sessionSummary(id, { state: 'settled', last_activity_at: at }), ...more });
    const alpha = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), finds([found('s_named', 1, { named: true, said: null, places: 0 }), found('s_older', 2)]));
    const beta = await connectNode(hub, 'beta', enrol(hub.store, 'beta'), finds([found('s_newer', 3)]));
    const old = await connectNode(hub, 'old', enrol(hub.store, 'old'), { features: ['session.archive'] });
    const theirs = await connectNode(hub, 'theirs', enrol(hub.store, 'theirs', signIn(hub.store, 'other').user.id), finds([found('s_theirs', 4)]));
    enrol(hub.store, 'away');
    t.after(() => Promise.all([alpha, beta, old, theirs].map((node) => node.close())));

    model.script.push(
      () => [toolUse('q1', 'search_tasks', { text: 'login' }), toolUse('q2', 'search_tasks', { text: 'login', node: 'alpha', archived: false }), toolUse('q3', 'search_tasks', { text: 'login', node: 'theirs' })],
      () => says('Found.'),
    );
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'who made the login page?' } });
    await assistantIdle(hub);
    const answers = toolResults(model);
    const all = JSON.parse(answers.get('q1')!) as { tasks: Array<{ node: string; session_id: string; said?: unknown }>; not_searched: Array<{ node: string }> };
    assert.deepEqual(all.tasks.map((task) => `${task.node} ${task.session_id}`), ['alpha s_named', 'beta s_newer', 'alpha s_older']);
    assert.deepEqual(all.tasks[1]!.said, { at: 5, agent: 'The login page.' });
    assert.deepEqual(all.not_searched.map((each) => each.node).sort(), ['away', 'old']);
    assert.match(answers.get('q3')!, /^Error: there is no Node named theirs/);
    assert.equal(theirs.of('search.query').length, 0);
    // Archived tasks count unless they are left out.
    assert.deepEqual(alpha.of('search.query').map((asked) => asked.archive).sort(), ['all', 'unarchived']);
  });

  it('takes no answer it could not show', () => {
    const base = { v: 1, ts: 1, type: 'search.result', request_id: 'r1', more: false };
    assert.equal(isWellFormedEvent({ ...base, hits: [hit('s_1'), hit('s_2', { named: true, said: null, places: 0 })] }), true);
    for (const hits of [null, [{}], [{ ...hit('s_1'), said: 'text' }], [{ ...hit('s_1'), said: { kind: 'tool', at: 1, text: 'x' } }], [{ ...hit('s_1'), places: -1 }], [{ ...hit('s_1'), session: {} }]]) {
      assert.equal(isWellFormedEvent({ ...base, hits }), false, JSON.stringify(hits));
    }
    assert.equal(isWellFormedEvent({ ...base, hits: [], more: undefined }), false);
  });
});
