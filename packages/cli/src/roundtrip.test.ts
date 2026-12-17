import { AGENT_MODES } from './start.js';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  command,
  createLinkPair,
  silentLogger,
  type ControlEvent,
  type AgentAdapterFactory,
  type DaemonSideLink,
  type UpstreamSideLink,
  type SessionTitleReader,
} from '@boss/protocol';
import { Daemon, validateConfig } from '@boss/daemon';
import { CodexAdapter } from '@boss/agent-codex';
import { resolveHookEntry } from './hook-command.js';

/**
 * The approval round-trip, end to end, with a real hook process.
 *
 * This is the test that proves the architecture. Everything else is plumbing
 * around it: a tool needs permission, a subprocess blocks indefinitely on a Unix
 * socket, a human on another continent answers, and the exact bytes the agent
 * expects come back out of that subprocess's stdout.
 *
 * The agent is faked, because what is under test is the hook, the socket and the
 * Daemon. The hook is not faked — the whole point is that it really blocks and
 * really exits with the right output.
 */

const PAYLOAD = {
  session_id: '680b3559-aaaa-bbbb-cccc-ddddeeeeffff',
  transcript_path: '/tmp/transcript.jsonl',
  cwd: '/srv/observed',
  prompt_id: 'd36bea2a-1111-2222-3333-444455556666',
  permission_mode: 'default',
  hook_event_name: 'PermissionRequest',
  tool_name: 'Bash',
  tool_input: { command: 'rm -rf build', description: 'Clean' },
  permission_suggestions: [{ type: 'addRules', destination: 'session', rules: [{ toolName: 'Bash' }] }],
};

interface Harness {
  daemon: Daemon;
  upstream: UpstreamSideLink;
  events: ControlEvent[];
  socketPath: string;
  auditPath: string;
  home: string;
}

const openHarnesses: Harness[] = [];
const openHooks: ChildProcessWithoutNullStreams[] = [];

after(async () => {
  for (const hook of openHooks) if (hook.exitCode === null) hook.kill('SIGKILL');
  for (const harness of openHarnesses) await harness.daemon.stop().catch(() => {});
});

async function harness(readSessionTitle?: SessionTitleReader, createAdapter?: AgentAdapterFactory): Promise<Harness> {
  const home = mkdtempSync(join(tmpdir(), 'boss-rt-'));
  const config = validateConfig(
    {
      socketPath: join(home, 'daemon.sock'),
      databasePath: join(home, 'boss.db'),
      auditLogPath: join(home, 'hook-audit.log'),
      reminderScheduleMs: [50],
      projects: [{ name: 'observed', cwd: createAdapter ? home : '/srv/observed', ...(createAdapter ? { agent: 'codex' } : {}) }],
      connector: { kind: 'telegram' },
    },
    {},
  );
  const { daemon: daemonSide, upstream } = createLinkPair();
  const events: ControlEvent[] = [];
  upstream.onMessage((controlEvent) => events.push(controlEvent));

  const daemon = new Daemon({
    config,
    logger: silentLogger,
    // A Terminal-origin Session is never spawned by us, so this must not be called.
    createAdapter: createAdapter ?? (() => {
      throw new Error('the round-trip test must not spawn an agent');
    }),
    link: daemonSide as DaemonSideLink,
    hookCommand: 'unused-in-this-test',
    modes: AGENT_MODES,
    tickMs: 25,
    ...(readSessionTitle ? { readSessionTitle } : {}),
  });
  await daemon.start();

  const result: Harness = {
    daemon,
    upstream,
    events,
    socketPath: config.socketPath,
    auditPath: config.auditLogPath,
    home,
  };
  openHarnesses.push(result);
  return result;
}

interface HookRun {
  process: ChildProcessWithoutNullStreams;
  stdout: Promise<string>;
  exit: Promise<number | null>;
}

