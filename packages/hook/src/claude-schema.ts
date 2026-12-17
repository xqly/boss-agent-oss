import { BACKGROUND_LIST_MAX, BACKGROUND_TEXT_MAX, formContent, formHasRequired, formQuestions } from '@boss/protocol';
import type { ApprovalDecision, ClarificationQuestion, PermissionSuggestion } from '@boss/protocol';
import type { BackgroundLaunched, BackgroundTask, ScheduledTask, SessionBackground } from '@boss/protocol';

/**
 * The registry is a process-retention snapshot, never a foreground Turn barrier.
 *
 * SubagentStop carries the same registry as Stop, but Claude Code sends it before it
 * marks the child finished, so the child's own entry, whose `id` is the hook's
 * `agent_id`, still reads `running`. That entry is not counted: a finished child must
 * not show as running until the parent's next Stop. Its report can still be on its
 * way to the parent, and the receiver keeps the process for it.
 *
 * What is counted is also listed, for the task's Properties (ADR-0031). Claude lists
 * only running work, and gives no times: the start comes from `claudeLaunch`.
 */
export function claudeBackground(payload: { background_tasks?: unknown; session_crons?: unknown; hook_event_name?: string; agent_id?: unknown }, now = Date.now()): SessionBackground | undefined {
  if (payload.background_tasks === undefined && payload.session_crons === undefined) return undefined;
  let known = Array.isArray(payload.background_tasks) && Array.isArray(payload.session_crons);
  const stopping = payload.hook_event_name === 'SubagentStop' && typeof payload.agent_id === 'string' ? payload.agent_id : null;
  let tasks = 0;
  const listed: BackgroundTask[] = [];
  for (const item of Array.isArray(payload.background_tasks) ? payload.background_tasks : []) {
    if (!item || typeof item !== 'object' || typeof item.status !== 'string') { known = false; continue; }
    if (stopping !== null && item.id === stopping) continue;
    if (['running', 'pending'].includes(item.status)) tasks++;
    else if (!['completed', 'failed', 'killed', 'cancelled', 'canceled', 'stopped'].includes(item.status)) { tasks++; known = false; }
    else continue;
    const task = claudeTask(item);
    if (task) listed.push(task);
  }
  const crons = Array.isArray(payload.session_crons) ? payload.session_crons : [];
  if (crons.some((item) => !item || typeof item !== 'object' || typeof item.id !== 'string')) known = false;
  const background: SessionBackground = { tasks, scheduled: crons.length, known, observed_at: now };
  const scheduled = crons.map(claudeScheduled).filter((entry): entry is ScheduledTask => entry !== null);
  if (listed.length === 0 && scheduled.length === 0) return background;
  const omitted = { tasks: Math.max(0, listed.length - BACKGROUND_LIST_MAX), scheduled: Math.max(0, scheduled.length - BACKGROUND_LIST_MAX) };
  return { ...background, details: {
    at: now, tasks: listed.slice(0, BACKGROUND_LIST_MAX), scheduled: scheduled.slice(0, BACKGROUND_LIST_MAX),
    ...(omitted.tasks > 0 || omitted.scheduled > 0 ? { omitted } : {}),
  } };
}

/** Claude's labels for its kinds of background work, as the Control Protocol names them. */
const CLAUDE_TASK_KINDS: Readonly<Record<string, string>> = {
  shell: 'shell', subagent: 'subagent', monitor: 'monitor', workflow: 'workflow',
  'MCP task': 'mcp', 'cloud session': 'cloud', teammate: 'teammate',
};

/** One registry entry. Only the kind adds a field: a command, agent type, MCP tool or name. */
function claudeTask(item: Record<string, unknown>): BackgroundTask | null {
  if (typeof item.id !== 'string' || !item.id || item.id.length > 64) return null;
  const type = typeof item.type === 'string' ? item.type : '';
  const kind = Object.hasOwn(CLAUDE_TASK_KINDS, type) ? CLAUDE_TASK_KINDS[type]! : 'other';
  const named = [item.command, item.agent_type, item.name].find((value): value is string => typeof value === 'string' && value.trim() !== '');
  const detail = named ?? [item.server, item.tool].filter((value): value is string => typeof value === 'string' && value !== '').join(' · ');
  return {
    id: item.id,
    kind,
    ...(kind === 'other' && type ? { label: clipped(type, 40) } : {}),
    description: typeof item.description === 'string' ? clipped(item.description) : '',
    ...(detail ? { detail: clipped(detail) } : {}),
  };
}

