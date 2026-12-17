import { createHash } from 'node:crypto';
import { command, describeError } from '@boss/protocol';
import type { Logger, SessionOptions } from '@boss/protocol';
import type { AssistantHost } from './assistant-host.js';
import { NodeOfflineError, QueryTimeoutError } from './registry.js';
import type { NodeRegistry } from './registry.js';
import { startSession, submitText } from './session-start.js';
import type { HubState } from './state.js';
import { HubStoreError } from './store.js';
import type { AssistantCardRow, HubStore, NewTodoStep, StepOptions, TodoStepRow } from './store.js';
import type { InternalAnswer, InternalCall } from './api-internal.js';
import { checkConfirmable, confirmActionsCard } from './assistant-actions.js';
import { confirmAnswerCard } from './assistant-answers.js';
import { confirmCommandCard } from './assistant-commands.js';
import { AttachmentUploadError, storeAttachment } from './attachments.js';
import type { AssistantFiles } from './assistant-files.js';

/**
 * What the Operator does with an Assistant card (ADR-0032). These are the only paths
 * from a card to a Node, and each is the Operator's own act from their own route: the
 * model can open cards but reach none of this.
 */

export interface CardDeps {
  store: HubStore;
  registry: NodeRegistry;
  state: HubState;
  assistant: AssistantHost;
  logger: Logger;
  createWaitMs: number;
  todoChanged: (userId: string, todoId: string) => void;
  /** The Client API as one account (ADR-0036): what a card of changes runs through. */
  call: (accountId: string, call: InternalCall) => Promise<InternalAnswer>;
  /** Tells the watcher a card is now waiting on a change that finishes later. */
  watch?: () => void;
  /** Files the Operator sent their Secretary, handed to a Leader with a step or a follow-up (ADR-0038). */
  files?: AssistantFiles;
}

export class CardError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

export type StepStatus =
  | { position: number; step_id: string; status: 'started' | 'pending'; session_id: string }
  | { position: number; step_id: string; status: 'failed'; code: string; text: string; key?: string; params?: Record<string, string | number> };

export interface StartOutcome {
  todo_id: string;
  steps: StepStatus[];
  /** Set when this answers a Start of the same card still under way. */
  starting?: true;
}

/** Steps being retried now, so two devices' Retries cannot both send. */
const retrying = new Set<string>();

/** A step's Session id, fixed by its card, and the command its current attempt sends. */
export function stepIds(step: Pick<TodoStepRow, 'node' | 'session_key' | 'attempt'>): { sessionId: string; commandId: string } {
  const base = createHash('sha256').update(`${step.node}\0create\0${step.session_key}`).digest('hex');
  return {
    sessionId: `s_${base.slice(0, 24)}`,
    commandId: step.attempt > 0 ? createHash('sha256').update(`${base}\0${step.attempt}`).digest('hex') : base,
  };
}

/** One edited step, as the page or the Connector sends it back. */
export interface StepInput {
  node: string;
  project: string;
  agent: string;
  approach: 'plan' | 'direct';
  /** A permission Mode the Operator picked; null for the Project's usual one. */
  mode: string | null;
  prompt: string;
  /** Files the Operator sent their Secretary, by id, for the step's first message (ADR-0038). */
  files?: string[];
  /** The model, reasoning effort and skill the card names, for the step to start with (ADR-0039). */
  options?: StepOptions;
}

/**
 * Start: files the card as a Todo with its steps, then starts every step. A second
 * Start of the same card starts nothing; with the same Idempotency-Key it answers what
 * the first did.
 */
