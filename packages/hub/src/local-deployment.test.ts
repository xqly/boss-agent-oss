import assert from 'node:assert/strict';
import { it } from 'node:test';
import { event, type NodeReport } from '@boss/protocol';
import { enrol, FakeNode, startHub, until } from './test-harness.js';
import { hashToken } from './tokens.js';

it('identifies the local Node by credential and execution source, and verifies only this connection’s report', async (test) => {
  const hub = await startHub();
  test.after(() => hub.stop());
  const token = enrol(hub.store, 'local');
  const source = 'local-source';
  const build = { commit: 'a'.repeat(40), dirty: false };
  const report: NodeReport = { sampled_at: 1, host: { hostname: 'same-name', platform: 'linux', release: 'test', arch: 'arm64', uptime_s: 1 },
    daemon: { version: 'test', started_at: 1, runtime: 'test' }, agents: [], resources: { cpus: 1, load: null, memory: null, disk: null },
    execution: { source, build, pinned: true },
  };
  const registry = hub.server.registry;
  const first = await FakeNode.connect(hub.wsBase, token, { build, executionSource: source, features: ['node.query'], report });
  test.after(() => first.close());
  await until(() => registry.localDeployment(hashToken(token), source)?.runtime_build?.commit === build.commit);
  assert.equal(registry.localDeployment('wrong-token', source), null);
  assert.equal(registry.localDeployment(hashToken(token), 'another-source'), null);
  await first.close();
  assert.equal(registry.localDeployment(hashToken(token), source), null);
  const next = await FakeNode.connect(hub.wsBase, token, { build, executionSource: source, features: ['node.query'], answerInventory: false });
  test.after(() => next.close());
  assert.equal(registry.localDeployment(hashToken(token), source)?.ready, false);
  assert.equal(registry.localDeployment(hashToken(token), source)?.runtime_build, null);
  const inventory = await next.next('inventory.query');
  next.send(event({ type: 'inventory.result', request_id: inventory.request_id, sessions: [], approvals: [] }));
  await until(() => registry.localDeployment(hashToken(token), source)?.ready === true);
  assert.equal(registry.localDeployment(hashToken(token), source)?.runtime_build, null);
  const query = await next.next('node.query');
  next.send(event({ type: 'node.result', request_id: query.request_id, report }));
  await until(() => registry.localDeployment(hashToken(token), source)?.runtime_build?.commit === build.commit);
});
