import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HUB_UPDATE_ERRORS, HubUpdateError } from '@boss/hub';
import { HubUpdater, type HubUpdaterOptions, type LocalNodeDeployment, type LocalNodeStatus } from './hub-update.js';

interface WorkerModule {
  HUB_UPDATE_ERRORS: string[];
  hubUpdateError: (error: unknown, stage: string) => string;
  checkHubUpdate: (options: Record<string, unknown>) => Promise<Record<string, any>>;
  runHubUpdate: (jobPath: string, deps?: Record<string, unknown>) => Promise<void>;
}
const worker = await import(new URL('../../../scripts/hub-update.mjs', import.meta.url).href) as WorkerModule;
const english = JSON.parse(readFileSync(new URL('../../i18n/locales/en.json', import.meta.url), 'utf8')) as { hubUpdate: Record<string, string> };

const old = 'a'.repeat(40);
const target = 'b'.repeat(40);
const between = 'c'.repeat(40);
const mode = (path: string) => statSync(path).mode & 0o777;
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const localNode: LocalNodeDeployment = { config_path: '/home/op/node.json', home: '/home/op/.boss', socket_path: '/home/op/runtime.sock',
  token_hash: 'd'.repeat(64), source: 'local-source', interpreter: '/usr/bin/node', definition: 'e'.repeat(64), pid: 3333,
  runtime_build: { commit: old, dirty: false }, busy: false };
const localCheck = (extra: Record<string, unknown> = {}) => ({ ok: true, target: { commit: target, subject: 'target' }, behind: 1, branch: 'main', shared_node: true, local_node: localNode, ...extra });

/** A Hub process with a fake service manager and check. Nothing real is started. */
function hubUpdater(overrides: Partial<HubUpdaterOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'boss-hq-update-'));
  const stateDir = join(dir, 'home', 'updates', 'hub');
  const root = join(dir, 'checkout');
  mkdirSync(root);
  let clock = 1_000_000;
  let mainPid = 4242;
  let workerState = 'active';
  const calls: Array<{ command: string; args: string[] }> = [];
  const logs: Array<{ level: string; message: string }> = [];
  const log = (level: string) => (message: string) => { logs.push({ level, message }); };
  const options: HubUpdaterOptions = {
    stateDir, root, platform: 'linux', uid: 501, pid: 4242, build: { commit: old, dirty: false },
    // HQ's home is `~/.boss`.
    env: { HOME: '/home/op', BOSS_HOME: '/home/op/.boss', PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: '/run/user/501', BOSS_FEISHU_APP_SECRET: 'never-copied' },
    now: () => clock,
    logger: { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') } as unknown as HubUpdaterOptions['logger'],
    run: async (command, args) => {
      calls.push({ command, args });
      if (command === 'systemctl' && args.includes('--property=MainPID')) return `${mainPid}\n`;
      if (command === 'systemctl' && args.includes('--property=ActiveState')) {
        if (workerState === 'unknown') throw new Error('no user bus');
        return `${workerState}\n`;
      }
      if (command === 'systemd-run') return '';
      if (command === 'launchctl' && args[0] === 'print' && args[1]?.endsWith('/dev.boss.hq')) return `state = running\n\tpid = ${mainPid}\n`;
      if (command === 'launchctl' && args[0] === 'print') {
        if (workerState === 'active') return 'state = running\n';
        throw Object.assign(new Error('not loaded'), { code: 113 });
      }
      if (command === 'launchctl') return '';
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    },
    check: async () => ({
      ok: true, target: { commit: target, subject: 'the newest' }, behind: 2, branch: 'main', shared_node: false,
      commits: [{ commit: target, subject: 'the newest' }, { commit: between, subject: 'before it' }],
    }),
    ...overrides,
  };
  return {
    dir, stateDir, root, calls, logs, options,
    hub: new HubUpdater(options),
    /** The same files, read by a Hub process started later. */
    restarted: (more: Partial<HubUpdaterOptions> = {}) => new HubUpdater({ ...options, pid: 5151, ...more }),
    tick: (ms: number) => { clock += ms; },
    setMainPid: (pid: number) => { mainPid = pid; },
    setWorker: (state: string) => { workerState = state; },
    /** What the worker would write as it goes. */
    workerWrites: (id: string, stage: string, extra: Record<string, unknown> = {}) => {
      writeFileSync(join(stateDir, id, 'state.json'), JSON.stringify({ version: 1, update_id: id, stage, seq: 5, error_key: null, pid: 777, heartbeat_at: clock, updated_at: clock, ...extra }));
    },
  };
}

