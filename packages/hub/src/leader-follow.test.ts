import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AUTO_UPDATE_NOTICE, event } from '@boss/protocol';
import type { BuildInfo, ControlEvent } from '@boss/protocol';
import { call, connectNode, enrol, signIn, startHub, until } from './test-harness.js';
import type { TestHub } from './test-harness.js';
import type { HubSelfUpdate, HubUpdateCheck } from './self-update.js';
import { hashToken } from './tokens.js';

/** A checkout where a, b and c follow one another, and `elsewhere` branches off a. */
function history(): { root: string; a: string; b: string; c: string; elsewhere: string } {
  const root = mkdtempSync(join(tmpdir(), 'follow-history-'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--quiet');
  git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  const commit = (text: string) => {
    writeFileSync(join(root, 'version'), text);
    git('add', '.'); git('commit', '--quiet', '-m', text);
    return git('rev-parse', 'HEAD');
  };
  const a = commit('a'); const b = commit('b'); const c = commit('c');
  git('checkout', '--quiet', '-b', 'side', a);
  return { root, a, b, c, elsewhere: commit('elsewhere') };
}

const clean = (commit: string): BuildInfo => ({ commit, dirty: false });

/** HQ's own update, as far as following it goes: whether one runs, and which Leader shares its checkout. */
function selfUpdate(state: { active: boolean; shared: string | null; target?: string }): HubSelfUpdate {
  return {
    get active() { return state.active; },
    status: async () => ({ build: { commit: null, dirty: true }, supported: true, reason_key: null, update: null }),
    check: async (): Promise<HubUpdateCheck> => ({
      build: { commit: null, dirty: true }, branch: 'main', target: { commit: state.target ?? '', subject: '' }, behind: 1, commits: [],
      current: false, shared_node: false, checked_at: Date.now(),
    }),
    start: async () => { throw new Error('this fixture starts nothing'); },
    sharedLeaderToken: () => state.shared,
  };
}

/** The automatic update notices each User's feed carries, as they arrive. */
function notices(hub: TestHub): Array<{ owner: string; node: string; event: Extract<ControlEvent, { type: 'notice' }> }> {
  const seen: Array<{ owner: string; node: string; event: Extract<ControlEvent, { type: 'notice' }> }> = [];
  hub.server.feed.subscribe((frame, owner) => {
    if (frame.t === 'event' && frame.event.type === 'notice' && frame.event.key === AUTO_UPDATE_NOTICE) seen.push({ owner, node: frame.node, event: frame.event });
  });
  return seen;
}

const updates = (node: { commands: Array<{ type: string }> }) => node.commands.filter((c) => c.type === 'node.update').length;

describe('Leaders that follow HQ\'s updates', () => {
  it('brings each following User\'s Leaders behind HQ to its build once, and no one else\'s', async (t) => {
    const { root, a, b } = history();
    const hub = await startHub({ build: clean(b), sourceRepository: root });
    t.after(() => hub.stop());
    const seen = notices(hub);
    hub.store.setAutoUpdate(hub.user.id, true, a);
    const stranger = signIn(hub.store, 'stranger');
    const behind = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['node.update'], build: clean(a) });
    const current = await connectNode(hub, 'beta', enrol(hub.store, 'beta'), { features: ['node.update'], build: clean(b) });
    const theirs = await connectNode(hub, 'gamma', enrol(hub.store, 'gamma', stranger.user.id), { features: ['node.update'], build: clean(a) });

    await hub.server.follow.tick();
    const update = await behind.next('node.update');
    assert.equal(update.commit, b);
    assert.equal(hub.store.nodeUpdate('alpha')?.auto, true);
    assert.deepEqual([updates(current), updates(theirs)], [0, 0]);

    // It fails: its owner hears of it once, and this build is never tried on it again.
    behind.send(event({ type: 'node.update.status', update_id: update.update_id, stage: 'failed', seq: 1, error_key: 'nodeUpdate.dirty' }));
    await until(() => hub.store.nodeUpdate('alpha')?.stage === 'failed', 'the failed update');
    await hub.server.follow.tick();
    await hub.server.follow.tick();
    assert.equal(updates(behind), 1);
    assert.deepEqual(seen.map((notice) => [notice.owner, notice.node, notice.event.params?.commit]), [[hub.user.id, 'alpha', b.slice(0, 12)]]);
  });

  it('waits for a build after the one it was switched on at, for HQ\'s own update, and for the Leader sharing HQ\'s checkout', async (t) => {
    const { root, a, b } = history();
    const updating = { active: false, shared: null as string | null };
    const hub = await startHub({ build: clean(b), sourceRepository: root, selfUpdate: selfUpdate(updating) });
    t.after(() => hub.stop());
    const alpha = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['node.update'], build: clean(a) });
    const homeToken = enrol(hub.store, 'home');
    let home = await connectNode(hub, 'home', homeToken, { features: ['node.update'], build: clean(a) });

    hub.store.setAutoUpdate(hub.user.id, true, b);
    await hub.server.follow.tick();
    hub.store.setAutoUpdate(hub.user.id, false, null);
    hub.store.setAutoUpdate(hub.user.id, true, a);
    updating.active = true;
    await hub.server.follow.tick();
    updating.active = false;
    updating.shared = hashToken(homeToken);
    await hub.server.follow.tick();
    assert.deepEqual([updates(alpha), updates(home)], [0, 0]);

    // Once the Leader on HQ's checkout runs the build, the others follow; it is never sent an update itself.
    await home.close();
    home = await connectNode(hub, 'home', homeToken, { features: ['node.update'], build: clean(b) });
    await hub.server.follow.tick();
    assert.equal((await alpha.next('node.update')).commit, b);
    assert.equal(updates(home), 0);
  });

  it('leaves Leaders ahead of HQ or on other history alone, says when one cannot update, and updates one that comes back', async (t) => {
    const { root, a, b, c, elsewhere } = history();
    const hub = await startHub({ build: clean(b), sourceRepository: root });
    t.after(() => hub.stop());
    const seen = notices(hub);
    hub.store.setAutoUpdate(hub.user.id, true, a);
    const ahead = await connectNode(hub, 'ahead', enrol(hub.store, 'ahead'), { features: ['node.update'], build: clean(c) });
    const other = await connectNode(hub, 'other', enrol(hub.store, 'other'), { features: ['node.update'], build: clean(elsewhere) });
    const old = await connectNode(hub, 'old', enrol(hub.store, 'old'), { build: clean(a) });
    const awayToken = enrol(hub.store, 'away');

    await hub.server.follow.tick();
    await hub.server.follow.tick();
    assert.deepEqual([updates(ahead), updates(other), updates(old)], [0, 0, 0]);
    assert.deepEqual(seen.map((notice) => notice.node), ['old']);

    const away = await connectNode(hub, 'away', awayToken, { features: ['node.update'], build: clean(a) });
    await hub.server.follow.tick();
    assert.equal((await away.next('node.update')).commit, b);
  });
});

