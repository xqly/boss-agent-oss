import { FileInbox, SettingsInbox } from '@boss/connector-common';
import type { AssistantAccess, AssistantCardSummary, AssistantUpdate, FileAccess, NotificationCategory } from '@boss/protocol';
import { PlanInbox, type IncomingPlan } from '@boss/connector-common';
import {
  abbreviateSessionId,
  command,
  newApprovalId,
  newRequestId,
  newSessionId,
  projectDisplayName,
  resolveMode,
  sessionActions,
  turnCompletion,
  NotificationGate,
  type ApprovalAbandonReason,
  type ApprovalDecision,
  type ApprovalRequestedEvent,
  type ClarificationQuestion,
  type ControlEvent,
  type InventoryResultEvent,
  type NodeResultEvent,
  type KeyValueStore,
  type Logger,
  type NotificationFilter,
  type ProjectsResultEvent,
  type ProjectSummary,
  type UpstreamSideLink,
} from '@boss/protocol';
import {
  SendQueue,
  CompletionMessages,
  reconcileInventory,
  describeRunsOn,
  modeName,
  parseNewCommand,
  parseTaskText,
  pickerAgent,
  projectPickerLabels,
  summariseTool,
  type Connector,
  type ConnectorDiagnosis,
  type TaskFlagProblem,
  type TaskOptions,
  type KnownSession,
  TurnWords,
  type AskedRequest,
  STATUS_REPORT_WAIT_MS,
  statusLines,
  displaySessionLabel as sessionLabel,
} from '@boss/connector-common';
import { english, localiseMarkup, raw, type BossTranslator, type Markup, type TranslateMarkup } from '@boss/i18n';
import { FeishuError, LarkApi, type FeishuApi, type SentMessage } from './api.js';
import { FeishuOutbox } from './outbox.js';
import type { FeishuConfig } from './config.js';
import { LarkGateway, type CardAction, type FeishuGateway, type GatewayHandlers, type IncomingMessage } from './gateway.js';
import { pendingCard, retirePendingCard, type PendingCard, type PendingElement, type CardHeader } from './pending-card.js';
import {
  actionRow,
  blocksToElements,
  bodyDivs,
  bold,
  button,
  card,
  codeSpan,
  div,
  ellipsise,
  escapeLarkMd,
  formatAge,
  formatCost,
  formatDuration,
  hr,
  italic,
  larkMdForProse,
  markdownToCard,
  markdown,
  prosePreview,
  proseCard,
  roundToMinute,
  TEMPLATE,
  text,
  type CardButton,
  type CardElement,
} from './render.js';

export interface FeishuConnectorOptions {
  files?: FileAccess;
  /** What the User chose to be told (ADR-0029). Unset, everything is sent. */
  notifications?: NotificationFilter;
  link: UpstreamSideLink;
  /** Lent by the Daemon; holds the pinned Operator and the approval-card index. */
  store: KeyValueStore;
  logger: Logger;
  config: FeishuConfig;
  /** Injectable for tests. */
  api?: FeishuApi;
  /** Injectable for tests. Given the connector's handlers, returns the transport. */
  createGateway?: (handlers: GatewayHandlers) => FeishuGateway;
  /** The language the Operator reads; English when unset. */
  i18n?: BossTranslator;
  /**
   * The User's Assistant, on a Hub that runs one (ADR-0032). While it is available,
   * typed text goes to it, cards it proposes are started from here, and this chat starts
   * no task of its own; it still answers what agents ask.
   */
  assistant?: AssistantAccess;
}

/**
 * A card on file: enough to rewrite it. The whole card is kept, not just its id,
 * so an outcome can be stamped on by dropping the buttons and appending a verdict
 * without re-deriving the body — which for an Approval is a security-sensitive
 * summary that must read identically before and after the decision.
 */
interface CardRecord {
  messageId: string;
  card: PendingCard;
  /** Approval or question; absent from cards kept before categories, which were Approvals' or questions' alike. */
  category?: NotificationCategory;
}

interface CompletionCard {
  messageId: string;
  openId: string;
  /** As it went out, label and all. */
  card: PendingCard;
  /** Absent from completions kept before categories. */
  category?: NotificationCategory;
}

/**
 * A task the Operator has described but not yet aimed at a Project.
 *
 * Held here rather than on the button, and persisted: a Daemon restart between
 * typing and tapping loses the buttons but not the words. (Feishu buttons have no
 * Telegram-style 64-byte cap, but a persisted table survives a restart where a
 * button on an old card may not, so the reasoning holds.)
 */
interface PendingStart {
  text: string;
  projects: string[];
  projectLabels?: string[];
  messageId: string | null;
  at: number;
  /** Chosen with flags or the picker's buttons. Absent in an entry saved before there were any. */
  agent?: string | null;
  mode?: TaskOptions['mode'];
  /** The agents the Node runs, for the picker's agent buttons. */
  agents?: string[];
  /** Each agent's own Modes, for the picker's mode buttons. Absent from an older Daemon. */
  modes?: Record<string, string[]>;
  /** Managed defaults keyed by agent. Absent from an older Daemon. */
  modeDefaults?: Record<string, string>;
  /** The agent each of `projects` runs on, parallel to it. */
  projectAgents?: Array<string | null>;
}

/** What a drafted answer answers, as its first line says. */
const ANSWER_HEAD = {
  approval: 'web.assistant.answerApproval', question: 'web.assistant.answerQuestion', form: 'web.assistant.answerForm', plan: 'web.assistant.answerPlan',
} as const;

/** The Secretary's choice word, as the button it stands for reads on the page. */
const ANSWER_CHOICE = {
  allow: 'web.card.allowOnce', allow_for_task: 'web.card.allowSession', deny: 'web.card.deny', withdraw: 'web.card.cancel', answer: 'web.card.submit',
  decline: 'web.card.decline', implement: 'web.task.implement', keep_planning: 'web.task.keepPlanning', revise: 'web.assistant.answerRevise',
} as const;

/** What became of each change of a card of changes, as its line in the chat says. */
const ACTION_STATUS = {
  pending: 'web.assistant.actionRunning', done: 'web.assistant.actionDone', failed: 'web.assistant.actionFailed', running: 'web.assistant.actionRunning',
  skipped: 'web.assistant.actionSkipped', unknown: 'web.assistant.actionUnknown',
} as const;

const OPERATOR_KEY = 'operator_open_id';
const CARDS_KEY = 'approval_cards';
const PENDING_KEY = 'pending_starts';

/** Enough for a moment's indecision; not a drafts folder. */
const PENDING_LIMIT = 10;
const PENDING_TTL_MS = 24 * 3_600_000;


/**
 * The Feishu (and Lark) Connector.
 *
 * Everything platform-specific lives here: the long connection, the operator
 * allowlist keyed on open_id, the interactive-card schema, button colours, the
 * card size ceiling, the rate budget. The Daemon knows none of it (ADR-0001), which
 * is what lets this same class move to a Hub later without the Daemon changing.
 *
 * Feishu's single connection does not load-balance events the way a *fleet* sharing
 * one credential would, so a single Node is unaffected by the concern that once
 * deferred this platform.
 */
export class FeishuConnector implements Connector {
  private readonly plans: PlanInbox;
  private readonly api: FeishuApi;
  /** Every message goes out through here, with its category (ADR-0044). */
  private readonly outbox: FeishuOutbox;
  private readonly queue: SendQueue;
  private readonly logger: Logger;
  private readonly handlers: GatewayHandlers = {
    onMessage: (message) => this.onMessage(message),
    onCardAction: (action) => this.onCardAction(action),
  };
  private gateway: FeishuGateway | null = null;
  private unsubscribe: (() => void) | null = null;
  private assistantUnsubscribe: (() => void) | null = null;

  private operator: string | null;
  private startedAt = Date.now();

  private cards = new Map<string, CardRecord>();
  private readonly completions: CompletionMessages<CompletionCard>;
  private approvals = new Map<string, AskedRequest>();
  private requestAttachments = new Set<string>();
  /** What each Session is: its origin is null when only its Title has been heard of. */
  private sessions = new Map<string, KnownSession>();
  private pending = new Map<string, PendingStart>();
  private queries = new Map<string, (event: ControlEvent) => void>();
  /**
   * The Operator's answer to a Clarification, accumulating one question at a time.
   * In memory only: a Daemon restart abandons the Clarification and retires its card
   * (ADR-0004), and persisting a half-finished answer would let it be completed
   * against a question nothing is still waiting on.
   */
  private answers = new Map<string, string[][]>();
  /**
   * Which of a form's fields are done, for forms only. A form's optional field can be
   * left blank on purpose, so "done" cannot be read off having a value.
   */
  private formCommitted = new Map<string, boolean[]>();
  /**
   * Which question a Clarification's card has up (▶️), so `/answer` fills the one
   * the Operator is looking at. Kept rather than recomputed as "first unanswered" for
   * the reason {@link clarificationCard} is handed its index: a multi-select being
   * built already has a pick.
   */
  private active = new Map<string, number>();

  /**
   * Rendering is strictly sequential.
   *
   * Without this, handling events concurrently lets a fast one overtake a slow one:
   * an Approval abandoned the instant it is raised — because its agent died — could
   * be "retired" before the card it belongs to has finished sending, leaving live
   * buttons on a request nothing can answer. The Daemon emits in the right order;
   * this is the only place that order can be kept.
   */
  private renderTail: Promise<void> = Promise.resolve();
  private readonly i18n: BossTranslator;
  /** Plain words, for buttons, card titles and text that is escaped where it is used. */
  private readonly t: BossTranslator['t'];
  /** lark_md: the words escaped, and only `raw()` parameters left as they are. */
  private readonly h: TranslateMarkup<Parameters<BossTranslator['t']>[0]>;

  private readonly fileInbox: FileInbox;
  private readonly settingsInbox: SettingsInbox;
  private readonly notifications: NotificationGate;
  private readonly words: TurnWords;

  constructor(private readonly options: FeishuConnectorOptions) {
    this.logger = options.logger.child({ component: 'connector' });
    this.i18n = options.i18n ?? english;
    this.t = this.i18n.t;
    this.plans = new PlanInbox({ link: options.link, store: options.store, i18n: this.i18n,
      actor: () => `feishu:${this.operator}`, show: (value) => this.showPlan(value), close: (value, message) => this.closePlan(value, message),
      say: (message) => this.reply(escapeLarkMd(message)),
    });
    this.h = this.i18n.markup(escapeLarkMd);
    this.api =
      options.api ??
      new LarkApi({
        appId: options.config.appId,
        appSecret: options.config.appSecret,
        domain: options.config.domain,
        apiBaseUrl: options.config.apiBaseUrl,
        logger: this.logger,
      });
    this.outbox = new FeishuOutbox(this.api, this.i18n);
    this.queue = new SendQueue({ logger: this.logger, minIntervalMs: options.config.minSendIntervalMs });
    this.operator = options.config.operatorOpenId ?? options.store.get(OPERATOR_KEY) ?? null;
    this.completions = new CompletionMessages(options.store);
    this.loadCards();
    this.notifications = new NotificationGate(options.notifications);
    this.words = new TurnWords({ notifications: this.notifications,
      send: (said, category) => this.sendLongText(said.text, said.session_id, category, said.source ? bold(this.labelFor(said.session_id, said.source)) : undefined),
      later: (work) => { this.renderTail = this.renderTail.then(work).catch((error) => this.logger.error('failed to send what an agent said', { error: String(error) })); },
    });
    this.fileInbox = new FileInbox({ access: options.files, i18n: this.i18n, sessions: this.sessions, notifications: this.notifications,
      say: (text, buttons, category) => this.sendCardTo(card([...markdownToCard(text).map(div), ...buttons.map((entry) => actionRow([
        { ...button(entry.label, { kind: 'files', command: entry.command }), ...(entry.url ? { url: entry.url } : {}) },
      ]))], { title: this.t('files.title') }), category),
      deliver: (file, data, category) => this.operator === null || !this.outbox.canSendMedia ? Promise.resolve('unsupported') : this.queue.run(this.operator, () => this.outbox.sendMedia(this.operator!, file, data, category)),
    });
    this.settingsInbox = new SettingsInbox({ link: options.link, store: options.store, i18n: this.i18n, say: (text) => this.reply(escapeLarkMd(text)) });
    this.loadPending();
  }

