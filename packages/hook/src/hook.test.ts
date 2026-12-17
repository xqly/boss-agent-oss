import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseArgs } from './args.js';
import {
  PLAN_EXIT_TOOL,
  clarificationQuestions,
  claudeBackground,
  claudeLaunch,
  elicitationRequest,
  lifecycleFrameKind,
  permissionResponse,
  planExitAllow,
  renderDecision,
  renderElicitationDecision,
  selectSessionPermission,
} from './claude-schema.js';
import { captureAncestors, isAlive, parentOf } from './orphan-watch.js';

describe('Claude background resource snapshots', () => {
  it('counts running resources and scheduled wakeups independently of foreground completion', () => {
    assert.deepEqual(claudeBackground({ background_tasks: [
      { status: 'running' }, { status: 'pending' }, { status: 'completed' }, { status: 'failed' }, { status: 'killed' },
    ], session_crons: [{ id: 'cron-1' }] }, 10), { tasks: 2, scheduled: 1, known: true, observed_at: 10 });
    assert.deepEqual(claudeBackground({ background_tasks: [], session_crons: [] }, 11), { tasks: 0, scheduled: 0, known: true, observed_at: 11 });
  });
  it('leaves the stopping child out of a SubagentStop registry, which still reads it as running', () => {
    const background_tasks = [{ id: 'a1', type: 'subagent', status: 'running' }, { id: 'a2', type: 'subagent', status: 'running' }, { id: 'b1', type: 'shell', status: 'running' }];
    // Nor is it listed: the page must not show a finished child as running either.
    assert.deepEqual(claudeBackground({ hook_event_name: 'SubagentStop', agent_id: 'a1', background_tasks, session_crons: [] }, 12), { tasks: 2, scheduled: 0, known: true, observed_at: 12,
      details: { at: 12, tasks: [{ id: 'a2', kind: 'subagent', description: '' }, { id: 'b1', kind: 'shell', description: '' }], scheduled: [] } });
    assert.deepEqual(claudeBackground({ hook_event_name: 'SubagentStop', agent_id: 'a1', background_tasks: background_tasks.slice(0, 1), session_crons: [] }, 13), { tasks: 0, scheduled: 0, known: true, observed_at: 13 });
    // A foreground child is not in the registry, and Stop has no stopping child.
    assert.equal(claudeBackground({ hook_event_name: 'SubagentStop', agent_id: 'f1', background_tasks, session_crons: [] })?.tasks, 3);
    assert.equal(claudeBackground({ hook_event_name: 'Stop', agent_id: 'a1', background_tasks, session_crons: [] })?.tasks, 3);
    assert.equal(claudeBackground({ hook_event_name: 'SubagentStop', agent_id: 'a1', background_tasks: [{ id: 'a1' }], session_crons: [] })?.known, false);
  });
  it('lists what it counts, in the Control Protocol\'s words, and no more than the page shows', () => {
    const background = claudeBackground({ background_tasks: [
      { id: 'b1', type: 'shell', status: 'running', description: 'Wait for CI', command: 'gh pr checks 1 --watch' },
      { id: 'a1', type: 'subagent', status: 'running', description: 'Review the diff', agent_type: 'Explore' },
      { id: 'k1', type: 'MCP task', status: 'pending', description: 'Index', server: 'search', tool: 'index' },
      { id: 'd1', type: 'dream', status: 'running', description: 'dreaming' },
      { id: 'b2', type: 'shell', status: 'completed', description: 'done', command: 'true' },
    ], session_crons: [
      { id: 'c1', schedule: '*/10 * * * *', recurring: true, prompt: 'check the deploy' },
      { id: 'c2', schedule: '42 7 * * *', recurring: false, prompt: '<<autonomous-loop-dynamic>>' },
    ] }, 20);
    assert.deepEqual(background, { tasks: 4, scheduled: 2, known: true, observed_at: 20, details: { at: 20, tasks: [
      { id: 'b1', kind: 'shell', description: 'Wait for CI', detail: 'gh pr checks 1 --watch' },
      { id: 'a1', kind: 'subagent', description: 'Review the diff', detail: 'Explore' },
      { id: 'k1', kind: 'mcp', description: 'Index', detail: 'search · index' },
      { id: 'd1', kind: 'other', label: 'dream', description: 'dreaming' },
    ], scheduled: [
      { id: 'c1', schedule: '*/10 * * * *', recurring: true, prompt: 'check the deploy' },
      { id: 'c2', schedule: '42 7 * * *', recurring: false, prompt: '<<autonomous-loop-dynamic>>' },
    ] } });
    const many = claudeBackground({ background_tasks: Array.from({ length: 25 }, (_, i) => ({ id: `b${i}`, type: 'shell', status: 'running', description: '长'.repeat(1000) })), session_crons: [] }, 21)!;
    assert.equal(many.tasks, 25, 'every entry still counts');
    assert.equal(many.details?.tasks.length, 20);
    assert.deepEqual(many.details?.omitted, { tasks: 5, scheduled: 0 });
    assert.equal(Array.from(many.details!.tasks[0]!.description).length, 400);
    assert.ok(many.details!.tasks[0]!.description.endsWith('…'));
  });
  it('reads which background work a tool call started, which the registry lists without a start', () => {
    assert.deepEqual(claudeLaunch({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: { backgroundTaskId: 'b8skei9xl', stdout: '' } }), { task_id: 'b8skei9xl' });
    assert.deepEqual(claudeLaunch({ hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_response: { status: 'async_launched', agentId: 'a97fa1dac642f9617' } }), { task_id: 'a97fa1dac642f9617' });
    // The registry calls a Monitor a shell.
    assert.deepEqual(claudeLaunch({ hook_event_name: 'PostToolUse', tool_name: 'Monitor', tool_response: { taskId: 'bemoi2pqs', timeoutMs: 1 } }), { task_id: 'bemoi2pqs', kind: 'monitor' });
    // A call that ran in the foreground started nothing.
    assert.equal(claudeLaunch({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: { stdout: 'ok', interrupted: false } }), null);
    assert.equal(claudeLaunch({ hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_response: { status: 'completed', agentId: 'a1' } }), null);
    assert.equal(claudeLaunch({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: 'unfamiliar' }), null);
  });
  it('does not mistake omitted or unfamiliar registry fields for no live resources', () => {
    assert.equal(claudeBackground({}), undefined);
    for (const payload of [
      { background_tasks: [] }, { session_crons: [] }, { background_tasks: null, session_crons: [] },
      { background_tasks: [null], session_crons: [] }, { background_tasks: [{ status: 'new-state' }], session_crons: [] },
      { background_tasks: [], session_crons: ['unfamiliar'] },
    ]) assert.equal(claudeBackground(payload)?.known, false);
  });
});