const refusal = (key: string) => (error: unknown) => error instanceof HubUpdateError && error.key === key;

describe('the Hub updating itself', () => {
  it('includes a shared Node and can catch it up when the Hub is already current', async () => {
    const status: LocalNodeStatus = { build: { commit: old, dirty: false }, runtime_build: { commit: old, dirty: false }, ready: true, connected_at: 1 };
    const fixtureState = hubUpdater({ build: { commit: target, dirty: false }, check: async () => localCheck(), localNode: () => status });
    const check = await fixtureState.hub.check();
    assert.equal(check.current, false);
    assert.equal(check.shared_node, true);
    assert.equal(check.local_node?.build.commit, old);
    assert.ok(!JSON.stringify(check).includes(localNode.token_hash));
    assert.ok(!JSON.stringify(check).includes(localNode.config_path));
    const started = await fixtureState.hub.start(target, 'admin');
    assert.ok('update' in started);
    assert.equal(started.update.includes_node, true);
    const spec = read(join(fixtureState.stateDir, started.update.update_id, 'job.json'));
    assert.equal(spec.version, 2);
    assert.deepEqual(spec.local_node, localNode);

    const current = hubUpdater({ build: { commit: target, dirty: false },
      check: async () => localCheck({ local_node: { ...localNode, runtime_build: { commit: target, dirty: false } } }),
      localNode: () => ({ ...status, build: { commit: target, dirty: false } }),
    });
    assert.equal((await current.hub.check()).current, true);
    assert.deepEqual(await current.hub.start(target, 'admin'), { already_current: true });
  });

  it('refuses unidentifiable and disconnected local Nodes without launching a worker', async () => {
    for (const scenario of ['unknown', 'offline']) {
      const fixtureState = hubUpdater({ check: async () => localCheck(),
        localNode: () => scenario === 'unknown' ? null : { build: { commit: old, dirty: false }, runtime_build: null, ready: false, connected_at: 1 },
      });
      await assert.rejects(fixtureState.hub.check(), refusal('hubUpdate.nodeUnavailable'));
      assert.ok(!fixtureState.calls.some(({ command }) => command === 'systemd-run'));
    }
  });

  it('offers the combined update while the local Desk has interns at work', async () => {
    const fixtureState = hubUpdater({ check: async () => localCheck({ local_node: { ...localNode, busy: true } }),
      localNode: () => ({ build: { commit: old, dirty: false }, runtime_build: { commit: old, dirty: false }, ready: true, connected_at: 1 }) });
    assert.equal((await fixtureState.hub.check()).current, false);
    const started = await fixtureState.hub.start(target, 'admin');
    assert.ok('update' in started);
    assert.equal(started.update.includes_node, true);
  });

  it('settles the combined update on a fresh Leader at the target, though its Desk is still on the old release', async () => {
    const status: LocalNodeStatus = { build: { commit: old, dirty: false }, runtime_build: { commit: old, dirty: false }, ready: true, connected_at: 1 };
    const fixtureState = hubUpdater({ check: async () => localCheck(), localNode: () => status });
    await fixtureState.hub.check();
    const started = await fixtureState.hub.start(target, 'admin');
    assert.ok('update' in started);
    const id = started.update.update_id;
    fixtureState.workerWrites(id, 'verifying');
    fixtureState.tick(1_000);
    const restarted = fixtureState.restarted({ build: { commit: target, dirty: false } });
    await restarted.startup();
    fixtureState.tick(6_000);
    assert.equal((await restarted.status()).update?.stage, 'verifying');
    status.build = { commit: target, dirty: false };
    status.connected_at = 1_001_000;
    status.ready = false;
    assert.equal((await restarted.status()).update?.stage, 'verifying');
    status.ready = true;
    assert.equal((await restarted.status()).update?.stage, 'succeeded');
    assert.equal(status.runtime_build?.commit, old);
    assert.equal(read(join(fixtureState.stateDir, id, 'started.json')).node_verified, true);
  });

  it('retains Hub-only semantics for old shared-checkout jobs', async () => {
    const fixtureState = hubUpdater();
    await fixtureState.hub.check();
    const started = await fixtureState.hub.start(target, 'admin');
    assert.ok('update' in started);
    const active = join(fixtureState.stateDir, 'active.json');
    writeFileSync(active, JSON.stringify({ ...read(active), version: 1, shared_node: true }));
    fixtureState.workerWrites(started.update.update_id, 'verifying');
    fixtureState.tick(1_000);
    const restarted = fixtureState.restarted({ build: { commit: target, dirty: false } });
    await restarted.startup();
    fixtureState.tick(6_000);
    const update = (await restarted.status()).update;
    assert.equal(update?.stage, 'succeeded');
    assert.equal(update?.includes_node, false);
  });

  it('starts only one worker when two authorized accounts confirm at once', async () => {
    const f = hubUpdater();
    await f.hub.check();
    const first = f.hub.start(target, 'ann');
    await assert.rejects(f.hub.start(target, 'bob'), refusal('hubUpdate.running'));
    const started = await first;
    assert.ok('update' in started);
    assert.equal(started.update.requested_by, 'ann');
    assert.equal(f.calls.filter(({ command }) => command === 'systemd-run').length, 1);
  });

  it('updates only as the installed service, on Linux or macOS', async () => {
    const f = hubUpdater();
    f.setMainPid(9999);
    assert.deepEqual(await f.hub.status(), { build: { commit: old, dirty: false }, supported: false, reason_key: 'hubUpdate.notService', update: null });
    await assert.rejects(f.hub.check(), refusal('hubUpdate.notService'));
    const windows = hubUpdater({ platform: 'win32' });
    assert.equal((await windows.hub.status()).reason_key, 'hubUpdate.unsupported');
    assert.ok(!f.calls.some(({ command }) => command === 'systemd-run'));
  });

  it('checks, then starts exactly that commit in a service-manager job of its own, with private files and no credentials', async () => {
    const f = hubUpdater();
    const check = await f.hub.check();
    assert.equal(check.target.commit, target);
    assert.equal(check.behind, 2);
    assert.equal(check.current, false);
    assert.equal(check.shared_node, false);
    assert.deepEqual(check.commits.map(({ subject }) => subject), ['the newest', 'before it']);
    await assert.rejects(f.hub.start(between, 'admin'), refusal('hubUpdate.targetMoved'));
    const started = await f.hub.start(target, 'admin');
    assert.ok('update' in started);
    const { update } = started;
    assert.deepEqual([update.stage, update.from_commit, update.target_commit, update.requested_by, update.shared_node], ['preparing', old, target, 'admin', false]);
    const job = join(f.stateDir, update.update_id, 'job.json');
    const launch = f.calls.find(({ command }) => command === 'systemd-run');
    assert.deepEqual(launch?.args, [
      '--user', '--collect', `--unit=boss-hq-update-${update.update_id}`, '--service-type=exec', '--property=RuntimeMaxSec=1800',
      '--', process.execPath, join(f.root, 'scripts/hub-update.mjs'), job,
    ]);
    assert.equal(mode(join(f.stateDir, update.update_id)), 0o700);
    for (const file of ['job.json', 'state.json']) assert.equal(mode(join(f.stateDir, update.update_id, file)), 0o600);
    const spec = read(job);
    assert.equal(spec.hub_pid, 4242);
    assert.ok(spec.env.PATH.startsWith('/home/op/.local/share/boss-tools/bin:'), 'updates find prepared dependencies first');
    assert.ok(spec.env.PATH.split(':').includes('/home/op/.local/bin'), 'retain user-installed package managers');
    assert.ok(spec.env.PATH.split(':').includes('/usr/bin'));
    assert.equal(spec.env.BOSS_FEISHU_APP_SECRET, undefined);
    assert.ok(!readFileSync(job, 'utf8').includes('never-copied'));
    assert.equal(f.hub.active, true);
    await assert.rejects(f.hub.start(target, 'admin'), refusal('hubUpdate.running'));
    await assert.rejects(f.hub.check(), refusal('hubUpdate.running'));
    assert.equal(f.calls.filter(({ command }) => command === 'systemd-run').length, 1);
    assert.ok(f.logs.some(({ message }) => message === 'Hub update started'));
  });

  it('answers a Hub already on the target, a stale check and a Node still updating without starting anything', async () => {
    const current = hubUpdater({ build: { commit: target, dirty: false } });
    assert.equal((await current.hub.check()).current, true);
    assert.deepEqual(await current.hub.start(target, 'admin'), { already_current: true });
    const stale = hubUpdater();
    await stale.hub.check();
    stale.tick(15 * 60_000 + 1);
    await assert.rejects(stale.hub.start(target, 'admin'), refusal('hubUpdate.targetMoved'));
    const busy = hubUpdater({ nodeUpdating: () => true });
    await busy.hub.check();
    await assert.rejects(busy.hub.start(target, 'admin'), refusal('hubUpdate.nodeUpdating'));
    for (const f of [current, stale, busy]) assert.ok(!f.calls.some(({ command }) => command === 'systemd-run'));
  });

  it('passes on a check’s refusal and refuses an answer it cannot read', async () => {
    await assert.rejects(hubUpdater({ check: async () => ({ ok: false, error_key: 'hubUpdate.dirty' }) }).hub.check(), refusal('hubUpdate.dirty'));
    await assert.rejects(hubUpdater({ check: async () => ({ ok: false, error_key: 'rm -rf' }) }).hub.check(), refusal('hubUpdate.failed'));
    await assert.rejects(hubUpdater({ check: async () => ({ ok: true, target: { commit: 'HEAD' }, behind: 1, commits: [] }) }).hub.check(), refusal('hubUpdate.failed'));
  });

  it('counts a restarted Hub on the target build as success only once it has stayed up', async () => {
    const f = hubUpdater();
    await f.hub.check();
    const started = await f.hub.start(target, 'admin');
    assert.ok('update' in started);
    const id = started.update.update_id;
    f.workerWrites(id, 'restarting');
    f.tick(1_000);
    const restarted = f.restarted({ build: { commit: target, dirty: false } });
    await restarted.startup();
    const evidence = read(join(f.stateDir, id, 'started.json'));
    assert.deepEqual([evidence.update_id, evidence.pid, evidence.build], [id, 5151, { commit: target, dirty: false }]);
    assert.equal((await restarted.status()).update?.stage, 'restarting', 'a crash loop also starts once');
    f.tick(5_000);
    assert.equal((await restarted.status()).update?.stage, 'succeeded');
    assert.equal(restarted.active, false);
    assert.ok(f.logs.some(({ message }) => message === 'Hub update reached its target'));
  });

  it('settles a job whose worker died: interrupted before the restart, releasing only its own lock', async () => {
    const f = hubUpdater();
    await f.hub.check();
    const started = await f.hub.start(target, 'admin');
    assert.ok('update' in started);
    const id = started.update.update_id;
    f.workerWrites(id, 'installing');
    const lock = join(f.root, '.tmp/update-services.lock');
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'pid'), '777\n');
    writeFileSync(join(lock, 'update_id'), id);
    f.tick(31_000);
    f.setWorker('unknown');
    assert.equal((await f.hub.status()).update?.stage, 'installing', 'an unknown worker is never presumed dead');
    f.setWorker('inactive');
    const settled = (await f.hub.status()).update;
    assert.deepEqual([settled?.stage, settled?.error_key], ['failed', 'hubUpdate.interrupted']);
    assert.ok(!existsSync(lock));
    assert.equal(f.hub.active, false);

    const other = hubUpdater();
    await other.hub.check();
    const second = await other.hub.start(target, 'admin');
    assert.ok('update' in second);
    other.workerWrites(second.update.update_id, 'checking');
    const foreign = join(other.root, '.tmp/update-services.lock');
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, 'pid'), '12345\n');
    other.tick(31_000);
    other.setWorker('inactive');
    assert.equal((await other.hub.status()).update?.error_key, 'hubUpdate.interrupted');
    assert.equal(readFileSync(join(foreign, 'pid'), 'utf8'), '12345\n', 'another updater’s lock stays');
  });

  it('tells a Hub that never restarted from one that restarted on another build', async () => {
    const f = hubUpdater();
    await f.hub.check();
    const started = await f.hub.start(target, 'admin');
    assert.ok('update' in started);
    const id = started.update.update_id;
    f.workerWrites(id, 'restarting');
    f.tick(31_000);
    f.setWorker('inactive');
    const same = (await f.hub.status()).update;
    assert.deepEqual([same?.stage, same?.error_key], ['failed', 'hubUpdate.restartFailed']);

    const g = hubUpdater();
    await g.hub.check();
    const second = await g.hub.start(target, 'admin');
    assert.ok('update' in second);
    g.workerWrites(second.update.update_id, 'verifying');
    g.tick(1_000);
    const restarted = g.restarted({ build: { commit: old, dirty: false } });
    g.setWorker('inactive');
    await restarted.startup();
    g.tick(31_000);
    const wrong = (await restarted.status()).update;
    assert.deepEqual([wrong?.stage, wrong?.error_key], ['failed', 'hubUpdate.wrongBuild']);
    assert.ok(g.logs.some(({ level, message }) => level === 'warn' && message === 'the Hub restarted on another build than its update made'));
  });

  it('records a worker that could not start', async () => {
    const f = hubUpdater();
    f.options.run = async (command, args) => {
      if (command === 'systemd-run') throw new Error('Failed to start transient service unit');
      if (args.includes('--property=MainPID')) return '4242\n';
      return 'inactive\n';
    };
    const hub = new HubUpdater(f.options);
    await hub.check();
    await assert.rejects(hub.start(target, 'admin'), (error: unknown) => error instanceof HubUpdateError && error.key === 'hubUpdate.failed'
      && (error.extra.update as { stage: string }).stage === 'failed');
    assert.equal((await hub.status()).update?.stage, 'failed');
    assert.equal(hub.active, false);
  });

  it('runs the worker as a launchd job on macOS and boots it out once finished', async () => {
    const f = hubUpdater({ platform: 'darwin' });
    await f.hub.check();
    const started = await f.hub.start(target, 'admin');
    assert.ok('update' in started);
    const id = started.update.update_id;
    const plist = join(f.stateDir, id, 'worker.plist');
    assert.deepEqual(f.calls.find(({ args }) => args[0] === 'bootstrap')?.args, ['bootstrap', 'gui/501', plist]);
    assert.equal(mode(plist), 0o600);
    const contents = readFileSync(plist, 'utf8');
    assert.ok(contents.includes(`<string>boss-hq-update-${id}</string>`));
    assert.ok(contents.includes(`<string>${join(f.root, 'scripts/hub-update.mjs')}</string>`));
    assert.ok(read(join(f.stateDir, id, 'job.json')).env.PATH.split(':').includes('/opt/homebrew/bin'));
    f.workerWrites(id, 'failed', { error_key: 'hubUpdate.buildFailed' });
    f.setWorker('inactive');
    await f.hub.status();
    await f.hub.status();
    assert.equal(f.calls.filter(({ args }) => args[0] === 'bootout').length, 1);
  });
});

