import { finishesLater, ToolError } from '@boss/assistant';
import type { AnswerProposal, Json, ProposedAction, SecretaryRole } from '@boss/assistant';
import { appearsOn, isNotificationCategory, isSideChat, isUnattendedMode, LOCKED_NOTIFICATIONS, validShellId } from '@boss/protocol';
import type { PermissionSuggestion, SessionSummary } from '@boss/protocol';
import type { InternalAnswer } from './api-internal.js';
import { canUpdateHub } from './accounts.js';
import type { NodeRegistry } from './registry.js';
import { isSecretPath } from './secret-paths.js';
import type { HubState } from './state.js';
import type { HubStore } from './store.js';
import { isUsername } from './store.js';
import { isNodeName } from './wire.js';

/**
 * Where a model's proposed changes become a card's (ADR-0036), after the checks the
 * Operator's confirmation makes again: their own Node, a task, Todo or Project that
 * exists, a change this account may make. Nothing here changes anything; the card's
 * actions run only from the Operator's confirmation (`assistant-actions.ts`).
 *
 * Each action keeps what the card shows beside it, as `about`: a task's Project and
 * title, a Todo's title, a step's words, read now so the card says what it touches.
 */

export interface ProposalDeps {
  store: HubStore;
  registry: NodeRegistry;
  state: HubState;
  get?: (userId: string, path: string) => Promise<InternalAnswer>;
}

export type CardAction = ProposedAction & { about?: { [key: string]: Json } };

export async function checkActions(deps: ProposalDeps, userId: string, actions: ProposedAction[], role: SecretaryRole = 'user'): Promise<{ actions: CardAction[]; notes: string[] }> {
  const later = actions.map((action, index) => ({ action, index })).filter(({ action }) => finishesLater(action));
  if (later.length > 1) throw new ToolError('a card holds at most one change whose result arrives later; propose the others on cards of their own');
  if (later.length === 1 && later[0]!.index !== actions.length - 1) throw new ToolError(`action ${later[0]!.index + 1} (${later[0]!.action.type}) must come last: its result arrives later`);
  const notes: string[] = [];
  const checked: CardAction[] = [];
  for (const [index, action] of actions.entries()) {
    const where = `action ${index + 1} (${action.type})`;
    try {
      checked.push(role === 'admin' ? checkAdmin(deps, action) : await checkOne(deps, userId, action, notes));
    } catch (error) {
      if (error instanceof ToolError) throw new ToolError(`${where}: ${error.message}`);
      throw error;
    }
  }
  return { actions: checked, notes };
}