function claudeScheduled(item: unknown): ScheduledTask | null {
  if (!item || typeof item !== 'object') return null;
  const row = item as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id || row.id.length > 64 || typeof row.schedule !== 'string') return null;
  return { id: row.id, schedule: clipped(row.schedule, 100), recurring: row.recurring === true, prompt: typeof row.prompt === 'string' ? clipped(row.prompt) : '' };
}

function clipped(text: string, max = BACKGROUND_TEXT_MAX): string {
  if (text.length <= max) return text;
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

/**
 * The background work a tool call has just started, read from PostToolUse's
 * `tool_response`: a Bash's `backgroundTaskId`, an async Agent's `agentId`, a Monitor's
 * `taskId`. Each is the id the registry later lists. A Monitor runs as a shell there.
 */
export function claudeLaunch(payload: { hook_event_name?: string; tool_name?: string; tool_response?: unknown }): BackgroundLaunched | null {
  if (payload.hook_event_name !== 'PostToolUse' || !payload.tool_response || typeof payload.tool_response !== 'object') return null;
  const response = payload.tool_response as Record<string, unknown>;
  const id = payload.tool_name === 'Bash' ? response.backgroundTaskId
    : payload.tool_name === 'Monitor' ? response.taskId
    : (payload.tool_name === 'Agent' || payload.tool_name === 'Task') && response.status === 'async_launched' ? response.agentId
    : undefined;
  if (typeof id !== 'string' || !id || id.length > 64) return null;
  return { task_id: id, ...(payload.tool_name === 'Monitor' ? { kind: 'monitor' } : {}) };
}

/**
 * Claude Code's hook schema, in the one component that is allowed to know it.
 *
 * The hook is spawned *by* Claude Code, so it is the natural place for this
 * knowledge: it translates Claude's payload into Control Protocol vocabulary on
 * the way in, and a Control Protocol decision back into Claude's response shape
 * on the way out. Nothing upstream of here handles a Claude-shaped object.
 */

export interface ClaudeHookPayload {
  hook_event_name?: string;
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  prompt_id?: string;
  /** Codex supplies this on its per-Turn lifecycle hooks. */
  turn_id?: string;
  permission_mode?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  permission_suggestions?: PermissionSuggestion[];
  stop_hook_active?: boolean;
  /**
   * `Stop` only: the text of the agent's final message. Absent before Claude Code
   * added it; present on 2.1.285, whose schema says it is there so that a hook need
   * not parse the transcript.
   */
  last_assistant_message?: string;
  /** `SessionStart` only: `startup`, `resume`, `clear`, `compact`. */
  source?: string;
  /** `SessionEnd` only: `clear`, `logout`, `prompt_input_exit`, `other`. */
  reason?: string;
  /** Interactive Session metadata and display/tool telemetry. */
  model?: string;
  prompt?: string;
  message_id?: string;
  index?: number;
  final?: boolean;
  delta?: string;
  tool_use_id?: string;
  /** Subagent lifecycle and the parent Session's outstanding work at Stop. */
  agent_id?: string;
  /** `PostToolUse` only: what the tool returned, read for the background work it started. */
  tool_response?: unknown;
  background_tasks?: unknown[];
  session_crons?: unknown[];
  /** `Elicitation` only, as captured from 2.1.283 (docs/research §4b). */
  mcp_server_name?: string;
  message?: string;
  /** `form` is the only value observed, and the only one Boss Agent answers. */
  mode?: string;
  requested_schema?: unknown;
}

/** The event an MCP server's form arrives on. Never Claude's own questions (§4a). */
export const ELICITATION_EVENT = 'Elicitation';

/**
 * An `Elicitation` as a parked request: its form as questions, plus what the Daemon
 * shows for it. Null when it is not a form Boss Agent can answer faithfully — another mode,
 * or a field outside the MCP form spec — and the hook must abstain, so that the
 * agent's own dialog handles it (or, headless, cancels it).
 */
export function elicitationRequest(
  payload: ClaudeHookPayload,
): { toolName: string; toolInput: Record<string, unknown>; questions: ClarificationQuestion[] } | null {
  if (payload.mode !== undefined && payload.mode !== 'form') return null;
  const questions = formQuestions(payload.requested_schema);
  if (questions === null) return null;
  const server = payload.mcp_server_name ?? 'unknown';
  return {
    // The mcp__<server> convention, so a summariser that knows MCP tool names shows the
    // server. There is no tool call behind a form; nothing will correlate on this.
    toolName: `mcp__${server}`,
    toolInput: { server, message: payload.message ?? '', requested_schema: payload.requested_schema ?? null },
    questions,
  };
}

/**
 * The three events that only report, and the frame each becomes.
 *
 * None of them may block: a Session that has started, ended, or come to rest is not
 * waiting on anybody, and holding its agent up to tell somebody about it would be a
 * bug rather than the product. Every other event is either the blocking permission
 * one or ignored — Claude Code 2.1.266 fires twenty-nine of them and Boss Agent has
 * business with four.
 */
/**
 * The tool Claude Code asks questions through.
 *
 * A Clarification reaches the hook as a permission request for this tool and nothing
 * else — `Elicitation` is MCP-only and never fires for Claude's own questions, and in
 * headless mode the tool does not exist at all, so only a Terminal-origin Session can
 * raise one (docs/research §4a).
 */
export const CLARIFICATION_TOOL = 'AskUserQuestion';

/**
 * Pulls the questions out of an `AskUserQuestion` request, or null if this is an
 * ordinary permission decision.
 *
 * Returns null rather than an empty list for a payload it cannot read: a Clarification
 * with no questions in it would render as a card with no buttons, which is strictly
 * worse than treating it as the permission request it also is.
 */
export function clarificationQuestions(payload: ClaudeHookPayload): ClarificationQuestion[] | null {
  if (payload.tool_name !== CLARIFICATION_TOOL) return null;
  const raw = payload.tool_input?.questions;
  if (!Array.isArray(raw)) return null;

  const questions: ClarificationQuestion[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.question !== 'string') continue;
    const options = Array.isArray(entry.options) ? entry.options : [];
    questions.push({
      question: entry.question,
      header: typeof entry.header === 'string' && entry.header !== '' ? entry.header : entry.question,
      multiSelect: entry.multiSelect === true,
      options: options.flatMap((option) =>
        isRecord(option) && typeof option.label === 'string'
          ? [{ label: option.label, description: typeof option.description === 'string' ? option.description : null }]
          : [],
      ),
    });
  }
  return questions.length > 0 ? questions : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export type LifecycleFrameKind = 'hook.session.settled' | 'hook.session.started' | 'hook.turn.started' | 'hook.session.ended';

const LIFECYCLE_BY_EVENT: Record<string, LifecycleFrameKind> = {
  Stop: 'hook.session.settled',
  // A Turn that ended in an API error fires this instead of `Stop`: at rest all the same.
  StopFailure: 'hook.session.settled',
  SessionStart: 'hook.session.started',
  // Fired before every prompt reaches the model. Whatever this hook prints is added to
  // the model's context, so it prints nothing; and it carries the prompt, which stays
  // here (research §9).
  UserPromptSubmit: 'hook.turn.started',
  SessionEnd: 'hook.session.ended',
};

export function lifecycleFrameKind(eventName: string): LifecycleFrameKind | null {
  return LIFECYCLE_BY_EVENT[eventName] ?? null;
}

/**
 * The response shape for `PermissionRequest`.
 *
 * ⚠️ This is **not** `PreToolUse`'s shape. `permissionDecision` /
 * `permissionDecisionReason` fail schema validation on this event and silently
 * degrade to a deny. Equally, `exit 2` is not a blocking deny here and stderr is
 * discarded rather than shown to the model, so a reason must travel inside
 * `decision.message` (ARCHITECTURE §4.2).
 */
export type ClaudePermissionDecision =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown>; updatedPermissions?: PermissionSuggestion[] }
  | { behavior: 'deny'; message: string; interrupt?: boolean };

