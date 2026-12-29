import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

const { ensureDependencies, atLeast, DEPENDENCIES } = await import(new URL('../../../scripts/dependencies.mjs', import.meta.url).href);
const { buildCheckout, installPath, installLauncher, validateNodeConnection } = await import(new URL('../../../scripts/install.mjs', import.meta.url).href);
const { deploymentTargets, prepareDeployment } = await import(new URL('../../../scripts/prepare.mjs', import.meta.url).href);
const root = new URL('../../../', import.meta.url).pathname;
const exec = promisify(execFile);

function machine(versions: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'install-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const env = { HOME: home, PATH: join(root, 'bin') };
  const available: Record<string, string> = { node: 'v24.11.0', npm: '11.0.0', git: '2.43.0', python3: '3.12', make: '4.3', 'c++': '13.3', flock: '2.39', tic: '6.4', tmux: '3.4', pnpm: '9.15.9', claude: '2.1.321', codex: '0.166.0', ...versions };
  const commands: Array<{ command: string; args: string[] }> = [];
  const downloads: string[] = [];
  let buildPrefix = '';
  let permission = true;
  let headers = true;
  const put = (path: string, contents: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, contents, { mode: 0o755 }); };
  const read = (command: string, args: string[] = []) => {
    if (command === 'sudo') { if (!permission) throw new Error('permission'); return ''; }
    if (command === 'apt-get') return 'apt 2.4';
    if (command === 'pkg-config') { if (!headers) throw new Error('headers'); return ''; }
    const managed = join(home, '.local/share/boss-tools/bin', command);
    if (!command.includes('/') && existsSync(managed)) return readFileSync(managed, 'utf8');
    if (command.includes('/') && existsSync(command)) return readFileSync(command, 'utf8');
    if (command.includes('/') || !available[command]) throw new Error('missing ' + command + ' ' + args.join(' '));
    return available[command];
  };
  const execute = async (command: string, args: string[], options: { cwd?: string } = {}) => {
    commands.push({ command, args });
    if (command === 'npm') {
      const name = Object.keys(DEPENDENCIES).find((name) => args.includes(DEPENDENCIES[name].package + '@' + DEPENDENCIES[name].version))!;
      put(join(args[args.indexOf('--prefix') + 1]!, 'bin', name), DEPENDENCIES[name].version);
    } else if (command === 'tar') {
      const destination = args[args.indexOf('-C') + 1]!;
      if (args.includes('--strip-components=1')) {
        for (const name of ['node', 'npm', 'npx']) put(join(destination, 'bin', name), name === 'node' ? 'v24.11.0' : '11.0.0');
      } else mkdirSync(join(destination, 'tmux-3.5a'));
    } else if (command === './configure') buildPrefix = args[0]!.slice('--prefix='.length);
    else if (command === 'make' && args[0] === 'install') put(join(buildPrefix, 'bin/tmux'), 'tmux 3.5a');
    else if ((command === 'sudo' || command === 'apt-get') && args.includes('install')) { available.tic = '6.4'; headers = true; }
    assert.ok(options.cwd?.startsWith(root), 'all package/build output stays in the fixture');
  };
  const fetchFile = async (url: string, path: string, sha?: string) => {
    downloads.push(url);
    if (url.endsWith('SHASUMS256.txt')) writeFileSync(path, 'a'.repeat(64) + '  node-v24.11.0-linux-arm64.tar.gz\n');
    else { assert.match(sha!, /^[a-f0-9]{64}$/); writeFileSync(path, 'fixture archive'); }
  };
  const options = { root, env, roles: ['node', 'hub'], platform: 'linux', arch: 'arm64', uid: 1000, read, execute, fetchFile, log: () => {} };
  return { root, home, options, commands, downloads, available, put, permission: (value: boolean) => { permission = value; }, headers: (value: boolean) => { headers = value; } };
}

