import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { english, type BossTranslator } from '@boss/i18n';

interface CommandOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

interface UpdateOptions {
  root?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  source?: { commit: string; bundle: string };
  hubOnly?: boolean;
  node?: { interpreter: string; config_path: string; home: string; user_home?: string };
  targetCommit?: string;
  updateId?: string;
  preflightOnly?: boolean;
  stage?: (stage: string) => Promise<void>;
  beforeRestart?: () => Promise<void>;
  capture?: (command: string, args: string[], options: CommandOptions) => string;
  run?: (command: string, args: string[], options: CommandOptions) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  i18n?: Pick<BossTranslator, 't'>;
  log?: (message: string) => void;
}

const script = new URL('../../../scripts/update.mjs', import.meta.url);
const { updateServices, serviceInterpreter } = await import(script.href) as {
  updateServices: (options?: UpdateOptions) => Promise<{ commit: string; services: string[] }>;
  serviceInterpreter: (definition: string, cli: string, platform: NodeJS.Platform) => string | null;
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', [
  '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args,
], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/**
 * A real local origin and an out-of-date deployment prove that the updater fetches
 * main, rather than building the checked-out feature branch or a stale tracking
 * ref. Service-manager and package-manager calls never leave this fixture.
 */
function fixture(installed: string[] = ['hub', 'node']) {
  const parent = mkdtempSync(join(tmpdir(), 'boss-update-'));
  const origin = join(parent, 'origin.git');
  const source = join(parent, 'source');
  const root = join(parent, 'deployment');
  mkdirSync(source);
  git(parent, 'init', '--bare', origin);
  git(source, 'init', '--initial-branch=main');
  git(source, 'config', 'user.name', 'Update test');
  git(source, 'config', 'user.email', 'update-test@example.invalid');
  writeFileSync(join(source, '.gitignore'), '.tmp/\n**/dist/\nnode_modules/\n');
  writeFileSync(join(source, 'version.txt'), 'old main\n');
  git(source, 'add', '.');
  git(source, 'commit', '-m', 'initial main');
  git(source, 'remote', 'add', 'origin', origin);
  git(source, 'push', '-u', 'origin', 'main');
  git(parent, 'clone', '--branch', 'main', origin, root);
  git(root, 'config', 'user.name', 'Update test');
  git(root, 'config', 'user.email', 'update-test@example.invalid');
  const before = git(root, 'rev-parse', 'HEAD');
  writeFileSync(join(source, 'version.txt'), 'latest main\n');
  git(source, 'commit', '-am', 'advance main after deployment was cloned');
  git(source, 'push', 'origin', 'main');
  const latest = git(source, 'rev-parse', 'HEAD');
  const cli = join(root, 'packages/cli/dist/main.js');
  const makeBuild = () => {
    mkdirSync(join(root, 'packages/cli/dist'), { recursive: true });
    writeFileSync(cli, '// service status is intercepted by the fixture\n');
  };
  makeBuild();
  const calls: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  let pending: unknown[] = [];
  let entry = cli;
  // Most fixtures are already on the independent Runtime. A legacy one has a
  // single Node service until the updater installs the Runtime and restarts.
  let legacy = false;
  let adopted = false;
  let runtimeStarts = true;
  let statusFailures = 0;
  // An idle pinned Runtime switches to a staged release by exiting for its service
  // manager to start it again; this many status reads fall in the gap.
  let switchReads = 0;
  let switching = 0;
  let sessions: unknown[] = [];
  let unit = 'start';
  let properties = 'Environment=NODE_ENV=production PATH=/home/op/.local/bin:/usr/bin\nDropInPaths=\n';
  let onBuild = () => {};
  let failingStage = '';
  const options: UpdateOptions = {
    root,
    platform: 'linux',
    uid: 123,
    i18n: english,
    log: () => {},
    sleep: async () => {},
    capture: (command, args, commandOptions) => {
      calls.push({ command, args, env: commandOptions.env });
      if (command === 'git') return git(commandOptions.cwd, ...args);
      if (command === process.execPath) {
        assert.deepEqual(args, [cli, 'status', '--json']);
        assert.ok(existsSync(cli), 'the newly built CLI must exist for the final approval check');
        // A status read can fail while the new Runtime is still starting.
        if (adopted && statusFailures-- > 0) throw Object.assign(new Error('database is migrating'), { status: 1 });
        // Without its Daemon `boss status` still prints the report, but exits 1.
        if (switching > 0) {
          switching--;
          throw Object.assign(new Error('Command failed: boss-leader status --json'), {
            status: 1, stdout: JSON.stringify({ daemonRunning: false, pendingApprovals: pending, sessions, runtimeRunning: false, runtimePinned: true }),
          });
        }
        const runtime = !legacy || (adopted && runtimeStarts);
        return JSON.stringify({ pendingApprovals: pending, sessions, runtimeRunning: runtime, runtimePinned: runtime });
      }
      if (command === '/opt/node/bin/node') {
        // The service's own interpreter writes the units, so they keep naming it.
        assert.deepEqual(args.slice(0, 3), [cli, 'service', '--install']);
        assert.equal(git(root, 'rev-parse', 'HEAD'), latest, 'the Runtime must be staged from the fetched main commit');
        return '';
      }
      if (command === 'systemctl') {
        if (args.includes('show')) {
          const target = args.at(-1) === 'boss-hq' ? 'hub' : 'node';
          const state = installed.includes(target) ? 'loaded' : 'not-found';
          return args.includes('--value') ? `${state}\n` : `LoadState=${state}\nExecStart={ path=/opt/node/bin/node ; argv[]=/opt/node/bin/node ${entry} ${unit} ; ignore_errors=no ; }\n${target === 'node' ? properties : ''}`;
        }
        if (args.includes('is-enabled')) return '';
        assert.ok(['restart', 'is-active', 'daemon-reload', 'enable'].some((verb) => args.includes(verb)), `unexpected systemctl command: ${args.join(' ')}`);
        assert.equal(git(root, 'rev-parse', 'HEAD'), latest, 'services must use the fetched main commit');
        if (args.includes('restart') && args.includes('boss-leader')) adopted = calls.some((call) => call.args[1] === 'service');
        return '';
      }
      if (command === 'launchctl') {
        if (args.includes('print')) {
          const target = args.at(-1)?.endsWith('.hq') ? 'hub' : 'node';
          if (!installed.includes(target)) throw Object.assign(new Error(), { status: 113 });
          return `state = running\narguments = {\n  ${entry}\n}\n`;
        }
        assert.ok(args.includes('kickstart'));
        return '';
      }
      throw new Error(`unexpected executable: ${command}`);
    },
    run: async (command, args, commandOptions) => {
      calls.push({ command, args, env: commandOptions.env });
      if (command === 'git') {
        git(commandOptions.cwd, ...args);
        return;
      }
      if (command === process.execPath) {
        assert.deepEqual(args, [cli, 'desk', 'stage']);
        if (failingStage === 'desk stage') throw new Error('simulated Runtime staging failure');
        switching = switchReads;
        return;
      }
      assert.equal(command, 'pnpm', 'no real package-manager command is run in this fixture');
      if (args[0] === failingStage) throw new Error('simulated failure');
      if (args[0] === 'build') {
        makeBuild();
        onBuild();
      }
    },
  };
  const restarts = () => calls.filter(({ args }) => args.includes('restart') || args.includes('kickstart'));
  return {
    root, source, before, latest, cli, calls, options, restarts,
    lock: join(root, '.tmp/update-services.lock'),
    setPending: (value: unknown[]) => { pending = value; },
    setEntry: (value: string) => { entry = value; },
    afterBuild: (action: () => void) => { onBuild = action; },
    failStage: (stage: string) => { failingStage = stage; },
    switchRuntimeOnStage: (reads: number) => { switchReads = reads; },
    setLegacy: (options: { unit?: string; properties?: string; sessions?: unknown[]; runtimeStarts?: boolean; statusFailures?: number } = {}) => {
      legacy = true;
      unit = options.unit ?? unit;
      properties = options.properties ?? properties;
      sessions = options.sessions ?? sessions;
      runtimeStarts = options.runtimeStarts ?? true;
      statusFailures = options.statusFailures ?? 0;
    },
  };
}