function runHook(harness: Harness, payload: unknown, extraArgs: string[] = []): HookRun {
  const child = spawn(
    process.execPath,
    [
      resolveHookEntry(),
      '--owner=boss',
      `--socket=${harness.socketPath}`,
      `--audit=${harness.auditPath}`,
      // Long enough that the ancestor watch cannot fire during a test.
      '--parent-poll-ms=60000',
      ...extraArgs,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  ) as ChildProcessWithoutNullStreams;
  openHooks.push(child);

  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    out += chunk;
  });
  const exit = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  const stdout = exit.then(() => out);

  child.stdin.write(JSON.stringify(payload));
  child.stdin.end();
  return { process: child, stdout, exit };
}

function waitFor<T>(predicate: () => T | undefined, what: string, timeoutMs = 8_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      const value = predicate();
      if (value !== undefined) return resolve(value);
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${what}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function find<T extends ControlEvent['type']>(
  events: ControlEvent[],
  type: T,
): Extract<ControlEvent, { type: T }> | undefined {
  return events.find((controlEvent): controlEvent is Extract<ControlEvent, { type: T }> => controlEvent.type === type);
}

function auditPhases(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => (JSON.parse(line) as { phase: string }).phase);
}

/**
 * The same round-trip, for a question rather than a permission.
 *
 * Worth its own payload because the whole path differs at both ends: the hook has
 * to recognise `AskUserQuestion` and normalise its questions on the way in, and on
 * the way out it has to express an answer as the only thing Claude Code's hook
 * schema can carry — a deny with the answer inside it (docs/research §4a).
 */
const QUESTION_PAYLOAD = {
  ...PAYLOAD,
  tool_name: 'AskUserQuestion',
  tool_input: {
    questions: [
      {
        question: 'Do you prefer tabs or spaces for indentation?',
        header: 'Indentation',
        multiSelect: false,
        options: [
          { label: 'Tabs', description: 'Use tab characters for indentation' },
          { label: 'Spaces', description: 'Use spaces for indentation' },
        ],
      },
    ],
  },
  permission_suggestions: null,
};

describe('the clarification round-trip', () => {
  it('parks on a question and hands the agent back an answer', async () => {
    const h = await harness();
    const hook = runHook(h, QUESTION_PAYLOAD);

    const requested = await waitFor(() => find(h.events, 'approval.requested'), 'approval.requested');
    assert.equal(requested.kind, 'clarification', 'a question is not a permission decision');
    assert.equal(requested.questions?.length, 1);
    assert.equal(requested.questions?.[0]?.header, 'Indentation');
    assert.deepEqual(
      requested.questions?.[0]?.options.map((option) => option.label),
      ['Tabs', 'Spaces'],
    );

    // It parks exactly like an Approval: same registry, same reminders, same cap.
    assert.equal(hook.process.exitCode, null);

    h.upstream.send(
      command({
        type: 'approval.decide',
        session_id: requested.session_id,
        approval_id: requested.approval_id,
        decision: 'answer',
        message: null,
        answers: [['Spaces']],
        decided_by: 'telegram:111',
      }),
    );

    const output = await hook.stdout;
    assert.equal(await hook.exit, 0);
    const parsed = JSON.parse(output) as {
      hookSpecificOutput: { hookEventName: string; decision: { behavior: string; message: string } };
    };
    // A deny carrying the answer. `allow` would run the tool and draw the dialog on
    // a screen nobody is sitting at; `updatedInput` rewrites the question instead of
    // answering it. This is the only channel there is.
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'PermissionRequest');
    assert.equal(parsed.hookSpecificOutput.decision.behavior, 'deny');
    assert.match(parsed.hookSpecificOutput.decision.message, /Indentation: Spaces/);
    assert.match(parsed.hookSpecificOutput.decision.message, /do not ask again/i);

    const decided = await waitFor(() => find(h.events, 'approval.decided'), 'approval.decided');
    // The Control Protocol says what actually happened, and leaves the deny where it
    // belongs: inside the one component that knows Claude Code's hook schema.
    assert.equal(decided.outcome, 'answer');
  });

  it('treats a question it cannot read as the permission request it also is', async () => {
    const h = await harness();
    const hook = runHook(h, { ...QUESTION_PAYLOAD, tool_input: { questions: 'not a list' } });
    const requested = await waitFor(() => find(h.events, 'approval.requested'), 'approval.requested');
    assert.equal(requested.kind, 'approval');
    assert.equal(requested.questions, null);
    hook.process.kill('SIGKILL');
  });
});

