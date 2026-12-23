import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { EventLog, loadConfig, runtimeSocketPath } from '@boss/daemon';
import { HubServer, HubStore, generateToken, hashToken, parseHubServerConfig } from '@boss/hub';
import { silentLogger } from '@boss/protocol';
import { writePtyFixture } from '../../agent-claude/dist/pty-fixture.js';
import { awaitRuntimeSwitch, pendingRuntimeRelease, runtimeDirectory, stageRuntimeRelease } from './runtime-release.js';
import { collectStatus } from './status.js';

// A local protocol fixture. It never loads native credentials or makes a model call.
const agent = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const childProcess = require('node:child_process');
if (process.argv.includes('--version')) { console.log('codex fixture'); process.exit(0); }
const root = process.env.RUNTIME_FIXTURE_HOME;
const transcript = path.join(process.env.CODEX_HOME, 'sessions', 'rollout-native-original.jsonl');
fs.mkdirSync(path.dirname(transcript), { recursive: true });
fs.writeFileSync(path.join(root, 'agent.pid'), String(process.pid));
const append = (payload) => fs.appendFileSync(transcript, JSON.stringify({timestamp:new Date().toISOString(),...payload})+'\\n');
const say = (message) => process.stdout.write(JSON.stringify(message)+'\\n');
let tool = null;
const finish = (id) => {
  append({type:'event_msg',payload:{type:'task_complete',turn_id:id,last_agent_message:'completed once'}});
  say({method:'item/completed',params:{item:{id:'tool1',type:'commandExecution',command:'pwd',status:'completed'}}});
  say({method:'turn/completed',params:{turn:{id,status:'completed'}}});
};
readline.createInterface({input:process.stdin}).on('line', (line) => {
  const m=JSON.parse(line); if(m.id===undefined) return;
  if(m.method==='thread/start'||m.method==='thread/resume') {
    if(!fs.existsSync(transcript)) append({type:'session_meta',payload:{id:'native-original'}});
    say({id:m.id,result:{thread:{id:'native-original'},model:'fixture-model'}}); return;
  }
  if(m.method==='turn/start') {
    const text=m.params.input[0].text;
    fs.appendFileSync(path.join(root,'inputs.jsonl'), JSON.stringify(text)+'\\n');
    const id='native-turn-'+Date.now();
    append({type:'event_msg',payload:{type:'user_message',turn_id:id,message:text}});
    say({id:m.id,result:{turn:{id}}}); say({method:'turn/started',params:{turn:{id}}});
    if(text.startsWith('The host or execution service restarted')) {fs.writeFileSync(path.join(root,'recovered'),'yes'); finish(id); return;}
    say({method:'item/started',params:{item:{id:'tool1',type:'commandExecution',command:'pwd',status:'inProgress'}}});
    if(text==='hold for reboot') return;
    tool=childProcess.spawn(process.execPath,['-e',"setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'done'),5000)",path.join(root,'command.done')],{stdio:'ignore'});
    fs.writeFileSync(path.join(root,'tool.pid'),String(tool.pid));
    tool.on('exit',()=>{ tool=null; finish(id); }); return;
  }
  say({id:m.id,result:m.method==='model/list'?{data:[]}: {}});
});
const stop=()=>{if(tool)tool.kill('SIGKILL');process.exit(0);};
process.on('SIGTERM',stop);process.stdin.on('end',stop);
`;

async function until(test: () => boolean | Promise<boolean>, label: string, timeout = 15_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!await test()) { if (Date.now() > deadline) throw new Error('timed out: ' + label); await new Promise((resolve) => setTimeout(resolve, 20)); }
}

async function rig(t: { after(fn: () => Promise<void>): void }, pinnedClaude = false) {
  const home = mkdtempSync(join(tmpdir(), 'runtime-process-'));
  const bin = join(home, 'codex.cjs'); writeFileSync(bin, agent, { mode: 0o755 });
  const token = generateToken('user'), nodeToken = generateToken('node');
  const store = new HubStore(join(home, 'hub.db'));
  const owner = store.addUser({ username: 'operator', role: 'user', passwordHash: 'unset' });
  store.addSignIn(hashToken(token), owner.id, Date.now() + 120_000);
  store.addNode('node', owner.id, hashToken(nodeToken));
  let hub: HubServer;
  const makeHub = (listen: string) => new HubServer({ config: parseHubServerConfig({ listen }, { configPath: join(home, 'hub.json'), env: { BOSS_HOME: home } }), store, logger: silentLogger, version: 'fixture', createWaitMs: 2000, queryTimeoutMs: 2000 });
  hub = makeHub('127.0.0.1:0'); const { url: base } = await hub.start();
  const config = join(home, 'config.json'); writeFileSync(join(home, 'node.token'), nodeToken, { mode: 0o600 });
  const fixture = pinnedClaude ? writePtyFixture(home) : null;
  const kind = fixture ? 'claude' : 'codex';
  const env = { ...process.env, BOSS_HOME: home, CODEX_HOME: join(home, 'codex-home'), RUNTIME_FIXTURE_HOME: home, ...fixture?.env };
  writeFileSync(config, JSON.stringify({ socketPath: join(home, 'hook.sock'), databasePath: join(home, 'node.db'), auditLogPath: join(home, 'audit.log'), agent: { kind, [kind]: { bin: fixture?.bin ?? bin }, titleTasks: false }, projects: [{ name: 'app', cwd: home, agent: kind }], hub: { url: base, tokenPath: 'node.token' } }));
  const loaded = loadConfig(config, env);
  const installed = pinnedClaude ? stageRuntimeRelease(loaded) : null;
  const cli = fileURLToPath(new URL('./main.js', import.meta.url));
  const processes = new Set<ChildProcess>();
  const launch = (args: string[]) => {
    const child = spawn(process.execPath, [args[0] === 'desk' && installed ? installed.entry : cli, ...args, '--config', config], { detached: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    processes.add(child); let output = '';
    child.stdout!.on('data', (chunk) => { output += chunk; }); child.stderr!.on('data', (chunk) => { output += chunk; });
    child.once('exit', () => processes.delete(child));
    return { child, output: () => output };
  };
  const stop = async (child: ChildProcess, hard = false) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    if (hard) { try { process.kill(-child.pid!, 'SIGKILL'); } catch {} }
    else child.kill('SIGTERM');
    const deadline = setTimeout(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch {} }, 5000);
    try { await exited; } finally { clearTimeout(deadline); }
  };
  t.after(async () => { for (const child of [...processes].reverse()) await stop(child); await hub.stop(); store.close(); });
  const runtime = launch(['desk', 'start']);
  const gateway = launch(['start']);
  await until(() => hub.registry.isOnline('node'), 'gateway online: ' + runtime.output() + gateway.output());
  const request = async (method: string, path: string, body?: unknown, key?: string) => {
    const response = await fetch(base + path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10_000) });
    return { status: response.status, body: await response.json() as any };
  };
  const read = <T>(fn: (log: EventLog) => T) => { const log = new EventLog(join(home, 'node.db'), { readonly: true }); try { return fn(log); } finally { log.close(); } };
  return { home, runtime, gateway, launch, stop, request, read, store, fixture, config, loaded, installed, get hub() { return hub; }, restartHub: async () => { await hub.stop(); hub = makeHub(new URL(base).host); await hub.start(); } };
}

it('keeps a real agent and its command alive through gateway and Hub process restarts', { timeout: 30_000 }, async (t) => {
  const r = await rig(t);
  const created = await r.request('POST', '/api/v1/nodes/node/sessions', { project: 'app', agent: 'codex', prompt: 'long command' }, 'task-once');
  assert.equal(created.status, 201, JSON.stringify(created));
  await until(() => existsSync(join(r.home, 'tool.pid')), 'long command started');
  const agentPid = Number(readFileSync(join(r.home, 'agent.pid'), 'utf8'));
  const toolPid = Number(readFileSync(join(r.home, 'tool.pid'), 'utf8'));
  await r.stop(r.gateway.child);
  assert.doesNotThrow(() => process.kill(agentPid, 0)); assert.doesNotThrow(() => process.kill(toolPid, 0));
  const gateway = r.launch(['start']);
  await until(() => r.hub.registry.isOnline('node'), gateway.output());
  assert.equal(Number(readFileSync(join(r.home, 'agent.pid'), 'utf8')), agentPid);
  await r.restartHub();
  await until(() => r.hub.registry.isOnline('node'), 'Hub reconnect');
  await until(() => existsSync(join(r.home, 'command.done')), 'original command completed');
  const sid = created.body.session_id;
  await until(() => r.read((log) => log.lastTurn(sid)?.outcome === 'completed'), 'successful task result');
  assert.equal(readFileSync(join(r.home, 'inputs.jsonl'), 'utf8').trim().split('\n').length, 1);
});

it('reads both services\' logs through the Hub, the Runtime\'s still after it is killed', { timeout: 30_000 }, async (t) => {
  const r = await rig(t);
  const logs = async (query: string) => {
    const reply = await r.request('GET', '/api/v1/nodes/node/logs?' + query);
    assert.equal(reply.status, 200, JSON.stringify(reply));
    return reply.body.entries as Array<{ level: string; source: string; msg: string; fields: Record<string, unknown> }>;
  };
  assert.equal(r.hub.registry.supports('node', 'logs.query'), true);
  const info = await logs('limit=1000');
  assert.ok(info.some((entry) => entry.source === 'node' && entry.msg === 'Node starting' && typeof entry.fields.pid === 'number'), JSON.stringify(info));
  assert.ok(info.some((entry) => entry.source === 'runtime' && entry.msg === 'Runtime starting'));
  assert.ok(info.some((entry) => entry.source === 'node' && entry.msg === 'connected to the Hub'));
  assert.ok(info.every((entry) => entry.level !== 'debug'));
  assert.deepEqual([...new Set((await logs('source=runtime&limit=1000')).map((entry) => entry.source))], ['runtime']);
  // Neither service was started at debug, and the debug tier is on disk all the same.
  const created = await r.request('POST', '/api/v1/nodes/node/sessions', { project: 'app', agent: 'codex', prompt: 'hold for reboot' });
  assert.equal(created.status, 201, JSON.stringify(created));
  await until(() => r.read((log) => log.execution.pending(created.body.session_id)[0]?.phase === 'accepted'), 'native input accepted');
  const debug = await logs('level=debug&limit=1000');
  assert.ok(debug.some((entry) => entry.level === 'debug' && entry.source === 'runtime'), JSON.stringify(debug.map((entry) => entry.msg)));

  await r.stop(r.runtime.child, true);
  // The gateway drops and redials its Hub link when it loses the Runtime.
  await until(() => !r.hub.registry.isOnline('node'), 'gateway resync');
  await until(() => r.hub.registry.isOnline('node'), 'gateway back without its Runtime');
  const after = await logs('source=runtime&limit=1000');
  assert.ok(after.some((entry) => entry.msg === 'Runtime starting'), 'the dead Runtime\'s log is still readable through its gateway');
});

it('recovers a cold original conversation after the whole isolated execution process group disappears', { timeout: 30_000 }, async (t) => {
  const r = await rig(t);
  const created = await r.request('POST', '/api/v1/nodes/node/sessions', { project: 'app', agent: 'codex', prompt: 'hold for reboot' });
  const sid = created.body.session_id;
  await until(() => r.read((log) => log.execution.pending(sid)[0]?.phase === 'accepted'), 'native input accepted');
  const turn = r.read((log) => log.execution.pending(sid)[0]!.id);
  await r.stop(r.runtime.child, true);
  const next = r.launch(['desk', 'start']);
  await until(() => existsSync(join(r.home, 'recovered')), 'cold resume: ' + next.output());
  await until(() => r.read((log) => log.lastTurn(sid)?.outcome === 'completed'), 'recovered task result');
  assert.equal(r.read((log) => log.getSession(sid)?.agent_session_id), 'native-original');
  assert.equal(r.read((log) => log.execution.turn(turn)?.phase), 'completed');
  assert.equal(readFileSync(join(r.home, 'inputs.jsonl'), 'utf8').trim().split('\n').length, 2);
});


it('reuses a durable HTTP submission and rejects a changed payload without another native Turn', { timeout: 20_000 }, async (t) => {
  const r = await rig(t);
  const input = { project: 'app', agent: 'codex', prompt: 'hold for reboot' };
  const first = await r.request('POST', '/api/v1/nodes/node/sessions', input, 'same-operation');
  const again = await r.request('POST', '/api/v1/nodes/node/sessions', input, 'same-operation');
  assert.equal(first.status, 201, JSON.stringify(first)); assert.equal(again.status, 201, JSON.stringify(again));
  assert.equal(first.body.session_id, again.body.session_id);
  const conflict = await r.request('POST', '/api/v1/nodes/node/sessions', { ...input, prompt: 'different' }, 'same-operation');
  assert.equal(conflict.status, 409);
  await until(() => existsSync(join(r.home, 'inputs.jsonl')), 'first native prompt');
  assert.equal(readFileSync(join(r.home, 'inputs.jsonl'), 'utf8').trim().split('\n').length, 1);
});

/** A staged release as a workspace of its own, sharing its files: a later build without a second copy. */
function linkTree(from: string, to: string): void {
  mkdirSync(to);
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name), target = join(to, entry.name);
    if (entry.isSymbolicLink()) symlinkSync(readlinkSync(source), target);
    else if (entry.isDirectory()) linkTree(source, target);
    else linkSync(source, target);
  }
}

it('switches a settled managed conversation to new Runtime code without dropping its existing TCP connection', { timeout: 120_000 }, async (t) => {
  const r = await rig(t, true);
  const old = r.installed!, fixture = r.fixture!;
  const first = await r.request('POST', '/api/v1/nodes/node/sessions', { project: 'app', agent: 'claude', prompt: 'start resident listener' });
  assert.equal(first.status, 201, JSON.stringify(first));
  const sid = first.body.session_id;
  await until(() => r.read((log) => log.lastTurn(sid)?.text === 'echo:start resident listener'), 'listener started and foreground settled');
  const native = r.read((log) => log.getSession(sid)?.agent_session_id);
  assert.ok(native);
  const listener = fixture.records().find((record) => record.type === 'listener')!;
  const socket = connect(listener.port, '127.0.0.1');
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  const ping = async () => {
    const reply = once(socket, 'data', { signal: AbortSignal.timeout(3000) });
    socket.write('ping');
    assert.equal(String((await reply)[0]), String(listener.pid));
  };
  await ping();
  const status = () => collectStatus(r.config);
  const release = join(runtimeDirectory(r.loaded), 'releases', old.id);
  const next = join(r.home, 'next');
  linkTree(release, next);
  // Break the fixture's hard links before changing any code or metadata.
  const replace = (file: string, contents: string) => { rmSync(file, { force: true }); writeFileSync(file, contents); };
  const start = join(next, 'packages/cli/dist/start.js');
  const source = readFileSync(start, 'utf8');
  replace(start, 'export {};\n');
  const unsupported = stageRuntimeRelease(r.loaded, next);
  assert.equal(await awaitRuntimeSwitch(r.loaded, unsupported.id, { status }), 'deferred');
  assert.equal((await status()).runtimeRelease, old.id);
  await ping();

  replace(start, source);
  replace(join(next, 'packages/cli/dist/build-info.json'), JSON.stringify({ commit: 'f'.repeat(40), dirty: false }));
  const daemon = join(next, 'packages/daemon/dist/daemon.js');
  const healthy = readFileSync(daemon, 'utf8');
  const attempted = join(r.home, 'failed-starts');
  replace(daemon, healthy + `