export interface ClaudePermissionResponse {
  hookSpecificOutput: {
    hookEventName: 'PermissionRequest';
    decision: ClaudePermissionDecision;
  };
}

export function permissionResponse(decision: ClaudePermissionDecision): ClaudePermissionResponse {
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
}

/** The tool through which Claude Code asks to leave planning and start the work. */
export const PLAN_EXIT_TOOL = 'ExitPlanMode';

/**
 * The Operator's approval of a plan, in the shape Claude Code's terminal accepts.
 *
 * ⚠️ A bare `{behavior: "allow"}` is **ignored** here. In an interactive terminal Claude
 * Code 2.1.316 drops a hook's allow for a tool whose own dialog is the answer surface
 * unless the hook restates the call's input as `updatedInput`: the hook succeeds, its
 * output validates, and the "Exit plan mode?" dialog stays up waiting for a keyboard
 * that an owned terminal never gets. Measured against the real binary with a local
 * model stand-in; the same allow with the input restated left planning and carried on.
 * The input goes back exactly as it came, so nothing about the call is changed.
 *
 * The mode is the one the Operator chose for the work, applied for this Session only.
 */
export function planExitAllow(toolInput: Record<string, unknown>, mode: string | null): ClaudePermissionDecision {
  return {
    behavior: 'allow',
    updatedInput: toolInput,
    ...(mode ? { updatedPermissions: [{ type: 'setMode', mode, destination: 'session' }] } : {}),
  };
}

