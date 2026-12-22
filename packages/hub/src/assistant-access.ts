import type { AssistantAccess, AssistantActionResult, AssistantUpdate, Logger } from '@boss/protocol';
import { CardError, confirmCard, dismissCard, startCard, stepOptions } from './assistant-cards.js';
import type { CardDeps } from './assistant-cards.js';
import type { AssistantHost } from './assistant-host.js';
import type { NodeRegistry } from './registry.js';
import type { HubState } from './state.js';
import type { HubStore } from './store.js';
import type { InternalAnswer, InternalCall } from './api-internal.js';
import type { AssistantFiles } from './assistant-files.js';

/**
 * One User's Assistant, as an upstream hosted on the Hub reaches it (ADR-0032). It
 * shares the window the page shows. What is said here is answered here: an upstream
 * hears the replies, cards and failures of the turns that answer its own messages,
 * and every later change to any card, so a card it showed can be brought up to date.
 *
 * Start, Confirm and Dismiss are the Operator's taps, passed on as their own acts, as
 * the page's buttons are.
 */

export interface AssistantAccessDeps {
  store: HubStore;
  registry: NodeRegistry;
  state: HubState;
  assistant: AssistantHost;
  logger: Logger;
  createWaitMs: number;
  todoChanged: (userId: string, todoId: string) => void;
  /** The Client API as one account (ADR-0036): what a card of changes runs through. */
  call: (accountId: string, call: InternalCall) => Promise<InternalAnswer>;
  /** Tells the watcher a card waits on a change that finishes later. */
  watch?: () => void;
  /** Files the Operator sent their Secretary, handed on with a step or a follow-up (ADR-0038). */
  files?: AssistantFiles;
}

/** The surface an upstream's words are stored under. */
const CHANNEL = 'channel';

export function assistantAccess(deps: AssistantAccessDeps, userId: string, decidedBy: string): AssistantAccess {
  const cards: CardDeps = {
    store: deps.store, registry: deps.registry, state: deps.state, assistant: deps.assistant,
    logger: deps.logger, createWaitMs: deps.createWaitMs, todoChanged: deps.todoChanged, call: deps.call,
    ...(deps.watch ? { watch: deps.watch } : {}), ...(deps.files ? { files: deps.files } : {}),
  };
  const act = async (work: () => Promise<unknown>): Promise<AssistantActionResult> => {
    try {
      await work();
      return { ok: true };
    } catch (error) {
      if (error instanceof CardError) return { ok: false, code: error.code };
      deps.logger.warn('an Assistant card action failed', { error: String(error) });
      return { ok: false, code: 'internal' };
    }
  };
  return {
    available: () => deps.assistant.available(userId),
    say(text) {
      deps.assistant.say(userId, { text: text.slice(0, 16_000), surface: CHANNEL, submission: null });
    },
    start: (cardId) => act(async () => {
      const card = deps.store.assistantCard(userId, cardId);
      if (!card || card.kind !== 'steps') throw new CardError(404, 'unknown_card', 'no such card');
      // A tap starts the card exactly as the Assistant proposed it: no permission Mode is chosen here.
      const body = JSON.parse(card.body) as { summary?: string; request?: string; steps?: Array<{ node: string; project: string; agent: string; approach: 'plan' | 'direct'; prompt: string; files?: string[] } & Record<string, unknown>> };
      await startCard(cards, userId, cardId, {
        title: (body.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || `#${card.number}`,
        notes: (body.request ?? '').slice(0, 4_000),
        // The model, effort and skill the Secretary named go as it named them.
        steps: (body.steps ?? []).map((step) => {
          const options = stepOptions(step);
          return { node: step.node, project: step.project, agent: step.agent, approach: step.approach, prompt: step.prompt, mode: null, ...(step.files?.length ? { files: step.files } : {}), ...(options ? { options } : {}) };
        }),
      }, null);
    }),
    confirm: (cardId) => act(() => confirmCard(cards, userId, cardId, decidedBy, null, { surface: CHANNEL })),
    dismiss: (cardId) => act(async () => dismissCard(cards, userId, cardId)),
    card(number) {
      const card = deps.store.assistantCardByNumber(userId, number);
      return card ? deps.assistant.summary(userId, card) : null;
    },
    subscribe(listener) {
      return deps.assistant.subscribe(userId, (update) => {
        const { surfaces, ...rest } = update;
        // A card's later changes reach every upstream; what a turn said reaches the one that asked.
        if (rest.type === 'card' && !rest.created) return listener(rest as AssistantUpdate);
        if (surfaces.includes(CHANNEL)) listener(rest as AssistantUpdate);
      });
    },
  };
}
