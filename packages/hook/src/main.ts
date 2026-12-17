#!/usr/bin/env node
import { createConnection, type Socket } from 'node:net';
import {
  HOOK_IPC_VERSION,
  createLineDecoder,
  encodeLine,
  isDaemonFrame,
  parseLine,
  type ClarificationQuestion,
  type DaemonDecisionFrame,
  type DaemonFrame,
  type HookApprovalRequestFrame,
  type HookAuditFrame,
  type HookAuditPhase,
  type HookSessionEndedFrame,
  type HookSessionStartedFrame,
  type HookTurnStartedFrame,
  type HookSettledFrame,
  type HookProgressFrame,
  type ParkKind,
  type BackgroundLaunched,
  OWNER_SENTINEL,
} from '@boss/protocol';
import { parseArgs, type HookArgs } from './args.js';
import { createAuditLog, type AuditLog } from './audit.js';
import {
  ELICITATION_EVENT,
  PLAN_EXIT_TOOL,
  clarificationQuestions,
  claudeBackground,
  claudeLaunch,
  elicitationRequest,
  lifecycleFrameKind,
  planExitAllow,
  renderDecision,
  renderElicitationDecision,
  selectSessionPermission,
  type ClaudeHookPayload,
  type LifecycleFrameKind,
} from './claude-schema.js';
import { startOrphanWatch, type OrphanWatch } from './orphan-watch.js';
import { OWNED_INPUT_ACK_TIMEOUT_MS, reportFrame } from './report.js';