export async function startCard(
  deps: CardDeps,
  userId: string,
  cardId: string,
  input: { title: string; notes: string; steps: StepInput[] },
  submission: string | null,
): Promise<StartOutcome> {
  for (const step of input.steps) {
    // Another User's Node answers as one that does not exist, before anything is filed.
    if (deps.store.node(step.node)?.owner_id !== userId) throw new CardError(404, 'unknown_node', `no Node named "${step.node}"`);
  }
  let filed: ReturnType<HubStore['startAssistantCard']>;
  try {
    filed = deps.store.startAssistantCard(userId, cardId, { title: input.title, notes: input.notes, steps: input.steps.map(newStep), submission });
  } catch (error) {
    if (error instanceof HubStoreError && error.message === 'unknown_card') throw new CardError(404, 'unknown_card', 'no such card');
    if (error instanceof HubStoreError && (error.message === 'todo_limit' || error.message === 'step_limit')) throw new CardError(409, error.message, 'this Todo or your list is full');
    throw error;
  }
  if (!filed.started) return replay(filed.card, submission);

  const { todo, steps } = filed;
  deps.todoChanged(userId, todo.id);
  const statuses = await Promise.all(steps.map((step) => startStep(deps, step)));
  const outcome: StartOutcome = { todo_id: todo.id, steps: statuses };
  deps.store.finishAssistantCard(userId, cardId, outcome);
  deps.todoChanged(userId, todo.id);
  const card = deps.store.assistantCard(userId, cardId)!;
  deps.assistant.record(userId, {
    type: 'card.started', card: card.number, todo_id: todo.id,
    sent: statuses.filter((s) => s.status !== 'failed').length,
    failed: statuses.filter((s) => s.status === 'failed').length,
  });
  return outcome;
}

function replay(card: AssistantCardRow, submission: string | null): StartOutcome {
  if (submission !== null && card.submission === submission && card.state === 'done' && card.outcome) return JSON.parse(card.outcome) as StartOutcome;
  // The same Start asked again while it is still under way, as a page does after a lost answer.
  if (submission !== null && card.submission === submission && card.state === 'starting') return { todo_id: card.todo_id ?? '', steps: [], starting: true };
  throw new CardError(409, 'card_closed', 'this card was already started, replaced or dismissed', { state: card.state, todo_id: card.todo_id });
}

/**
 * A step's model, reasoning effort and skill as a card or its editor sends them back:
 * strings with no control characters, or left out. Undefined when it names none.
 */
export function stepOptions(raw: Record<string, unknown>): StepOptions | undefined {
  const options: StepOptions = {};
  for (const [name, max] of [['model', 200], ['reasoning_effort', 50], ['skill', 8_192]] as const) {
    const value = raw[name];
    if (value === undefined || value === null || value === '') continue;
    // eslint-disable-next-line no-control-regex -- A model, effort or skill id carries no control characters.
    if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new CardError(400, 'bad_request', `"${name}" must be a model, effort or skill the agent offers`);
    }
    options[name] = value.trim();
  }
  return Object.keys(options).length ? options : undefined;
}

function newStep(step: StepInput): NewTodoStep {
  return {
    node: step.node, project: step.project, agent: step.agent, approach: step.approach, mode: step.mode, prompt: step.prompt,
    ...(step.files?.length ? { files: step.files } : {}), ...(step.options && Object.keys(step.options).length ? { options: step.options } : {}),
  };
}

/**
 * Hands files the Operator sent their Secretary to the Leader of the task they are for
 * (ADR-0038), and answers the ids that Leader keeps them under. A file gone from HQ, or
 * one the Leader would not take, refuses the whole message, as a page's upload would.
 */
export async function handFiles(deps: CardDeps, userId: string, node: string, ids: string[]): Promise<string[] | { code: string; text: string; key: string; params?: Record<string, string | number> }> {
  const stored: string[] = [];
  for (const id of ids) {
    const file = await deps.files?.read(userId, id);
    if (!file) return { code: 'file_gone', text: 'a file sent to the Secretary is gone; send it again', key: 'web.assistant.fileGone' };
    try {
      const info = await storeAttachment(deps.registry, node, file.row.name, file.bytes, () => {
        if (deps.store.node(node)?.owner_id !== userId) throw new CardError(404, 'unknown_node', `no Node named "${node}"`);
      });
      stored.push(info.id);
    } catch (error) {
      if (error instanceof AttachmentUploadError) return { code: error.code, text: describeError(error), key: error.key, params: error.params };
      // A Leader that went away, or stopped answering, fails this message and nothing else.
      if (error instanceof NodeOfflineError) return { code: 'node_offline', text: `${node} is offline`, key: 'web.assistant.stepOffline', params: { node } };
      if (error instanceof QueryTimeoutError) return { code: 'node_timeout', text: `${node} did not take the file in time`, key: 'attachments.failed' };
      throw error;
    }
  }
  return stored;
}