describe('the PermissionRequest response schema', () => {
  it('uses decision.behavior, not PreToolUse\'s permissionDecision', () => {
    // Getting this wrong fails schema validation and silently degrades to a deny —
    // which looks exactly like the Operator having denied it (ARCHITECTURE §4.2).
    const response = permissionResponse({ behavior: 'allow' });
    assert.deepEqual(response, {
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
    });
    const serialised = JSON.stringify(response);
    assert.equal(serialised.includes('permissionDecision'), false);
    assert.equal(serialised.includes('permissionDecisionReason'), false);
  });

  it('supplies a default reason rather than an empty message', () => {
    const response = renderDecision('deny', null, []);
    const decision = response!.hookSpecificOutput.decision;
    assert.equal(decision.behavior, 'deny');
    assert.ok(decision.behavior === 'deny' && decision.message.length > 0);
  });

  it('allows once without touching permissions', () => {
    const response = renderDecision('allow_once', null, [{ type: 'addRules', destination: 'session' }]);
    assert.deepEqual(response?.hookSpecificOutput.decision, { behavior: 'allow' });
  });

  it('abstains rather than answer something the Operator did not say (ADR-0011)', () => {
    // Allowing once instead would be Boss Agent choosing a different answer; inventing a
    // rule would fail validation and become a silent deny. Claude Code decides.
    assert.equal(renderDecision('allow_session', null, []), null);
    assert.equal(renderDecision('allow_forever' as never, null, []), null);
  });
});