import { appendFileSync as markFailedStart } from 'node:fs';
const originalStart = Daemon.prototype.start;
Daemon.prototype.start = async function(...args) {
  await originalStart.apply(this, args);
  markFailedStart(${JSON.stringify(attempted)}, 'x');
  throw new Error('fixture failed before adopting resident sessions');
};
`);
  const broken = stageRuntimeRelease(r.loaded, next);
  assert.equal(await awaitRuntimeSwitch(r.loaded, broken.id, { status }), 'deferred');
  assert.equal(readFileSync(attempted, 'utf8'), 'x', 'tried the broken release once');
  assert.equal((await status()).runtimeRelease, old.id);
  const submit = async (text: string) => {
    const follow = await r.request('POST', `/api/v1/nodes/node/sessions/${sid}/prompt`, { text });
    assert.ok(follow.status >= 200 && follow.status < 300, JSON.stringify(follow));
    await until(() => r.read((log) => log.lastTurn(sid)?.text === 'echo:' + text), 'follow-up on the original conversation');
  };
  await submit('after rollback');
  await ping();
  replace(daemon, healthy);
  // Observable target-only behavior distinguishes running the new controller from just reporting its version.
  const controller = join(next, 'packages/daemon/dist/session-manager.js');
  const mark = join(r.home, 'new-handler');
  replace(controller, readFileSync(controller, 'utf8') + `