describe('Client API: Leader updates after HQ\'s', () => {
  it('keeps each User\'s switch on HQ, refuses the Admin, and names who an HQ update brings along', async (t) => {
    const { root, a, b, c } = history();
    const hub = await startHub({ build: clean(b), sourceRepository: root, selfUpdate: selfUpdate({ active: false, shared: null, target: c }) });
    t.after(() => hub.stop());
    assert.deepEqual((await call(hub, 'GET', '/api/v1/settings')).json, { auto_update_leaders: false, agent_updates: 'remind' });
    assert.deepEqual((await call(hub, 'PUT', '/api/v1/settings', { body: { auto_update_leaders: true } })).json, { auto_update_leaders: true, agent_updates: 'remind' });
    assert.equal(hub.store.user(hub.user.id)?.auto_update_since, b);
    assert.equal((await call(hub, 'PUT', '/api/v1/settings', { body: { auto_update_leaders: 'yes' } })).status, 400);
    const admin = signIn(hub.store, 'boss', 'admin');
    assert.equal((await call(hub, 'GET', '/api/v1/settings', { token: admin.token })).json.error.code, 'users_only');

    // The check names the Leaders behind its target, the User's own only; the Admin learns how many.
    enrol(hub.store, 'alpha'); hub.store.saveNodeBuild('alpha', clean(a));
    enrol(hub.store, 'beta'); hub.store.saveNodeBuild('beta', clean(c));
    const stranger = signIn(hub.store, 'stranger');
    enrol(hub.store, 'gamma', stranger.user.id); hub.store.saveNodeBuild('gamma', clean(a));
    hub.store.setUpdatePermission(hub.user.id, true);
    assert.deepEqual((await call(hub, 'POST', '/api/v1/hub/update/check', { body: {} })).json.check.follow, { count: 1, nodes: ['alpha'] });
    assert.deepEqual((await call(hub, 'POST', '/api/v1/hub/update/check', { body: {}, token: admin.token })).json.check.follow, { count: 1 });

    assert.deepEqual((await call(hub, 'PUT', '/api/v1/settings', { body: { auto_update_leaders: false } })).json, { auto_update_leaders: false, agent_updates: 'remind' });
    assert.deepEqual((await call(hub, 'POST', '/api/v1/hub/update/check', { body: {} })).json.check.follow, { count: 0, nodes: [] });
  });
});