/**
 * The hook.
 *
 * Its whole job is to be a process that can wait. The agent spawns it when a tool
 * needs permission and blocks until it exits; this process forwards the request to
 * the Daemon over a Unix socket and then simply does not return until an answer
 * comes back. The agent can cancel a parked hook; the measured cap and fallback
 * are recorded in ADR-0004.
 *
 * Two rules govern every path through this file:
 *
 * 1. **Permission decisions exit 0.** A non-zero exit is not a deny on this event; it is an
 *    abstain, identical to exiting 0 with no output, so there is no error path
 *    worth spending an exit code on.
 * 2. **Never print anything but a decision.** Stray stdout is treated as plain
 *    text and silently becomes a deny.
 *
 * Abstaining is safe, and not because it "fails closed" — it does not, and it will
 * not even veto a sibling hook's allow. It is safe because this hook only ever
 * runs when the request already required a human, so the fallback set is exactly
 * {hard deny when headless, prompt the human when interactive}. Never silent
 * execution (ADR-0004).
 */

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const auditContext: Record<string, unknown> = { owner: args.owner, ppid: process.ppid, hook_path: process.argv[1] };
  const audit = createAuditLog(args.auditPath, auditContext);

  let payload: ClaudeHookPayload;
  try {
    payload = JSON.parse(await readStdin(args.stdinTimeoutMs)) as ClaudeHookPayload;
  } catch (error) {
    audit.write('stdin_unparseable', describe(error));
    return;
  }

  const eventName = payload.hook_event_name ?? 'unknown';
  // An owned terminal's hooks (including an already-installed global copy) use
  // its private channel. A nested agent with a different id keeps its own route.
  const ptySession = process.env.BOSS_PTY_SESSION;
  const ptySocket = process.env.BOSS_PTY_SOCKET;
  const managed = payload.session_id === ptySession && !!ptySocket;
  if (managed && args.owner === OWNER_SENTINEL) args.socketPath = ptySocket!;
  Object.assign(auditContext, { event: eventName, agent_session_id: payload.session_id ?? null,
    agent_turn_id: payload.turn_id ?? null, socket_path: args.socketPath, managed });
  audit.write('stdin_received', `${eventName} ${payload.tool_name ?? ''}`.trim());

  // A Boss Agent helper, such as the process that asks an agent for a task's title, is never a
  // Session: say nothing and exit 0, which hands any request back (ADR-0021). The helpers
  // already start with hooks off; this holds if an agent runs them anyway.
  if (process.env.BOSS_HELPER) {
    audit.write('event_ignored', `${eventName}: Boss Agent helper`);
    return;
  }

  if (managed && ['MessageDisplay', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop'].includes(eventName)) {
    const background = claudeBackground(payload);
    const progress: HookProgressFrame['progress'] | null = eventName === 'SubagentStart' || eventName === 'SubagentStop'
      ? typeof payload.agent_id === 'string' && payload.agent_id.trim()
        ? { type: 'task', task_id: payload.agent_id, state: eventName === 'SubagentStart' ? 'started' : 'stopped', ...(background ? { background } : {}) }
        : null
      : eventName === 'PostToolUse' || eventName === 'PostToolUseFailure'
      ? typeof payload.tool_use_id === 'string' ? toolCompleted(payload.tool_use_id, claudeLaunch(payload)) : null
      : eventName === 'PreToolUse'
      ? typeof payload.tool_name === 'string'
        ? { type: 'tool', tool_name: payload.tool_name, tool_use_id: payload.tool_use_id ?? null, input: payload.tool_input ?? {} }
        : null
      : typeof payload.message_id === 'string' && Number.isInteger(payload.index) && typeof payload.delta === 'string'
        ? { type: 'text', message_id: payload.message_id, index: payload.index!, final: payload.final === true, text: payload.delta }
        : null;
    if (progress) await reportFrame(args.socketPath, {
      v: HOOK_IPC_VERSION, kind: 'hook.progress', owner: args.owner, pid: process.pid, ppid: process.ppid,
      ...agentFlags(args), agent_session_id: payload.session_id!, cwd: payload.cwd ?? process.cwd(),
      transcript_path: payload.transcript_path ?? null, agent_turn_id: payload.turn_id ?? null, progress,
    }, 500);
    return;
  }

  const lifecycle = lifecycleFrameKind(eventName);
  if (lifecycle) {
    await reportLifecycle(args, audit, payload, lifecycle);
    return;
  }
  if (eventName === ELICITATION_EVENT) {
    const form = elicitationRequest(payload);
    if (!form) {
      // Not a form we can answer faithfully. Abstaining leaves it to the agent's own
      // dialog in a terminal, and cancels it headless — both better than half a form.
      audit.write('event_ignored', `${eventName}: unsupported form (mode ${payload.mode ?? 'unset'})`);
      return;
    }
    await requestDecision(args, audit, payload, {
      toolName: form.toolName,
      toolInput: form.toolInput,
      questions: form.questions,
      parkKind: 'elicitation',
      sessionScope: false,
      render: (frame) => {
        const { response, problems } = renderElicitationDecision(frame.decision, frame.answers, payload.requested_schema);
        return { response, note: problems.length > 0 ? `form handed back: ${problems.join('; ')}` : null };
      },
    });
    return;
  }
  if (eventName !== 'PermissionRequest') {
    audit.write('event_ignored', eventName);
    return;
  }
  const questions = clarificationQuestions(payload);
  await requestDecision(args, audit, payload, {
    toolName: payload.tool_name ?? 'unknown',
    toolInput: payload.tool_input ?? {},
    questions,
    parkKind: questions ? 'clarification' : 'approval',
    // Only when Claude Code offered one this hook can apply: "Allow for session" is the
    // agent's offer to make, not Boss Agent's (ADR-0011).
    sessionScope: !questions && selectSessionPermission(payload.permission_suggestions ?? []) !== null,
    render: (frame) => {
      const response = renderDecision(frame.decision, frame.message, frame.updated_permissions, frame.answers, questions);
      if (payload.tool_name === PLAN_EXIT_TOOL && response?.hookSpecificOutput.decision.behavior === 'allow') {
        response.hookSpecificOutput.decision = planExitAllow(payload.tool_input ?? {}, frame.mode ?? null);
      }
      return { response, note: response ? null : `${frame.decision} handed back: no response says it` };
    },
  });
}

/** What differs between the events that park: what is asked, and how an answer is written. */
interface ParkedRequestShape {
  toolName: string;
  toolInput: Record<string, unknown>;
  questions: ClarificationQuestion[] | null;
  parkKind: ParkKind;
  /** Whether the agent offered a session-scoped allow. */
  sessionScope: boolean;
  /**
   * The agent-shaped response for a decision, and anything worth auditing about it. A
   * null response abstains: the request goes back to the agent unanswered.
   */
  render: (frame: DaemonDecisionFrame) => { response: unknown; note: string | null };
}

/* ── the blocking path ─────────────────────────────────────────────────── */

