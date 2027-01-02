import { ToolError } from './ports.js';
import type { Json, ProposedAction, SecretaryRole } from './ports.js';

/**
 * The changes the Secretary can make (ADR-0036, ADR-0039), in the words the model reads.
 * Every one runs through the same Client API route the page uses, as the Operator's own
 * account; so this list adds no power, only reach.
 *
 * A type's flags say how it is shown and confirmed: `danger` cannot be undone;
 * `pageOnly` shows or takes a secret, so it is confirmed on the page alone, or would
 * restart the very chat that confirmed it; `later` finishes after the confirmation
 * answers, and the Secretary hears when. `direct` is one the page makes in one tap, so
 * the Secretary makes it at once when the Operator's words ask for it (`do_actions`);
 * anything else waits on a card the Operator confirms (`propose_actions`), as the page
 * asks them to confirm it. `directOnly` is offered by `do_actions` alone: proposed, it
 * has a tool of its own.
 */

export type FieldKind = 'string' | 'text' | 'boolean' | 'integer' | 'object';

export interface FieldSpec {
  kind: FieldKind;
  max?: number;
  enum?: string[];
  description: string;
}

export interface ActionSpec {
  type: string;
  description: string;
  required: string[];
  optional?: string[];
  danger?: (action: ProposedAction) => boolean;
  pageOnly?: (action: ProposedAction) => boolean;
  later?: boolean;
  /** Whose Secretary may propose it: a User's (the default), the Admin's, or both (ADR-0037). */
  roles?: SecretaryRole[];
  /** Made at once when the Operator asks for it, as the page makes it in one tap (ADR-0039). */
  direct?: (action: ProposedAction) => boolean;
  /** Offered by do_actions alone: its card has a tool of its own. */
  directOnly?: boolean;
}

/** The most changes one card holds. */
export const MAX_ACTIONS = 8;
/** The most changes one do_actions call makes: every task one instruction names. */
export const MAX_DIRECT = 100;

/** How a change is asked for: on a card the Operator confirms, or at once. */
export type ActionUse = 'propose' | 'direct';

export const ACTION_FIELDS: Record<string, FieldSpec> = {
  node: { kind: 'string', max: 100, description: 'A Node\'s name, as list_nodes gives it.' },
  session_id: { kind: 'string', max: 200, description: 'A task\'s Session id.' },
  project: { kind: 'string', max: 200, description: 'A Project on that Node, as list_projects gives it.' },
  folder: { kind: 'string', max: 4_096, description: 'A folder on that Node: absolute, or ~/….' },
  name: { kind: 'string', max: 200, description: 'A new name.' },
  todo_id: { kind: 'string', max: 100, description: 'A Todo\'s id, as list_todos gives it.' },
  step: { kind: 'integer', description: 'A Todo step\'s number, as read_todo gives it.' },
  text: { kind: 'text', max: 20_000, description: 'Words to send or keep.' },
  title: { kind: 'string', max: 200, description: 'A Todo\'s title.' },
  notes: { kind: 'text', max: 4_000, description: 'A Todo\'s notes.' },
  done: { kind: 'boolean', description: 'Done, or not done.' },
  model: { kind: 'string', max: 200, description: 'A model id the task\'s agent offers.' },
  mode: { kind: 'string', max: 100, description: 'A permission Mode the task\'s agent offers; never bypassPermissions or full-access, which only the Operator picks.' },
  username: { kind: 'string', max: 64, description: 'An account\'s username, as list_accounts gives it.' },
  allow: { kind: 'boolean', description: 'Whether the account may update HQ.' },
  reasoning_effort: { kind: 'string', max: 50, description: 'A reasoning effort the model offers.' },
  work_mode: { kind: 'string', max: 50, description: 'A Codex work mode: default or plan.' },
  choice: { kind: 'string', max: 50, enum: ['continue', 'cancel'], description: 'continue or cancel.' },
  kind: { kind: 'string', max: 50, description: 'A message channel\'s kind, as read_account channels gives it.' },
  values: { kind: 'object', description: 'A channel\'s non-secret settings, by field name.' },
  enabled: { kind: 'boolean', description: 'Whether the channel runs.' },
  category: { kind: 'string', max: 100, description: 'A notification category\'s id, as read_account notifications gives it.' },
  surface: { kind: 'string', max: 20, enum: ['push', 'activity'], description: 'push for what the Operator\'s channels send, the default; activity for what the page\'s Activity shows.' },
  on: { kind: 'boolean', description: 'On, or off.' },
  terminal_id: { kind: 'string', max: 200, description: 'A Terminal\'s id, as read_leader terminals gives it.' },
  skill: { kind: 'string', max: 8_192, description: 'A skill\'s id, as read_leader skills gives it, to run with the message.' },
  commit: { kind: 'string', max: 40, description: 'The full commit id hq.check named as the target.' },
  agent: { kind: 'string', max: 20, enum: ['claude', 'codex'], description: 'An agent: claude for Claude Code, or codex.' },
  default_agent: { kind: 'string', max: 20, enum: ['auto', 'claude', 'codex'], description: 'A Node\'s default agent: auto for the first it can run, or claude or codex.' },
  command: { kind: 'string', max: 4_096, description: 'The full path of an agent\'s executable on the Node; left out, the Node finds its own again.' },
  updates: { kind: 'string', max: 20, enum: ['off', 'remind', 'auto'], description: 'off, remind (the Agents page offers each newer release) or auto (HQ updates each agent itself when it is idle).' },
};