describe('updating installed services from main', () => {
  it('uses the selected Node configuration for status and Runtime staging, preserving the Hub environment for the build', async () => {
    const deployment = fixture();
    deployment.options.env = { ...process.env, BOSS_CONFIG: '/hub/config.json', BOSS_HOME: '/hub', HOME: '/home/hub' };
    deployment.options.node = { interpreter: process.execPath, config_path: '/node/config.json', home: '/node', user_home: '/home/node' };
    await updateServices(deployment.options);
    const calls = deployment.calls.filter(({ command }) => command === process.execPath);
    assert.ok(calls.some(({ args }) => args[1] === 'desk'));
    for (const call of calls) assert.deepEqual([call.env.BOSS_CONFIG, call.env.BOSS_HOME, call.env.HOME], ['/node/config.json', '/node', '/home/node']);
    for (const call of deployment.calls.filter(({ command }) => command === 'pnpm')) assert.equal(call.env.BOSS_CONFIG, '/hub/config.json');
  });
  it('fetches fresh main, retains a clean feature branch and builds without testing before restarting both services', async () => {
    const f = fixture();
    git(f.root, 'switch', '-c', 'feature');
    assert.equal(git(f.root, 'rev-parse', 'origin/main'), f.before, 'tracking ref starts stale');
    assert.deepEqual(await updateServices(f.options), { commit: f.latest, services: ['hub', 'node'] });
    assert.equal(git(f.root, 'symbolic-ref', '--short', 'HEAD'), 'main');
    assert.equal(git(f.root, 'rev-parse', 'feature'), f.before);
    assert.equal(readFileSync(join(f.root, 'version.txt'), 'utf8'), 'latest main\n');
    const commands = f.calls.filter(({ command }) => command === 'pnpm');
    assert.deepEqual(commands.map(({ args }) => args), [['install', '--frozen-lockfile', '--prod=false'], ['build']]);
    assert.deepEqual(f.restarts().map(({ args }) => args), [['--user', 'restart', 'boss-hq', 'boss-leader']]);
    assert.ok(f.calls.findIndex(({ command, args }) => command === 'pnpm' && args[0] === 'build') <
      f.calls.findIndex(({ args }) => args.includes('restart')));
    const staged = f.calls.findIndex(({ command, args }) => command === process.execPath && args[1] === 'desk');
    assert.ok(staged > f.calls.findIndex(({ command, args }) => command === 'pnpm' && args[0] === 'build'));
    assert.ok(staged < f.calls.findIndex(({ args }) => args.includes('restart')));
    assert.ok(!existsSync(f.lock));
  });

  it('refuses tracked and untracked work before fetching or restarting', async () => {
    for (const name of ['version.txt', 'untracked.txt']) {
      const f = fixture();
      writeFileSync(join(f.root, name), 'preserve this local work\n');
      await assert.rejects(updateServices(f.options), /uncommitted or untracked/);
      assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.before);
      assert.equal(readFileSync(join(f.root, name), 'utf8'), 'preserve this local work\n');
      assert.ok(!f.calls.some(({ args }) => args.includes('fetch')));
      assert.deepEqual(f.restarts(), []);
    }
  });

  it('updates only the installed services and permits a Hub-only host without Node status', async () => {
    for (const target of ['node', 'hub']) {
      const f = fixture([target]);
      assert.deepEqual((await updateServices(f.options)).services, [target]);
      assert.deepEqual(f.restarts().map(({ args }) => args), [['--user', 'restart', target === 'hub' ? 'boss-hq' : 'boss-leader']]);
      assert.equal(f.calls.some(({ command }) => command === process.execPath), target === 'node');
    }
  });

  it('refuses missing services or a service pointing at a different checkout before fetching', async () => {
    for (const f of [fixture([]), fixture()]) {
      f.setEntry('/another/checkout/packages/cli/dist/main.js');
      await assert.rejects(updateServices(f.options), /No local Boss Agent services|does not use this checkout/);
      assert.ok(!f.calls.some(({ args }) => args.includes('fetch')));
      assert.deepEqual(f.restarts(), []);
      assert.ok(!existsSync(f.lock));
    }
  });

  it('refuses to replace a local main-only commit', async () => {
    const f = fixture();
    writeFileSync(join(f.root, 'local.txt'), 'local commit\n');
    git(f.root, 'add', '.');
    git(f.root, 'commit', '-m', 'retain local history');
    const local = git(f.root, 'rev-parse', 'HEAD');
    await assert.rejects(updateServices(f.options), /Local main has commits/);
    assert.equal(git(f.root, 'rev-parse', 'HEAD'), local);
    assert.ok(!f.calls.some(({ command }) => command === 'pnpm'));
    assert.deepEqual(f.restarts(), []);
    assert.ok(!existsSync(f.lock));
  });

  it('creates tracking main when the clean feature checkout has no local main', async () => {
    const f = fixture();
    git(f.root, 'switch', '-c', 'feature');
    git(f.root, 'branch', '-D', 'main');
    await updateServices(f.options);
    assert.equal(git(f.root, 'rev-parse', 'main'), f.latest);
    assert.equal(git(f.root, 'rev-parse', 'feature'), f.before);
    assert.equal(git(f.root, 'rev-parse', '--abbrev-ref', 'main@{upstream}'), 'origin/main');
  });

  it('installs and builds with the services\' own Node first on PATH, whichever Node runs the updater', async () => {
    // pnpm and native modules' install scripts run on the first `node` on PATH and
    // build for it; a better-sqlite3 for another Node stops the services at their restart.
    const f = fixture();
    f.options.env = { ...process.env, PATH: '/home/op/.local/share/boss-tools/bin:/usr/bin' };
    const run = f.options.run!;
    const seen: Array<[string, string, string]> = [];
    f.options.run = async (command, args, options) => {
      if (command === 'pnpm') {
        const [first = '', ...rest] = (options.env.PATH ?? '').split(':');
        seen.push([args[0]!, readlinkSync(join(first, 'node')), rest.join(':')]);
      }
      await run(command, args, options);
    };
    await updateServices(f.options);
    assert.deepEqual(seen, [
      ['install', '/opt/node/bin/node', '/home/op/.local/share/boss-tools/bin:/usr/bin'],
      ['build', '/opt/node/bin/node', '/home/op/.local/share/boss-tools/bin:/usr/bin'],
    ]);
    assert.ok(!existsSync(f.lock), 'the link goes with the lock');
  });

  it('reads the Node a service runs from systemd and launchd, and none from a command without one', () => {
    const cli = '/home/op/boss-agent/packages/cli/dist/main.js';
    const unit = `LoadState=loaded\nExecStart={ path=/usr/bin/node ; argv[]=/usr/bin/node ${cli} hub start ; ignore_errors=no ; start_time=[Mon 2026-11-30 03:38:47 UTC] ; pid=3953555 ; code=(null) ; status=0/0 }\n`;
    assert.equal(serviceInterpreter(unit, cli, 'linux'), '/usr/bin/node');
    const agent = `gui/501/dev.boss.hq = {\n\tactive count = 1\n\tstate = running\n\tprogram = /opt/homebrew/bin/node\n\targuments = {\n\t\t/opt/homebrew/bin/node\n\t\t${cli}\n\t\thub\n\t\tstart\n\t}\n\n\tstdout path = /dev/null\n}\n`;
    assert.equal(serviceInterpreter(agent, cli, 'darwin'), '/opt/homebrew/bin/node');
    assert.equal(serviceInterpreter(`ExecStart={ path=${cli} ; argv[]=${cli} start ; ignore_errors=no ; }\n`, cli, 'linux'), null);
  });

  it('never restarts after a failed dependency install, build or Runtime staging and releases its lock', async () => {
    for (const stage of ['install', 'build', 'desk stage']) {
      const f = fixture();
      f.failStage(stage);
      await assert.rejects(updateServices(f.options), stage === 'desk stage' ? /Command failed: .* desk stage/ : new RegExp(`Command failed: pnpm ${stage}`));
      assert.deepEqual(f.restarts(), []);
      assert.ok(!existsSync(f.lock));
    }
  });

  it('blocks existing Approvals before fetching and new Approvals before restarting', async () => {
    // Only a Node without a pinned Runtime loses its pending Approvals in a restart.
    const waiting = fixture();
    waiting.setLegacy();
    waiting.setPending([{}]);
    await assert.rejects(updateServices(waiting.options), /1 pending Approval/);
    assert.ok(!waiting.calls.some(({ args }) => args.includes('fetch')));
    assert.deepEqual(waiting.restarts(), []);
    assert.ok(!existsSync(waiting.lock));
    const arriving = fixture();
    arriving.setLegacy();
    arriving.afterBuild(() => arriving.setPending([{}]));
    await assert.rejects(updateServices(arriving.options), /1 pending Approval/);
    assert.ok(arriving.calls.some(({ command, args }) => command === 'pnpm' && args[0] === 'build'));
    assert.deepEqual(arriving.restarts(), []);
    assert.ok(!existsSync(arriving.lock));
  });

  it('can build before its first Node status check when dist is absent', async () => {
    const f = fixture();
    rmSync(join(f.root, 'packages/cli/dist'), { recursive: true });
    await updateServices(f.options);
    const build = f.calls.findIndex(({ command, args }) => command === 'pnpm' && args[0] === 'build');
    const status = f.calls.findIndex(({ command }) => command === process.execPath);
    assert.ok(build >= 0 && status > build);
    assert.equal(f.restarts().length, 1);
  });

  it('refuses a checkout changed during the build', async () => {
    const f = fixture();
    f.afterBuild(() => writeFileSync(join(f.root, 'version.txt'), 'concurrent edit\n'));
    await assert.rejects(updateServices(f.options), /uncommitted or untracked/);
    assert.ok(!f.calls.some(({ args }) => args[1] === 'desk'), 'do not stage an unreviewable build');
    assert.deepEqual(f.restarts(), []);
    assert.equal(readFileSync(join(f.root, 'version.txt'), 'utf8'), 'concurrent edit\n');
  });

  it('keeps another updater’s lock intact', async () => {
    const f = fixture();
    mkdirSync(f.lock, { recursive: true });
    writeFileSync(join(f.lock, 'pid'), '12345\n');
    await assert.rejects(updateServices(f.options), /update lock exists/);
    assert.equal(readFileSync(join(f.lock, 'pid'), 'utf8'), '12345\n');
    assert.ok(!f.calls.some(({ args }) => args.includes('fetch')));
    assert.deepEqual(f.restarts(), []);
  });

  it('installs the Runtime on a Node that predates it, while its Sessions are working', async () => {
    for (const unit of ['start', 'start --config /srv/boss/config.json']) {
      const f = fixture();
      f.setLegacy({ unit, sessions: [{ id: 's_1', origin: 'daemon', state: 'working' }, { id: 's_t2', origin: 'terminal', state: 'parked' }] });
      assert.deepEqual(await updateServices(f.options), { commit: f.latest, services: ['hub', 'node'] });
      const steps = f.calls.filter(({ command, args }) => command === '/opt/node/bin/node' || (command === 'systemctl' &&
        ['daemon-reload', 'enable', 'restart'].some((verb) => args.includes(verb)))).map(({ args }) => args.join(' '));
      assert.deepEqual(steps, [
        `${f.cli} service --install${unit.slice('start'.length)}`,
        '--user daemon-reload',
        '--user enable boss-desk',
        // One job: it stops the old Node, then starts the Runtime and the gateway.
        '--user restart boss-hq boss-leader',
      ]);
      assert.ok(!f.calls.some(({ args }) => args.includes('stage')), 'there is no running Runtime to stage an update for');
      assert.ok(!f.calls.some(({ args }) => args.includes('stop')), 'a separate stop would strand the Node if the updater died');
    }
  });

  it('leaves a customised or macOS Node without a Runtime to the manual migration, before fetching', async () => {
    const custom = [
      { properties: 'Environment=NODE_ENV=production PATH=/usr/bin ANTHROPIC_BASE_URL=https://proxy.example\nDropInPaths=\n' },
      { properties: 'Environment=NODE_ENV=production\nDropInPaths=/home/op/.config/systemd/user/boss-leader.service.d/override.conf\n' },
      { properties: 'Environment=NODE_ENV=production\nEnvironmentFiles=/home/op/boss-agent.env (ignore_errors=no)\nDropInPaths=\n' },
      { unit: 'start --log-level debug' },
      { platform: 'darwin' as const },
    ];
    for (const { platform, ...legacy } of custom) {
      const f = fixture();
      f.setLegacy(legacy);
      if (platform) f.options.platform = platform;
      await assert.rejects(updateServices(f.options), /no supervised Desk/);
      assert.ok(!f.calls.some(({ args }) => args.includes('fetch')));
      assert.ok(!f.calls.some(({ args }) => args.includes('service')));
      assert.deepEqual(f.restarts(), []);
      assert.ok(!existsSync(f.lock));
    }
  });

  it('waits through status failures while the new Runtime migrates the database', async () => {
    const f = fixture();
    f.setLegacy({ statusFailures: 3 });
    assert.deepEqual(await updateServices(f.options), { commit: f.latest, services: ['hub', 'node'] });
    assert.equal(f.restarts().length, 1);

    const never = fixture();
    never.setLegacy({ statusFailures: 1000 });
    await assert.rejects(updateServices(never.options), /boss-desk did not become ready/);
    assert.ok(!existsSync(never.lock));
  });

  it('reports a newly installed Runtime that does not come up', async () => {
    const f = fixture();
    f.setLegacy({ runtimeStarts: false });
    await assert.rejects(updateServices(f.options), /boss-desk did not become ready/);
    assert.equal(f.restarts().length, 1);
    assert.ok(!existsSync(f.lock));
  });

  it('updates loaded macOS agents through launchd', async () => {
    const f = fixture(['hub']);
    f.options.platform = 'darwin';
    await updateServices(f.options);
    assert.deepEqual(f.restarts().map(({ command, args }) => ({ command, args })), [
      { command: 'launchctl', args: ['kickstart', '-k', 'gui/123/dev.boss.hq'] },
    ]);
  });
});