async function requestDecision(args: HookArgs, audit: AuditLog, payload: ClaudeHookPayload, shape: ParkedRequestShape): Promise<void> {
  const agentSessionId = payload.session_id ?? null;
  const socket = await connect(args.socketPath);
  if (!socket) {
    // No Daemon listening. Abstain, and let the agent fall back to whatever
    // approval surface it has.
    audit.write('socket_unavailable', args.socketPath);
    return;
  }
  audit.write('socket_connected', args.socketPath);

  const request: HookApprovalRequestFrame = {
    v: HOOK_IPC_VERSION,
    kind: 'hook.approval.request',
    owner: args.owner,
    pid: process.pid,
    ppid: process.ppid,
    ...agentFlags(args),
    ...permissionMode(payload),
    agent_session_id: agentSessionId ?? '',
    cwd: payload.cwd ?? process.cwd(),
    tool_name: shape.toolName,
    tool_input: shape.toolInput,
    suggestions: payload.permission_suggestions ?? [],
    // This event carries no tool-call id of its own, so this plus the tool input
    // is all the correlation the Daemon gets (ARCHITECTURE §4.3).
    correlation_id: payload.prompt_id ?? null,
    transcript_path: payload.transcript_path ?? null,
    questions: shape.questions,
    park_kind: shape.parkKind,
    session_scope: shape.sessionScope,
    ...(payload.tool_name === 'ExitPlanMode' && typeof payload.tool_input?.plan === 'string' && payload.tool_input.plan.trim() ? { plan: { text: payload.tool_input.plan } } : {}),
  };

  await new Promise<void>((resolve) => {
    const decoder = createLineDecoder();
    let watch: OrphanWatch | null = null;
    let approvalId: string | null = null;
    let finished = false;

    const finish = (phase: HookAuditPhase, detail: string | null, output?: string): void => {
      if (finished) return;
      finished = true;
      watch?.stop();
      audit.write(phase, detail);
      if (output !== undefined) process.stdout.write(output);
      socket.destroy();
      resolve();
    };

    socket.on('data', (chunk: Buffer | string) => {
      let lines: string[];
      try {
        lines = decoder.push(chunk);
      } catch (error) {
        finish('abstain_internal_error', describe(error));
        return;
      }
      for (const line of lines) {
        const frame = parseLine<DaemonFrame>(line);
        if (!isDaemonFrame(frame)) continue;
        if (frame.kind === 'daemon.ack') {
          approvalId = frame.approval_id;
          audit.write('parked', approvalId);
          continue;
        }
        if (frame.kind === 'daemon.error') {
          finish('abstain_internal_error', frame.reason);
          return;
        }
        if (frame.kind === 'daemon.hand_back') {
          finish('abstain_handed_back', frame.reason);
          return;
        }
        audit.write('decision_received', `${frame.decision} ${approvalId ?? ''}`.trim());
        const { response, note } = shape.render(frame);
        if (note) sendAudit(socket, args, agentSessionId, response ? 'decision_emitted' : 'abstain_handed_back', note);
        if (response) finish('decision_emitted', frame.decision, `${JSON.stringify(response)}\n`);
        else finish('abstain_handed_back', note);
        return;
      }
    });

    // EOF means the Daemon died. That is a designed signal rather than an error:
    // we abstain, the agent stops waiting, and nothing runs unattended.
    socket.on('end', () => finish('abstain_socket_closed', 'daemon closed the connection'));
    socket.on('close', () => finish('abstain_socket_closed', 'socket closed'));
    socket.on('error', (error) => finish('abstain_socket_closed', describe(error)));

    socket.write(encodeLine(request));

    watch = startOrphanWatch({
      intervalMs: args.parentPollMs,
      onOrphaned: (detail) => {
        // The agent was killed while we waited. There is nobody left to answer to.
        sendAudit(socket, args, agentSessionId, 'abstain_orphaned', detail);
        finish('abstain_orphaned', detail);
      },
    });
  });
}

/* ── the non-blocking path ─────────────────────────────────────────────── */

async function reportLifecycle(
  args: HookArgs,
  audit: AuditLog,
  payload: ClaudeHookPayload,
  kind: LifecycleFrameKind,
): Promise<void> {
  const ownedInput = kind === 'hook.turn.started' && payload.session_id === (process.env.BOSS_PTY_SESSION);
  const base = {
    v: HOOK_IPC_VERSION,
    owner: args.owner,
    pid: process.pid,
    ppid: process.ppid,
    ...agentFlags(args),
    ...permissionMode(payload),
    agent_session_id: payload.session_id ?? '',
    cwd: payload.cwd ?? process.cwd(),
    transcript_path: payload.transcript_path ?? null,
  } as const;
  const frame = lifecycleFrame(kind, base, payload);
  const timeout = ownedInput ? OWNED_INPUT_ACK_TIMEOUT_MS : kind === 'hook.turn.started' ? 500 : 2_000;
  const report = await reportFrame(args.socketPath, frame, timeout);
  const exitCode = ownedInput && report.outcome !== 'ack' ? 2 : 0;
  audit.write('report_completed', kind, { ...report, exit_code: exitCode });
  if (exitCode !== 0) {
    process.exitCode = exitCode;
    // Claude keeps this diagnostic in the rejection record. Never include the prompt.
    process.stderr.write(`${JSON.stringify({ source: 'boss', event: 'input_confirmation_failed',
      agent_session_id: payload.session_id, agent_turn_id: payload.turn_id ?? null,
      hook_pid: process.pid, hook_path: process.argv[1], socket_path: args.socketPath,
      ...report, exit_code: exitCode })}\n`);
  }
}