/**
 * Starts one filed step, or retries one that did not start. Its Session id never
 * changes. A start the Node definitely refused moves the step to its next attempt, so
 * a Retry is a new command rather than the old answer replayed; one that may have
 * arrived keeps its command, which a durable Node runs once however often it comes.
 */
export async function startStep(deps: CardDeps, step: TodoStepRow): Promise<StepStatus> {
  const base = { position: step.position, step_id: step.id };
  const { sessionId, commandId } = stepIds(step);
  const failed = (code: string, text: string, key?: string, params?: Record<string, string | number>): StepStatus => {
    const error = { code, text, ...(key ? { key } : {}), ...(params ? { params } : {}) };
    deps.store.setTodoStepError(step.id, error);
    if (code === 'rejected' || code === 'internal') deps.store.nextTodoStepAttempt(step.id);
    return { ...base, status: 'failed', ...error };
  };
  if (!deps.registry.isOnline(step.node)) return failed('node_offline', `${step.node} is offline`, 'web.assistant.stepOffline', { node: step.node });
  const files = step.files ? JSON.parse(step.files) as string[] : [];
  let attachments: string[] = [];
  if (files.length) {
    if (!deps.registry.supports(step.node, 'session.attachments')) return failed('unsupported', `${step.node} cannot start a task with files`, 'web.assistant.stepFilesUnsupported', { node: step.node });
    const handed = await handFiles(deps, ownerOf(deps, step), step.node, files);
    if (!Array.isArray(handed)) return failed(handed.code, handed.text, handed.key, handed.params);
    attachments = handed;
  }
  const overrides: SessionOptions = {};
  // What the card named beyond the agent's own defaults, as the page's New task sends it.
  const options = step.options ? JSON.parse(step.options) as StepOptions : {};
  if (options.model) overrides.model = options.model;
  if (options.reasoning_effort) overrides.reasoning_effort = options.reasoning_effort;
  if (options.skill && !deps.registry.supports(step.node, 'agent.skills')) return failed('unsupported', `${step.node} cannot start with a skill until it is updated`, 'skills.unsupported');
  let mode = step.mode;
  if (step.approach === 'plan') {
    if (step.agent === 'codex') {
      if (!deps.registry.supports(step.node, 'session.options')) return failed('unsupported', `${step.node} cannot start Codex in plan mode`, 'web.assistant.stepPlanUnsupported', { node: step.node });
      overrides.work_mode = 'plan';
    } else {
      mode = 'plan';
    }
  }
  try {
    const result = await startSession(deps.registry, deps.createWaitMs, {
      node: step.node, project: step.project, prompt: step.prompt, agent: step.agent, mode, overrides, commandId, sessionId,
      ...(attachments.length ? { attachments } : {}), ...(options.skill ? { skill: { id: options.skill } } : {}),
    });
    if (result.status === 'rejected') return failed('rejected', result.text, result.key, result.params);
    deps.store.setTodoStepError(step.id, null);
    deps.store.linkTodoStep(step, sessionId);
    return { ...base, status: result.status, session_id: sessionId };
  } catch (error) {
    if (error instanceof NodeOfflineError) return failed('node_offline', `${step.node} is offline`, 'web.assistant.stepOffline', { node: step.node });
    deps.logger.warn('a card step did not start', { node: step.node, error: describeError(error) });
    return failed('internal', describeError(error));
  }
}