  async start(): Promise<void> {
    this.fileInbox.start();
    try {
      const name = await this.api.botName();
      this.logger.info('reached the Feishu app', { bot: name, operator: this.operator });
    } catch (error) {
      // Not fatal: the long connection retries on its own, and doctor is where a
      // broken credential is meant to surface. Never log the secret.
      this.logger.warn('could not confirm the Feishu app on start-up', {
        error: error instanceof FeishuError ? error.message : String(error),
      });
    }

    this.unsubscribe = this.options.link.onMessage((controlEvent) => {
      const delivery = this.renderTail.then(() => this.onControlEvent(controlEvent));
      this.renderTail = delivery.catch((error) => this.logger.error('failed to render a Control Protocol event', { type: controlEvent.type, error: String(error) }));
      return delivery;
    });
    // The Assistant's replies and cards take their turn with everything else this chat draws.
    this.assistantUnsubscribe = this.options.assistant?.subscribe((update) => {
      const delivery = this.renderTail.then(() => this.onAssistantUpdate(update));
      this.renderTail = delivery.catch((error) => this.logger.error('failed to render an Assistant update', { type: update.type, error: String(error) }));
    }) ?? null;

    // Any card still on file belongs to an Approval whose hook stopped waiting the
    // moment the previous Daemon died. Retire the buttons rather than leaving the
    // Operator tapping something that cannot answer.
    await this.retireStaleCards();

    this.gateway = (this.options.createGateway ?? ((handlers) => this.buildGateway(handlers)))(this.handlers);
    await this.gateway.start();

    if (this.operator !== null) {
      if (this.notifications.allows('online')) await this.send(this.h('bot.upOn', { product: b('Boss Agent'), node: this.options.config.nodeName }), 'online');
    } else {
      this.logger.info('waiting for the Operator to send /start so the open_id can be learned');
    }
  }

  async stop(): Promise<void> {
    this.fileInbox.stop();
    this.settingsInbox.stop();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.assistantUnsubscribe?.();
    this.assistantUnsubscribe = null;
    await this.gateway?.stop();
    this.gateway = null;
    await this.renderTail.catch(() => {});
    await this.words.stop();
    await this.queue.drain();
  }

  /** Used by `boss doctor`, which must not need to know any of the above. */
  async diagnose(): Promise<ConnectorDiagnosis> {
    const problems: string[] = [];
    let identity: string | null = null;
    try {
      identity = await this.api.botName();
      if (identity === null) problems.push('the app answered but named no bot — is the bot capability enabled?');
    } catch (error) {
      problems.push(`could not reach the app: ${error instanceof FeishuError ? error.message : String(error)}`);
    }
    if (this.operator === null) {
      problems.push('no Operator open_id yet — send /start to the bot, then pin connector.operatorOpenId');
    }
    return { ok: problems.length === 0, identity, operator: this.operator, problems };
  }

  private buildGateway(handlers: GatewayHandlers): FeishuGateway {
    return new LarkGateway({
      appId: this.options.config.appId,
      appSecret: this.options.config.appSecret,
      domain: this.options.config.domain,
      apiBaseUrl: this.options.config.apiBaseUrl,
      logger: this.logger,
      handlers,
    });
  }

  /* ── inbound: Feishu → Control Protocol ────────────────────────────── */

  private async onMessage(message: IncomingMessage): Promise<void> {
    const body = message.text.trim();
    if (!this.authorise(message.openId, body)) return;
    await this.handleCommand(body, message.messageId);
  }

  /**
   * Identity is pinned on the open_id and nothing else: it is per-app and stable,
   * where a name or a mobile number is neither (ARCHITECTURE §5).
   */
  private authorise(openId: string, body: string): boolean {
    if (this.operator !== null) {
      if (openId === this.operator) return true;
      // Say nothing: a bot that answers strangers is a bot that confirms it exists.
      this.logger.warn('ignoring a message from a non-Operator');
      return false;
    }

    if (!body.startsWith('/start')) return false;

    const elapsed = Date.now() - this.startedAt;
    if (elapsed > this.options.config.bootstrapWindowMs) {
      this.logger.error(
        'refusing to claim an Operator outside the bootstrap window; set connector.operatorOpenId in the config file',
        { window_ms: this.options.config.bootstrapWindowMs },
      );
      return false;
    }

    this.operator = openId;
    this.options.store.set(OPERATOR_KEY, openId);
    this.options.link.send(command({ type: 'inventory.query', request_id: newRequestId() }));
    this.logger.warn('claimed an Operator on first /start; pin this in the config file', { operator: openId });
    void this.reply(
      [
        this.h('bot.claimed', { product: b('Boss Agent'), node: this.options.config.nodeName }),
        // Plain `t()`: lark_md escaping would turn the words' own `open_id` into `open\_id`.
        this.t('feishu.claimedPin', { id: codeSpan(openId), setting: codeSpan('connector.operatorOpenId') }),
        '',
        this.h('bot.claimedHelp'),
      ].join('\n'),
    );
    return false;
  }

  private async handleCommand(body: string, receipt?: string): Promise<void> {
    const [head = ''] = body.split(/\s+/);
    const verb = head.startsWith('/') ? head.toLowerCase() : null;
    const argument = body.slice(head.length).trim();

    // With an Assistant this chat starts no task, so `/continue` and `/settings` are not offered.
    const assistant = this.assistant();
    if (!assistant && await this.settingsInbox.text(verb, argument, receipt)) return;
    if (await this.fileInbox.text(verb, argument)) return;
    if (await this.plans.text(verb, argument)) return;
    switch (verb) {
      case null:
        // With an Assistant, typed text is said to it, in the window the Hub page shows.
        if (assistant) return assistant.say(body);
        // Bare text starts a task. There is no "current conversation" to send it to:
        // every task is answered on its own cards and nothing expects a reply.
        return this.startFromText(body);
      case '/confirm':
        if (assistant) return this.confirmByText(assistant, argument);
        return void (await this.reply(this.h('bot.unknownCommand', { command: verb })));
      case '/start':
        this.options.link.send(command({ type: 'inventory.query', request_id: newRequestId() }));
        return void (await this.reply(this.h('bot.hello', { product: b('Boss Agent'), node: this.options.config.nodeName })));
      case '/help':
        return void (await this.reply(help(this.i18n, assistant !== null)));
      case '/projects':
        return this.showProjects();
      case '/new':
      case '/task':
        if (assistant) return void (await this.reply(this.h('bot.unknownCommand', { command: verb })));
        return this.newSession(argument);
      case '/status':
        return this.showStatus();
      case '/pending':
        return this.showPending();
      case '/approve':
        return this.decideByText(argument, 'allow_once');
      case '/deny':
        return this.decideByText(argument, 'deny');
      case '/answer':
        return this.answerByText(argument);
      case '/cancel':
        return this.cancelByText(argument);
      case '/kill':
        return this.killSession(argument);
      case '/stop':
        return this.stopTurn(argument);
      case '/whoami':
        return void (await this.reply(this.t('feishu.whoami', { id: codeSpan(this.operator ?? this.t('bot.unset')) })));
      default:
        return void (await this.reply(this.h('bot.unknownCommand', { command: verb })));
    }
  }

  /**
   * One tap on a card.
   *
   * Returns quickly: the gateway acknowledges the tap by returning from this
   * handler, and Feishu times a callback out at about three seconds. So the command
   * is dispatched — which is only a synchronous `link.send` — and anything slower
   * (a file upload, a card redraw) is fired off without being awaited. The outcome
   * the Operator sees is the card being rewritten once the Daemon has answered,
   * long after the tap was acked.
   */
  private async onCardAction(action: CardAction): Promise<void> {
    if (this.operator === null || action.openId !== this.operator) {
      this.logger.warn('ignoring a button press from a non-Operator');
      return;
    }
    if (action.value.kind === 'files' && typeof action.value.command === 'string') {
      void this.fileInbox.text('/files', action.value.command.replace(/^\/files\s*/, ''));
      return;
    }
    if (action.value.kind === 'plan' && typeof action.value.plan_id === 'string'
      && (action.value.action === 'execute' || action.value.action === 'continue_planning')) {
      await this.plans.respond(action.value.plan_id, action.value.action);
      return;
    }
    if (action.value.kind === 'assistant' && typeof action.value.card === 'string'
      && (action.value.action === 'start' || action.value.action === 'confirm' || action.value.action === 'dismiss')) {
      const assistant = this.assistant();
      // Starting can take seconds; the card is redrawn when the Hub says what happened.
      if (assistant) void this.cardAction(assistant, action.value.card, action.value.action);
      return;
    }
    const parsed = parseCardValue(action.value);
    if (!parsed) {
      this.logger.warn('ignoring an unrecognised button', { value: Object.keys(action.value) });
      return;
    }

    switch (parsed.kind) {
      case 'expand':
        void this.expand(parsed.approvalId);
        return;
      case 'start':
      case 'choose':
        // A picker sent before the Assistant took over starts nothing now.
        if (this.assistant()) {
          void this.reply(this.h('bot.assistantPicker'));
          return;
        }
        if (parsed.kind === 'start') void this.startFromPending(parsed.key, parsed.index);
        else void this.chooseInPicker(parsed.key, parsed.what === 'agent' ? { agent: parsed.index } : { mode: parsed.mode });
        return;
      case 'kill':
        this.options.link.send(command({ type: 'session.kill', session_id: parsed.sessionId }));
        return;
      case 'interrupt':
        this.interrupt(parsed.sessionId);
        return;
      case 'clarify':
        void this.onClarificationChoice(parsed.approvalId, parsed.questionIndex, parsed.choice);
        return;
      case 'decision': {
        const approval = this.approvals.get(parsed.approvalId);
        if (!approval) {
          void this.reply(this.h('bot.approvalGone', { id: c(parsed.approvalId) }));
          return;
        }
        this.options.link.send(
          command({
            type: 'approval.decide',
            session_id: approval.session_id,
            approval_id: parsed.approvalId,
            decision: parsed.decision,
            message: parsed.decision === 'deny' ? 'Denied from Feishu.' : null,
            answers: null,
            decided_by: `feishu:${this.operator}`,
          }),
        );
        return;
      }
    }
  }

  /* ── the Assistant (ADR-0032) ──────────────────────────────────────── */

  /** The Assistant, while the Hub can run it; null where this chat works as it did without one. */
  private assistant(): AssistantAccess | null {
    const assistant = this.options.assistant;
    return assistant && assistant.available() ? assistant : null;
  }

  private async onAssistantUpdate(update: AssistantUpdate): Promise<void> {
    if (update.type === 'reply') return this.sendAssistantReply(update.text);
    if (update.type === 'failed') return void (await this.send(escapeLarkMd(this.t(update.key as Parameters<BossTranslator['t']>[0])), 'secretary'));
    const key = `assistant_card:${update.card.id}`;
    if (update.created) {
      // A record of changes made at once is shown too: what was done here, and how each went.
      if (update.card.state !== 'open' && !update.card.direct) return;
      const sent = await this.sendPendingCard(this.assistantCard(update.card), this.assistantHeader(update.card), 'secretary');
      // One still under way is brought up to date when it finishes.
      if (sent && (update.card.state === 'open' || update.card.state === 'running')) this.options.store.set(key, JSON.stringify({ messageId: sent.messageId }));
      return;
    }
    const saved = this.options.store.get(key);
    if (!saved) return;
    let messageId: string;
    try {
      messageId = (JSON.parse(saved) as { messageId: string }).messageId;
    } catch {
      return;
    }
    await this.editCard(messageId, this.preparePendingCard(this.assistantCard(update.card), this.assistantHeader(update.card)).card, 'secretary');
    if (update.card.state !== 'open' && update.card.state !== 'starting' && update.card.state !== 'running') this.options.store.delete(key);
  }

