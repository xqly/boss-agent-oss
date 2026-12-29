import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { EventLog, validateConfig } from '@boss/daemon';
import { NAMES } from '@boss/protocol';
import { activateRuntimeRelease, awaitRuntimeSwitch, pinnedRelease, pruneRuntimeReleases, runtimeDirectory, stageRuntimeRelease, pendingRuntimeRelease } from './runtime-release.js';
import { runService } from './service.js';

it('pins a runnable dependency graph and reuses an unchanged release', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'runtime-release-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = validateConfig({ socketPath: join(home, 'hook.sock'), databasePath: join(home, 'node.db'), connector: { kind: 'none' }, projects: [{ name: 'app', cwd: home }] }, {});
  const { entry, id, pending } = stageRuntimeRelease(config);
  const release = realpathSync(entry);
  assert.equal(pinnedRelease(config, release), id);
  assert.equal(pending, false, 'the first release is installed, with no Runtime to wait for');
  assert.ok(release.startsWith(join(runtimeDirectory(config), 'releases') + '/'));
  assert.match(execFileSync(process.execPath, [entry, 'version'], { encoding: 'utf8', timeout: 15_000 }), /^boss /);
  const require = createRequire(entry);
  assert.ok(realpathSync(require.resolve('@boss/daemon')).startsWith(dirname(dirname(dirname(release))) + '/'));
  assert.ok(existsSync(join(dirname(dirname(dirname(release))), 'i18n', 'locales', 'en.json')));
  assert.deepEqual(stageRuntimeRelease(config), { id, entry, pending: false });
  assert.equal(realpathSync(entry), release);

  // A Desk writes an agent's own hooks from its release when that agent is installed from
  // HQ. A terminal intern goes on calling them after the release has been deleted.
  const env = { ...process.env, BOSS_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude') };
  execFileSync(process.execPath, [entry, 'observe', '--install-hooks', '--agent', 'claude'], { env, timeout: 15_000 });
  const command = JSON.parse(readFileSync(join(home, 'claude', 'settings.json'), 'utf8')).hooks.PermissionRequest[0].hooks[0].command as string;
  assert.ok(command.includes(join(runtimeDirectory(config), 'current', 'packages/hook/dist/main.js')), command);
  execFileSync('/bin/sh', ['-c', command], { env, input: '', timeout: 15_000 });
  assert.ok(existsSync(join(home, 'hook-audit.log')), 'the hook runs by way of current');
  assert.equal(pendingRuntimeRelease(config), null);
  assert.ok(JSON.parse(readFileSync(join(runtimeDirectory(config), 'releases', release.split('/releases/')[1]!.split('/')[0]!, 'release.json'), 'utf8')).id);
});

it('knows the release it runs when the home folder is a link', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-linked-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'real'));
  symlinkSync('real', join(root, 'home'));
  const config = validateConfig({ socketPath: join(root, 'home/hook.sock'), databasePath: join(root, 'home/node.db'), connector: { kind: 'none' }, projects: [] }, {});
  const entry = join(runtimeDirectory(config), 'releases', 'a'.repeat(24), 'main.js');
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, '');
  // Without this it counts as a Desk of the checkout, which no update can reach.
  assert.equal(pinnedRelease(config, realpathSync(entry)), 'a'.repeat(24));
});

it('stages a checkout that still holds what a package removed from the repository built', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'runtime-removed-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = validateConfig({ socketPath: join(home, 'hook.sock'), databasePath: join(home, 'node.db'), connector: { kind: 'none' }, projects: [{ name: 'app', cwd: home }] }, {});
  const root = join(home, 'checkout');
  const file = (path: string, contents = '') => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  };
  file('package.json', '{}');
  file('pnpm-lock.yaml');
  file('packages/cli/package.json', '{}');
  file('packages/cli/dist/main.js');
  // The update's fast-forward deleted the package's tracked files, its manifest
  // among them. Its build output and dependencies are ignored, so they stayed.
  file('packages/removed/dist/index.js');
  file('packages/removed/node_modules/dependency/index.js');

  const { id } = stageRuntimeRelease(config, root);
  const release = join(runtimeDirectory(config), 'releases', id);
  assert.ok(existsSync(join(release, 'packages/cli/dist/main.js')));
  assert.ok(!existsSync(join(release, 'packages/removed')), 'what is no longer a package is not carried into the release');
});

