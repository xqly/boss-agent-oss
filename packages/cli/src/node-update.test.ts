import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { type UpdateProgress } from '@boss/protocol';
import { loadConfig } from '@boss/daemon';
import { NodeUpdater } from './node-update.js';

const { runRemoteUpdate, writeState, hubRequest, loggedProcess } = await import(new URL('../../../scripts/remote-update.mjs', import.meta.url).href);
const target = 'b'.repeat(40);
function fixture(platform: 'linux' | 'darwin' = 'linux') {
  const root = mkdtempSync(join(tmpdir(), 'update-worker-'));
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify({ projects: [{ name: 'app', cwd: root }], hub: { url: 'http://127.0.0.1:1', tokenPath: join(root, 'node.token') } }));
  const config = loadConfig(configPath, { BOSS_HOME: root });
  const progress: UpdateProgress[] = [];
  const calls: Array<{ command: string; args: string[] }> = [];
  let busy = false;
  let alive = true;
  let job = '';
  const options = {
    config, root, platform, build: { commit: 'a'.repeat(40), dirty: false }, busy: () => busy,
    publish: (value: UpdateProgress) => progress.push(value), preflight: async () => {},
    run: async (command: string, args: string[]) => {
      calls.push({ command, args });
      if (command === 'systemctl') return alive ? 'active\n' : 'inactive\n';
      if (args.includes('print')) return alive ? 'state = running' : 'state = exited';
      if (command === 'systemd-run') job = args.at(-1)!;
      if (args.includes('bootstrap')) {
        const plist = readFileSync(args.at(-1)!, 'utf8');
        job = [...plist.matchAll(/<string>([^<]+)<\/string>/g)].at(-1)![1]!;
      }
      return '';
    },
  };
  const updater = new NodeUpdater(options);
  return { root, options, updater, progress, calls, setBusy: (value: boolean) => { busy = value; }, setAlive: (value: boolean) => { alive = value; }, job: () => job };
}

for (const platform of ['linux', 'darwin'] as const) describe(`Node updater under ${platform}`, () => {
  it('launches an independent supervisor with private state and coordinates a final idle check', async () => {
    const f = fixture(platform);
    const update_id = randomUUID();
    await f.updater.accept({ type: 'node.update', ts: Date.now(), update_id, commit: target });
    assert.ok(f.job());
    assert.equal(statSync(f.job()).mode & 0o777, 0o600);
    assert.equal(f.updater.updating, true);
    const spec = JSON.parse(readFileSync(f.job(), 'utf8'));
    assert.equal(spec.configPath, f.options.config.configPath);
    assert.equal(spec.env.BOSS_HOME, f.root);
    assert.equal(spec.token, undefined);
    if (platform === 'linux') assert.ok(f.calls[0]!.args.includes('--collect'));
    else assert.match(readFileSync(join(dirname(f.job()), 'worker.plist'), 'utf8'), /<key>KeepAlive<\/key><false\/>/);
    writeState(join(dirname(f.job()), 'state.json'), { update_id, stage: 'checking', seq: 4, error_key: null, heartbeat_at: Date.now() });
    writeState(join(dirname(f.job()), 'restart-request.json'), { update_id });
    await f.updater.query(update_id);
    assert.ok(existsSync(join(dirname(f.job()), 'restart-allowed.json')));
    f.setBusy(true);
    f.updater.cancelForWork();
    assert.ok(existsSync(join(dirname(f.job()), 'cancel.json')));
    await f.updater.query(update_id);
    assert.ok(existsSync(join(dirname(f.job()), 'cancel.json')));
    assert.equal(f.progress.at(-1)!.update_id, update_id);
  });

  it('does not launch a worker for busy or concurrent requests, and recovers a dead worker after a Daemon restart', async () => {
    const f = fixture(platform);
    f.setBusy(true);
    await f.updater.accept({ type: 'node.update', ts: Date.now(), update_id: randomUUID(), commit: target });
    assert.equal(f.progress.at(-1)!.error_key, 'nodeUpdate.busy');
    assert.equal(f.calls.length, 0);
    f.setBusy(false);
    const update_id = randomUUID();
    await f.updater.accept({ type: 'node.update', ts: Date.now(), update_id, commit: target });
    await f.updater.accept({ type: 'node.update', ts: Date.now(), update_id: randomUUID(), commit: target });
    assert.equal(f.progress.at(-1)!.error_key, 'nodeUpdate.maintenance');
    const dir = dirname(f.job());
    writeState(join(dir, 'state.json'), { update_id, seq: 5, stage: 'checking', error_key: null, pid: 789, heartbeat_at: 1 });
    mkdirSync(join(f.root, '.tmp/update-services.lock'), { recursive: true });
    writeFileSync(join(f.root, '.tmp/update-services.lock/pid'), '789\n');
    writeFileSync(join(f.root, '.tmp/update-services.lock/update_id'), update_id);
    f.setAlive(false);
    const restarted = new NodeUpdater(f.options);
    await restarted.query(update_id);
    assert.equal(f.progress.at(-1)!.error_key, 'nodeUpdate.interrupted');
    assert.equal(f.progress.at(-1)!.seq, 6);
    assert.equal(restarted.updating, false);
    assert.ok(!existsSync(join(f.root, '.tmp/update-services.lock')));
  });
});

