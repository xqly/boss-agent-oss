#!/usr/bin/env node
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ensureDependencies, findExecutable } from './dependencies.mjs';
import { atomicJson, capture, checkout, run, SERVICES, setupTranslator, shellQuote, toolsEnvironment, toolsHome } from './setup-common.mjs';

/**
 * Add one owned source line; retain existing shell initialization byte for byte. `last`
 * folders go after everything else on the path, as Boss Agent's own agent copies do, so
 * an agent the Boss installed themselves comes first (ADR-0050).
 */
export function installPath({ home = homedir(), directories, first = [], last = [], remove = [], i18n = setupTranslator() }) {
  const path = join(toolsHome({ ...process.env, HOME: home }), 'environment.sh');
  const header = '# boss managed PATH v1';
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const previous = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const saved = /^# directories: (.+)$/m.exec(previous)?.[1];
  const preferred = /^# first: (.+)$/m.exec(previous)?.[1];
  const trailing = /^# last: (.+)$/m.exec(previous)?.[1];
  last = [...new Set([...last, ...(trailing ? JSON.parse(trailing) : [])])].filter((dir) => !remove.includes(dir));
  first = [...new Set([...first, ...(preferred ? JSON.parse(preferred) : [])])].filter((dir) => !remove.includes(dir) && !last.includes(dir));
  directories = [...new Set([...first, ...directories, ...(saved ? JSON.parse(saved) : [])])].filter((dir) => !remove.includes(dir) && !last.includes(dir));
  const prefix = shellQuote(directories.join(':'));
  const suffix = last.length ? shellQuote(last.join(':')) : null;
  const lines = [header, '# directories: ' + JSON.stringify(directories), '# first: ' + JSON.stringify(first),
    ...(suffix ? ['# last: ' + JSON.stringify(last)] : []),
    `case "$PATH" in ${prefix}|${prefix}:*) ;; *) PATH=${prefix}:"$PATH" ;; esac`,
    ...(suffix ? [`case ":$PATH:" in *:${suffix}:*) ;; *) PATH="$PATH":${suffix} ;; esac`] : []),
    'export PATH', ''];
  if (existsSync(path) && !readFileSync(path, 'utf8').startsWith(`${header}\n`)) throw new Error(i18n.t('setup.foreign', { path }));
  writeFileSync(path, lines.join('\n'), { mode: 0o600 });
  const line = `[ ! -f ${shellQuote(path)} ] || . ${shellQuote(path)}`;
  for (const name of ['.profile', '.bashrc', '.bash_profile', '.bash_login', '.zprofile', '.zshrc']) {
    const file = join(home, name);
    if (!existsSync(file) && ['.bash_profile', '.bash_login'].includes(name)) continue;
    const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (!before.split('\n').includes(line)) writeFileSync(file, before + '\n' + line + '\n', { mode: 0o600 });
  }
  return path;
}

/**
 * `~/.local/bin/boss`: a launcher naming the interpreter the deployment's services
 * run, which is the one installing or integrating them. A link to the CLI, as older
 * installs made, runs whichever Node the shell finds first, and the checkout's native
 * modules load only in the one they were built for, so it becomes a launcher too.
 * A foreign `boss` is left alone rather than failing the update that builds this.
 */
export function installLauncher({ root = checkout, env = process.env, node = process.execPath, i18n = setupTranslator() } = {}) {
  const cli = join(root, 'packages/cli/dist/main.js');
  try {
    writeLauncher({ path: join(env.HOME || homedir(), '.local/bin/boss'), marker: '# boss launcher v1', cli, node, i18n });
  } catch (error) {
    if (!(error instanceof LauncherForeign)) throw error;
    console.warn(error.message);
  }
}

class LauncherForeign extends Error {}

