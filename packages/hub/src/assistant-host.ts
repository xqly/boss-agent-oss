import { randomBytes } from 'node:crypto';
import { describeError } from '@boss/protocol';
import type { BuildInfo, Logger } from '@boss/protocol';
import {
  ADMIN_PERSONA, buildRequest, deepseekClient, isDanger, isPageOnly, MAX_ROUNDS, ModelError, PERSONA, redact, runsConcurrently, runTool, runTurn, toolsFor, ToolError, toolTimeout, wordsOf,
} from '@boss/assistant';
import type { AnswerProposal, CommandProposal, DirectProposal, SecretaryRole } from '@boss/assistant';
import { isUnattendedMode } from '@boss/protocol';
import type { ActionsProposal, AssistantPorts, CardSink, ContentBlock, Entry, Json, ModelClient, StepsProposal, TaskProposal, Usage } from '@boss/assistant';
import type { AssistantCardSummary, AssistantUpdate } from '@boss/protocol';
import { UserFleetView } from './fleet-view.js';
import type { InternalAnswer } from './api-internal.js';
import { actionLabel, checkActions, checkAnswer, unattended } from './assistant-proposals.js';
import { doActions } from './assistant-direct.js';
import type { DirectDeps } from './assistant-direct.js';
import { AdminHqView } from './fleet-admin.js';
import type { AssistantAccounts } from './assistant-account.js';
import type { AssistantFiles } from './assistant-files.js';
import { isSecretPath } from './secret-paths.js';
import type { CardAction } from './assistant-proposals.js';
import type { NodeRegistry } from './registry.js';
import type { HubState } from './state.js';
import { HubStoreError } from './store.js';
import type { AssistantCardRow, AssistantEntryRow, HubStore } from './store.js';

/**
 * Each User's Assistant (ADR-0032): one window that never ends, and at most one turn
 * running in it. A message sent while a turn runs waits and is answered by the next
 * turn, together with any others. Every model reply and tool result is stored as it
 * happens, so Stop or a restart leaves a window the next turn can be built from.
 *
 * The model reads through `UserFleetView` and proposes through the cards below. The
 * changes the page makes in one tap it makes at once when the Operator asks for them,
 * through `assistant-direct.ts` alone (ADR-0039); anything else it sends — a card's
 * steps, a drafted answer, a change the page confirms — waits on the Operator's Start,
 * Send or Confirm (`assistant-cards.ts`), reached only from their own routes.
 *
 * The window is also the Secretary's log. Each stored context, reply and set of tool
 * results carries a `trace` the model never reads: the model and build a turn ran on,
 * each request's round, time, stop reason, usage and the history it carried, each
 * tool's time and outcome. A turn's id is shown under the Operator's messages, and
 * `boss hq secretary-log <id>` prints the turn from these rows (`assistant-log.ts`).
 */

export interface AssistantConfig {
  /**
   * The file HQ's one shared key was kept in before each account had its own (ADR-0049):
   * read once, when HQ first starts with keys of their own, to move it to its only User.
   */
  keyPath: string;
  /** The model an account's Secretary runs on until it picks another. */
  model: string;
  baseUrl: string;
}

export const DEFAULT_ASSISTANT_MODEL = 'deepseek-flash';
export const DEFAULT_ASSISTANT_BASE_URL = 'https://api.deepseek.com/anthropic';
/** The longest message the Operator can send, and a reply's token ceiling. */
export const MAX_ASSISTANT_MESSAGE = 16_000;
const MAX_TOKENS = 8_192;
/** A request's history budget, in characters of JSON: far inside the model's window. */
const HISTORY_BUDGET = 120_000;
/** How many stored entries a request is built from, before the budget cuts. */
const WINDOW_ENTRIES = 600;
/**
 * How far back a request carries the conversation, past its newest `KEEP_TURNS` turns
 * (ADR-0039): older turns teach by example, so what is needed from them is read again.
 */
const HISTORY_MS = 24 * 60 * 60_000;
const KEEP_TURNS = 3;
/** Entries a page reads at once. */
const PAGE_ENTRIES = 80;
/** How old an unanswered message may be for a restarted Hub to answer it unasked. */
const RESUME_WINDOW_MS = 15 * 60_000;

/** What a User's open pages are told; the server adds `seq` and `hub_epoch`. */
export type AssistantSignal =
  | { t: 'assistant.changed'; received_at: number }
  | { t: 'assistant.delta'; turn: string; text: string }
  | { t: 'assistant.activity'; turn: string; tool: string | null };

export interface AssistantHostDeps {
  store: HubStore;
  registry: NodeRegistry;
  state: HubState;
  logger: Logger;
  config: AssistantConfig | null;
  /** Sends a frame to one User's open streams. */
  publish: (userId: string, signal: AssistantSignal) => void;
  /** The Client API's reads, as one User (ADR-0036): what the model's reads beyond the lists go through. */
  get?: (userId: string, path: string) => Promise<InternalAnswer>;
  /** Files the Operator sends their Secretary (ADR-0038). */
  files?: AssistantFiles;
  /** What the changes the Secretary makes at once run through (ADR-0039); without it, it makes none. */
  direct?: () => DirectDeps;
  /** The build this HQ runs, stored with each turn so its log names the persona and tools it had. */
  build?: BuildInfo | null;
  /** Each account's own key, model and usage (ADR-0049); without it, no account has a key. */
  accounts?: AssistantAccounts;
  /** Test seam: one model for every account, which then needs no key. Defaults to DeepSeek at `config.baseUrl`, on each account's own key. */
  client?: ModelClient;
  /** Test seam: what the DeepSeek client sends its requests through. */
  fetch?: typeof fetch;
}

interface Running {
  turn: string;
  since: number;
  controller: AbortController;
  draft: string;
  tool: string | null;
  /** Where the messages this turn answers were written, so its answer goes back there. */
  surfaces: string[];
  /** The turn's last words, sent to an upstream that asked once the turn ends. */
  reply: string | null;
  /** Whether the latest model reply had words of its own. */
  lastWords: boolean;
  /** When the turn now running began, and the request it is on: for the log. */
  began: number;
  round: number;
  asked: number;
  sent: SentTrace | null;
  tokens: { input: number; cached: number; output: number };
  /** The model the turn now running is on, picked when it began. */
  model: string;
}

