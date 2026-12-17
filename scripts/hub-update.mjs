import { execFile, execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { appendLog, loggedProcess, writeState } from './remote-update.mjs';
import { updateServices } from './update.mjs';
import { localNodeDeployment, sameLocalNode } from './local-node-update.mjs';
import { SERVICES } from './setup-common.mjs';

// Nothing from packages/*/dist is imported: this process rebuilds them while it runs.
const checkout = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const COMMIT = /^[a-f0-9]{40}$/;
const UPDATE = /^[a-f0-9-]{36}$/;
/** The `hubUpdate.*` catalog keys a job or a check may report. Mirrors HUB_UPDATE_ERRORS in packages/hub. */
export const HUB_UPDATE_ERRORS = [
  'unsupported', 'notService', 'running', 'nodeUpdating', 'dirty', 'detached', 'diverged', 'locked', 'wrongCheckout',
  'pnpmMissing', 'fetchFailed', 'targetMoved', 'installFailed', 'buildFailed', 'restartFailed', 'changed', 'wrongBuild',
  'interrupted', 'failed', 'nodeBusy', 'nodeUnavailable', 'nodeWrongBuild', 'nodeUnconfirmed',
];
// A credential prompt has no terminal to wait for, and a stalled transfer must not
// hold the update for the whole of its time limit.
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_HTTP_LOW_SPEED_LIMIT: '1000', GIT_HTTP_LOW_SPEED_TIME: '60' };

/** Only catalog keys leave this process: never a command's output. */
export function hubUpdateError(error, stage) {
  const key = error?.key;
  if (typeof key === 'string' && key.startsWith('hubUpdate.') && HUB_UPDATE_ERRORS.includes(key.slice('hubUpdate.'.length))) return key;
  const mapped = {
    'serviceUpdate.dirty': 'hubUpdate.dirty',
    'serviceUpdate.detached': 'hubUpdate.detached',
    'serviceUpdate.diverged': 'hubUpdate.diverged',
    'serviceUpdate.locked': 'hubUpdate.locked',
    'serviceUpdate.wrongCheckout': 'hubUpdate.wrongCheckout',
    'serviceUpdate.wrongRepository': 'hubUpdate.wrongCheckout',
    'serviceUpdate.noServices': 'hubUpdate.notService',
    'serviceUpdate.revisionChanged': 'hubUpdate.changed',
    'serviceUpdate.interrupted': 'hubUpdate.interrupted',
    'serviceUpdate.runtimeNotReady': 'hubUpdate.nodeUnavailable',
    'serviceRestart.unavailable': 'hubUpdate.notService',
    'serviceRestart.unsupportedPlatform': 'hubUpdate.unsupported',
  }[key];
  if (mapped) return mapped;
  if (key === 'serviceRestart.commandFailed' && /^git fetch\b/.test(String(error.params?.command ?? ''))) return 'hubUpdate.fetchFailed';
  if (key === 'serviceRestart.commandFailed' && /\b(?:runtime|desk) stage$/.test(String(error.params?.command ?? ''))) return 'hubUpdate.nodeUnavailable';
  return { installing: 'hubUpdate.installFailed', checking: 'hubUpdate.buildFailed', restarting: 'hubUpdate.restartFailed' }[stage] ?? 'hubUpdate.failed';
}