const always = () => true;

export const ACTIONS: ActionSpec[] = [
  { type: 'task.archive', description: 'Archive a task, with its side chats.', required: ['node', 'session_id'], direct: always },
  { type: 'task.unarchive', description: 'Bring an archived task back.', required: ['node', 'session_id'], direct: always },
  {
    type: 'task.pin', description: 'Pin a task: the page keeps it at hand, above the others, whatever it is doing. Newly pinned ones go last; to move one there, unpin it and pin it again.',
    required: ['node', 'session_id'], direct: always,
  },
  { type: 'task.unpin', description: 'Unpin a task; nothing else about it changes.', required: ['node', 'session_id'], direct: always },
  {
    type: 'task.message', description: 'Send a task\'s agent a message, as the Operator does from the task\'s page; it starts an instruction. ' +
      'A model, reasoning effort, Codex work mode or skill given rides on it, as the page sends them.',
    required: ['node', 'session_id', 'text'], optional: ['model', 'reasoning_effort', 'work_mode', 'skill'], direct: always, directOnly: true,
  },
  { type: 'task.read', description: 'Mark a task\'s new report read, as opening it on the page does. Only when the Operator says so.', required: ['node', 'session_id'], direct: always },
  { type: 'task.interrupt', description: 'Halt the instruction a task is running.', required: ['node', 'session_id'], direct: always, directOnly: true },
  {
    type: 'task.settings',
    description: 'Change a task\'s model, reasoning effort, Codex work mode or permission Mode, for the instructions after this one; read_task with settings lists what it offers. Only tasks HQ started.',
    required: ['node', 'session_id'], optional: ['model', 'reasoning_effort', 'work_mode', 'mode'],
    // A permission Mode decides what the intern may do unasked: that is the Operator's to confirm.
    direct: (action) => action.mode === undefined,
  },
  { type: 'task.side_chat', description: 'Open a side chat: a copy of the task that is asked text, while the task itself is left alone.', required: ['node', 'session_id', 'text'], direct: always },
  {
    type: 'task.recover', description: 'Answer a task\'s recovery: continue delivering what was queued, or cancel it.',
    required: ['node', 'session_id', 'choice'], danger: (action) => action.choice === 'cancel',
  },
  {
    type: 'task.take_input', description: 'Take over the message box of a task running in a terminal, so messages can be sent to it from here.',
    required: ['node', 'session_id'], direct: always,
  },
  { type: 'todo.add', description: 'Add a Todo with a title, and notes if given; it starts nothing.', required: ['title'], optional: ['notes'], direct: always },
  {
    type: 'todo.update', description: 'Change a Todo\'s title or notes, or tick it done or not done.',
    required: ['todo_id'], optional: ['title', 'notes', 'done'], direct: always,
  },
  { type: 'todo.delete', description: 'Delete a Todo; the tasks it started are left alone.', required: ['todo_id'], danger: always },
  { type: 'todo.step', description: 'Tick one step of a Todo done or not done.', required: ['todo_id', 'step', 'done'], direct: always },
  { type: 'todo.step_delete', description: 'Remove one step from a Todo; the task it started is left alone.', required: ['todo_id', 'step'], danger: always },
  { type: 'todo.step_retry', description: 'Start a step that did not start, into the same task as before.', required: ['todo_id', 'step'], direct: always },
  {
    type: 'project.add', description: 'Add a folder on a Node as a Project; the Node names it after the folder and gives it its default agent.',
    required: ['node', 'folder'], direct: always,
  },
  { type: 'project.remove', description: 'Remove a Project from a Node\'s list; the folder and its files stay.', required: ['node', 'project'], danger: always },
  { type: 'folder.create', description: 'Make a new folder called name inside folder.', required: ['node', 'folder', 'name'], direct: always },
  {
    type: 'knowledge.init', description: 'Have a Project\'s own agent write its knowledge, in a read-only task. The result arrives later. Made at once only while no knowledge the Operator edited would be replaced.',
    required: ['node', 'project'], later: true, direct: always,
  },
  { type: 'knowledge.edit', description: 'Replace a Project\'s knowledge with text.', required: ['node', 'project', 'text'], direct: always },
  {
    type: 'leader.add', description: 'Enrol a new Node called name. Its badge, the secret the machine connects with, is shown to the Operator once, on the page.',
    required: ['name'], pageOnly: always,
  },
  {
    type: 'leader.badge', description: 'Give a Node a new badge. The old one stops working at once, and the new one is shown to the Operator once, on the page.',
    required: ['node'], danger: always, pageOnly: always,
  },
  { type: 'leader.remove', description: 'Remove a Node from HQ. The machine keeps running but can no longer connect.', required: ['node'], danger: always },
  { type: 'leader.update', description: 'Update a Node to the build HQ runs. The result arrives later.', required: ['node'], later: true },
  // A Node's agents (ADR-0050), as its Agents page keeps them. Variables and sign-ins are the Operator's, on the page alone.
  {
    type: 'agent.install', description: 'Install an agent on a Node that has none of its own: Boss Agent\'s copy of the newest release, from its maker. The result arrives later.',
    required: ['node', 'agent'], later: true, direct: always,
  },
  {
    type: 'agent.update', description: 'Update an agent on a Node to its maker\'s newest release, as the Agents page\'s Update does; read_leader installed says which can be. The result arrives later.',
    required: ['node', 'agent'], later: true, direct: always,
  },
  {
    type: 'agent.remove', description: 'Remove Boss Agent\'s own copy of an agent from a Node; interns running on it stop. An agent the Operator installed themselves is never removed.',
    required: ['node', 'agent'], danger: always, later: true,
  },
  { type: 'agent.default', description: 'Set the agent new tasks on a Node get when nothing names one.', required: ['node', 'default_agent'], direct: always },
  { type: 'agent.enabled', description: 'Offer an agent for new tasks on a Node, or stop offering it; its running tasks go on.', required: ['node', 'agent', 'on'], direct: always },
  { type: 'agent.command', description: 'Set the executable a Node runs for an agent, or without command let it find its own again.', required: ['node', 'agent'], optional: ['command'], direct: always },
  { type: 'agents.updates', description: 'Set how the Operator\'s agents are kept updated on all their Nodes.', required: ['updates'], direct: always },
  {
    type: 'terminal.open', description: 'Open a Terminal on a Node for the Operator, starting in folder (the home folder without one).',
    required: ['node'], optional: ['folder'], direct: always,
  },
  { type: 'terminal.close', description: 'End a Terminal and everything running in it.', required: ['node', 'terminal_id'], danger: always },
  {
    type: 'channel.save', description: 'Save a message channel\'s settings: non-secret values by field name, and whether it runs. The Operator types any secret on the page. Made at once only when the Operator asked on the page.',
    required: ['kind'], optional: ['values', 'enabled'], pageOnly: always, direct: always,
  },
  { type: 'channel.test', description: 'Check that a channel\'s saved credentials work. Changes nothing.', required: ['kind'], direct: always },
  // A channel restarted or removed from a chat could be the very chat confirming it.
  { type: 'channel.reconnect', description: 'Restart a channel. Made at once only when the Operator asked on the page.', required: ['kind'], pageOnly: always, direct: always },
  { type: 'channel.remove', description: 'Remove a channel and its saved secret.', required: ['kind'], danger: always, pageOnly: always },
  { type: 'channel.scan_cancel', description: 'Stop a channel\'s scan that waits on the page.', required: ['kind'], pageOnly: always, direct: always },
  {
    type: 'channel.scan', description: 'Set up a channel whose kind offers a scan by having the Operator scan a code on the page. The result arrives later.',
    required: ['kind'], pageOnly: always, later: true,
  },
  {
    type: 'notifications.set', description: 'Switch one category on or off, either for what the channels send or for what Activity shows.',
    required: ['category', 'on'], optional: ['surface'], direct: always,
  },
  {
    type: 'leaders.auto_update',
    description: 'Switch on or off updating the Operator\'s Leaders after HQ updates: each later HQ build then updates every Leader behind it once, and a failure reaches the Operator as a notification. Switching it on updates nothing by itself.',
    required: ['on'], direct: always,
  },
  {
    type: 'secretary.model',
    description: 'Run you, the Secretary, on another model from your next turn: model, one of those read_account secretary (or read_hq secretary) lists, or without it HQ\'s default. Your key is not yours to see or change; it is set on the page alone.',
    required: [], optional: ['model'], roles: ['user', 'admin'], direct: always,
  },
  {
    type: 'hq.check', description: 'See what an update of HQ would bring: how many commits it is behind origin/main, the target and their subjects. Changes nothing. Needs the update permission.',
    required: [], roles: ['user', 'admin'], direct: always,
  },
  {
    type: 'hq.update', description: 'Update HQ itself: to commit, the target hq.check named, or without one to the newest origin/main. HQ restarts, which cuts this conversation\'s turn short; the result arrives later. Needs the update permission.',
    required: [], optional: ['commit'], danger: always, later: true, roles: ['user', 'admin'],
  },
  {
    type: 'account.create', description: 'Create a User account called username. Its first password is shown to the Operator once, on the page.',
    required: ['username'], pageOnly: always, roles: ['admin'],
  },
  {
    type: 'account.password', description: 'Give an account a new password; its sign-ins end. The password is shown to the Operator once, on the page.',
    required: ['username'], danger: always, pageOnly: always, roles: ['admin'],
  },
  { type: 'account.disable', description: 'Disable an account: its sign-ins, streams, terminals and Secretary turn end.', required: ['username'], danger: always, roles: ['admin'] },
  { type: 'account.enable', description: 'Enable a disabled account again.', required: ['username'], roles: ['admin'], direct: always },
  { type: 'account.update_permission', description: 'Let an account update HQ, or stop it.', required: ['username', 'allow'], roles: ['admin'], direct: always },
];

