import { finishesLater, isDirect, isPageOnly, ToolError } from '@boss/assistant';
import type { DirectProposal, Json, ProposedAction, SecretaryRole } from '@boss/assistant';
import { describeError } from '@boss/protocol';
import { finalStatus, runAction } from './assistant-actions.js';
import type { ActionResult, ActionsOutcome } from './assistant-actions.js';
import { CardError } from './assistant-cards.js';
import type { CardDeps } from './assistant-cards.js';
import { checkActions } from './assistant-proposals.js';
import type { CardAction } from './assistant-proposals.js';
import { knowledgeScope } from './knowledge.js';
import type { AssistantCardRow, HubStore } from './store.js';

/**
 * The changes the Secretary makes at once (ADR-0039): what the Operator's own words ask
 * for, of the changes the page makes in one tap. This is the only way from the model to
 * a change, and it reaches only the types the catalog marks `direct`; everything else
 * still waits on a card the Operator confirms (ADR-0036).
 *
 * Each call is kept as a record in the window, numbered with the cards: the changes, the
 * Operator's words it quoted, and what each change did. The changes run one after
 * another, each on its own, so one that fails stops none of the others, and each runs
 * through the page's own route as the Operator's account (`runAction`).
 */

export type DirectDeps = CardDeps;

/** How long one call's changes may take before the rest are left unrun; well inside the tool's own limit. */
export const DIRECT_DEADLINE_MS = 120_000;
/** How far back the Operator's words may be quoted from: as far back as the model is sent the conversation. */
export const ASKED_WINDOW_MS = 24 * 60 * 60_000;
/** How many of the newest entries are searched for those words. */
const ASKED_ENTRIES = 600;

export interface DirectContext {
  role: SecretaryRole;
  /** Where the messages the turn answers were written: `page`, `channel`, or both. */
  surfaces: string[];
  signal: AbortSignal;
  /** Tells pages and upstreams of the record, once its changes have run. */
  recorded: (card: AssistantCardRow) => void;
  now?: () => number;
}