/**
 * The response shape for `Elicitation`, delivered to the MCP server verbatim as its
 * `elicitation/create` result — measured on 2.1.283, all three actions (§4b).
 */
export interface ClaudeElicitationResponse {
  hookSpecificOutput: {
    hookEventName: 'Elicitation';
    action: 'accept' | 'decline' | 'cancel';
    content?: Record<string, unknown>;
  };
}

/**
 * Turns the Operator's answer to a form into the response the server gets.
 *
 * `answer` accepts, typed through the schema; `deny` is the Operator saying no, which
 * the spec calls `decline`. Anything that says less than that — a required field left
 * blank, words where a number was asked for, a decision this binary does not recognise
 * — gets a null response: the hook abstains and the form goes back to Claude Code
 * unanswered. Sending `cancel` in the Operator's name would be Boss Agent deciding
 * (ADR-0011).
 */
export function renderElicitationDecision(
  decision: ApprovalDecision,
  answers: string[][] | null,
  schema: unknown,
): { response: ClaudeElicitationResponse | null; problems: string[] } {
  const respond = (action: 'accept' | 'decline', content?: Record<string, unknown>) => ({
    hookSpecificOutput: { hookEventName: 'Elicitation' as const, action, ...(content ? { content } : {}) },
  });
  if (decision === 'deny') return { response: respond('decline'), problems: [] };
  if (decision === 'answer') {
    const form = formContent(schema, answers ?? []);
    return form.complete ? { response: respond('accept', form.content), problems: [] } : { response: null, problems: form.problems };
  }
  if (decision === 'allow_once' || decision === 'allow_session') {
    // An allow carries no answers, so it can only accept a form with nothing to fill.
    return formHasRequired(schema)
      ? { response: null, problems: ['an allow answers no fields, and some are required'] }
      : { response: respond('accept', {}), problems: [] };
  }
  return { response: null, problems: [`unrecognised decision ${String(decision)}`] };
}