const BY_TYPE = new Map(ACTIONS.map((spec) => [spec.type, spec]));
/** Types whose fields are all optional changes, at least one of which must be given. */
const CHANGES_SOMETHING = new Set(['task.settings', 'todo.update']);

export function actionSpec(type: string): ActionSpec | undefined {
  return BY_TYPE.get(type);
}

export function isDanger(action: ProposedAction): boolean {
  return BY_TYPE.get(action.type)?.danger?.(action) ?? false;
}

export function isPageOnly(action: ProposedAction): boolean {
  return BY_TYPE.get(action.type)?.pageOnly?.(action) ?? false;
}

export function finishesLater(action: ProposedAction): boolean {
  return BY_TYPE.get(action.type)?.later ?? false;
}

/** Whether the Secretary makes this change at once when the Operator asks for it (ADR-0039). */
export function isDirect(action: ProposedAction): boolean {
  return BY_TYPE.get(action.type)?.direct?.(action) ?? false;
}

/** Whether a role's Secretary may propose a type. */
export function proposableBy(spec: ActionSpec, role: SecretaryRole): boolean {
  return (spec.roles ?? ['user']).includes(role);
}

/** Whether a tool offers a type: propose_actions every type but the direct-only ones, do_actions only the direct ones. */
export function offeredFor(spec: ActionSpec, role: SecretaryRole, use: ActionUse): boolean {
  if (!proposableBy(spec, role)) return false;
  return use === 'direct' ? spec.direct !== undefined : spec.directOnly !== true;
}