describe('approving a plan', () => {
  const input = { plan: '# Plan\n\n1. Do it.', planFilePath: '/home/op/.claude/plans/p.md' };

  it('restates the call unchanged, without which the terminal ignores the allow', () => {
    // A bare allow left Claude Code 2.1.316's "Exit plan mode?" dialog waiting for a
    // keyboard; the same allow with the input restated left planning (claude-schema.ts).
    assert.equal(PLAN_EXIT_TOOL, 'ExitPlanMode');
    assert.deepEqual(planExitAllow(input, null), { behavior: 'allow', updatedInput: input });
    assert.deepEqual(planExitAllow({}, null), { behavior: 'allow', updatedInput: {} });
  });

  it('applies the mode chosen for the work to this Session only', () => {
    assert.deepEqual(planExitAllow(input, 'manual'), {
      behavior: 'allow',
      updatedInput: input,
      updatedPermissions: [{ type: 'setMode', mode: 'manual', destination: 'session' }],
    });
  });
});

describe('clarifications', () => {
  const payload = (questions: unknown) => ({
    hook_event_name: 'PermissionRequest',
    tool_name: 'AskUserQuestion',
    tool_input: { questions },
  });

  it('recognises a question and normalises it', () => {
    const questions = clarificationQuestions(
      payload([
        {
          question: 'Tabs or spaces?',
          header: 'Indentation',
          multiSelect: false,
          options: [{ label: 'Tabs', description: 'Use tab characters' }, { label: 'Spaces' }],
        },
      ]),
    );
    assert.deepEqual(questions, [
      {
        question: 'Tabs or spaces?',
        header: 'Indentation',
        multiSelect: false,
        options: [
          { label: 'Tabs', description: 'Use tab characters' },
          { label: 'Spaces', description: null },
        ],
      },
    ]);
  });

  it('treats any other tool as an ordinary permission decision', () => {
    assert.equal(
      clarificationQuestions({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } }),
      null,
    );
  });

  it('falls back to a permission decision when the payload is not readable', () => {
    // A Clarification with no questions would render as a card with no buttons,
    // which is strictly worse than the permission request it also is.
    assert.equal(clarificationQuestions(payload(undefined)), null);
    assert.equal(clarificationQuestions(payload([])), null);
    assert.equal(clarificationQuestions(payload(['not an object'])), null);
    assert.equal(clarificationQuestions(payload([{ header: 'no question text' }])), null);
  });

  it('expresses an answer as a deny, because that is the only channel there is', () => {
    // `allow` runs the tool and draws the dialog; `updatedInput` rewrites the
    // question rather than answering it. A deny's message is what reaches the model
    // (docs/research §4a) — measured, not assumed.
    const questions = clarificationQuestions(
      payload([
        { question: 'Tabs or spaces?', header: 'Indentation', options: [{ label: 'Spaces' }] },
        { question: 'Which files?', header: 'Scope', options: [{ label: 'Only new files' }] },
      ]),
    );
    const response = renderDecision('answer', null, [], [['Spaces'], ['Only new files']], questions);
    const decision = response!.hookSpecificOutput.decision;
    assert.equal(decision.behavior, 'deny');
    assert.ok(decision.behavior === 'deny');
    assert.match(decision.message, /Indentation: Spaces/);
    assert.match(decision.message, /Scope: Only new files/);
    // The framing is load-bearing: the model is interpreting prose, not receiving a
    // structured answer, and a bare list reads as a refusal (ADR-0002's fragility).
    assert.match(decision.message, /do not ask again/i);
  });

  it('says the Operator declined rather than sending an empty answer', () => {
    const response = renderDecision('answer', null, [], [[], []], null);
    const decision = response!.hookSpecificOutput.decision;
    assert.ok(decision.behavior === 'deny');
    assert.match(decision.message, /declined/i);
    assert.doesNotMatch(decision.message, /treat this as their answer/i);
  });

  it('skips questions the Operator left blank', () => {
    const questions = clarificationQuestions(
      payload([
        { question: 'One?', header: 'First', options: [{ label: 'a' }] },
        { question: 'Two?', header: 'Second', options: [{ label: 'b' }] },
      ]),
    );
    const response = renderDecision('answer', null, [], [['a'], []], questions);
    const decision = response!.hookSpecificOutput.decision;
    assert.ok(decision.behavior === 'deny');
    assert.match(decision.message, /First: a/);
    assert.doesNotMatch(decision.message, /Second/);
  });
});