describe('installation dependencies', () => {
  it('accepts supported suffixes but rejects absent, old and unrelated version output', () => {
    assert.equal(atLeast('tmux 3.4', '3.4'), true);
    assert.equal(atLeast('tmux 3.5a', '3.4'), true);
    assert.equal(atLeast('tmux 3.3a', '3.4'), false);
    assert.equal(atLeast('unknown', '3.4'), false);
    assert.equal(atLeast('codex-cli 0.2.0', '0.2.1-rc.5'), false);
    assert.equal(atLeast('codex-cli 0.2.1-rc.4', '0.2.1-rc.5'), false);
    assert.equal(atLeast('codex-cli 0.2.1-rc.5', '0.2.1-rc.5'), true);
    assert.equal(atLeast('codex-cli 0.2.1-rc.10', '0.2.1-rc.5'), true);
    assert.equal(atLeast('codex-cli 0.2.1', '0.2.1-rc.5'), true);
    assert.equal(atLeast('codex-cli 0.2.1-rc.5', '0.2.1'), false);
  });

  it('does nothing, including no network or writes, when all required tools work', async () => {
    const m = machine();
    await ensureDependencies(m.options);
    assert.deepEqual(m.commands, []);
    assert.deepEqual(m.downloads, []);
    assert.deepEqual(readdirSync(m.home), []);
  });

  it('prepares a missing toolchain on ARM64 but no agent, verifies it and is idempotent offline', async () => {
    const m = machine({ node: 'v20.19.0', pnpm: '', claude: '', codex: '' });
    await ensureDependencies(m.options);
    assert.equal(m.downloads.length, 2);
    assert.match(m.downloads[1]!, /linux-arm64/);
    // A Leader gets an agent when its Boss installs one, never from preparing a build (ADR-0050).
    assert.deepEqual(m.commands.filter((call) => call.command === 'npm').map((call) => call.args.at(-1)), ['pnpm@9.15.9']);
    const before = m.commands.length;
    await ensureDependencies({ ...m.options, fetchFile: () => { throw new Error('offline'); } });
    assert.equal(m.commands.length, before);
    assert.deepEqual(readdirSync(join(m.root, '.tmp')), []);
    assert.equal(existsSync(join(m.home, '.local/share/boss-tools/install.lock')), false);
  });

  it('builds a verified private tmux on an older distribution and retains the OS binary', async () => {
    // Without bison, tmux's configure stops, whether its headers are there or not.
    for (const headers of [true, false]) {
      const m = machine({ tmux: 'tmux 3.2a' });
      m.headers(headers);
      await ensureDependencies(m.options);
      assert.ok(m.commands.some((call) => call.args.includes('libevent-dev') && call.args.includes('bison')));
    }
    const m = machine({ tmux: 'tmux 3.2a', bison: '3.8' });
    await ensureDependencies(m.options);
    assert.ok(!m.commands.some((call) => call.args.includes('bison')));
    assert.ok(m.downloads.some((url) => url.endsWith('/tmux-3.5a.tar.gz')));
    assert.equal(m.available.tmux, 'tmux 3.2a');
    assert.equal(readFileSync(join(m.home, '.local/share/boss-tools/bin/tmux'), 'utf8'), 'tmux 3.5a');
  });

  it('checks tic and noninteractive privilege before an update can switch services', async () => {
    const m = machine({ tic: '' });
    m.permission(false);
    await assert.rejects(ensureDependencies(m.options), /administrator permission/);
    assert.deepEqual(m.commands, []);
    assert.equal(existsSync(join(m.home, '.local/share/boss-tools/install.lock')), false);
  });

  it('leaves an old or missing agent as it is: an update installs none', async () => {
    const m = machine({ claude: '2.0.0', codex: '' });
    const old = join(m.home, '.local/share/boss-tools/releases/claude-2.0.0/bin/claude');
    m.put(old, 'still running');
    await ensureDependencies(m.options);
    assert.equal(readFileSync(old, 'utf8'), 'still running');
    assert.deepEqual(m.commands, []);
    assert.equal(existsSync(join(m.home, '.local/share/boss-tools/bin/claude')), false);
  });

  it('prepares a Hub on the system Node without agents or Linux-only terminal tools', async () => {
    const m = machine({ node: 'v22.13.0', pnpm: '', tmux: '', flock: '', tic: '', claude: '', codex: '' });
    await ensureDependencies({ ...m.options, roles: ['hub'], platform: 'darwin', arch: 'x64' });
    assert.deepEqual(m.downloads, [], 'no private Node is downloaded beside a supported system Node');
    assert.deepEqual(m.commands.map((call) => call.args.at(-1)), ['pnpm@9.15.9']);
  });

  it('cleans scratch and releases its lock on a failed download', async () => {
    const m = machine({ node: '20.19.0' });
    await assert.rejects(ensureDependencies({ ...m.options, fetchFile: () => { throw new Error('download failed'); } }), /download failed/);
    assert.deepEqual(readdirSync(join(m.root, '.tmp')), []);
    assert.equal(existsSync(join(m.home, '.local/share/boss-tools/install.lock')), false);
  });

  it('takes over the lock of an installation that was stopped, and never one that runs', async () => {
    const m = machine({ pnpm: '' });
    const lock = join(m.home, '.local/share/boss-tools/install.lock');
    m.put(join(lock, 'pid'), String(process.pid));
    await assert.rejects(ensureDependencies(m.options), /install\.lock/);
    assert.equal(m.commands.length, 0);
    m.put(join(lock, 'pid'), execFileSync('/bin/sh', ['-c', 'echo $$'], { encoding: 'utf8' }));
    await ensureDependencies(m.options);
    assert.deepEqual(m.commands.map((call) => call.args.at(-1)), ['pnpm@9.15.9']);
    assert.equal(existsSync(lock), false);
  });

  it('repairs an incomplete private Node release without overwriting it', async () => {
    const m = machine({ npm: '' });
    const broken = join(m.home, '.local/share/boss-tools/releases/node-v24.11.0/bin/node');
    m.put(broken, 'broken executable');
    await ensureDependencies(m.options);
    assert.equal(readFileSync(broken, 'utf8'), 'broken executable');
    assert.equal(readFileSync(join(m.home, '.local/share/boss-tools/bin/node'), 'utf8'), 'v24.11.0');
    assert.ok(m.downloads.some((url) => url.endsWith('.tar.gz')));
  });
});