/** What a lifecycle hook tells the Daemon: what every frame carries, and what its own event adds. */
function lifecycleFrame(
  kind: LifecycleFrameKind,
  base: Omit<HookTurnStartedFrame, 'kind'>,
  payload: ClaudeHookPayload,
): HookSettledFrame | HookSessionStartedFrame | HookTurnStartedFrame | HookSessionEndedFrame {
  const turn = typeof payload.turn_id === 'string' && payload.turn_id ? { agent_turn_id: payload.turn_id } : {};
  const background = claudeBackground(payload);
  switch (kind) {
    case 'hook.session.started':
      return { ...base, kind, source: payload.source ?? null, ...(typeof payload.model === 'string' ? { model: payload.model } : {}) };
    case 'hook.session.ended':
      return { ...base, kind, reason: payload.reason ?? null };
    case 'hook.turn.started':
      return { ...base, kind, ...turn, ...(payload.session_id === (process.env.BOSS_PTY_SESSION) && typeof payload.prompt === 'string' ? { input: payload.prompt } : {}) };
    case 'hook.session.settled':
      return {
        ...base,
        kind,
        ...turn,
        last_message: typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : null,
        ...(payload.hook_event_name === 'StopFailure' ? { failed: true } : {}),
        ...(background ? { background, background_work: !background.known || background.tasks > 0 || background.scheduled > 0 } : {}),
      };
  }
}

/** A finished tool call, with the background work it started, if it started any. */
function toolCompleted(toolUseId: string, launched: BackgroundLaunched | null): HookProgressFrame['progress'] {
  return { type: 'tool_completed', tool_use_id: toolUseId, ...(launched ? { launched } : {}) };
}

/* ── plumbing ──────────────────────────────────────────────────────────── */

/** What the installed command line said about its agent, for every frame that speaks for a Session. */
function agentFlags(args: HookArgs): { agent?: string; turns?: boolean } {
  return { ...(args.agent ? { agent: args.agent } : {}), ...(args.turns ? { turns: true } : {}) };
}

/** The agent's own permission mode, passed on verbatim when its payload names one (ADR-0025). */
function permissionMode(payload: ClaudeHookPayload): { permission_mode?: string } {
  return typeof payload.permission_mode === 'string' && payload.permission_mode ? { permission_mode: payload.permission_mode } : {};
}

function sendAudit(
  socket: Socket,
  args: HookArgs,
  agentSessionId: string | null,
  phase: HookAuditPhase,
  detail: string,
): void {
  const frame: HookAuditFrame = {
    v: HOOK_IPC_VERSION,
    kind: 'hook.audit',
    owner: args.owner,
    pid: process.pid,
    ppid: process.ppid,
    agent_session_id: agentSessionId,
    phase,
    detail,
    at: Date.now(),
  };
  try {
    socket.write(encodeLine(frame));
  } catch {
    // Best effort. The local audit log is the durable copy.
  }
}

function connect(socketPath: string): Promise<Socket | null> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    const fail = () => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(null);
    };
    socket.once('connect', () => {
      socket.removeListener('error', fail);
      socket.setTimeout(0);
      socket.setEncoding('utf8');
      resolve(socket);
    });
    socket.once('error', fail);
    // Connecting to a local socket is instant or never.
    socket.setTimeout(5_000, fail);
  });
}

/**
 * Reads the payload.
 *
 * Resolves as soon as the accumulated text parses as JSON rather than waiting for
 * EOF, so a caller that keeps our stdin open cannot stall a permission decision.
 */
function readStdin(timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    const onData = (chunk: string) => {
      data += chunk;
      if (looksComplete(data)) settle(data);
    };
    const onEnd = () => settle(data);
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`no complete payload on stdin within ${timeoutMs}ms`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
      // The caller may hold our stdin open after the payload. A still-flowing
      // stdin refs the event loop and the hook never exits — and Claude Code
      // applies a hook's output only once it exits, which is the exact stall
      // the early settle above exists to prevent.
      process.stdin.pause();
    };
    const settle = (result: string) => {
      cleanup();
      resolve(result);
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
  });
}

function looksComplete(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Permission hooks abstain on failure. An owned input hook may refuse an
// unconfirmed submission with exit 2 before the message reaches the model.
main()
  .then(() => {
    process.exitCode ??= 0;
  })
  .catch(() => {
    process.exitCode = 0;
  })
  .finally(() => {
    // Nothing more is read: release stdin, so an open pipe cannot keep the
    // process alive after the decision has been written.
    process.stdin.destroy();
  });