function writeLauncher({ path, marker, cli, node, i18n }) {
  const launcher = `#!/bin/sh\n${marker}\nexec ${shellQuote(node)} ${shellQuote(cli)} "$@"\n`;
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    if (lstatSync(path).isSymbolicLink()) {
      if (realpathSync(path) !== realpathSync(cli)) throw new LauncherForeign(i18n.t('setup.foreign', { path }));
    } else {
      const content = readFileSync(path, 'utf8');
      if (content === launcher) return;
      if (!content.startsWith(`#!/bin/sh\n${marker}\n`)) {
        // A user-written launcher that already runs this deployment stays theirs.
        if (content.includes(cli)) return;
        throw new LauncherForeign(i18n.t('setup.foreign', { path }));
      }
    }
  } else {
    try { lstatSync(path); throw new LauncherForeign(i18n.t('setup.foreign', { path })); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  // Renamed into place, so a shell starting the command meanwhile finds the old one or the new.
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, launcher, { mode: 0o755 });
  chmodSync(temporary, 0o755);
  renameSync(temporary, path);
}

export async function integrateNode({ configPath, root = checkout, env = process.env, policy = {}, execute = run, read = capture, platform = process.platform, i18n = setupTranslator() } = {}) {
  const { loadConfig } = await import(pathToFileURL(join(root, 'packages/daemon/dist/index.js')).href);
  const { integrateAgents } = await import(pathToFileURL(join(root, 'packages/cli/dist/agent-integrate.js')).href);
  const { runService } = await import(pathToFileURL(join(root, 'packages/cli/dist/service.js')).href);
  const config = loadConfig(configPath, env);
  if (!config.configPath) throw new Error(i18n.t('setup.configRequired'));
  const policyPath = config.configPath + '.setup.json';
  const saved = existsSync(policyPath) ? JSON.parse(readFileSync(policyPath, 'utf8')) : {};
  const settings = { observe: true, persistentTerminal: platform === 'linux', forms: false, ...saved, ...policy };
  // Each agent the Leader has, and only those: a Leader runs Claude Code, Codex, both or
  // neither, and gets an agent when its Boss installs one (ADR-0050). Codex's hook
  // feature, Boss Agent's own hooks and Codex's trust in them, its shared server, and the
  // Claude wrapper; a hook anyone else wrote is never trusted here.
  const pending = (await integrateAgents({ config, env, policy: settings, platform })).map((key) => i18n.t(key));
  if (settings.persistentTerminal && platform === 'linux') {
    const terminalUnit = SERVICES.terminal;
    const state = read('systemctl', ['--user', 'show', terminalUnit, '-p', 'LoadState', '-p', 'UnitFileState', '-p', 'ActiveState'], { env });
    if (/^LoadState=not-found$/m.test(state)) {
      runService({ terminal: true, install: true, configPath: config.configPath, env });
      await execute('systemctl', ['--user', 'enable', '--now', terminalUnit], { env });
    } else if (/^UnitFileState=enabled(?:-runtime)?$/m.test(state) && /^ActiveState=(inactive|failed)$/m.test(state)) {
      if (/^ActiveState=failed$/m.test(state)) await execute('systemctl', ['--user', 'reset-failed', terminalUnit], { env });
      await execute('systemctl', ['--user', 'start', terminalUnit], { env });
    }
  }
  installPath({ home: env.HOME || homedir(), directories: [
    ...(settings.persistentTerminal && platform === 'linux' ? [join(config.home, 'bin')] : []),
    join(toolsHome(env), 'bin'), dirname(findExecutable('node', env) ?? process.execPath), join(env.HOME || homedir(), '.local/bin'),
  ], first: settings.persistentTerminal && platform === 'linux' ? [join(config.home, 'bin')] : [],
  last: [join(toolsHome(env), 'agents', 'bin')],
  remove: settings.persistentTerminal ? [] : [join(config.home, 'bin')], i18n });
  atomicJson(policyPath, settings);
  return pending;
}