  private assistantHeader(card: AssistantCardSummary): CardHeader {
    return { title: this.t(card.direct ? 'web.assistant.directNumber' : 'web.assistant.cardNumber', { number: card.number }), template: card.state === 'open' ? TEMPLATE.task : TEMPLATE.grave };
  }

  /** A card as the Assistant proposed it, with its buttons while it is open, else what became of it. */
  private assistantCard(card: AssistantCardSummary): PendingElement[] {
    const elements: PendingElement[] = [];
    if (card.kind === 'steps') {
      if (card.summary) elements.push(div(bold(card.summary)));
      if (card.todo_title) elements.push(div(escapeLarkMd(this.t('web.assistant.addsTo', { title: card.todo_title }))));
      card.steps.forEach((step, index) => {
        const approach = this.t(step.approach === 'plan' ? 'web.assistant.approachPlan' : 'web.assistant.approachDirect');
        const modeKey = `common.mode.${step.agent}.${step.mode ?? ''}`;
        const mode = step.mode ? ` · ${escapeLarkMd(this.i18n.has(modeKey) ? this.t(modeKey as Parameters<BossTranslator['t']>[0]) : step.mode)}` : '';
        // A model, effort or skill the Boss named, as the step starts with them.
        const options = [step.model, step.reasoning_effort, step.skill].filter((value): value is string => !!value).map((value) => ` · ${escapeLarkMd(value)}`).join('');
        elements.push(div(`${index + 1}. ${bold(`${step.node} · ${step.project}`)} · ${escapeLarkMd(step.agent)} · ${escapeLarkMd(approach)}${mode}${options}`));
        elements.push(div(escapeLarkMd(prosePreview(step.prompt, 400))));
      });
    } else if (card.kind === 'actions') {
      if (card.summary) elements.push(div(bold(card.summary)));
      if (card.direct && card.asked) elements.push(div(italic(escapeLarkMd(prosePreview(card.asked, 300)))));
      card.actions.forEach((action, index) => {
        const label = this.t(action.label_key as Parameters<BossTranslator['t']>[0], this.actionParams(action.params));
        const status = action.status && action.status !== 'pending' ? ` · ${this.t(ACTION_STATUS[action.status])}` : '';
        const error = action.error_key && this.i18n.has(action.error_key) ? ` · ${this.t(action.error_key as Parameters<BossTranslator['t']>[0])}` : '';
        elements.push(div(`${index + 1}. ${escapeLarkMd(label)}${escapeLarkMd(status + error)}`));
      });
    } else if (card.kind === 'command' && card.command) {
      // A command to run once: where, the exact words, and once it ran, how it ended and the end of what it printed.
      elements.push(div(escapeLarkMd(this.t('web.assistant.commandHead', { node: card.command.node, folder: card.command.folder }))));
      elements.push(div(codeSpan(card.command.command)));
      if (card.command.exit_code !== null) elements.push(div(escapeLarkMd(this.t('web.assistant.commandExit', { code: card.command.exit_code }))));
      if (card.command.timed_out) elements.push(div(escapeLarkMd(this.t('web.assistant.commandTimedOut'))));
      if (card.command.output) elements.push(div(escapeLarkMd(prosePreview(card.command.output, 1_200))));
    } else if (card.kind === 'answer' && card.answer && card.task) {
      // A drafted answer: what waits, the answer the Secretary chose, and why; Send is the Boss's.
      const task = card.task.title ?? card.task.session_id;
      elements.push(div(escapeLarkMd(this.t(ANSWER_HEAD[card.answer.waiting], { task, node: card.task.node, tool: card.answer.tool ?? '' }))));
      elements.push(div(bold(this.t(ANSWER_CHOICE[card.answer.choice as keyof typeof ANSWER_CHOICE] ?? 'web.card.submit'))));
      if (card.answer.reason) elements.push(div(escapeLarkMd(prosePreview(card.answer.reason, 600))));
      (card.answer.answers ?? []).forEach((row, index) => elements.push(div(escapeLarkMd(`${index + 1}. ${row.join(', ')}`))));
      if (card.answer.why) elements.push(div(italic(escapeLarkMd(card.answer.why))));
    } else if (card.task) {
      const what = card.kind === 'follow_up' ? 'web.assistant.followUp' : card.kind === 'interrupt' ? 'web.assistant.interrupt' : 'web.assistant.end';
      elements.push(div(escapeLarkMd(this.t(what, { task: card.task.title ?? card.task.session_id, node: card.task.node }))));
      if (card.task.text) elements.push(div(escapeLarkMd(prosePreview(card.task.text, 600))));
    }
    if (card.state === 'open') {
      const dismiss = button(this.t('web.assistant.dismiss'), { kind: 'assistant', card: card.id, action: 'dismiss' });
      // A card that shows or takes a secret is confirmed on the page alone.
      if (card.page_only) {
        elements.push(div(italic(this.t('web.assistant.pageOnly'))));
        elements.push(actionRow([dismiss]));
        return elements;
      }
      const yes = card.kind === 'steps' ? { label: this.t('web.assistant.start'), action: 'start' }
        : card.kind === 'actions' ? { label: this.t('web.assistant.confirm'), action: 'confirm' }
          : card.kind === 'answer' ? { label: this.t('web.assistant.confirmSend'), action: 'confirm' }
            : card.kind === 'command' ? { label: this.t('web.assistant.confirmRun'), action: 'confirm' }
          : { label: this.t(card.kind === 'follow_up' ? 'web.assistant.confirmSend' : card.kind === 'interrupt' ? 'web.assistant.confirmInterrupt' : 'web.assistant.confirmEnd'), action: 'confirm' };
      elements.push(actionRow([
        button(yes.label, { kind: 'assistant', card: card.id, action: yes.action }, card.danger ? 'danger' : 'primary'),
        dismiss,
      ]));
      elements.push(div(codeSpan(`/confirm ${card.number}`)));
      return elements;
    }
    elements.push(div(italic(this.assistantVerdict(card))));
    return elements;
  }

  private assistantVerdict(card: AssistantCardSummary): string {
    switch (card.state) {
      case 'superseded': return card.replaced_by ? this.t('web.assistant.cardReplaced', { number: card.replaced_by }) : this.t('web.assistant.cardReplacedAny');
      case 'dismissed': return this.t('web.assistant.cardDismissedState');
      case 'starting': return this.t('web.assistant.starting');
      case 'running': return this.t('web.assistant.cardRunning');
      case 'open': return '';
      case 'done':
        if (card.started) return this.t('web.assistant.outcome', { sent: card.started.sent, failed: card.started.failed });
        if (card.kind === 'actions') {
          const done = card.actions.filter((action) => action.status === 'done').length;
          return this.t(done === card.actions.length ? 'web.assistant.cardDone' : done > 0 ? 'web.assistant.cardPartly' : 'web.assistant.cardFailedState');
        }
        if (card.kind === 'command') {
          return this.t(card.command?.status === 'done' ? 'web.assistant.cardDone' : 'web.assistant.cardFailedState');
        }
        if (card.kind === 'answer') {
          return this.t(card.answer?.status === 'answered_elsewhere' ? 'web.assistant.answeredElsewhere' : card.answer?.status === 'done' ? 'web.assistant.cardConfirmedState' : 'web.assistant.cardFailedState');
        }
        return card.confirmed?.ok === false ? this.t('web.assistant.cardRefused', { card: card.number }) : this.t('web.assistant.cardConfirmedState');
    }
  }

  /** A change's values as its label names them: a channel and a notification category by name. */
  private actionParams(params: Record<string, string>): Record<string, string> {
    const out = { ...params };
    const channel = `web.channels.${params.kind ?? ''}.name`;
    if (params.kind && this.i18n.has(channel)) out.channel = this.t(channel as Parameters<BossTranslator['t']>[0]);
    const category = `web.notifications.categories.${params.category ?? ''}`;
    if (params.category && this.i18n.has(category)) out.category = this.t(category as Parameters<BossTranslator['t']>[0]);
    return out;
  }

  private async sendAssistantReply(body: string): Promise<void> {
    const operator = this.operator;
    if (operator === null) return;
    // The first line is the Secretary's label alone (ADR-0044), which says who is speaking.
    const header = '';
    if (body.length > this.options.config.documentThresholdChars) {
      const head = body.slice(0, 900);
      await this.sendProse(head, 'secretary', header, italic(this.t('bot.moreAttached', { count: body.length - head.length })));
      await this.queue.run(operator, () => this.outbox.sendFile(operator, 'assistant-reply.md', body, 'secretary'))
        .catch((error) => this.logger.warn('could not send the whole reply', { error: String(error) }));
      return;
    }
    await this.sendProse(body, 'secretary', header);
  }

  private async cardAction(assistant: AssistantAccess, cardId: string, action: 'start' | 'confirm' | 'dismiss'): Promise<void> {
    const result = action === 'start' ? await assistant.start(cardId) : action === 'confirm' ? await assistant.confirm(cardId) : await assistant.dismiss(cardId);
    if (!result.ok) await this.send(escapeLarkMd(this.cardFailure(result.code)), 'secretary');
  }

  private cardFailure(code: string): string {
    const key = `web.apiError.${code}`;
    return this.i18n.has(key) ? this.t(key as Parameters<BossTranslator['t']>[0]) : this.t('web.assistant.failed');
  }

