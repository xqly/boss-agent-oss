#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertNoPendingApprovals, restartServices } from './restart.mjs';
import { SERVICES } from './setup-common.mjs';

const checkout = realpathSync(fileURLToPath(new URL('../', import.meta.url)));

// The updater must start even when dist/ is absent, and retain its messages while
// switching branches replaces the source files. Only catalog strings and the
// one/other approval message are needed during this bootstrap.
function scriptTranslator() {
  const dir = join(checkout, 'packages/i18n/locales');
  const tags = readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5));
  const wanted = new Intl.Locale(Intl.DateTimeFormat().resolvedOptions().locale).maximize();
  const language = tags.find((tag) => tag.toLowerCase() === wanted.baseName.toLowerCase()) ??
    tags.find((tag) => {
      const candidate = new Intl.Locale(tag).maximize();
      return candidate.language === wanted.language && candidate.script === wanted.script;
    }) ?? 'en';
  const english = JSON.parse(readFileSync(join(dir, 'en.json'), 'utf8'));
  const own = language === 'en' ? english : JSON.parse(readFileSync(join(dir, `${language}.json`), 'utf8'));
  const lookup = (catalog, key) => key.split('.').reduce((value, part) => value?.[part], catalog);
  return {
    t(key, params = {}) {
      let text = lookup(own, key) ?? lookup(english, key) ?? key;
      if (typeof text === 'object') text = (params.count === 1 ? text.one : text.other) ?? text.other;
      return text.replace(/\{(\w+)\}/g, (placeholder, name) => params[name] === undefined ? placeholder : String(params[name]));
    },
  };
}

function runProcess(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: 'inherit' });
    let failure;
    child.once('error', (error) => { failure = error; });
    child.once('close', (code) => {
      if (failure || code !== 0) reject(failure ?? Object.assign(new Error(), { status: code }));
      else resolve();
    });
  });
}