/** Validate local credentials before enabling a service that cannot start. */
export async function validateNodeConnection({ root = checkout, env = process.env, config, i18n = setupTranslator() }) {
  const { silentLogger } = await import(pathToFileURL(join(root, 'packages/protocol/dist/index.js')).href);
  const baseDir = config.configPath ? dirname(config.configPath) : config.home;
  if (config.hub) {
    const { parseHubLinkConfig } = await import(pathToFileURL(join(root, 'packages/hub/dist/config.js')).href);
    parseHubLinkConfig(config.hub, { env, baseDir, logger: silentLogger });
  } else if (config.connector) {
    const { resolveConnectorPaths } = await import(pathToFileURL(join(root, 'packages/cli/dist/connectors.js')).href);
    const raw = resolveConnectorPaths(config.connector, baseDir, env);
    const parsers = { telegram: 'parseTelegramConfig', feishu: 'parseFeishuConfig', dingtalk: 'parseDingTalkConfig' };
    if (!parsers[raw.kind]) throw new Error(i18n.t('hubConfig.kindUnsupported', { kind: raw.kind }));
    const module = await import(pathToFileURL(join(root, 'packages/connector-' + raw.kind, 'dist/index.js')).href);
    const parsed = module[parsers[raw.kind]](raw, { env, logger: silentLogger });
    const key = raw.kind === 'telegram' ? 'token' : raw.kind === 'feishu' ? 'appSecret' : 'clientSecret';
    if (!parsed[key]?.trim()) throw new Error(i18n.t('setup.credentialRequired', { path: parsed[key + 'Path'] }));
  }
}

/**
 * Installs the checkout's locked packages and builds it, all on this Node: pnpm and the
 * install scripts of native modules take the first `node` on the PATH and build for it.
 *
 * pnpm calls packages up to date that came along from another computer, or were built for
 * another Node, and their native modules load in neither. They are then installed anew,
 * unless one of `units` runs this checkout on another Node, whose modules they are.
 */