/** The catalog as the propose_actions or do_actions description gives it, for one role. */
export function catalogText(role: SecretaryRole = 'user', use: ActionUse = 'propose'): string {
  return ACTIONS.filter((spec) => offeredFor(spec, role, use)).map((spec) => {
    const fields = [...spec.required, ...(spec.optional ?? []).map((name) => `${name}?`)].join(', ');
    const description = use === 'direct' && spec.type === 'task.settings' ? `${spec.description} Made at once without mode only.` : spec.description;
    return `- ${spec.type} {${fields}}: ${description}`;
  }).join('\n');
}

/**
 * Checks one action's shape: a known type, its required fields, nothing that belongs to
 * another type. Fields left null or empty count as absent, as a model often sends them.
 */
export function checkAction(value: unknown, position: number, role: SecretaryRole = 'user', use: ActionUse = 'propose'): ProposedAction {
  const where = `action ${position}`;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ToolError(`${where} must be an object`);
  const raw = value as Record<string, unknown>;
  const type = typeof raw.type === 'string' ? raw.type.trim() : '';
  const spec = BY_TYPE.get(type);
  const tool = use === 'direct' ? 'do_actions' : 'propose_actions';
  if (!spec || !proposableBy(spec, role)) throw new ToolError(`${where}: there is no action type "${type}"; ${tool} lists them`);
  if (use === 'propose' && spec.directOnly) {
    throw new ToolError(`${where}: ${type} is made at once with do_actions when the Operator asks; to suggest it yourself, use ${type === 'task.message' ? 'propose_follow_up' : 'propose_interrupt'}`);
  }
  if (use === 'direct' && !spec.direct) {
    throw new ToolError(`${where}: ${type} is never made at once: the Operator confirms it on a card. Propose it with propose_actions`);
  }
  const allowed = new Set([...spec.required, ...(spec.optional ?? [])]);
  const action: ProposedAction = { type };
  for (const [name, field] of Object.entries(raw)) {
    if (name === 'type' || field === undefined || field === null || field === '') continue;
    if (!allowed.has(name)) throw new ToolError(`${where} (${type}): ${name} does not belong to this type`);
    action[name] = checkField(name, field, `${where} (${type})`);
  }
  for (const name of spec.required) {
    if (action[name] === undefined) throw new ToolError(`${where} (${type}): ${name} is required`);
  }
  if (CHANGES_SOMETHING.has(type) && !(spec.optional ?? []).some((name) => action[name] !== undefined)) {
    throw new ToolError(`${where} (${type}): say what changes`);
  }
  if (use === 'direct' && !isDirect(action)) {
    throw new ToolError(`${where} (${type}): a permission Mode is the Operator's to confirm; propose that change with propose_actions`);
  }
  return action;
}