it('first adopts a Node whose recorded Sessions are still working, and keeps a copy of its database', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'runtime-adopt-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = validateConfig({ socketPath: join(home, 'hook.sock'), databasePath: join(home, 'node.db'), connector: { kind: 'none' }, projects: [{ name: 'app', cwd: home }] }, {});
  // The old Node is still running and writing while the release is staged.
  const old = new EventLog(config.databasePath);
  t.after(() => old.close());
  // A stale record, a task the old Node is running, and a terminal it never owned.
  old.insertSession({ id: 's_stale', project: 'app', origin: 'daemon', cwd: home, agentSessionId: 'a1', model: null, state: 'working' });
  old.insertSession({ id: 's_task', project: 'app', origin: 'daemon', cwd: home, agentSessionId: 'a2', model: null, state: 'working' });
  old.insertSession({ id: 's_t1', project: 'app', origin: 'terminal', cwd: home, agentSessionId: 'a3', model: null, state: 'parked' });
  old.insertApproval({ id: 'abc', sessionId: 's_t1', project: 'app', toolName: 'Bash', toolInput: {}, suggestions: [], correlationId: null, toolUseId: null });
  const backup = config.databasePath + '.before-runtime';

  // The Operator's unanswered decision would be abandoned, so that still waits.
  assert.throws(() => stageRuntimeRelease(config), /pending approvals/);
  assert.ok(!existsSync(join(runtimeDirectory(config), 'current')));
  assert.ok(!existsSync(backup));

  old.resolveApproval('abc', 'abandoned', null, 'agent_park_cap');
  const { entry } = stageRuntimeRelease(config);
  assert.ok(realpathSync(entry).startsWith(join(runtimeDirectory(config), 'releases') + '/'));
  assert.equal(statSync(backup).mode & 0o777, 0o600);
  const copy = new EventLog(backup, { readonly: true });
  try {
    assert.deepEqual(copy.listSessions().map((session) => session.state).sort(), ['parked', 'working', 'working']);
  } finally { copy.close(); }

  // Only the first adoption takes the copy: a later one must not replace it.
  old.setSessionState('s_stale', 'settled');
  stageRuntimeRelease(config);
  const kept = new EventLog(backup, { readonly: true });
  try { assert.equal(kept.getSession('s_stale')?.state, 'working'); } finally { kept.close(); }
});

/**
 * A Runtime running one release with another staged for it, on a clock the test
 * moves: `at` says what happens once that many milliseconds have passed.
 */