/** What one request carried: how many turns, from which, as how many messages and characters of JSON. */
export interface SentTrace {
  turns: number;
  from: string | null;
  messages: number;
  chars: number;
}

/** Stored with each model reply for the log; the model is sent only its content. */
export interface ModelTrace {
  round: number;
  ms: number;
  stop_reason: string | null;
  usage: Usage;
  sent: SentTrace | null;
  /** The API's id for the reply and the model it says answered. */
  id?: string;
  model?: string;
}

/** Stored with a turn's context block for the log. */
export interface TurnTrace {
  model: string;
  build: BuildInfo | null;
}

/** An update for a User's upstreams, with where the turn it answers was asked. */
export type HostUpdate = AssistantUpdate & { surfaces: string[] };

/** An event as stored: what the Operator did with a card, or what a turn came to. */
export type AssistantEvent =
  | { type: 'card.started'; card: number; todo_id: string; sent: number; failed: number }
  | { type: 'card.dismissed'; card: number }
  /** For a card of changes, `results` says what each did, and `running` that the last finishes later. */
  | { type: 'card.confirmed'; card: number; kind: string; ok: boolean; running?: boolean; results?: ActionSummary[]; direct?: true }
  /** A card of changes whose last one finished after the confirmation answered; `direct` for a record of changes made at once. */
  | { type: 'card.settled'; card: number; kind: string; ok: boolean; results: ActionSummary[]; direct?: true }
  /** `kind` is the model error's (`http`, `stream`, `network`, `timeout`) or `hub`; `ms` is how long the failed request took. */
  | { type: 'failed'; error: string; key: string; kind?: string; status?: number; round?: number; ms?: number }
  | { type: 'stopped'; round?: number };

/** One change's result as an event carries it: type, status, a catalog key, short words and what it made. */
export type ActionSummary = { [key: string]: Json };

export interface AssistantEntryView {
  seq: number;
  kind: 'operator' | 'reply' | 'event';
  at: number;
  text?: string;
  surface?: string | null;
  answered?: boolean;
  /** The turn that answered an Operator's message: the id the log is found by. */
  turn?: string | null;
  todo_id?: string;
  event?: AssistantEvent;
  /** Files sent with an Operator's message (ADR-0038). */
  files?: Array<{ id: string; name: string; size: number; image: boolean }>;
}

export class AssistantHost {
  private readonly running = new Map<string, Running>();
  private readonly listeners = new Map<string, Set<(update: HostUpdate) => void>>();
  private readonly timeZones = new Map<string, string>();
  /** Each account's DeepSeek client, which reads that account's key for every request. */
  private readonly clients = new Map<string, ModelClient>();
  private closed = false;

  constructor(private readonly deps: AssistantHostDeps) {}

  /** Whether an account's Secretary can run: HQ runs Secretaries, and the account has its key (ADR-0049). */
  available(userId: string): boolean {
    if (!this.deps.config) return false;
    if (this.deps.client) return true;
    return this.deps.accounts?.has(userId) ?? false;
  }

  /** The account's own DeepSeek client; a key gone since a turn began fails its next request as `key`. */
  private clientFor(userId: string): ModelClient {
    if (this.deps.client) return this.deps.client;
    let client = this.clients.get(userId);
    if (!client) {
      client = deepseekClient({
        baseUrl: this.deps.config!.baseUrl,
        key: () => {
          const key = this.deps.accounts?.key(userId);
          if (!key) throw new Error('this account has no Secretary key');
          return key;
        },
        ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      });
      this.clients.set(userId, client);
    }
    return client;
  }

  /** The model an account's next turn runs on: the one it picked, while its key may use it, or HQ's default. */
  modelFor(userId: string): string | null {
    if (!this.deps.config) return null;
    return this.deps.accounts?.modelFor(userId) ?? this.deps.config.model;
  }

  /** What a page shows: the newest entries (or those before `before`), cards, and the turn running now. */
  view(userId: string, options: { before?: number } = {}): Record<string, unknown> {
    const rows = this.deps.store.assistantEntries(userId, { limit: PAGE_ENTRIES, ...(options.before ? { before: options.before } : {}) });
    const entries = rows.map(entryView).filter((e): e is AssistantEntryView => e !== null);
    const oldest = rows[0]?.at ?? Date.now();
    const cards = options.before ? [] : this.deps.store.assistantCards(userId, { since: oldest })
      .map((card) => cardForPage(card, card.todo_id ? this.deps.store.todo(userId, card.todo_id)?.title ?? null : null));
    const run = this.running.get(userId);
    return {
      available: this.available(userId),
      // What the page asks for when it cannot run: nothing when HQ runs no Secretaries, a key when only that is missing.
      setup: !this.deps.config ? 'off' : this.available(userId) ? null : 'key',
      model: this.modelFor(userId),
      entries,
      more: rows.length === PAGE_ENTRIES && (rows[0]?.seq ?? 1) > 1,
      cards,
      running: run ? { turn: run.turn, since: run.since, draft: run.draft, tool: run.tool } : null,
      now: Date.now(),
    };
  }

  /**
   * The Operator says something. It is stored at once, so every surface shows it, and
   * answered by the turn running now's successor, or by a new turn if none runs.
   */
  say(userId: string, input: { text: string; surface: 'page' | 'channel'; submission: string | null; timeZone?: string | null; todoId?: string | null; files?: string[] }): { seq: number; created: boolean } {
    if (!this.available(userId)) throw new AssistantUnavailableError();
    if (input.timeZone) this.timeZones.set(userId, input.timeZone);
    // A message names the files sent with it (ADR-0038); one that is not this User's, or is gone, is left out.
    const files = (input.files ?? []).map((id) => this.deps.store.assistantFile(userId, id)).filter((row) => row !== null)
      .map((row) => ({ id: row.id, name: row.name, size: row.size, mime: row.mime, image: row.image === 1 }));
    const { entry, created } = this.deps.store.addAssistantEntry(userId, {
      // A secret pasted into a message is masked before it is kept or sent (ADR-0049), as what the Secretary reads is.
      kind: 'operator', turn: null, body: { text: redact(input.text), ...(input.todoId ? { todo_id: input.todoId } : {}), ...(files.length ? { files } : {}) }, surface: input.surface, submission: input.submission,
    });
    if (created) {
      this.changed(userId);
      this.schedule(userId);
    }
    return { seq: entry.seq, created };
  }