/**
 * A Codex permission request, captured verbatim from Codex CLI **0.147.0** running in
 * a real terminal on 2026-09-28.
 *
 * Kept as a fixture rather than re-run, because re-running it costs OpenAI credit and
 * proves nothing this does not: what is under test is that Boss Agent's hook reads Codex's
 * payload, and that payload is a value. Its field names are Claude Code's, which is
 * the whole reason Codex needed no second hook binary — note `turn_id`, which Codex
 * supplies and Claude Code does not, and the absent `permission_suggestions`, which is
 * why no "allow for session" is offered for it, without any Codex-specific code (Codex
 * fails closed on `updatedPermissions`).
 */
const CODEX_PAYLOAD = {
  session_id: '01a0e764-3a53-70d2-9580-0c521e4c1943',
  cwd: '/srv/probe',
  hook_event_name: 'PermissionRequest',
  model: 'gpt-5.6-sol',
  permission_mode: 'default',
  transcript_path: '/root/.codex/sessions/2026/09/28/rollout-01a0e764.jsonl',
  turn_id: '01a0e764-3a53-70d2-9580-0c521e4c1943',
  tool_name: 'Bash',
  tool_input: {
    command: 'echo hello > /srv/probe/probe.txt',
    description: 'Do you want to allow writing “hello” to /srv/probe/probe.txt as requested?',
  },
};

describe('the form round-trip', () => {
  /** An Elicitation payload as captured from 2.1.283 (docs/research §4b). */
  const FORM_PAYLOAD = {
    session_id: 'agent-form-1',
    cwd: '/srv/app',
    prompt_id: 'prompt-form-1',
    hook_event_name: 'Elicitation',
    mcp_server_name: 'booker',
    message: 'Which table do you want?',
    mode: 'form',
    requested_schema: {
      type: 'object',
      properties: {
        size: { type: 'integer', title: 'Party size' },
        seating: { type: 'string', title: 'Seating', enum: ['inside', 'outside'], enumNames: ['Inside', 'Outside'] },
      },
      required: ['size', 'seating'],
    },
  };

  it('parks a form as questions and hands the server back typed content', async () => {
    const h = await harness();
    const hook = runHook(h, FORM_PAYLOAD);
    const requested = await waitFor(() => find(h.events, 'approval.requested'), 'approval.requested');
    assert.equal(requested.kind, 'elicitation');
    assert.equal(requested.tool_input.server, 'booker');
    assert.deepEqual(requested.questions?.map((q) => [q.header, q.freeText ?? null]), [
      ['Party size', 'a whole number'],
      ['Seating', null],
    ]);

    h.upstream.send(
      command({
        type: 'approval.decide',
        session_id: requested.session_id,
        approval_id: requested.approval_id,
        decision: 'answer',
        message: null,
        answers: [['6'], ['Inside']],
        decided_by: 'telegram:111',
      }),
    );
    assert.equal(await hook.exit, 0);
    assert.deepEqual(JSON.parse(await hook.stdout), {
      hookSpecificOutput: { hookEventName: 'Elicitation', action: 'accept', content: { size: 6, seating: 'inside' } },
    });
  });

  it('abstains from a form it cannot render, so the agent’s own dialog takes it', async () => {
    const h = await harness();
    const hook = runHook(h, { ...FORM_PAYLOAD, mode: 'url' });
    assert.equal(await hook.exit, 0);
    assert.equal(await hook.stdout, '');
    assert.equal(find(h.events, 'approval.requested'), undefined);
  });
});