it('reports a missing local job above the Hub sequence and preserves locks when supervisor state is unknown', async () => {
  const f = fixture();
  const id = randomUUID();
  await f.updater.query(id, 50);
  assert.equal(f.progress.at(-1)!.seq, 51);
  assert.equal(f.progress.at(-1)!.error_key, 'nodeUpdate.interrupted');
  await f.updater.accept({ type: 'node.update', update_id: id, commit: target, ts: Date.now() });
  writeState(join(dirname(f.job()), 'state.json'), { update_id: id, seq: 5, stage: 'checking', error_key: null, pid: 789, heartbeat_at: 1 });
  f.options.run = async () => { throw new Error('supervisor temporarily unavailable'); };
  const restarted = new NodeUpdater({ ...f.options, build: { commit: target, dirty: false } });
  assert.equal(restarted.updating, true, 'a manual restart during checking does not end maintenance');
  await restarted.query(id);
  assert.equal(f.progress.at(-1)!.stage, 'checking');
});

describe('independent update worker', () => {
  it('authorises and downloads a job, waits for the Daemon handshake and leaves success to the Hub', async () => {
    const f = fixture();
    const update_id = randomUUID();
    await f.updater.accept({ type: 'node.update', ts: Date.now(), update_id, commit: target });
    const dir = dirname(f.job());
    let approved = false;
    let confirmed = false;
    const stages: string[] = [];
    await runRemoteUpdate(f.job(), {
      hub: {}, pollMs: 1, verifyTimeoutMs: 20,
      request: async (method: string, path: string, body?: UpdateProgress) => {
        if (path.endsWith('source.bundle')) return Buffer.from('fixture bundle');
        if (method === 'PUT') { stages.push(body!.stage); return Buffer.from('{}'); }
        approved = true;
        return Buffer.from(JSON.stringify({ update: { target_commit: target, stage: confirmed ? 'succeeded' : 'preparing' } }));
      },
      update: async (options: any) => {
        assert.ok(approved);
        assert.equal(options.source.commit, target);
        assert.equal(readFileSync(options.source.bundle, 'utf8'), 'fixture bundle');
        await options.stage('checking');
        const waiting = options.beforeRestart();
        await f.updater.query(update_id);
        await waiting;
        confirmed = true;
      },
    });
    assert.ok(stages.includes('verifying'));
    assert.ok(!stages.includes('succeeded'));
    assert.ok(!existsSync(join(dir, 'source.bundle')));
  });

  it('refuses a different Hub job before executing, and reports failures without restarting', async () => {
    const f = fixture();
    const update_id = randomUUID();
    await f.updater.accept({ type: 'node.update', ts: Date.now(), update_id, commit: target });
    let executed = false;
    await runRemoteUpdate(f.job(), {
      hub: {}, request: async () => Buffer.from(JSON.stringify({ update: { target_commit: 'c'.repeat(40), stage: 'preparing' } })),
      update: async () => { executed = true; },
    });
    assert.equal(executed, false);
    const state = JSON.parse(readFileSync(join(dirname(f.job()), 'state.json'), 'utf8'));
    assert.equal(state.error_key, 'nodeUpdate.source');
    assert.match(readFileSync(join(dirname(f.job()), 'worker.log'), 'utf8'), /nodeUpdate.source/);
  });

  it('keeps macOS package-manager children in the launchd group instead of detaching them', async () => {
    const controller = new AbortController();
    const child = Object.assign(new EventEmitter(), {
      pid: 12345, stdout: new EventEmitter(), stderr: new EventEmitter(),
      kill: (signal: string) => { assert.equal(signal, 'SIGTERM'); return true; },
    });
    const run = loggedProcess('unused', controller.signal, {
      platform: 'darwin', kill: () => assert.fail('the worker group is reaped on exit'),
      spawnProcess: (_command: string, _args: string[], options: any) => { assert.equal(options.detached, false); return child; },
    });
    const result = run('pnpm', ['build'], {});
    controller.abort();
    child.emit('close', 1);
    await assert.rejects(result);
  });

  it('bounds local command output to 1 MiB', async () => {
    const root = mkdtempSync(join(tmpdir(), 'update-log-'));
    const log = join(root, 'worker.log');
    await loggedProcess(log, new AbortController().signal)(process.execPath, ['-e', 'process.stdout.write("x".repeat(2*1024*1024))'], { cwd: root, env: process.env });
    assert.equal(statSync(log).size, 1024 * 1024);
    assert.equal(statSync(log).mode & 0o777, 0o600);
    assert.equal(typeof hubRequest, 'function');
  });
});
