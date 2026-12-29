import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import type { AgentEvent, AgentSpawnSpec } from '@boss/protocol';
import { createClaudeAdapterFactory } from './index.js';
import { ClaudePtyAdapter, forkEnv, type ClaudePtyAdapterOptions } from './pty-adapter.js';
import { writePtyFixture } from './pty-fixture.js';
import { CLAUDE_PTY_REQUEST_TIMEOUT_S } from './settings.js';

const spec: AgentSpawnSpec = { agentKind: 'claude', cwd: '/', resumeSessionId: null,
  mode: null, model: null, hookCommand: 'hook', extraArgs: [], env: {} };

async function until<T>(fn: () => T | undefined, timeout = 5000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = fn();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error('timed out waiting for terminal evidence');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function rig(t: TestContext, env: Record<string, string> = {}, options: ClaudePtyAdapterOptions = {}, overrides: Partial<AgentSpawnSpec> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pty-agent-'));
  const fixture = writePtyFixture(root);
  const adapter = new ClaudePtyAdapter({ ...spec, cwd: root, hookCommand: fixture.hookCommand, ...overrides, env: { ...fixture.env, ...env } },
    { bin: fixture.bin, runtimeDir: fixture.runtimeDir, pasteDelayMs: 15, startupInputDelayMs: 15, startTimeoutMs: 2000, inputTimeoutMs: 2000, stopGraceMs: 250, ...options });
  const events: AgentEvent[] = [];
  adapter.onEvent((event) => events.push(event));
  t.after(async () => { await adapter.stop(); });
  return { ...fixture, adapter, events,
    completed: () => events.filter((event): event is Extract<AgentEvent, { type: 'agent.turn_completed' }> => event.type === 'agent.turn_completed'),
    requests: () => events.filter((event): event is Extract<AgentEvent, { type: 'agent.request' }> => event.type === 'agent.request'),
  };
}

describe('interactive Claude PTY + hooks', () => {
  it('is the default Claude factory and starts a terminal without print/stream flags or permission overrides', () => {
    const adapter = createClaudeAdapterFactory()(spec);
    assert.ok(adapter instanceof ClaudePtyAdapter);
    const args = adapter.buildArgs();
    assert.equal(args.includes('-p'), false);
    assert.equal(args.includes('--input-format'), false);
    assert.equal(args.includes('--permission-prompts'), false);
    assert.equal(args.includes('--permission-mode'), false);
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!);
    assert.equal('permissions' in settings, false);
    for (const event of ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'MessageDisplay', 'PreToolUse', 'SubagentStart', 'SubagentStop', 'Stop', 'StopFailure', 'PermissionRequest', 'Elicitation']) assert.ok(settings.hooks[event]);
    // Without it, Claude Code's auto-mode setup question took the next message's Enter.
    assert.equal(settings.skillOverrides['auto-mode-setup'], 'off');
  });

  it('lets the hooks that wait on the Operator outlast the native ten minutes, and says so', () => {
    // Without a timeout of its own Claude Code cancels a parked hook at 600 s, and the
    // owned terminal is then left on a dialog nobody can reach (settings.ts).
    const adapter = new ClaudePtyAdapter(spec);
    const settings = JSON.parse(adapter.buildArgs()[adapter.buildArgs().indexOf('--settings') + 1]!);
    const timeout = (event: string) => settings.hooks[event][0].hooks[0].timeout;
    assert.equal(CLAUDE_PTY_REQUEST_TIMEOUT_S, 7 * 24 * 60 * 60);
    assert.equal(timeout('PermissionRequest'), CLAUDE_PTY_REQUEST_TIMEOUT_S);
    assert.equal(timeout('Elicitation'), CLAUDE_PTY_REQUEST_TIMEOUT_S);
    for (const event of ['SessionStart', 'UserPromptSubmit', 'MessageDisplay', 'PreToolUse', 'Stop']) assert.equal(timeout(event), undefined, event);
    assert.equal(adapter.requestParkCapMs, CLAUDE_PTY_REQUEST_TIMEOUT_S * 1000);
    // A JavaScript timer holds at most 2^31 - 1 ms; past that it fires at once.
    assert.ok(CLAUDE_PTY_REQUEST_TIMEOUT_S * 1000 < 2 ** 31 - 1);
  });

  // `--resume <source>` without `--fork-session` would make a side chat a second writer of
  // its task's transcript; an id Claude picked would not match the hooks Boss Agent routes by.
  it('copies a side chat\'s source under its own id, and says when the source is live', () => {
    const fork = { agentSessionId: 'source-id', transcriptPath: null, sourceLive: true };
    const adapter = new ClaudePtyAdapter({ ...spec, forkFrom: fork });
    const args = adapter.buildArgs();
    assert.deepEqual(args.slice(0, 5), ['--resume', 'source-id', '--fork-session', '--session-id', args[4]]);
    assert.match(args[4]!, /^[0-9a-f-]{36}$/);
    assert.notEqual(args[4], 'source-id');
    assert.equal(adapter.agentSessionId, null, 'its own id is not claimed until Claude starts with it');
    assert.deepEqual(forkEnv({ ...spec, forkFrom: fork }, new Date(0)), { CLAUDE_CODE_RESUME_SOURCE_ALIVE: '|1970-01-01T00:00:00.000Z|source-id' });
    assert.deepEqual(forkEnv({ ...spec, forkFrom: { ...fork, sourceLive: false } }), {});
    // Once the copy is a conversation of its own, it is resumed like any other.
    assert.deepEqual(new ClaudePtyAdapter({ ...spec, forkFrom: fork, resumeSessionId: 'copy-id' }).buildArgs().slice(0, 2), ['--resume', 'copy-id']);
  });

  it('preserves selected native settings and resumes the same agent id', () => {
    const adapter = new ClaudePtyAdapter({ ...spec, mode: 'plan', model: 'custom', reasoningEffort: 'high', resumeSessionId: 'saved', extraArgs: ['--verbose'] });
    const args = adapter.buildArgs();
    assert.deepEqual(args.slice(0, 2), ['--resume', 'saved']);
    for (const [flag, value] of [['--permission-mode', 'plan'], ['--model', 'custom'], ['--effort', 'high']]) assert.equal(args[args.indexOf(flag!) + 1], value);
    assert.equal(args.at(-1), '--verbose');
  });

  for (const [dialog, keys, resumeSessionId] of [
    ['trust-no-first', ['\x1b[B', '\r'], null],
    ['trust-yes-first', ['\x1b[A', '\r'], 'saved'],
    ['trust-selected', ['\r'], null],
    ['trust-fragmented', ['\x1b[B', '\r'], 'saved'],
    ['trust-transient', ['\x1b[B', '\r'], null],
    ['trust-backstop', ['\x1b[B', '\r'], null],
    // Claude Code 2.1.355's words. Read by the old ones, no task started in a new folder.
    ['trust-reworded', ['\x1b[B', '\r'], null],
    ['trust-repository', ['\x1b[B', '\r'], null],
  ] as const) {
    it(`accepts ${dialog} once before startup and queued input${resumeSessionId ? ' on resume' : ''}`, async (t) => {
      const r = rig(t, { PTY_FIXTURE_DIALOG: dialog }, {}, { resumeSessionId, mode: 'auto' });
      r.adapter.submit('first message');
      await r.adapter.start();
      await until(() => r.completed()[0]);
      const records = r.records();
      const presses = records.filter((entry) => entry.type === 'dialog-key');
      assert.deepEqual(presses.map((entry) => entry.key), keys);
      assert.ok(presses.every((entry) => entry.rendered));
      assert.equal(records.filter((entry) => entry.type === 'trusted').length, 1);
      assert.ok(records.findIndex((entry) => entry.type === 'trusted') < records.findIndex((entry) => entry.event === 'SessionStart'));
      assert.deepEqual(records.filter((entry) => entry.type === 'prompt').map((entry) => entry.prompt), ['first message']);
      assert.equal(r.completed()[0]?.is_error, false);
      const args = records[0]!.args as string[];
      assert.equal(args[args.indexOf('--permission-mode') + 1], 'auto');
      assert.equal(args.includes('--dangerously-skip-permissions'), false);
      assert.equal(r.events.filter((event) => event.type === 'agent.ready').length, 1);
    });
  }

  it('confirms the exact native Auto opt-in only for an Auto Session', async (t) => {
    const r = rig(t, { PTY_FIXTURE_DIALOG: 'auto' }, {}, { mode: 'auto' });
    r.adapter.submit('first message');
    await r.adapter.start();
    await until(() => r.completed()[0]);
    assert.deepEqual(r.records().filter((entry) => entry.type === 'dialog-key').map((entry) => entry.key), ['\r']);
    assert.equal(r.records().filter((entry) => entry.type === 'auto-enabled').length, 1);
  });

  it('confirms workspace trust and then the exact native Auto opt-in', async (t) => {
    const r = rig(t, { PTY_FIXTURE_DIALOG: 'trust-auto' }, {}, { mode: 'auto' });
    r.adapter.submit('first message');
    await r.adapter.start();
    await until(() => r.completed()[0]);
    assert.deepEqual(r.records().filter((entry) => entry.type === 'dialog-key').map((entry) => entry.key), ['\x1b[B', '\r', '\r']);
    assert.equal(r.records().filter((entry) => entry.type === 'trusted').length, 1);
    assert.equal(r.records().filter((entry) => entry.type === 'auto-enabled').length, 1);
  });

  for (const dialog of ['login', 'auto', 'unknown', 'ambiguous', 'incomplete', 'trust-login', 'trust-home']) {
    it(`leaves ${dialog} unanswered and cleans up after the startup deadline`, async (t) => {
      const r = rig(t, { PTY_FIXTURE_DIALOG: dialog }, { startTimeoutMs: 1000 }, { mode: dialog === 'auto' ? 'acceptEdits' : 'auto' });
      r.adapter.submit('must stay queued');
      await assert.rejects(r.adapter.start(), /SessionStart/);
      assert.ok(r.records().some((entry) => entry.type === 'start'));
      const presses = r.records().filter((entry) => entry.type === 'dialog-key');
      assert.deepEqual(presses.map((entry) => entry.key), dialog === 'trust-login' ? ['\x1b[B', '\r'] : []);
      assert.ok(presses.every((entry) => entry.dialog.startsWith('trust-')));
      assert.equal(r.records().some((entry) => entry.type === 'prompt'), false);
      assert.equal(r.events.some((event) => event.type === 'agent.ready'), false);
      assert.ok(r.events.some((event) => event.type === 'agent.notice' && event.key === 'notice.terminalStartUnconfirmed'));
      assert.equal(r.adapter.running, false);
      assert.deepEqual(readdirSync(r.runtimeDir), []);
    });
  }

  it('still requires SessionStart after accepting workspace trust', async (t) => {
    const r = rig(t, { PTY_FIXTURE_DIALOG: 'trust-selected', PTY_FIXTURE_NO_START: '1' }, { startTimeoutMs: 1000 });
    r.adapter.submit('must stay queued');
    await assert.rejects(r.adapter.start(), /SessionStart/);
    assert.equal(r.records().filter((entry) => entry.type === 'trusted').length, 1);
    assert.equal(r.records().some((entry) => entry.type === 'prompt'), false);
    assert.equal(r.events.some((event) => event.type === 'agent.ready'), false);
    assert.deepEqual(readdirSync(r.runtimeDir), []);
  });

  it('can stop while waiting for a trust selection repaint without sending Enter or retrying keys', async (t) => {
    const r = rig(t, { PTY_FIXTURE_DIALOG: 'trust-frozen' });
    const rejected = assert.rejects(r.adapter.start(), /stopped/);
    await until(() => r.records().find((entry) => entry.type === 'dialog-key'));
    await r.adapter.stop();
    await rejected;
    assert.deepEqual(r.records().filter((entry) => entry.type === 'dialog-key').map((entry) => entry.key), ['\x1b[B']);
    assert.equal(r.records().some((entry) => entry.type === 'trusted'), false);
    assert.equal(r.events.some((event) => event.type === 'agent.notice'), false, 'a start Boss Agent stopped is not one the Operator has to finish');
    assert.equal(r.adapter.running, false);
    assert.deepEqual(readdirSync(r.runtimeDir), []);
  });

  it('never treats trust-looking output after SessionStart as a startup menu', async (t) => {
    const r = rig(t);
    await r.adapter.start();
    r.adapter.submit('trust-looking output');
    await until(() => r.records().find((entry) => entry.type === 'prompt'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(r.records().some((entry) => entry.type === 'dialog-key'), false);
    assert.equal(r.records().some((entry) => entry.type === 'trusted'), false);
    await r.adapter.stop();
    assert.deepEqual(readdirSync(r.runtimeDir), []);
  });

  it('uses a real TTY, confirms multiline input, streams once, and serializes several Turns with duplicate hooks', async (t) => {
    const r = rig(t, { PTY_FIXTURE_DUPLICATES: '1' });
    await r.adapter.start();
    const first = '中文第一行\nsecond line\t$HOME `literal`';
    const nativeFirst = first.replace(/\t/g, '    ');
    r.adapter.submit(first);
    r.adapter.submit('literal prefix');
    await until(() => r.completed().length === 2 ? true : undefined);
    assert.equal(r.records().filter((entry) => entry.type === 'start').length, 1);
    const start = r.records().find((entry) => entry.type === 'start')!;
    assert.equal(start.stdin, true); assert.equal(start.stdout, true);
    assert.deepEqual(r.records().filter((entry) => entry.type === 'prompt').map((entry) => entry.prompt), [nativeFirst, 'literal prefix']);
    assert.equal(r.records().some((entry) => entry.type === 'overlap'), false);
    assert.deepEqual(r.events.filter((event) => event.type === 'agent.text').map((event) => event.text), ['echo:' + nativeFirst, 'echo:literal prefix']);
    assert.equal(r.events.filter((event) => event.type === 'agent.ready').length, 1);
    assert.equal(r.events.filter((event) => event.type === 'agent.model').length, 1);
    assert.ok(r.completed().every((event) => !event.is_error && event.cost_usd === null));
  });

  it('names its own process and reports the native permission mode its hooks carry, once per change', async (t) => {
    // A takeover resumes a terminal conversation in the mode the terminal last used,
    // and tells the Runtime's process from any other writer by its pid (ADR-0025).
    const r = rig(t, { PTY_FIXTURE_PERMISSION_MODE: 'default', PTY_FIXTURE_PERMISSION_MODE_LATER: 'acceptEdits' });
    assert.equal(r.adapter.pid, null);
    await r.adapter.start();
    assert.equal(typeof r.adapter.pid, 'number');
    r.adapter.submit('first');
    r.adapter.submit('second');
    await until(() => r.completed().length === 2 ? true : undefined);
    assert.deepEqual(r.events.filter((event) => event.type === 'agent.permission_mode').map((event) => event.mode), ['default', 'acceptEdits']);
    await r.adapter.stop();
    assert.equal(r.adapter.pid, null);
  });

  it('counts only prompts behind an earlier one, not the next Turn waiting for its paste', async (t) => {
    // The Daemon reads the depth as soon as submit returns and tells the Operator
    // that many earlier messages are ahead.
    const r = rig(t);
    await r.adapter.start();
    r.adapter.submit('first');
    assert.equal(r.adapter.queueDepth, 0);
    r.adapter.submit('second');
    assert.equal(r.adapter.queueDepth, 1);
    await until(() => r.completed().length === 2 ? true : undefined);
    assert.equal(r.adapter.queueDepth, 0);
    r.adapter.submit('third');
    assert.equal(r.adapter.queueDepth, 0);
    await until(() => r.completed().length === 3 ? true : undefined);
  });

  it('routes approvals through the existing answer schema and deduplicates global and inline requests', async (t) => {
    const r = rig(t, { PTY_FIXTURE_DUPLICATES: '1' });
    await r.adapter.start();
    r.adapter.submit('tool'); r.adapter.submit('after');
    const request = await until(() => r.requests()[0]);
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(r.requests().length, 1);
    assert.equal(r.completed().length, 0);
    assert.equal(r.adapter.queueDepth, 1);
    assert.equal(request.session_scope, true);
    r.adapter.answer(request.request_id, { decision: 'allow_session', message: null, answers: null });
    await until(() => r.completed().length === 2 ? true : undefined);
    const reply = JSON.parse(r.records().find((entry) => entry.type === 'answer')!.output);
    assert.equal(reply.hookSpecificOutput.decision.behavior, 'allow');
    assert.equal(reply.hookSpecificOutput.decision.updatedPermissions[0].destination, 'session');
    assert.equal(r.events.filter((event) => event.type === 'agent.request_withdrawn').length, 0);
  });

  it('forwards native questions and returns the Operator answer through the hook', async (t) => {
    const r = rig(t);
    await r.adapter.start(); r.adapter.submit('question');
    const request = await until(() => r.requests()[0]);
    assert.equal(request.kind, 'clarification');
    assert.equal(request.questions?.[0]?.question, 'Tabs or spaces?');
    r.adapter.answer(request.request_id, { decision: 'answer', message: null, answers: [['Spaces']] });
    await until(() => r.completed()[0]);
    assert.match(r.records().find((entry) => entry.type === 'answer')!.output, /Indentation: Spaces/);
  });

  it('preserves typed MCP form answers and hands a cancelled request back without inventing a decision', async (t) => {
    const r = rig(t);
    await r.adapter.start(); r.adapter.submit('form');
    const request = await until(() => r.requests()[0]);
    assert.equal(request.kind, 'elicitation');
    r.adapter.answer(request.request_id, { decision: 'answer', message: null, answers: [['4']] });
    await until(() => r.completed()[0]);
    const output = JSON.parse(r.records().find((entry) => entry.type === 'answer')!.output);
    assert.deepEqual(output.hookSpecificOutput.content, { count: 4 });
    r.adapter.submit('tool');
    const second = await until(() => r.requests()[1]);
    r.adapter.handBack(second.request_id, 'Operator dismissed the card');
    await until(() => r.completed()[1]);
    assert.equal(r.records().filter((entry) => entry.type === 'answer')[1]!.output, '');
  });

  it('ends an unanswerable question with a recovery notice instead of leaving queued input stuck', async (t) => {
    const r = rig(t, { PTY_FIXTURE_DUPLICATES: '1' }, { requestRecoveryMs: 200 });
    await r.adapter.start(); r.adapter.submit('lost question'); r.adapter.submit('queued');
    const request = await until(() => r.requests()[0]);
    r.expireRequest();
    await until(() => r.events.find((event) => event.type === 'agent.exited'));
    assert.equal(r.events.filter((event) => event.type === 'agent.request_withdrawn' && event.request_id === request.request_id).length, 1);
    assert.ok(r.events.some((event) => event.type === 'agent.notice' && event.key === 'notice.terminalRequestLost'));
    assert.equal(r.completed()[0]?.is_error, true);
    assert.equal(r.completed()[0]?.interrupted, false);
    assert.deepEqual(r.records().filter((entry) => entry.type === 'prompt').map((entry) => entry.prompt), ['lost question']);
    assert.ok(r.records().filter((entry) => entry.event === 'PermissionRequest').every((entry) => !entry.output));
    assert.deepEqual(readdirSync(r.runtimeDir), []);
  });

  it('allows native progress after a request disappears without stopping a recovered Turn', async (t) => {
    const r = rig(t, {}, { requestRecoveryMs: 1500 });
    await r.adapter.start(); r.adapter.submit('recovered question'); r.adapter.submit('after');
    await until(() => r.requests()[0]);
    r.expireRequest();
    await until(() => r.completed().length === 2 ? true : undefined);
    assert.ok(r.completed().every((event) => !event.is_error));
    assert.equal(r.adapter.running, true);
    assert.equal(r.events.some((event) => event.type === 'agent.notice' && event.key === 'notice.terminalRequestLost'), false);
  });

  it('bounds a dismissed question that falls back to an inaccessible native dialog', async (t) => {
    const r = rig(t, {}, { requestRecoveryMs: 200 });
    await r.adapter.start(); r.adapter.submit('lost question');
    const request = await until(() => r.requests()[0]);
    r.adapter.handBack(request.request_id, 'dismissed');
    await until(() => r.events.find((event) => event.type === 'agent.exited'));
    assert.equal(r.completed()[0]?.is_error, true);
    assert.ok(r.events.some((event) => event.type === 'agent.notice' && event.key === 'notice.terminalRequestLost'));
    assert.equal(r.records().find((entry) => entry.type === 'answer')?.output, '');
  });

  for (const prompt of ['parallel lost', 'parallel lost duplicate']) {
    it(`preserves another parallel request before recovering ${prompt}`, async (t) => {
      const recoveryMs = 750;
      const r = rig(t, {}, { requestRecoveryMs: recoveryMs });
      await r.adapter.start(); r.adapter.submit(prompt);
      await until(() => r.requests().length === 2 ? true : undefined);
      const first = r.requests().find((request) => request.tool_input.command === 'first')!;
      const second = r.requests().find((request) => request.tool_input.command === 'second')!;
      r.expireRequest();
      await until(() => r.events.find((event) => event.type === 'agent.request_withdrawn' && event.request_id === first.request_id));
      await new Promise((resolve) => setTimeout(resolve, recoveryMs + 100));
      assert.equal(r.adapter.running, true);
      assert.equal(r.completed().length, 0);
      r.adapter.answer(second.request_id, { decision: 'allow_once', message: null, answers: null });
      await until(() => r.events.find((event) => event.type === 'agent.exited'));
      assert.equal(r.completed()[0]?.is_error, true);
      assert.ok(r.events.some((event) => event.type === 'agent.notice' && event.key === 'notice.terminalRequestLost'));
      assert.equal(r.requests().length, 2);
      if (prompt === 'parallel lost duplicate') assert.equal(r.records().filter((entry) => entry.event === 'PermissionRequest').length, 3);
    });
  }

  for (const prompt of ['background', 'background legacy', 'background snapshot', 'background stale', 'scheduled wakeup']) {
    it(`finishes the foreground of ${prompt}, accepts chat, and records its later native wakeup`, async (t) => {
      const r = rig(t, { PTY_FIXTURE_DUPLICATES: '1' });
      await r.adapter.start(); r.adapter.submit(prompt); r.adapter.submit('after');
      await until(() => r.records().find((entry) => entry.type === 'background-waiting'));
      await until(() => r.completed().length === 2 ? true : undefined);
      assert.equal(r.adapter.running, true);
      assert.equal(r.adapter.queueDepth, 0);
      assert.equal(r.completed()[0]?.result, 'Background work is still running');
      assert.equal(r.completed()[1]?.result, 'echo:after');
      assert.ok(r.adapter.background && (!r.adapter.background.known || r.adapter.background.tasks > 0 || r.adapter.background.scheduled > 0));
      const finishing = r.events.length;
      r.finishBackground();
      await until(() => r.completed().length === 3 ? true : undefined);
      assert.equal(r.completed()[2]?.result, 'Final report after background work');
      assert.equal(r.events.filter((event) => event.type === 'agent.native_turn_started').length, 1);
      assert.deepEqual(r.adapter.background && { tasks: r.adapter.background.tasks, scheduled: r.adapter.background.scheduled, known: r.adapter.background.known }, { tasks: 0, scheduled: 0, known: true });
      assert.equal(r.adapter.background?.report_pending, undefined, 'the parent\'s Stop registry closes the report window');
      const changes = r.events.slice(finishing).flatMap((event) => event.type === 'agent.background_changed' ? [event.background] : []);
      const stops = changes.filter((background) => background.report_pending);
      if (prompt === 'background' || prompt === 'background legacy') {
        // Each child leaves the count as it stops, while its own registry entry still
        // reads running, and the process stays until the parent's report Turn ends.
        assert.deepEqual([...new Set(stops.map((background) => background.tasks))], [5, 4, 3, 2, 1, 0]);
        assert.ok(stops.every((background) => background.known && background.scheduled === 0));
        const closed = changes.findIndex((background) => !background.report_pending);
        assert.ok(closed > 0 && changes.slice(0, closed).every((background) => background.report_pending), 'nothing released the process before the parent\'s Stop');
        assert.ok(changes.slice(closed).every((background) => !background.report_pending && background.known && background.tasks === 0));
      } else assert.equal(stops.length, 0);
      assert.equal(r.events.some((event) => event.type === 'agent.notice' && event.key === 'notice.terminalInputMismatch'), false);
      assert.equal(r.records().some((entry) => entry.type === 'background-blocked' || entry.type === 'overlap'), false);
      assert.equal(r.events.some((event) => event.type === 'agent.text' && event.text === 'Internal subagent report'), false);
    });
  }

  it('interrupts foreground work while independently retaining background resources', async (t) => {
    const r = rig(t);
    await r.adapter.start(); r.adapter.submit('background');
    await until(() => r.records().find((entry) => entry.type === 'background-waiting'));
    await until(() => r.completed()[0]);
    assert.equal(r.adapter.interrupt(), false, 'the completed foreground is already at rest');
    r.adapter.submit('hang');
    await until(() => r.records().find((entry) => entry.type === 'prompt' && entry.prompt === 'hang'));
    assert.equal(r.adapter.interrupt(), true);
    await until(() => r.completed()[1]);
    assert.equal(r.completed()[1]?.interrupted, true);
    assert.equal(r.completed()[1]?.is_error, true);
    assert.equal(r.adapter.running, true);
  });

  // Claude's input hook reports a message without its trailing newline. Compared exactly,
  // such a reply was taken for a background wakeup, and the agent stopped after answering it.
  for (const reply of ['authorization code', 'authorization code\n']) {
    it(`delivers an authorization reply${reply.endsWith('\n') ? ' ending in a newline' : ''} while the background login is waiting for it`, async (t) => {
      const r = rig(t, { PTY_FIXTURE_DUPLICATES: '1' });
      await r.adapter.start();
      r.adapter.submit('background login'); r.adapter.submit(reply);
      await until(() => r.completed().length === 2 ? true : undefined);
      assert.deepEqual(r.records().filter((entry) => entry.type === 'prompt').map((entry) => entry.prompt), ['background login', 'authorization code']);
      assert.equal(r.records().filter((entry) => entry.type === 'login-continued').length, 1);
      assert.equal(r.records().filter((entry) => entry.type === 'start').length, 1);
      assert.equal(r.records().some((entry) => entry.type === 'overlap'), false);
      assert.ok(r.completed().every((event) => !event.is_error));
      assert.equal(r.events.filter((event) => event.type === 'agent.turn_accepted').length, 2);
      assert.equal(r.events.some((event) => event.type === 'agent.native_turn_started'), false);
    });
  }

  it('settles StopFailure even with live background work and accepts a follow-up', async (t) => {
    const r = rig(t);
    await r.adapter.start(); r.adapter.submit('failure background'); r.adapter.submit('after');
    await until(() => r.completed().length === 2 ? true : undefined);
    assert.equal(r.completed()[0]?.is_error, true);
    assert.equal(r.completed()[1]?.result, 'echo:after');
    assert.equal(r.adapter.running, true);
    assert.equal(r.adapter.background?.tasks, 1);
  });

  for (const missingId of [false, true]) it(`keeps an already-pasted user message when a native wakeup wins the input race${missingId ? ' without native IDs' : ''}`, async (t) => {
    const r = rig(t, { PTY_FIXTURE_DUPLICATES: '1', ...(missingId ? { PTY_FIXTURE_NO_TURN_ID: '1' } : {}) });
    await r.adapter.start(); r.adapter.submit('background login');
    await until(() => r.completed()[0]);
    r.adapter.submit('after race');
    await until(() => r.completed().length === 3 ? true : undefined);
    assert.deepEqual(r.completed().map((event) => event.result), ['Send the authorization code', 'Concurrent background report', 'echo:after race']);
    assert.equal(r.events.filter((event) => event.type === 'agent.native_turn_started').length, 1);
    assert.equal(r.events.filter((event) => event.type === 'agent.turn_accepted').length, 2);
    assert.equal(r.records().filter((entry) => entry.type === 'prompt' && entry.prompt === 'after race').length, 1);
    assert.equal(r.events.some((event) => event.type === 'agent.text' && event.text.includes('Late native report')), false);
    assert.equal(r.events.some((event) => event.type === 'agent.notice'), false);
  });

  // Claude takes a pasted picture path as the picture, and its hook reports a mark in the
  // path's place: a message refused for that would drop every picture sent (ADR-0035).
  it('pastes pictures as their paths, presses Enter once Claude has taken them, and knows their marks', async (t) => {
    const r = rig(t, { PTY_FIXTURE_BOX: '1', PTY_FIXTURE_PICTURE_MS: '300' }, { screenSettleMs: 1000 });
    const folder = dirname(r.bin);
    const shot = join(folder, 'shot.png');
    const notes = join(folder, 'notes.pdf');
    writeFileSync(shot, Buffer.from('89504e470d0a1a0a', 'hex'));
    writeFileSync(notes, '%PDF-1.4');
    const picture = { id: 'a0000000000000001', name: 'shot.png', path: shot, size: 8, mime: 'image/png', image: true };
    await r.adapter.start();
    r.adapter.submit('What failed?', undefined, undefined, [picture, { id: 'a0000000000000002', name: 'notes.pdf', path: notes, size: 8, mime: 'application/pdf', image: false }]);
    await until(() => r.completed()[0], 5000);
    // A picture alone is a message too.
    r.adapter.submit('', undefined, undefined, [picture]);
    await until(() => r.completed()[1], 5000);
    assert.deepEqual(r.records().filter((entry) => entry.type === 'prompt').map((entry) => entry.prompt), [`[Image #1]What failed?\n\nAttached file: ${notes}`, '[Image #1]']);
    assert.ok(r.completed().every((done) => !done.is_error));
    assert.equal(r.records().some((entry) => entry.type === 'enter-lost'), false, 'no Enter went while Claude read the pictures');
    assert.equal(r.events.some((event) => event.type === 'agent.notice' || event.type === 'agent.protocol_error'), false);
  });

  // Claude makes the same picture of a path line the Operator wrote into their own words.
  // Its Enter can arrive while Claude reads the picture; the second Enter delivers it.
  it('takes the mark Claude stands in for a picture path written into the words', async (t) => {
    const r = rig(t, { PTY_FIXTURE_BOX: '1', PTY_FIXTURE_PICTURE_MS: '50' }, { enterRetryMs: 100, screenSettleMs: 40, inputTimeoutMs: 3000 });
    const shot = join(dirname(r.bin), 'typed.png');
    writeFileSync(shot, Buffer.from('89504e470d0a1a0a', 'hex'));
    await r.adapter.start();
    r.adapter.submit(`Look at this\n\n${shot}\n\nand say what failed`);
    await until(() => r.completed()[0], 5000);
    // Claude rebuilds the words of such a paste without its blank lines.
    assert.deepEqual(r.records().filter((entry) => entry.type === 'prompt').map((entry) => entry.prompt), ['[Image #1]Look at this\nand say what failed']);
    assert.equal(r.completed()[0]!.is_error, false);
    assert.equal(r.events.some((event) => event.type === 'agent.protocol_error'), false);
  });

  for (const [prompt, delivered] of [['dropped enter once', true], ['dropped enter twice', false]] as const) {
    it(`presses Enter once more for "${prompt}" still in the box, and never a third time`, async (t) => {
      const r = rig(t, { PTY_FIXTURE_BOX: '1' }, { enterRetryMs: 100, screenSettleMs: 40, inputTimeoutMs: 1500 });
      await r.adapter.start(); r.adapter.submit(prompt);
      await until(() => r.events.find((event) => event.type === (delivered ? 'agent.turn_completed' : 'agent.exited')), 5000);
      assert.equal(r.records().filter((entry) => entry.type === 'enter-dropped').length, delivered ? 1 : 2);
      assert.equal(r.records().filter((entry) => entry.type === 'prompt').length, delivered ? 1 : 0);
      if (delivered) assert.equal(r.completed()[0]?.is_error, false);
      else {
        // Claude never took it, by its own records: the caller delivers it again, so no
        // failed Turn and no "send it again".
        const exited = r.events.find((event) => event.type === 'agent.exited');
        assert.equal(exited?.type === 'agent.exited' && exited.stop_reason, 'input_unconfirmed');
        assert.ok(r.events.some((event) => event.type === 'agent.input_undelivered'));
        assert.equal(r.completed().length, 0);
        assert.equal(r.events.some((event) => event.type === 'agent.notice'), false);
      }
    });
  }

  // Claude drops the invisible characters of a paste, such as the zero-width space Slack
  // copies after an italic line, and holds the Enter after a bidi mark for a review.
  // Compared exactly, such a message was refused at its hook and the agent stopped.
  for (const [what, message] of [['a zero-width space', '_a person confirms the cause_\u200b\nwhat is this?'], ['a bidi mark', 'rename \u202eabc']] as const) {
    it(`delivers a message holding ${what}, which Claude drops from the paste`, async (t) => {
      const r = rig(t, { PTY_FIXTURE_BOX: '1' }, { enterRetryMs: 100, screenSettleMs: 40, inputTimeoutMs: 3000 });
      await r.adapter.start(); r.adapter.submit(message);
      await until(() => r.completed()[0], 5000);
      assert.equal(r.completed()[0]!.is_error, false);
      assert.equal(r.records().filter((entry) => entry.type === 'prompt').length, 1);
      assert.equal(r.events.some((event) => event.type === 'agent.notice'), false);
    });
  }

  // Claude Code asks whether to teach auto mode its environment at the end of a Turn, over
  // its box and with Yes chosen. The next message's Enter answered it, a setup wizard took
  // the screen, and the message was lost with the agent's background work (gpu-box,
  // 2026-12-21). What Claude wrote as it was stopped then kept the message from going again.
  it('presses no Enter for a message its box did not take, and hands the message to a fresh agent', async (t) => {
    const r = rig(t, { PTY_FIXTURE_BOX: '1', PTY_FIXTURE_OFFER: '1' }, { boxWaitMs: 300 });
    await r.adapter.start(); r.adapter.submit('background login');
    await until(() => r.completed()[0]);
    r.adapter.submit('how is it going?');
    const exited = await until(() => r.events.find((event) => event.type === 'agent.exited'), 5000);
    assert.equal(r.records().some((entry) => entry.type === 'offer-accepted'), false, 'the question was not answered');
    assert.equal(exited.type === 'agent.exited' && exited.stop_reason, 'input_not_taken');
    assert.ok(r.events.some((event) => event.type === 'agent.input_undelivered'));
    assert.equal(r.completed().length, 1);
    assert.equal(r.events.some((event) => event.type === 'agent.notice'), false);
  });

  it('hands over again a message whose Enter a question took, past what Claude records of it', async (t) => {
    // No box is drawn, so the Enter goes unread, as on a screen this code cannot read.
    const r = rig(t, { PTY_FIXTURE_OFFER: '1' }, { inputTimeoutMs: 800 });
    await r.adapter.start(); r.adapter.submit('background login');
    await until(() => r.completed()[0]);
    r.adapter.submit('how is it going?');
    const exited = await until(() => r.events.find((event) => event.type === 'agent.exited'), 5000);
    assert.ok(r.records().some((entry) => entry.type === 'offer-accepted'));
    assert.equal(exited.type === 'agent.exited' && exited.stop_reason, 'input_unconfirmed');
    assert.ok(r.events.some((event) => event.type === 'agent.input_undelivered'), 'neither the wizard\'s command nor the killed task\'s notification is the message');
    assert.equal(r.events.some((event) => event.type === 'agent.notice'), false);
  });

  // A message Claude's transcript or history shows as taken may already be at work:
  // handing it over again could run it twice.
  for (const prompt of ['silent submit', 'silent history']) {
    it(`fails "${prompt}" without asking for it again, once Claude's own records show it`, async (t) => {
      const r = rig(t, {}, { inputTimeoutMs: 800 });
      await r.adapter.start(); r.adapter.submit(prompt);
      await until(() => r.events.find((event) => event.type === 'agent.exited'), 5000);
      assert.ok(r.records().some((entry) => entry.type === prompt.replace(' ', '-')));
      assert.equal(r.events.some((event) => event.type === 'agent.input_undelivered'), false);
      assert.equal(r.completed()[0]?.is_error, true);
      assert.ok(r.events.some((event) => event.type === 'agent.notice' && event.key === 'notice.terminalInputUnconfirmed'));
    });
  }

  // Claude queues a message while it compacts an idle conversation and confirms it only
  // once it takes it. Stopping the agent at the input deadline ended its background work,
  // and the message was never answered (gpu-box, 2026-11-30).
  it('waits for a message Claude queued behind its own work, keeping the agent and its background work', async (t) => {
    const r = rig(t, { PTY_FIXTURE_QUEUE_MS: '2500' }, { inputTimeoutMs: 1000 });
    await r.adapter.start(); r.adapter.submit('background');
    await until(() => r.completed()[0]);
    r.adapter.submit('during compaction reply');
    await until(() => r.completed()[1], 8000);
    assert.equal(r.completed()[1]?.is_error, false);
    assert.equal(r.completed()[1]?.result, 'echo:during compaction reply');
    assert.ok(r.records().some((entry) => entry.type === 'queued'));
    assert.equal(r.events.some((event) => event.type === 'agent.exited'), false);
    assert.equal(r.records().filter((entry) => entry.type === 'start').length, 1);
    assert.ok(r.adapter.running && (r.adapter.background?.tasks ?? 0) > 0);
  });

  // Esc ends Claude's compaction, and Claude then hands the queued message over at once.
  // Its Turn outlasts the interrupt's grace: an unconfirmed interrupt would end the agent.
  for (const [when, waitMs] of [['before', 300], ['after', 1500]] as const) {
    it(`runs a queued message stopped ${when} its input deadline, keeping the agent and its background work`, async (t) => {
      const r = rig(t, { PTY_FIXTURE_QUEUE_MS: '60000' }, { inputTimeoutMs: 1000, interruptGraceMs: 600 });
      await r.adapter.start(); r.adapter.submit('background');
      await until(() => r.completed()[0]);
      r.adapter.submit('during compaction slow stop');
      await until(() => r.records().find((entry) => entry.type === 'queued'));
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      assert.equal(r.adapter.interrupt(), true);
      await until(() => r.completed()[1], 5000);
      assert.equal(r.completed()[1]?.is_error, false);
      assert.equal(r.completed()[1]?.result, 'echo:during compaction slow stop');
      assert.ok(r.records().some((entry) => entry.type === 'compaction-cancelled'));
      r.adapter.submit('after');
      await until(() => r.completed()[2], 5000);
      assert.equal(r.completed()[2]?.result, 'echo:after');
      assert.equal(r.events.some((event) => event.type === 'agent.exited'), false);
      assert.equal(r.records().filter((entry) => entry.type === 'start').length, 1);
      assert.ok((r.adapter.background?.tasks ?? 0) > 0);
    });
  }

  // A Stop before the model's first word gets no interrupt mark: Claude puts the message
  // back in its box. Waiting for a mark ended the agent and its background work after the
  // grace (hq-box, 2026-11-29), and a message left in the box joined the next one.
  it('ends a Turn stopped before any reply, empties the box Claude put it back in, and keeps the agent', async (t) => {
    const r = rig(t, { PTY_FIXTURE_BOX: '1' }, { interruptGraceMs: 3000, screenSettleMs: 100 });
    await r.adapter.start(); r.adapter.submit('background');
    await until(() => r.completed()[0]);
    r.adapter.submit('think silently');
    await until(() => r.records().find((entry) => entry.type === 'prompt' && entry.prompt === 'think silently'));
    assert.equal(r.adapter.interrupt(), true);
    await until(() => r.completed()[1], 5000);
    assert.equal(r.completed()[1]?.interrupted, true);
    assert.ok(r.records().some((entry) => entry.type === 'draft-cleared'));
    r.adapter.submit('after');
    await until(() => r.completed()[2], 5000);
    assert.equal(r.completed()[2]?.result, 'echo:after');
    assert.equal(r.records().some((entry) => entry.type === 'exit-armed'), false);
    assert.equal(r.events.some((event) => event.type === 'agent.exited'), false);
    assert.equal(r.records().filter((entry) => entry.type === 'start').length, 1);
    assert.ok((r.adapter.background?.tasks ?? 0) > 0);
  });

  it('repairs a lost Stop hook from the current native aggregate without replaying input', async (t) => {
    const r = rig(t);
    await r.adapter.start(); r.adapter.submit('stop hook lost');
    await until(() => r.completed()[0]);
    assert.equal(r.completed()[0]?.is_error, false);
    assert.equal(r.adapter.background?.known, false);
    r.adapter.submit('after');
    await until(() => r.completed()[1]);
    assert.equal(r.completed()[1]?.result, 'echo:after');
    assert.equal(r.records().filter((entry) => entry.type === 'prompt' && entry.prompt === 'stop hook lost').length, 1);
  });

  it('waits for interruption evidence and leaves the same terminal able to take the next Turn', async (t) => {
    const r = rig(t);
    await r.adapter.start(); r.adapter.submit('hang');
    await until(() => r.events.some((event) => event.type === 'agent.text_delta') ? true : undefined);
    assert.equal(r.adapter.interrupt(), true);
    const stopped = await until(() => r.completed()[0]);
    assert.equal(stopped.interrupted, true);
    assert.ok(r.records().some((entry) => entry.type === 'interrupted'));
    assert.equal(r.adapter.running, true);
    r.adapter.submit('again');
    await until(() => r.completed()[1]);
    assert.equal(r.completed()[1]!.interrupted, false);
    assert.equal(r.records().filter((entry) => entry.type === 'start').length, 1);
  });

  it('does not report success for a failed Turn or an agent that exits with partial output', async (t) => {
    const r = rig(t);
    await r.adapter.start(); r.adapter.submit('failure');
    await until(() => r.completed()[0]);
    assert.equal(r.completed()[0]!.is_error, true);
    r.adapter.submit('exit partial');
    await until(() => r.events.find((event) => event.type === 'agent.exited'));
    assert.equal(r.completed()[1]!.is_error, true);
    assert.ok(r.events.some((event) => event.type === 'agent.text' && event.text === 'parti'));
    assert.equal(r.completed().length, 2);
  });

  it('withdraws an interrupted pending request and terminates an unconfirmed interruption', async (t) => {
    const r = rig(t);
    await r.adapter.start(); r.adapter.submit('tool');
    const request = await until(() => r.requests()[0]);
    assert.equal(r.adapter.interrupt(), true);
    await until(() => r.completed()[0]);
    assert.equal(r.completed()[0]?.interrupted, true);
    assert.equal(r.events.filter((event) => event.type === 'agent.request_withdrawn' && event.request_id === request.request_id).length, 1);
    const deaf = rig(t, {}, { interruptGraceMs: 150 });
    await deaf.adapter.start(); deaf.adapter.submit('hang deaf');
    await until(() => deaf.events.find((event) => event.type === 'agent.text_delta'));
    deaf.adapter.interrupt();
    await until(() => deaf.events.find((event) => event.type === 'agent.exited'));
    assert.equal(deaf.completed()[0]?.interrupted, true);
    assert.ok(deaf.events.some((event) => event.type === 'agent.notice' && event.key === 'notice.terminalInterruptUnconfirmed'));
  });

  // A takeover that drops part of what the agent was doing ends the very work it was
  // meant to keep (ADR-0021). The same process must go on, its hooks must reach the new
  // code, its background wake-up must arrive there once, and the old code must let go.
  it('hands a settled agent with background work to new code, which takes its next message, its wake-up and its exit', async (t) => {
    const r = rig(t);
    const options = { bin: r.bin, runtimeDir: r.runtimeDir, pasteDelayMs: 15, inputTimeoutMs: 2000, stopGraceMs: 250 };
    await r.adapter.start(); r.adapter.submit('background');
    assert.equal(ClaudePtyAdapter.takeOver(r.adapter, options), null, 'nothing is handed over mid-Turn');
    await until(() => r.completed().length === 1 ? true : undefined);
    const pid = r.adapter.pid;
    const next = await until(() => ClaudePtyAdapter.takeOver(r.adapter, options) ?? undefined);
    const events: AgentEvent[] = [];
    next.onEvent((event) => events.push(event));
    t.after(async () => { await next.stop(); });
    const before = r.events.length;
    assert.equal(next.pid, pid);
    assert.equal(next.agentSessionId, r.adapter.agentSessionId);
    assert.ok(next.background && (next.background.tasks > 0 || !next.background.known));
    const done = () => events.filter((event): event is Extract<AgentEvent, { type: 'agent.turn_completed' }> => event.type === 'agent.turn_completed');
    next.submit('after');
    await until(() => done().length === 1 ? true : undefined);
    assert.equal(done()[0]?.result, 'echo:after');
    r.finishBackground();
    await until(() => done().length === 2 ? true : undefined);
    assert.equal(done()[1]?.result, 'Final report after background work');
    assert.equal(events.filter((event) => event.type === 'agent.native_turn_started').length, 1);
    assert.equal(new Set(r.records().filter((entry) => entry.type === 'prompt').map((entry) => entry.pid)).size, 1, 'one agent process throughout');
    await next.stop();
    assert.ok(events.some((event) => event.type === 'agent.exited'));
    assert.equal(r.events.length, before, 'the old code heard nothing after letting go');
  });

  it('gives a handed-over agent back to its own code when the successor cannot take it', async (t) => {
    const r = rig(t);
    await r.adapter.start(); r.adapter.submit('background');
    await until(() => r.completed().length === 1 ? true : undefined);
    const incompatible = (handover: Record<string, unknown> | null) => handover && ({ ...handover, emulator: '0.0.0', restore: handover.restore });
    const from = { exportForHandover: () => incompatible(r.adapter.exportForHandover() as Record<string, unknown> | null) };
    await until(() => {
      try { ClaudePtyAdapter.takeOver(from as never); return undefined; }
      catch (error) { return /incompatible terminal handover/.test(String(error)) ? true : undefined; }
    });
    r.adapter.submit('after');
    await until(() => r.completed().length === 2 ? true : undefined);
    assert.equal(r.completed()[1]?.result, 'echo:after');
    assert.equal(r.adapter.running, true);
  });

  // The Boss chose a stuck intern over one whose work an update ends: until a whole Turn
  // has gone through the new code, its doubts never stop the agent.
  it('keeps a taken-over agent whose first Turn cannot be confirmed, and ends that Turn instead', async (t) => {
    const r = rig(t);
    const options = { bin: r.bin, runtimeDir: r.runtimeDir, pasteDelayMs: 15, interruptGraceMs: 150, stopGraceMs: 250 };
    await r.adapter.start(); r.adapter.submit('background');
    await until(() => r.completed().length === 1 ? true : undefined);
    const next = await until(() => ClaudePtyAdapter.takeOver(r.adapter, options) ?? undefined);
    const events: AgentEvent[] = [];
    next.onEvent((event) => events.push(event));
    t.after(async () => { await next.stop(); });
    next.submit('hang deaf');
    await until(() => events.find((event) => event.type === 'agent.text_delta'));
    next.interrupt();
    await until(() => events.find((event) => event.type === 'agent.turn_completed'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(next.running, true);
    assert.equal(events.some((event) => event.type === 'agent.exited'), false);
    assert.ok(events.some((event) => event.type === 'agent.notice' && event.key === 'notice.terminalKeptAfterSwitch'));
    assert.equal(events.some((event) => event.type === 'agent.notice' && event.key === 'notice.terminalInterruptUnconfirmed'), false);
  });

  it('refuses changed terminal input before the fixture executes it and stops rather than resending', async (t) => {
    const r = rig(t, { PTY_FIXTURE_MISMATCH: '1' }, { inputTimeoutMs: 300 });
    await r.adapter.start(); r.adapter.submit('expected');
    await until(() => r.events.find((event) => event.type === 'agent.exited'));
    assert.equal(r.records().some((entry) => entry.type === 'prompt'), false);
    assert.ok(r.records().some((entry) => entry.type === 'blocked'));
    assert.equal(r.completed()[0]!.is_error, true);
    const refused = r.events.find((event) => event.type === 'agent.diagnostic' && event.message === 'input hook reply');
    assert.ok(refused?.type === 'agent.diagnostic');
    assert.equal(refused.fields.reply_kind, 'daemon.error');
    assert.equal(typeof refused.fields.hook_pid, 'number');
    assert.equal(typeof refused.fields.queue_ms, 'number');
    assert.equal(typeof refused.fields.handling_ms, 'number');
  });

  it('notices a sibling hook rejecting an acknowledged prompt instead of leaving the task working forever', async (t) => {
    const r = rig(t);
    await r.adapter.start(); r.adapter.submit('policy blocked');
    await until(() => r.events.find((event) => event.type === 'agent.exited'));
    assert.ok(r.records().some((entry) => entry.type === 'policy-blocked'));
    assert.equal(r.records().some((entry) => entry.type === 'prompt'), false);
    assert.equal(r.completed()[0]?.is_error, true);
    assert.ok(r.events.some((event) => event.type === 'agent.notice' && event.key === 'notice.terminalInputUnconfirmed'));
    const stopped = r.events.find((event) => event.type === 'agent.diagnostic' && event.message === 'stopping terminal agent');
    assert.ok(stopped?.type === 'agent.diagnostic');
    assert.equal(stopped.fields.stop_reason, 'input_hook_blocked');
    assert.equal(typeof stopped.fields.transcript_path, 'string');
    assert.equal(JSON.stringify(r.events.filter((event) => event.type === 'agent.diagnostic')).includes('policy blocked'), false);
  });

  it('waits for all Stop hooks and keeps queued input behind work continued by an Operator hook', async (t) => {
    const r = rig(t, { PTY_FIXTURE_DUPLICATES: '1' });
    await r.adapter.start(); r.adapter.submit('stop blocked'); r.adapter.submit('after');
    await until(() => r.completed().length === 2 ? true : undefined);
    assert.equal(r.records().some((entry) => entry.type === 'overlap'), false);
    assert.equal(r.completed()[0]?.result, 'continued after the Operator hook');
    assert.equal(r.completed()[1]?.result, 'echo:after');
    assert.ok(r.events.some((event) => event.type === 'agent.text' && event.text === 'continued after the Operator hook'));
  });

  it('does not invent completion when a native Stop outcome is absent', async (t) => {
    const r = rig(t, {}, { settleTimeoutMs: 350 });
    await r.adapter.start(); r.adapter.submit('stop missing');
    await until(() => r.events.find((event) => event.type === 'agent.exited'));
    assert.equal(r.completed()[0]?.is_error, true);
    assert.ok(r.events.some((event) => event.type === 'agent.notice' && event.key === 'notice.terminalSettlementUnconfirmed'));
  });

  it('bounds startup and removes its private socket after failure or stop', async (t) => {
    const r = rig(t, { PTY_FIXTURE_NO_START: '1' }, { startTimeoutMs: 150 });
    await assert.rejects(r.adapter.start(), /SessionStart/);
    assert.equal(r.adapter.running, false);
    assert.deepEqual(readdirSync(r.runtimeDir), []);
    const live = rig(t);
    await live.adapter.start();
    const start = live.records().find((entry) => entry.type === 'start')!;
    assert.equal(statSync(start.socket).mode & 0o777, 0o600);
    await live.adapter.stop();
    assert.deepEqual(readdirSync(live.runtimeDir), []);
  });

  it('rejects terminal controls and native command prefixes without executing them, while allowing CRLF text', async (t) => {
    const r = rig(t);
    r.adapter.submit('escape\x1b[201~injection');
    r.adapter.submit('interrupt\x03');
    r.adapter.submit('!printf unintended');
    r.adapter.submit('/help');
    await r.adapter.start(); r.adapter.submit('one\r\ntwo');
    await until(() => r.completed().length === 5 ? true : undefined);
    assert.ok(r.completed().slice(0, 4).every((event) => event.is_error));
    assert.equal(r.events.filter((event) => event.type === 'agent.notice').length, 4);
    assert.equal(r.records().find((entry) => entry.type === 'prompt')!.prompt, 'one\ntwo');
    assert.equal(r.records().filter((entry) => entry.type === 'prompt').length, 1);
  });
});

describe('a Claude task gets its agent\'s own title', () => {
  type Asked = Parameters<NonNullable<ClaudePtyAdapterOptions['titler']>>[0];
  const titled = (events: AgentEvent[]) => events.flatMap((event) => event.type === 'agent.titled' ? [event.title] : []);
  function titler(answer: (request: Asked) => Promise<import('./title.js').ClaudeTitleOutcome>) {
    const asked: Asked[] = [];
    return { asked, titler: async (request: Asked) => { asked.push(request); return answer(request); } };
  }

  it('asks once, about the first confirmed prompt long enough to title, and waits for the answer before release', async (t) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fake = titler(async () => { await gate; return { kind: 'titled', title: '修复登录页面' }; });
    const r = rig(t, {}, { titleTasks: true, titler: fake.titler }, { model: 'sonnet' });
    r.adapter.submit('hi there');
    r.adapter.submit('请修复登录页面在 Safari 上的错误');
    r.adapter.submit('and then run the whole test suite');
    await r.adapter.start();
    await until(() => r.completed()[1]);
    const controller = new AbortController();
    let waited = false;
    const waiting = r.adapter.waitForTitle(controller.signal).then(() => { waited = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(waited, false, 'a finished task is held while its title is coming');
    release();
    await waiting;
    await until(() => r.completed()[2]);
    assert.deepEqual(fake.asked.map((request) => [request.description, request.model, request.cwd]), [['请修复登录页面在 Safari 上的错误', 'sonnet', dirname(r.bin)]]);
    assert.deepEqual(titled(r.events), ['修复登录页面']);
  });

  it('asks nothing for a titled, resumed or opted-out Session', async (t) => {
    for (const [options, overrides] of [
      [{ titleTasks: true }, { titled: true }],
      [{ titleTasks: true }, { resumeSessionId: 'saved-session' }],
      [{ titleTasks: false }, {}],
    ] as const) {
      const fake = titler(async () => ({ kind: 'titled', title: 'never' }));
      const r = rig(t, {}, { ...options, titler: fake.titler }, overrides);
      r.adapter.submit('please fix the login page');
      await r.adapter.start();
      await until(() => r.completed()[0]);
      assert.deepEqual(fake.asked, []);
      await r.adapter.stop();
    }
  });

  it('waits a bounded time for the title Claude writes when its terminal titles by itself', async (t) => {
    const fake = titler(async () => ({ kind: 'native' }));
    const r = rig(t, { PTY_FIXTURE_AI_TITLE: 'Fix the login page', PTY_FIXTURE_AI_TITLE_DELAY_MS: '600' }, { titleTasks: true, titler: fake.titler });
    r.adapter.submit('please fix the login page');
    await r.adapter.start();
    await until(() => r.completed()[0]);
    await r.adapter.waitForTitle(new AbortController().signal);
    assert.equal(titled(r.events).at(-1), 'Fix the login page', 'a short Turn no longer loses the native title');

    const missing = rig(t, {}, { titleTasks: true, titler: titler(async () => ({ kind: 'native' })).titler, nativeTitleWaitMs: 300 });
    missing.adapter.submit('please fix the login page');
    await missing.adapter.start();
    await until(() => missing.completed()[0]);
    const started = Date.now();
    await missing.adapter.waitForTitle(new AbortController().signal);
    assert.ok(Date.now() - started < 2_000);
    assert.deepEqual(titled(missing.events), []);
  });

  it('cancels a pending title when the terminal stops, and says nothing afterwards', async (t) => {
    let cancelled = false;
    const fake = titler((request) => new Promise((resolve) => {
      request.signal!.addEventListener('abort', () => { cancelled = true; resolve({ kind: 'failed', detail: 'cancelled' }); }, { once: true });
    }));
    const r = rig(t, {}, { titleTasks: true, titler: fake.titler });
    r.adapter.submit('please fix the login page');
    await r.adapter.start();
    await until(() => fake.asked[0]);
    await r.adapter.stop();
    assert.equal(cancelled, true);
    assert.deepEqual(titled(r.events), []);
    assert.equal(r.events.some((event) => event.type === 'agent.stderr'), false);
  });
});

it('confirms a selected skill through the input hook while refusing an unselected command', async (t) => {
  const r = rig(t);
  await r.adapter.start();
  const skill = { id: 'review', name: 'review', description: '', invocation: '/review' };
  r.adapter.submit('/review changes', skill);
  await until(() => r.completed()[0]);
  assert.equal(r.completed()[0]!.is_error, false);
  assert.ok(r.events.some((e) => e.type === 'agent.turn_accepted'));
  assert.deepEqual(r.records().filter((e) => e.type === 'prompt').map((e) => e.prompt), ['/review changes']);
  r.adapter.submit('/clear');
  await until(() => r.completed()[1]);
  assert.equal(r.completed()[1]!.is_error, true);
  assert.equal(r.records().filter((e) => e.type === 'prompt').length, 1);
});