describe('a Codex request through the same hook', () => {
  it('lets a managed Codex permission hook abstain without a card or an allow decision', async () => {
    let bin = '';
    const h = await harness(undefined, (spec) => new CodexAdapter(spec, { bin }));
    bin = join(h.home, 'fake-codex.cjs');
    writeFileSync(bin, `#!${process.execPath}
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined || !m.method) return;
  const result = m.method === 'thread/start' || m.method === 'thread/read'
    ? { thread: { id: 'managed-thread' }, model: 'fixture-model' }
    : m.method === 'turn/start' ? { turn: { id: 'managed-turn' } } : {};
  process.stdout.write(JSON.stringify({ id: m.id, result }) + '\\n');
});
rl.on('close', () => process.exit(0));
`, { mode: 0o755 });
    h.upstream.send(command({ type: 'session.create', session_id: 's_managed01', project: 'observed', prompt: 'hold', mode: 'approve-for-me', request_id: null }));
    await waitFor(() => h.daemon.log.getSession('s_managed01')?.agent_session_id === 'managed-thread' ? true : undefined, 'the managed native identity');
    const hook = runHook(h, { ...CODEX_PAYLOAD, session_id: 'managed-thread', cwd: h.home }, ['--agent=codex']);
    await waitFor(() => hook.process.exitCode ?? undefined, 'the permission hook to abstain');
    assert.equal(await hook.exit, 0);
    assert.equal(await hook.stdout, '', 'abstention must not supply an allow or deny to Codex');
    assert.equal(find(h.events, 'approval.requested'), undefined);
    assert.equal(h.daemon.log.listPendingApprovals().length, 0);
    assert.ok(auditPhases(h.auditPath).includes('abstain_handed_back'));
    assert.equal(h.daemon.log.getSession('s_managed01')?.state, 'working');
  });

  it('parks and answers without a single Codex-specific line in the path', async () => {
    const h = await harness();
    const hook = runHook(h, CODEX_PAYLOAD);

    const requested = await waitFor(() => find(h.events, 'approval.requested'), 'approval.requested');
    assert.equal(requested.tool_name, 'Bash');
    assert.deepEqual(requested.tool_input, CODEX_PAYLOAD.tool_input);
    assert.equal(requested.kind, 'approval');
    assert.equal(requested.origin, 'terminal');

    // Codex offers no permission suggestions at all, so there is no "allow for this
    // Session" to give. Not a one-shot allow in its place, and not an invented
    // `updatedPermissions` value — which Codex fails *closed* on: the button is not
    // offered, and one pressed anyway is refused with the card left open (ADR-0011).
    assert.equal(requested.session_scope, false);
    const decide = (decision: 'allow_session' | 'allow_once') =>
      h.upstream.send(
        command({
          type: 'approval.decide',
          session_id: requested.session_id,
          approval_id: requested.approval_id,
          decision,
          message: null,
          answers: null,
          decided_by: 'telegram:111',
        }),
      );
    decide('allow_session');
    await waitFor(() => h.events.find((e) => e.type === 'notice' && e.key === 'notice.decisionNotOffered'), 'the refusal');
    assert.equal(hook.process.exitCode, null, 'still waiting for an answer the agent offered');
    decide('allow_once');

    const output = await hook.stdout;
    assert.equal(await hook.exit, 0);
    assert.deepEqual(JSON.parse(output), {
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
    });
  });
});