  /**
   * Records what the Operator did with a card, for the window and for the model's next
   * turn. One that wakes the Secretary starts that turn now, answering at `surface`; a
   * `key` stores it once however often it is recorded.
   */
  record(userId: string, event: AssistantEvent, options: { wake?: boolean; surface?: string | null; key?: string | null } = {}): void {
    const { created } = this.deps.store.addAssistantEntry(userId, {
      kind: 'event', turn: null, body: event, surface: options.surface ?? null, submission: options.key ?? null, wake: options.wake === true,
    });
    if (created) this.noticed(userId, event, options.wake === true);
  }

  /** An event is stored: pages and upstreams hear of its card, and one that wakes the Secretary starts a turn. */
  noticed(userId: string, event: AssistantEvent, wake: boolean): void {
    this.changed(userId);
    if ('card' in event) {
      const card = this.deps.store.assistantCardByNumber(userId, event.card);
      if (card) this.emit(userId, { type: 'card', card: this.summary(userId, card), created: false }, []);
    }
    if (wake && this.available(userId)) this.schedule(userId);
  }

  /** A card changed outside a turn, as a drafted answer closed by an answer given elsewhere: pages and upstreams redraw it. */
  cardChanged(userId: string, cardId: string): void {
    this.changed(userId);
    const card = this.deps.store.assistantCard(userId, cardId);
    if (card) this.emit(userId, { type: 'card', card: this.summary(userId, card), created: false }, []);
  }

  /** Tells a User's upstreams of replies and cards; see `assistant-access.ts` for which reach which. */
  subscribe(userId: string, listener: (update: HostUpdate) => void): () => void {
    let set = this.listeners.get(userId);
    if (!set) {
      set = new Set();
      this.listeners.set(userId, set);
    }
    set.add(listener);
    return () => { set.delete(listener); };
  }

  /** A card as an upstream shows it. */
  summary(userId: string, card: AssistantCardRow): AssistantCardSummary {
    const body = JSON.parse(card.body) as {
      summary?: string; steps?: AssistantCardSummary['steps']; node?: string; session_id?: string; title?: string | null; text?: string;
      actions?: CardAction[]; direct?: boolean; request?: string;
      waiting?: { kind: 'approval' | 'question' | 'form' | 'plan'; tool?: string }; answer?: { choice: string; reason?: string; answers?: string[][] }; why?: string;
      folder?: string; command?: string;
    };
    const outcome = card.outcome ? JSON.parse(card.outcome) as { steps?: Array<{ status: string }>; status?: string; actions?: Array<{ status: string; key?: string; code?: string }> } : null;
    const replacement = card.superseded_by ? this.deps.store.assistantCard(userId, card.superseded_by) : null;
    const actions = card.kind === 'actions' ? body.actions ?? [] : [];
    return {
      id: card.id,
      number: card.number,
      kind: card.kind,
      state: card.state,
      summary: body.summary ?? null,
      steps: card.kind === 'steps' ? body.steps ?? [] : [],
      task: card.kind === 'steps' || card.kind === 'actions' || card.kind === 'command' ? null : { node: body.node ?? '', session_id: body.session_id ?? '', title: body.title ?? null, text: body.text ?? null },
      command: card.kind === 'command' ? {
        node: body.node ?? '', folder: body.folder ?? '', command: body.command ?? '',
        exit_code: (outcome?.actions?.[0] as { result?: { exit_code?: number | null } } | undefined)?.result?.exit_code ?? null,
        timed_out: (outcome?.actions?.[0] as { result?: { timed_out?: boolean } } | undefined)?.result?.timed_out ?? false,
        output: tail((outcome?.actions?.[0] as { result?: { output?: string } } | undefined)?.result?.output ?? null, 1_200),
        status: (outcome?.actions?.[0]?.status as string | undefined) ?? null,
      } : null,
      answer: card.kind === 'answer' && body.waiting && body.answer ? {
        waiting: body.waiting.kind, choice: body.answer.choice, tool: body.waiting.tool ?? null,
        reason: body.answer.reason ?? null, answers: body.answer.answers ?? null, why: body.why ?? null,
        status: outcome?.actions?.[0]?.code === 'answered_elsewhere' ? 'answered_elsewhere' : outcome?.status ?? null,
      } : null,
      actions: actions.map((action, index) => ({
        ...withoutDetails(actionLabel(action)),
        danger: isDanger(action),
        status: (outcome?.actions?.[index]?.status ?? null) as AssistantCardSummary['actions'][number]['status'],
        error_key: outcome?.actions?.[index]?.status === 'failed' ? outcome.actions[index]!.key ?? null : null,
      })),
      page_only: actions.some(isPageOnly),
      danger: actions.some(isDanger) || card.kind === 'end' || card.kind === 'command',
      replaced_by: replacement?.number ?? null,
      started: card.kind === 'steps' && outcome?.steps
        ? { sent: outcome.steps.filter((step) => step.status !== 'failed').length, failed: outcome.steps.filter((step) => step.status === 'failed').length }
        : null,
      confirmed: card.kind !== 'steps' && card.state === 'done' && outcome?.status && outcome.status !== 'sending' ? { ok: outcome.status !== 'failed' && outcome.status !== 'partial' } : null,
      todo_title: card.todo_id ? this.deps.store.todo(userId, card.todo_id)?.title ?? null : null,
      direct: card.kind === 'actions' && body.direct === true,
      asked: card.kind === 'actions' && body.direct === true ? body.request ?? null : null,
    };
  }

  private emit(userId: string, update: AssistantUpdate, surfaces: string[]): void {
    for (const listener of this.listeners.get(userId) ?? []) {
      try {
        listener({ ...update, surfaces });
      } catch (error) {
        this.deps.logger.warn('an Assistant listener threw', { error: describeError(error) });
      }
    }
  }