async function checkOne(deps: ProposalDeps, userId: string, action: ProposedAction, notes: string[]): Promise<CardAction> {
  const text = (name: string) => action[name] as string;
  const ownNode = (): string => {
    const node = text('node');
    if (deps.store.node(node)?.owner_id !== userId) throw new ToolError(`there is no Node named ${node}; list_nodes names them`);
    if (!deps.registry.isOnline(node)) notes.push(`${node} is offline now; that change fails until it is back`);
    return node;
  };
  const session = () => {
    const node = ownNode();
    const found = deps.state.session(node, text('session_id'));
    if (!found) throw new ToolError(`${node} has no task ${text('session_id')}; list_tasks names them`);
    return found;
  };
  const taskAbout = (found: { project: string; title?: string | null }): CardAction => ({ ...action, about: { project: found.project, title: found.title ?? null } });
  const todo = () => {
    const found = deps.store.todo(userId, text('todo_id'));
    if (!found) throw new ToolError(`there is no Todo ${text('todo_id')}; list_todos names them`);
    return found;
  };
  const step = () => {
    const owner = todo();
    const found = deps.store.todoSteps(userId, owner.id).find((row) => row.position === action.step);
    if (!found) throw new ToolError(`Todo ${owner.id} has no step ${String(action.step)}; read_todo lists them`);
    return { owner, found };
  };
  const project = async () => {
    const node = ownNode();
    const known = (await deps.registry.projects(node)).projects.find((p) => p.name === text('project'));
    if (!known) throw new ToolError(`${node} has no Project named ${text('project')}; list_projects names them`);
    return known;
  };
  const folder = (name: string) => {
    const path = text(name);
    if (!path.startsWith('/') && path !== '~' && !path.startsWith('~/')) throw new ToolError(`${name} must be absolute, or start with ~/`);
    if (isSecretPath(path)) throw new ToolError(`${path} holds secrets; choose another folder`);
    return path;
  };

  switch (action.type) {
    case 'task.archive':
    case 'task.unarchive': {
      const node = ownNode();
      const found = deps.state.session(node, text('session_id'));
      return found ? taskAbout(found) : action;
    }
    case 'task.pin':
    case 'task.unpin': {
      // HQ's own to keep (ADR-0059): a Node that is offline is no obstacle.
      const node = text('node');
      ownNodeQuiet(deps, userId, node);
      const pinned = deps.store.pin(node, text('session_id'));
      const found = deps.state.session(node, text('session_id')) ?? (pinned && JSON.parse(pinned.session) as SessionSummary);
      return found ? taskAbout(found) : action;
    }
    case 'task.message': {
      const found = session();
      if (found.controls && found.controls.prompt === false) throw new ToolError('that task does not take messages now');
      if (typeof action.skill === 'string' && !deps.registry.supports(found.node, 'agent.skills')) throw new ToolError(`${found.node} cannot run a skill until it is updated`);
      if ((typeof action.model === 'string' || typeof action.reasoning_effort === 'string') && !deps.registry.supports(found.node, 'prompt.settings')) {
        throw new ToolError(`${found.node} cannot change a model or effort with a message until it is updated`);
      }
      if (typeof action.work_mode === 'string') {
        if (action.work_mode !== 'default' && action.work_mode !== 'plan') throw new ToolError('work_mode must be default or plan');
        if (!deps.registry.supports(found.node, 'prompt.options')) throw new ToolError(`${found.node} cannot change a work mode with a message until it is updated`);
      }
      return taskAbout(found);
    }
    case 'task.read': {
      const found = session();
      if (!found.unread_result) throw new ToolError('that task has no new report to mark read');
      return taskAbout(found);
    }
    case 'task.interrupt': {
      const found = session();
      if (found.state !== 'working' && found.state !== 'parked') throw new ToolError('that task is not running an instruction');
      if (found.controls && !found.controls.interrupt) throw new ToolError('that task cannot be halted from here now');
      return taskAbout(found);
    }
    case 'task.settings': {
      const found = session();
      if (!deps.registry.supports(found.node, 'session.settings')) throw new ToolError(`${found.node} cannot change a task's settings until it is updated`);
      if (typeof action.mode === 'string' && isUnattendedMode(action.mode)) throw new ToolError(unattended(action.mode));
      return taskAbout(found);
    }
    case 'task.side_chat': {
      const found = session();
      if (isSideChat(found)) throw new ToolError('that task is a side chat itself; open the side chat from its task');
      if (!deps.registry.supports(found.node, 'session.side')) throw new ToolError(`${found.node} cannot open side chats until it is updated`);
      return taskAbout(found);
    }
    case 'task.recover': {
      const found = session();
      if (!found.recovery) throw new ToolError('that task has nothing waiting to recover');
      if (found.recovery.status === 'recovering') throw new ToolError('that task is recovering now; wait for it');
      if (action.choice === 'continue' && found.recovery.reason === 'native_turn_interrupted') throw new ToolError('that recovery can only be cancelled');
      return taskAbout(found);
    }
    case 'task.take_input': {
      const found = session();
      if (!found.input_control) throw new ToolError('that task has no message box to take over');
      if (found.input_control.owner === 'remote') throw new ToolError('messages already go to that task from here');
      return taskAbout(found);
    }
    case 'todo.add':
      return action;
    case 'todo.update':
    case 'todo.delete':
      return { ...action, about: { todo: todo().title } };
    case 'todo.step':
    case 'todo.step_delete':
    case 'todo.step_retry': {
      const { owner, found } = step();
      if (action.type === 'todo.step_retry' && found.session_id) throw new ToolError('that step already started a task');
      return { ...action, about: { todo: owner.title, prompt: found.prompt.slice(0, 200), node: found.node, project: found.project } };
    }
    case 'project.add': {
      ownNode();
      folder('folder');
      return action;
    }
    case 'project.remove':
    case 'knowledge.init':
    case 'knowledge.edit': {
      const known = await project();
      return { ...action, about: { folder: known.cwd } };
    }
    case 'folder.create': {
      ownNode();
      folder('folder');
      const name = text('name');
      if (name.includes('/') || name === '.' || name === '..') throw new ToolError('name must be a single folder name');
      if (isSecretPath(name)) throw new ToolError(`${name} is a name kept for secrets; choose another`);
      return action;
    }
    case 'leader.add': {
      const name = text('name');
      if (!isNodeName(name)) throw new ToolError('name must be letters, digits, dots, dashes or underscores, starting with a letter or digit');
      if (deps.store.node(name)) throw new ToolError(`a Node named ${name} exists already`);
      return action;
    }
    case 'leader.badge':
    case 'leader.remove':
      ownNodeQuiet(deps, userId, text('node'));
      return action;
    case 'leader.update':
      ownNode();
      return action;
    case 'terminal.open': {
      ownNode();
      if (action.folder !== undefined) folder('folder');
      return action;
    }
    case 'terminal.close': {
      ownNode();
      if (!validShellId(text('terminal_id'))) throw new ToolError('that is no Terminal id; read_leader terminals lists them');
      return action;
    }
    case 'channel.save':
      await checkChannelValues(deps, userId, text('kind'), action.values as Record<string, Json> | undefined);
      return action;
    case 'channel.test':
    case 'channel.reconnect':
    case 'channel.remove':
      await channelDefinition(deps, userId, text('kind'));
      return action;
    case 'channel.scan':
    case 'channel.scan_cancel': {
      const definition = await channelDefinition(deps, userId, text('kind'));
      if (definition && !definition.scan) throw new ToolError(`${text('kind')} is not set up by a scan; use channel.save`);
      return action;
    }
    case 'notifications.set': {
      const category = text('category');
      if (!isNotificationCategory(category)) throw new ToolError(`there is no notification category ${category}; read_account notifications lists them`);
      if (LOCKED_NOTIFICATIONS.has(category)) throw new ToolError(`${category} is always sent and shown, and cannot be switched off`);
      const surface = action.surface === 'activity' ? 'activity' : 'push';
      if (!appearsOn(category, surface)) throw new ToolError(`${category} never appears in ${surface === 'activity' ? 'Activity' : 'the channels'}; read_account notifications says where each appears`);
      return action;
    }
    case 'leaders.auto_update':
      return action;
    case 'secretary.model':
      if (action.model !== undefined && (typeof action.model !== 'string' || !/^[A-Za-z0-9._:-]{1,100}$/.test(action.model))) throw new ToolError('model must be a model id that read_account secretary lists');
      return action;
    case 'hq.check':
    case 'hq.update': {
      const user = deps.store.user(userId);
      if (!user || !canUpdateHub(user)) throw new ToolError('this account may not update HQ');
      checkCommit(action);
      return action;
    }
    default:
      throw new ToolError(`there is no action type ${action.type}`);
  }
}

