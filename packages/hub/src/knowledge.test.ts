import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { event } from '@boss/protocol';
import type { ControlCommand, ProjectSummary } from '@boss/protocol';
import { KNOWLEDGE_PROMPT } from './knowledge.js';
import { HubStore } from './store.js';
import { call, connectNode, enrol, sessionSummary, signIn, startHub, until } from './test-harness.js';
import type { FakeNode, TestHub } from './test-harness.js';

/**
 * Project knowledge against a real Hub and fake Nodes (ADR-0033). What is guarded: the
 * task runs only in its agent's read-only Mode, its answer is the one kept, a User sees
 * only their own, and an answer that came while the Hub was down is still read back.
 */

const PROJECTS: ProjectSummary[] = [
  { name: 'web', cwd: '/work/web', description: null, agent: 'claude', repository: 'github.com/x/web' },
  { name: 'api', cwd: '/work/api', description: null, agent: 'codex' },
  { name: 'odd', cwd: '/work/odd', description: null, agent: 'other' },
];
const MODES = { claude: ['acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'], codex: ['read-only', 'auto', 'full-access'] };
const ANSWER = 'Purpose: the web front end.\nBelongs here: page work.';

interface NodeScript {
  creates: Extract<ControlCommand, { type: 'session.create' }>[];
  /** History answers, by Session id. */
  history: Map<string, { entries: unknown[]; state?: string }>;
}

function nodeOptions(script: NodeScript) {
  return {
    features: ['durable.execution'],
    onCommand: (c: ControlCommand, node: FakeNode) => {
      if (c.type === 'projects.query') node.send(event({ type: 'projects.result', request_id: c.request_id, projects: PROJECTS, agents: ['claude', 'codex'], modes: MODES }));
      if (c.type === 'session.create') {
        script.creates.push(c);
        node.send(event({ type: 'session.created', session_id: c.session_id, project: c.project ?? 'web', origin: 'daemon', cwd: '/work/web', agent_session_id: null, observed: false }));
      }
      if (c.type === 'history.query') {
        const known = script.history.get(c.session_id);
        node.send(event({
          type: 'history.result', request_id: c.request_id, session_id: c.session_id,
          session: known ? sessionSummary(c.session_id, { project: 'web', state: (known.state ?? 'settled') as never }) : null,
          entries: (known?.entries ?? []) as never, truncated: false,
        }));
      }
    },
  };
}

const completed = (sessionId: string, resultId: string) => event({
  type: 'turn.completed', session_id: sessionId, turn_id: 't1', result_id: resultId, is_error: false, interrupted: false, result: 'cut short', duration_ms: 1, cost_usd: null,
});

describe('Project knowledge', () => {
  let hub: TestHub;
  after(() => hub?.stop());

  it('runs only in the agent\'s read-only Mode, refuses a second run, and keeps the whole answer, read', async () => {
    hub = await startHub();
    const script: NodeScript = { creates: [], history: new Map() };
    const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), nodeOptions(script));

    const started = await call(hub, 'POST', '/api/v1/nodes/alpha/projects/web/knowledge');
    assert.equal(started.status, 202, started.text);
    assert.equal(started.json.knowledge.state, 'running');
    assert.equal(started.json.knowledge.scope, 'github.com/x/web');
    const create = script.creates[0]!;
    assert.equal(create.agent, 'claude');
    assert.equal(create.mode, 'dontAsk');
    assert.equal(create.prompt, KNOWLEDGE_PROMPT);
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/projects/web/knowledge')).status, 409);

    const codex = await call(hub, 'POST', '/api/v1/nodes/alpha/projects/api/knowledge');
    assert.equal(codex.status, 202);
    assert.equal(script.creates[1]!.mode, 'read-only');
    assert.equal(codex.json.knowledge.scope, 'alpha/api');
    // An agent with no read-only Mode is never started in another.
    const odd = await call(hub, 'POST', '/api/v1/nodes/alpha/projects/odd/knowledge');
    assert.equal(odd.status, 409);
    assert.equal(odd.json.error.code, 'knowledge_unsupported');
    assert.equal(script.creates.length, 2);

    // The Turn completes; its output, whole, is the answer kept.
    script.history.set(create.session_id, { entries: [{ kind: 'prompt', at: 1, turn_id: 't1', text: KNOWLEDGE_PROMPT }, { kind: 'output', at: 2, turn_id: 't1', text: ANSWER }] });
    node.send(completed(create.session_id, '41'));
    await until(() => hub.store.knowledge(hub.user.id, 'github.com/x/web')?.state === 'ready', 'the answer to be kept');
    assert.equal(hub.store.knowledge(hub.user.id, 'github.com/x/web')!.text, ANSWER);
    assert.equal(hub.store.hasReadResult('alpha', create.session_id, '41'), true);
    const overview = await call(hub, 'GET', '/api/v1/projects');
    const group = (overview.json.groups as any[]).find((g) => g.repository === 'github.com/x/web');
    assert.equal(group.knowledge.text, ANSWER);

    // The Operator's edit wins over an answer still on its way.
    const edited = await call(hub, 'PUT', '/api/v1/nodes/alpha/projects/api/knowledge', { body: { text: 'Mine.' } });
    assert.equal(edited.json.knowledge.state, 'ready');
    const late = script.creates[1]!;
    script.history.set(late.session_id, { entries: [{ kind: 'output', at: 2, turn_id: 't1', text: 'late answer' }] });
    node.send(completed(late.session_id, '42'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(hub.store.knowledge(hub.user.id, 'alpha/api')!.text, 'Mine.');

    // Another User with the same Repository has their own, and sees none of this one's.
    const bob = signIn(hub.store, 'bob');
    const bobScript: NodeScript = { creates: [], history: new Map() };
    await connectNode(hub, 'bravo', enrol(hub.store, 'bravo', bob.user.id), nodeOptions(bobScript));
    const theirs = await call(hub, 'GET', '/api/v1/projects', { token: bob.token });
    assert.ok((theirs.json.groups as any[]).every((g) => g.knowledge === null));
    assert.equal((await call(hub, 'PUT', '/api/v1/nodes/alpha/projects/web/knowledge', { token: bob.token, body: { text: 'x' } })).status, 404);
    await hub.stop();
  });

  it('reads back an answer that came while the Hub was down', async () => {
    const store = new HubStore(':memory:');
    try {
      const script: NodeScript = { creates: [], history: new Map() };
      hub = await startHub({ store });
      const token = enrol(store, 'alpha');
      let node = await connectNode(hub, 'alpha', token, nodeOptions(script));
      assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/projects/web/knowledge')).status, 202);
      const sessionId = script.creates[0]!.session_id;
      await node.close();
      await hub.stop();

      // The task answered meanwhile; a new Hub learns it when the Node comes back.
      script.history.set(sessionId, { entries: [{ kind: 'output', at: 2, turn_id: 't1', text: ANSWER }, { kind: 'turn_end', at: 3, turn_id: 't1', outcome: 'completed', duration_ms: 1, cost_usd: null }] });
      hub = await startHub({ store });
      node = await connectNode(hub, 'alpha', token, nodeOptions(script));
      await until(() => store.knowledge(hub.user.id, 'github.com/x/web')?.state === 'ready', 'the answer to be read back');
      assert.equal(store.knowledge(hub.user.id, 'github.com/x/web')!.text, ANSWER);
      await node.close();
      await hub.stop();
    } finally {
      store.close();
    }
  });
});
