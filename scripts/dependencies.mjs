import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicJson, capture, checkout, run, setupTranslator, toolsEnvironment, toolsHome } from './setup-common.mjs';

// A newer working binary is retained; a missing/older one is installed privately, never
// over a user's file. The agents are not here: a Leader gets Claude Code or Codex when
// its Boss installs one, from HQ or with `boss agent install` (ADR-0050).
export const DEPENDENCIES = {
  pnpm: { package: 'pnpm', version: '9.15.9', before: '10.0.0' },
};
// Below this, preparation downloads the latest Node 24 release privately.
const NODE_MINIMUM = '22.13.0';
const TMUX = { version: '3.5a', sha256: '16216bd0877170dfcc64157085ba9013610b12b082548c7c9542cc0103198951' };
export function atLeast(output, minimum) {
  const version = /(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/;
  const found = version.exec(output ?? '');
  const wanted = version.exec(minimum);
  if (!found || !wanted) return false;
  for (let i = 0; i < 3; i++) {
    const difference = Number(found[i + 1] ?? 0) - Number(wanted[i + 1] ?? 0);
    if (difference) return difference > 0;
  }
  if (!found[4]) return true;
  if (!wanted[4]) return false;
  const actual = found[4].split('.');
  const required = wanted[4].split('.');
  for (let i = 0; i < Math.max(actual.length, required.length); i++) {
    if (actual[i] === required[i]) continue;
    if (actual[i] === undefined) return false;
    if (required[i] === undefined) return true;
    const numeric = /^\d+$/;
    if (numeric.test(actual[i]) && numeric.test(required[i])) return Number(actual[i]) > Number(required[i]);
    if (numeric.test(actual[i]) !== numeric.test(required[i])) return !numeric.test(actual[i]);
    return actual[i] > required[i];
  }
  return true;
}
export function findExecutable(name, env) {
  for (const dir of (env.PATH ?? '').split(':').filter(Boolean)) {
    const path = join(dir, name);
    try { accessSync(path, constants.X_OK); return path; } catch { /* next directory */ }
  }
  return null;
}
function ownLink(target, path, i18n) {
  mkdirSync(resolve(path, '..'), { recursive: true });
  try {
    if (!lstatSync(path).isSymbolicLink()) throw new Error(i18n.t('setup.foreign', { path }));
    // Only this manager's links may be redirected to a new immutable release.
    if (!resolve(resolve(path, '..'), readlinkSync(path)).startsWith(resolve(path, '../..') + '/')) throw new Error(i18n.t('setup.foreign', { path }));
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = path + '.' + process.pid;
  symlinkSync(target, temporary);
  renameSync(temporary, path);
}
export async function download(url, path, sha256) {
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok || new URL(response.url).protocol !== 'https:') throw new Error(setupTranslator().t('setup.downloadInvalid', { tool: `${url} (${response.status})` }));
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256 && createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(setupTranslator().t('setup.downloadInvalid', { tool: url }));
  writeFileSync(path, bytes, { mode: 0o600 });
}

/** An installation stopped by Ctrl-C leaves its lock behind; nobody holds it once its process is gone. */
function isAbandoned(lock) {
  try {
    const pid = Number(readFileSync(join(lock, 'pid'), 'utf8'));
    if (!(pid > 0)) return false;
    process.kill(pid, 0);
    return false;
  } catch (error) { return error.code === 'ESRCH'; }
}

/** Idempotent for a complete installation, including offline updates. No agent Turns. */
export async function ensureDependencies({
  root = checkout, roles = ['node', 'hub'], env: suppliedEnv = process.env,
  platform = process.platform, arch = process.arch, uid = process.getuid?.(),
  read = capture, execute = run, fetchFile = download, i18n = setupTranslator(), log = console.log,
} = {}) {
  if (!['linux', 'darwin'].includes(platform) || !['x64', 'arm64'].includes(arch)) throw new Error(i18n.t('setup.platform', { platform, arch }));
  const env = toolsEnvironment(suppliedEnv);
  const home = toolsHome(env);
  const probe = (command, args = ['--version']) => {
    try { return read(command, args, { env, cwd: root }); } catch { return ''; }
  };
  const exec = (command, args, options = {}) => execute(command, args, { env, cwd: root, ...options });
  const nodeRole = roles.includes('node');
  const names = ['pnpm'];
  const good = (name, bin = name) => {
    const output = probe(bin);
    const spec = DEPENDENCIES[name];
    return atLeast(output, spec.version) && !(spec.before && atLeast(output, spec.before));
  };
  const tools = [['git', ['--version']], ['python3', ['--version']], ['make', ['--version']], ['c++', ['--version']],
    ...(platform === 'linux' && nodeRole ? [['flock', ['--version']], ['tic', ['-V']]] : [])];
  let missing = tools.filter(([name, args]) => !probe(name, args)).map(([name]) => name);
  const nativeNode = atLeast(probe('node'), NODE_MINIMUM) && Boolean(probe('npm'));
  const tmuxReady = !nodeRole || platform !== 'linux' || atLeast(probe('tmux', ['-V']), '3.4');
  const absent = names.filter((name) => !good(name));
  if (!missing.length && nativeNode && tmuxReady && !absent.length) return { env, roles, tools: home };

  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = join(home, 'install.lock');
  try { mkdirSync(lock); } catch { if (!isAbandoned(lock)) throw new Error(i18n.t('setup.locked', { path: lock })); }
  let scratch;
  try {
    writeFileSync(join(lock, 'pid'), String(process.pid), { mode: 0o600 });
    mkdirSync(join(root, '.tmp'), { recursive: true });
    scratch = mkdtempSync(join(root, '.tmp/dependencies-'));
    log(i18n.t('setup.dependencies'));
    // The installer requests system privilege once. Unattended updates may use
    // existing sudo authorization, but never hang waiting for a password.
    const systemPackages = async (packages) => {
      if (platform === 'darwin') {
        if (!probe('brew')) throw new Error(i18n.t('setup.systemPermission', { tools: packages.join(', ') }));
        await exec('brew', ['install', ...packages]);
      } else {
        if (!probe('apt-get')) throw new Error(i18n.t('setup.systemPermission', { tools: packages.join(', ') }));
        const prefix = uid === 0 ? [] : ['sudo', ...(process.stdin.isTTY ? [] : ['-n'])];
        if (prefix.length && !process.stdin.isTTY) {
          try { read('sudo', ['-n', 'true'], { env, cwd: root }); }
          catch { throw new Error(i18n.t('setup.systemPermission', { tools: packages.join(', ') })); }
        }
        const apt = (args) => exec(prefix[0] ?? 'apt-get', prefix.length ? [...prefix.slice(1), 'apt-get', ...args] : args);
        await apt(['update']);
        await apt(['install', '-y', '--no-install-recommends', ...packages]);
      }
    };
    if (missing.length) {
      await systemPackages(platform === 'linux'
        ? ['ca-certificates', 'curl', 'git', 'tar', 'gzip', 'python3', 'build-essential', ...(nodeRole ? ['util-linux', 'ncurses-bin', 'tmux', 'dbus-user-session'] : [])]
        : ['git', 'python', 'make']);
      missing = tools.filter(([name, args]) => !probe(name, args)).map(([name]) => name);
      if (missing.length) throw new Error(i18n.t('setup.missing', { tools: missing.join(', ') }));
    }
    if (!nativeNode) {
      const manifest = join(scratch, 'SHASUMS256.txt');
      await fetchFile('https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt', manifest);
      const pattern = new RegExp(`^([a-f0-9]{64})\\s+(node-(v24\\.[0-9.]+)-${platform}-${arch}\\.tar\\.gz)$`, 'm');
      const match = pattern.exec(readFileSync(manifest, 'utf8'));
      if (!match || !atLeast(match[3], NODE_MINIMUM)) throw new Error(i18n.t('setup.downloadInvalid', { tool: 'Node' }));
      let target = join(home, 'releases', 'node-' + match[3]);
      if (!atLeast(probe(join(target, 'bin/node')), NODE_MINIMUM) || !probe(join(target, 'bin/npm'))) {
        if (existsSync(target)) target += '-repair-' + randomUUID();
        const archive = join(scratch, match[2]);
        await fetchFile('https://nodejs.org/dist/' + match[3] + '/' + match[2], archive, match[1]);
        const staging = join(scratch, 'node');
        mkdirSync(staging);
        await exec('tar', ['-xzf', archive, '--strip-components=1', '-C', staging]);
        if (!atLeast(probe(join(staging, 'bin/node')), NODE_MINIMUM)) throw new Error(i18n.t('setup.downloadInvalid', { tool: 'Node' }));
        mkdirSync(join(home, 'releases'), { recursive: true });
        renameSync(staging, target);
      }
      for (const name of ['node', 'npm', 'npx']) ownLink(join(target, 'bin', name), join(home, 'bin', name), i18n);
    }
    for (const name of absent) {
      const spec = DEPENDENCIES[name];
      let target = join(home, 'releases', name + '-' + spec.version);
      let bin = join(target, 'bin', name);
      if (!good(name, bin)) {
        // Never npm-install over a running agent's executable. Retain old releases.
        if (existsSync(target)) {
          target += '-repair-' + randomUUID();
          bin = join(target, 'bin', name);
        }
        const staging = join(scratch, name);
        await exec('npm', ['install', '--global', '--prefix', staging, '--no-audit', '--no-fund',
          ...(spec.scripts ? ['--allow-scripts=' + spec.scripts] : []), spec.package + '@' + spec.version]);
        if (!good(name, join(staging, 'bin', name))) throw new Error(i18n.t('setup.downloadInvalid', { tool: name }));
        mkdirSync(join(home, 'releases'), { recursive: true });
        renameSync(staging, target);
      }
      ownLink(bin, join(home, 'bin', name), i18n);
    }
    if (!tmuxReady && !atLeast(probe('tmux', ['-V']), '3.4')) {
      // Ubuntu 22.04 / Debian 12 have an older tmux. Build one private version
      // instead of replacing the OS's package or assuming apt supplied 3.4.
      let target = join(home, 'releases', 'tmux-' + TMUX.version);
      if (!atLeast(probe(join(target, 'bin/tmux'), ['-V']), '3.4')) {
        if (existsSync(target)) target += '-repair-' + randomUUID();
        // --exists has no stdout: only its exit code says that the headers are here.
        let headers = false;
        try { read('pkg-config', ['--exists', 'libevent', 'ncurses'], { env, cwd: root }); headers = true; } catch { /* installed next */ }
        if (!headers || !probe('bison')) await systemPackages(['pkg-config', 'bison', 'libevent-dev', 'libncurses-dev']);
        const archive = join(scratch, 'tmux.tar.gz');
        await fetchFile(`https://github.com/tmux/tmux/releases/download/${TMUX.version}/tmux-${TMUX.version}.tar.gz`, archive, TMUX.sha256);
        await exec('tar', ['-xzf', archive, '-C', scratch]);
        const source = join(scratch, 'tmux-' + TMUX.version);
        const staging = join(scratch, 'tmux-install');
        await exec('./configure', ['--prefix=' + staging], { cwd: source });
        await exec('make', ['-j2'], { cwd: source });
        await exec('make', ['install'], { cwd: source });
        if (!atLeast(probe(join(staging, 'bin/tmux'), ['-V']), '3.4')) throw new Error(i18n.t('setup.downloadInvalid', { tool: 'tmux' }));
        mkdirSync(join(home, 'releases'), { recursive: true });
        renameSync(staging, target);
      }
      ownLink(join(target, 'bin/tmux'), join(home, 'bin/tmux'), i18n);
    }
    const failed = [...tools.filter(([name, args]) => !probe(name, args)).map(([name]) => name), ...names.filter((name) => !good(name)),
      ...(!atLeast(probe('node'), NODE_MINIMUM) ? ['node'] : []),
      ...(nodeRole && platform === 'linux' && !atLeast(probe('tmux', ['-V']), '3.4') ? ['tmux >=3.4'] : [])];
    if (failed.length) throw new Error(i18n.t('setup.missing', { tools: failed.join(', ') }));
    atomicJson(join(home, 'manifest.json'), { roles, dependencies: Object.fromEntries(names.map((name) => [name, probe(name)])) });
    return { env, roles, tools: home };
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    rmSync(lock, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await ensureDependencies({ roles: process.argv.includes('--hub') ? ['hub'] : process.argv.includes('--node') ? ['node'] : ['node', 'hub'] }); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