/** A Node this User owns, offline or not: removing one or giving it a new badge needs no connection. */
function ownNodeQuiet(deps: ProposalDeps, userId: string, node: string): void {
  if (deps.store.node(node)?.owner_id !== userId) throw new ToolError(`there is no Node named ${node}; list_nodes names them`);
}

/**
 * A channel's values must be fields it has, and never a secret one: the Operator types
 * secrets on the page, so a secret never passes through the model.
 */
async function checkChannelValues(deps: ProposalDeps, userId: string, kind: string, values: Record<string, Json> | undefined): Promise<void> {
  const definition = await channelDefinition(deps, userId, kind);
  if (!values || !definition) return;
  const fields = new Map((definition.fields ?? []).map((field) => [field.name, field]));
  for (const name of Object.keys(values)) {
    const field = fields.get(name);
    if (!field) throw new ToolError(`${kind} has no field ${name}; read_account channels lists them`);
    if (field.secret) throw new ToolError(`${name} is secret: leave it out, and the Operator types it on the page`);
  }
}

const AGENT_NAMES: Readonly<Record<string, string>> = { claude: 'Claude Code', codex: 'Codex' };

/** The catalog key and values a card shows one change by, on the page and in a chat. */
export function actionLabel(action: CardAction): { type: string; label_key: string; params: Record<string, string>; details: string[] } {
  const params: Record<string, string> = {};
  for (const [name, value] of Object.entries(action)) {
    if (name === 'type' || name === 'about' || name === 'values' || name === 'text' || name === 'notes') continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') params[name] = String(value);
  }
  for (const [name, value] of Object.entries(action.about ?? {})) {
    if (typeof value === 'string' || typeof value === 'number') params[name] = String(value);
  }
  if (typeof action.session_id === 'string') params.task = typeof action.about?.title === 'string' && action.about.title ? action.about.title : action.session_id;
  if (action.type === 'terminal.open' && action.folder === undefined) params.folder = '~';
  if (action.type === 'task.settings') params.changes = ['model', 'reasoning_effort', 'work_mode'].map((name) => action[name]).filter((value) => typeof value === 'string').join(' · ');
  let suffix = '';
  if (action.type === 'task.recover') suffix = action.choice === 'cancel' ? 'Cancel' : 'Continue';
  if (action.type === 'todo.step') suffix = action.done ? 'Done' : 'Undone';
  if (action.type === 'secretary.model' && typeof action.model !== 'string') suffix = 'Default';
  if (action.type === 'notifications.set' || action.type === 'leaders.auto_update') suffix = `${action.surface === 'activity' ? 'Activity' : ''}${action.on ? 'On' : 'Off'}`;
  // An agent by its product's name, as the page says it (ADR-0050).
  if (typeof action.agent === 'string') params.agent = AGENT_NAMES[action.agent] ?? action.agent;
  if (action.type === 'agent.default') {
    if (action.default_agent === 'auto') suffix = 'Auto';
    else params.agent = AGENT_NAMES[String(action.default_agent)] ?? String(action.default_agent);
  }
  if (action.type === 'agent.enabled') suffix = action.on ? 'On' : 'Off';
  if (action.type === 'agent.command' && (typeof action.command !== 'string' || !action.command.trim())) suffix = 'Reset';
  if (action.type === 'agents.updates') suffix = String(action.updates ?? '').replace(/^./, (letter) => letter.toUpperCase());
  if (action.type === 'todo.update' && action.title === undefined && action.notes === undefined) suffix = action.done ? 'Done' : 'Reopen';
  if (action.type === 'hq.update' && typeof action.commit === 'string') {
    suffix = 'To';
    params.commit = action.commit.slice(0, 12);
  }
  const camel = action.type.replace(/[._]([a-z])/g, (_match, letter: string) => letter.toUpperCase());
  // The words a change carries, shown under it: what is sent, kept or renamed to.
  const details = ['title', 'text', 'notes'].map((name) => action[name]).filter((value): value is string => typeof value === 'string');
  if (action.values && typeof action.values === 'object') {
    details.push(...Object.entries(action.values as Record<string, Json>).map(([name, value]) => `${name}: ${String(value)}`));
  }
  return { type: action.type, label_key: `web.assistant.action.${camel}${suffix}`, params, details };
}