  /** `/confirm 3`: the typed way to press a card's Start or Send. */
  private async confirmByText(assistant: AssistantAccess, argument: string): Promise<void> {
    const number = Number(argument.replace(/^#/, '').trim());
    const card = Number.isSafeInteger(number) && number > 0 ? assistant.card(number) : null;
    if (!card) return void (await this.send(this.h('bot.assistantNoCard', { number: argument.trim() || '?' }), 'secretary'));
    if (card.page_only) return void (await this.send(escapeLarkMd(this.cardFailure('page_only')), 'secretary'));
    await this.cardAction(assistant, card.id, card.kind === 'steps' ? 'start' : 'confirm');
  }

  /* ── commands ──────────────────────────────────────────────────────── */

  private async showPlan(value: IncomingPlan): Promise<void> {
    const { plan } = value;
    const key = `plan_card:${plan.plan_id}`;
    const previous = this.planMessage(key);
    const controls: PendingElement[] = [];
    if (plan.state === 'editing') controls.push(div(escapeLarkMd(this.t('plan.feedbackCommand', { id: plan.plan_id }))));
    if (plan.state === 'pending' && plan.capabilities.execute) controls.push(actionRow([
      button(this.t('web.task.implement'), { kind: 'plan', plan_id: plan.plan_id, action: 'execute' }, 'primary'),
      button(this.t('web.task.keepPlanning'), { kind: 'plan', plan_id: plan.plan_id, action: 'continue_planning' }),
    ]));
    if (!plan.capabilities.feedback) controls.push(div(escapeLarkMd(this.t('notice.planUnavailable'))));
    const header = { title: this.t(plan.state === 'editing' ? 'plan.editing' : 'plan.ready'), template: TEMPLATE.approval };
    // The plan is on its card, and beside it, as a file, only when it is too long for one.
    let excerpt = (previous?.excerpt ?? false) || this.preparePendingCard([...this.planBody(value), ...controls], header, previous?.legacy).overflow !== undefined;
    if (previous) {
      await this.editCard(previous.messageId, pendingCard([...this.planBody(value, excerpt), ...controls], header, previous.legacy), 'plan');
      return;
    }
    let sent = await this.sendPendingCard([...this.planBody(value, excerpt), ...controls], header, 'plan');
    if (!sent && !excerpt && value.text !== plan.preview) {
      // Whatever Feishu held against the whole plan must not cost the Operator the question.
      excerpt = true;
      sent = await this.sendPendingCard([...this.planBody(value, excerpt), ...controls], header, 'plan');
    }
    if (!sent) return;
    this.options.store.set(key, JSON.stringify({ messageId: sent.messageId, legacy: !('body' in sent.card), excerpt }));
    if (excerpt) await this.attachRequest(plan.plan_id, value.text);
  }

  private planBody(value: IncomingPlan, excerpt = false): PendingElement[] {
    return [
      ...this.saidFirst(value.said), div(escapeLarkMd(this.labelFor(value.session_id))),
      markdown(excerpt ? value.plan.preview : value.text), div(codeSpan(value.plan.plan_id)),
    ];
  }

  /** The plan stays on its card, under what became of it: it is nowhere else in the chat. */
  private async closePlan(value: IncomingPlan, message: string): Promise<void> {
    const key = `plan_card:${value.plan.plan_id}`;
    const previous = this.planMessage(key);
    if (previous) await this.editCard(previous.messageId, this.preparePendingCard(this.planBody(value, previous.excerpt), { title: message }, previous.legacy).card, 'plan');
    this.options.store.delete(key);
  }

  /** What the agent said right before it asked, at the top of what it asks (ADR-0052). */
  private saidFirst(said: string | null | undefined): PendingElement[] {
    return said ? [markdown(this.t('bot.internSays', { words: said }))] : [];
  }

  /**
   * Pre-Markdown versions saved only the message id, for a JSON 1.0 card. Until the plan
   * itself went on its card, a card held only the start of it: `excerpt`.
   */
  private planMessage(key: string): { messageId: string; legacy: boolean; excerpt: boolean } | null {
    const saved = this.options.store.get(key);
    if (!saved) return null;
    try {
      const record = JSON.parse(saved);
      if (typeof record.messageId === 'string') return { excerpt: true, ...record };
    } catch { /* An old message id is not JSON. */ }
    return { messageId: saved, legacy: true, excerpt: true };
  }

  private async showProjects(): Promise<void> {
    const result = await this.query<ProjectsResultEvent>('projects.query', 'projects.result');
    if (!result) return void (await this.reply(this.h('bot.daemonTimeout')));
    if (result.projects.length === 0) return void (await this.reply(this.h('bot.noProjects')));
    const lines = result.projects.map(
      (project) =>
        `• ${bold(projectDisplayName(project.name, project.cwd))} — ${codeSpan(project.cwd)}` +
        (project.repository ? `\n  ↳ ${codeSpan(project.repository)}${project.branch ? ` @ ${codeSpan(project.branch)}` : ''}` : '') +
        (project.description ? `\n  ${escapeLarkMd(project.description)}` : ''),
    );
    const title = bold(this.t('bot.projectsOn', { node: this.options.config.nodeName }));
    await this.reply([title, ...lines, ...(this.assistant() ? [] : ['', this.h('bot.startOne')])].join('\n'));
  }

  /**
   * `/new [project] [message]`. The first word is the Project, always — never "the
   * first word if it happens to name one", which would need a round-trip and turn a
   * typo into a task quietly launched elsewhere. The name is passed through
   * unvalidated: the Daemon owns the registry and answers an unknown one with a
   * `notice`.
   */
  private async newSession(argument: string): Promise<void> {
    const parsed = parseNewCommand(argument);
    if (!parsed.ok) return this.refuseFlags(parsed.problem);
    if (parsed.project === null) return this.startTask('', parsed.options);
    this.createTask(parsed.project, parsed.prompt, parsed.options);
  }

  private async startFromText(body: string): Promise<void> {
    const parsed = parseTaskText(body);
    if (!parsed.ok) return this.refuseFlags(parsed.problem);
    return this.startTask(parsed.prompt, parsed.options);
  }

  /** A flag that cannot be read stops the task: sending it on as prompt would hide the typo. */
  private async refuseFlags(problem: TaskFlagProblem): Promise<void> {
    await this.reply(escapeLarkMd(this.t(problem.key, problem.params)));
  }

  /**
   * Starts a task from a bare description. With a `defaultProject` this is one
   * message and no taps, and the Daemon rather than the Connector decides whether
   * that name still exists.
   */
  private async startTask(body: string, options: TaskOptions = { agent: null, mode: null }): Promise<void> {
    const prompt = body.trim();
    const preferred = this.options.config.defaultProject;
    if (preferred) return this.createTask(preferred, prompt, options);

    const result = await this.query<ProjectsResultEvent>('projects.query', 'projects.result');
    if (!result) return void (await this.reply(this.h('bot.daemonTimeout')));
    if (result.projects.length === 0) {
      return void (await this.reply(this.h('bot.noProjectsAddOne')));
    }
    const only = result.projects[0];
    if (result.projects.length === 1 && only) return this.createTask(only.name, prompt, options);
    await this.offerProjects(prompt, result.projects, options, result.agents ?? [], result.modes ?? {}, result.mode_defaults ?? {});
  }

  private createTask(project: string, prompt: string, options: TaskOptions): void {
    // The caller allocates the id so that every session-scoped message carries one
    // from the first (ADR-0001).
    this.options.link.send(
      command({
        type: 'session.create',
        session_id: newSessionId(),
        project,
        prompt: prompt === '' ? null : prompt,
        request_id: null,
        // Left out when not chosen, so an older Daemon sees the command it knows.
        ...(options.agent ? { agent: options.agent } : {}),
        ...(options.mode ? { mode: options.mode } : {}),
      }),
    );
  }

  private async offerProjects(
    body: string,
    projects: ProjectSummary[],
    options: TaskOptions,
    agents: string[],
    modes: Record<string, string[]>,
    modeDefaults: Record<string, string>,
  ): Promise<void> {
    const key = newApprovalId();
    const entry: PendingStart = {
      text: body,
      projects: projects.map((project) => project.name),
      projectLabels: projectPickerLabels(projects),
      messageId: null,
      at: Date.now(),
      ...options,
      agents,
      modes,
      modeDefaults,
      projectAgents: projects.map((project) => project.agent ?? null),
    };
    const message = await this.reply(this.pickerText(entry), { buttons: this.pickerButtons(key, entry) });
    entry.messageId = message?.messageId ?? null;
    this.pending.set(key, entry);
    this.savePending();
  }

  private pickerText(entry: PendingStart): string {
    const preview = entry.text === '' ? italic(this.t('bot.emptySession')) : italic(ellipsise(entry.text, 160));
    const agent = pickerAgent(entry.agent, entry.projectAgents ?? []);
    const modes = agent ? entry.modes?.[agent] : undefined;
    const mode = entry.mode && modes
      ? resolveMode(modes, entry.mode) ?? entry.mode
      : entry.mode ?? (agent ? entry.modeDefaults?.[agent] ?? null : null);
    const runsOn = escapeLarkMd(describeRunsOn(this.i18n, entry.agent, mode, agent));
    return `${bold(this.t('bot.whichProject'))}\n${preview}\n\n${runsOn}\n${this.h('bot.pickerHint')}`;
  }

  /**
   * The Projects, then the agents and the modes to choose between: a tap on one of
   * those marks it and changes nothing else, and a tap on a Project starts the task.
   */
  private pickerButtons(key: string, entry: PendingStart): CardButton[][] {
    const pick = (on: boolean, text: string, value: Record<string, unknown>) => button(on ? `✓ ${text}` : text, value, on ? 'primary' : 'default');
    const agents = entry.agents ?? [];
    const out = pairs(entry.projects.map((name, index) => button(entry.projectLabels?.[index] ?? name, { t: 'n', key, i: index })));
    // One agent is no choice.
    if (agents.length > 1) out.push(agents.map((agent, index) => pick(entry.agent === agent, this.agentName(agent), { t: 'g', key, i: index })));
    // The Modes of the agent the task will run on, and none while that is not one agent.
    // A button carries the Mode's own id, never its place in a list: a stale card then
    // cannot pick a different Mode than the one it shows.
    const agent = pickerAgent(entry.agent, entry.projectAgents ?? []);
    const modes = agent ? (entry.modes?.[agent] ?? []) : [];
    if (agent && modes.length > 0) {
      const managed = entry.modeDefaults?.[agent] ?? null;
      const chosen = entry.mode ? resolveMode(modes, entry.mode) : managed;
      out.push(
        ...pairs([
          ...(managed ? [] : [pick(!entry.mode, this.t('common.mode.default'), { t: 'm', key, mode: '' })]),
          ...modes.map((mode) => pick(chosen === mode, modeName(this.i18n, agent, mode), { t: 'm', key, mode })),
        ]),
      );
    }
    return out;
  }

  private agentName(agent: string): string {
    const key = `common.agent.${agent}`;
    return this.i18n.has(key) ? this.t(key) : agent;
  }

  /**
   * A tap on an agent or a mode in the picker. The same agent again goes back to the
   * Project's own; a Mode the newly chosen agent does not have goes back to its default.
   */
  private async chooseInPicker(key: string, choice: { agent: number } | { mode: string | null }): Promise<void> {
    const entry = this.pending.get(key);
    if (!entry) return void (await this.reply(this.h('bot.pickerExpired')));
    if ('agent' in choice) {
      const agent = entry.agents?.[choice.agent];
      if (agent === undefined) return;
      entry.agent = entry.agent === agent ? null : agent;
      const now = pickerAgent(entry.agent, entry.projectAgents ?? []);
      const modes = now ? entry.modes?.[now] : undefined;
      if (entry.mode && (!now || (modes && resolveMode(modes, entry.mode) === null))) entry.mode = null;
    } else {
      const agent = pickerAgent(entry.agent, entry.projectAgents ?? []);
      if (choice.mode !== null && (!agent || !entry.modes?.[agent]?.includes(choice.mode))) return;
      entry.mode = choice.mode;
    }
    this.savePending();
    if (entry.messageId === null) return;
    const elements: CardElement[] = bodyDivs(this.pickerText(entry));
    for (const row of this.pickerButtons(key, entry)) elements.push(actionRow(row));
    await this.editCard(entry.messageId, card(elements), 'reply');
  }

  private async startFromPending(key: string, index: number): Promise<void> {
    const entry = this.pending.get(key);
    const project = entry?.projects[index];
    if (!entry || project === undefined) {
      await this.reply(this.h('bot.pickerExpired'));
      return;
    }
    this.pending.delete(key);
    this.savePending();
    // The task first, the cosmetics second: a failed picker edit must never
    // cost the Operator the work they just asked for.
    this.createTask(project, entry.text, { agent: entry.agent ?? null, mode: entry.mode ?? null });
    if (entry.messageId !== null) {
      // Strip the buttons and record the choice, so the picker does not sit there
      // looking answerable next to the task it already started.
      await this.editCard(entry.messageId, card([div(`${bold(this.t('bot.startingIn', { project }))}\n${italic(ellipsise(entry.text, 160))}`)]), 'reply');
    }
  }

  private async showStatus(): Promise<void> {
    // This Node's report is asked alongside, and waited on only briefly.
    const report = this.query<NodeResultEvent>('node.query', 'node.result', STATUS_REPORT_WAIT_MS);
    const result = await this.query<InventoryResultEvent>('inventory.query', 'inventory.result', 8_000, { includeExited: true });
    if (!result) return void (await this.reply(this.h('bot.daemonTimeout')));
    const lines = statusLines(
      { node: this.options.config.nodeName, sessions: result.sessions, approvals: result.approvals, report: (await report)?.report ?? null, nodes: result.nodes },
      { escape: escapeLarkMd, bold, code: codeSpan },
      this.i18n,
    );
    await this.reply(lines.join('\n'));
  }


  private async showPending(): Promise<void> {
    const result = await this.query<InventoryResultEvent>('inventory.query', 'inventory.result');
    if (!result) return void (await this.reply(this.h('bot.daemonTimeout')));
    const planCount = await this.plans.showPending();
    if (result.approvals.length === 0 && planCount > 0) return;
    if (result.approvals.length === 0) return void (await this.reply(this.h('bot.nothingWaiting')));
    const now = Date.now();
    const lines = [bold(this.t('bot.pendingHeader', { count: result.approvals.length }))];
    for (const approval of result.approvals) {
      const headline = this.headlineFor(approval);
      const verbs = approval.kind !== 'approval' ? this.h('bot.answerCommand', { id: approval.approval_id }) : decideVerbs(approval.approval_id);
      // How long is left matters more here than how long it has been waiting: this
      // list exists to be acted on, and one of these may have two minutes in it.
      const left =
        approval.expires_at === null
          ? ''
          : ` · ${bold(this.t('bot.left', { duration: formatAge(Math.max(approval.expires_at - now, 0), this.i18n) }))}`;
      const ago = this.h('bot.ago', { duration: formatAge(now - approval.requested_at, this.i18n) });
      lines.push(
        '',
        `${codeSpan(approval.approval_id)} · ${approval.kind === 'clarification' ? '❓ ' : approval.kind === 'elicitation' ? '📝 ' : ''}${bold(headline)} · ${this.labelFor(approval.session_id, approval.project)} · ${ago}${left}`,
        verbs,
      );
    }
    await this.reply(lines.join('\n'));
  }

  private async decideByText(argument: string, decision: ApprovalDecision): Promise<void> {
    const [approvalId = '', ...reason] = argument.split(/\s+/);
    if (!approvalId) {
      // Plain `t()`: lark_md escaping would put backslashes before `[reason]`'s brackets.
      return void (await this.reply(this.t('bot.usageDecide', { command: decision === 'deny' ? '/deny' : '/approve' })));
    }
    const approval = this.approvals.get(approvalId);
    if (!approval) return void (await this.reply(this.h('bot.notPending', { id: c(approvalId) })));
    this.options.link.send(
      command({
        type: 'approval.decide',
        session_id: approval.session_id,
        approval_id: approvalId,
        decision,
        message: reason.length > 0 ? reason.join(' ') : null,
        answers: null,
        decided_by: `feishu:${this.operator ?? 'unknown'}`,
      }),
    );
  }

  private async cancelByText(argument: string): Promise<void> {
    const approvalId = argument.trim().split(/\s+/)[0] ?? '';
    const approval = approvalId ? this.approvals.get(approvalId) : undefined;
    if (!approval) return void (await this.reply(this.h('bot.usageCancel')));
    this.options.link.send(
      command({
        type: 'approval.cancel',
        session_id: approval.session_id,
        approval_id: approvalId,
        decided_by: `feishu:${this.operator ?? 'unknown'}`,
      }),
    );
  }

  /**
   * `/kill [session]`. Without a target, offers the running ones — guessing "the
   * current task" would eventually kill the wrong one, silently, since nobody is
   * watching a task they fired and forgot.
   */
  private async killSession(argument: string): Promise<void> {
    const sessionId = argument.trim();
    if (sessionId) return void this.options.link.send(command({ type: 'session.kill', session_id: sessionId }));
    const result = await this.query<InventoryResultEvent>('inventory.query', 'inventory.result');
    if (!result) return void (await this.reply(this.h('bot.daemonTimeout')));
    const killable = result.sessions.filter((session) => sessionActions(session).kill);
    if (killable.length === 0) return void (await this.reply(this.h('bot.noControllableSession')));
    const buttons = killable.map((session) => button(label(session.session_id, session.project, session.title, this.i18n, session.cwd), { t: 'k', s: session.session_id }, 'danger'));
    await this.reply(bold(this.t('bot.killWhich')), { buttons: pairs(buttons) });
  }

  /**
   * `/stop [session]`: end the Turn in flight and keep the task — unlike `/kill`,
   * which ends the task. Every Session with an available Turn control is offered.
   */
  private async stopTurn(argument: string): Promise<void> {
    const sessionId = argument.trim();
    if (sessionId) return this.interrupt(sessionId);
    const result = await this.query<InventoryResultEvent>('inventory.query', 'inventory.result');
    if (!result) return void (await this.reply(this.h('bot.daemonTimeout')));
    const running = result.sessions.filter((session) => sessionActions(session).stop);
    if (running.length === 0) return void (await this.reply(this.h('bot.noControllableSession')));
    const only = running[0];
    if (running.length === 1 && only) return this.interrupt(only.session_id);
    const buttons = running.map((session) => button(label(session.session_id, session.project, session.title, this.i18n, session.cwd), { t: 's', s: session.session_id }));
    await this.reply(bold(this.t('bot.stopWhich')), { buttons: pairs(buttons) });
  }

  private interrupt(sessionId: string): void {
    this.options.link.send(command({ type: 'turn.interrupt', session_id: sessionId, decided_by: `feishu:${this.operator ?? 'unknown'}` }));
  }

  private async expand(approvalId: string): Promise<void> {
    const approval = this.approvals.get(approvalId);
    if (!approval) return void (await this.reply(this.h('bot.approvalGone', { id: c(approvalId) })));
    const operator = this.operator;
    if (operator === null) return;
    const toolCard = summariseTool(approval.tool_name, approval.tool_input, this.i18n);
    await this.queue
      .run(operator, () => this.outbox.sendFile(operator, `approval-${approvalId}-${toolCard.filename}`, toolCard.full, 'reply'))
      .catch((error) => this.logger.warn('could not send the full payload', { error: String(error) }));
  }

  /* ── outbound: Control Protocol → Feishu ───────────────────────────── */

  private async onControlEvent(controlEvent: ControlEvent): Promise<void> {
    // First, since only a Turn's start says who started it, and an inbox may swallow that.
    this.notifications.observe(controlEvent);
    if (this.settingsInbox.handle(controlEvent)) return;
    // Answer any outstanding /status or /projects first.
    if ('request_id' in controlEvent && controlEvent.request_id) {
      const resolve = this.queries.get(controlEvent.request_id);
      if (resolve) {
        this.queries.delete(controlEvent.request_id);
        resolve(controlEvent);
        if (controlEvent.type !== 'inventory.result') return;
      }
    }

    // The files a finished Turn names are offered under its result.
    const ended = controlEvent.type === 'turn.completed' || controlEvent.type === 'session.settled';
    if (!ended) await this.fileInbox.handle(controlEvent);
    if (await this.plans.handle(controlEvent, controlEvent.type === 'plan.ready' ? await this.words.asked(controlEvent) : null)) return;
    if (controlEvent.type === 'inventory.result') {
      const changes = reconcileInventory(controlEvent, this.sessions, this.approvals);
      for (const sessionId of changes.retitled) await this.retitleCompletion(sessionId);
      for (const update of changes.events) await this.onControlEvent(update);
      return;
    }

    // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- Only events that need a chat notification are rendered here.
    switch (controlEvent.type) {
      case 'session.titled': {
        const known = this.sessions.get(controlEvent.session_id);
        this.sessions.set(controlEvent.session_id, { project: controlEvent.project, cwd: known?.cwd, origin: known?.origin ?? null, title: controlEvent.title });
        await this.retitleCompletion(controlEvent.session_id);
        break;
      }

      case 'session.created': {
        this.sessions.set(controlEvent.session_id, {
          project: controlEvent.project,
          cwd: controlEvent.cwd,
          origin: controlEvent.origin,
          title: controlEvent.title ?? this.sessions.get(controlEvent.session_id)?.title ?? null,
        });
        break;
      }

      // A Turn starting is not announced (ADR-0018, amended): it asks nothing of the
      // Operator, and every prompt typed into a terminal starts one.

      case 'turn.activity':
        // Not shown: streaming is deferred (ARCHITECTURE §6), and Feishu has no cheap
        // "typing" affordance worth the extra call. It does tell what was said before it.
        await this.words.activity(controlEvent);
        break;

      case 'turn.output':
        await this.words.output(controlEvent);
        break;

      case 'turn.completed':
      case 'session.settled': {
        const completed = turnCompletion(controlEvent, this.sessions.get(controlEvent.session_id)?.origin);
        if (!completed) break;
        const message = await this.words.completed(controlEvent, completed);
        if (!message) break;
        const running = this.notifications.running(controlEvent);
        const bits = [completed.duration_ms === null ? null : formatDuration(completed.duration_ms, this.i18n), formatCost(completed.cost_usd),
          running > 0 ? this.t('common.stillRunning', { count: running }) : null].filter(Boolean);
        const header = [
          completed.interrupted
            ? `⏹ ${this.h('bot.stopped')}`
            : completed.is_error
              ? `⚠️ ${this.h('bot.failed')}`
              : `✅ ${this.h('bot.done')}`,
          bold(this.labelFor(controlEvent.session_id, controlEvent.source)),
          ...(bits.length > 0 ? [escapeLarkMd(bits.join(' · '))] : []),
        ].join(' · ');
        // Nobody is going to ask what happened, so this message has to say it.
        if (message.words) await this.sendLongText(message.words, controlEvent.session_id, message.category, header);
        else await this.send(header, message.category, {}, controlEvent.session_id);
        break;
      }

      case 'approval.requested': {
        if (this.operator === null) break;
        await this.sendApprovalCard({ ...controlEvent, said: await this.words.asked(controlEvent) });
        break;
      }

      case 'approval.decided': {
        const approval = this.approvals.get(controlEvent.approval_id);
        this.approvals.delete(controlEvent.approval_id);
        this.answers.delete(controlEvent.approval_id);
        this.active.delete(controlEvent.approval_id);
        await this.retireCard(controlEvent.approval_id, controlEvent.outcome, controlEvent.decided_by, controlEvent.reason);
        if (controlEvent.reason === 'agent_park_cap' && this.notifications.permits(controlEvent)) await this.announceRanOutOfTime(controlEvent.approval_id, approval);
        break;
      }

      case 'approval.reminder': {
        if (!this.notifications.permits(controlEvent)) break;
        const approval = this.approvals.get(controlEvent.approval_id);
        const headline = approval ? this.headlineFor(approval) : null;
        const asking = approval !== undefined && approval.kind !== 'approval';
        const remaining = controlEvent.expires_at === null ? null : Math.max(controlEvent.expires_at - Date.now(), 0);
        // A heartbeat that arrives with ninety seconds left is a different message
        // from one after an hour, and should not look the same.
        const urgent = remaining !== null && remaining <= 150_000;
        const left = remaining === null ? '' : ` · ${bold(this.t('bot.left', { duration: formatAge(remaining, this.i18n) }))}`;
        const waiting = this.h('bot.stillWaiting', { id: c(controlEvent.approval_id) });
        const old = this.h('bot.old', { duration: formatAge(controlEvent.age_ms, this.i18n) });
        await this.send(
          [
            `${urgent ? '⚠️' : '⏳'} ${waiting}${headline ? ` · ${bold(headline)}` : ''} · ${old}${left}`,
            asking ? this.h('bot.answerCommand', { id: controlEvent.approval_id }) : decideVerbs(controlEvent.approval_id),
          ].join('\n'),
          'reminder',
        );
        break;
      }

      case 'session.exited': {
        await this.words.exited(controlEvent.session_id);
        // Eviction, shutdown and a terminal simply being closed, or its agent simply
        // gone, are bookkeeping: the transcript survives and there is nothing for the
        // Operator to do. A crash or a kill is not, and still gets said out loud.
        if (
          controlEvent.reason === 'evicted' ||
          controlEvent.reason === 'daemon_shutdown' ||
          controlEvent.reason === 'ended' ||
          controlEvent.reason === 'vanished'
        ) {
          this.logger.debug('Session went cold', { session_id: controlEvent.session_id, reason: controlEvent.reason });
          break;
        }
        if (!this.notifications.permits(controlEvent)) break;
        const reason = this.i18n.has(`common.exitReason.${controlEvent.reason}`)
          ? this.t(`common.exitReason.${controlEvent.reason}`)
          : controlEvent.reason;
        await this.send(
          `🪦 ${bold(this.labelFor(controlEvent.session_id, controlEvent.source))} ${escapeLarkMd(reason)}${controlEvent.detail ? ` (${escapeLarkMd(controlEvent.detail)})` : ''}`,
          'exit',
        );
        break;
      }

      case 'notice': {
        if (!this.notifications.permits(controlEvent)) break;
        const icon = controlEvent.level === 'error' ? '⛔' : controlEvent.level === 'warn' ? '⚠️' : 'ℹ️';
        const source = controlEvent.source ? `[${escapeLarkMd(controlEvent.source)}] ` : '';
        await this.send(`${icon} ${source}${localiseMarkup(this.i18n, escapeLarkMd, controlEvent)}`, this.notifications.category(controlEvent) ?? 'info');
        break;
      }

      default:
        break;
    }
    if (ended) await this.fileInbox.handle(controlEvent);
  }

  /* ── the approval card ─────────────────────────────────────────────── */

  private async sendApprovalCard(approval: AskedRequest): Promise<void> {
    if (approval.kind !== 'approval' && approval.questions && approval.questions.length > 0) {
      return this.sendClarificationCard(approval, approval.questions);
    }
    this.approvals.set(approval.approval_id, approval);
    const toolCard = summariseTool(approval.tool_name, approval.tool_input, this.i18n);

    // The buttons never promised to expire, and the old footer was wrong to imply
    // it: the agent's patience is the real deadline, and it is far the shorter of
    // the two (ADR-0004).
    const window =
      approval.expires_at === null
        ? this.t('bot.noDeadline')
        : this.t('bot.answerableUntil', { duration: formatAge(roundToMinute(approval.expires_at - Date.now()), this.i18n) });

    const elements: PendingElement[] = [
      ...this.saidFirst(approval.said),
      div(`${bold(this.labelFor(approval.session_id, approval.project))} · ${bold(toolCard.headline)}`),
      ...toolCard.blocks,
      hr,
      div(`${italic(window)} ${italic(this.t('bot.restartLoss'))}\n${decideVerbs(approval.approval_id)}`),
      ...this.approvalActions(approval.approval_id, approval.session_scope !== false),
    ];
    const message = await this.sendPendingCard(elements, { title: `⏸️ ${this.t('bot.approvalNeeded')}`, template: TEMPLATE.approval }, 'approval');
    if (message) {
      const { overflow, ...record } = message;
      this.cards.set(approval.approval_id, record);
      this.saveCards();
      if (overflow) await this.attachRequest(approval.approval_id, overflow);
    }
  }

  /**
   * Three buttons, not two. Binary approval trains people to spam Allow, which is
   * the failure mode this whole product exists to remove (ARCHITECTURE §4.7). "Allow for
   * this Session" is free because the agent offers the permission update itself — and
   * so is shown only where it did (`session_scope`): with no offer there is nothing for
   * it to mean, and Boss Agent does not quietly make it mean "once" (ADR-0011).
   * A tap carries the whole decision in its value — Feishu has no callback-data cap.
   */
  private approvalActions(approvalId: string, sessionScope: boolean): CardElement[] {
    return [
      actionRow([
        button(`✅ ${this.t('bot.button.allowOnce')}`, { t: 'a', id: approvalId, d: 'o' }, 'primary'),
        button(`⛔ ${this.t('bot.button.deny')}`, { t: 'a', id: approvalId, d: 'd' }, 'danger'),
      ]),
      ...(sessionScope ? [actionRow([button(`🔓 ${this.t('bot.button.allowSession')}`, { t: 'a', id: approvalId, d: 's' })])] : []),
      actionRow([button(`🔍 ${this.t('bot.button.expand')}`, { t: 'x', id: approvalId })]),
    ];
  }

  /* ── the clarification card ────────────────────────────────────────── */

  /**
   * A Clarification is not an Approval and must not look like one. Allow and Deny
   * are not answers to "tabs or spaces?", and a card offering them would be asking
   * the Operator to guess which of them means what. The agent supplied the options;
   * those are the buttons.
   */
  private async sendClarificationCard(approval: ApprovalRequestedEvent, questions: ClarificationQuestion[]): Promise<void> {
    this.approvals.set(approval.approval_id, approval);
    this.answers.set(approval.approval_id, questions.map(() => []));
    if (approval.kind === 'elicitation') this.formCommitted.set(approval.approval_id, questions.map(() => false));
    this.active.set(approval.approval_id, 0);
    const { elements, header } = this.clarificationCard(approval, questions, 0);
    const message = await this.sendPendingCard(elements, header, 'question');
    if (message) {
      const { overflow, ...record } = message;
      this.cards.set(approval.approval_id, record);
      this.saveCards();
      if (overflow) await this.attachRequest(approval.approval_id, overflow);
    }
  }

  /**
   * `activeIndex` is passed in rather than recomputed as "first unanswered": a
   * multi-select still being built already has a pick, so recomputing would move off
   * it the moment the Operator chose one option — taking the "That's all" button with
   * it and stranding them. The caller knows whether to stay (a multi-select mid-build)
   * or advance (a single-select just answered).
   */
  private clarificationCard(approval: AskedRequest, questions: ClarificationQuestion[], activeIndex: number): { elements: PendingElement[]; header: CardHeader } {
    const chosen = this.answers.get(approval.approval_id) ?? [];
    const committed = this.formCommitted.get(approval.approval_id);
    const form = approval.kind === 'elicitation';
    const elements: PendingElement[] = [...this.saidFirst(approval.said), div(bold(this.labelFor(approval.session_id, approval.project)))];
    if (form) elements.push(markdown(formMessage(approval)));
    questions.forEach((question, at) => {
      const picked = chosen[at] ?? [];
      const marker = at === activeIndex ? '▶️' : picked.length > 0 || committed?.[at] ? '✅' : '•';
      elements.push(div(`${marker} ${bold(question.header)}`));
      if (at === activeIndex || picked.length > 0) elements.push(markdown(question.question));
      if (picked.length > 0) elements.push(div(italic(picked.join(', '))));
    });
    const current = questions[activeIndex];
    if (current) {
      for (const option of current.options) {
        if (option.description) elements.push(div(bold(option.label)), markdown(option.description));
      }
      const patience =
        approval.expires_at === null
          ? this.t('bot.mayStopWaiting')
          : this.t('bot.answerableFor', { duration: formatAge(roundToMinute(approval.expires_at - Date.now()), this.i18n) });
      // Free text is a first-class answer here, not a fallback: the agent's own
      // dialog offers "Type something", so none of the options may be right. A form's
      // typed field has no buttons at all, and this line is how it is answered.
      const typing = current.freeText
        ? `\n${this.h('bot.replyWith', { id: approval.approval_id, what: current.freeText })}`
        : form
          ? ''
          : `\n${this.h('bot.ownWords', { id: approval.approval_id })}`;
      elements.push(
        div(`${italic(`${patience} ${this.t('bot.restartLoss')}`)}${typing}`),
        ...this.clarificationActions(approval.approval_id, current, activeIndex, chosen[activeIndex] ?? [], form),
      );
    }
    return { elements, header: {
      title: form ? `📝 ${this.t('bot.formFrom', { server: this.formServer(approval) })}` : `❓ ${this.t('bot.askingYou')}`,
      template: TEMPLATE.clarification,
    } };
  }

  /**
   * A form differs in two buttons: Skip moves past an optional field rather than
   * giving up on everything, and Decline tells the server no — which is not the same
   * as answering it emptily.
   */
  private clarificationActions(
    approvalId: string,
    question: ClarificationQuestion,
    questionIndex: number,
    picked: string[],
    form = false,
  ): CardElement[] {
    const options = question.options.map((option, at) =>
      button(picked.includes(option.label) ? `✓ ${option.label}` : option.label, { t: 'q', id: approvalId, qi: questionIndex, c: at }),
    );
    const control: CardButton[] = [];
    // A multi-select question cannot know it is finished, so it needs a full stop.
    if (question.multiSelect) {
      control.push(button(`✅ ${this.t('bot.button.thatsAll')}`, { t: 'q', id: approvalId, qi: questionIndex, c: 'done' }, 'primary'));
    }
    if (form) {
      if (question.required === false) {
        control.push(button(`⏭ ${this.t('bot.button.skip')}`, { t: 'q', id: approvalId, qi: questionIndex, c: 'skip' }));
      }
      control.push(button(`🚫 ${this.t('bot.button.decline')}`, { t: 'q', id: approvalId, qi: questionIndex, c: 'decline' }, 'danger'));
    } else {
      control.push(button(`🚫 ${this.t('bot.button.skip')}`, { t: 'q', id: approvalId, qi: questionIndex, c: 'skip' }, 'danger'));
    }
    return [...pairs(options).map(actionRow), actionRow(control)];
  }

  /**
   * One tap on a Clarification. Single-select advances immediately; multi-select
   * toggles and waits for "That's all". Either way the decision is only sent once
   * every question has an answer, because the agent asked them as one tool call and
   * gets one reply.
   */
  private async onClarificationChoice(approvalId: string, questionIndex: number, choice: number | 'done' | 'skip' | 'decline'): Promise<void> {
    const approval = this.approvals.get(approvalId);
    const questions = approval?.questions;
    const chosen = this.answers.get(approvalId);
    if (!approval || !questions || !chosen) return void (await this.reply(this.h('bot.questionGone')));
    const question = questions[questionIndex];
    if (!question) return;
    const committed = this.formCommitted.get(approvalId);
    if (committed) return this.onFormChoice(approval, questions, chosen, committed, questionIndex, choice);

    if (choice === 'decline') return;
    if (choice === 'skip') {
      // Deliberately answering nothing at all, which the hook renders as an explicit
      // "the Operator declined" rather than as silence the model has to interpret.
      this.answers.delete(approvalId);
      this.active.delete(approvalId);
      await this.sendAnswer(approval, questions.map(() => []));
      return;
    }
    if (typeof choice === 'number') {
      const option = question.options[choice];
      if (!option) return;
      const current = chosen[questionIndex] ?? [];
      chosen[questionIndex] = question.multiSelect
        ? current.includes(option.label)
          ? current.filter((picked) => picked !== option.label)
          : [...current, option.label]
        : [option.label];
    }
    // `done` on an empty multi-select would send an answer nobody gave.
    if (choice === 'done' && (chosen[questionIndex] ?? []).length === 0) return;

    // A multi-select stays put until "That's all"; anything else advances.
    const stayOnMulti = question.multiSelect && choice !== 'done';
    await this.advanceClarification(approval, questions, chosen, stayOnMulti ? questionIndex : null);
  }

  /**
   * After a question of the agent's own is answered or added to: the answer goes
   * once every question has one, unless `stayAt` holds a multi-select still being
   * built; otherwise the card moves to the next unanswered question. Returns the
   * question now up, or null once the answer has gone.
   */
  private async advanceClarification(
    approval: ApprovalRequestedEvent,
    questions: ClarificationQuestion[],
    chosen: string[][],
    stayAt: number | null,
  ): Promise<number | null> {
    const next = questions.findIndex((_, at) => (chosen[at] ?? []).length === 0);
    if (next === -1 && stayAt === null) {
      this.answers.delete(approval.approval_id);
      this.active.delete(approval.approval_id);
      await this.sendAnswer(approval, chosen);
      return null;
    }
    const up = stayAt ?? next;
    await this.redrawClarification(approval, questions, up);
    return up;
  }

  /** Redraws a Clarification's card with `activeIndex` as the question up. */
  private async redrawClarification(approval: ApprovalRequestedEvent, questions: ClarificationQuestion[], activeIndex: number): Promise<void> {
    this.active.set(approval.approval_id, activeIndex);
    const record = this.cards.get(approval.approval_id);
    if (!record) return;
    const { elements, header } = this.clarificationCard(approval, questions, activeIndex);
    const prepared = this.preparePendingCard(elements, header, !('body' in record.card));
    await this.editCard(record.messageId, prepared.card, record.category ?? 'question');
    record.card = prepared.card;
    this.saveCards();
    if (prepared.overflow) await this.attachRequest(approval.approval_id, prepared.overflow);
  }

  /**
   * One tap on a form. Its own path because a form's fields may be left blank on
   * purpose, so "answered" cannot be read off a field having a value the way it is
   * for the agent's own questions: which fields are done is tracked outright.
   */
  private async onFormChoice(
    approval: ApprovalRequestedEvent,
    questions: ClarificationQuestion[],
    chosen: string[][],
    committed: boolean[],
    questionIndex: number,
    choice: number | 'done' | 'skip' | 'decline' | { typed: string },
  ): Promise<void> {
    const approvalId = approval.approval_id;
    const question = questions[questionIndex];
    if (!question) return;
    if (choice === 'decline') {
      this.answers.delete(approvalId);
      this.formCommitted.delete(approvalId);
      this.active.delete(approvalId);
      this.options.link.send(
        command({
          type: 'approval.decide',
          session_id: approval.session_id,
          approval_id: approvalId,
          decision: 'deny',
          message: 'Declined from Feishu.',
          answers: null,
          decided_by: `feishu:${this.operator ?? 'unknown'}`,
        }),
      );
      return;
    }
    if (choice === 'skip') {
      if (question.required !== false) return;
      chosen[questionIndex] = [];
      committed[questionIndex] = true;
    } else if (choice === 'done') {
      if ((chosen[questionIndex] ?? []).length === 0) return;
      committed[questionIndex] = true;
    } else if (typeof choice === 'number') {
      const option = question.options[choice];
      if (!option) return;
      const current = chosen[questionIndex] ?? [];
      chosen[questionIndex] = question.multiSelect
        ? current.includes(option.label)
          ? current.filter((picked) => picked !== option.label)
          : [...current, option.label]
        : [option.label];
      if (!question.multiSelect) committed[questionIndex] = true;
    } else {
      chosen[questionIndex] = [choice.typed];
      committed[questionIndex] = true;
    }

    const next = committed.findIndex((done) => !done);
    if (next === -1) {
      this.answers.delete(approvalId);
      this.formCommitted.delete(approvalId);
      this.active.delete(approvalId);
      await this.sendAnswer(approval, chosen);
      return;
    }
    await this.redrawClarification(approval, questions, next);
  }

  private async sendAnswer(approval: ApprovalRequestedEvent, answers: string[][]): Promise<void> {
    this.options.link.send(
      command({
        type: 'approval.decide',
        session_id: approval.session_id,
        approval_id: approval.approval_id,
        decision: 'answer',
        message: null,
        answers,
        decided_by: `feishu:${this.operator ?? 'unknown'}`,
      }),
    );
  }

  /** `/answer <id> <words>` — for when none of the agent's options is the answer. */
  private async answerByText(argument: string): Promise<void> {
    const [approvalId = '', ...words] = argument.trim().split(/\s+/);
    const approval = approvalId ? this.approvals.get(approvalId) : undefined;
    const questions = approval?.questions;
    const chosen = this.answers.get(approvalId);
    if (!approval || !questions) {
      return void (await this.reply(this.h('bot.usageAnswer')));
    }
    // Answered already, and the Daemon has yet to say so.
    if (!chosen) return void (await this.reply(this.h('bot.questionGone')));
    const said = words.join(' ').trim();
    if (said === '') return void (await this.reply(this.h('bot.usageAnswerShort')));
    const committed = this.formCommitted.get(approvalId);
    if (committed) {
      // A form is answered a field at a time: the words fill whichever field is up.
      const at = committed.findIndex((done) => !done);
      if (at === -1) return;
      return this.onFormChoice(approval, questions, chosen, committed, at, { typed: said });
    }
    // The words answer the question the card has up, and only that one: the others
    // keep what was tapped, and are still asked. On a multi-select they join the picks.
    const at = this.active.get(approvalId) ?? 0;
    const question = questions[at];
    if (!question) return;
    const picked = chosen[at] ?? [];
    chosen[at] = question.multiSelect ? [...picked.filter((label) => label !== said), said] : [said];
    const next = await this.advanceClarification(approval, questions, chosen, null);
    // The redraw is a PATCH, which notifies nobody, and the card may be well up the
    // chat from where the words were typed; so say what happened down here.
    const upNext = next === null ? undefined : questions[next];
    if (upNext) await this.reply(this.h('bot.answerNoted', { header: b(question.header), next: b(upNext.header) }));
  }

  /**
   * The one abandonment that has to interrupt.
   *
   * Every outcome is reported by rewriting the card (a PATCH), which raises no
   * notification on the Operator's phone. That is right when they are the one who
   * decided, and wrong here, because nobody did: the agent gave up waiting, the tool
   * was refused without a refusal. So this goes as a fresh card, which does notify.
   */
  private async announceRanOutOfTime(approvalId: string, approval: ApprovalRequestedEvent | undefined): Promise<void> {
    const headline = approval ? this.headlineFor(approval) : null;
    const lines = [
      `⌛ ${bold(this.t('bot.ranOutOfTime'))} · ${codeSpan(approvalId)}${headline ? ` · ${bold(headline)}` : ''}`,
      this.h('bot.ranOutExplain'),
    ];
    // An active native answer surface determines the fallback, independently of origin.
    if (approval?.terminal_prompt === true) {
      lines.push(this.h('bot.ranOutTerminal', { label: b(this.labelFor(approval.session_id)) }));
    } else if (approval) {
      const who = { label: b(this.labelFor(approval.session_id)) };
      lines.push(approval.terminal_prompt === undefined ? this.h('bot.ranOutUnknown', who)
        : approval.kind !== 'approval' ? this.h('bot.ranOutGaveUp', who) : this.h('bot.ranOutRefused', who));
    }
    await this.send(lines.join('\n'), 'reminder', { header: { title: `⌛ ${this.t('bot.ranOutOfTime')}`, template: TEMPLATE.warn } });
  }

  private async retireCard(approvalId: string, outcome: string, decidedBy: string | null, reason: ApprovalAbandonReason | null = null): Promise<void> {
    const record = this.cards.get(approvalId);
    this.cards.delete(approvalId);
    this.requestAttachments.delete(approvalId);
    this.saveCards();
    if (!record) return;
    // The reason is what the Operator actually needs: "abandoned" alone tells them an
    // agent's own deadline and a Session they killed themselves are the same event.
    const verdict = verdictFor(outcome, reason, this.i18n);
    const by = decidedBy ? ` (${decidedBy})` : '';
    // Dropping the action elements is what strips the buttons; the rest of the card
    // stays so it is still readable next to its verdict.
    const retired = retirePendingCard(record.card, `${verdict}${by}`);
    await this.editCard(record.messageId, retired, record.category ?? 'approval').catch((error) =>
      this.logger.warn('could not update the Approval card', { approval_id: approvalId, error: String(error) }),
    );
  }

  private async retireStaleCards(): Promise<void> {
    const stale = [...this.cards.keys()];
    for (const approvalId of stale) await this.retireCard(approvalId, 'stale', null);
    if (stale.length > 0) this.logger.info('retired Approval cards left over from a previous run', { count: stale.length });
  }

  /* ── sending ───────────────────────────────────────────────────────── */

  private async sendLongText(body: string, sessionId: string, category: NotificationCategory, header?: string): Promise<void> {
    const operator = this.operator;
    if (operator === null) return;
    if (body.length > this.options.config.documentThresholdChars) {
      // Never spread something huge across ten cards: it exhausts the rate budget and
      // is unreadable anyway. A teaser, then the whole thing as a file.
      const head = body.slice(0, 900);
      await this.sendProse(head, category, header, italic(this.t('bot.moreAttached', { count: body.length - head.length })), header === undefined ? undefined : sessionId);
      await this.queue
        .run(operator, () => this.outbox.sendFile(operator, `${abbreviateSessionId(sessionId)}-output.md`, body, category))
        .catch((error) => this.logger.warn('could not send the full output', { error: String(error) }));
      return;
    }
    await this.sendProse(body, category, header, undefined, header === undefined ? undefined : sessionId);
  }

  /**
   * The agent's Markdown, drawn on a JSON 2.0 card, with a way back: should Feishu
   * refuse that card, the same words go again as the escaped 1.0 card this sent
   * before, so a rendering mistake costs the Operator the formatting and never the
   * answer. `header` and `footer` are lark_md this Connector wrote.
   */
  private async sendProse(body: string, category: NotificationCategory, header?: string, footer?: string, completionSessionId?: string): Promise<void> {
    const around = (value: string | undefined): string[] => (value === undefined ? [] : [larkMdForProse(value)]);
    const rich = proseCard([...around(header), ...markdownToCard(body), ...around(footer)]);
    if (await this.sendCardTo(rich, category, completionSessionId)) return;
    this.logger.warn('the formatted card was refused; sending it as plain text');
    await this.sendCardTo(
      card([...(header === undefined ? [] : [div(header)]), ...blocksToElements([text(body)]), ...(footer === undefined ? [] : [div(footer)])]),
      category,
      completionSessionId,
    );
  }

  /** An answer to the Operator's own command or tap (ADR-0044). */
  private reply(body: string, opts: { header?: { title: string; template?: string }; buttons?: CardButton[][] } = {}): Promise<SentMessage | null> {
    return this.send(body, 'reply', opts);
  }

  private async send(body: string, category: NotificationCategory, opts: { header?: { title: string; template?: string }; buttons?: CardButton[][] } = {}, completionSessionId?: string): Promise<SentMessage | null> {
    if (this.operator === null) {
      this.logger.debug('dropping a message: no Operator learned yet', { preview: ellipsise(body, 80) });
      return null;
    }
    const elements: CardElement[] = bodyDivs(body);
    for (const row of opts.buttons ?? []) elements.push(actionRow(row));
    return this.sendCardTo(card(elements, opts.header), category, completionSessionId);
  }

  private preparePendingCard(elements: PendingElement[], header?: CardHeader, legacy = false): { card: PendingCard; overflow?: string } {
    const rendered = pendingCard(elements, header, legacy);
    // Feishu measures the entire JSON in bytes, including escaped prose and controls.
    if (Buffer.byteLength(JSON.stringify(rendered), 'utf8') <= 28_000) return { card: rendered };
    const full = elements.flatMap((element) => 'kind' in element ? [element.text] : element.tag === 'div' ? [element.text.content] : []).join('\n\n');
    let room = 900;
    const compact: PendingElement[] = [];
    for (const element of elements) {
      if (room <= 0) break;
      if ('kind' in element) {
        compact.push({ ...element, text: prosePreview(element.text, room) });
        room -= Math.min(element.text.length, room);
      } else if (element.tag === 'div') {
        compact.push(div(prosePreview(element.text.content, room)));
        room -= Math.min(element.text.content.length, room);
      }
    }
    compact.push(text(this.t('bot.moreAttached', { count: Math.max(0, full.length - 900) })),
      ...elements.filter((element) => 'tag' in element && element.tag === 'action'));
    return { card: pendingCard(compact, header, legacy), overflow: full };
  }

  /** A refused format must not cost the Operator the request or its buttons. */
  private async sendPendingCard(elements: PendingElement[], header: CardHeader, category: NotificationCategory): Promise<(CardRecord & { overflow?: string }) | null> {
    const operator = this.operator;
    if (operator === null) return null;
    let prepared = this.preparePendingCard(elements, header);
    let sent: SentMessage | null;
    try {
      sent = await this.queue.run(operator, () => this.outbox.sendCard(operator, prepared.card, category));
    } catch (error) {
      if (!/200621|parse card|card json|invalid card/i.test(String(error))) {
        this.logger.warn('sendCard failed', { error: String(error) });
        return null;
      }
      this.logger.warn('the formatted request was refused; sending its legacy card');
      prepared = this.preparePendingCard(elements, header, true);
      sent = await this.sendCardTo(prepared.card, category);
    }
    if (!sent) return null;
    return { messageId: sent.messageId, category, ...prepared };
  }

  private async attachRequest(id: string, overflow: string): Promise<void> {
    const operator = this.operator;
    if (operator === null || this.requestAttachments.has(id)) return;
    this.requestAttachments.add(id);
    const request = this.approvals.get(id);
    const content = request ? JSON.stringify({ tool_input: request.tool_input, questions: request.questions }, null, 2) : overflow;
    // A request's whole input, or else a plan's whole text.
    const category: NotificationCategory = request ? request.kind === 'approval' ? 'approval' : 'question' : 'plan';
    await this.queue.run(operator, () => this.outbox.sendFile(operator, `${id}-request.${request ? 'json' : 'md'}`, content, category))
      .catch((error) => { this.requestAttachments.delete(id); this.logger.warn('sendFile failed', { error: String(error) }); });
  }

  private async sendCardTo(cardObj: PendingCard, category: NotificationCategory, completionSessionId?: string): Promise<SentMessage | null> {
    const operator = this.operator;
    if (operator === null) return null;
    try {
      const labelled = this.outbox.label(cardObj, category);
      const sent = await this.queue.run(operator, () => this.outbox.sendCard(operator, labelled, category));
      if (sent && completionSessionId) this.completions.remember(completionSessionId, this.labelFor(completionSessionId), {
        messageId: sent.messageId, openId: operator, card: labelled, category,
      });
      return sent;
    } catch (error) {
      this.logger.warn('sendCard failed', { error: String(error) });
      return null;
    }
  }

  private async retitleCompletion(sessionId: string): Promise<void> {
    const record = this.completions.get(sessionId);
    const label = this.labelFor(sessionId);
    if (!record || record.label === label || record.message.openId !== this.operator) return;
    const updated = structuredClone(record.message.card);
    const rich = 'schema' in updated;
    const first = rich ? updated.body.elements[0] : updated.elements[0];
    if (!first) return;
    const old = rich ? larkMdForProse(bold(record.label)) : bold(record.label);
    const replacement = rich ? larkMdForProse(bold(label)) : bold(label);
    if (first.tag === 'markdown') first.content = first.content.replace(old, () => replacement);
    else if (first.tag === 'div') first.text.content = first.text.content.replace(old, () => replacement);
    else return;
    try {
      await this.queue.run(this.operator!, () => this.outbox.updateCard(record.message.messageId, updated, record.message.category ?? 'done'));
      this.completions.remember(sessionId, label, { ...record.message, card: updated }, record.at);
    } catch (error) {
      this.logger.warn('could not update a completed Session\'s name', { session_id: sessionId, error: String(error) });
    }
  }

  /** An edit keeps the category of the message it changes (ADR-0044). */
  private async editCard(messageId: string, cardObj: PendingCard, category: NotificationCategory): Promise<void> {
    const operator = this.operator;
    if (operator === null) return;
    try {
      await this.queue.run(operator, () => this.outbox.updateCard(messageId, cardObj, category));
    } catch (error) {
      // Callers reach here fire-and-forget from card taps; a rate limit or a
      // stale message must degrade to a stale-looking card, not become an
      // unhandled rejection that takes the whole process down.
      this.logger.warn('updateCard failed', { message_id: messageId, error: String(error) });
    }
  }

  /* ── plumbing ──────────────────────────────────────────────────────── */

  private async query<T extends ControlEvent>(
    commandType: 'inventory.query' | 'projects.query' | 'node.query',
    resultType: T['type'],
    timeoutMs = 8_000,
    options: { includeExited?: boolean } = {},
  ): Promise<T | null> {
    const requestId = newRequestId();
    const answered = new Promise<T | null>((resolve) => {
      this.queries.set(requestId, (controlEvent) => resolve(controlEvent.type === resultType ? (controlEvent as T) : null));
      setTimeout(() => {
        if (this.queries.delete(requestId)) resolve(null);
      }, timeoutMs).unref();
    });
    this.options.link.send(
      commandType === 'inventory.query' && options.includeExited
        ? command({ type: commandType, request_id: requestId, include_exited: true })
        : command({ type: commandType, request_id: requestId }),
    );
    return answered;
  }

  /** What to call a parked request in one line. A question is not a tool call. */
  private headlineFor(approval: Pick<ApprovalRequestedEvent, 'kind' | 'questions' | 'tool_name' | 'tool_input'>): string {
    if (approval.kind === 'clarification') return approval.questions?.[0]?.header ?? this.t('bot.aQuestion');
    if (approval.kind === 'elicitation') return this.t('bot.aFormFrom', { server: this.formServer(approval) });
    return summariseTool(approval.tool_name, approval.tool_input, this.i18n).headline;
  }

  /** The MCP server a form came from, as the hook recorded it. */
  private formServer(approval: { tool_input: Record<string, unknown> }): string {
    return typeof approval.tool_input.server === 'string' ? approval.tool_input.server : this.t('common.summary.anMcpServer');
  }

  /** A Session's label, by its Title once its agent has given one. */
  private labelFor(sessionId: string, project?: string): string {
    const known = this.sessions.get(sessionId);
    const name = known?.project ?? project;
    return name ? sessionLabel(sessionId, name, known?.title, this.i18n, known?.cwd) : this.t('common.unnamedSession', { id: abbreviateSessionId(sessionId) });
  }

  private loadCards(): void {
    const raw = this.options.store.get(CARDS_KEY);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Record<string, CardRecord>;
      for (const [approvalId, record] of Object.entries(parsed)) this.cards.set(approvalId, record);
    } catch {
      this.options.store.delete(CARDS_KEY);
    }
  }

  private saveCards(): void {
    this.options.store.set(CARDS_KEY, JSON.stringify(Object.fromEntries(this.cards)));
  }

  private loadPending(): void {
    const raw = this.options.store.get(PENDING_KEY);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Record<string, PendingStart>;
      for (const [key, entry] of Object.entries(parsed)) this.pending.set(key, entry);
    } catch {
      this.options.store.delete(PENDING_KEY);
    }
  }