describe('the Hub update worker', () => {
  function job(extra: Record<string, unknown> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'boss-hq-worker-'));
    const id = '7d1f7c1e-0a4b-4c1e-9f7a-2b5d8e1c3a90';
    const path = join(dir, 'job.json');
    writeFileSync(path, JSON.stringify({
      version: 1, update_id: id, commit: target, from_commit: old, root: '/srv/boss', hub_pid: 4242, requested_by: 'admin',
      shared_node: false, created_at: 1, env: { PATH: '/home/op/.local/bin:/usr/bin', HOME: '/home/op' }, ...extra,
    }));
    const state = () => read(join(dir, 'state.json'));
    const started = (build: { commit: string; dirty: boolean }, pid = 5151) => {
      writeFileSync(join(dir, 'started.json'), JSON.stringify({ version: 1, update_id: id, pid, build, started_at: 2 }));
    };
    return { dir, id, path, state, started };
  }
  const quick = { settleMs: 0, pollMs: 2, verifyTimeoutMs: 200, heartbeatMs: 60_000 };

  it('updates both services without reserving the Desk, on success and on failure', async () => {
    for (const failure of [false, true]) {
      const fixtureState = job({ version: 2, shared_node: true, local_node: localNode });
      let looks = 0;
      await worker.runHubUpdate(fixtureState.path, { ...quick, localNode: async () => { looks++; return { ...localNode, busy: true }; }, servicePid: async () => 5151,
        update: async (options: Record<string, any>) => {
          assert.equal(options.hubOnly, false);
          assert.equal(options.node.config_path, localNode.config_path);
          await options.guard();
          if (failure) throw new Error('install failed');
          await options.beforeRestart();
          await options.stage('restarting');
          fixtureState.started({ commit: target, dirty: false });
          const path = join(fixtureState.dir, 'started.json');
          writeFileSync(path, JSON.stringify({ ...read(path), node_verified: true }));
        },
      });
      assert.equal(fixtureState.state().stage, failure ? 'failed' : 'succeeded');
      assert.equal(looks, failure ? 1 : 2, 'the shared Leader is looked at, never reserved');
    }
  });

  it('refuses a changed service before changing the checkout', async () => {
    const fixtureState = job({ version: 2, shared_node: true, local_node: localNode });
    let updates = 0;
    await worker.runHubUpdate(fixtureState.path, { ...quick, localNode: async () => ({ ...localNode, pid: 999 }), update: async () => { updates++; } });
    assert.equal(updates, 0);
    assert.equal(fixtureState.state().error_key, 'hubUpdate.nodeUnavailable');
  });

  it('restarts both services while the Desk is still on its old release, but calls a returned HQ alone unconfirmed', async () => {
    const fixtureState = job({ version: 2, shared_node: true, local_node: localNode });
    let restarted = false;
    await worker.runHubUpdate(fixtureState.path, { ...quick, localNode: async () => localNode, servicePid: async () => 5151,
      update: async (options: Record<string, any>) => {
        await options.beforeRestart();
        restarted = true;
        await options.stage('restarting');
        fixtureState.started({ commit: target, dirty: false });
      },
    });
    assert.equal(restarted, true);
    assert.deepEqual([fixtureState.state().stage, fixtureState.state().error_key], ['unconfirmed', 'hubUpdate.nodeUnconfirmed']);
  });
  it('refuses a Node added after confirmation and malformed combined scopes', async () => {
    const fixtureState = job({ version: 2 });
    let updates = 0;
    await worker.runHubUpdate(fixtureState.path, { ...quick, localNode: async () => localNode, update: async () => { updates++; } });
    assert.equal(updates, 0);
    assert.equal(fixtureState.state().error_key, 'hubUpdate.nodeUnavailable');
    await assert.rejects(worker.runHubUpdate(job({ version: 2, shared_node: true }).path), /invalid local update scope/);
  });

  it('waits for a Desk that is away while it switches before restarting, and fails once it stays away', async () => {
    for (const away of [2, Infinity]) {
      const fixtureState = job({ version: 2, shared_node: true, local_node: localNode });
      let looks = 0, restarted = false;
      await worker.runHubUpdate(fixtureState.path, { ...quick, nodeWaitMs: 100, servicePid: async () => 5151,
        localNode: async () => {
          looks++;
          if (looks > 1 && looks <= 1 + away) throw Object.assign(new Error('switching'), { key: 'hubUpdate.nodeUnavailable' });
          return localNode;
        },
        update: async (options: Record<string, any>) => {
          await options.beforeRestart();
          restarted = true;
          await options.stage('restarting');
          fixtureState.started({ commit: target, dirty: false });
          const path = join(fixtureState.dir, 'started.json');
          writeFileSync(path, JSON.stringify({ ...read(path), node_verified: true }));
        },
      });
      assert.equal(restarted, away !== Infinity);
      assert.deepEqual([fixtureState.state().stage, fixtureState.state().error_key], away === Infinity ? ['failed', 'hubUpdate.nodeUnavailable'] : ['succeeded', null]);
    }
  });
  it('runs the Hub-only update for the job’s commit, then waits for the restarted Hub to stay up', async () => {
    const f = job();
    writeFileSync(join(f.dir, 'started.json'), 'from an earlier restart');
    let received: Record<string, any> = {};
    const seen: string[] = [];
    await worker.runHubUpdate(f.path, {
      ...quick,
      servicePid: async () => 5151,
      update: async (options: Record<string, any>) => {
        received = options;
        seen.push(f.state().stage);
        for (const stage of ['installing', 'checking']) {
          await options.stage(stage);
          seen.push(f.state().stage);
        }
        await options.beforeRestart();
        assert.ok(!existsSync(join(f.dir, 'started.json')), 'an earlier restart’s evidence is not this one’s');
        await options.stage('restarting');
        seen.push(f.state().stage);
        f.started({ commit: target, dirty: false });
      },
    });
    assert.deepEqual(seen, ['downloading', 'installing', 'checking', 'restarting']);
    assert.deepEqual([received.hubOnly, received.targetCommit, received.updateId, received.root], [true, target, f.id, '/srv/boss']);
    assert.deepEqual([received.env.CI, received.env.GIT_TERMINAL_PROMPT, received.env.PATH], ['true', '0', '/home/op/.local/bin:/usr/bin']);
    const state = f.state();
    assert.deepEqual([state.stage, state.error_key, state.update_id], ['succeeded', null, f.id]);
    assert.equal(mode(join(f.dir, 'state.json')), 0o600);
  });

  it('reports another build, a Hub that never stayed up and a restart that failed', async () => {
    const wrong = job();
    await worker.runHubUpdate(wrong.path, { ...quick, servicePid: async () => 5151, update: async (options: Record<string, any>) => {
      await options.stage('restarting');
      wrong.started({ commit: old, dirty: false });
    } });
    assert.deepEqual([wrong.state().stage, wrong.state().error_key], ['failed', 'hubUpdate.wrongBuild']);

    // A crash loop: each new process says it started, none is still the service's a moment later.
    const looping = job();
    let pid = 6000;
    await worker.runHubUpdate(looping.path, { ...quick, servicePid: async () => ++pid, update: async (options: Record<string, any>) => {
      await options.stage('restarting');
      looping.started({ commit: target, dirty: false }, 5151);
    } });
    assert.deepEqual([looping.state().stage, looping.state().error_key], ['unconfirmed', null]);

    const failed = job();
    await worker.runHubUpdate(failed.path, { ...quick, servicePid: async () => null, update: async (options: Record<string, any>) => {
      await options.stage('restarting');
      throw new Error('Command failed: systemctl --user restart boss-hq');
    } });
    assert.deepEqual([failed.state().stage, failed.state().error_key], ['failed', 'hubUpdate.restartFailed']);

    const recovered = job();
    await worker.runHubUpdate(recovered.path, { ...quick, servicePid: async () => 5151, update: async (options: Record<string, any>) => {
      await options.stage('restarting');
      recovered.started({ commit: target, dirty: false });
      throw new Error('is-active raced the start');
    } });
    assert.equal(recovered.state().stage, 'succeeded', 'a restart error is not the last word when the Hub came back');
  });

  it('reports why it stopped before the restart, as catalog keys only', async () => {
    const cases: Array<[string, unknown, string]> = [
      ['downloading', Object.assign(new Error('x'), { key: 'serviceUpdate.dirty' }), 'hubUpdate.dirty'],
      ['downloading', Object.assign(new Error('x'), { key: 'serviceRestart.commandFailed', params: { command: 'git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main' } }), 'hubUpdate.fetchFailed'],
      ['downloading', Object.assign(new Error('x'), { key: 'hubUpdate.targetMoved' }), 'hubUpdate.targetMoved'],
      ['installing', new Error('Command failed: pnpm install'), 'hubUpdate.installFailed'],
      ['checking', new Error('Command failed: pnpm build'), 'hubUpdate.buildFailed'],
    ];
    for (const [stage, error, key] of cases) {
      const f = job();
      await worker.runHubUpdate(f.path, { ...quick, update: async (options: Record<string, any>) => {
        if (stage !== 'downloading') await options.stage(stage);
        throw error;
      } });
      assert.deepEqual([f.state().stage, f.state().error_key], ['failed', key]);
      const log = readFileSync(join(f.dir, 'worker.log'), 'utf8');
      assert.ok(log.includes(`"error_key":"${key}"`));
    }
    await assert.rejects(worker.runHubUpdate(job({ commit: 'HEAD' }).path), /invalid update job/);
  });

  it('maps every key it can report, and the Hub knows and translates each', () => {
    assert.deepEqual([...worker.HUB_UPDATE_ERRORS], [...HUB_UPDATE_ERRORS]);
    for (const name of HUB_UPDATE_ERRORS) assert.equal(typeof english.hubUpdate[name], 'string', `hubUpdate.${name} needs a message`);
    const keyed = (key: string, params?: unknown) => Object.assign(new Error(key), { key, params });
    assert.equal(worker.hubUpdateError(keyed('serviceUpdate.locked'), 'preparing'), 'hubUpdate.locked');
    assert.equal(worker.hubUpdateError(keyed('serviceUpdate.noServices'), 'preparing'), 'hubUpdate.notService');
    assert.equal(worker.hubUpdateError(keyed('serviceUpdate.revisionChanged'), 'checking'), 'hubUpdate.changed');
    assert.equal(worker.hubUpdateError(keyed('serviceRestart.commandFailed', { command: 'git switch main' }), 'downloading'), 'hubUpdate.failed');
    assert.equal(worker.hubUpdateError(keyed('hubUpdate.nonsense'), 'restarting'), 'hubUpdate.restartFailed');
  });
});

