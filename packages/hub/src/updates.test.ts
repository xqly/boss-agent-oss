import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { event } from '@boss/protocol';
import { call, connectNode, enrol, FakeNode, sessionSummary, signIn, startHub, until } from './test-harness.js';
import { generateToken, hashToken } from './tokens.js';
import { HubStore } from './store.js';

const old = 'a'.repeat(40);
const target = 'b'.repeat(40);
const build = { commit: target, dirty: false };

describe('remote Node update API', () => {
  it('persists one job, isolates owners, and only confirms a fresh target build and inventory', async (t) => {
    const store = new HubStore(':memory:');
    let hub = await startHub({ store, build });
    t.after(async () => { await hub.stop(); store.close(); });
    const token = enrol(store, 'alpha');
    const node = await FakeNode.connect(hub.wsBase, token, { features: ['node.update'], build: { commit: old, dirty: false } });
    await until(() => hub.server.registry.updateReady('alpha'));
    const result = await call(hub, 'POST', '/api/v1/nodes/alpha/updates', { body: {} });
    assert.equal(result.status, 202);
    const job = result.json.update;
    assert.equal((await node.next('node.update')).commit, target);
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/updates', { body: {} })).status, 409);
    const stranger = signIn(store, 'stranger');
    assert.equal((await call(hub, 'GET', `/api/v1/nodes/alpha/updates/${job.update_id}`, { token: stranger.token })).status, 404);
    assert.equal((await call(hub, 'PUT', `/node/v1/updates/${job.update_id}`, { body: job })).status, 403);
    const other = enrol(store, 'other');
    assert.equal((await call(hub, 'GET', `/node/v1/updates/${job.update_id}`, { token: other })).status, 404);
    assert.equal((await call(hub, 'PUT', `/node/v1/updates/${job.update_id}`, { token, body: { ...job, stage: 'succeeded', seq: 2 } })).status, 400);
    await call(hub, 'PUT', `/node/v1/updates/${job.update_id}`, { token, body: { update_id: job.update_id, seq: 2, stage: 'restarting', error_key: null } });
    assert.equal(store.nodeUpdate('alpha')?.stage, 'restarting');
    await node.close();
    await hub.stop();
    hub = await startHub({ store, build });
    assert.equal((await call(hub, 'GET', `/api/v1/nodes/alpha/updates/${job.update_id}`)).json.update.stage, 'restarting');
    const wrong = await FakeNode.connect(hub.wsBase, token, { features: ['node.update'], build: { commit: old, dirty: false } });
    await until(() => hub.server.registry.updateReady('alpha'));
    assert.equal(store.nodeUpdate('alpha')?.stage, 'restarting');
    await wrong.close();
    const updated = await FakeNode.connect(hub.wsBase, token, { features: ['node.update'], build, answerInventory: false });
    const query = await updated.next('inventory.query');
    assert.equal(store.nodeUpdate('alpha')?.stage, 'restarting');
    updated.send(event({ type: 'inventory.result', request_id: query.request_id, sessions: [], approvals: [] }));
    await until(() => store.nodeUpdate('alpha')?.stage === 'succeeded');
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/updates', { body: {} })).json.already_current, true);
    await updated.close();
  });

  it('refuses old, busy, offline Nodes and unknown/dirty Hub builds', async (t) => {
    const hub = await startHub({ build }); t.after(() => hub.stop());
    const token = enrol(hub.store, 'alpha');
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/updates', { body: {} })).status, 503);
    const oldNode = await FakeNode.connect(hub.wsBase, token);
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/updates', { body: {} })).json.error.code, 'update_unsupported');
    await oldNode.close();
    const busy = await FakeNode.connect(hub.wsBase, token, { features: ['node.update'], inventory: { sessions: [sessionSummary('work', { state: 'working' })], approvals: [] } });
    const refused = await call(hub, 'POST', '/api/v1/nodes/alpha/updates', { body: {} });
    assert.equal(refused.json.error.code, 'node_busy');
    assert.equal(hub.store.nodeUpdate('alpha'), null);
    await busy.close();
    for (const identity of [undefined, { commit: target, dirty: true }]) {
      const unknown = await startHub({ build: identity });
      const unknownToken = enrol(unknown.store, 'alpha');
      const peer = await FakeNode.connect(unknown.wsBase, unknownToken, { features: ['node.update'] });
      assert.equal((await call(unknown, 'POST', '/api/v1/nodes/alpha/updates', { body: {} })).json.error.code, 'unknown_build');
      await peer.close(); await unknown.stop();
    }
  });

  it('exports the running commit even after HEAD moves, and revokes old credentials', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'update-source-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '--quiet');
    git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(root, 'version'), 'running'); git('add', '.'); git('commit', '--quiet', '-m', 'running');
    const commit = git('rev-parse', 'HEAD');
    writeFileSync(join(root, 'version'), 'not running'); git('commit', '--quiet', '-am', 'future');
    const hub = await startHub({ build: { commit, dirty: false }, sourceRepository: root }); t.after(() => hub.stop());
    const token = enrol(hub.store, 'alpha');
    const peer = await FakeNode.connect(hub.wsBase, token, { features: ['node.update'] });
    const result = await call(hub, 'POST', '/api/v1/nodes/alpha/updates', { body: {} });
    assert.equal(result.status, 202);
    const id = result.json.update.update_id;
    const response = await fetch(`${hub.base}/node/v1/updates/${id}/source.bundle`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    mkdirSync(join(root, '.tmp'), { recursive: true });
    const bundle = join(root, '.tmp/download.bundle'); writeFileSync(bundle, Buffer.from(await response.arrayBuffer()));
    assert.equal(git('bundle', 'list-heads', bundle).split(' ')[0], commit);
    assert.match(git('bundle', 'list-heads', bundle), / HEAD$/);
    hub.store.rotateNodeToken('alpha', hashToken(generateToken('node')));
    assert.equal((await call(hub, 'GET', `/node/v1/updates/${id}`, { token })).status, 401);
    await peer.close();
    hub.store.removeNode('alpha'); enrol(hub.store, 'alpha');
    assert.equal(hub.store.nodeUpdate('alpha'), null);
  });

  it('ends an unconfirmed update as failed once its Leader is back on another build, so the next one can start', async (t) => {
    const store = new HubStore(':memory:');
    const hub = await startHub({ store, build });
    t.after(async () => { await hub.stop(); store.close(); });
    const token = enrol(store, 'alpha');
    store.beginNodeUpdate({ update_id: randomUUID(), node: 'alpha', target_commit: target, created_at: 1, updated_at: 1, stage: 'unconfirmed', seq: 3, error_key: null });
    const node = await connectNode(hub, 'alpha', token, { features: ['node.update'], build: { commit: old, dirty: false } });
    t.after(() => node.close());
    await until(() => store.nodeUpdate('alpha')?.stage === 'failed', 'the stranded update to end');
    assert.equal(store.nodeUpdate('alpha')?.error_key, 'nodeUpdate.otherBuild');
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/updates', { body: {} })).status, 202);
  });

  it('keeps delayed progress from regressing or completing a job and reconciles uncertainty', () => {
    const store = new HubStore(':memory:');
    const owner = signIn(store, 'operator'); enrol(store, 'alpha', owner.user.id);
    const update_id = randomUUID();
    store.beginNodeUpdate({ update_id, node: 'alpha', target_commit: target, created_at: 1, updated_at: 1, stage: 'checking', seq: 5, error_key: null });
    store.progressNodeUpdate('alpha', { update_id, stage: 'installing', seq: 6, error_key: null });
    assert.equal(store.nodeUpdate('alpha')?.stage, 'checking');
    store.progressNodeUpdate('alpha', { update_id, stage: 'succeeded', seq: 7, error_key: null });
    assert.equal(store.nodeUpdate('alpha')?.stage, 'checking');
    store.progressNodeUpdate('alpha', { update_id, stage: 'failed', seq: 8, error_key: 'nodeUpdate.busy' });
    store.progressNodeUpdate('alpha', { update_id, stage: 'restarting', seq: 9, error_key: null });
    assert.equal(store.nodeUpdate('alpha')?.stage, 'failed');
    store.close();
  });
});