function checkField(name: string, value: unknown, where: string): Json {
  const spec = ACTION_FIELDS[name]!;
  switch (spec.kind) {
    case 'string':
    case 'text': {
      if (typeof value !== 'string') throw new ToolError(`${where}: ${name} must be text`);
      const text = spec.kind === 'string' ? value.trim() : value;
      if (!text.trim()) throw new ToolError(`${where}: ${name} is empty`);
      if (spec.max !== undefined && text.length > spec.max) throw new ToolError(`${where}: ${name} is longer than ${spec.max} characters`);
      // eslint-disable-next-line no-control-regex -- Names, ids and paths carry no control characters.
      if (spec.kind === 'string' && /[\u0000-\u001f\u007f]/.test(text)) throw new ToolError(`${where}: ${name} holds a control character`);
      if (spec.enum && !spec.enum.includes(text)) throw new ToolError(`${where}: ${name} must be one of ${spec.enum.join(', ')}`);
      return text;
    }
    case 'boolean':
      if (typeof value !== 'boolean') throw new ToolError(`${where}: ${name} must be true or false`);
      return value;
    case 'integer':
      if (!Number.isSafeInteger(value) || (value as number) < 1) throw new ToolError(`${where}: ${name} must be a whole number from 1`);
      return value as number;
    case 'object': {
      if (typeof value !== 'object' || Array.isArray(value)) throw new ToolError(`${where}: ${name} must be an object of field names`);
      const out: { [key: string]: Json } = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (typeof item !== 'string' && typeof item !== 'boolean' && typeof item !== 'number') throw new ToolError(`${where}: ${name}.${key} must be text, a number or true/false`);
        out[key] = item;
      }
      return out;
    }
  }
}