describe('Elicitation', () => {
  /** Captured from 2.1.283 (docs/research §4b). */
  const payload = {
    session_id: 'b8a1c394-35c7-47ef-91c1-f5811f2571cc',
    cwd: '/tmp/spike',
    prompt_id: 'f0f00728-6284-496a-9378-9a4e91de8541',
    hook_event_name: 'Elicitation',
    mcp_server_name: 'eliciter',
    message: 'Which table do you want?',
    mode: 'form',
    requested_schema: {
      type: 'object',
      properties: {
        size: { type: 'integer', title: 'Party size', minimum: 1, maximum: 12 },
        seating: { type: 'string', title: 'Seating', enum: ['inside', 'outside'], enumNames: ['Inside', 'Outside'] },
      },
      required: ['size', 'seating'],
    },
  };

  it('parks a form as questions, named for its server', () => {
    const request = elicitationRequest(payload)!;
    assert.equal(request.toolName, 'mcp__eliciter');
    assert.equal(request.toolInput.message, 'Which table do you want?');
    assert.deepEqual(request.questions.map((q) => q.header), ['Party size', 'Seating']);
  });

  it('abstains from a mode it has not measured, and from a form it cannot render', () => {
    assert.equal(elicitationRequest({ ...payload, mode: 'url' }), null);
    assert.equal(
      elicitationRequest({ ...payload, requested_schema: { type: 'object', properties: { deep: { type: 'object' } } } }),
      null,
    );
  });

  it('accepts with typed content, in the shape the hook was measured to deliver', () => {
    const { response } = renderElicitationDecision('answer', [['4'], ['Outside']], payload.requested_schema);
    assert.deepEqual(response, {
      hookSpecificOutput: { hookEventName: 'Elicitation', action: 'accept', content: { size: 4, seating: 'outside' } },
    });
  });

  it('declines on a deny, and hands back rather than send a form that fails its own schema', () => {
    assert.equal(renderElicitationDecision('deny', null, payload.requested_schema).response?.hookSpecificOutput.action, 'decline');
    // Neither a broken form nor a `cancel` in the Operator's name: the hook abstains
    // and Claude Code decides what an unanswered form means (ADR-0011).
    const blank = renderElicitationDecision('answer', [[], ['Inside']], payload.requested_schema);
    assert.equal(blank.response, null);
    assert.match(blank.problems.join(), /size is required/);
    // An allow answers no fields, so it can only accept a form that has none required.
    assert.equal(renderElicitationDecision('allow_once', null, payload.requested_schema).response, null);
    assert.equal(
      renderElicitationDecision('allow_once', null, { type: 'object', properties: {} }).response?.hookSpecificOutput.action,
      'accept',
    );
    assert.equal(renderElicitationDecision('allow_forever' as never, null, payload.requested_schema).response, null);
  });
});