export async function buildCheckout({ root = checkout, env = process.env, units = [], execute = run, read = capture } = {}) {
  mkdirSync(join(root, '.tmp'), { recursive: true });
  const bin = mkdtempSync(join(root, '.tmp/node-'));
  try {
    symlinkSync(process.execPath, join(bin, 'node'));
    const options = { cwd: root, env: { ...env, PATH: [bin, env.PATH].join(delimiter) } };
    const packages = () => execute('pnpm', ['install', '--frozen-lockfile', '--prod=false', '--config.confirmModulesPurge=false'], options);
    const load = (name, code) => {
      try { read(process.execPath, ['-e', code], { ...options, cwd: join(root, 'packages', name) }); return true; } catch { return false; }
    };
    await packages();
    const cli = join(root, 'packages/cli/dist/main.js');
    const elsewhere = units.some((unit) => unit.includes(cli) && !unit.includes(process.execPath));
    if (!elsewhere && !(load('daemon', "new (require('better-sqlite3'))(':memory:').close()") && load('agent-claude', "require('node-pty')"))) {
      for (const directory of ['.', ...readdirSync(join(root, 'packages')).map((name) => join('packages', name))]) rmSync(join(root, directory, 'node_modules'), { recursive: true, force: true });
      await packages();
    }
    await execute('pnpm', ['build'], options);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

export async function install(options = {}) {
  const root = options.root ?? checkout;
  const i18n = options.i18n ?? setupTranslator(root);
  const role = options.role ?? 'node';
  if (!['node', 'hub'].includes(role)) throw new Error(i18n.t('setup.usage'));
  const roles = [role];
  const env = toolsEnvironment(options.env ?? process.env);
  // Imported CLI helpers and native probes must see the same PATH as services.
  process.env.PATH = env.PATH;
  const names = SERVICES;
  if (!options.integrate) {
    const home = env.HOME || homedir();
    const definitionOf = (kind) => process.platform === 'linux'
      ? join(home, '.config/systemd/user', `${names[kind]}.service`)
      : join(home, 'Library/LaunchAgents', `${names.labels[kind]}.plist`);
    const definition = definitionOf(role);
    if (existsSync(definition) && !readFileSync(definition, 'utf8').includes(join(root, 'packages/cli/dist/main.js'))) throw new Error(i18n.t('setup.foreign', { path: definition }));
    await ensureDependencies({ root, roles, env, i18n });
    await buildCheckout({ root, env, units: ['node', 'hub'].map(definitionOf).filter((path) => existsSync(path)).map((path) => readFileSync(path, 'utf8')) });
  }
  installLauncher({ root, env, i18n });
  const pending = [];
  let hubConfigPath;
  if (roles.includes('hub')) {
    const hub = await import(pathToFileURL(join(root, 'packages/cli/dist/hub.js')).href);
    const { defaultHubConfigPath, parseHubServerConfig, loadHubServerConfig } = await import(pathToFileURL(join(root, 'packages/hub/dist/config.js')).href);
    hubConfigPath = options.config ?? defaultHubConfigPath(env);
    if (!options.integrate) {
      // Initialize on loopback first; validate all externally supplied addressing
      // and certificate options together before exposing any listener.
      const initialized = await hub.runHubInit({ configPath: hubConfigPath, env });
      if (initialized.admin) console.log(i18n.t('setup.admin', initialized.admin));
      const config = JSON.parse(readFileSync(hubConfigPath, 'utf8'));
      if (options.listen) config.listen = options.listen;
      if (options['public-url']) {
        config.publicUrl = options['public-url'];
        config.allowedOrigins = [...new Set([...(config.allowedOrigins ?? []), new URL(options['public-url']).origin])];
      }
      if (options['tls-cert'] || options['tls-key']) config.tls = { cert: options['tls-cert'], key: options['tls-key'] };
      if (options.insecure) config.insecure = true;
      parseHubServerConfig(config, { configPath: hubConfigPath, env });
      atomicJson(hubConfigPath, config);
    }
    // A configuration this build rejects stops an update before the Hub restarts on it.
    loadHubServerConfig(hubConfigPath, env);
    installPath({ home: env.HOME || homedir(), directories: [join(toolsHome(env), 'bin'), dirname(findExecutable('node', env) ?? process.execPath), join(env.HOME || homedir(), '.local/bin')], i18n });
  }
  let nodeConfigPath;
  let nodeConfig;
  if (roles.includes('node')) {
    const { runInit } = await import(pathToFileURL(join(root, 'packages/cli/dist/init.js')).href);
    const { loadConfig } = await import(pathToFileURL(join(root, 'packages/daemon/dist/index.js')).href);
    if (!options.integrate) {
      const project = options.cwd ?? join(env.HOME || homedir(), 'projects');
      mkdirSync(project, { recursive: true });
      // By its real path, as the page adds one: an agent files its conversations under that.
      const initialized = runInit({ configPath: options.config, hubUrl: options['hub-url'], projectCwd: realpathSync(project), env });
      if (options['hub-url']) {
        const config = JSON.parse(readFileSync(initialized.configPath, 'utf8'));
        const tokenPath = options['token-path'] ? resolve(options['token-path']) : config.hub?.tokenPath;
        if (!tokenPath || !existsSync(tokenPath) || !readFileSync(tokenPath, 'utf8').trim()) throw new Error(i18n.t('setup.credentialRequired', { path: tokenPath ?? initialized.secretPaths[0] }));
        chmodSync(tokenPath, 0o600);
        // What the link to another HQ had of its own, such as a private CA, is not this one's.
        const hostOf = (url) => { try { return new URL(url).host; } catch { return null; } };
        config.hub = { ...(hostOf(config.hub?.url) === hostOf(options['hub-url']) ? config.hub : {}), url: options['hub-url'], tokenPath };
        atomicJson(initialized.configPath, config);
      }
      nodeConfigPath = initialized.configPath;
    } else nodeConfigPath = options.config;
    nodeConfig = loadConfig(nodeConfigPath, env);
    nodeConfigPath = nodeConfig.configPath;
    if (!options.integrate) await validateNodeConnection({ root, env, config: nodeConfig, i18n });
    const policy = {};
    if (options['no-observe']) policy.observe = false;
    if (options['no-terminal']) policy.persistentTerminal = false;
    if (options.forms) policy.forms = true;
    pending.push(...await integrateNode({ root, env, configPath: nodeConfigPath, policy, i18n }));
    pending.push(i18n.t('setup.agentLogin'));
  }
  if (!options.integrate) {
    const { runService } = await import(pathToFileURL(join(root, 'packages/cli/dist/service.js')).href);
    const isRunning = (kind) => {
      try {
        if (process.platform !== 'linux') return /\bstate = running\b/.test(capture('launchctl', ['print', `gui/${process.getuid()}/${names.labels[kind]}`], { env }));
        capture('systemctl', ['--user', 'is-active', '--quiet', names[kind]], { env });
        return true;
      } catch { return false; /* Fresh or stopped installation. */ }
    };
    const alreadyRunning = isRunning(role);
    const status = async () => {
      const { collectStatus } = await import(pathToFileURL(join(root, 'packages/cli/dist/status.js')).href);
      return collectStatus(nodeConfigPath);
    };
    if (alreadyRunning && role === 'node' && !(await status()).runtimePinned) throw new Error(i18n.t('recovery.installRequired'));
    const services = [];
    for (const entry of roles) {
      const args = { hub: entry === 'hub', configPath: entry === 'hub' ? hubConfigPath : nodeConfigPath, env };
      const definition = runService(args);
      if (!existsSync(definition.path)) runService({ ...args, install: true });
      else if (!readFileSync(definition.path, 'utf8').includes(join(root, 'packages/cli/dist/main.js'))) throw new Error(i18n.t('setup.foreign', { path: definition.path }));
      else if (entry === 'node' && definition.additional.some((runtime) => !existsSync(runtime.path))) runService({ ...args, runtime: true, install: true });
      services.push(entry === 'hub' ? names.hub : names.runtime, ...(entry === 'node' ? [names.node] : []));
    }
    if (role === 'node' && !isRunning('runtime')) {
      // A running Desk moves to a new release by itself. One that is stopped starts on this
      // one: the last it ran may need a Node that is not here any more.
      const { stageRuntimeRelease, activateRuntimeRelease } = await import(pathToFileURL(join(root, 'packages/cli/dist/runtime-release.js')).href);
      const release = stageRuntimeRelease(nodeConfig, root);
      if (release.pending) activateRuntimeRelease(nodeConfig, release.id);
    }
    if (process.platform === 'linux') {
      if (capture('loginctl', ['show-user', String(process.getuid()), '-p', 'Linger', '--value'], { env }) !== 'yes') {
        await run(process.getuid() === 0 ? 'loginctl' : 'sudo', [...(process.getuid() === 0 ? [] : ['loginctl']), 'enable-linger', String(process.getuid())], { env });
      }
      await run('systemctl', ['--user', 'daemon-reload'], { env });
      await run('systemctl', ['--user', 'enable', '--now', ...services], { env });
      for (const service of services) {
        capture('systemctl', ['--user', 'is-active', '--quiet', service], { env });
        capture('systemctl', ['--user', 'is-enabled', '--quiet', service], { env });
      }
    } else {
      const labels = roles.flatMap((entry) => entry === 'hub' ? [names.labels.hub] : [names.labels.runtime, names.labels.node]);
      for (const label of labels) {
        try { capture('launchctl', ['print', `gui/${process.getuid()}/${label}`], { env }); }
        catch { await run('launchctl', ['bootstrap', `gui/${process.getuid()}`, join(env.HOME || homedir(), 'Library/LaunchAgents', label + '.plist')], { env }); }
      }
    }
    if (alreadyRunning) {
      // An explicit rerun also applies the new build. Stage the independent Runtime
      // through its normal idle handoff; restarting only the gateway preserves work.
      if (role === 'node') await run(process.execPath, [join(root, 'packages/cli/dist/main.js'), 'desk', 'stage', '--config', nodeConfigPath], { env });
      const { restartServices } = await import('./restart.mjs');
      await restartServices(role, { i18n, status, run: (command, args) => capture(command, args, { env, timeout: 60_000 }) });
    }
    await verifyInstallation({ root, env, nodeConfigPath, hubConfigPath, i18n });
    console.log(i18n.t('setup.ready'));
  }
  if (pending.length) console.log(i18n.t('setup.authorization', { steps: [...new Set(pending)].join('\n') }));
}

export async function verifyInstallation({ root = checkout, env = process.env, nodeConfigPath, hubConfigPath, timeoutMs = 60_000, i18n = setupTranslator() }) {
  const deadline = Date.now() + timeoutMs;
  let ready = false;
  do {
    try {
      if (nodeConfigPath) {
        const { collectStatus } = await import(pathToFileURL(join(root, 'packages/cli/dist/status.js')).href);
        const status = await collectStatus(nodeConfigPath);
        if (!status.daemonRunning || !status.runtimeRunning || !status.runtimePinned) throw new Error();
        const { loadConfig } = await import(pathToFileURL(join(root, 'packages/daemon/dist/index.js')).href);
        const config = loadConfig(nodeConfigPath, env);
        if (process.platform === 'linux' && config.shells && config.hub) {
          const { shellsCheck } = await import(pathToFileURL(join(root, 'packages/cli/dist/doctor.js')).href);
          if ((await shellsCheck(config)).status !== 'ok') throw new Error();
        }
        if (config.hub) {
          const { parseHubLinkConfig } = await import(pathToFileURL(join(root, 'packages/hub/dist/config.js')).href);
          const { createLogger } = await import(pathToFileURL(join(root, 'packages/protocol/dist/index.js')).href);
          const binding = parseHubLinkConfig(config.hub, { env, baseDir: dirname(config.configPath), logger: createLogger({ write: () => {} }) });
          const { hubRequest } = await import('./remote-update.mjs');
          if (!JSON.parse((await hubRequest(binding, 'GET', '/node/v1/whoami')).toString()).online) throw new Error();
        }
      }
      if (hubConfigPath) {
        const { loadHubServerConfig } = await import(pathToFileURL(join(root, 'packages/hub/dist/config.js')).href);
        const config = loadHubServerConfig(hubConfigPath, env);
        const scheme = config.tls ? 'https:' : 'http:';
        const host = ['0.0.0.0', '::'].includes(config.listen.host) ? '127.0.0.1' : config.listen.host;
        const base = config.publicUrl ?? `${scheme}//${host.includes(':') ? '[' + host + ']' : host}:${config.listen.port}`;
        const response = await fetch(base + '/api/v1/health', { signal: AbortSignal.timeout(5000) });
        if (!response.ok || !(await response.json()).ok) throw new Error();
      }
      ready = true;
    } catch { /* services and Hub inventory are still starting */ }
    if (!ready) await delay(500);
  } while (!ready && Date.now() < deadline);
  if (!ready) throw new Error(i18n.t('setup.notReady'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: Object.fromEntries([
      ...['role', 'config', 'hub-url', 'token-path', 'public-url', 'listen', 'tls-cert', 'tls-key', 'cwd'].map((name) => [name, { type: 'string' }]),
      ...['integrate', 'insecure', 'no-observe', 'no-terminal', 'forms', 'help'].map((name) => [name, { type: 'boolean' }]),
    ]) });
    if (values.help) console.log(setupTranslator().t('setup.usage'));
    else await install(values);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