describe('checking what a Hub update would deploy', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

  /** A real origin two commits ahead of a deployment whose Hub and Node run from it. */
  function deployment({ pnpm = true, sharedNode = true } = {}) {
    const parent = mkdtempSync(join(tmpdir(), 'boss-hq-check-'));
    const origin = join(parent, 'origin.git');
    const source = join(parent, 'source');
    const root = join(parent, 'deployment');
    mkdirSync(source);
    git(parent, 'init', '--bare', origin);
    git(source, 'init', '--initial-branch=main');
    git(source, 'config', 'user.name', 'Check test');
    git(source, 'config', 'user.email', 'check-test@example.invalid');
    writeFileSync(join(source, '.gitignore'), '.tmp/\n**/dist/\nnode_modules/\n');
    writeFileSync(join(source, 'version.txt'), 'deployed\n');
    git(source, 'add', '.');
    git(source, 'commit', '-m', 'deployed');
    git(source, 'remote', 'add', 'origin', origin);
    git(source, 'push', '-u', 'origin', 'main');
    git(parent, 'clone', '--branch', 'main', origin, root);
    git(root, 'config', 'user.name', 'Check test');
    git(root, 'config', 'user.email', 'check-test@example.invalid');
    const deployed = git(root, 'rev-parse', 'HEAD');
    for (const subject of ['fix the first thing', 'merge <b>bold</b> words']) {
      writeFileSync(join(source, 'version.txt'), `${subject}\n`);
      git(source, 'commit', '-am', subject);
    }
    git(source, 'push', 'origin', 'main');
    const latest = git(source, 'rev-parse', 'HEAD');
    const cli = join(root, 'packages/cli/dist/main.js');
    const options = {
      root, platform: 'linux', uid: 501, env: { ...process.env },
      localNode: async () => sharedNode ? localNode : null,
      capture: (command: string, args: string[], commandOptions: { cwd: string }) => {
        if (command === 'git') return git(commandOptions.cwd, ...args);
        if (command === 'pnpm') {
          if (!pnpm) throw new Error('spawnSync pnpm ENOENT');
          return '9.15.9\n';
        }
        if (command === 'systemctl') {
          const unit = args.at(-1);
          const runs = unit === 'boss-hq' || sharedNode;
          return `LoadState=loaded\nExecStart={ path=/usr/bin/node ; argv[]=/usr/bin/node ${runs ? cli : '/elsewhere/packages/cli/dist/main.js'} ${unit === 'boss-hq' ? 'hub start' : 'start'} ; ignore_errors=no ; }\n`;
        }
        throw new Error(`unexpected ${command}`);
      },
    };
    return { root, origin, deployed, latest, options };
  }

  it('lists what origin/main adds to the running build, without touching the checkout', async () => {
    const f = deployment();
    const result = await worker.checkHubUpdate({ ...f.options, build: f.deployed });
    assert.equal(result.target.commit, f.latest);
    assert.equal(result.target.subject, 'merge <b>bold</b> words');
    assert.equal(result.behind, 2);
    assert.deepEqual(result.commits.map(({ subject }: { subject: string }) => subject), ['merge <b>bold</b> words', 'fix the first thing']);
    assert.deepEqual([result.branch, result.shared_node], ['main', true]);
    assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.deployed, 'a check never moves the checkout');
    assert.ok(!existsSync(join(f.root, '.tmp')), 'nor takes a lock');
    // A build without an identity counts from HEAD.
    assert.equal((await worker.checkHubUpdate({ ...f.options, build: null })).behind, 2);
    assert.equal((await worker.checkHubUpdate({ ...deployment({ sharedNode: false }).options, build: null })).shared_node, false);
  });

  it('refuses a missing package manager, an unreachable origin and a diverged main', async () => {
    const keyOf = (error: unknown) => worker.hubUpdateError(error, 'preparing');
    const noPnpm = deployment({ pnpm: false });
    await assert.rejects(worker.checkHubUpdate({ ...noPnpm.options, build: noPnpm.deployed }), (error) => keyOf(error) === 'hubUpdate.pnpmMissing');
    const offline = deployment();
    git(offline.root, 'remote', 'set-url', 'origin', join(offline.root, 'missing.git'));
    await assert.rejects(worker.checkHubUpdate({ ...offline.options, build: offline.deployed }), (error) => keyOf(error) === 'hubUpdate.fetchFailed');
    const diverged = deployment();
    writeFileSync(join(diverged.root, 'local.txt'), 'local only\n');
    git(diverged.root, 'add', '.');
    git(diverged.root, 'commit', '-m', 'local only');
    await assert.rejects(worker.checkHubUpdate({ ...diverged.options, build: diverged.deployed }), (error) => keyOf(error) === 'hubUpdate.diverged');
    const dirty = deployment();
    writeFileSync(join(dirty.root, 'version.txt'), 'edited\n');
    await assert.rejects(worker.checkHubUpdate({ ...dirty.options, build: dirty.deployed }), (error) => keyOf(error) === 'hubUpdate.dirty');
  });
});
