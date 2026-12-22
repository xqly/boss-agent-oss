import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AGENT_AUTO_UPDATE_NOTICE, event, silentLogger } from '@boss/protocol';
import type { AgentState, AgentsState, ControlCommand, ControlEvent, NodeReport } from '@boss/protocol';
import { AgentFollow } from './agent-follow.js';
import { call, connectNode, enrol, signIn, startHub, until } from './test-harness.js';
import type { FakeNode } from './test-harness.js';

/**
 * A Leader's agents through HQ (ADR-0050). What is guarded: an older Leader is told to
 * update and is sent nothing; a variable's value goes to the Leader and nowhere else —
 * not HQ's queue of commands, its log of the request or its answer; and HQ updates an
 * agent itself only for a User who chose Automatic, once per release, after an intern
 * on it is idle, and says once when it failed.
 */

const agent = (kind: string, fields: Partial<AgentState> = {}): AgentState => ({
  kind, source: 'boss', path: `/fake/${kind}`, version: '2.1.321', available: true, error: null, enabled: true,
  minimum: '2.1.321', below_minimum: false, latest: null, updatable: true, update_blocked: null, boss_copy: true,
  command: null, env: [], download_bytes: null, job: null, ...fields,
});
const state = (agents: AgentState[]): AgentsState => ({ default: 'auto', default_kind: 'claude', agents, checked_at: Date.now() });

/** A Leader that answers each agents command with `answer`'s state. */
function answering(answer: (c: Extract<ControlCommand, { type: 'agents.query' | 'agents.change' }>) => { state: AgentsState | null; error?: { key: string; params: Record<string, string> } | null }) {
  return (c: ControlCommand, node: FakeNode) => {
    if (c.type !== 'agents.query' && c.type !== 'agents.change') return;
    const reply = answer(c);
    node.send(event({ type: 'agents.result', request_id: c.request_id, state: reply.state, error: reply.error ?? null }));
  };
}

const report = (agents: NodeReport['agents']): NodeReport => ({
  host: { hostname: 'node-a', platform: 'linux', release: '6', arch: 'arm64', uptime_s: 1, os_name: null },
  daemon: { version: 'fake', started_at: 0, runtime: 'node' }, agents, resources: { load: null, cpus: 1, memory: null, disk: null },
} as unknown as NodeReport);

describe('a Leader\'s agents through HQ', () => {
  it('tells an older Leader to update and sends it nothing', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['node.query'] });
    const read = await call(hub, 'GET', '/api/v1/nodes/alpha/agents');
    assert.equal(read.status, 409);
    assert.equal((read.json as { error: { code: string } }).error.code, 'agents_unsupported');
    const change = await call(hub, 'POST', '/api/v1/nodes/alpha/agents', { body: { action: 'install', kind: 'codex' } });
    assert.equal(change.status, 409);
    assert.deepEqual(node.commands.filter((c) => c.type.startsWith('agents.')), []);
  });

  it('passes a variable\'s value to the Leader alone, keeping none of it on HQ', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const secret = 'sk-ant-fixture-secret';
    const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
      features: ['agents.manage', 'durable.execution'],
      onCommand: answering(() => ({ state: state([agent('claude', { env: ['ANTHROPIC_AUTH_TOKEN'] })]) })),
    });
    const lines: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => { lines.push(String(chunk)); return (write as (...args: unknown[]) => boolean)(chunk, ...rest); }) as typeof process.stdout.write;
    let answer;
    try {
      answer = await call(hub, 'POST', '/api/v1/nodes/alpha/agents', { body: { action: 'env', kind: 'claude', set: { ANTHROPIC_AUTH_TOKEN: secret }, unset: [] } });
    } finally {
      process.stdout.write = write;
    }
    assert.equal(answer.status, 200);
    const sent = node.of('agents.change')[0];
    assert.deepEqual(sent?.change, { action: 'env', kind: 'claude', set: { ANTHROPIC_AUTH_TOKEN: secret }, unset: [] });
    assert.doesNotMatch(answer.text, new RegExp(secret));
    assert.doesNotMatch(JSON.stringify(hub.store.pendingCommands('alpha', hub.user.id)), new RegExp(secret));
    assert.doesNotMatch(lines.join(''), new RegExp(secret));
    // A malformed change is refused here and never reaches the Leader.
    const bad = await call(hub, 'POST', '/api/v1/nodes/alpha/agents', { body: { action: 'env', kind: 'claude', set: { 'NOT A NAME': 'x' }, unset: [] } });
    assert.equal(bad.status, 400);
    assert.equal(node.of('agents.change').length, 1);
  });
});

describe('agents HQ keeps updated', () => {
  it('updates an agent only for a User who chose Automatic, once per release, and says once that it failed', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const notices: Array<{ owner: string; node: string; event: Extract<ControlEvent, { type: 'notice' }> }> = [];
    hub.server.feed.subscribe((frame, owner) => {
      if (frame.t === 'event' && frame.event.type === 'notice' && frame.event.key === AGENT_AUTO_UPDATE_NOTICE) notices.push({ owner, node: frame.node, event: frame.event });
    });
    const stranger = signIn(hub.store, 'stranger');
    hub.store.setAgentUpdates(hub.user.id, 'auto');
    let busy = true;
    const failing = (c: Extract<ControlCommand, { type: 'agents.query' | 'agents.change' }>) => {
      if (c.type === 'agents.change' && busy) return { state: state([agent('claude')]), error: { key: 'agentJob.inUse', params: { agent: 'Claude Code' } } };
      if (c.type === 'agents.change') return { state: state([agent('claude', { job: { id: 'j1', action: 'update', stage: 'downloading', done_bytes: 0, total_bytes: null, version: '2.1.354', error: null, started_at: 0, finished_at: null, automatic: true } })]) };
      return { state: state([agent('claude', { job: { id: 'j1', action: 'update', stage: 'failed', done_bytes: 0, total_bytes: null, version: '2.1.354', error: { key: 'agentJob.download', params: { agent: 'Claude Code', host: 'downloads.example.test' } }, started_at: 0, finished_at: 1, automatic: true } })]) };
    };
    const stale = report([{ kind: 'claude', bin: '/fake/claude', available: true, version: '2.1.321 (Claude Code)', error: null, checked_at: 0, source: 'boss', latest: '2.1.354', job: null, updatable: true }]);
    const mine = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['agents.manage', 'node.query'], report: stale, onCommand: answering(failing) });
    const theirs = await connectNode(hub, 'beta', enrol(hub.store, 'beta', stranger.user.id), { features: ['agents.manage', 'node.query'], report: stale, onCommand: answering(failing) });
    await until(() => !!hub.store.nodeStatus('alpha')?.report && !!hub.store.nodeStatus('beta')?.report, 'both reports');
    const follow = new AgentFollow({ store: hub.store, registry: hub.server.registry, feed: hub.server.feed, logger: silentLogger, watchEveryMs: 10 });

    // An intern is at work on it: asked again at the next pass.
    await follow.tick();
    assert.equal(mine.of('agents.change').length, 1);
    assert.equal(mine.of('agents.change')[0]?.automatic, true);
    busy = false;
    await follow.tick();
    assert.equal(mine.of('agents.change').length, 2);
    await until(() => notices.length === 1, 'the failure notice');
    assert.equal(notices[0]!.owner, hub.user.id);
    assert.equal(notices[0]!.event.params?.agent, 'Claude Code');
    // One release is tried once; a User on Reminder is never updated.
    await follow.tick();
    assert.equal(mine.of('agents.change').length, 2);
    assert.equal(theirs.of('agents.change').length, 0);
    assert.equal(notices.length, 1);
  });
});