describe('updating an independent Node from the Hub bundle', () => {
  function remote() {
    const f = fixture(['node']);
    mkdirSync(join(f.root, '.tmp'), { recursive: true });
    const bundle = join(f.root, '.tmp/hub.bundle');
    git(f.source, 'bundle', 'create', bundle, 'HEAD');
    f.options.source = { commit: f.latest, bundle };
    return f;
  }

  it('uses the pinned bundle without fetching origin, builds and only restarts the Node', async () => {
    const f = remote();
    git(f.root, 'remote', 'set-url', 'origin', '/unreachable-origin');
    const handshake: string[] = [];
    const stages: string[] = [];
    f.options.beforeRestart = async () => { handshake.push('idle'); };
    f.options.stage = async (stage) => { stages.push(stage); };
    assert.deepEqual(await updateServices(f.options), { commit: f.latest, services: ['node'] });
    assert.deepEqual(f.restarts().map(({ args }) => args), [['--user', 'restart', 'boss-leader']]);
    assert.equal(handshake.length, 1);
    // Hubs and Nodes on other versions still name the build stage 'checking'.
    assert.deepEqual(stages, ['installing', 'checking', 'restarting']);
    const commands = f.calls.filter(({ command }) => command === 'pnpm');
    assert.deepEqual(commands.map(({ args }) => args), [['install', '--frozen-lockfile', '--prod=false'], ['build']]);
    assert.ok(commands.every(({ env }) => env.CI === 'true'));
    assert.ok(!f.calls.some(({ args }) => args.includes('origin') && args.includes('fetch')));
  });

  it('rejects a wrong bundle before changing the deployment', async () => {
    const f = remote();
    f.options.source!.commit = f.before;
    await assert.rejects(updateServices(f.options), /does not match/);
    assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.before);
    assert.deepEqual(f.restarts(), []);
  });

  it('rejects a shared Hub checkout before fetching and preserves every service', async () => {
    const f = fixture();
    f.options.source = { commit: f.latest, bundle: 'not-downloaded' };
    await assert.rejects(updateServices(f.options), /also runs HQ/);
    assert.ok(!f.calls.some(({ args }) => args.includes('fetch')));
    assert.deepEqual(f.restarts(), []);
  });

  it('refuses local feature commits and a restart handshake that detects new work', async () => {
    const f = remote();
    git(f.root, 'switch', '-c', 'local-work');
    writeFileSync(join(f.root, 'local.txt'), 'keep this history');
    git(f.root, 'add', 'local.txt');
    git(f.root, 'commit', '-m', 'local task');
    const head = git(f.root, 'rev-parse', 'HEAD');
    await assert.rejects(updateServices(f.options), /cannot fast-forward/);
    assert.equal(git(f.root, 'rev-parse', 'HEAD'), head);
    assert.deepEqual(f.restarts(), []);

    const idle = remote();
    idle.options.beforeRestart = async () => { throw new Error('new terminal task'); };
    await assert.rejects(updateServices(idle.options), /new terminal task/);
    assert.deepEqual(idle.restarts(), []);
    assert.ok(!existsSync(idle.lock));
  });

  it('waits for an idle Runtime that switches to the staged release, then restarts the gateway', async () => {
    // Seen on two idle Nodes: the Runtime left for its new release during the
    // restart handshake, and the check before the restart found no Daemon.
    for (const f of [remote(), fixture()]) {
      f.switchRuntimeOnStage(4);
      const services = f.options.source ? ['node'] : ['hub', 'node'];
      assert.deepEqual(await updateServices(f.options), { commit: f.latest, services });
      assert.deepEqual(f.restarts().map(({ args }) => args), [['--user', 'restart', ...services.map((name) => name === 'hub' ? 'boss-hq' : 'boss-leader')]]);
      const staged = f.calls.findIndex(({ command, args }) => command === process.execPath && args[1] === 'desk');
      const restart = f.calls.findIndex(({ args }) => args.includes('restart'));
      const reads = f.calls.slice(staged, restart).filter(({ command, args }) => command === process.execPath && args[1] === 'status');
      assert.equal(reads.length, 5, 'four reads find the Runtime away, the fifth finds it back');
      assert.ok(!existsSync(f.lock));
    }
  });

  it('reports a Runtime that does not come back from its switch, without restarting the gateway', async () => {
    const f = remote();
    f.switchRuntimeOnStage(1000);
    const stages: string[] = [];
    f.options.stage = async (stage) => { stages.push(stage); };
    await assert.rejects(updateServices(f.options), /boss-desk did not become ready/);
    assert.deepEqual(f.restarts(), []);
    assert.deepEqual(stages, ['installing', 'checking', 'restarting']);
    assert.ok(!existsSync(f.lock));
  });

  it('keeps the running service on install/build failures in remote mode too', async () => {
    for (const stage of ['install', 'build']) {
      const f = remote();
      f.failStage(stage);
      await assert.rejects(updateServices(f.options));
      assert.deepEqual(f.restarts(), []);
      assert.ok(!existsSync(f.lock));
    }
  });
});