  /** Stops the turn running in a User's window, keeping what it had said so far. */
  stop(userId: string): boolean {
    const run = this.running.get(userId);
    if (!run) return false;
    run.controller.abort();
    return true;
  }

  /** A disabled User's turn stops now; one who only signed out keeps theirs. */
  revoked(userId: string): void {
    if (this.deps.store.user(userId)?.disabled_at != null) this.stop(userId);
  }

  close(): void {
    this.closed = true;
    for (const [userId, run] of this.running) {
      // Nothing more is stored once HQ stops; the log says why the turn has no end.
      this.deps.logger.info('an Assistant turn was cut short by HQ stopping', { user: userId, turn: run.turn, round: run.round });
      run.controller.abort();
    }
  }

  /**
   * After a restart, answers what Users sent shortly before it, as the turn the Hub
   * stopped would have. Older messages wait for the User's next one.
   */
  resume(now = Date.now()): void {
    if (!this.deps.config) return;
    for (const userId of this.deps.store.usersWithUnansweredAssistantMessages(now - RESUME_WINDOW_MS)) {
      if (this.available(userId)) this.schedule(userId);
    }
  }

  private schedule(userId: string): void {
    this.run(userId).catch((error: unknown) => this.deps.logger.error('the Assistant could not run a turn', { user: userId, error: describeError(error) }));
  }

  /**
   * The cards a model proposes through, checked against its account: a User's fleet, or
   * the Admin's accounts and HQ; and the changes it makes at once, kept as records.
   */
  cards(userId: string, surfaces: () => string[] = () => []): CardSink {
    const opened = (card: AssistantCardRow, replaced: AssistantCardRow | null) => {
      this.changed(userId);
      if (replaced) this.emit(userId, { type: 'card', card: this.summary(userId, replaced), created: false }, []);
      this.emit(userId, { type: 'card', card: this.summary(userId, card), created: true }, surfaces());
    };
    const role = this.roleOf(userId);
    const direct = (input: DirectProposal, signal: AbortSignal): Promise<Json> => {
      if (!this.deps.direct) throw new ToolError('this HQ makes no changes at once; propose them with propose_actions');
      return doActions(this.deps.direct(), userId, input, { role, surfaces: surfaces(), signal, recorded: (card) => opened(card, null) });
    };
    return role === 'admin' ? new AdminCards(this.deps, userId, opened, direct) : new UserCards(this.deps, userId, opened, direct);
  }

  private roleOf(userId: string): SecretaryRole {
    return this.deps.store.user(userId)?.role === 'admin' ? 'admin' : 'user';
  }

  changed(userId: string): void {
    this.deps.publish(userId, { t: 'assistant.changed', received_at: Date.now() });
  }