describe('installing over a checkout', () => {
  it('installs the packages again when their native modules do not load, but not under a service on another Node', async () => {
    for (const [loads, serving, installs] of [[true, null, 1], [false, null, 2], [false, process.execPath, 2], [false, '/another/bin/node', 1]] as const) {
      const m = machine();
      const before = join(m.root, 'packages/daemon/node_modules/before');
      m.put(before, '');
      const ran: string[] = [];
      await buildCheckout({
        root: m.root, env: m.options.env, units: serving ? [`ExecStart=${serving} ${join(m.root, 'packages/cli/dist/main.js')} start`] : [],
        execute: async (_: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
          ran.push(args[0]!);
          // Install scripts build native modules for the first `node` on the PATH.
          assert.equal(realpathSync(join(options.env.PATH!.split(':')[0]!, 'node')), realpathSync(process.execPath));
        },
        read: () => { if (!loads) throw new Error('ERR_DLOPEN_FAILED'); return ''; },
      });
      assert.deepEqual(ran, [...Array<string>(installs).fill('install'), 'build'], String(serving));
      assert.equal(existsSync(before), installs === 1);
    }
  });

  it('stays on the Node its service runs, which its native modules were built for', { skip: process.platform !== 'linux' }, () => {
    const m = machine();
    const checkout = join(m.root, 'checkout');
    const serving = join(m.root, 'serving/bin/node');
    mkdirSync(join(checkout, '.git'), { recursive: true });
    m.put(join(checkout, 'package.json'), '{}');
    m.put(join(checkout, 'scripts/install.mjs'), '');
    copyFileSync(join(root, 'scripts/install.sh'), join(checkout, 'scripts/install.sh'));
    // Asked with -e, either is new enough. The one that gets the installer to run says so.
    for (const node of [serving, join(m.home, '.local/share/boss-node/bin/node')]) m.put(node, '#!/bin/sh\n[ "$1" = -e ] || echo "$0"\n');
    m.put(join(m.home, '.config/systemd/user/boss-leader.service'), `[Service]\nExecStart=${serving} ${checkout}/packages/cli/dist/main.js start --config ${m.home}/.boss/config.json\n`);
    m.put(join(m.root, 'bin/sudo'), '#!/bin/sh\nexec "$@"\n');
    for (const name of ['apt-get', 'loginctl', 'systemctl']) m.put(join(m.root, 'bin', name), '#!/bin/sh\n');
    m.put(join(m.root, 'bin/curl'), '#!/bin/sh\nexit 1\n');
    const ran = execFileSync('/bin/bash', [join(checkout, 'scripts/install.sh')], { env: { HOME: m.home, PATH: `${join(m.root, 'bin')}:/usr/bin:/bin` }, encoding: 'utf8' });
    assert.equal(ran.trim(), serving);
  });
});