  /** Prunes on every write, so an unanswered picker cannot accumulate forever. */
  private savePending(): void {
    const cutoff = Date.now() - PENDING_TTL_MS;
    const live = [...this.pending.entries()]
      .filter(([, entry]) => entry.at >= cutoff)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, PENDING_LIMIT);
    this.pending = new Map(live);
    this.options.store.set(PENDING_KEY, JSON.stringify(Object.fromEntries(live)));
  }
}

const OUTCOME_ICON: Record<string, string> = {
  answer: '💬',
  allow_once: '✅',
  allow_session: '🔓',
  deny: '⛔',
  cancelled: '🚫',
  abandoned: '💤',
  stale: '💤',
};

/**
 * Why nobody got to answer. Falls back to the plain `abandoned` outcome when the Daemon
 * sends no reason, which keeps this Connector working against an older one.
 */
const ABANDON_ICON: Record<ApprovalAbandonReason, string> = {
  agent_park_cap: '⌛',
  agent_exited: '💤',
  session_killed: '🚫',
  daemon_shutdown: '💤',
  interrupted: '⏹',
  hook_lost: '💤',
};

/** The line a retired card ends with. */
function verdictFor(outcome: string, reason: ApprovalAbandonReason | null, { t, has }: BossTranslator): string {
  if (reason && ABANDON_ICON[reason]) return `${ABANDON_ICON[reason]} ${t(`bot.abandon.${reason}`)}`;
  if (outcome === 'stale') return `${OUTCOME_ICON.stale} ${t('bot.stale')}`;
  const key = `common.outcome.${outcome}`;
  return has(key) ? `${OUTCOME_ICON[outcome] ?? '•'} ${t(key)}` : outcome;
}