const output = (command, args, options = {}) => new Promise((resolve, reject) => {
  execFile(command, args, { encoding: 'utf8', timeout: 10_000, ...options }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
});

/** The installed Hub service's main process, or null when it has none. */
export async function hubServicePid({ platform = process.platform, uid = process.getuid?.(), run = output, names = SERVICES } = {}) {
  try {
    if (platform === 'linux') return Number((await run('systemctl', ['--user', 'show', '--property=MainPID', '--value', names.hub])).trim()) || null;
    return Number(/\bpid = (\d+)/.exec(await run('launchctl', ['print', `gui/${uid}/${names.labels.hub}`]))?.[1]) || null;
  } catch {
    return null;
  }
}

/**
 * What an update would deploy. It changes nothing but origin/main's tracking ref,
 * and the Hub runs it as a child process so that its own event loop never waits on
 * Git or the service manager.
 */
export async function checkHubUpdate({
  root = checkout,
  build = null,
  env = process.env,
  platform = process.platform,
  uid = process.getuid?.(),
  capture = (command, args, options) => execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
    ...options,
  }),
  fetch = (args, options) => output('git', args, { ...options, timeout: 120_000 }),
  localNode = localNodeDeployment,
} = {}) {
  const fail = (name) => Object.assign(new Error(name), { key: `hubUpdate.${name}` });
  const gitEnv = { ...env, ...GIT_ENV };
  await updateServices({ root, env: gitEnv, platform, uid, hubOnly: true, preflightOnly: true, capture, log: () => {} });
  try {
    capture('pnpm', ['--version'], { cwd: root, env });
  } catch {
    throw fail('pnpmMissing');
  }
  try {
    await fetch(['fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main'], { cwd: root, env: gitEnv });
  } catch {
    throw fail('fetchFailed');
  }
  const git = (...args) => capture('git', args, { cwd: root, env: gitEnv }).trim();
  const ok = (...args) => {
    try {
      capture('git', args, { cwd: root, env: gitEnv });
      return true;
    } catch {
      return false;
    }
  };
  const target = git('rev-parse', 'refs/remotes/origin/main^{commit}');
  if (ok('show-ref', '--verify', '--quiet', 'refs/heads/main') && !ok('merge-base', '--is-ancestor', 'refs/heads/main', target)) {
    throw fail('diverged');
  }
  // Count from what is running. A build without an identity counts from HEAD.
  const base = build && COMMIT.test(build) && ok('cat-file', '-e', `${build}^{commit}`) ? build : git('rev-parse', 'HEAD');
  const commits = git('log', '--no-merges', '-n', '20', '--format=%H%x1f%s%x1e', `${base}..${target}`)
    .split('\x1e').map((entry) => entry.trim()).filter(Boolean)
    .map((entry) => {
      const [commit, subject = ''] = entry.split('\x1f');
      return { commit, subject };
    });
  const behind = Number(git('rev-list', '--count', '--no-merges', `${base}..${target}`));
  const branch = ok('symbolic-ref', '--quiet', '--short', 'HEAD') ? git('symbolic-ref', '--quiet', '--short', 'HEAD') : null;
  // A busy Desk is no reason to refuse: it takes the staged release once it can.
  const node = await localNode({ root, env, platform, uid, capture });
  return { target: { commit: target, subject: git('log', '-1', '--format=%s', target) }, base, behind, commits, branch, shared_node: !!node, local_node: node };
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * The only entrypoint that changes the deployment. It runs in a service-manager job
 * of its own, so restarting the Hub does not stop it. While it lives, it is the only
 * writer of state.json; the restarted Hub answers through started.json.
 */
export async function runHubUpdate(jobPath, deps = {}) {
  const spec = JSON.parse(readFileSync(jobPath, 'utf8'));
  if (!UPDATE.test(spec.update_id) || !COMMIT.test(spec.commit)) throw new Error('invalid update job');
  if (spec.version === 2 && spec.shared_node !== !!spec.local_node) throw new Error('invalid local update scope');
  const dir = dirname(jobPath);
  const statePath = join(dir, 'state.json');
  const startedPath = join(dir, 'started.json');
  const logPath = join(dir, 'worker.log');
  const now = deps.now ?? Date.now;
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  let state = { version: 1, update_id: spec.update_id, stage: 'preparing', seq: 1, error_key: null, pid: process.pid, heartbeat_at: now(), updated_at: now() };
  const report = (stage = state.stage, errorKey = state.error_key) => {
    const changed = stage !== state.stage || errorKey !== state.error_key;
    state = { ...state, stage, error_key: errorKey, seq: state.seq + 1, heartbeat_at: now(), ...(changed ? { updated_at: now() } : {}) };
    writeState(statePath, state);
  };
  const note = (value) => appendLog(logPath, Buffer.from(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`));
  const servicePid = deps.servicePid ?? (() => hubServicePid());
  const node = spec.version === 2 ? spec.local_node : null;
  const inspectNode = () => (deps.localNode ?? localNodeDeployment)({ root: spec.root, env: { ...process.env, ...spec.env }, platform: process.platform, uid: process.getuid?.(),
    capture: (command, args, options) => execFileSync(command, args, { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], ...options }) });
  const changed = () => Object.assign(new Error('node changed'), { key: 'hubUpdate.nodeUnavailable' });
  // The Desk is not reserved: it keeps its interns' work and takes the staged release
  // when it can, live or once idle (ADR-0021). It is away for a moment while it
  // switches, so the last look at the shared Leader waits for it instead of failing.
  const steadyNode = async () => {
    const until = now() + (deps.nodeWaitMs ?? 30_000);
    for (;;) {
      try {
        return await inspectNode();
      } catch (error) {
        if (error.key !== 'hubUpdate.nodeUnavailable' || now() >= until || controller.signal.aborted) throw error;
        await delay(deps.pollMs ?? 1_000);
      }
    }
  };
  // The restarted Hub writes started.json once it listens. One that dies straight
  // after, as a crash loop does, must not count: it must still be the service's
  // main process a few seconds later.
  const restartedHub = async () => {
    const until = now() + (deps.verifyTimeoutMs ?? 120_000);
    while (now() < until && !controller.signal.aborted) {
      const started = readJson(startedPath);
      if (started?.update_id === spec.update_id && Number.isInteger(started.pid) && started.pid !== spec.hub_pid) {
        await delay(deps.settleMs ?? 5_000);
        if (await servicePid() === started.pid) {
          if (started.build?.commit !== spec.commit || started.build?.dirty !== false) return 'wrongBuild';
          if (!node || started.node_verified === true) return 'succeeded';
        }
      }
      await delay(deps.pollMs ?? 1_000);
    }
    return null;
  };
  const deadline = setTimeout(() => controller.abort(), deps.deadlineMs ?? 30 * 60_000);
  const heartbeat = setInterval(() => report(), deps.heartbeatMs ?? 10_000);
  try {
    if (spec.version === 2) {
      const actual = await inspectNode();
      if (node ? !sameLocalNode(node, actual) : actual !== null) throw changed();
    }
    report('downloading');
    let restartError = null;
    try {
      await (deps.update ?? updateServices)({
        root: spec.root,
        env: { ...process.env, ...spec.env, CI: 'true', ...GIT_ENV },
        signal: controller.signal,
        hubOnly: !node,
        node,
        targetCommit: spec.commit,
        updateId: spec.update_id,
        run: deps.run ?? loggedProcess(logPath, controller.signal),
        log: note,
        stage: async (stage) => report(stage),
        guard: async () => {},
        beforeRestart: async () => {
          if (node && !sameLocalNode(node, await steadyNode())) throw changed();
          rmSync(startedPath, { force: true });
        },
      });
    } catch (error) {
      // Once a restart has been asked for, only the restarted Hub can say how it went.
      if (state.stage !== 'restarting' || error.key === 'hubUpdate.nodeUnavailable') throw error;
      restartError = error;
      note({ stage: state.stage, message: String(error?.message ?? error) });
    }
    report('verifying');
    const verdict = await restartedHub();
    if (verdict === 'succeeded') report('succeeded', null);
    else if (verdict === 'wrongBuild') report('failed', 'hubUpdate.wrongBuild');
    else if (restartError) report('failed', 'hubUpdate.restartFailed');
    else report('unconfirmed', node ? 'hubUpdate.nodeUnconfirmed' : null);
  } catch (error) {
    const errorKey = hubUpdateError(error, state.stage);
    note({ stage: state.stage, error_key: errorKey, message: String(error?.message ?? error) });
    report('failed', errorKey);
  } finally {
    clearTimeout(deadline);
    clearInterval(heartbeat);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [first, build] = process.argv.slice(2);
  if (first === '--check') {
    try {
      const result = await checkHubUpdate({ build: build && build !== '-' ? build : null });
      process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
    } catch (error) {
      process.stderr.write(`${String(error?.message ?? error)}\n`);
      process.stdout.write(`${JSON.stringify({ ok: false, error_key: hubUpdateError(error, 'preparing') })}\n`);
      process.exitCode = 1;
    }
  } else if (first) {
    runHubUpdate(first).catch(() => { process.exitCode = 1; });
  } else {
    process.stderr.write('usage: hub-update.mjs --check <build-commit|-> | hub-update.mjs <job.json>\n');
    process.exitCode = 2;
  }
}