describe('deployment integration', () => {
  it('rejects missing Node credentials before service startup', async () => {
    const m = machine();
    const configPath = join(m.home, 'config.json');
    await assert.rejects(validateNodeConnection({ root, env: m.options.env,
      config: { home: m.home, configPath, hub: { url: 'https://hub.example.test', tokenPath: 'missing.token' } } }), /missing.token/);
    await assert.rejects(validateNodeConnection({ root, env: m.options.env,
      config: { home: m.home, configPath, connector: { kind: 'telegram', tokenPath: 'missing.token' } } }), /missing.token/);
  });

  it('does not treat a feature worktree as an installed deployment', () => {
    const m = machine();
    const targets = deploymentTargets({ root: m.root, platform: 'linux', read: () => 'LoadState=loaded\nMainPID=0\nExecStart={ argv[]=/usr/bin/node /another/checkout/packages/cli/dist/main.js start ; }' });
    assert.deepEqual(targets, []);
  });

  it('retains native homes from a matching macOS service and fails an unreadable matching deployment', () => {
    const m = machine();
    const cli = join(m.root, 'packages/cli/dist/main.js');
    const targets = deploymentTargets({ root: m.root, env: m.options.env, platform: 'darwin', read: (command: string) => command === 'launchctl' ? cli
      : JSON.stringify({ ProgramArguments: ['/native/node', cli, 'start', '--config', '/state/node.json'], EnvironmentVariables: { CODEX_HOME: '/state/codex', CLAUDE_CONFIG_DIR: '/state/claude' } }) });
    assert.equal(targets[0].configPath, '/state/node.json');
    assert.equal(targets[0].env.CODEX_HOME, '/state/codex');
    assert.equal(targets[0].env.CLAUDE_CONFIG_DIR, '/state/claude');
    assert.throws(() => deploymentTargets({ root: m.root, env: m.options.env, platform: 'darwin', read: (command: string) => {
      if (command === 'launchctl') return cli;
      throw new Error('cannot inspect service');
    } }), /cannot inspect service/);
  });

  it('prepares and integrates each role in its own service environment and carries the service configuration', async () => {
    const m = machine();
    const tools = join(m.home, '.local/share/boss-tools/bin');
    const user = join(m.home, '.local/bin');
    // The Node's unit has ~/.local/bin on its PATH; a Hub unit from before managed tools does not.
    const targets = [{ role: 'node', configPath: '/custom/node.json', env: { ...m.options.env, PATH: user + ':/usr/bin' } },
      { role: 'hub', configPath: '/custom/hub.json', env: { ...m.options.env, PATH: '/usr/bin' } }];
    const prepared: Array<[string[], string]> = [];
    const called: Array<[string[], string]> = [];
    await prepareDeployment({ root: m.root, targets, prepare: async (options: any) => { prepared.push([options.roles, options.env.PATH]); } });
    await prepareDeployment({ root: m.root, targets, integrate: true, execute: async (_: string, args: string[], options: any) => { called.push([args, options.env.PATH]); } });
    assert.deepEqual(prepared, [[['node'], `${tools}:${user}:/usr/bin`], [['hub'], `${tools}:/usr/bin`]]);
    assert.equal(called.length, 2);
    assert.ok(called[0]![0].includes('/custom/node.json'));
    assert.ok(called[1]![0].includes('/custom/hub.json'));
    assert.deepEqual(called.map(([, path]) => path), prepared.map(([, path]) => path), 'integration uses the environment that was prepared');
  });

  it('gives a Hub service without ~/.local/bin a private pnpm, even when the Node finds the user\'s', async () => {
    const m = machine();
    const user = join(m.home, '.local/bin');
    const managed = join(m.home, '.local/share/boss-tools/bin/pnpm');
    // The user's pnpm (npm --prefix ~/.local) is found only through ~/.local/bin.
    const read = (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      if (command === 'pnpm' && !existsSync(managed) && !options.env.PATH!.split(':').includes(user)) throw new Error('missing pnpm');
      return m.options.read(command, args);
    };
    const targets = [{ role: 'node', env: { ...m.options.env, PATH: user + ':/usr/bin' } }, { role: 'hub', env: { ...m.options.env, PATH: '/usr/bin' } }];
    await prepareDeployment({ root: m.root, targets, prepare: (options: any) => ensureDependencies({ ...m.options, ...options, read }) });
    assert.deepEqual(m.commands.map((call) => call.args.at(-1)), ['pnpm@9.15.9']);
    assert.equal(readFileSync(managed, 'utf8'), '9.15.9');
  });

  it('updates shell PATH without deleting user initialization or duplicating source lines', () => {
    const m = machine();
    writeFileSync(join(m.home, '.bashrc'), 'export MY_SETTING=yes\n');
    installPath({ home: m.home, directories: [join(m.home, 'wrapper'), join(m.home, 'tools')], first: [join(m.home, 'wrapper')] });
    installPath({ home: m.home, directories: [join(m.home, 'tools')] });
    const contents = readFileSync(join(m.home, '.bashrc'), 'utf8');
    assert.equal(contents.split('environment.sh').length - 1, 2);
    assert.ok(contents.startsWith('export MY_SETTING=yes\n'));
    const path = execFileSync('/bin/sh', ['-c', '. "$HOME/.local/share/boss-tools/environment.sh"; printf "%s" "$PATH"'], { env: { HOME: m.home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    assert.ok(path.includes(join(m.home, 'wrapper')));
    assert.ok(path.includes(join(m.home, 'tools')));
    assert.ok(path.startsWith(join(m.home, 'wrapper') + ':'), 'Hub integration must retain the Claude wrapper ahead of native tools');
  });

  it('integrates each service on its own interpreter, which the build\'s Node need not be', async () => {
    const m = machine();
    const cli = join(m.root, 'packages/cli/dist/main.js');
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, '');
    const linux = deploymentTargets({ root: m.root, platform: 'linux', read: () => `LoadState=loaded\nMainPID=0\nExecStart={ argv[]=/usr/bin/node ${cli} start --config /state/node.json ; }` });
    assert.equal(linux[0].interpreter, '/usr/bin/node');
    const mac = deploymentTargets({ root: m.root, env: m.options.env, platform: 'darwin', read: (command: string) => command === 'launchctl' ? cli
      : JSON.stringify({ ProgramArguments: ['/native/node', cli, 'start'] }) });
    assert.equal(mac[0].interpreter, '/native/node');
    const ran: string[] = [];
    await prepareDeployment({ root: m.root, targets: [{ role: 'node', env: m.options.env, interpreter: '/usr/bin/node' }, { role: 'hub', env: m.options.env }], integrate: true,
      execute: async (command: string) => { ran.push(command); } });
    assert.deepEqual(ran, ['/usr/bin/node', process.execPath]);
  });

  it('turns a link to this checkout\'s CLI into a launcher naming the deployment\'s Node, and keeps a user\'s own', () => {
    const m = machine();
    const path = join(m.home, '.local/bin/boss');
    const cli = join(root, 'packages/cli/dist/main.js');
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(cli, path);
    installLauncher({ root, env: m.options.env, node: '/usr/bin/node' });
    assert.equal(lstatSync(path).isSymbolicLink(), false);
    assert.match(readFileSync(path, 'utf8'), /^#!\/bin\/sh\n# boss launcher v1\nexec '?\/usr\/bin\/node'? /);
    assert.ok(readFileSync(path, 'utf8').includes(cli));
    // An update on another interpreter moves the launcher with the services.
    installLauncher({ root, env: m.options.env, node: '/opt/node/bin/node' });
    assert.match(readFileSync(path, 'utf8'), /\/opt\/node\/bin\/node/);
    const own = `#!/bin/sh\nexec /my/node ${cli} "$@"\n`;
    writeFileSync(path, own);
    installLauncher({ root, env: m.options.env, node: '/usr/bin/node' });
    assert.equal(readFileSync(path, 'utf8'), own);
  });

  it('leaves a foreign `boss` command as it is', () => {
    const m = machine();
    const path = join(m.home, '.local/bin/boss');
    m.put(path, '#!/bin/sh\necho another tool\n');
    installLauncher({ root, env: m.options.env });
    assert.equal(readFileSync(path, 'utf8'), '#!/bin/sh\necho another tool\n');
  });

  it('installs forwarding, a persistent wrapper and the missing host in an isolated home, and reruns without restarts', async () => {
    const m = machine();
    const bin = join(m.root, 'bin');
    const log = join(m.root, 'commands.log');
    const state = join(m.root, 'host-started');
    const stub = (name: string, body: string) => m.put(join(bin, name), '#!' + process.execPath + '\n' + body);
    stub('claude', 'console.log("2.1.321 (Claude Code)");');
    stub('tmux', 'console.log("tmux 3.4");');
    stub('flock', 'console.log("flock 2.39");');
    stub('codex', `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ')+'\\n');
if (process.argv[2] === '--version') console.log('codex-cli 0.166.0');
if (process.argv[2] === 'features') console.log('hooks stable true');
if (process.argv.includes('bootstrap')) { const dir = join(process.env.CODEX_HOME, 'app-server-control'); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'app-server-control.sock'), 'fixture'); }
`);
    stub('systemctl', `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ')+'\\n');
if (process.argv.includes('show')) console.log(existsSync(${JSON.stringify(state)}) ? 'LoadState=loaded\\nUnitFileState=enabled\\nActiveState=active' : 'LoadState=not-found');
if (process.argv.includes('enable')) writeFileSync(${JSON.stringify(state)}, '1');
`);
    const config = join(m.home, '.boss/config.json');
    m.put(config, JSON.stringify({ agent: { kind: 'claude', bin: 'claude' }, hub: { url: 'https://hub.example.test', tokenPath: 'node.token' }, projects: [] }));
    const env = { ...process.env, HOME: m.home, BOSS_HOME: join(m.home, '.boss'), CODEX_HOME: join(m.home, '.codex'), CLAUDE_CONFIG_DIR: join(m.home, '.claude'), PATH: bin + ':/usr/bin:/bin' };
    const args = [join(root, 'scripts/install.mjs'), '--integrate', '--role', 'node', '--config', config];
    await exec(process.execPath, args, { env });
    const hooks = readFileSync(join(m.home, '.codex/hooks.json'), 'utf8');
    assert.match(hooks, /--agent=codex --turns/);
    assert.match(readFileSync(join(m.home, '.boss/bin/claude'), 'utf8'), /persistent Claude wrapper/);
    assert.match(readFileSync(join(m.home, '.config/systemd/user/boss-terminal.service'), 'utf8'), /terminal.*start/);
    await exec(process.execPath, args, { env });
    assert.equal(readFileSync(join(m.home, '.codex/hooks.json'), 'utf8'), hooks);
    const commands = readFileSync(log, 'utf8');
    assert.equal(commands.split('enable --now boss-terminal').length - 1, 1);
    assert.equal(commands.split('daemon bootstrap').length - 1, 1);
    assert.doesNotMatch(commands, /restart|remote-control/);
    // No executable is recorded: one recorded would become the Boss's command (ADR-0050).
    assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).agent, { kind: 'claude', bin: 'claude' });
  });

  it('integrates a Leader with no agent at all, so an update never stops on one missing', async () => {
    const m = machine();
    const bin = join(m.root, 'bin');
    const stub = (name: string, body: string) => m.put(join(bin, name), '#!' + process.execPath + '\n' + body);
    stub('tmux', 'console.log("tmux 3.4");');
    stub('flock', 'console.log("flock 2.39");');
    stub('systemctl', 'if (process.argv.includes("show")) console.log("LoadState=loaded\\nUnitFileState=enabled\\nActiveState=active");');
    const config = join(m.home, '.boss/config.json');
    m.put(config, JSON.stringify({ hub: { url: 'https://hub.example.test', tokenPath: 'node.token' }, projects: [] }));
    // Only the fixture's own tools on the path: an agent this machine has must not be found.
    const env = { ...process.env, HOME: m.home, BOSS_HOME: join(m.home, '.boss'), CODEX_HOME: join(m.home, '.codex'), CLAUDE_CONFIG_DIR: join(m.home, '.claude'), PATH: bin };
    await exec(process.execPath, [join(root, 'scripts/install.mjs'), '--integrate', '--role', 'node', '--config', config], { env });
    assert.equal(existsSync(join(m.home, '.codex/hooks.json')), false);
    assert.equal(existsSync(join(m.home, '.boss/bin/claude')), false);
  });
});