  private async run(userId: string): Promise<void> {
    if (this.running.has(userId) || this.closed || !this.available(userId)) return;
    const controller = new AbortController();
    const client = this.clientFor(userId);
    const run: Running = {
      turn: newTurnId(), since: Date.now(), controller, draft: '', tool: null, surfaces: [], reply: null, lastWords: false,
      began: Date.now(), round: 0, asked: 0, sent: null, tokens: { input: 0, cached: 0, output: 0 }, model: this.modelFor(userId)!,
    };
    this.running.set(userId, run);
    // A Secretary has its account's powers: a User's fleet, or the Admin's accounts and HQ (ADR-0037).
    const role = this.roleOf(userId);
    const ports: AssistantPorts = role === 'admin'
      ? { role, admin: new AdminHqView(this.deps, userId, this.timeZones.get(userId) ?? 'UTC'), cards: this.cards(userId, () => run.surfaces) }
      : { role, fleet: new UserFleetView(this.deps, userId, this.timeZones.get(userId) ?? 'UTC'), cards: this.cards(userId, () => run.surfaces) };
    try {
      while (!controller.signal.aborted && !this.closed && this.deps.store.hasUnansweredAssistantMessage(userId)) {
        const claimed = this.deps.store.claimAssistantEntries(userId, run.turn);
        run.surfaces = this.deps.store.assistantTurnSurfaces(userId, run.turn);
        run.reply = null;
        run.lastWords = false;
        // A model picked meanwhile is the next turn's (ADR-0049).
        Object.assign(run, { began: Date.now(), round: 0, asked: 0, sent: null, tokens: { input: 0, cached: 0, output: 0 }, model: this.modelFor(userId)! });
        const trace: TurnTrace = { model: run.model, build: this.deps.build ?? null };
        this.deps.store.addAssistantEntry(userId, { kind: 'context', turn: run.turn, body: { text: this.context(userId), trace } });
        this.deps.logger.debug('an Assistant turn started', { user: userId, turn: run.turn, claimed, surfaces: run.surfaces });
        this.changed(userId);
        const result = await runTurn({
          client,
          model: run.model,
          maxTokens: MAX_TOKENS,
          system: role === 'admin' ? ADMIN_PERSONA : PERSONA,
          tools: toolsFor(role),
          // Built once for each request, just before it is sent, so what it carried is the log's.
          messages: () => {
            const built = buildRequest(this.window(userId), { budget: HISTORY_BUDGET, since: Date.now() - HISTORY_MS, keep: KEEP_TURNS });
            run.round++;
            run.asked = Date.now();
            run.sent = { turns: built.turns.length, from: built.turns[0] ?? null, messages: built.messages.length, chars: JSON.stringify(built.messages).length };
            return built.messages;
          },
          execute: async (name, input, signal) => {
            try {
              return await runTool(ports, name, input, signal);
            } catch (error) {
              // The loop answers the model with the error's message and marks the call failed.
              this.deps.logger.warn('an Assistant tool failed', { user: userId, turn: run.turn, round: run.round, tool: name, error: describeError(error) });
              throw error;
            }
          },
          concurrent: runsConcurrently,
          timeoutFor: toolTimeout,
          record: (entry) => {
            run.draft = '';
            if (entry.kind === 'model') {
              const trace: ModelTrace = {
                round: entry.round, ms: entry.ms, stop_reason: entry.stopReason, usage: entry.usage, sent: run.sent,
                ...(entry.id ? { id: entry.id } : {}), ...(entry.model ? { model: entry.model } : {}),
              };
              this.deps.store.addAssistantEntry(userId, { kind: 'model', turn: run.turn, body: { content: entry.content, trace } });
              this.deps.accounts?.record(userId, run.turn, run.model, entry.usage);
              run.tokens.input += (entry.usage.input_tokens ?? 0) + (entry.usage.cache_creation_input_tokens ?? 0);
              run.tokens.cached += entry.usage.cache_read_input_tokens ?? 0;
              run.tokens.output += entry.usage.output_tokens ?? 0;
              const words = wordsOf(entry.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('\n\n'));
              if (words) run.reply = words;
              run.lastWords = words.length > 0;
              if (entry.stopReason === 'refusal') this.deps.logger.info('the Assistant\'s model refused', { user: userId, turn: run.turn, round: entry.round });
            } else {
              this.deps.store.addAssistantEntry(userId, { kind: 'tools', turn: run.turn, body: { results: entry.results } });
            }
            this.changed(userId);
          },
          onText: (delta) => {
            run.draft += delta;
            this.deps.publish(userId, { t: 'assistant.delta', turn: run.turn, text: delta });
          },
          onActivity: (tool) => {
            run.tool = tool;
            this.deps.publish(userId, { t: 'assistant.activity', turn: run.turn, tool });
          },
          signal: controller.signal,
        });
        this.deps.logger.info('an Assistant turn ended', {
          user: userId, turn: run.turn, outcome: 'answered', rounds: result.rounds, stop_reason: result.stopReason,
          ms: Date.now() - run.began, input_tokens: run.tokens.input, cache_read_tokens: run.tokens.cached, output_tokens: run.tokens.output,
        });
        if (run.reply) this.emit(userId, { type: 'reply', text: run.reply }, run.surfaces);
        // The last round allows no tools; a model still reaching for them there has said nothing.
        if (result.rounds >= MAX_ROUNDS && !run.lastWords) {
          const failed: AssistantEvent = { type: 'failed', error: `no answer after ${result.rounds} rounds`, key: 'web.assistant.failedRounds', kind: 'hub', round: result.rounds };
          this.deps.store.addAssistantEntry(userId, { kind: 'event', turn: run.turn, body: failed });
          this.emit(userId, { type: 'failed', key: failed.key }, run.surfaces);
        }
        // Messages sent meanwhile get a turn of their own.
        run.turn = newTurnId();
        run.draft = '';
      }
    } catch (error) {
      if (this.closed) return;
      // A reply cut short had used tokens all the same.
      if (error instanceof ModelError && error.usage) this.deps.accounts?.record(userId, run.turn, run.model, error.usage);
      const stopped = controller.signal.aborted || (error instanceof ModelError && error.kind === 'aborted');
      if (run.draft.trim()) {
        const content: ContentBlock[] = [{ type: 'text', text: run.draft }];
        this.deps.store.addAssistantEntry(userId, { kind: 'model', turn: run.turn, body: { content, trace: { round: run.round, partial: true } } });
      }
      if (stopped) {
        this.deps.store.addAssistantEntry(userId, { kind: 'event', turn: run.turn, body: { type: 'stopped', round: run.round } satisfies AssistantEvent });
        this.deps.logger.info('an Assistant turn ended', { user: userId, turn: run.turn, outcome: 'stopped', rounds: run.round, ms: Date.now() - run.began });
      } else {
        this.deps.logger.warn('an Assistant turn failed', { user: userId, turn: run.turn, round: run.round, error: describeError(error) });
        const failed = failure(error, run);
        this.deps.store.addAssistantEntry(userId, { kind: 'event', turn: run.turn, body: failed });
        if (failed.type === 'failed') this.emit(userId, { type: 'failed', key: failed.key }, run.surfaces);
      }
    } finally {
      this.running.delete(userId);
      if (!this.closed) {
        this.changed(userId);
        // A message sent after Stop, or while a turn failed, still gets its answer.
        if (this.deps.store.hasUnansweredAssistantMessage(userId)) setImmediate(() => this.schedule(userId));
      }
    }
  }

  /** The entries a request is built from, as the loop reads them. Display-only events are left out. */
  private window(userId: string): Entry[] {
    const entries: Entry[] = [];
    for (const row of this.deps.store.assistantEntries(userId, { limit: WINDOW_ENTRIES })) {
      const body = JSON.parse(row.body) as Record<string, unknown>;
      switch (row.kind) {
        case 'operator': {
          // A message sent from a Todo's Plan names the Todo, so its steps go there.
          const todo = typeof body.todo_id === 'string' ? `\n[About Todo ${body.todo_id}]` : '';
          // Files sent with it, by id, for read_attachment and a card's files.
          const files = Array.isArray(body.files) && body.files.length
            ? `\n[Files: ${(body.files as Array<{ id: string; name: string; size: number; image?: boolean; mime?: string }>).map((file) => `${file.name} (${file.id}, ${Math.max(1, Math.round(file.size / 1024))} KB, ${file.image ? 'picture' : String(file.mime ?? '').startsWith('text/') ? 'text' : 'file'})`).join('; ')}]`
            : '';
          entries.push({ kind: 'operator', seq: row.seq, turn: row.turn, text: String(body.text ?? '') + todo + files, at: row.at });
          break;
        }
        case 'context': entries.push({ kind: 'context', seq: row.seq, turn: row.turn ?? '', text: String(body.text ?? ''), at: row.at }); break;
        case 'model': entries.push({ kind: 'model', seq: row.seq, turn: row.turn ?? '', content: (body.content ?? []) as ContentBlock[], at: row.at }); break;
        case 'tools': entries.push({ kind: 'tools', seq: row.seq, turn: row.turn ?? '', results: (body.results ?? []) as Array<{ tool_use_id: string; content: string }>, at: row.at }); break;
        case 'event': {
          const text = eventText(body as AssistantEvent);
          if (text) entries.push({ kind: 'event', seq: row.seq, turn: row.turn, text, at: row.at });
          break;
        }
      }
    }
    return entries;
  }