/**
 * The command lines go in with plain `t()`: they are catalog text with no markup in
 * it, and lark_md escaping would put backslashes before every `[optional]` bracket.
 */
function help({ t, markup }: BossTranslator, assistant = false): string {
  const h = markup(escapeLarkMd);
  if (assistant) {
    // This chat starts no task: typed text is the Assistant's, and its cards start from here.
    return [
      `${bold('Boss Agent')}`,
      '',
      t('bot.help.assistant'),
      '',
      t('bot.help.confirm'),
      t('bot.help.projects'),
      t('files.usage'),
      t('bot.help.status'),
      t('bot.help.pending'),
      t('bot.help.decide'),
      t('bot.help.answer'),
      t('bot.help.cancel'),
      t('bot.help.stop'),
      t('bot.help.kill'),
      t('feishu.helpWhoami'),
    ].join('\n');
  }
  return [
    `${bold('Boss Agent')}`,
    '',
    h('bot.help.intro', { justType: raw(bold(t('bot.help.justType'))) }),
    '',
    t('bot.help.new'),
    t('bot.help.flags'),
    t('bot.help.projects'),
    t('files.usage'),
    t('bot.help.status'),
    t('bot.help.pending'),
    t('bot.help.decide'),
    t('bot.help.answer'),
    t('bot.help.cancel'),
    t('bot.help.stop'),
    t('settings.usage'),
    t('bot.help.kill'),
    t('feishu.helpWhoami'),
  ].join('\n');
}