export async function retryStep(deps: CardDeps, userId: string, todoId: string, stepId: string): Promise<StepStatus> {
  const step = deps.store.todoStep(userId, todoId, stepId);
  if (!step) throw new CardError(404, 'unknown_step', 'no such step');
  if (deps.store.node(step.node)?.owner_id !== userId) throw new CardError(404, 'unknown_node', `no Node named "${step.node}"`);
  if (step.session_id) throw new CardError(409, 'step_started', 'this step already started a task', { session_id: step.session_id });
  if (retrying.has(step.id) || (step.card_id && deps.store.assistantCard(userId, step.card_id)?.state === 'starting')) {
    throw new CardError(409, 'step_starting', 'this step is starting already');
  }
  retrying.add(step.id);
  try {
    // A start that did arrive, before a restart or a lost answer, made the Session: link it, and send nothing again.
    const { sessionId } = stepIds(step);
    let status: StepStatus;
    if (deps.registry.ownsState(step.node, userId) && deps.state.session(step.node, sessionId)) {
      deps.store.setTodoStepError(step.id, null);
      deps.store.linkTodoStep(step, sessionId);
      status = { position: step.position, step_id: step.id, status: 'started', session_id: sessionId };
    } else {
      status = await startStep(deps, step);
    }
    deps.todoChanged(userId, todoId);
    return status;
  } finally {
    retrying.delete(step.id);
  }
}

export function dismissCard(deps: CardDeps, userId: string, cardId: string): void {
  const card = deps.store.assistantCard(userId, cardId);
  if (!card) throw new CardError(404, 'unknown_card', 'no such card');
  if (!deps.store.closeAssistantCard(userId, cardId, 'dismissed', null, null)) {
    throw new CardError(409, 'card_closed', 'this card was already started, replaced or dismissed', { state: card.state });
  }
  deps.assistant.record(userId, { type: 'card.dismissed', card: card.number });
}

export interface ConfirmOptions {
  /** Where the Operator confirmed it: the page, or an upstream chat. */
  surface?: 'page' | 'channel';
  /** Secret channel fields typed on the page, by the action's index; never stored. */
  secrets?: Record<string, Record<string, string>>;
}

/**
 * Confirm: a follow-up, interrupt or end card sends its one command to one of the
 * User's tasks; a card of changes runs them (`assistant-actions.ts`). Either way the
 * Secretary hears what it did and answers on its own (ADR-0036).
 */