export async function doActions(deps: DirectDeps, userId: string, input: DirectProposal, context: DirectContext): Promise<Json> {
  const now = context.now ?? Date.now;
  if (!askedByOperator(deps.store, userId, input.asked, now())) {
    throw new ToolError('asked must copy the Operator\'s own words, from one of their messages, that ask for these changes; ' +
      'when they did not ask for them, propose them with propose_actions instead');
  }
  const fromChat = context.surfaces.some((surface) => surface !== 'page');
  const later = input.actions.filter(finishesLater);
  if (later.length > 1) throw new ToolError('one call makes at most one change whose result arrives later; make the others in calls of their own');
  if (later.length === 1 && !finishesLater(input.actions.at(-1)!)) throw new ToolError(`${later[0]!.type} must come last: its result arrives later`);
  for (const [index, action] of input.actions.entries()) {
    const where = `action ${index + 1} (${action.type})`;
    if (!isDirect(action)) throw new ToolError(`${where}: the Operator confirms this on a card; propose it with propose_actions`);
    // A channel saved or restarted from a chat could be the very chat being answered.
    if (fromChat && isPageOnly(action)) throw new ToolError(`${where}: asked from the chat, this is confirmed on the page; propose it with propose_actions`);
    if (action.type === 'knowledge.init' && await editedKnowledge(deps, userId, action)) {
      throw new ToolError(`${where}: it would replace knowledge the Operator edited; propose it with propose_actions`);
    }
  }
  const { actions, notes } = await checkActions({
    store: deps.store, registry: deps.registry, state: deps.state, get: (accountId, path) => deps.call(accountId, { method: 'GET', path }),
  }, userId, input.actions, context.role);
  if (context.signal.aborted) throw new ToolError('nothing was done: the turn was stopped or the call ran out of time');

  const surface: 'page' | 'channel' = fromChat ? 'channel' : 'page';
  const results: ActionResult[] = actions.map((action) => ({ type: action.type, status: 'pending' }));
  const outcome = (status: ActionsOutcome['status']): ActionsOutcome => ({ status, surface, actions: results });
  const card = deps.store.addDirectAssistantCard(userId, {
    body: { summary: input.summary, request: input.asked, actions, direct: true },
    outcome: outcome('running'),
  });
  const deadline = now() + DIRECT_DEADLINE_MS;
  for (const [index, action] of actions.entries()) {
    if (context.signal.aborted || now() > deadline) {
      results[index] = context.signal.aborted
        ? { type: action.type, status: 'skipped', code: 'stopped', text: 'not made: the turn was stopped' }
        : { type: action.type, status: 'skipped', code: 'out_of_time', text: 'not made: the others took too long; ask again for this one' };
      continue;
    }
    try {
      results[index] = (await runAction(deps, userId, card, action, index, { decidedBy: 'secretary', submission: null, surface })).result;
    } catch (error) {
      results[index] = error instanceof CardError
        ? { type: action.type, status: 'failed', code: error.code, text: error.message }
        : { type: action.type, status: 'failed', code: 'internal', text: describeError(error).slice(0, 500) };
      if (!(error instanceof CardError)) deps.logger.warn('a change the Secretary made failed', { record: card.number, action: action.type, error: describeError(error) });
    }
    deps.store.progressAssistantCard(userId, card.id, outcome('running'));
  }
  const running = results.some((result) => result.status === 'running');
  if (running) {
    // The change that finishes later is watched; the Secretary hears when it does.
    deps.watch?.();
  } else {
    deps.store.settleAssistantCard(userId, card.id, outcome(finalStatus(results)), null);
  }
  context.recorded(deps.store.assistantCard(userId, card.id) ?? card);
  return {
    record: card.number,
    results: actions.map((action, index) => resultView(action, results[index]!)),
    ...(running ? { later: 'the last change is still under way; you will hear when it finishes' } : {}),
    ...(notes.length ? { notes } : {}),
  };
}

/**
 * Whether these are words the Operator wrote in the conversation the model is sent:
 * compared without spacing, punctuation or case, so a quote need not match those.
 */
export function askedByOperator(store: HubStore, userId: string, asked: string, now: number): boolean {
  const quote = plain(asked);
  if (quote.length < 2) return false;
  const since = now - ASKED_WINDOW_MS;
  return store.assistantEntries(userId, { limit: ASKED_ENTRIES })
    .some((row) => row.kind === 'operator' && row.at >= since && plain(String((JSON.parse(row.body) as { text?: unknown }).text ?? '')).includes(quote));
}

function plain(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** Whether initializing would replace knowledge the Operator edited: the page asks them to confirm that. */
async function editedKnowledge(deps: DirectDeps, userId: string, action: ProposedAction): Promise<boolean> {
  const node = String(action.node);
  if (deps.store.node(node)?.owner_id !== userId) return false;
  const project = (await deps.registry.projects(node)).projects.find((known) => known.name === action.project);
  if (!project) return false;
  return deps.store.knowledge(userId, knowledgeScope(node, project).scope)?.edited_at != null;
}

/** What one change did, as the model reads it: what it touched and how it went. */
function resultView(action: CardAction, result: ActionResult): Json {
  const target: Record<string, Json> = {};
  for (const name of ['node', 'session_id', 'project', 'folder', 'name', 'todo_id', 'step', 'kind', 'category', 'terminal_id', 'username']) {
    const value = action[name];
    if (typeof value === 'string' || typeof value === 'number') target[name] = value;
  }
  return {
    type: action.type, ...target, status: result.status,
    ...(result.text ? { text: result.text.slice(0, 300) } : {}),
    ...(result.key ? { key: result.key } : {}),
    ...(result.result ? { result: result.result } : {}),
  };
}