describe('updating only the Hub for a standalone or historical job', () => {
  /** origin/main moves on after the Hub's check: `f.latest` is what was confirmed. */
  const advance = (f: ReturnType<typeof fixture>) => {
    writeFileSync(join(f.source, 'version.txt'), 'newer main\n');
    git(f.source, 'commit', '-am', 'land something after the check');
    git(f.source, 'push', 'origin', 'main');
    return git(f.source, 'rev-parse', 'HEAD');
  };

  it('restarts only the Hub when a Node runs from the same checkout, without asking the Node anything', async () => {
    const f = fixture(['hub', 'node']);
    assert.deepEqual(await updateServices({ ...f.options, hubOnly: true }), { commit: f.latest, services: ['hub'] });
    assert.deepEqual(f.restarts().map(({ args }) => args), [['--user', 'restart', 'boss-hq']]);
    assert.ok(!f.calls.some(({ command, args }) => command === 'systemctl' && args.at(-1) === 'boss-leader'), 'the Node unit is not even read');
    assert.ok(!f.calls.some(({ command }) => command === process.execPath), 'no Node status and no Runtime staging');
    assert.deepEqual(f.calls.filter(({ command }) => command === 'pnpm').map(({ args }) => args), [['install', '--frozen-lockfile', '--prod=false'], ['build']]);
    assert.ok(!existsSync(f.lock));
  });

  it('deploys exactly the confirmed commit when origin/main has moved on', async () => {
    const f = fixture(['hub']);
    const newer = advance(f);
    assert.deepEqual(await updateServices({ ...f.options, hubOnly: true, targetCommit: f.latest }), { commit: f.latest, services: ['hub'] });
    assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.latest);
    assert.equal(git(f.root, 'rev-parse', 'origin/main'), newer, 'the fetch itself still sees the newest main');
  });

  it('refuses a confirmed commit that main no longer contains, before changing anything', async () => {
    const f = fixture(['hub']);
    git(f.root, 'switch', '-c', 'side');
    writeFileSync(join(f.root, 'side.txt'), 'never pushed to main\n');
    git(f.root, 'add', '.');
    git(f.root, 'commit', '-m', 'a commit main never had');
    const side = git(f.root, 'rev-parse', 'HEAD');
    git(f.root, 'switch', 'main');
    for (const targetCommit of [side, 'f'.repeat(40), 'not-a-commit']) {
      await assert.rejects(updateServices({ ...f.options, hubOnly: true, targetCommit }), (error: { key?: string }) => error.key === 'hubUpdate.targetMoved');
      assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.before);
      assert.ok(!f.calls.some(({ command }) => command === 'pnpm'));
      assert.deepEqual(f.restarts(), []);
      assert.ok(!existsSync(f.lock));
    }
  });

  it('creates main at the confirmed commit, tracking origin/main, when the checkout has none', async () => {
    const f = fixture(['hub']);
    advance(f);
    git(f.root, 'switch', '-c', 'feature');
    git(f.root, 'branch', '-D', 'main');
    await updateServices({ ...f.options, hubOnly: true, targetCommit: f.latest });
    assert.equal(git(f.root, 'rev-parse', 'main'), f.latest);
    assert.equal(git(f.root, 'rev-parse', 'feature'), f.before);
    assert.equal(git(f.root, 'rev-parse', '--abbrev-ref', 'main@{upstream}'), 'origin/main');
  });

  it('names its job in the lock while it runs', async () => {
    const f = fixture(['hub']);
    let seen: string[] = [];
    f.afterBuild(() => { seen = [readFileSync(join(f.lock, 'pid'), 'utf8').trim(), readFileSync(join(f.lock, 'update_id'), 'utf8')]; });
    await updateServices({ ...f.options, hubOnly: true, updateId: '0b5d1c5e-58a8-4f53-9f11-0a8a5f0b8f39' });
    assert.deepEqual(seen, [String(process.pid), '0b5d1c5e-58a8-4f53-9f11-0a8a5f0b8f39']);
    assert.ok(!existsSync(f.lock));
  });

  it('only looks during a preflight: no lock is taken, and another updater’s lock refuses it', async () => {
    const f = fixture(['hub', 'node']);
    assert.deepEqual(await updateServices({ ...f.options, hubOnly: true, preflightOnly: true }), { commit: f.before, services: ['hub'] });
    assert.ok(!existsSync(join(f.root, '.tmp')), 'a preflight killed half-way could otherwise leave a lock');
    assert.ok(!f.calls.some(({ args }) => args.includes('fetch')));
    mkdirSync(f.lock, { recursive: true });
    writeFileSync(join(f.lock, 'pid'), '12345\n');
    await assert.rejects(updateServices({ ...f.options, hubOnly: true, preflightOnly: true }), (error: { key?: string }) => error.key === 'serviceUpdate.locked');
    assert.equal(readFileSync(join(f.lock, 'pid'), 'utf8'), '12345\n');
  });
});