/** Commands are not translated: `/approve` is what the Operator has to type. */
function decideVerbs(approvalId: string): string {
  return `/approve ${approvalId} · /deny ${approvalId}`;
}

/** A parameter shown bold, or as code: markup built here, so `raw()` is safe. */
function b(value: string): Markup {
  return raw(bold(value));
}

function c(value: string): Markup {
  return raw(codeSpan(value));
}

export type CardActionKind =
  | { kind: 'decision'; approvalId: string; decision: ApprovalDecision }
  | { kind: 'expand'; approvalId: string }
  | { kind: 'start'; key: string; index: number }
  | { kind: 'choose'; key: string; what: 'agent'; index: number }
  | { kind: 'choose'; key: string; what: 'mode'; mode: string | null }
  | { kind: 'kill'; sessionId: string }
  | { kind: 'interrupt'; sessionId: string }
  | { kind: 'clarify'; approvalId: string; questionIndex: number; choice: number | 'done' | 'skip' | 'decline' };

/**
 * Reads the object a button carried back. Unlike Telegram's 64-byte `callback_data`,
 * a Feishu button's `value` is a JSON object, so the whole decision travels in it
 * and there is no key-into-a-side-table indirection to undo — except for `start`,
 * where the prompt lives in the persisted pending table so it survives a restart.
 */