import { writeFileSync as markTargetHandler } from 'node:fs';
const originalSubmit = SessionManager.prototype.submit;
SessionManager.prototype.submit = function(id, ...args) {
  markTargetHandler(${JSON.stringify(mark)}, id);
  return originalSubmit.call(this, id, ...args);
};
`);
  // The new code takes over the live agent itself, not just the managers around it.
  const adapterModule = join(next, 'packages/agent-claude/dist/pty-adapter.js');
  const tookOver = join(r.home, 'took-over');
  replace(adapterModule, readFileSync(adapterModule, 'utf8') + `
import { appendFileSync as markTakeOver } from 'node:fs';
const originalTakeOver = ClaudePtyAdapter.takeOver;
ClaudePtyAdapter.takeOver = function(...args) {
  const adapter = originalTakeOver.apply(this, args);
  if (adapter) markTakeOver(${JSON.stringify(tookOver)}, String(adapter.pid) + '\\n');
  return adapter;
};
`);
  const target = stageRuntimeRelease(r.loaded, next);
  assert.equal(await awaitRuntimeSwitch(r.loaded, target.id, { status }), 'switched');
  assert.equal((await status()).runtimeRelease, target.id);
  await ping();
  await until(async () => (await r.hub.registry.refreshReport('node').catch(() => null))?.execution?.build.commit === 'f'.repeat(40), 'gateway reporting the new Runtime');
  await submit('still here');
  assert.equal(readFileSync(mark, 'utf8'), sid);
  assert.equal(readFileSync(tookOver, 'utf8'), `${fixture.records().filter((record) => record.type === 'prompt').at(-1)?.pid}\n`, 'the new release\'s adapter took over the same agent');
  assert.equal(r.read((log) => log.getSession(sid)?.agent_session_id), native);
  const inputs = fixture.records().filter((record) => record.type === 'prompt');
  assert.deepEqual(inputs.map((input) => input.prompt), ['start resident listener', 'after rollback', 'still here']);
  assert.equal(new Set(inputs.map((input) => input.pid)).size, 1, 'the same live agent received every message');
  await ping();
  assert.ok(existsSync(join(release, 'packages/hook/dist/main.js')), 'the agent still calls the hook of the release that started it');
});

it('returns from runtime stage once an idle Runtime is back on the release, so the status read that follows finds its Daemon', { timeout: 60_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'runtime-stage-'));
  const bin = join(home, 'codex.cjs'); writeFileSync(bin, agent, { mode: 0o755 });
  const configPath = join(home, 'config.json');
  writeFileSync(configPath, JSON.stringify({ socketPath: join(home, 'hook.sock'), databasePath: join(home, 'node.db'), auditLogPath: join(home, 'audit.log'), agent: { kind: 'codex', codex: { bin }, titleTasks: false }, connector: { kind: 'none' }, projects: [{ name: 'app', cwd: home, agent: 'codex' }] }));
  const env = { ...process.env, BOSS_HOME: home, CODEX_HOME: join(home, 'codex-home'), RUNTIME_FIXTURE_HOME: home };
  const config = loadConfig(configPath, env);
  const installed = stageRuntimeRelease(config);
  // What earlier updates left behind.
  const releases = join(runtimeDirectory(config), 'releases');
  for (const id of ['a'.repeat(24), 'b'.repeat(24)]) {
    mkdirSync(join(releases, id));
    writeFileSync(join(releases, id, 'release.json'), JSON.stringify({ id }));
  }

  // The service manager's part: when the Runtime exits, start whatever `current` selects.
  let child: ChildProcess | null = null, stopping = false, starts = 0, output = '';
  const start = () => {
    starts++;
    const runtime = spawn(process.execPath, [installed.entry, 'desk', 'start', '--config', configPath], { detached: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child = runtime;
    runtime.stdout!.on('data', (chunk) => { output += chunk; }); runtime.stderr!.on('data', (chunk) => { output += chunk; });
    runtime.once('exit', () => { child = null; setTimeout(() => { if (!stopping) start(); }, 100); });
  };
  t.after(async () => {
    stopping = true;
    const runtime = child as ChildProcess | null;
    if (!runtime) return;
    const exited = once(runtime, 'exit');
    runtime.kill('SIGTERM');
    const deadline = setTimeout(() => { try { process.kill(-runtime.pid!, 'SIGKILL'); } catch {} }, 5000);
    try { await exited; } finally { clearTimeout(deadline); }
  });
  start();
  const status = async () => { try { return await collectStatus(configPath); } catch { return null; } };
  const deadline = Date.now() + 15_000;
  for (;;) {
    const report = await status();
    if (report?.daemonRunning && report.runtimeRunning && report.runtimeRelease === installed.id) break;
    if (Date.now() > deadline) throw new Error('the pinned Runtime did not start: ' + output);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  // A later build of the same workspace: only its recorded identity differs.
  const { runtimeMaintenance } = await import(new URL('../../../scripts/local-node-update.mjs', import.meta.url).href) as {
    runtimeMaintenance(path: string, action?: string, id?: string): Promise<{ busy: boolean; build: { commit: string } }>;
  };
  const reservation = '7d1f7c1e-0a4b-4c1e-9f7a-2b5d8e1c3a90';
  const socket = runtimeSocketPath(config.socketPath);
  await runtimeMaintenance(socket, 'acquire', reservation);
  const next = join(home, 'next');
  linkTree(join(runtimeDirectory(config), 'releases', installed.id), next);
  const identity = join(next, 'packages/cli/dist/build-info.json');
  rmSync(identity, { force: true });
  writeFileSync(identity, JSON.stringify({ commit: 'f'.repeat(40), dirty: false }) + '\n');
  const cli = join(next, 'packages/cli/dist/main.js');
  const staged = await promisify(execFile)(process.execPath, [cli, 'desk', 'stage', '--config', configPath], { env, encoding: 'utf8', timeout: 45_000 });

  // An updater from before the wait reads the status next, once, and stops at an exit of 1.
  const report = JSON.parse(execFileSync(process.execPath, [cli, 'status', '--json', '--config', configPath], { env, encoding: 'utf8', timeout: 15_000 }));
  assert.equal(report.daemonRunning, true);
  assert.equal(report.runtimeRunning, true);
  assert.equal(report.runtimePinned, true);
  assert.match(report.runtimeRelease, /^[a-f0-9]{24}$/);
  assert.notEqual(report.runtimeRelease, installed.id);
  assert.equal(readlinkSync(join(runtimeDirectory(config), 'current')), join('releases', report.runtimeRelease));
  assert.equal(pendingRuntimeRelease(config), null);
  assert.equal(starts, 2, 'the Runtime exited once, for its service manager to start the staged release: ' + output);
  assert.match(staged.stdout, /^The Desk switched to the staged release\.$/m);
  assert.equal((await runtimeMaintenance(socket)).busy, true);
  assert.equal((await runtimeMaintenance(socket, 'renew', reservation)).build.commit, 'f'.repeat(40));
  await runtimeMaintenance(socket, 'release', reservation);
  assert.equal((await runtimeMaintenance(socket)).busy, false);

  // The Desk that came back deletes what no update needs any more, once it is running.
  const kept = [installed.id, report.runtimeRelease].sort().join();
  await until(() => readdirSync(releases).sort().join() === kept, 'only the running release and the one before it are left');

  // Staging the build that is already running has nothing to wait for.
  const again = await promisify(execFile)(process.execPath, [cli, 'desk', 'stage', '--config', configPath], { env, encoding: 'utf8', timeout: 45_000 });
  assert.equal(again.stdout, '');
  assert.equal(starts, 2);
});