describe('the approval round-trip', () => {
  it('parks a Session, waits, and hands the agent back the decision', async () => {
    const h = await harness();
    const hook = runHook(h, PAYLOAD);

    const requested = await waitFor(() => find(h.events, 'approval.requested'), 'approval.requested');
    assert.equal(requested.tool_name, 'Bash');
    assert.deepEqual(requested.tool_input, PAYLOAD.tool_input);
    // Not a Session we created, so it was adopted as Terminal-origin, and its
    // Project was recognised from the working directory.
    assert.equal(requested.origin, 'terminal');
    assert.equal(requested.project, 'observed');

    // The hook is now blocked. It stays blocked with no timeout anywhere.
    assert.equal(hook.process.exitCode, null);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(hook.process.exitCode, null, 'nothing may time the Approval out on its own');

    h.upstream.send(
      command({
        type: 'approval.decide',
        session_id: requested.session_id,
        approval_id: requested.approval_id,
        decision: 'allow_session',
        message: null,
        answers: null,
        decided_by: 'telegram:111',
      }),
    );

    const output = await hook.stdout;
    assert.equal(await hook.exit, 0);
    // The exact bytes the agent's own validator accepts (ARCHITECTURE §4.2).
    assert.deepEqual(JSON.parse(output), {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedPermissions: PAYLOAD.permission_suggestions },
      },
    });

    const decided = await waitFor(() => find(h.events, 'approval.decided'), 'approval.decided');
    assert.equal(decided.outcome, 'allow_session');
    assert.equal(decided.decided_by, 'telegram:111');
  });

  it('hands a dismissed Approval back to the agent: the hook abstains, and says nothing', async () => {
    const h = await harness();
    const hook = runHook(h, PAYLOAD);
    const requested = await waitFor(() => find(h.events, 'approval.requested'), 'approval.requested');
    assert.equal(requested.session_scope, true);
    h.upstream.send(
      command({ type: 'approval.cancel', session_id: requested.session_id, approval_id: requested.approval_id, decided_by: 'telegram:111' }),
    );
    // No deny in the Operator's name. An abstaining hook leaves Claude Code to decide:
    // its own prompt in a terminal, a deny when headless (ADR-0011).
    assert.equal(await hook.exit, 0);
    assert.equal(await hook.stdout, '');
    const decided = await waitFor(() => find(h.events, 'approval.decided'), 'approval.decided');
    assert.equal(decided.outcome, 'cancelled');
  });

  it('returns a deny with its reason, because stderr would be discarded', async () => {
    const h = await harness();
    const hook = runHook(h, PAYLOAD);
    const requested = await waitFor(() => find(h.events, 'approval.requested'), 'approval.requested');

    h.upstream.send(
      command({
        type: 'approval.decide',
        session_id: requested.session_id,
        approval_id: requested.approval_id,
        decision: 'deny',
        message: 'not on production',
        answers: null,
        decided_by: 'telegram:111',
      }),
    );

    const output = JSON.parse(await hook.stdout) as { hookSpecificOutput: { decision: unknown } };
    assert.deepEqual(output.hookSpecificOutput.decision, { behavior: 'deny', message: 'not on production' });
    assert.equal(await hook.exit, 0);
  });

  it('abstains cleanly when the Daemon dies underneath it', async () => {
    // Socket EOF is the designed signal, not an error case. The hook exits 0 having
    // written nothing, the agent stops waiting, and nothing runs unattended.
    const h = await harness();
    const hook = runHook(h, PAYLOAD);
    await waitFor(() => find(h.events, 'approval.requested'), 'approval.requested');

    await h.daemon.stop();

    assert.equal(await hook.stdout, '', 'an abstain must write nothing at all');
    assert.equal(await hook.exit, 0, 'a non-zero exit would buy nothing: it is also an abstain');
    // And it left its own record, because nothing about this reaches the agent's
    // transcript (ARCHITECTURE §4.6).
    assert.ok(auditPhases(h.auditPath).includes('abstain_socket_closed'));
  });

  it('abstains when the Daemon refuses the frame', async () => {
    const h = await harness();
    const hook = runHook(h, PAYLOAD, ['--owner=somebody-else']);
    assert.equal(await hook.stdout, '');
    assert.equal(await hook.exit, 0);
    assert.equal(find(h.events, 'approval.requested'), undefined);
    await h.daemon.stop();
  });

  it('abstains when there is no Daemon at all', async () => {
    const h = await harness();
    await h.daemon.stop();
    const hook = runHook(h, PAYLOAD);
    assert.equal(await hook.stdout, '');
    assert.equal(await hook.exit, 0);
    assert.ok(auditPhases(h.auditPath).includes('socket_unavailable'));
  });

  it('abstains on an unparseable payload without saying anything', async () => {
    const h = await harness();
    const child = spawn(process.execPath, [resolveHookEntry(), '--owner=boss', `--socket=${h.socketPath}`, `--audit=${h.auditPath}`], {
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    openHooks.push(child);
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stdin.write('this is not json');
    child.stdin.end();
    const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
    assert.equal(out, '');
    assert.equal(code, 0);
    assert.ok(auditPhases(h.auditPath).includes('stdin_unparseable'));
    await h.daemon.stop();
  });

  it('re-notifies while an Approval is still parked', async () => {
    const h = await harness();
    const hook = runHook(h, PAYLOAD);
    const requested = await waitFor(() => find(h.events, 'approval.requested'), 'approval.requested');
    const reminder = await waitFor(() => find(h.events, 'approval.reminder'), 'approval.reminder');
    assert.equal(reminder.approval_id, requested.approval_id);
    assert.equal(reminder.sequence, 1);
    hook.process.kill('SIGKILL');
    await h.daemon.stop();
  });

  it('retires the Approval when the hook itself is killed', async () => {
    const h = await harness();
    const hook = runHook(h, PAYLOAD);
    const requested = await waitFor(() => find(h.events, 'approval.requested'), 'approval.requested');

    hook.process.kill('SIGKILL');

    const decided = await waitFor(() => find(h.events, 'approval.decided'), 'approval.decided');
    assert.equal(decided.approval_id, requested.approval_id);
    // Nothing can answer it now, so it must not be presented as answerable.
    assert.equal(decided.outcome, 'abandoned');
    await h.daemon.stop();
  });

  it('reports a Terminal-origin Session coming to rest, without blocking it', async () => {
    const h = await harness();
    const started = Date.now();
    const hook = runHook(h, {
      session_id: PAYLOAD.session_id,
      transcript_path: PAYLOAD.transcript_path,
      cwd: PAYLOAD.cwd,
      hook_event_name: 'Stop',
      stop_hook_active: false,
      last_assistant_message: 'The login bug is fixed.',
    });

    assert.equal(await hook.stdout, '', 'a Stop hook must not inject anything');
    assert.equal(await hook.exit, 0);
    assert.ok(Date.now() - started < 3_000, 'reporting Settled must not hold up a finished Session');
    const settled = await waitFor(() => find(h.events, 'session.settled'), 'session.settled');
    assert.ok(settled.session_id.startsWith('s_'));
    // From the hook, not the transcript: this Daemon has no transcript reader.
    assert.equal(settled.summary, 'The login bug is fixed.');
    await h.daemon.stop();
  });

  it('keeps a Codex lifecycle hook’s Turn identity so repeated Stop signals notify only once', async () => {
    const h = await harness();
    const flags = ['--agent=codex', '--turns'];
    const lifecycle = { session_id: PAYLOAD.session_id, cwd: PAYLOAD.cwd, transcript_path: null };
    for (const turn_id of ['native-turn-1', 'native-turn-2']) {
      await runHook(h, { ...lifecycle, hook_event_name: 'UserPromptSubmit', turn_id }, flags).exit;
      for (let repeat = 0; repeat < 2; repeat++) {
        await runHook(h, { ...lifecycle, hook_event_name: 'Stop', turn_id, last_assistant_message: 'The complete plan.' }, flags).exit;
      }
      const count = turn_id === 'native-turn-1' ? 1 : 2;
      await waitFor(() => h.events.filter((event) => event.type === 'session.settled').length === count ? true : undefined, 'one completion per native Turn');
      assert.equal(h.events.filter((event) => event.type === 'session.settled').length, count);
    }
    assert.equal(h.events.filter((event) => event.type === 'turn.started').length, 2);
    await h.daemon.stop();
  });

  it('still parks an Approval from a terminal Session that ended and was resumed', async () => {
    const h = await harness();
    const lifecycle = { session_id: PAYLOAD.session_id, transcript_path: PAYLOAD.transcript_path, cwd: PAYLOAD.cwd };
    await runHook(h, { ...lifecycle, hook_event_name: 'SessionStart', source: 'startup' }).exit;
    const first = await waitFor(() => find(h.events, 'session.created'), 'session.created');
    await runHook(h, { ...lifecycle, hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' }).exit;
    await waitFor(() => find(h.events, 'session.exited'), 'session.exited');

    // `claude --resume`: the same agent session, back again.
    await runHook(h, { ...lifecycle, hook_event_name: 'SessionStart', source: 'resume' }).exit;
    const hook = runHook(h, PAYLOAD);
    const requested = await waitFor(() => find(h.events, 'approval.requested'), 'approval.requested');
    assert.equal(requested.session_id, first.session_id);

    h.upstream.send(
      command({
        type: 'approval.decide',
        session_id: requested.session_id,
        approval_id: requested.approval_id,
        decision: 'allow_once',
        message: null,
        answers: null,
        decided_by: 'telegram:111',
      }),
    );
    assert.equal(JSON.parse(await hook.stdout).hookSpecificOutput.decision.behavior, 'allow');
    await h.daemon.stop();
  });

  it('routes a terminal Codex hook to its own name reader, independently of Turn completion', async () => {
    const sources: Parameters<SessionTitleReader>[0][] = [];
    const h = await harness(async (source) => { sources.push(source); return source.agent === 'codex' ? 'Native Codex name' : null; });
    const lifecycle = { session_id: PAYLOAD.session_id, transcript_path: PAYLOAD.transcript_path, cwd: PAYLOAD.cwd };
    await runHook(h, { ...lifecycle, hook_event_name: 'SessionStart', source: 'startup' }, ['--agent=codex', '--turns']).exit;
    await waitFor(() => h.daemon.log.findSessionByAgentId(PAYLOAD.session_id)?.title === 'Native Codex name' ? true : undefined, 'the internal native name');
    assert.equal(h.events.some((e) => e.type === 'session.created' || e.type === 'session.titled'), false, 'metadata alone does not publish a task');
    await runHook(h, { ...lifecycle, hook_event_name: 'UserPromptSubmit', prompt: 'work' }, ['--agent=codex', '--turns']).exit;
    const created = await waitFor(() => find(h.events, 'session.created'), 'session.created');
    assert.equal(created.agent, 'codex');
    assert.equal(created.title, 'Native Codex name');
    assert.ok(sources.every((source) => source.agent === 'codex' && source.agentSessionId === PAYLOAD.session_id));
    assert.equal(h.events.some((e) => e.type === 'session.settled'), false);
    await h.daemon.stop();
  });

  it('reports a prompt typed into a terminal Session at once, without passing on a word of it', async () => {
    const h = await harness();
    const lifecycle = { session_id: PAYLOAD.session_id, transcript_path: PAYLOAD.transcript_path, cwd: PAYLOAD.cwd };
    const flags = ['--agent=claude', '--turns'];
    await runHook(h, { ...lifecycle, hook_event_name: 'SessionStart', source: 'startup' }, flags).exit;
    const registered = h.daemon.log.findSessionByAgentId(PAYLOAD.session_id)!;
    assert.equal(registered.state, 'settled');
    assert.equal(registered.listed, 0);
    assert.equal(h.events.some((e) => e.type === 'session.created'), false);

    const started = Date.now();
    const hook = runHook(h, { ...lifecycle, hook_event_name: 'UserPromptSubmit', prompt: 'the secret plan', prompt_id: 'p1' }, flags);
    assert.equal(await hook.stdout, '', 'anything printed here would reach the model');
    assert.equal(await hook.exit, 0);
    assert.ok(Date.now() - started < 3_000, 'a prompt must not wait on Boss Agent');
    const created = await waitFor(() => find(h.events, 'session.created'), 'session.created');
    assert.equal(created.session_id, registered.id);
    const turn = await waitFor(() => find(h.events, 'turn.started'), 'turn.started');
    assert.equal(turn.observed, true);
    assert.equal(JSON.stringify(h.events).includes('the secret plan'), false);
    await h.daemon.stop();
  });

  it('remembers the permission mode and model a terminal Claude reports, for a later takeover (ADR-0025)', async () => {
    const h = await harness();
    const lifecycle = { session_id: PAYLOAD.session_id, transcript_path: PAYLOAD.transcript_path, cwd: PAYLOAD.cwd };
    const flags = ['--agent=claude', '--turns'];
    // SessionStart names the model and no mode; a prompt names the mode (research §10).
    await runHook(h, { ...lifecycle, hook_event_name: 'SessionStart', source: 'startup', model: 'claude-sonnet-5-5' }, flags).exit;
    await runHook(h, { ...lifecycle, hook_event_name: 'UserPromptSubmit', prompt: 'go', prompt_id: 'p1', permission_mode: 'default' }, flags).exit;
    const id = h.daemon.log.findSessionByAgentId(PAYLOAD.session_id)!.id;
    assert.deepEqual(JSON.parse(h.daemon.keyValueStore('native_settings').get(id)!), { permission_mode: 'default', model: 'claude-sonnet-5-5' });
    // Claude Code's asking mode is shown under Boss Agent's name for it.
    const turn = await waitFor(() => find(h.events, 'turn.started'), 'turn.started');
    assert.equal(turn.mode, 'manual');
    await runHook(h, { ...lifecycle, hook_event_name: 'Stop', permission_mode: 'bypassPermissions', last_assistant_message: 'done' }, flags).exit;
    await waitFor(() => JSON.parse(h.daemon.keyValueStore('native_settings').get(id)!).permission_mode === 'bypassPermissions' || undefined, 'the later mode');
    await h.daemon.stop();
  });

  it('reports a terminal Turn that ended in an error as failed, not done', async () => {
    const h = await harness();
    const lifecycle = { session_id: PAYLOAD.session_id, transcript_path: PAYLOAD.transcript_path, cwd: PAYLOAD.cwd };
    const flags = ['--agent=claude', '--turns'];
    await runHook(h, { ...lifecycle, hook_event_name: 'SessionStart', source: 'startup' }, flags).exit;
    await runHook(h, { ...lifecycle, hook_event_name: 'UserPromptSubmit', prompt: 'go' }, flags).exit;
    const hook = runHook(h, { ...lifecycle, hook_event_name: 'StopFailure', error: 'rate_limit' }, flags);
    assert.equal(await hook.stdout, '');
    const settled = await waitFor(() => find(h.events, 'session.settled'), 'session.settled');
    assert.equal(settled.outcome, 'failed');
    await h.daemon.stop();
  });

  it('ignores an event it was not installed for', async () => {
    const h = await harness();
    const hook = runHook(h, { hook_event_name: 'PreToolUse', session_id: 'x', tool_name: 'Bash', tool_input: {} });
    assert.equal(await hook.stdout, '');
    assert.equal(await hook.exit, 0);
    assert.ok(auditPhases(h.auditPath).includes('event_ignored'));
    await h.daemon.stop();
  });

  it('refuses to start a second Daemon on one socket', async () => {
    const h = await harness();
    const second = new Daemon({
      config: validateConfig(
        {
          socketPath: h.socketPath,
          databasePath: join(h.home, 'second.db'),
          projects: [{ name: 'observed', cwd: '/srv/observed' }],
          connector: { kind: 'telegram' },
        },
        {},
      ),
      logger: silentLogger,
      createAdapter: () => {
        throw new Error('unused');
      },
      link: createLinkPair().daemon,
      hookCommand: 'unused',
      modes: AGENT_MODES,
    });
    // One Node, one Daemon: two would fight over the same hooks and the same token.
    await assert.rejects(() => second.start(), /already listening/);
    await second.stop();
    await h.daemon.stop();
  });
});