  private context(userId: string): string {
    const zone = this.timeZones.get(userId) ?? 'UTC';
    let time: string;
    try {
      time = new Intl.DateTimeFormat('en-CA', { timeZone: zone, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }).format(new Date());
    } catch {
      time = new Date().toISOString();
    }
    const cards = this.deps.store.assistantCards(userId);
    const open = cards.filter((c) => c.state === 'open').map((c) => `#${c.number} ${cardSummary(c)}`);
    const running = cards.filter((c) => c.state === 'running').map((c) => `#${c.number} ${cardSummary(c)}`);
    return `[Context] Time: ${time} ${zone}. Open cards: ${open.length ? open.join('; ') : 'none'}.` +
      (running.length ? ` Confirmed and still finishing: ${running.join('; ')}.` : '');
  }
}

export class AssistantUnavailableError extends Error {
  constructor() {
    super('the Secretary is not set up on this Hub');
  }
}

function newTurnId(): string {
  return `u_${randomBytes(9).toString('base64url')}`;
}

/** The words for a request that failed: whose fault it was, and so what the Operator can do. */
function failureKey({ kind, status }: ModelError): string {
  if (kind === 'key') return 'web.assistant.failedNoKey';
  if (kind === 'stream') return 'web.assistant.failedCut';
  if (kind === 'timeout' || kind === 'network') return 'web.assistant.failedReach';
  if (status === 401 || status === 403) return 'web.assistant.failedKey';
  if (status === 402) return 'web.assistant.failedBalance';
  // DeepSeek answers 503 when it is overloaded; any other 5xx is a fault of its own.
  if (status === 429 || status === 503) return 'web.assistant.failedBusy';
  if (status !== null && status >= 500) return 'web.assistant.failedDown';
  return 'web.assistant.failed';
}

function failure(error: unknown, run: Pick<Running, 'round' | 'asked'>): AssistantEvent {
  const round = run.round > 0 ? { round: run.round } : {};
  if (error instanceof ModelError) {
    return {
      type: 'failed', error: error.message.slice(0, 2_000), key: failureKey(error), kind: error.kind,
      ...(error.status !== null ? { status: error.status } : {}), ...round, ...(run.asked ? { ms: Date.now() - run.asked } : {}),
    };
  }
  return { type: 'failed', error: describeError(error).slice(0, 2_000), key: 'web.assistant.failed', kind: 'hub', ...round };
}

/** What the model reads of an event; null for those only the page shows. */
function eventText(event: AssistantEvent): string | null {
  switch (event.type) {
    case 'card.started':
      return `The Operator started card #${event.card}; it is Todo ${event.todo_id}. ${event.sent} step(s) sent` +
        (event.failed ? `, ${event.failed} did not start (read_todo says why).` : '.');
    case 'card.dismissed':
      return `The Operator dismissed card #${event.card}.`;
    case 'card.confirmed':
      if (event.results) {
        return `The Operator confirmed card #${event.card}. ${resultsText(event.results)}` +
          (event.running ? ' The last change is still under way; you will hear when it finishes.' : '');
      }
      return `The Operator confirmed card #${event.card} (${event.kind}); ${event.ok ? 'it was sent' : 'the Node refused it'}.`;
    case 'card.settled':
      if (event.direct) return `The change you made at once, record #${event.card}, finished. ${resultsText(event.results)}`;
      return `Card #${event.card} finished. ${resultsText(event.results)}`;
    case 'failed':
    case 'stopped':
      return null;
  }
}

/** Each change's result, in the words the model reads: redacted, as the tool results are. */
function resultsText(results: ActionSummary[]): string {
  return redact(results.map((result, index) => {
    const parts = [`${index + 1}) ${String(result.type)}: ${String(result.status)}`];
    if (result.result !== undefined) parts.push(JSON.stringify(result.result));
    if (result.text) parts.push(`— ${String(result.text)}`);
    return parts.join(' ');
  }).join('; ') + '.');
}

function entryView(row: AssistantEntryRow): AssistantEntryView | null {
  const body = JSON.parse(row.body) as Record<string, unknown>;
  switch (row.kind) {
    case 'operator':
      return {
        seq: row.seq, kind: 'operator', at: row.at, text: String(body.text ?? ''), surface: row.surface, answered: row.turn !== null, turn: row.turn,
        ...(typeof body.todo_id === 'string' ? { todo_id: body.todo_id } : {}),
        ...(Array.isArray(body.files) ? { files: body.files as Array<{ id: string; name: string; size: number; image: boolean }> } : {}),
      };
    case 'model': {
      const text = wordsOf(((body.content ?? []) as ContentBlock[]).filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('\n\n'));
      return text ? { seq: row.seq, kind: 'reply', at: row.at, text } : null;
    }
    case 'event':
      return { seq: row.seq, kind: 'event', at: row.at, event: body as unknown as AssistantEvent };
    case 'context':
    case 'tools':
      return null;
  }
}

/** The end of a long text, which is where a command says how it ended. */
function tail(text: string | null, length: number): string | null {
  if (text === null) return null;
  return text.length > length ? `…${text.slice(-length)}` : text;
}

function withoutDetails<T extends { details: string[] }>(label: T): Omit<T, 'details'> {
  const { details: _details, ...rest } = label;
  return rest;
}

function cardSummary(card: AssistantCardRow): string {
  const body = JSON.parse(card.body) as { summary?: string; node?: string; session_id?: string };
  return body.summary ?? `${card.kind} ${body.node ?? ''}/${body.session_id ?? ''}`;
}

export function cardForPage(card: AssistantCardRow, todoTitle: string | null = null): Record<string, unknown> {
  const body = JSON.parse(card.body) as { actions?: CardAction[] };
  return {
    id: card.id,
    number: card.number,
    kind: card.kind,
    state: card.state,
    todo_id: card.todo_id,
    todo_title: todoTitle,
    superseded_by: card.superseded_by,
    body,
    outcome: card.outcome ? JSON.parse(card.outcome) : null,
    // How a card of changes shows each change, and whether it can be undone or must be confirmed here.
    ...(card.kind === 'actions' ? {
      actions: (body.actions ?? []).map((action) => ({ ...actionLabel(action), danger: isDanger(action), page_only: isPageOnly(action) })),
      danger: (body.actions ?? []).some(isDanger),
      page_only: (body.actions ?? []).some(isPageOnly),
    } : {}),
    created_at: card.created_at,
    resolved_at: card.resolved_at,
  };
}