interface ChannelDefinitionView {
  kind?: string;
  scan?: boolean;
  fields?: Array<{ name: string; secret?: boolean }>;
}

/** A channel kind this HQ offers, as the page reads it; null when HQ cannot tell. */
async function channelDefinition(deps: ProposalDeps, userId: string, kind: string): Promise<ChannelDefinitionView | null> {
  if (!deps.get) return null;
  const answer = await deps.get(userId, '/api/v1/channels');
  if (answer.status >= 400) return null;
  const channel = ((answer.body?.channels ?? []) as Array<{ definition?: ChannelDefinitionView }>).find((item) => item.definition?.kind === kind);
  if (!channel?.definition) throw new ToolError(`this HQ offers no channel ${kind}; read_account channels lists them`);
  return channel.definition;
}

export function unattended(mode: string): string {
  return `${mode} lets the agent run with nobody asked; only the Operator picks it. Leave the Mode out or pick another`;
}

/**
 * The Admin's changes: accounts and HQ's update. Whether an account exists, and whether
 * it may be changed, the routes answer when the card runs; a name that cannot be one is
 * refused now.
 */
/** A target names one commit in full, as hq.check gives it. */
function checkCommit(action: ProposedAction): void {
  if (action.commit !== undefined && !/^[0-9a-f]{40}$/.test(String(action.commit))) throw new ToolError('commit must be the full commit id hq.check named');
}

function checkAdmin(deps: ProposalDeps, action: ProposedAction): CardAction {
  checkCommit(action);
  if (action.type === 'secretary.model' && action.model !== undefined && (typeof action.model !== 'string' || !/^[A-Za-z0-9._:-]{1,100}$/.test(action.model))) {
    throw new ToolError('model must be a model id that read_hq secretary lists');
  }
  if (typeof action.username === 'string') {
    if (!isUsername(action.username)) throw new ToolError('that is no username; list_accounts lists them');
    const existing = deps.store.userByName(action.username);
    if (action.type === 'account.create' && existing) throw new ToolError(`an account called ${action.username} exists already`);
    if (action.type !== 'account.create' && !existing) throw new ToolError(`there is no account called ${action.username}; list_accounts lists them`);
    if (action.type !== 'account.create' && existing?.role === 'admin') throw new ToolError('the Admin\'s own account is changed on the page, not here');
  }
  return action;
}

/**
 * What "allow for the rest of the task" grants, chosen as the hook chooses it: a rule the
 * agent offered for the task, else a Mode it offered to switch the task to. Null when the
 * agent offered neither.
 */
