import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { availableLanguages, translator } from '@boss/i18n';
import { nodeSourceBundle } from './node-source.js';

const { canInstallFromHub, installNodeCommand, saveNodeToken } = await import(new URL('../web/enrol.js', import.meta.url).href);
const run = promisify(execFile);
const token = 'bal_' + 'a'.repeat(64);
const text = (key: string) => translator('en').t(key as never);

/** Real Bash/Git/checksums/HTTP; package managers and system services are fixtures. */
async function machine(t: TestContext, options: { uid?: number; arch?: 'x64' | 'arm64'; failBuild?: boolean; failDependencies?: boolean; badChecksum?: boolean; refused?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'node-enrol-'));
  const home = join(root, 'user');
  const bin = join(root, 'bin');
  const source = join(root, 'source');
  const runtime = join(root, 'runtime', 'node-fixture', 'bin');
  const log = join(root, 'commands');
  for (const path of [home, bin, source, runtime]) mkdirSync(path, { recursive: true });
  writeFileSync(log, '');
  const file = (path: string, contents: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents, { mode: 0o755 });
  };
  const stub = (name: string, contents: string) => file(join(bin, name), '#!' + process.execPath + '\n' + contents);
  file(join(root, 'package.json'), '{"type":"module"}');
  stub('uname', `console.log(process.argv[2] === '-s' ? 'Linux' : ${JSON.stringify(options.arch === 'arm64' ? 'aarch64' : 'x86_64')});`);
  stub('id', `console.log(process.argv[2] === '-un' ? 'fixture' : ${options.uid ?? 1000});`);
  file(join(bin, 'sudo'), '#!/bin/sh\nexec "$@"\n');
  file(join(bin, 'bash'), '#!/bin/sh\nif [ "$1" = -lc ]; then exec /bin/bash --noprofile --norc -c "$2"; fi\nexec /bin/bash --noprofile --norc "$@"\n');
  const record = `import { appendFileSync, writeFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, process.argv.slice(1).join(' ') + '\\n');\n`;
  stub('apt-get', record);
  stub('systemctl', record + `
const args = process.argv.slice(2).join(' ');
if (args === '--user enable --now boss-desk boss-leader') writeFileSync(${JSON.stringify(join(root, 'started'))}, 'yes');
if (args === '--user show boss-leader --property=NRestarts --value') console.log('0');
`);
  stub('loginctl', record + `if (process.argv[2] === 'show-user') console.log('yes');`);
  file(join(runtime, 'node'), '#!' + process.execPath + `
import { spawnSync } from 'node:child_process';
if (process.argv[2] !== '-e') {
  const result = spawnSync(${JSON.stringify(process.execPath)}, process.argv.slice(2), { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
`);
  file(join(runtime, 'npm'), '#!' + process.execPath + '\n' + record);
  file(join(runtime, 'pnpm'), '#!' + process.execPath + '\n' + record + (options.failBuild ? `if (process.argv[2] === 'build') process.exit(19);` : ''));
  const archiveName = `node-v24.11.0-linux-${options.arch ?? 'x64'}.tar.gz`;
  const archive = join(root, archiveName);
  execFileSync('tar', ['-czf', archive, '-C', join(root, 'runtime'), 'node-fixture']);
  const digest = options.badChecksum ? '0'.repeat(64) : createHash('sha256').update(readFileSync(archive)).digest('hex');
  const manifest = join(root, 'SHASUMS256.txt');
  writeFileSync(manifest, digest + '  ' + archiveName + '\n');
  const curl = execFileSync('/bin/sh', ['-c', 'command -v curl'], { encoding: 'utf8' }).trim();
  stub('curl', `
import { copyFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
const url = args.find((arg) => /^https?:/.test(arg));
const target = args[args.indexOf('-o') + 1];
if (url.endsWith('/SHASUMS256.txt')) copyFileSync(${JSON.stringify(manifest)}, target);
else if (url.startsWith('https://nodejs.org/')) copyFileSync(${JSON.stringify(archive)}, target);
else process.exit(spawnSync(${JSON.stringify(curl)}, args, { stdio: 'inherit' }).status ?? 1);
`);
  file(join(source, '.gitignore'), '.tmp/\n');
  file(join(source, 'package.json'), '{"type":"module"}');
  file(join(source, 'scripts/dependencies.mjs'), record + (options.failDependencies ? 'process.exit(12);' : ''));
  file(join(source, 'scripts/install.mjs'), record);
  file(join(source, 'packages/cli/dist/main.js'), `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const home = process.env.HOME;
const args = process.argv.slice(2);
if (args[0] === 'init') {
  mkdirSync(join(home, '.boss'), { recursive: true });
  writeFileSync(join(home, '.boss/config.json'), JSON.stringify({
    hub: { url: args[args.indexOf('--hq') + 1], tokenPath: join(home, '.boss/hub-node.token') },
    projects: [{ cwd: args[args.indexOf('--cwd') + 1] }],
  }), { mode: 0o600 });
} else if (args[0] === 'service') {
  mkdirSync(join(home, '.config/systemd/user'), { recursive: true });
  writeFileSync(join(home, '.config/systemd/user/boss-leader.service'), 'fixture');
} else if (args[0] === 'version') console.log('boss fixture');
else process.exit(1);
`);
  file(join(source, 'packages/cli/dist/status.js'), `
import { existsSync } from 'node:fs';
export async function collectStatus() { return { daemonRunning: existsSync(${JSON.stringify(join(root, 'started'))}), runtimeRunning: true, runtimePinned: true }; }
`);
  file(join(source, 'packages/daemon/dist/index.js'), 'export function loadConfig() { return {}; }');
  file(join(source, 'packages/cli/dist/doctor.js'), 'export async function shellsCheck() { return { status: "ok" }; }');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '--quiet');
  git('add', '--force', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'fixture');
  const bundle = await nodeSourceBundle(source);
  const server = createServer((req, res) => {
    if (options.refused || req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401).end(); return; }
    if (req.url === '/node/v1/install.bundle') { res.end(bundle); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ node: 'fixture', online: existsSync(join(root, 'started')) }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address() as { port: number };
  const command = installNodeCommand(`http://127.0.0.1:${address.port}`, token, text);
  const env = { ...process.env, HOME: home, PATH: bin + ':/usr/bin:/bin' };
  return {
    root, home, log, command, env,
    async execute() {
      try {
        return await run('/bin/bash', ['--noprofile', '--norc', '-c', command], { env, timeout: 30_000 });
      } catch (error: any) {
        error.message = error.stdout + error.stderr + readFileSync(log, 'utf8');
        throw error;
      }
    },
  };
}