/**
 * Where a model's proposal becomes a card, after the same checks the Operator's Start
 * makes later: their own Node, a Project it has, an agent it runs.
 */
class UserCards implements CardSink {
  constructor(
    private readonly deps: AssistantHostDeps,
    private readonly userId: string,
    private readonly opened: (card: AssistantCardRow, replaced: AssistantCardRow | null) => void,
    readonly doActions: (input: DirectProposal, signal: AbortSignal) => Promise<Json>,
  ) {}

  private owned(node: string): void {
    if (this.deps.store.node(node)?.owner_id !== this.userId) throw new ToolError(`there is no Node named ${node}; list_nodes names them`);
  }

  async proposeSteps(input: StepsProposal, signal: AbortSignal): Promise<Json> {
    const notes: string[] = [];
    for (const step of input.steps) this.owned(step.node);
    // Every Node is asked at once, so a card over several slow Nodes still answers in time.
    const nodes = [...new Set(input.steps.map((step) => step.node))];
    const answers = await Promise.all(nodes.map(async (node) => [node, (await this.deps.registry.projects(node)).projects] as const));
    const projects = new Map(answers);
    for (const [index, step] of input.steps.entries()) {
      const where = `step ${index + 1}`;
      this.checkFiles(step.files, `${where}: `);
      const known = projects.get(step.node) ?? [];
      if (!known.some((p) => p.name === step.project)) {
        throw new ToolError(`${where}: ${step.node} has no Project named ${step.project}; list_projects names them`);
      }
      if (step.agent !== 'claude' && step.agent !== 'codex') throw new ToolError(`${where}: agent must be claude or codex`);
      const online = this.deps.registry.isOnline(step.node);
      if (!online) notes.push(`${step.node} is offline now; ${where} cannot start until it is back`);
      if (online && step.approach === 'plan' && step.agent === 'codex' && !this.deps.registry.supports(step.node, 'session.options')) {
        throw new ToolError(`${where}: ${step.node} cannot start Codex in plan mode until it is updated; use claude, or the direct approach`);
      }
      if (step.mode) {
        if (isUnattendedMode(step.mode)) throw new ToolError(`${where}: ${unattended(step.mode)}`);
        if (step.agent === 'claude' && step.approach === 'plan') throw new ToolError(`${where}: a plan step works in Claude's plan mode; leave mode out`);
        // What the Node offers that agent, asked now; an offline Node checks the Mode when the step starts.
        const offered = online ? (await this.deps.registry.askProjects(step.node).catch(() => null))?.modes?.[step.agent] : undefined;
        if (offered && !offered.includes(step.mode)) throw new ToolError(`${where}: ${step.agent} on ${step.node} offers the Modes ${offered.join(', ') || 'none'}`);
      }
    }
    if (input.todo_id && !this.deps.store.todo(this.userId, input.todo_id)) throw new ToolError(`there is no Todo ${input.todo_id}; list_todos names them`);
    this.live(signal);
    const card = this.add({ kind: 'steps', body: { summary: input.summary, request: input.request, steps: input.steps }, todoId: input.todo_id ?? null, ...(input.replaces !== undefined ? { replaces: input.replaces } : {}) });
    return { card: card.number, state: 'open', ...(input.replaces !== undefined ? { replaced: input.replaces } : {}), ...(notes.length ? { notes } : {}) };
  }

  async proposeActions(input: ActionsProposal, signal: AbortSignal): Promise<Json> {
    const { actions, notes } = await checkActions(this.deps, this.userId, input.actions);
    this.live(signal);
    const card = this.add({ kind: 'actions', body: { summary: input.summary, request: input.request, actions }, todoId: null, ...(input.replaces !== undefined ? { replaces: input.replaces } : {}) });
    const pageOnly = actions.some(isPageOnly);
    return {
      card: card.number, state: 'open',
      ...(input.replaces !== undefined ? { replaced: input.replaces } : {}),
      ...(pageOnly ? { confirm: 'on the page only' } : {}),
      ...(notes.length ? { notes } : {}),
    };
  }

  async proposeCommand(input: CommandProposal, signal: AbortSignal): Promise<Json> {
    this.owned(input.node);
    if (!input.folder.startsWith('/') && input.folder !== '~' && !input.folder.startsWith('~/')) throw new ToolError('folder must be absolute, or start with ~/');
    if (isSecretPath(input.folder)) throw new ToolError(`${input.folder} holds secrets; choose another folder`);
    const refused = refusedCommand(input.command);
    if (refused) throw new ToolError(refused);
    const notes: string[] = [];
    if (!this.deps.registry.isOnline(input.node)) notes.push(`${input.node} is offline now; it cannot run until it is back`);
    else if (!this.deps.registry.supports(input.node, 'exec')) throw new ToolError(`${input.node} cannot run commands until it is updated`);
    this.live(signal);
    const card = this.add({
      kind: 'command', body: { node: input.node, folder: input.folder, command: input.command, why: input.why, ...(input.timeout_s ? { timeout_s: input.timeout_s } : {}) }, todoId: null,
      ...(input.replaces !== undefined ? { replaces: input.replaces } : {}),
    });
    return { card: card.number, state: 'open', ...(notes.length ? { notes } : {}) };
  }

  /** Files a card hands to an intern must be this User's, sent in this window. */
  private checkFiles(ids: string[] | undefined, where: string): void {
    for (const id of ids ?? []) {
      if (!this.deps.store.assistantFile(this.userId, id)) throw new ToolError(`${where}there is no file ${id}; the [Files: …] lines name them`);
    }
  }