export function parseCardValue(value: Record<string, unknown>): CardActionKind | null {
  const tag = value.t;
  if (tag === 'x' && typeof value.id === 'string') return { kind: 'expand', approvalId: value.id };
  if (tag === 'k' && typeof value.s === 'string') return { kind: 'kill', sessionId: value.s };
  if (tag === 's' && typeof value.s === 'string') return { kind: 'interrupt', sessionId: value.s };
  if (tag === 'n' && typeof value.key === 'string' && Number.isInteger(value.i)) {
    return { kind: 'start', key: value.key, index: value.i as number };
  }
  if (tag === 'g' && typeof value.key === 'string' && Number.isInteger(value.i) && (value.i as number) >= 0) {
    return { kind: 'choose', key: value.key, what: 'agent', index: value.i as number };
  }
  if (tag === 'm' && typeof value.key === 'string' && (typeof value.mode === 'string' || value.mode === null)) {
    return { kind: 'choose', key: value.key, what: 'mode', mode: (value.mode as string | null) || null };
  }
  if (tag === 'q' && typeof value.id === 'string' && Number.isInteger(value.qi)) {
    const choice = value.c;
    if (choice === 'done' || choice === 'skip' || choice === 'decline') {
      return { kind: 'clarify', approvalId: value.id, questionIndex: value.qi as number, choice };
    }
    if (Number.isInteger(choice) && (choice as number) >= 0) {
      return { kind: 'clarify', approvalId: value.id, questionIndex: value.qi as number, choice: choice as number };
    }
    return null;
  }
  if (tag === 'a' && typeof value.id === 'string') {
    const decision = { o: 'allow_once', s: 'allow_session', d: 'deny' }[String(value.d)] as ApprovalDecision | undefined;
    if (decision) return { kind: 'decision', approvalId: value.id, decision };
  }
  return null;
}

function formMessage(approval: { tool_input: Record<string, unknown> }): string {
  return typeof approval.tool_input.message === 'string' ? approval.tool_input.message : '';
}

/** Two buttons to a row: long Project names are unreadable three abreast. */
function pairs(buttons: CardButton[]): CardButton[][] {
  const out: CardButton[][] = [];
  for (let index = 0; index < buttons.length; index += 2) out.push(buttons.slice(index, index + 2));
  return out;
}

function label(sessionId: string, project: string, title: string | null | undefined, i18n: BossTranslator, cwd?: string): string {
  return sessionLabel(sessionId, project, title, i18n, cwd);
}