describe('event routing', () => {
  it('maps the five reporting events onto their frames', () => {
    assert.equal(lifecycleFrameKind('Stop'), 'hook.session.settled');
    assert.equal(lifecycleFrameKind('StopFailure'), 'hook.session.settled');
    assert.equal(lifecycleFrameKind('SessionStart'), 'hook.session.started');
    assert.equal(lifecycleFrameKind('UserPromptSubmit'), 'hook.turn.started');
    assert.equal(lifecycleFrameKind('SessionEnd'), 'hook.session.ended');
  });

  it('routes nothing else down the reporting path', () => {
    // PermissionRequest is the blocking path and must never be treated as a
    // fire-and-forget report; everything else Claude Code fires — and it fires
    // twenty-nine events — is ignored rather than guessed at.
    assert.equal(lifecycleFrameKind('PermissionRequest'), null);
    for (const event of ['PreToolUse', 'Notification', 'SubagentStop', 'PreCompact', 'Elicitation', 'unknown']) {
      assert.equal(lifecycleFrameKind(event), null);
    }
  });
});

describe('selectSessionPermission', () => {
  it('prefers a rule addition over a mode change', () => {
    // A mode change is broader than what the Operator was shown; agreeing to one
    // tool call must not quietly widen the whole Session.
    const rules = { type: 'addRules', destination: 'session' };
    const mode = { type: 'setMode', mode: 'acceptEdits', destination: 'session' };
    assert.deepEqual(selectSessionPermission([mode, rules]), rules);
  });

  it('takes a mode change when that is all the agent offered', () => {
    const mode = { type: 'setMode', mode: 'acceptEdits', destination: 'session' };
    assert.deepEqual(selectSessionPermission([mode]), mode);
  });

  it('never applies a suggestion scoped outside the Session', () => {
    // "For this Session" must not write to the user's settings files.
    assert.equal(selectSessionPermission([{ type: 'addRules', destination: 'userSettings' }]), null);
    assert.equal(selectSessionPermission([{ type: 'addRules', destination: 'projectSettings' }]), null);
    assert.equal(selectSessionPermission([{ type: 'addRules', destination: 'localSettings' }]), null);
  });

  it('ignores a shape it does not recognise', () => {
    assert.equal(selectSessionPermission([{ type: 'somethingNew', destination: 'session' }]), null);
    assert.equal(selectSessionPermission([]), null);
  });
});

describe('parseArgs', () => {
  it('defaults the socket to a fixed location under BOSS_HOME', () => {
    // A hook installed into a settings file has to name the socket at install time
    // and keep naming it correctly, so the default must not depend on the config.
    const args = parseArgs([], { BOSS_HOME: '/state/boss' });
    assert.equal(args.socketPath, '/state/boss/daemon.sock');
    assert.equal(args.auditPath, '/state/boss/hook-audit.log');
    assert.equal(args.owner, 'boss');
  });

  it('says which agent installed it, and whether that agent reports its Turns, only when told', () => {
    assert.deepEqual([parseArgs([], {}).agent, parseArgs([], {}).turns], [null, false]);
    const args = parseArgs(['--agent=claude', '--turns'], {});
    assert.deepEqual([args.agent, args.turns], ['claude', true]);
  });
});

describe('orphan detection', () => {
  it('knows this process is alive and pid 1 is not a watchable ancestor', () => {
    assert.equal(isAlive(process.pid), true);
    // Being reparented to pid 1 is the signal, so pid 1 itself is never "alive"
    // for this purpose.
    assert.equal(isAlive(1), false);
    assert.equal(isAlive(0), false);
  });

  it('reports a pid that no longer exists as dead', () => {
    // 2^22 is above every default pid_max, so nothing can be using it.
    assert.equal(isAlive(4_194_303), false);
  });

  it('reads the parent of this process', () => {
    assert.equal(parentOf(process.pid), process.ppid);
  });

  it('captures a chain deep enough to cover being run through a shell', () => {
    // The hook's parent may be the agent, or a shell the agent spawned. Depth 2
    // covers both; going further would start watching the Operator's terminal,
    // whose exit says nothing about the agent (ARCHITECTURE §4.5).
    const chain = captureAncestors(process.ppid, 2);
    assert.ok(chain.length >= 1);
    assert.equal(chain[0], process.ppid);
    for (const pid of chain) assert.ok(pid > 1);
  });
});