function stagedForRuntime(t: { after(fn: () => void): void }) {
  const home = mkdtempSync(join(tmpdir(), 'runtime-switch-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = validateConfig({ socketPath: join(home, 'hook.sock'), databasePath: join(home, 'node.db'), connector: { kind: 'none' }, projects: [{ name: 'app', cwd: home }] }, {});
  const base = runtimeDirectory(config);
  const [running, staged, other] = ['a', 'b', 'c'].map((letter) => letter.repeat(24)) as [string, string, string];
  for (const id of [running, staged, other]) {
    mkdirSync(join(base, 'releases', id), { recursive: true });
    writeFileSync(join(base, 'releases', id, 'release.json'), JSON.stringify({ id }));
  }
  symlinkSync(join('releases', running), join(base, 'current'));
  const stage = (id: string) => writeFileSync(join(base, 'pending.json'), JSON.stringify({ id }));
  stage(staged);
  let time = 0;
  const events: Array<{ at: number; run: () => void }> = [];
  const reads: number[] = [];
  let answer: () => { daemonRunning: boolean; runtimeRunning: boolean; runtimePinned: boolean; runtimeRelease?: string } = () => listening(running);
  const options = {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
      for (const event of events.filter((event) => event.at <= time)) {
        events.splice(events.indexOf(event), 1);
        event.run();
      }
    },
    status: async () => { reads.push(time); return answer(); },
  };
  return {
    config, running, staged, other, stage, options, reads,
    at: (ms: number, run: () => void) => { events.push({ at: ms, run }); },
    answers: (next: typeof answer) => { answer = next; },
    time: () => time,
    current: () => readlinkSync(join(base, 'current')),
  };
}
const listening = (runtimeRelease?: string) => ({ daemonRunning: true, runtimeRunning: true, runtimePinned: true, ...(runtimeRelease ? { runtimeRelease } : {}) });
const away = () => ({ daemonRunning: false, runtimeRunning: false, runtimePinned: true });

it('sees an idle Runtime through its switch to the staged release', async (t) => {
  const f = stagedForRuntime(t);
  // The Runtime looks every two seconds. Having taken the release it still answers
  // while it shuts down, is away until its service manager starts it again, and
  // fails a read while it opens the database.
  f.at(1500, () => activateRuntimeRelease(f.config, f.staged));
  f.at(2000, () => f.answers(away));
  f.at(4000, () => f.answers(() => { throw new Error('database is locked'); }));
  f.at(4500, () => f.answers(() => ({ ...away(), runtimeRunning: true, runtimeRelease: f.staged })));
  f.at(5000, () => f.answers(() => listening(f.staged)));
  assert.equal(await awaitRuntimeSwitch(f.config, f.staged, f.options), 'switched');
  assert.equal(f.time(), 5000, 'not while the old Runtime still answered, nor before the Daemon listened');
  assert.deepEqual(f.reads.slice(0, 2), [1500, 1750], 'status is only read once the release is taken');
  assert.equal(f.current(), join('releases', f.staged));
  assert.equal(pendingRuntimeRelease(f.config), null);
});

it('does not take a Runtime from before releases were recorded for the one it waits for', async (t) => {
  const f = stagedForRuntime(t);
  // An older Runtime records no release, and goes on answering while it leaves.
  f.answers(() => listening());
  f.at(250, () => activateRuntimeRelease(f.config, f.staged));
  f.at(3000, () => f.answers(() => listening(f.staged)));
  assert.equal(await awaitRuntimeSwitch(f.config, f.staged, f.options), 'switched');
  assert.equal(f.time(), 3000);
});

it('leaves a Runtime with work on its release, after ten seconds', async (t) => {
  const f = stagedForRuntime(t);
  assert.equal(await awaitRuntimeSwitch(f.config, f.staged, f.options), 'deferred');
  assert.equal(f.time(), 10_000);
  assert.deepEqual(f.reads, [], 'a Runtime that stays is not asked anything');
  assert.equal(f.current(), join('releases', f.running));
  assert.equal(pendingRuntimeRelease(f.config), f.staged, 'the release stays staged for when the work is done');
});

it('still sees through a switch that begins at the last look', async (t) => {
  const f = stagedForRuntime(t);
  f.at(10_000, () => activateRuntimeRelease(f.config, f.staged));
  f.at(12_000, () => f.answers(() => listening(f.staged)));
  assert.equal(await awaitRuntimeSwitch(f.config, f.staged, f.options), 'switched');
  assert.equal(f.time(), 12_000);
});

it('reports a Runtime that took the release and did not come back within thirty seconds', async (t) => {
  const f = stagedForRuntime(t);
  f.at(2000, () => { activateRuntimeRelease(f.config, f.staged); f.answers(away); });
  assert.equal(await awaitRuntimeSwitch(f.config, f.staged, f.options), 'absent');
  assert.equal(f.time(), 32_000);
});

it('stops waiting for a release that another one replaced', async (t) => {
  for (const replace of [
    // A later build was staged over it, or the build already running was staged again.
    (f: ReturnType<typeof stagedForRuntime>) => f.stage(f.other),
    (f: ReturnType<typeof stagedForRuntime>) => rmSync(join(runtimeDirectory(f.config), 'pending.json')),
  ]) {
    const f = stagedForRuntime(t);
    f.at(500, () => replace(f));
    assert.equal(await awaitRuntimeSwitch(f.config, f.staged, f.options), 'superseded');
    assert.equal(f.time(), 500);
    assert.equal(f.current(), join('releases', f.running));
  }
});

it('deletes only the releases a Desk can neither start nor go back to', async (t) => {
  const f = stagedForRuntime(t);
  const releases = join(runtimeDirectory(f.config), 'releases');
  const [before, oldest] = ['d', 'e'].map((letter) => letter.repeat(24)) as [string, string];
  // `other` was staged after the release the Desk ran before this one, and never ran.
  for (const [at, id] of [oldest, before, f.other, f.running, f.staged].entries()) {
    mkdirSync(join(releases, id), { recursive: true });
    writeFileSync(join(releases, id, 'release.json'), JSON.stringify({ id }));
    utimesSync(join(releases, id, 'release.json'), at, at);
  }
  // Left by a deletion that was cut short, and one another process is staging now.
  mkdirSync(join(releases, '.removing-1', 'packages'), { recursive: true });
  mkdirSync(join(releases, '.staging-2'));
  assert.deepEqual((await pruneRuntimeReleases(f.config, f.running, before)).sort(), [f.other, oldest].sort());
  assert.deepEqual(readdirSync(releases).sort(), ['.staging-2', f.running, f.staged, before].sort());

  // Restarted on the same release, the Desk no longer knows which came before it.
  rmSync(join(runtimeDirectory(f.config), 'pending.json'));
  assert.deepEqual(await pruneRuntimeReleases(f.config, f.running, f.running), [before], 'the newest other stays');
});

it('generates separate supervised process groups without stop propagation', () => {
  for (const platform of ['linux', 'darwin'] as const) {
    const node = runService({ platform });
    const runtime = node.additional?.[0];
    assert.ok(runtime);
    assert.notEqual(runtime.path, node.path);
    assert.match(runtime.contents, /desk/);
    if (platform === 'linux') {
      assert.ok(node.path.endsWith(`/${NAMES.units.leader}.service`));
      assert.ok(runtime.path.endsWith(`/${NAMES.units.desk}.service`));
      assert.ok(node.contents.includes(`Wants=network-online.target ${NAMES.units.desk}.service`));
      assert.ok(node.contents.includes(`.local/share/${NAMES.tools}/bin`));
      assert.match(runtime.contents, /KillMode=mixed/);
      assert.doesNotMatch(runtime.contents, /PartOf=|BindsTo=|Requires=/);
    } else {
      assert.ok(runtime.contents.includes(NAMES.labels.desk));
      assert.ok(node.contents.includes(NAMES.labels.leader));
    }
  }
});
