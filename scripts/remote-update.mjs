import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { updateServices } from './update.mjs';

export function writeState(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value) + '\n', { mode: 0o600 });
  renameSync(temporary, path);
}

/** No redirects: a Node credential must only go to its configured Hub. */
export function hubRequest(hub, method, path, body, limit = 64 * 1024, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const url = new URL(hub.httpBase + path);
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request(url, {
      method, headers: { Authorization: `Bearer ${hub.token}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) },
      ...(hub.caPath ? { ca: readFileSync(hub.caPath) } : {}),
    }, (res) => {
      let size = 0;
      const chunks = [];
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) req.destroy(new Error('response limit'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('Hub refused update request'));
        resolve(Buffer.concat(chunks));
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('Hub request timed out')), timeoutMs);
    req.once('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(data);
  });
}

export function updateError(error) {
  const key = error?.key;
  if (typeof key === 'string' && key.startsWith('nodeUpdate.')) return key;
  return ({ 'serviceUpdate.dirty': 'nodeUpdate.dirty', 'serviceUpdate.diverged': 'nodeUpdate.diverged',
    'serviceUpdate.locked': 'nodeUpdate.locked', 'serviceUpdate.wrongCheckout': 'nodeUpdate.wrongCheckout',
    'serviceUpdate.noServices': 'nodeUpdate.unsupported', 'serviceRestart.pending': 'nodeUpdate.busy',
    'serviceUpdate.interrupted': 'nodeUpdate.interrupted' })[key] ?? 'nodeUpdate.failed';
}

export function appendLog(logPath, chunk) {
  let previous = Buffer.alloc(0);
  try { previous = readFileSync(logPath); } catch { /* first output */ }
  writeFileSync(logPath, Buffer.concat([previous, chunk]).subarray(-1024 * 1024), { mode: 0o600 });
}

/** stdout/stderr stay local, bounded together; arguments never contain a credential. */
export function loggedProcess(logPath, signal, { platform = process.platform, spawnProcess = spawn, kill = process.kill } = {}) {
  return (command, args, options) => new Promise((resolve, reject) => {
    // launchd reaps its job's process group; keep descendants in that group.
    const child = spawnProcess(command, args, { ...options, signal: undefined, detached: platform !== 'darwin', stdio: ['ignore', 'pipe', 'pipe'] });
    const append = (chunk) => appendLog(logPath, chunk);
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    let failed;
    let killTimer;
    const stop = () => {
      try {
        if (platform === 'darwin') child.kill('SIGTERM');
        else kill(-child.pid, 'SIGTERM');
      } catch { /* already ended */ }
      killTimer ??= setTimeout(() => {
        try { kill(platform === 'darwin' ? -process.pid : -child.pid, 'SIGKILL'); } catch { /* ended */ }
      }, 10_000);
    };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    child.once('error', (error) => { failed = error; });
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      clearTimeout(killTimer);
      if (signal.aborted && platform !== 'darwin') { try { kill(-child.pid, 'SIGKILL'); } catch { /* ended */ } }
      if (failed || code !== 0 || signal.aborted) reject(failed ?? new Error('update command failed'));
      else resolve();
    });
  });
}

/** The only execution entrypoint. A detached supervisor owns it, never the Daemon. */
export async function runRemoteUpdate(jobPath, deps = {}) {
  const spec = JSON.parse(readFileSync(jobPath, 'utf8'));
  const dir = dirname(jobPath);
  const statePath = join(dir, 'state.json');
  const bundle = join(dir, 'source.bundle');
  const { loadConfig } = await import('../packages/daemon/dist/index.js');
  const { parseHubLinkConfig } = await import('../packages/hub/dist/config.js');
  const { createLogger, UPDATE_ID, COMMIT_ID } = await import('../packages/protocol/dist/index.js');
  if (!UPDATE_ID.test(spec.update_id) || !COMMIT_ID.test(spec.commit)) throw new Error('invalid update job');
  const env = { ...process.env, ...spec.env };
  const config = loadConfig(spec.configPath, env);
  const hub = deps.hub ?? parseHubLinkConfig(config.hub, { logger: createLogger({ write: () => {} }), baseDir: dirname(spec.configPath), env });
  const request = deps.request ?? ((method, path, body, limit, timeout) => hubRequest(hub, method, path, body, limit, timeout));
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  let state = { update_id: spec.update_id, stage: 'preparing', seq: 1, error_key: null, pid: process.pid, heartbeat_at: Date.now() };
  const route = `/node/v1/updates/${spec.update_id}`;
  let posting = false;
  const report = async (stage = state.stage, error_key = state.error_key) => {
    state = { ...state, stage, error_key, seq: state.seq + 1, heartbeat_at: Date.now() };
    writeState(statePath, state);
    if (posting) return;
    posting = true;
    try {
      await request('PUT', route, { update_id: state.update_id, stage, seq: state.seq, error_key });
    } catch { /* Disk state and the Daemon replay it when the Hub returns. */ }
    finally { posting = false; }
  };
  const guard = async () => {
    if (existsSync(join(dir, 'cancel.json'))) throw Object.assign(new Error(), { key: 'nodeUpdate.busy' });
    if (controller.signal.aborted) throw Object.assign(new Error(), { key: 'nodeUpdate.interrupted' });
  };
  const deadlineTimer = setTimeout(() => controller.abort(), 30 * 60_000);
  const heartbeat = setInterval(() => void report(), 10_000);
  const cancellation = setInterval(() => {
    if (existsSync(join(dir, 'cancel.json'))) controller.abort();
  }, 200);
  try {
    // Re-authorise the exact job before any Git or dependency mutation.
    const approved = JSON.parse((await request('GET', route)).toString()).update;
    if (approved.target_commit !== spec.commit || ['failed', 'succeeded'].includes(approved.stage)) throw Object.assign(new Error(), { key: 'nodeUpdate.source' });
    await report('downloading');
    writeFileSync(bundle, await request('GET', `${route}/source.bundle`, undefined, 32 * 1024 * 1024, 180_000), { mode: 0o600 });
    await guard();
    await (deps.update ?? updateServices)({
      root: spec.root, env, signal: controller.signal, source: { commit: spec.commit, bundle, update_id: spec.update_id },
      run: deps.run ?? loggedProcess(join(dir, 'worker.log'), controller.signal), guard,
      log: () => {}, stage: (stage) => report(stage),
      beforeRestart: async () => {
        writeState(join(dir, 'restart-request.json'), { update_id: spec.update_id });
        const deadline = Date.now() + 15_000;
        while (!existsSync(join(dir, 'restart-allowed.json'))) {
          await guard();
          if (Date.now() >= deadline) throw Object.assign(new Error(), { key: 'nodeUpdate.interrupted' });
          await delay(100);
        }
        await guard();
      },
    });
    await report('verifying');
    const deadline = Date.now() + (deps.verifyTimeoutMs ?? 120_000);
    let confirmed = false;
    while (Date.now() < deadline && !controller.signal.aborted) {
      try {
        const response = JSON.parse((await request('GET', route)).toString());
        if (response.update.stage === 'succeeded') { confirmed = true; break; }
      } catch { /* The Hub may be restarting too. */ }
      await delay(deps.pollMs ?? 1_000);
    }
    // Success belongs to the Hub after a fresh hello and inventory, never this worker.
    await report(confirmed ? 'verifying' : 'unconfirmed');
  } catch (error) {
    let message = String(error?.message ?? error);
    if (hub.token) message = message.split(hub.token).join('[redacted]');
    appendLog(join(dir, 'worker.log'), Buffer.from(JSON.stringify({ stage: state.stage, error_key: updateError(error), message }) + '\n'));
    await report('failed', existsSync(join(dir, 'cancel.json')) ? 'nodeUpdate.busy' : updateError(error));
  } finally {
    clearTimeout(deadlineTimer);
    clearInterval(heartbeat);
    clearInterval(cancellation);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
    rmSync(bundle, { force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runRemoteUpdate(process.argv[2]).catch(() => { process.exitCode = 1; });
}
