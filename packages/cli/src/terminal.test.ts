import assert from 'node:assert/strict';
import { spawn as spawnProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { it, type TestContext } from 'node:test';
import { spawn as spawnPty } from 'node-pty';
import { ClaudePersistentTerminals, ClaudeTerminalHost, emptyClaudePrompt, terminalRoot, readClaudeStopOutcome, type TerminalBinding } from '@boss/agent-claude';
import { command, createLinkPair, silentLogger } from '@boss/protocol';
import { Daemon, loadConfig, runtimeSocketPath, type RecoveryInspector } from '@boss/daemon';
import { isManagedClaudeInvocation, installTerminalWrapper } from './terminal.js';
import { runService } from './service.js';

const cli = fileURLToPath(new URL('./main.js', import.meta.url));

it('reports a booting terminal as working without accepting input before it is ready', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'terminal-state-'));
  const host = new ClaudeTerminalHost(root);
  const binding: TerminalBinding = {
    id: randomUUID(), nativeId: 'native', pane: '%1', server: 'fixture', cwd: root,
    bin: 'claude', args: [], node: process.execPath, entry: cli, hook: [], env: {},
    input: { owner: 'remote', generation: 0, pending: false, attention: false },
    state: 'starting', exit: null, transcript: null, deliveries: [], createdAt: Date.now(),
  };
  host.store.write(binding);
  t.mock.method(host, 'live', () => true);
  t.mock.method(host, 'command', () => '────────────────────\n❯ \n────────────────────\npermission mode');
  assert.deepEqual(host.executionState('native'), { state: 'working', turn_id: null });
  assert.equal(host.ready(host.store.read(binding.id)!), false, 'the private startup phase still fences delivery');
  host.store.write({ ...binding, state: 'settled' });
  assert.equal(host.ready(host.store.read(binding.id)!), true);
});

async function until<T>(fn: () => T | undefined, message: string): Promise<T> {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) { const value = fn(); if (value !== undefined) return value; await delay(30); }
  throw new Error(message);
}

it('recognizes an empty input without confusing drafts, multiline input or approvals', () => {
  const screen = (input: string) => `────────────────────\n${input}\n────────────────────\npermission mode`;
  assert.equal(emptyClaudePrompt(screen('❯ ')), true);
  assert.equal(emptyClaudePrompt(screen('❯ a draft')), false);
  assert.equal(emptyClaudePrompt(screen('❯ \n  second line')), false);
  assert.equal(emptyClaudePrompt('Do you approve?\n❯ 1. Yes\n  2. No'), false);
  assert.equal(emptyClaudePrompt(screen('❯ Try "a typed draft"')), false);
  assert.equal(emptyClaudePrompt(screen('❯ \x1b[2mTry "a placeholder"\x1b[0m')), true);
});

it('wraps interactive Claude while passing through helpers and machine interfaces', () => {
  for (const args of [[], ['hello $literal `text`'], ['--resume', 'id'], ['--model', 'sonnet']]) assert.equal(isManagedClaudeInvocation(args, true), true);
  for (const args of [['--help'], ['-p', 'hello'], ['--print=x'], ['mcp', 'list'], ['auth', 'status'], ['--input-format', 'stream-json']]) assert.equal(isManagedClaudeInvocation(args, true), false);
  assert.equal(isManagedClaudeInvocation([], false), false);
});

it('installs an opt-in wrapper without replacing the native executable or coupling the host service to Runtime', { skip: process.platform !== 'linux' }, () => {
  const home = mkdtempSync(join(tmpdir(), 'tw-'));
  const native = join(home, 'native');
  writeFileSync(native, '#!/bin/sh\nprintf original\n', { mode: 0o700 });
  const configPath = join(home, 'config.json');
  writeFileSync(configPath, JSON.stringify({ home, projects: [], connector: { kind: 'none' }, agent: { kind: 'claude', bin: native } }));
  const config = loadConfig(configPath);
  const wrapper = installTerminalWrapper(config, true);
  assert.match(readFileSync(wrapper, 'utf8'), /terminal launch/);
  assert.match(readFileSync(native, 'utf8'), /printf original/);
  // Found at each launch, never recorded: a recorded path would become the Boss's command (ADR-0050).
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).agent, { kind: 'claude', bin: native });
  installTerminalWrapper(config, false);
  assert.equal(readFileSync(native, 'utf8').includes('original'), true);
  const service = runService({ configPath, terminal: true, platform: 'linux' });
  assert.match(service.contents, /terminal" "start/);
  assert.doesNotMatch(service.contents, /PartOf|BindsTo|Requires=.*boss/);
});