/**
 * Turns the Operator's answer into Claude's response shape — or null, when there is no
 * response that says what the Operator said, and the hook abstains instead.
 *
 * Two ways to get null, and neither is a normal path:
 *
 * - `allow_session` with no session-scoped suggestion to apply. The hook says
 *   `session_scope: false` for such a request, so no surface offers the button; one
 *   arriving anyway is version skew. Allowing once in its place would be Boss Agent
 *   choosing a different answer; inventing a rule would fail validation and become a
 *   silent deny.
 * - A decision this binary does not recognise — it can outlive a Daemon that learns
 *   new ones.
 *
 * Abstaining hands the request back to Claude Code: a deny when headless, its own
 * prompt in a terminal. Never silent execution, and never Boss Agent's answer (ADR-0011).
 */
export function renderDecision(
  decision: ApprovalDecision,
  message: string | null,
  updatedPermissions: PermissionSuggestion[],
  answers: string[][] | null = null,
  questions: ClarificationQuestion[] | null = null,
): ClaudePermissionResponse | null {
  if (decision === 'answer') return permissionResponse({ behavior: 'deny', message: renderAnswer(questions, answers) });
  if (decision === 'deny') return permissionResponse({ behavior: 'deny', message: message ?? 'Denied by the Operator.' });
  if (decision === 'allow_once') return permissionResponse({ behavior: 'allow' });
  if (decision === 'allow_session') {
    const chosen = selectSessionPermission(updatedPermissions);
    return chosen ? permissionResponse({ behavior: 'allow', updatedPermissions: [chosen] }) : null;
  }
  return null;
}

/**
 * The whole of the Clarification hack, in one function.
 *
 * Claude Code gives a `PermissionRequest` hook exactly two levers, `allow` and `deny`,
 * and **neither of them can answer a question.** `allow` means *the tool may run*, and
 * running `AskUserQuestion` draws the dialog and waits for a keyboard; `updatedInput`
 * rewrites the question rather than answering it, and the binary validates that it may
 * "relabel the questions but not change a question's options". What does reach the
 * model is a deny's `message`, which arrives as the tool result — measured, twice, in
 * a real terminal (docs/research §4a).
 *
 * So an answer travels as a refusal carrying the answer. That is a fact about Claude
 * Code's hook schema and it is confined to this file on purpose: upstream of here the
 * Control Protocol says `decision: "answer"`, because that is what the Operator did.
 *
 * ⚠️ The framing is load-bearing, not decoration. The model is being asked to
 * *interpret* prose rather than handed a structured answer — the same fragility
 * ADR-0002 found when injecting text through a `Stop` hook, where a bare instruction
 * was read as a prompt-injection attempt. The explicit "treat this as their answer…
 * do not ask again" wording is what was tested and is what ships.
 */
export function renderAnswer(questions: ClarificationQuestion[] | null, answers: string[][] | null): string {
  const chosen = (answers ?? [])
    .map((labels, index) => {
      if (labels.length === 0) return null;
      const header = questions?.[index]?.header ?? questions?.[index]?.question ?? `Question ${index + 1}`;
      return `${header}: ${labels.join(', ')}`;
    })
    .filter((line): line is string => line !== null);

  if (chosen.length === 0) {
    // Nothing was chosen, so there is nothing to interpret. Say that plainly rather
    // than sending an empty answer the model would have to guess the meaning of.
    return 'The Operator declined to answer this question. Do not ask again; proceed with your own judgement or stop and explain what you need.';
  }
  return [
    'The Operator answered from their phone.',
    ...chosen,
    'Treat this as their answer to the question you asked and carry on; do not ask again.',
  ].join('\n');
}

/**
 * Picks the suggestion that best matches "allow this for the rest of the
 * Session".
 *
 * A rule addition is preferred over a mode change, because a mode change is
 * broader than what the Operator was shown and agreeing to one tool call should
 * not quietly widen the whole Session's permissions. Suggestions scoped to
 * anywhere other than the Session are never applied — "for this Session" must
 * not write to the user's settings files.
 */
export function selectSessionPermission(suggestions: PermissionSuggestion[]): PermissionSuggestion | null {
  const sessionScoped = suggestions.filter((suggestion) => suggestion?.destination === 'session');
  return (
    sessionScoped.find((suggestion) => suggestion.type === 'addRules') ??
    sessionScoped.find((suggestion) => suggestion.type === 'setMode') ??
    null
  );
}
