import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { event } from '@boss/protocol';
import { call, connectNode, enrol, sessionSummary, signIn, startHub } from './test-harness.js';

describe('Client API: side chats', () => {
  // An older Node would take `session.create` without `side_of`'s meaning: it would start
  // an ordinary task with the question and none of the conversation it is about.
  it('never asks a Node that cannot fork one, and keeps another User out', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const node = await connectNode(hub, 'old', enrol(hub.store, 'old'), { inventory: { sessions: [sessionSummary('s_task', { agent: 'claude', agent_session_id: 'a1' })] } });
    t.after(() => node.close());
    const other = signIn(hub.store, 'other');
    const path = '/api/v1/nodes/old/sessions/s_task/side';
    assert.equal((await call(hub, 'POST', path, { token: other.token, body: { prompt: 'Why?' } })).status, 404);
    const refused = await call(hub, 'POST', path, { body: { prompt: 'Why?' } });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error.key, 'notice.sideChatUnsupported');
    assert.equal(node.of('session.create').length, 0);
  });

  it('forks the named task on its Node with the question, and refuses a side chat of a side chat', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
      features: ['session.side', 'session.options'],
      inventory: { sessions: [
        sessionSummary('s_task', { agent: 'claude', agent_session_id: 'a1' }),
        sessionSummary('s_side', { agent: 'claude', agent_session_id: 'a2', side_of: 's_task' }),
      ] },
      onCommand(c, fake) {
        if (c.type !== 'session.create') return;
        fake.send(event({ type: 'session.created', session_id: c.session_id, project: 'app', origin: 'daemon', cwd: '/srv/app',
          agent_session_id: null, observed: false, agent: 'claude', side_of: c.side_of, state: 'working' }));
      },
    });
    t.after(() => node.close());
    const created = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_task/side', { body: { prompt: 'Why a parser?', model: 'sonnet' } });
    assert.equal(created.status, 201);
    assert.equal(created.json.side_of, 's_task');
    const [sent] = node.of('session.create');
    assert.equal(sent?.side_of, 's_task');
    assert.equal(sent?.session_id, created.json.session_id);
    assert.equal(sent?.prompt, 'Why a parser?');
    assert.equal(sent?.model, 'sonnet');
    assert.equal(sent?.project, null);
    // The Hub lists it with its task, never as a task the counts include.
    const listed = await call(hub, 'GET', '/api/v1/sessions');
    assert.equal(listed.json.sessions.find((session: { session_id: string }) => session.session_id === created.json.session_id)?.side_of, 's_task');
    const nodes = await call(hub, 'GET', '/api/v1/nodes');
    assert.equal(nodes.json.nodes.find((entry: { name: string }) => entry.name === 'alpha').sessions.total, 1);
    const nested = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_side/side', { body: { prompt: 'And?' } });
    assert.equal(nested.status, 409);
    assert.equal(nested.json.error.key, 'notice.sideChatNested');
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_task/side', { body: { prompt: '  ' } })).status, 400);
    assert.equal(node.of('session.create').length, 1);
  });
});