export async function confirmCard(
  deps: CardDeps, userId: string, cardId: string, decidedBy: string, submission: string | null, options: ConfirmOptions = {},
): Promise<Record<string, unknown>> {
  const surface = options.surface ?? 'page';
  const card = deps.store.assistantCard(userId, cardId);
  if (!card || card.kind === 'steps') throw new CardError(404, 'unknown_card', 'no such card');
  if (card.state !== 'open') {
    // A secret shown once is not shown again: a replay answers without it.
    if (submission !== null && card.submission === submission && card.outcome) return JSON.parse(card.outcome) as Record<string, unknown>;
    throw new CardError(409, 'card_closed', 'this card was already confirmed, replaced or dismissed', { state: card.state });
  }
  if (card.kind === 'actions') {
    checkConfirmable(deps, userId, card, surface);
    const answer = await confirmActionsCard(deps, userId, card, { decidedBy, submission, surface, ...(options.secrets ? { secrets: options.secrets } : {}) });
    return { ...answer.outcome, ...(answer.secret ? { secret: answer.secret } : {}) };
  }
  if (card.kind === 'answer') return { ...await confirmAnswerCard(deps, userId, card, { submission, surface }) };
  if (card.kind === 'command') return { ...confirmCommandCard(deps, userId, card, { submission, surface }) };
  const body = JSON.parse(card.body) as { node: string; session_id: string; text?: string; files?: string[] };
  if (deps.store.node(body.node)?.owner_id !== userId) throw new CardError(404, 'unknown_node', `no Node named "${body.node}"`);
  // Taken first, so two taps send one command.
  if (!deps.store.closeAssistantCard(userId, cardId, 'done', { status: 'sending' }, submission)) {
    throw new CardError(409, 'card_closed', 'this card was already confirmed, replaced or dismissed');
  }
  let outcome: Record<string, unknown>;
  try {
    if (card.kind === 'follow_up') {
      const commandId = createHash('sha256').update(`${body.node}\0${body.session_id}/prompt\0${card.id}`).digest('hex');
      let attachments: string[] | undefined;
      let refused: { code: string; text: string; key: string; params?: Record<string, string | number> } | null = null;
      if (body.files?.length) {
        if (!deps.registry.supports(body.node, 'prompt.attachments')) refused = { code: 'unsupported', text: `${body.node} takes no files`, key: 'attachments.unsupported' };
        else {
          const handed = await handFiles(deps, userId, body.node, body.files);
          if (Array.isArray(handed)) attachments = handed;
          else refused = handed;
        }
      }
      if (refused) {
        outcome = { status: 'failed', text: refused.text, key: refused.key, params: refused.params ?? null };
      } else {
        const result = await submitText(deps.registry, deps.createWaitMs, { node: body.node, sessionId: body.session_id, text: body.text ?? '', overrides: {}, changing: false, commandId, ...(attachments ? { attachments } : {}) });
        outcome = result.status === 'rejected' ? { status: 'failed', text: result.text, key: result.key ?? null, params: result.params ?? null } : { status: result.status };
      }
    } else {
      deps.registry.send(body.node, card.kind === 'interrupt'
        ? command({ type: 'turn.interrupt', session_id: body.session_id, decided_by: decidedBy })
        : command({ type: 'session.kill', session_id: body.session_id }));
      outcome = { status: 'sent' };
    }
  } catch (error) {
    outcome = error instanceof NodeOfflineError
      ? { status: 'failed', text: `${body.node} is offline`, key: 'web.assistant.stepOffline', params: { node: body.node } }
      : { status: 'failed', text: describeError(error) };
  }
  deps.store.finishAssistantCard(userId, cardId, outcome);
  deps.assistant.record(userId, { type: 'card.confirmed', card: card.number, kind: card.kind, ok: outcome.status !== 'failed' }, { wake: true, surface, key: `card:${card.id}:confirmed` });
  return outcome;
}

/**
 * Cards a Hub stopped while starting. Their Todo and steps are filed; a step that has no
 * Session yet says so and can be retried, and its retry reaches the same Session id.
 */
export function recoverCards(deps: CardDeps): void {
  for (const card of deps.store.unfinishedAssistantCards()) {
    const steps = card.todo_id ? deps.store.todoSteps(card.owner_id, card.todo_id).filter((s) => s.card_id === card.id) : [];
    const statuses: StepStatus[] = steps.map((step) => {
      if (step.session_id) return { position: step.position, step_id: step.id, status: 'pending', session_id: step.session_id };
      // A durable Node's start was queued before the restart, and the Node gets it when it reconnects.
      const { sessionId, commandId } = stepIds(step);
      if (deps.store.hasCommand(commandId)) {
        deps.store.linkTodoStep(step, sessionId);
        return { position: step.position, step_id: step.id, status: 'pending', session_id: sessionId };
      }
      const error = { code: 'interrupted', text: 'the Hub restarted before this step started', key: 'web.assistant.stepInterrupted' };
      deps.store.setTodoStepError(step.id, error);
      return { position: step.position, step_id: step.id, status: 'failed', ...error };
    });
    deps.store.finishAssistantCard(card.owner_id, card.id, { todo_id: card.todo_id, steps: statuses });
  }
}

/** The User whose Todo a step belongs to: a step's files are that User's. */
function ownerOf(deps: CardDeps, step: TodoStepRow): string {
  return deps.store.todoOwner(step.todo_id) ?? '';
}