  async proposeAnswer(input: AnswerProposal, signal: AbortSignal): Promise<Json> {
    const { waiting, project, title } = checkAnswer(this.deps, this.userId, input);
    this.live(signal);
    const answer = { choice: input.choice, ...(input.reason ? { reason: input.reason } : {}), ...(input.answers ? { answers: input.answers } : {}) };
    const card = this.add({
      kind: 'answer', body: { node: input.node, session_id: input.session_id, project, title, waiting, answer, why: input.why }, todoId: null,
      ...(input.replaces !== undefined ? { replaces: input.replaces } : {}),
    });
    return { card: card.number, state: 'open', ...(input.replaces !== undefined ? { replaced: input.replaces } : {}) };
  }

  async proposeFollowUp(input: TaskProposal, signal: AbortSignal): Promise<Json> {
    const session = this.task(input);
    this.checkFiles(input.files, '');
    if (session.controls && session.controls.prompt === false) throw new ToolError('that task does not take messages now');
    this.live(signal);
    return this.taskCard('follow_up', input, session);
  }

  async proposeInterrupt(input: TaskProposal, signal: AbortSignal): Promise<Json> {
    const session = this.task(input);
    if (session.state !== 'working' && session.state !== 'parked') throw new ToolError('that task is not running a Turn');
    if (session.controls && !session.controls.interrupt) throw new ToolError('that task cannot be interrupted from here now');
    this.live(signal);
    return this.taskCard('interrupt', input, session);
  }

  async proposeEnd(input: TaskProposal, signal: AbortSignal): Promise<Json> {
    const session = this.task(input);
    if (session.state === 'exited') throw new ToolError('that task has already ended');
    if (session.controls && !session.controls.kill) throw new ToolError('that task cannot be ended from here now');
    this.live(signal);
    return this.taskCard('end', input, session);
  }

  /** A call already answered with a timeout, or a stopped turn, opens no card. */
  private live(signal: AbortSignal): void {
    if (signal.aborted) throw new ToolError('nothing was proposed: the turn was stopped or the call ran out of time');
  }

  private task(input: TaskProposal) {
    this.owned(input.node);
    const session = this.deps.state.session(input.node, input.session_id);
    if (!session) throw new ToolError(`${input.node} has no task ${input.session_id}; list_tasks names them`);
    return session;
  }

  private taskCard(kind: 'follow_up' | 'interrupt' | 'end', input: TaskProposal, session: { project: string; title?: string | null }): Json {
    const card = this.add({ kind, body: { node: input.node, session_id: input.session_id, project: session.project, title: session.title ?? null, ...(input.text ? { text: input.text } : {}), ...(input.files?.length ? { files: input.files } : {}) }, todoId: null });
    return { card: card.number, state: 'open' };
  }

  private add(input: Parameters<HubStore['addAssistantCard']>[1]): AssistantCardRow {
    try {
      const card = this.deps.store.addAssistantCard(this.userId, input);
      const replaced = input.replaces !== undefined ? this.deps.store.assistantCardByNumber(this.userId, input.replaces) : null;
      this.opened(card, replaced);
      return card;
    } catch (error) {
      if (error instanceof HubStoreError && error.message === 'card_not_open') throw new ToolError(`card #${String(input.replaces)} is not open; list_cards names the open ones`);
      if (error instanceof HubStoreError && error.message === 'card_limit') throw new ToolError('too many cards are open; ask the Operator to start or dismiss some first');
      throw error;
    }
  }
}

/**
 * The Admin's cards (ADR-0037): changes to accounts and HQ, checked as the Admin's.
 * The Admin has no Leaders, so nothing else can be proposed.
 */
class AdminCards implements CardSink {
  constructor(
    private readonly deps: AssistantHostDeps,
    private readonly adminId: string,
    private readonly opened: (card: AssistantCardRow, replaced: AssistantCardRow | null) => void,
    readonly doActions: (input: DirectProposal, signal: AbortSignal) => Promise<Json>,
  ) {}

  async proposeActions(input: ActionsProposal, signal: AbortSignal): Promise<Json> {
    const { actions } = await checkActions(this.deps, this.adminId, input.actions, 'admin');
    if (signal.aborted) throw new ToolError('nothing was proposed: the turn was stopped or the call ran out of time');
    try {
      const card = this.deps.store.addAssistantCard(this.adminId, {
        kind: 'actions', body: { summary: input.summary, request: input.request, actions }, todoId: null, ...(input.replaces !== undefined ? { replaces: input.replaces } : {}),
      });
      const replaced = input.replaces !== undefined ? this.deps.store.assistantCardByNumber(this.adminId, input.replaces) : null;
      this.opened(card, replaced);
      return { card: card.number, state: 'open', ...(actions.some(isPageOnly) ? { confirm: 'on the page only' } : {}) };
    } catch (error) {
      if (error instanceof HubStoreError && error.message === 'card_not_open') throw new ToolError(`card #${String(input.replaces)} is not open; list_cards names the open ones`);
      if (error instanceof HubStoreError && error.message === 'card_limit') throw new ToolError('too many cards are open; ask the Admin to confirm or dismiss some first');
      throw error;
    }
  }

  private none(): never {
    throw new ToolError('the Admin has no Leaders or tasks');
  }

  proposeSteps(): Promise<Json> { return this.none(); }
  proposeAnswer(): Promise<Json> { return this.none(); }
  proposeCommand(): Promise<Json> { return this.none(); }
  proposeFollowUp(): Promise<Json> { return this.none(); }
  proposeInterrupt(): Promise<Json> { return this.none(); }
  proposeEnd(): Promise<Json> { return this.none(); }
}

/**
 * A command the Secretary may not put on a card (ADR-0038): one that names a secret file
 * or folder, or starts an agent that asks nobody. A heuristic, behind the Operator's own
 * reading of the exact command on the card.
 */
function refusedCommand(command: string): string | null {
  for (const word of command.split(/[\s;&|<>()`'"=]+/)) {
    if (word && /[/.~]/.test(word) && isSecretPath(word)) return `${word} holds secrets; a command may not read it`;
  }
  if (/dangerously-skip-permissions|bypass-?permissions|danger-full-access|full-access|--yolo\b/i.test(command)) {
    return 'that command starts an agent that asks nobody; only the Operator runs one';
  }
  return null;
}