async function rig(t: TestContext, inspectRecovery?: RecoveryInspector) {
  const root = mkdtempSync(join(tmpdir(), 'pt-'));
  const bin = join(root, 'native.cjs');
  writeFileSync(bin, FIXTURE, { mode: 0o700 });
  const home = join(root, 'home'); mkdirSync(home, { mode: 0o700 });
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify({ home, socketPath: join(root, 'd'), databasePath: join(root, 'g.db'), auditLogPath: join(root, 'audit'), projects: [], connector: { kind: 'none' }, agent: { kind: 'claude', bin } }));
  const config = loadConfig(configPath);
  const host = new ClaudeTerminalHost(terminalRoot(config.socketPath));
  mkdirSync(host.root, { recursive: true, mode: 0o700 });
  const tmuxConfig = join(root, 'tmux.conf');
  writeFileSync(tmuxConfig, 'set -g exit-empty off\nset -g remain-on-exit on\nset -g destroy-unattached off\n');
  const server = spawnProcess('tmux', ['-D', '-S', host.socket, '-f', tmuxConfig], { stdio: 'ignore' });
  t.after(() => { server.kill('SIGTERM'); });
  const guard = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => guard.listen(runtimeSocketPath(config.socketPath), resolve));
  let daemon: Daemon;
  const observerErrors: string[] = [];
  let pair: ReturnType<typeof createLinkPair>;
  const start = async () => {
    pair = createLinkPair();
    daemon = new Daemon({ config, durable: true, logger: silentLogger, link: pair.daemon, modes: {}, hookCommand: '', inspectRecovery,
      readAgentSkills: async () => ({ skills: [{ id: 'review', name: 'review', description: '', invocation: '/review' }] }),
      createAdapter: () => { throw new Error('A persistent terminal must not start a Runtime-owned adapter'); },
      terminalRequestObservers: [new ClaudePersistentTerminals(host.root, (error) => observerErrors.push(String(error)))], tickMs: 40, historyPollMs: 40,
    });
    await daemon.start();
    daemon.log.execution.set('runtime_features', '["session.input"]');
  };
  await until(() => host.server() ?? undefined, 'host did not start');
  await start();
  const frontend = spawnPty(process.execPath, [cli, 'terminal', 'launch', '--config', configPath, '--'], {
    name: 'xterm-256color', cols: 100, rows: 30, cwd: root,
    env: { ...process.env, TERMINAL_FIXTURE_LOG: join(root, 'events'), TERMINAL_FIXTURE_TRANSCRIPT: join(root, 'transcript') },
  });
  let frontendOutput = '';
  frontend.onData((data) => { frontendOutput = (frontendOutput + data).slice(-4000); });
  t.after(async () => {
    await daemon?.stop();
    try { host.command(['kill-server']); } catch { /* Already stopped by a failure scenario. */ }
    frontend.kill(); server.kill('SIGTERM');
    if (guard.listening) guard.close();
  });
  const binding = await until(() => host.store.all()[0], 'wrapper did not create a host binding');
  // eslint-disable-next-line no-control-regex -- Terminal screen handling deliberately matches ANSI escape sequences.
  await until(() => host.live(host.store.read(binding.id)!) && host.clients(host.store.read(binding.id)!).some((client) => !client.readonly) ? true : undefined, 'frontend did not acquire keyboard control').catch((error) => { throw new Error(error.message + '\n' + frontendOutput.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').slice(-700) + '\n' + JSON.stringify({ row: { ...host.store.read(binding.id), env: undefined }, server: host.server(), live: host.live(host.store.read(binding.id)!), pane: host.command(['display-message', '-p', '-t', binding.pane ?? '%0', '#{pane_dead}:#{@boss_host}:#{pane_pid}']), clients: host.command(['list-clients', '-F', '#{client_name}:#{client_readonly}:#{client_pid}']) })); });
  await until(() => host.ready(host.store.read(binding.id)!) ? true : undefined, 'native input did not become ready');
  const records = () => { try { return readFileSync(join(root, 'events'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; } };
  const session = () => daemon.log.listSessions({ includeExited: true }).find((row) => row.agent_session_id === binding.nativeId);
  const restartHost = async () => {
    try { host.command(['kill-server']); } catch { /* Already gone. */ }
    await delay(100);
    const replacement = spawnProcess('tmux', ['-D', '-S', host.socket, '-f', tmuxConfig], { stdio: 'ignore' });
    t.after(() => { replacement.kill('SIGTERM'); });
    await until(() => host.server() ?? undefined, 'replacement host did not start');
  };
  const reconnect = () => {
    const client = spawnPty(process.execPath, [cli, 'attach', session()!.id, '--config', configPath], { name: 'xterm-256color', cols: 100, rows: 30, cwd: root, env: { ...process.env } });
    client.onData(() => {});
    t.after(() => client.kill());
    return client;
  };
  const launch = (args: string[]) => {
    const client = spawnPty(process.execPath, [cli, 'terminal', 'launch', '--config', configPath, '--', ...args], { name: 'xterm-256color', cols: 100, rows: 30, cwd: root,
      env: { ...process.env, TERMINAL_FIXTURE_LOG: join(root, 'events'), TERMINAL_FIXTURE_TRANSCRIPT: join(root, 'transcript') } });
    client.onData(() => {}); t.after(() => client.kill()); return client;
  };
  const stopGuard = () => new Promise<void>((resolve) => guard.close(() => resolve()));
  return { root, host, binding, frontend, records, session, start, reconnect, launch, restartHost, stopGuard, observerErrors, get daemon() { return daemon; }, get pair() { return pair; } };
}

it('keeps one Claude process across detach and Runtime restart, switches one writer, and delivers each queued prompt once', { skip: process.platform !== 'linux' }, async (t) => {
  const r = await rig(t);
  const nativePid = r.records().find((row) => row.kind === 'start').pid;
  const id = (await until(() => r.session(), 'SessionStart was not registered')).id;
  r.frontend.write('local first');
  await delay(150);
  await assert.rejects(r.host.switchInput(r.binding.nativeId!, 'remote', r.host.inputControl(r.binding.nativeId!)!.generation), (error: any) => error.key === 'terminal.draft');
  assert.equal(r.host.inputControl(r.binding.nativeId!)?.owner, 'terminal');
  r.frontend.write('\r');
  await until(() => r.records().some((row) => row.kind === 'done') ? true : undefined, 'local prompt did not finish');
  await until(() => r.host.ready(r.host.store.read(r.binding.id)!) ? true : undefined, 'completed terminal did not become ready').catch(async (error) => { throw new Error(error.message + '\n' + JSON.stringify({ row: { ...r.host.store.read(r.binding.id), env: undefined }, errors: r.observerErrors, aggregate: await readClaudeStopOutcome(join(r.root, 'transcript'), 0), transcript: readFileSync(join(r.root, 'transcript'), 'utf8'), records: r.records(), screen: r.host.command(['capture-pane', '-p', '-t', r.host.store.read(r.binding.id)!.pane!]) })); });
  const generation = r.host.inputControl(r.binding.nativeId!)!.generation;
  r.pair.upstream.send(command({ type: 'session.input', session_id: id, owner: 'remote', generation, request_id: 'switch' }));
  await until(() => r.host.inputControl(r.binding.nativeId!)?.owner === 'remote' ? true : undefined, 'remote control was not acquired');
  assert.equal(r.host.clients(r.host.store.read(r.binding.id)!).every((client) => client.readonly), true);
  r.frontend.write('must not type\r');
  await delay(100);
  assert.equal(r.records().some((row) => row.prompt === 'must not type'), false);
  const input = command({ type: 'prompt.submit', session_id: id, command_id: 'one-message', text: 'remote 中文\nsecond line' });
  r.pair.upstream.send(input);
  r.pair.upstream.send(input);
  await until(() => r.daemon.log.execution.turnForCommand('one-message')?.phase === 'completed' ? true : undefined, 'remote delivery did not complete').catch((error) => { throw new Error(error.message + '\n' + JSON.stringify({ row: { ...r.host.store.read(r.binding.id), env: undefined }, errors: r.observerErrors, turn: r.daemon.log.execution.turnForCommand('one-message'), records: r.records(), screen: r.host.command(['capture-pane', '-p', '-t', r.host.store.read(r.binding.id)!.pane!]) })); });
  assert.equal(r.records().filter((row) => row.kind === 'prompt' && row.prompt.startsWith('remote')).length, 1);
  r.frontend.write('\x02d');
  await delay(150);
  assert.equal(r.host.live(r.host.store.read(r.binding.id)!), true);
  r.pair.upstream.send(command({ type: 'prompt.submit', session_id: id, command_id: 'running', text: 'wait for release' }));
  await until(() => r.daemon.log.execution.turnForCommand('running')?.phase === 'accepted' ? true : undefined, 'long turn was not accepted');
  await r.daemon.stop();
  process.kill(nativePid, 0);
  await r.start();
  assert.equal(r.host.live(r.host.store.read(r.binding.id)!), true);
  assert.equal(r.records().filter((row) => row.kind === 'start').length, 1);
  r.pair.upstream.send(command({ type: 'prompt.submit', session_id: id, command_id: 'after-restart', text: 'queued follow up' }));
  writeFileSync(join(r.root, 'release'), '');
  await until(() => r.daemon.log.execution.turnForCommand('after-restart')?.phase === 'completed' ? true : undefined, 'queued work was not continued after restart');
  assert.equal(r.records().filter((row) => row.kind === 'prompt' && row.prompt === 'queued follow up').length, 1);
  assert.equal(r.records().filter((row) => row.kind === 'start')[0].pid, nativePid);
  r.reconnect();
  await until(() => r.host.inputControl(r.binding.nativeId!)?.owner === 'terminal' ? true : undefined, 'reconnect did not reclaim input');
  assert.equal(r.host.clients(r.host.store.read(r.binding.id)!).filter((client) => !client.readonly).length, 1);
  assert.equal(r.host.controls(r.binding.nativeId!).prompt, false);
  assert.equal(r.records().filter((row) => row.kind === 'start').length, 1);
  await r.host.kill(r.binding.nativeId!);
  assert.equal(r.host.live(r.host.store.read(r.binding.id)!), false);
  assert.equal(await r.host.resume(r.binding.nativeId!), false, 'explicitly killed work must not restart');
});

for (const prompt of ['background login', 'lost Stop hook']) it(`settles persistent foreground work for ${prompt} and accepts its remote reply`, { skip: process.platform !== 'linux' }, async (t) => {
  const r = await rig(t);
  const id = (await until(() => r.session(), 'Session was not registered')).id;
  r.frontend.write(prompt + '\r');
  await until(() => r.host.store.read(r.binding.id)?.state === 'settled' && r.host.store.read(r.binding.id)?.lastStop ? true : undefined, 'foreground did not settle');
  await until(() => r.daemon['sessions'].describe(id)?.background ? true : undefined, 'background snapshot did not reach Runtime');
  assert.equal(r.daemon['sessions'].describe(id)?.background?.known, prompt === 'background login');
  if (prompt === 'background login') assert.equal(r.daemon['sessions'].describe(id)?.background?.tasks, 1);
  const nativePid = r.records().find((row) => row.kind === 'start').pid;
  await r.host.switchInput(r.binding.nativeId!, 'remote', r.host.inputControl(r.binding.nativeId!)!.generation);
  r.pair.upstream.send(command({ type: 'prompt.submit', session_id: id, text: 'authorization code', command_id: 'login-reply' }));
  await until(() => r.daemon.log.execution.turnForCommand('login-reply')?.phase === 'completed' ? true : undefined, 'follow-up remained blocked behind background work');
  assert.equal(r.records().filter((row) => row.kind === 'prompt' && row.prompt === 'authorization code').length, 1);
  assert.equal(r.records().filter((row) => row.kind === 'start').length, 1);
  process.kill(nativePid, 0);
});

it('cold-recovers unfinished persistent work on its original identity after the host is lost', { skip: process.platform !== 'linux' }, async (t) => {
  const r = await rig(t, async () => ({ status: 'continue', reason: 'verified_progress' }));
  const id = (await until(() => r.session(), 'Session was not registered')).id;
  await r.host.switchInput(r.binding.nativeId!, 'remote', r.host.inputControl(r.binding.nativeId!)!.generation);
  r.pair.upstream.send(command({ type: 'prompt.submit', session_id: id, command_id: 'unfinished', text: 'wait for release' }));
  await until(() => r.daemon.log.execution.turnForCommand('unfinished')?.phase === 'accepted' ? true : undefined, 'unfinished turn was not accepted');
  await until(() => r.records().some((row) => row.kind === 'prompt' && row.prompt === 'wait for release') ? true : undefined, 'the native task did not start');
  await r.daemon.stop();
  await r.restartHost();
  await r.start();
  await until(() => r.daemon.log.execution.turnForCommand('unfinished')?.phase === 'completed' ? true : undefined, 'cold recovery did not finish');
  const starts = r.records().filter((row) => row.kind === 'start');
  assert.equal(starts.length, 2);
  assert.notEqual(starts[0].pid, starts[1].pid);
  assert.equal(starts[0].id, starts[1].id);
  assert.equal(r.session()!.id, id);
  assert.equal(r.records().filter((row) => row.kind === 'prompt' && row.prompt === 'wait for release').length, 1);
  assert.ok(r.records().some((row) => row.kind === 'prompt' && row.prompt.startsWith('The host or execution service restarted')));
});

it('retains uncertainty after host loss instead of replaying an unverified write', { skip: process.platform !== 'linux' }, async (t) => {
  const r = await rig(t, async () => ({ status: 'confirmation', reason: 'write_outcome_uncertain' }));
  const id = (await until(() => r.session(), 'Session was not registered')).id;
  await r.host.switchInput(r.binding.nativeId!, 'remote', r.host.inputControl(r.binding.nativeId!)!.generation);
  r.pair.upstream.send(command({ type: 'prompt.submit', session_id: id, command_id: 'uncertain', text: 'wait for release' }));
  await until(() => r.daemon.log.execution.turnForCommand('uncertain')?.phase === 'accepted' ? true : undefined, 'uncertain turn was not accepted');
  await until(() => r.records().some((row) => row.kind === 'prompt' && row.prompt === 'wait for release') ? true : undefined, 'the native task did not start');
  await r.daemon.stop();
  await r.restartHost();
  await r.start();
  await until(() => r.daemon.log.execution.turnForCommand('uncertain')?.phase === 'confirmation' ? true : undefined, 'uncertain write was not paused');
  assert.equal(r.records().filter((row) => row.kind === 'start').length, 1);
  assert.equal(r.daemon.log.execution.recovery(id)?.reason, 'write_outcome_uncertain');
});

it('pauses an unconfirmed input without delivering it to the agent or ending its process', { skip: process.platform !== 'linux' }, async (t) => {
  const r = await rig(t);
  const id = (await until(() => r.session(), 'Session was not registered')).id;
  await r.host.switchInput(r.binding.nativeId!, 'remote', r.host.inputControl(r.binding.nativeId!)!.generation);
  r.pair.upstream.send(command({ type: 'prompt.submit', session_id: id, command_id: 'mismatch', text: 'reject remotely' }));
  await until(() => r.daemon.log.execution.turnForCommand('mismatch')?.phase === 'confirmation' ? true : undefined, 'unconfirmed delivery was not paused');
  assert.equal(r.host.live(r.host.store.read(r.binding.id)!), true);
  assert.equal(r.host.inputControl(r.binding.nativeId!)!.attention, true);
  assert.equal(r.records().some((row) => row.kind === 'prompt'), false);
  assert.equal(r.host.controls(r.binding.nativeId!).prompt, false);
});

it('serializes concurrent native identity launches and never starts a second writer', { skip: process.platform !== 'linux' }, async (t) => {
  const r = await rig(t);
  const id = randomUUID();
  r.launch(['--session-id', id]);
  r.launch(['--session-id', id]);
  await until(() => { const row = r.host.store.find(id); return row && r.host.live(row) && r.host.clients(row).length === 2 ? true : undefined; }, 'concurrent launch did not reconnect both clients');
  await until(() => r.records().some((row) => row.kind === 'start' && row.id === id) ? true : undefined, 'the hosted native child did not start');
  assert.equal(r.records().filter((row) => row.kind === 'start' && row.id === id).length, 1);
  assert.equal(r.host.store.all().filter((row) => row.nativeId === id).length, 1);
  assert.equal(r.host.clients(r.host.store.find(id)!).filter((client) => !client.readonly).length, 1);
});

it('reattaches an existing native process while the Runtime is offline', { skip: process.platform !== 'linux' }, async (t) => {
  const r = await rig(t);
  await r.daemon.stop();
  await r.stopGuard();
  r.launch(['--resume', r.binding.nativeId!]);
  await until(() => r.host.clients(r.host.store.read(r.binding.id)!).length === 2 ? true : undefined, 'offline reconnect did not attach');
  assert.equal(r.records().filter((row) => row.kind === 'start').length, 1);
  assert.equal(r.host.live(r.host.store.read(r.binding.id)!), true);
});

it('retires the old binding when the native terminal changes conversation identity', { skip: process.platform !== 'linux' }, async (t) => {
  const r = await rig(t);
  const old = (await until(() => r.session(), 'old Session was not registered')).id;
  r.frontend.write('/clear\r');
  const changed = await until(() => r.records().find((row) => row.kind === 'context'), 'native context did not change');
  await until(() => r.daemon.log.listSessions().some((row) => row.agent_session_id === changed.id) ? true : undefined, 'new native identity was not registered');
  assert.equal(r.daemon.log.getSession(old)?.state, 'exited');
  assert.equal(r.host.controls(r.binding.nativeId!).prompt, false);
  assert.equal(r.host.store.find(changed.id)?.id, r.binding.id);
  assert.equal(r.records().filter((row) => row.kind === 'start').length, 1);
});

it('keeps a cross-process input lock exclusive and releases it when its owner is killed', { skip: process.platform !== 'linux' }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pl-'));
  const host = new ClaudeTerminalHost(root);
  const id = randomUUID();
  const module = new URL('../../agent-claude/dist/index.js', import.meta.url).href;
  const locked = join(root, 'locked'); const acquired = join(root, 'acquired');
  const script = (holding: boolean) => `import { TerminalStore } from ${JSON.stringify(module)}; import { writeFileSync } from 'node:fs'; const store = new TerminalStore(${JSON.stringify(root)}); await store.identityLocked(${JSON.stringify(id)}, async () => { writeFileSync(${JSON.stringify(holding ? locked : acquired)}, 'yes'); ${holding ? 'await new Promise(resolve => setTimeout(resolve, 60000));' : ''} });`;
  const holder = spawnProcess(process.execPath, ['--input-type=module', '-e', script(true)], { stdio: 'ignore' });
  t.after(() => { holder.kill('SIGKILL'); });
  await until(() => existsSync(locked) ? true : undefined, 'lock holder did not acquire its lock');
  const contender = spawnProcess(process.execPath, ['--input-type=module', '-e', script(false)], { stdio: 'ignore' });
  t.after(() => { contender.kill('SIGKILL'); });
  await delay(200);
  assert.equal(existsSync(acquired), false, 'the parent must retain the lock after flock exits');
  holder.kill('SIGKILL');
  await until(() => existsSync(acquired) ? true : undefined, 'the kernel did not release the dead owner lock');
  assert.equal(host.store.all().length, 0);
});

const FIXTURE = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const {spawn} = require('node:child_process');
const args = process.argv.slice(2);
const value = name => args[args.indexOf(name)+1];
let id = value(args.includes('--resume') ? '--resume' : '--session-id');
const settings = JSON.parse(value('--settings'));
const transcript = process.env.TERMINAL_FIXTURE_TRANSCRIPT;
const log = row => fs.appendFileSync(process.env.TERMINAL_FIXTURE_LOG, JSON.stringify(row)+'\n');
const save = row => fs.appendFileSync(transcript, JSON.stringify({...row, sessionId:id, timestamp:new Date().toISOString()})+'\n');
let turn=0, draft='', input='', pasting=false, busy=false;
process.stdin.setRawMode(true); process.stdin.setEncoding('utf8'); process.stdin.resume();
process.stdout.write('\x1b[?2004h');
function render() { process.stdout.write('\x1b[2J\x1b[H'+'─'.repeat(80)+'\r\n❯ '+draft+'\r\n'+'─'.repeat(80)+'\r\n'); }
async function hook(event, extra={}) {
 const cmd=settings.hooks[event][0].hooks[0].command;
 const child=spawn(cmd,{shell:true,stdio:['pipe','pipe','pipe']});
 child.stdout.resume(); child.stderr.resume();
 child.stdin.end(JSON.stringify({hook_event_name:event,session_id:id,turn_id:'turn-'+turn,cwd:process.cwd(),transcript_path:transcript,...extra}));
 return await new Promise(resolve=>child.on('exit',resolve));
}
async function submit(prompt) {
 if(prompt==='/clear') { await hook('SessionEnd',{reason:'clear'}); id=require('node:crypto').randomUUID();turn=0;await hook('SessionStart',{source:'clear'});log({kind:'context',id});render();return; }
 if(busy) {log({kind:'overlap'});return;}
 busy=true; turn++;
 if(await hook('UserPromptSubmit',{prompt:prompt==='reject remotely'?'wrong text':prompt})!==0) {busy=false;render();return;}
 save({type:'user',uuid:'u-'+turn,turnId:'turn-'+turn,message:{role:'user',content:prompt}});
 log({kind:'prompt',prompt});
 if(prompt==='wait for release') while(!fs.existsSync(require('node:path').join(process.cwd(),'release'))) await new Promise(r=>setTimeout(r,30));
 const answer='reply '+prompt;
 save({type:'assistant',uuid:'a-'+turn,turnId:'turn-'+turn,message:{role:'assistant',content:[{type:'text',text:answer}]}});
 if(prompt!=='lost Stop hook') await hook('Stop',{last_assistant_message:answer,background_tasks:prompt==='background login'?[{id:'login',status:'running'}]:[],session_crons:[]});
 save({type:'system',subtype:'stop_hook_summary',hookCount:1,hookErrors:[],preventedContinuation:false});
 log({kind:'done',prompt});busy=false;render();
}
process.stdin.on('data',data=>{
 input+=data.toString();
 while(input.length){
  if(input.startsWith('\x1b[200~')){pasting=true;input=input.slice(6);continue;}
  if(input.startsWith('\x1b[201~')){pasting=false;input=input.slice(6);continue;}
  if(input.startsWith('\x1b[')&&input.length<6)return;
  const char=input[0];input=input.slice(1);
  if(char==='\r'&&!pasting){const prompt=draft;draft='';void submit(prompt);}
  else {draft+=char==='\r'?'\n':char;render();}
 }
});
log({kind:'start',pid:process.pid,id});
void hook('SessionStart',{source:'startup'}).then(render);
`;

it('delivers a selected skill exactly once through a remotely owned persistent terminal', { skip: process.platform !== 'linux' }, async (t) => {
  const r = await rig(t);
  const id = (await until(() => r.session(), 'Session was not registered')).id;
  await r.host.switchInput(r.binding.nativeId!, 'remote', r.host.inputControl(r.binding.nativeId!)!.generation);
  const message = command({ type: 'prompt.submit', session_id: id, command_id: 'skill-once', text: '/review changes', skill: { id: 'review' } });
  r.pair.upstream.send(message); r.pair.upstream.send(message);
  await until(() => r.daemon.log.execution.turnForCommand('skill-once')?.phase === 'completed' ? true : undefined, 'skill did not complete');
  assert.equal(r.records().filter((row) => row.kind === 'prompt' && row.prompt === '/review changes').length, 1);
  await assert.rejects(r.host.submit(r.binding.nativeId!, '/clear', 'unselected-command'), (error: any) => error.key === 'terminal.unsupportedInput');
});