export function taskScope(suggestions: PermissionSuggestion[] | undefined): { rules: string } | { mode: string } | null {
  const scoped = (Array.isArray(suggestions) ? suggestions : []).filter((suggestion) => suggestion?.destination === 'session');
  const chosen = scoped.find((suggestion) => suggestion.type === 'addRules') ?? scoped.find((suggestion) => suggestion.type === 'setMode');
  if (!chosen) return null;
  if (chosen.type === 'setMode') return typeof chosen.mode === 'string' ? { mode: chosen.mode } : null;
  const rules = Array.isArray(chosen.rules) ? (chosen.rules as Array<{ toolName?: unknown; ruleContent?: unknown }>).filter((rule) => typeof rule?.toolName === 'string') : [];
  if (rules.length === 0) return null;
  return { rules: rules.map((rule) => (rule.ruleContent ? `${String(rule.toolName)}(${String(rule.ruleContent)})` : String(rule.toolName))).join(', ') };
}

/** What a drafted answer answers, as its card keeps it: a snapshot for the card to show. */
export interface WaitingSnapshot {
  kind: 'approval' | 'question' | 'form' | 'plan';
  id: string;
  tool?: string;
  wants?: Json;
  questions?: Json;
  plan?: string;
  grants?: Json;
}

/**
 * A drafted answer's checks (ADR-0037): the request still waits, the choice fits its kind
 * and what the agent offered, and nothing in it switches a task to an unattended Mode.
 * The Operator's Send checks again that it still waits, and the Node checks the rest.
 */
export function checkAnswer(deps: ProposalDeps, userId: string, input: AnswerProposal): { waiting: WaitingSnapshot; project: string; title: string | null } {
  if (deps.store.node(input.node)?.owner_id !== userId) throw new ToolError(`there is no Node named ${input.node}; list_nodes names them`);
  const session = deps.state.session(input.node, input.session_id);
  if (!session) throw new ToolError(`${input.node} has no task ${input.session_id}; list_tasks names them`);
  const approval = deps.state.approval(input.node, input.waiting_id);
  const plan = session.plan_confirmation;
  const choiceIs = (allowed: string[], what: string) => {
    if (!allowed.includes(input.choice)) throw new ToolError(`${what} is answered with ${allowed.join(', ')}`);
  };
  if (approval && approval.session_id === input.session_id) {
    if (approval.kind === 'approval') {
      choiceIs(['allow', 'allow_for_task', 'deny', 'withdraw'], 'an Approval');
      const scope = taskScope(approval.suggestions);
      if (input.choice === 'allow_for_task') {
        if (approval.session_scope === false) throw new ToolError('the agent did not offer to allow this for the rest of the task; use allow');
        if (scope && 'mode' in scope && isUnattendedMode(scope.mode)) throw new ToolError(`allowing this for the task switches it to ${scope.mode}; ${unattended(scope.mode)}`);
      }
      return {
        waiting: { kind: 'approval', id: approval.approval_id, tool: approval.tool_name, wants: approval.tool_input as unknown as Json, ...(scope ? { grants: scope as unknown as Json } : {}) },
        project: session.project, title: session.title ?? null,
      };
    }
    const kind = approval.kind === 'elicitation' ? 'form' : 'question';
    choiceIs(['answer', 'decline'], kind === 'form' ? 'A form' : 'A question');
    const questions = approval.questions ?? [];
    if (input.choice === 'answer') {
      const answers = input.answers ?? [];
      if (answers.length !== questions.length) throw new ToolError(`answers must hold ${questions.length} list(s), one per question`);
      questions.forEach((question, index) => {
        const picked = answers[index]!.filter((word) => word.trim());
        if (!question.multiSelect && picked.length > 1) throw new ToolError(`question ${index + 1} takes one answer`);
        if (picked.length === 0 && question.required !== false) throw new ToolError(`question ${index + 1} needs an answer`);
      });
    }
    return {
      waiting: { kind, id: approval.approval_id, questions: questions.map((q) => ({ question: q.question, options: q.options.map((o) => o.label) })) as unknown as Json },
      project: session.project, title: session.title ?? null,
    };
  }
  if (plan && plan.plan_id === input.waiting_id) {
    choiceIs(['implement', 'keep_planning', 'revise'], 'A plan');
    if (plan.state !== 'pending') throw new ToolError('that plan is not waiting for an answer now');
    if (input.choice === 'implement' && !plan.capabilities.execute) throw new ToolError('that plan cannot be implemented from here; keep_planning or revise');
    if (input.choice === 'revise' && !plan.capabilities.feedback) throw new ToolError('that plan takes no written changes; keep_planning or implement');
    return { waiting: { kind: 'plan', id: plan.plan_id, plan: plan.preview.slice(0, 2_000) }, project: session.project, title: session.title ?? null };
  }
  throw new ToolError(`nothing ${input.waiting_id} waits on that task now; list_waiting lists what does`);
}