describe('copyable Node enrolment', () => {

  it('generates valid Bash and embedded JavaScript in every language', () => {
    for (const language of availableLanguages()) {
      const i18n = translator(language);
      const command = installNodeCommand('https://hub.example.test', token, (key: string) => i18n.t(key as never));
      execFileSync('/bin/bash', ['-n'], { input: command });
      const verify = command.split("<<'NODE_VERIFY'\n")[1].split('\nNODE_VERIFY')[0];
      execFileSync(process.execPath, ['--input-type=module', '--check'], { input: verify });
    }
  });

  it('offers fresh-machine installation only from reachable HTTPS origins', () => {
    assert.equal(canInstallFromHub('https://hub.example.test:7878'), true);
    for (const origin of ['http://hub.example.test', 'http://localhost:7878', 'https://127.0.0.1', 'https://[::1]']) {
      assert.equal(canInstallFromHub(origin), false, origin);
    }
  });

  for (const uid of [0, 1000]) {
    it(`installs from an empty home, preserves source history and confirms the service and Hub (uid ${uid})`, { skip: process.platform !== 'linux' }, async (t) => {
      const m = await machine(t, { uid, arch: uid === 0 ? 'x64' : 'arm64' });
      const { stdout, stderr } = await m.execute();
      assert.match(stdout, /The Leader, Desk and terminal support are ready/);
      assert.doesNotMatch(stdout + stderr, new RegExp(token));
      const tokenPath = join(m.home, '.boss/hub-node.token');
      assert.equal(readFileSync(tokenPath, 'utf8'), token + '\n');
      assert.equal(statSync(tokenPath).mode & 0o777, 0o600);
      const config = JSON.parse(readFileSync(join(m.home, '.boss/config.json'), 'utf8'));
      assert.equal(config.projects[0].cwd, join(m.home, 'projects'));
      const checkout = join(m.home, '.local/share/boss-agent');
      assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: checkout, encoding: 'utf8' }), '');
      assert.deepEqual(readdirSync(join(checkout, '.tmp')), []);
      const commands = readFileSync(m.log, 'utf8');
      assert.match(commands, /pnpm install --frozen-lockfile --prod=false/);
      // Shells need tmux 3.4 or newer; the gateway then installs their host itself.
      assert.match(commands, /apt-get install -y --no-install-recommends .* tmux util-linux ncurses-bin$/m);
      assert.match(commands, /scripts\/dependencies.mjs --node/);
      assert.match(commands, /scripts\/install.mjs --integrate --role node/);
      assert.ok(commands.indexOf('dependencies.mjs') < commands.indexOf('pnpm install'));
      assert.match(commands, /loginctl enable-linger fixture/);
      assert.match(commands, /systemctl --user enable --now boss-desk boss-leader/);
      assert.match(readFileSync(join(m.home, '.profile'), 'utf8'), /boss-node\/bin/);
      assert.match(readFileSync(join(m.home, '.bashrc'), 'utf8'), /boss-node\/bin/);
    });
  }

  for (const failure of [{ refused: true }, { badChecksum: true }, { failBuild: true }, { failDependencies: true }]) {
    it(`fails without configuring or starting a Node on ${Object.keys(failure)[0]}`, { skip: process.platform !== 'linux' }, async (t) => {
      const m = await machine(t, failure);
      await assert.rejects(m.execute(), (error: any) => {
        assert.doesNotMatch(error.stdout + error.stderr, /The Leader, Desk and terminal support are ready/);
        assert.doesNotMatch(error.stdout + error.stderr, new RegExp(token));
        return true;
      });
      assert.equal(existsSync(join(m.root, 'started')), false);
      assert.equal(existsSync(join(m.home, '.boss/config.json')), false);
      assert.equal(existsSync(join(m.home, '.boss/hub-node.token')), false);
    });
  }

  it('refuses existing config before installing anything, and safely saves a replacement token', { skip: process.platform !== 'linux' }, async (t) => {
    const m = await machine(t);
    mkdirSync(join(m.home, '.boss'));
    const path = join(m.home, '.boss/config.json');
    writeFileSync(path, 'existing config');
    await assert.rejects(m.execute());
    assert.equal(readFileSync(path, 'utf8'), 'existing config');
    assert.equal(readFileSync(m.log, 'utf8'), '');
    const value = "bal_'$(touch should-not-exist)`literal`";
    const result = await run('/bin/bash', ['-c', saveNodeToken(value)], { env: m.env, cwd: m.root });
    assert.equal(result.stdout + result.stderr, '');
    assert.equal(readFileSync(join(m.home, '.boss/hub-node.token'), 'utf8'), value + '\n');
    assert.equal(existsSync(join(m.root, 'should-not-exist')), false);
  });
});