/** Whether a service definition starts this checkout's CLI. */
export function runsCheckout(definition, cli) {
  const escapedCli = cli.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s="])${escapedCli}(?=$|[\\s;"])`).test(definition);
}

/**
 * The Node a service runs this checkout's CLI with: the first word of its command,
 * as integration reads it (prepare.mjs), or null when the command names none.
 * `definition` is `systemctl show` output on Linux and `launchctl print` on macOS.
 */
export function serviceInterpreter(definition, cli, platform = process.platform) {
  const words = platform === 'linux'
    ? /^ExecStart=\{.*?\bargv\[\]=(.*?) ; /m.exec(definition)?.[1]?.split(' ') ?? []
    : (/^\s*arguments = \{\n([\s\S]*?)\n\s*\}/m.exec(definition)?.[1] ?? '').split('\n').map((word) => word.trim()).filter(Boolean);
  return words.indexOf(cli) > 0 && isAbsolute(words[0]) ? words[0] : null;
}

/**
 * Update this checkout to the freshly fetched main commit, then restart every
 * installed Boss Agent service that actually runs from it. Install or build failures
 * never submit a restart. No compiled Boss Agent modules are imported into this
 * process.
 *
 * `hubOnly` looks at and restarts the Hub alone, even when a Node runs from the
 * same checkout. `targetCommit` deploys exactly that commit of origin/main, never
 * a later one. `updateId` names the job in the lock, so that only its own lock is
 * ever removed after its worker dies.
 */
export async function updateServices({
  root = checkout,
  platform = process.platform,
  uid = process.getuid?.(),
  env = process.env,
  signal,
  source,
  hubOnly = false,
  node,
  targetCommit,
  updateId,
  preflightOnly = false,
  stage = async () => {},
  guard = async () => {},
  beforeRestart = async () => {},
  capture = (command, args, options) => execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
    ...options,
  }),
  run = runProcess,
  names,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  i18n = scriptTranslator(),
  log = console.log,
} = {}) {
  names ??= SERVICES;
  const units = { node: names.node, hub: names.hub };
  const labels = { node: names.labels.node, hub: names.labels.hub };
  const runtimeUnit = names.runtime;
  const fail = (key, params) => Object.assign(new Error(i18n.t(key, params)), { key, params });
  const commandError = (command, args) => fail('serviceRestart.commandFailed', { command: [command, ...args].join(' ') });
  const checkSignal = () => {
    if (signal?.aborted) throw fail('serviceUpdate.interrupted');
  };
  const read = (command, args, extra = {}) => {
    checkSignal();
    try {
      return capture(command, args, { cwd: root, env, ...extra });
    } catch {
      throw commandError(command, args);
    }
  };
  const probe = (command, args) => {
    checkSignal();
    try {
      return { code: 0, output: capture(command, args, { cwd: root, env }) };
    } catch (error) {
      if (Number.isInteger(error.status)) return { code: error.status, output: '' };
      throw commandError(command, args);
    }
  };
  const childEnv = { ...env };
  if (source) childEnv.CI = 'true';
  const execute = async (command, args, processEnv = childEnv) => {
    checkSignal();
    await guard();
    try {
      await run(command, args, { cwd: root, env: processEnv, ...(signal ? { signal } : {}) });
    } catch {
      if (signal?.aborted) throw fail('serviceUpdate.interrupted');
      throw commandError(command, args);
    }
  };
  const assertClean = () => {
    if (read('git', ['status', '--porcelain=v1', '--untracked-files=all']).trim()) {
      throw fail('serviceUpdate.dirty');
    }
  };
  const cli = join(root, 'packages/cli/dist/main.js');
  const nodeEnv = node ? { ...childEnv, ...(node.user_home ? { HOME: node.user_home } : {}), BOSS_CONFIG: node.config_path, BOSS_HOME: node.home } : childEnv;
  const status = async () => JSON.parse(read(node?.interpreter ?? process.execPath, [cli, 'status', '--json'], { env: nodeEnv }));
  const assertIdle = async () => {
    await assertNoPendingApprovals(status, i18n);
    const report = await status();
    if (report.runtimeRunning && report.runtimePinned) return;
    if (!Array.isArray(report.sessions)) throw fail('nodeUpdate.failed');
    if (report.sessions.some((session) => ['starting', 'working', 'parked'].includes(session.state))) throw fail('nodeUpdate.busy');
  };
  // A Node installed before the independent Runtime runs as one service. Only a
  // stock systemd definition can be converted here: a custom argument, variable
  // or drop-in would have to be carried into the Runtime's unit by hand.
  const legacyNode = (report) => !source && !(report.runtimeRunning && report.runtimePinned);
  const adoption = (definition, report) => {
    const argv = /^ExecStart=\{.*?\bargv\[\]=(.*?) ; /m.exec(definition)?.[1]?.split(' ') ?? [];
    const config = argv[3] === '--config' && argv.length === 5 ? [argv[3], argv[4]] : [];
    const custom = (/^Environment=(.*)$/m.exec(definition)?.[1] ?? '').split(' ').filter(Boolean)
      .some((entry) => !/^(NODE_ENV|PATH)=/.test(entry));
    if (platform !== 'linux' || report.runtimeRunning || argv[1] !== cli || argv[2] !== 'start' || argv.length !== 3 + config.length ||
        custom || /^(EnvironmentFiles|DropInPaths)=.*\S/m.test(definition)) {
      throw fail('recovery.installRequired');
    }
    return { node: argv[0], config };
  };
  // The restart that follows is one service-manager job: it stops the old Node,
  // starts the Runtime its new definition wants, then the gateway. It finishes even
  // if this updater dies with the Node, as it does when a managed agent runs it.
  // Stopping the old Node ends the turns it is running; the Runtime settles those
  // Sessions when it starts and their conversations continue from the next message.
  const adoptRuntime = async (definition) => {
    await assertNoPendingApprovals(status, i18n);
    const { node, config } = adoption(definition, await status());
    log(i18n.t('serviceUpdate.adopting'));
    // Staging copies the built workspace and snapshots the database.
    read(node, [cli, 'service', '--install', ...config], { timeout: 600_000 });
    read('systemctl', ['--user', 'daemon-reload']);
    if (probe('systemctl', ['--user', 'is-enabled', '--quiet', units.node]).code === 0) {
      read('systemctl', ['--user', 'enable', runtimeUnit]);
    }
  };
  // The pinned Runtime is away for a few seconds twice in an update's life: when
  // adoption first starts it, and when it switches to a staged release, which it
  // does once idle by exiting for its service manager to start it again. Staging
  // waits for a Runtime that is idle then; one with work switches later. A status
  // read in between finds no Daemon, which `boss status` reports by exiting 1, or
  // fails while the new Runtime opens and migrates the database. Until the wait
  // runs out that is a Runtime still starting, not a failed update. The report it
  // returns is the first one read with the Runtime back.
  const runtimeReady = async () => {
    for (let attempt = 0; ; attempt++) {
      let report = {};
      try {
        report = await status();
      } catch (error) {
        if (error.key === 'serviceUpdate.interrupted') throw error;
      }
      if (report.runtimeRunning && report.runtimePinned) return report;
      if (attempt >= 30) throw fail('serviceUpdate.runtimeNotReady', { service: runtimeUnit });
      await sleep(1000);
    }
  };
  if (source && (!/^[a-f0-9]{40}$/.test(source.commit) || !source.bundle)) throw fail('nodeUpdate.source');
  if (targetCommit !== undefined && (source || !/^[a-f0-9]{40}$/.test(targetCommit))) throw fail('hubUpdate.targetMoved');

  if (platform !== 'linux' && platform !== 'darwin') {
    throw fail('serviceRestart.unsupportedPlatform', { platform });
  }
  if (realpathSync(read('git', ['rev-parse', '--show-toplevel']).trim()) !== realpathSync(root)) {
    throw fail('serviceUpdate.wrongRepository');
  }
  assertClean();

  const lock = join(root, '.tmp/update-services.lock');
  // A preflight only looks. Killed half-way, it must not leave a lock behind.
  if (preflightOnly) {
    if (existsSync(lock)) throw fail('serviceUpdate.locked', { path: lock });
  } else {
    mkdirSync(join(root, '.tmp'), { recursive: true });
    try {
      mkdirSync(lock, { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') throw fail('serviceUpdate.locked', { path: lock });
      throw error;
    }
  }

  try {
    if (!preflightOnly) {
      writeFileSync(join(lock, 'pid'), `${process.pid}\n`, { mode: 0o600 });
      const lockId = source?.update_id ?? updateId;
      if (lockId) writeFileSync(join(lock, 'update_id'), lockId, { mode: 0o600 });
    }
    const services = [];
    const interpreters = [];
    let nodeDefinition = '';
    for (const target of hubOnly ? ['hub'] : ['hub', 'node']) {
      const service = platform === 'linux' ? units[target] : `gui/${uid}/${labels[target]}`;
      let definition;
      if (platform === 'linux') {
        definition = read('systemctl', ['--user', 'show', '--property=LoadState', '--property=ExecStart',
          '--property=Environment', '--property=EnvironmentFiles', '--property=DropInPaths', service]);
        const state = /^LoadState=(.*)$/m.exec(definition)?.[1]?.trim();
        if (state === 'not-found') continue;
        if (state !== 'loaded') throw fail('serviceRestart.unavailable', { service, state: state ?? '?' });
      } else {
        const result = probe('launchctl', ['print', service]);
        if (result.code !== 0) continue;
        definition = result.output;
      }
      const matches = runsCheckout(definition, cli);
      if (source && target === 'hub') {
        if (matches) throw fail('nodeUpdate.sharedCheckout');
        continue;
      }
      if (!matches) throw fail('serviceUpdate.wrongCheckout', { service, path: root });
      services.push(target);
      interpreters.push(serviceInterpreter(definition, cli, platform));
      if (target === 'node') nodeDefinition = definition;
    }
    if (services.length === 0) throw fail('serviceUpdate.noServices');
    log(i18n.t('serviceUpdate.selected', { services: services.map((name) => units[name]).join(', ') }));

    // Check the currently deployed code when available, then check again through
    // the newly built CLI immediately before restarting. Each is a fresh process.
    if (source) await assertIdle();
    else if (services.includes('node') && existsSync(cli)) {
      await assertNoPendingApprovals(status, i18n);
      // Refuse an installation that needs the manual migration before changing it.
      const report = await status();
      if (legacyNode(report)) adoption(nodeDefinition, report);
    }

    const branch = probe('git', ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (branch.code !== 0) throw fail('serviceUpdate.detached');
    if (preflightOnly) return { commit: read('git', ['rev-parse', 'HEAD']).trim(), services };
    log(i18n.t('serviceUpdate.fetching'));
    if (source) {
      await execute('git', ['fetch', '--no-tags', source.bundle, 'HEAD']);
      if (read('git', ['rev-parse', 'FETCH_HEAD^{commit}']).trim() !== source.commit) throw fail('nodeUpdate.source');
    } else {
      await execute('git', ['fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
    }
    let commit = source ? source.commit : read('git', ['rev-parse', 'refs/remotes/origin/main^{commit}']).trim();
    // Deploy exactly what was confirmed, as long as main still contains it.
    if (targetCommit) {
      if (probe('git', ['merge-base', '--is-ancestor', targetCommit, commit]).code !== 0) throw fail('hubUpdate.targetMoved');
      commit = targetCommit;
    }
    // A clean feature branch is retained, but its commits must not be discarded.
    if (source && probe('git', ['merge-base', '--is-ancestor', 'HEAD', commit]).code !== 0) throw fail('nodeUpdate.diverged');
    assertClean();
    const localMain = probe('git', ['show-ref', '--verify', '--quiet', 'refs/heads/main']);
    if (localMain.code === 0) {
      const ancestor = probe('git', ['merge-base', '--is-ancestor', 'refs/heads/main', commit]);
      if (ancestor.code === 1) throw fail('serviceUpdate.diverged');
      if (ancestor.code !== 0) throw commandError('git', ['merge-base', '--is-ancestor', 'refs/heads/main', commit]);
      read('git', ['switch', 'main']);
      read('git', ['merge', '--ff-only', '--no-edit', commit]);
    } else if (localMain.code === 1) {
      read('git', source || targetCommit ? ['switch', '--create', 'main', commit] : ['switch', '--create', 'main', '--track', 'origin/main']);
      if (targetCommit) read('git', ['branch', '--set-upstream-to=origin/main', 'main']);
    } else {
      throw commandError('git', ['show-ref', '--verify', '--quiet', 'refs/heads/main']);
    }

    const assertRevision = () => {
      if (read('git', ['rev-parse', 'HEAD']).trim() !== commit ||
          read('git', ['symbolic-ref', '--quiet', '--short', 'HEAD']).trim() !== 'main') {
        throw fail('serviceUpdate.revisionChanged');
      }
      assertClean();
    };
    assertRevision();
    log(i18n.t('serviceUpdate.installing', { commit: commit.slice(0, 12) }));
    // pnpm and the install scripts of native modules (better-sqlite3, node-pty) run on
    // the first `node` on PATH, and fetch or compile for it. Put the services' own first,
    // or a module built for another Node stops them at the restart. Services on
    // different Nodes cannot share one build, so they get the PATH as it is.
    let buildEnv = childEnv;
    const interpreter = interpreters.every((path) => path && path === interpreters[0]) ? interpreters[0] : null;
    if (interpreter && childEnv.PATH) {
      const bin = join(lock, 'bin');
      mkdirSync(bin, { recursive: true, mode: 0o700 });
      symlinkSync(interpreter, join(bin, 'node'));
      buildEnv = { ...childEnv, PATH: [bin, ...childEnv.PATH.split(delimiter)].join(delimiter) };
      log(i18n.t('serviceUpdate.interpreter', { node: interpreter }));
    }
    await stage('installing');
    await execute('pnpm', ['install', '--frozen-lockfile', '--prod=false'], buildEnv);
    log(i18n.t('serviceUpdate.building'));
    // CI tests every pull request and push to main, so the update only builds.
    // The Hub protocol still names this stage 'checking'.
    await stage('checking');
    await execute('pnpm', ['build'], buildEnv);
    assertRevision();
    checkSignal();

    await guard();
    if (source) await assertIdle();
    const adopt = services.includes('node') && legacyNode(await status());
    const staged = services.includes('node') && !adopt;
    if (staged) await execute(node?.interpreter ?? process.execPath, [cli, 'desk', 'stage'], nodeEnv);
    await beforeRestart();
    await stage('restarting');
    if (adopt) await adoptRuntime(nodeDefinition);
    // `boss desk stage` has seen an idle Desk through its switch to the release
    // just staged. One that had work then may finish and switch at any moment, so the
    // last check before the restart still waits for a Runtime that is away rather
    // than failing, and then uses that one fresh report. A switch that only begins
    // after it does no harm: the restarted gateway waits for its Runtime, and pending
    // Approvals carry across.
    const ready = staged ? await runtimeReady() : null;
    await guard();
    await restartServices(services.length === 2 ? 'all' : services[0], {
      platform, uid, i18n, log, names, status: ready ? async () => ready : status,
      run: (command, args) => read(command, args),
    });
    if (adopt) await runtimeReady();
    log(i18n.t('serviceUpdate.updated', { commit: commit.slice(0, 12), services: services.map((name) => units[name]).join(', ') }));
    return { commit, services };
  } finally {
    if (!preflightOnly) rmSync(lock, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const i18n = scriptTranslator();
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    console.log(i18n.t('serviceUpdate.usage'));
  } else if (argv.length > 0) {
    console.error(i18n.t('serviceUpdate.usage'));
    process.exitCode = 2;
  } else {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      await updateServices({ i18n, signal: controller.signal });
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    } finally {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
  }
}
