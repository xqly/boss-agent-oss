import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { command, createLinkPair, createLogger, type ControlEvent, type LogRecord } from '@boss/protocol';
import { Daemon, validateConfig } from '@boss/daemon';
import { createClaudeAdapterFactory, type ClaudePtyAdapterOptions } from '@boss/agent-claude';
import { writePtyFixture } from '../../agent-claude/dist/pty-fixture.js';
import { AGENT_MODES } from './start.js';

async function until<T>(fn: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 8000;
  for (;;) {
    const value = fn();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error('timed out waiting for PTY round-trip evidence');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function rig(t: TestContext, options: ClaudePtyAdapterOptions = {}, durable = false) {
  const home = mkdtempSync(join(tmpdir(), 'pty-roundtrip-'));
  const fixture = writePtyFixture(home);
  const config = validateConfig({ socketPath: join(home, 'daemon.sock'), databasePath: join(home, 'boss.db'),
    auditLogPath: join(home, 'audit.log'), projects: [{ name: 'app', cwd: home }], connector: { kind: 'none' } }, {});
  const pair = createLinkPair();
  const events: ControlEvent[] = [];
  const logs: LogRecord[] = [];
  pair.upstream.onMessage((event) => events.push(event));
  const factory = createClaudeAdapterFactory({ bin: fixture.bin, runtimeDir: fixture.runtimeDir, pasteDelayMs: 15, startTimeoutMs: 3000, inputTimeoutMs: 3000, ...options });
  const daemon = new Daemon({ config, durable, logger: createLogger({ write: () => {}, sink: (record) => logs.push(record) }), link: pair.daemon, modes: AGENT_MODES,
    hookCommand: fixture.hookCommand,
    createAdapter: (spec) => factory({ ...spec, env: { ...spec.env, ...fixture.env, PTY_FIXTURE_DUPLICATES: '1' } }), tickMs: 25 });
  t.after(async () => { await daemon.stop(); });
  await daemon.start();
  return { ...fixture, daemon, events, logs, upstream: pair.upstream,
    approvals: () => events.filter((e): e is Extract<ControlEvent, { type: 'approval.requested' }> => e.type === 'approval.requested'),
    completions: () => events.filter((e): e is Extract<ControlEvent, { type: 'turn.completed' }> => e.type === 'turn.completed'),
  };
}

describe('PTY + hooks through the real Daemon and approval registry', () => {
  it('settles a foreground Turn while retaining background work and later records its own Turn', async (t) => {
    const r = await rig(t);
    const sessionId = 's_ptybg00001';
    r.upstream.send(command({ type: 'session.create', session_id: sessionId, project: 'app', prompt: 'background', request_id: null }));
    await until(() => r.records().find((entry) => entry.type === 'background-waiting'));
    await until(() => r.completions()[0]);
    assert.equal(r.daemon.log.getSession(sessionId)?.state, 'settled');
    assert.equal(r.daemon['sessions'].describe(sessionId)?.background?.tasks, 6);
    assert.equal(r.daemon.updateBusy(), true);
    assert.equal(r.events.some((event) => event.type === 'session.exited'), false);
    r.finishBackground();
    const completed = await until(() => r.completions()[1]);
    assert.equal(completed.is_error, false);
    assert.equal(completed.result, 'Final report after background work');
    await until(() => r.events.find((event) => event.type === 'session.exited'));
    assert.equal(r.completions().length, 2);
    assert.notEqual(r.completions()[0]?.turn_id, completed.turn_id);
    assert.deepEqual(readdirSync(r.runtimeDir), []);
  });

  it('releases a durable queued authorization reply without losing the waiting shell', async (t) => {
    const r = await rig(t, {}, true);
    const sessionId = 's_login';
    r.upstream.send(command({ type: 'session.create', session_id: sessionId, project: 'app', prompt: 'background login', request_id: null, command_id: 'login-start' }));
    await until(() => r.records().find((entry) => entry.type === 'prompt'));
    r.upstream.send(command({ type: 'prompt.submit', session_id: sessionId, text: 'authorization code', command_id: 'login-reply' }));
    await until(() => r.completions()[1]);
    assert.equal(r.records().filter((entry) => entry.type === 'login-continued').length, 1);
    assert.equal(r.records().filter((entry) => entry.type === 'start').length, 1);
    assert.equal(r.daemon.log.execution.turnForCommand('login-start')?.phase, 'completed');
    assert.equal(r.daemon.log.execution.turnForCommand('login-reply')?.phase, 'completed');
    assert.ok(r.completions().every((event) => !event.is_error));
    const reply = r.logs.find((record) => record.msg === 'input hook reply');
    assert.ok(reply, 'adapter diagnostics must reach the Runtime logger');
    assert.equal(reply.fields.session_id, sessionId);
    assert.equal(reply.fields.agent_session_id, r.daemon.log.getSession(sessionId)?.agent_session_id);
    assert.equal(reply.fields.turn_id, r.daemon.log.execution.turnForCommand('login-start')?.id);
    assert.equal(reply.fields.reply_kind, 'daemon.ack');
    assert.equal(typeof reply.fields.hook_pid, 'number');
  });

  it('retires a lost question, reports failure, and cold resumes the same saved conversation', async (t) => {
    const r = await rig(t, { requestRecoveryMs: 200 });
    const sessionId = 's_ptylost01';
    r.upstream.send(command({ type: 'session.create', session_id: sessionId, project: 'app', prompt: 'lost question', request_id: null }));
    const question = await until(() => r.approvals()[0]);
    const agentId = r.daemon.log.getSession(sessionId)?.agent_session_id;
    r.expireRequest();
    const failed = await until(() => r.completions()[0]);
    assert.equal(failed.is_error, true);
    await until(() => r.events.find((event) => event.type === 'session.exited'));
    assert.equal(r.daemon.log.getSession(sessionId)?.state, 'settled');
    assert.ok(r.events.some((event) => event.type === 'approval.decided' && event.approval_id === question.approval_id && event.outcome === 'abandoned'));
    assert.ok(r.events.some((event) => event.type === 'notice' && event.key === 'notice.terminalRequestLost'));
    r.upstream.send(command({ type: 'prompt.submit', session_id: sessionId, text: 'after recovery' }));
    await until(() => r.completions()[1]);
    assert.equal(r.completions()[1]?.is_error, false);
    assert.equal(r.daemon.log.getSession(sessionId)?.agent_session_id, agentId);
    assert.equal(r.records().filter((entry) => entry.type === 'start').length, 2);
    assert.deepEqual(r.records().filter((entry) => entry.type === 'prompt').map((entry) => entry.prompt), ['lost question', 'after recovery']);
  });

  it('journals an autonomous wakeup separately when it races a durable user delivery', async (t) => {
    const r = await rig(t, {}, true);
    const sessionId = 's_native_race';
    r.upstream.send(command({ type: 'session.create', session_id: sessionId, project: 'app', prompt: 'background login', request_id: null, command_id: 'race-start' }));
    await until(() => r.completions()[0]);
    r.upstream.send(command({ type: 'prompt.submit', session_id: sessionId, text: 'after race', command_id: 'race-reply' }));
    await until(() => r.completions()[2]);
    const [first, native, reply] = r.completions();
    assert.equal(r.daemon.log.execution.turn(native!.turn_id)?.source, 'native');
    assert.equal(r.daemon.log.execution.turnForCommand('race-reply')?.id, reply!.turn_id);
    assert.equal(r.daemon.log.execution.turnForCommand('race-reply')?.phase, 'completed');
    assert.deepEqual([first!.result, native!.result, reply!.result], ['Send the authorization code', 'Concurrent background report', 'echo:after race']);
    assert.equal(new Set(r.completions().map((turn) => turn.turn_id)).size, 3);
    assert.equal(r.records().filter((entry) => entry.type === 'prompt' && entry.prompt === 'after race').length, 1);
  });

  it('reports uncertainty for a pasted message when the process dies during a competing native wakeup', async (t) => {
    const r = await rig(t, {}, true);
    const sessionId = 's_native_crash';
    r.upstream.send(command({ type: 'session.create', session_id: sessionId, project: 'app', prompt: 'background login', request_id: null, command_id: 'crash-start' }));
    await until(() => r.completions()[0]);
    r.upstream.send(command({ type: 'prompt.submit', session_id: sessionId, text: 'after race crash', command_id: 'crash-reply' }));
    await until(() => r.daemon.log.execution.recovery(sessionId)?.status === 'needs_confirmation' ? true : undefined);
    assert.equal(r.daemon.log.execution.turnForCommand('crash-reply')?.phase, 'confirmation');
    assert.equal(r.completions()[1]?.is_error, true);
    assert.equal(r.records().filter((entry) => entry.type === 'start').length, 1);
    assert.equal(r.records().filter((entry) => entry.type === 'prompt' && entry.prompt === 'after race crash').length, 0);
  });

  it('queues behind an approval, completes once, and resumes the same Session for a native question', async (t) => {
    const r = await rig(t);
    const sessionId = 's_pty0000001';
    r.upstream.send(command({ type: 'session.create', session_id: sessionId, project: 'app', prompt: 'tool', request_id: null }));
    const approval = await until(() => r.approvals()[0]);
    assert.equal(approval.session_id, sessionId);
    assert.equal(approval.origin, 'daemon');
    assert.equal(r.daemon.log.getSession(sessionId)?.state, 'parked');
    const agentId = r.daemon.log.getSession(sessionId)?.agent_session_id;
    assert.ok(agentId);
    r.upstream.send(command({ type: 'prompt.submit', session_id: sessionId, text: 'follow up 中文' }));
    await until(() => r.events.filter((event) => event.type === 'turn.started').length === 2 ? true : undefined);
    assert.equal(r.daemon.log.getSession(sessionId)?.state, 'parked');
    assert.equal(r.completions().length, 0);
    r.upstream.send(command({ type: 'approval.decide', session_id: sessionId, approval_id: approval.approval_id,
      decision: 'allow_once', message: null, answers: null, decided_by: 'fixture' }));
    await until(() => r.completions().length === 2 ? true : undefined);
    await until(() => readdirSync(r.runtimeDir).length === 0 ? true : undefined);
    assert.equal(r.approvals().length, 1);
    assert.ok(r.completions().every((completion) => !completion.is_error));
    assert.equal(r.records().filter((entry) => entry.type === 'start').length, 1);
    r.upstream.send(command({ type: 'prompt.submit', session_id: sessionId, text: 'question' }));
    const question = await until(() => r.approvals()[1]);
    assert.equal(question.session_id, sessionId);
    assert.equal(question.kind, 'clarification');
    assert.equal(r.daemon.log.getSession(sessionId)?.agent_session_id, agentId);
    r.upstream.send(command({ type: 'approval.decide', session_id: sessionId, approval_id: question.approval_id,
      decision: 'answer', message: null, answers: [['Spaces']], decided_by: 'fixture' }));
    await until(() => r.completions().length === 3 ? true : undefined);
    assert.equal(r.daemon.log.listSessions({ includeExited: true }).length, 1);
    assert.equal(r.events.filter((event) => event.type === 'turn.output').length, 3);
    assert.equal(r.completions().at(-1)?.cost_usd, null);
    // Neither the first message nor the cold resume waited behind anything; only the
    // follow-up sent while the first Turn was parked did.
    const queued = r.events.filter((event): event is Extract<ControlEvent, { type: 'notice' }> => event.type === 'notice' && event.key === 'notice.queued');
    assert.deepEqual(queued.map((event) => event.params), [{ count: 1 }]);
    await r.daemon.stop();
    assert.deepEqual(readdirSync(r.runtimeDir), []);
  });

  it('delivers localized input diagnostics without executing native commands or losing later queued work', async (t) => {
    const r = await rig(t);
    const sessionId = 's_pty0000002';
    r.upstream.send(command({ type: 'session.create', session_id: sessionId, project: 'app', prompt: 'tool', request_id: null }));
    const approval = await until(() => r.approvals()[0]);
    r.upstream.send(command({ type: 'prompt.submit', session_id: sessionId, text: '!printf should-not-run' }));
    r.upstream.send(command({ type: 'prompt.submit', session_id: sessionId, text: 'ordinary follow-up' }));
    await until(() => r.events.filter((event) => event.type === 'turn.started').length === 3 ? true : undefined);
    r.upstream.send(command({ type: 'approval.decide', session_id: sessionId, approval_id: approval.approval_id,
      decision: 'deny', message: 'declined', answers: null, decided_by: 'fixture' }));
    await until(() => r.completions().length === 3 ? true : undefined);
    assert.equal(r.completions()[1]?.is_error, true);
    assert.equal(r.completions()[2]?.is_error, false);
    assert.ok(r.events.some((event) => event.type === 'notice' && event.key === 'notice.terminalInputUnsupported' && event.text.includes('regular message')));
    assert.deepEqual(r.records().filter((entry) => entry.type === 'prompt').map((entry) => entry.prompt), ['tool', 'ordinary follow-up']);
  });
});
