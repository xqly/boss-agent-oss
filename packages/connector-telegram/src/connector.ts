import { FileInbox, SettingsInbox } from '@boss/connector-common';
import type { FileAccess } from '@boss/protocol';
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
  isNotificationCategory,
  NotificationGate,
  SESSION_TITLE_MAX,
  type ApprovalAbandonReason,
  type ApprovalDecision,
  type ApprovalRequestedEvent,
  type ClarificationQuestion,
  type ControlEvent,
  type InventoryResultEvent,
  type NodeResultEvent,
  type KeyValueStore,
  type Logger,
  type NotificationCategory,
  type NotificationFilter,
  type ProjectsResultEvent,
  type ProjectSummary,
  type UpstreamSideLink,
} from '@boss/protocol';
import {
  describeRunsOn,
  CompletionMessages,
  reconcileInventory,
  modeName,
  parseNewCommand,
  parseTaskText,
  pickerAgent,
  projectPickerLabels,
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
import { BotApi, TelegramError } from './api.js';
import type { TelegramConfig } from './config.js';
import { TelegramOutbox } from './outbox.js';
import { UpdatePoller } from './poller.js';
import {
  DEFAULT_LIMIT,
  bold,
  ellipsise,
  escapeHtml,
  formatAge,
  formatCost,
  formatDuration,
  prosePreview,
  renderBlocks,
  renderMarkdown,
  renderedLength,
  truncateHtml,
  type Block,
} from './render.js';
import { SendQueue } from './send-queue.js';
import { summariseTool } from './summarise.js';
import type {
  InlineKeyboardButton,
  InlineKeyboardMarkup,
  MessageGenerationStopped,
  SendMessageParams,
  TelegramUpdate,
} from './types.js';

export interface TelegramConnectorOptions {
  files?: FileAccess;
  /** What the User chose to be told (ADR-0029). Unset, everything is sent. */
  notifications?: NotificationFilter;
  link: UpstreamSideLink;
  /** Lent by the Daemon; holds the poll cursor and the approval card index. */
  store: KeyValueStore;
  logger: Logger;
  config: TelegramConfig;
  /** Injectable for tests. */
  api?: BotApi;
  /** The language the Operator reads; English when unset. */
  i18n?: BossTranslator;
}

interface CardRecord {
  chatId: number;
  messageId: number;
  /**
   * The card as sent but for its label, so an outcome can be appended without re-deriving
   * it: the outbox labels every edit again.
   */
  html: string;
  /** The request's, which its edits keep. Absent from a card saved before categories. */
  category?: NotificationCategory;
}

interface TurnState {
  turnId: string;
  source?: string;
  typing: NodeJS.Timeout | null;
  /** The live preview, when this Turn is drafted rather than merely "typing". */
  draft: DraftState | null;
}

/**
 * One Turn's `sendMessageDraft` preview.
 *
 * The draft is a view, never the record: it shows prose not yet whole, which is progress
 * whatever it turns out to be (ADR-0052), and each `turn.output` empties it, since that
 * prose now goes out as a message or not at all. A draft lives about thirty seconds and
 * vanishes whenever the bot sends anything, so it is re-sent on a timer — which is also
 * what keeps its Stop button on screen through a long silent tool run.
 */
interface DraftState {
  id: number;
  /** Prose generated since the last `turn.output`. */
  text: string;
  /** The tool in use, shown under the prose while it runs. */
  activity: string | null;
  /** Parked on the Operator: "Thinking…" would be a lie, so nothing is shown. */
  paused: boolean;
  lastSentAt: number;
  throttle: NodeJS.Timeout | null;
  keepAlive: NodeJS.Timeout | null;
  inFlight: boolean;
  /** Something changed while a send was in flight; send again when it lands. */
  dirty: boolean;
}

interface ClarificationProgress {
  /** Option labels picked so far, one list per question. */
  chosen: string[][];
  /**
   * Which questions the Operator has finished: a single-select tap commits, a
   * multi-select commits only on "That's all". Distinct from `chosen` being
   * non-empty — a half-built multi-select has picks but is not finished.
   */
  committed: boolean[];
}

interface CompletionText {
  chatId: number;
  messageId: number;
  /** As sent but for its label, which the outbox puts on the rename's edit again. */
  html: string;
  /** Kept by a rename's edit. Absent from a message saved before categories. */
  category?: NotificationCategory;
}

/**
 * A task the Operator has described but not yet aimed at a Project.
 *
 * It has to be held here rather than in the button: `callback_data` is capped at 64
 * bytes, which does not hold a prompt. Persisted, so a Daemon restart between typing
 * and tapping loses the buttons but not the words.
 */
interface PendingStart {
  text: string;
  projects: string[];
  projectLabels?: string[];
  messageId: number | null;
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

const OPERATOR_KEY = 'operator_id';
const CHAT_KEY = 'chat_id';
const CARDS_KEY = 'approval_cards';
const PENDING_KEY = 'pending_starts';

/** At most one draft update a second per Turn, which is also the per-chat send budget. */
const DRAFT_THROTTLE_MS = 1_000;
/** A draft lives about 30 s unrefreshed; renew it well inside that. */
const DRAFT_KEEPALIVE_MS = 20_000;
/** Room on a draft's page for the "⚙️ tool…" line under the prose. */
const DRAFT_ACTIVITY_ROOM = 64;
/** Room on a plan's card for its title, the task, what the agent said before it and how to answer. */
const PLAN_CARD_ROOM = 800;

/** Enough for a moment's indecision; not a drafts folder. */
const PENDING_LIMIT = 10;
const PENDING_TTL_MS = 24 * 3_600_000;


/**
 * The Telegram Connector.
 *
 * Everything platform-specific lives here: the poll loop, the operator allowlist,
 * button layout, message chunking, the 4096-character limit, the rate budget. The
 * Daemon knows none of it (ADR-0001), which is what lets this same class move to a
 * Hub later without the Daemon changing at all.
 */
export class TelegramConnector {
  private readonly plans: PlanInbox;
  private readonly api: BotApi;
  /** Every message goes out through here, which labels it with its category (ADR-0044). */
  private readonly outbox: TelegramOutbox;
  private readonly queue: SendQueue;
  private readonly logger: Logger;
  private poller: UpdatePoller | null = null;
  private unsubscribe: (() => void) | null = null;

  private operatorId: number | null;
  private chatId: number | null;
  private startedAt = Date.now();

  private cards = new Map<string, CardRecord>();
  private readonly completions: CompletionMessages<CompletionText>;
  private approvals = new Map<string, AskedRequest>();
  /** What each Session is: its origin is null when only its Title has been heard of. */
  private sessions = new Map<string, KnownSession>();
  private turns = new Map<string, TurnState>();
  private pending = new Map<string, PendingStart>();
  private queries = new Map<string, (event: ControlEvent) => void>();
  /** Which Session each live draft belongs to, for its Stop button. */
  private drafts = new Map<number, string>();
  private nextDraftId = 1 + Math.floor(Math.random() * 1_000_000);
  /** Set when drafts are off, or the chat turned one down; typing is used instead. */
  private draftsUnavailable: boolean;
  /**
   * Rendering is strictly sequential.
   *
   * Without this, handling events concurrently lets a fast one overtake a slow
   * one: an Approval that is abandoned the instant it is raised — because its agent
   * died — can be "retired" before the card it belongs to has finished sending,
   * leaving live buttons on a request nothing can answer. Ordering here is the only
   * place that can be fixed, because the Daemon emits in the right order already.
   */
  private renderTail: Promise<void> = Promise.resolve();
  private readonly i18n: BossTranslator;
  /** Plain words, for buttons and toasts. */
  private readonly t: BossTranslator['t'];
  /** HTML: the words escaped, and only `raw()` parameters left as they are. */
  private readonly h: TranslateMarkup<Parameters<BossTranslator['t']>[0]>;

  private readonly fileInbox: FileInbox;
  private readonly settingsInbox: SettingsInbox;
  private readonly notifications: NotificationGate;
  private readonly words: TurnWords;

  constructor(private readonly options: TelegramConnectorOptions) {
    this.logger = options.logger.child({ component: 'connector' });
    this.i18n = options.i18n ?? english;
    this.t = this.i18n.t;
    this.plans = new PlanInbox({ link: options.link, store: options.store, i18n: this.i18n,
      actor: () => `telegram:${this.operatorId}`, show: (value) => this.showPlan(value), close: (value, message) => this.closePlan(value, message),
      // The Operator's own tap or command, answered: a plan gone, or the list of those waiting.
      say: (message) => this.reply(escapeHtml(message)),
    });
    this.h = this.i18n.markup(escapeHtml);
    this.api =
      options.api ??
      new BotApi({
        token: options.config.token,
        ...(options.config.apiBaseUrl ? { baseUrl: options.config.apiBaseUrl } : {}),
        logger: this.logger,
      });
    this.outbox = new TelegramOutbox(this.api, this.i18n);
    this.queue = new SendQueue({ logger: this.logger, minIntervalMs: options.config.minSendIntervalMs });
    this.draftsUnavailable = !options.config.streamDrafts;
    this.operatorId = options.config.operatorId ?? numberOrNull(options.store.get(OPERATOR_KEY));
    this.chatId = options.config.chatId ?? numberOrNull(options.store.get(CHAT_KEY));
    this.completions = new CompletionMessages(options.store);
    this.loadCards();
    this.notifications = new NotificationGate(options.notifications);
    this.words = new TurnWords({ notifications: this.notifications,
      send: (said, category) => this.sendLongText(said.text, said.session_id, category, said.source ? bold(this.labelFor(said.session_id, said.source)) : undefined),
      later: (work) => { this.renderTail = this.renderTail.then(work).catch((error) => this.logger.error('failed to send what an agent said', { error: String(error) })); },
    });
    this.fileInbox = new FileInbox({ access: options.files, i18n: this.i18n, sessions: this.sessions, notifications: this.notifications,
      say: (text, buttons, category) => this.send(renderMarkdown(text).join('\n'), category, { reply_markup: { inline_keyboard: buttons.map((entry) => [entry.url ? { text: entry.label, url: entry.url } : { text: entry.label, callback_data: entry.command! }]) } }),
      deliver: (file, data, category) => {
        const chatId = this.chatId;
        return chatId === null ? Promise.resolve('unsupported') : this.queue.run(chatId, () => this.outbox.sendMedia(chatId, file, data, category));
      },
    });
    this.settingsInbox = new SettingsInbox({ link: options.link, store: options.store, i18n: this.i18n, say: (text) => this.reply(escapeHtml(text)) });
    this.loadPending();
  }

  async start(): Promise<void> {
    this.fileInbox.start();
    const me = await this.api.getMe();
    this.logger.info('connected to the Bot API', { bot: me.username ?? me.first_name, operator_id: this.operatorId });

    this.unsubscribe = this.options.link.onMessage((controlEvent) => {
      const delivery = this.renderTail.then(() => this.onControlEvent(controlEvent));
      this.renderTail = delivery.catch((error) => this.logger.error('failed to render a Control Protocol event', { type: controlEvent.type, error: String(error) }));
      return delivery;
    });

    // Any card still on file belongs to an Approval whose hook stopped waiting the
    // moment the previous Daemon died. Retire the buttons rather than leaving the
    // Operator tapping something that cannot answer.
    await this.retireStaleCards();

    this.poller = new UpdatePoller({
      api: this.api,
      store: this.options.store,
      logger: this.logger,
      timeoutSeconds: this.options.config.pollTimeoutSeconds,
      allowedUpdates: ['message', 'callback_query', 'stopped_message_generation'],
      onUpdate: (update) => this.onUpdate(update),
    });
    this.poller.start();

    if (this.chatId !== null) {
      if (this.notifications.allows('online')) await this.send(this.h('bot.upOn', { product: b('Boss Agent'), node: this.options.config.nodeName }), 'online');
    } else {
      this.logger.info('waiting for the Operator to send /start so the chat can be learned');
    }
  }

  async stop(): Promise<void> {
    this.fileInbox.stop();
    this.settingsInbox.stop();
    for (const [sessionId, state] of this.turns) {
      if (state.typing) clearInterval(state.typing);
      this.endDraft(sessionId);
    }
    this.turns.clear();
    this.unsubscribe?.();
    this.unsubscribe = null;
    await this.poller?.stop();
    this.poller = null;
    await this.renderTail.catch(() => {});
    await this.words.stop();
    await this.queue.drain();
  }

  /** Used by `boss doctor`, which must not need to know any of the above. */
  async diagnose(): Promise<{ ok: boolean; bot: string | null; operatorId: number | null; problems: string[] }> {
    const problems: string[] = [];
    let bot: string | null = null;
    try {
      const me = await this.api.getMe();
      bot = me.username ?? me.first_name;
    } catch (error) {
      problems.push(`getMe failed: ${error instanceof TelegramError ? error.description : String(error)}`);
    }
    if (this.operatorId === null) problems.push('no Operator id yet — send /start to the bot, then pin the id in config');
    if (this.chatId === null) problems.push('no chat learned yet — send /start to the bot');
    return { ok: problems.length === 0, bot, operatorId: this.operatorId, problems };
  }

  /* ── inbound: Telegram → Control Protocol ──────────────────────────── */

  private async onUpdate(update: TelegramUpdate): Promise<void> {
    if (update.callback_query) return this.onCallback(update.callback_query);
    if (update.stopped_message_generation) return this.onDraftStopped(update.stopped_message_generation);
    const message = update.message;
    if (!message?.text) return;

    // `Message.from` is optional in the schema (channel posts, anonymous admins).
    // Absent means there is nobody to authorise, so refuse.
    const from = message.from;
    if (!from) {
      this.logger.warn('ignoring a message with no sender');
      return;
    }

    const body = message.text.trim();
    if (!this.authorise(from.id, body, message.chat.id)) return;

    await this.handleCommand(body, message.chat.id, `telegram:${message.chat.id}:${message.message_id}`);
  }

  /**
   * Identity is pinned on the numeric id and nothing else: usernames are optional,
   * reassignable, and reclaimable by a stranger after release (ARCHITECTURE §5).
   */
  private authorise(userId: number, body: string, chatId: number): boolean {
    if (this.operatorId !== null) {
      if (userId === this.operatorId) {
        if (this.chatId !== chatId) this.rememberChat(chatId);
        return true;
      }
      // Say nothing: a bot that answers strangers is a bot that confirms it exists.
      this.logger.warn('ignoring a message from a non-Operator', { user_id: userId });
      return false;
    }

    if (!body.startsWith('/start')) return false;

    const elapsed = Date.now() - this.startedAt;
    if (elapsed > this.options.config.bootstrapWindowMs) {
      this.logger.error(
        'refusing to claim an Operator outside the bootstrap window; set connector.operatorId in the config file',
        { user_id: userId, window_ms: this.options.config.bootstrapWindowMs },
      );
      return false;
    }

    this.operatorId = userId;
    this.options.store.set(OPERATOR_KEY, String(userId));
    this.rememberChat(chatId);
    this.options.link.send(command({ type: 'inventory.query', request_id: newRequestId() }));
    this.logger.warn('claimed an Operator on first /start; pin this in the config file', { operator_id: userId });
    void this.reply(
      [
        this.h('bot.claimed', { product: b('Boss Agent'), node: this.options.config.nodeName }),
        this.h('telegram.claimedPin', { id: c(String(userId)), setting: c('connector.operatorId') }),
        '',
        this.h('bot.claimedHelp'),
      ].join('\n'),
    );
    return false;
  }

  private async handleCommand(body: string, chatId: number, receipt?: string): Promise<void> {
    const [head = ''] = body.split(/\s+/);
    // `/cmd@botname` is what a bot sees in a group.
    const verb = head.startsWith('/') ? head.split('@')[0]!.toLowerCase() : null;
    const argument = body.slice(head.length).trim();

    if (await this.settingsInbox.text(verb, argument, receipt)) return;
    if (await this.fileInbox.text(verb, argument)) return;
    if (await this.plans.text(verb, argument)) return;
    switch (verb) {
      case null:
        // Bare text is the commonest thing the Operator will send, and it starts a
        // task. There is no "current conversation" to send it to: every task is
        // answered on its own cards and nothing expects a reply once it is done.
        return this.startFromText(body);
      case '/start':
        this.rememberChat(chatId);
        this.options.link.send(command({ type: 'inventory.query', request_id: newRequestId() }));
        return void (await this.reply(this.h('bot.hello', { product: b('Boss Agent'), node: this.options.config.nodeName })));
      case '/help':
        return void (await this.reply(help(this.h)));
      case '/projects':
        return this.showProjects();
      case '/new':
      case '/task':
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
        return void (await this.reply(
          this.h('telegram.whoami', { id: c(this.operatorId === null ? this.t('bot.unset') : String(this.operatorId)), chat: c(String(chatId)) }),
        ));
      default:
        return void (await this.reply(this.h('bot.unknownCommand', { command: verb })));
    }
  }

  private async onCallback(query: { id: string; from: { id: number }; data?: string; message?: { message_id: number; chat: { id: number } } }): Promise<void> {
    // The presser, not the message author, and not the chat (ARCHITECTURE §5).
    const authorised = this.operatorId !== null && query.from.id === this.operatorId;
    const parsed = parseCallbackData(query.data ?? '');

    // Answer before doing anything else. The window is enforced server-side and is
    // roughly ten seconds; losing it leaves a spinner on the Operator's screen
    // (ARCHITECTURE §4.4).
    const acknowledgement = !authorised ? this.t('bot.notYourBot') : acknowledgementFor(parsed, this.i18n);
    await this.api.answerCallbackQuery({ callback_query_id: query.id, text: acknowledgement }).catch((error) => {
      if (error instanceof TelegramError && error.isStaleCallback) {
        this.logger.warn('a button press arrived too late to answer', { detail: error.description });
        return;
      }
      this.logger.warn('answerCallbackQuery failed', { error: String(error) });
    });

    if (!authorised) {
      this.logger.warn('ignoring a button press from a non-Operator', { user_id: query.from.id });
      return;
    }
    const planTap = /^p:(plan-[a-z0-9]{8}(?:~[a-z0-9-]+)?):(e|c)$/.exec(query.data ?? '');
    if (planTap) {
      await this.plans.respond(planTap[1]!, planTap[2] === 'e' ? 'execute' : 'continue_planning');
      return;
    }
    if (query.data?.startsWith('/files --ref ')) {
      void this.fileInbox.text('/files', query.data.slice(7));
      return;
    }
    if (!parsed) return;

    if (parsed.kind === 'expand') {
      await this.expand(parsed.approvalId, 'reply');
      return;
    }
    if (parsed.kind === 'start') {
      await this.startFromPending(parsed.key, parsed.index);
      return;
    }
    if (parsed.kind === 'choose') {
      await this.chooseInPicker(parsed.key, parsed.what === 'agent' ? { agent: parsed.index } : { mode: parsed.mode });
      return;
    }
    if (parsed.kind === 'kill') {
      this.options.link.send(command({ type: 'session.kill', session_id: parsed.sessionId }));
      return;
    }
    if (parsed.kind === 'interrupt') {
      this.interrupt(parsed.sessionId);
      return;
    }
    if (parsed.kind === 'clarify') {
      await this.onClarificationChoice(parsed.approvalId, parsed.questionIndex, parsed.choice);
      return;
    }

    const approval = this.approvals.get(parsed.approvalId);
    if (!approval) {
      await this.reply(this.h('bot.approvalGone', { id: c(parsed.approvalId) }));
      return;
    }
    this.options.link.send(
      command({
        type: 'approval.decide',
        session_id: approval.session_id,
        approval_id: parsed.approvalId,
        decision: parsed.decision,
        message: parsed.decision === 'deny' ? 'Denied from Telegram.' : null,
        answers: null,
        decided_by: `telegram:${query.from.id}`,
      }),
    );
  }

  /* ── commands ──────────────────────────────────────────────────────── */

  private async showPlan(value: IncomingPlan): Promise<void> {
    const { plan } = value;
    const key = `plan_card:${plan.plan_id}`;
    const previous = this.options.store.get(key);
    const body = this.planCard(value, this.t(plan.state === 'editing' ? 'plan.editing' : 'plan.ready'), [
      plan.state === 'editing' ? escapeHtml(this.t('plan.feedbackCommand', { id: plan.plan_id })) : '',
      !plan.capabilities.feedback ? escapeHtml(this.t('notice.planUnavailable')) : '',
    ]);
    const reply_markup: InlineKeyboardMarkup = { inline_keyboard: plan.state === 'pending' && plan.capabilities.execute ? [[
      { text: this.t('web.task.implement'), callback_data: `p:${plan.plan_id}:e` },
      { text: this.t('web.task.keepPlanning'), callback_data: `p:${plan.plan_id}:c` },
    ]] : [] };
    if (previous) await this.editText(Number(previous), body, 'plan', { reply_markup });
    else {
      // A plan too long for its card goes out whole before it.
      if (wholePlan(value) === null) await this.sendLongText(value.text, value.session_id, 'plan');
      const sent = await this.send(body, 'plan', { reply_markup });
      if (sent) this.options.store.set(key, String(sent.message_id));
    }
  }

  /** A plan's card: the plan itself where one message holds it, else the start of it. */
  private planCard(value: IncomingPlan, title: string, notes: string[] = []): string {
    return [bold(title), ...this.saidFirst(value.said), escapeHtml(this.labelFor(value.session_id)), ...(wholePlan(value) ?? renderMarkdown(value.plan.preview)),
      `<code>${escapeHtml(value.plan.plan_id)}</code>`, ...notes].filter(Boolean).join('\n\n');
  }

  /** The plan stays on its card, under what became of it: it may be nowhere else in the chat. */
  private async closePlan(value: IncomingPlan, message: string): Promise<void> {
    const key = `plan_card:${value.plan.plan_id}`;
    const previous = this.options.store.get(key);
    if (previous) await this.editText(Number(previous), this.planCard(value, message), 'plan', { reply_markup: { inline_keyboard: [] } });
    this.options.store.delete(key);
  }

  /** What the agent said right before it asked, at the top of what it asks (ADR-0052). */
  private saidFirst(said: string | null | undefined): string[] {
    return said ? [this.h('bot.internSays', { words: raw(renderMarkdown(said).join('\n')) })] : [];
  }

  private async showProjects(): Promise<void> {
    const result = await this.query<ProjectsResultEvent>('projects.query', 'projects.result');
    if (!result) return void (await this.reply(this.h('bot.daemonTimeout')));
    if (result.projects.length === 0) return void (await this.reply(this.h('bot.noProjects')));
    const lines = result.projects.map(
      (project) =>
        `• ${bold(projectDisplayName(project.name, project.cwd))} — <code>${escapeHtml(project.cwd)}</code>` +
        (project.repository ? `\n  ↳ <code>${escapeHtml(project.repository)}</code>${project.branch ? ` @ <code>${escapeHtml(project.branch)}</code>` : ''}` : '') +
        (project.description ? `\n  ${escapeHtml(project.description)}` : ''),
    );
    const title = bold(this.t('bot.projectsOn', { node: this.options.config.nodeName }));
    await this.reply([title, ...lines, '', this.h('bot.startOne')].join('\n'));
  }

  /**
   * `/new [project] [message]`. The first word is the Project, always.
   *
   * Not "the first word if it happens to name a Project": that needs a round-trip
   * to the Daemon before anything can start, and turns a typo into a task quietly
   * launched somewhere else. `/new` is the form where you say where; bare text is
   * the form where you do not.
   *
   * The name is passed through unvalidated because the Daemon owns the registry and
   * answers an unknown one with a `notice` — a Connector checking first would need
   * its own copy of the list, and would be wrong whenever the config changed.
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
    await this.reply(escapeHtml(this.t(problem.key, problem.params)));
  }

  /**
   * Starts a task from a bare description.
   *
   * With a `defaultProject` configured this is one message and no taps, and the
   * Daemon rather than the Connector decides whether that name still exists.
   */
  private async startTask(body: string, options: TaskOptions = { agent: null, mode: null }): Promise<void> {
    const text = body.trim();
    const preferred = this.options.config.defaultProject;
    if (preferred) return this.createTask(preferred, text, options);

    const result = await this.query<ProjectsResultEvent>('projects.query', 'projects.result');
    if (!result) return void (await this.reply(this.h('bot.daemonTimeout')));
    if (result.projects.length === 0) {
      return void (await this.reply(this.h('bot.noProjectsAddOne')));
    }
    const only = result.projects[0];
    if (result.projects.length === 1 && only) return this.createTask(only.name, text, options);
    await this.offerProjects(text, result.projects, options, result.agents ?? [], result.modes ?? {}, result.mode_defaults ?? {});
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
    text: string,
    projects: ProjectSummary[],
    options: TaskOptions,
    agents: string[],
    modes: Record<string, string[]>,
    modeDefaults: Record<string, string>,
  ): Promise<void> {
    const key = newApprovalId();
    const entry: PendingStart = {
      text,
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
    const message = await this.reply(this.pickerText(entry), { reply_markup: this.pickerKeyboard(key, entry) });
    entry.messageId = message?.message_id ?? null;
    this.pending.set(key, entry);
    this.savePending();
  }

  private pickerText(entry: PendingStart): string {
    const preview = `<i>${entry.text === '' ? this.h('bot.emptySession') : escapeHtml(ellipsise(entry.text, 160))}</i>`;
    const agent = pickerAgent(entry.agent, entry.projectAgents ?? []);
    const modes = agent ? entry.modes?.[agent] : undefined;
    const mode = entry.mode && modes
      ? resolveMode(modes, entry.mode) ?? entry.mode
      : entry.mode ?? (agent ? entry.modeDefaults?.[agent] ?? null : null);
    const runsOn = escapeHtml(describeRunsOn(this.i18n, entry.agent, mode, agent));
    return `${bold(this.t('bot.whichProject'))}\n${preview}\n\n${runsOn}\n${this.h('bot.pickerHint')}`;
  }

  /**
   * The Projects, then the agents and the modes to choose between: a tap on one of
   * those marks it and changes nothing else, and a tap on a Project starts the task.
   */
  private pickerKeyboard(key: string, entry: PendingStart): InlineKeyboardMarkup {
    const mark = (on: boolean, text: string) => (on ? `✓ ${text}` : text);
    const agents = entry.agents ?? [];
    const keyboard = rows(entry.projects.map((name, index) => ({ text: entry.projectLabels?.[index] ?? name, callback_data: `n:${key}:${index}` })));
    // One agent is no choice.
    if (agents.length > 1) {
      keyboard.push(agents.map((agent, index) => ({ text: mark(entry.agent === agent, this.agentName(agent)), callback_data: `g:${key}:${index}` })));
    }
    // The Modes of the agent the task will run on, and none while that is not one agent.
    // A button carries the Mode's own id, never its place in a list: a stale picker then
    // cannot pick a different Mode than the one it shows.
    const agent = pickerAgent(entry.agent, entry.projectAgents ?? []);
    const modes = agent ? (entry.modes?.[agent] ?? []) : [];
    if (agent && modes.length > 0) {
      const managed = entry.modeDefaults?.[agent] ?? null;
      const chosen = entry.mode ? resolveMode(modes, entry.mode) : managed;
      keyboard.push(
        ...rows([
          ...(managed ? [] : [{ text: mark(!entry.mode, this.t('common.mode.default')), callback_data: `m:${key}:` }]),
          ...modes.map((mode) => ({ text: mark(chosen === mode, modeName(this.i18n, agent, mode)), callback_data: `m:${key}:${mode}` })),
        ]),
      );
    }
    return { inline_keyboard: keyboard };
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
    if (entry.messageId !== null) await this.editText(entry.messageId, this.pickerText(entry), 'reply', { reply_markup: this.pickerKeyboard(key, entry) });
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
    if (entry.messageId !== null) {
      // Strip the buttons and record the choice, so the picker does not sit there
      // looking answerable next to the task it already started.
      await this.editText(entry.messageId, `${bold(this.t('bot.startingIn', { project }))}\n<i>${escapeHtml(ellipsise(entry.text, 160))}</i>`, 'reply');
    }
    this.createTask(project, entry.text, { agent: entry.agent ?? null, mode: entry.mode ?? null });
  }

  private async showStatus(): Promise<void> {
    // This Node's report is asked alongside, and waited on only briefly.
    const report = this.query<NodeResultEvent>('node.query', 'node.result', STATUS_REPORT_WAIT_MS);
    const result = await this.query<InventoryResultEvent>('inventory.query', 'inventory.result', 8_000, { includeExited: true });
    if (!result) return void (await this.reply(this.h('bot.daemonTimeout')));
    const lines = statusLines(
      { node: this.options.config.nodeName, sessions: result.sessions, approvals: result.approvals, report: (await report)?.report ?? null, nodes: result.nodes },
      { escape: escapeHtml, bold, code: (value) => c(value).markup },
      this.i18n,
    );
    await this.sendChunked(lines, 'reply');
  }


  /**
   * Sends a line-oriented listing in as many messages as it needs. Telegram
   * rejects an over-long message outright rather than truncating, and `send()`
   * swallows the rejection — so a big enough inventory would otherwise produce
   * no reply at all.
   */
  private async sendChunked(lines: string[], category: NotificationCategory): Promise<void> {
    let batch: string[] = [];
    let length = 0;
    for (const line of lines) {
      const visible = renderedLength(line) + 1;
      if (batch.length > 0 && length + visible > DEFAULT_LIMIT) {
        await this.send(batch.join('\n'), category);
        batch = [];
        length = 0;
      }
      batch.push(line);
      length += visible;
    }
    if (batch.length > 0) await this.send(batch.join('\n'), category);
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
      // How long is left matters more here than how long it has been waiting: this list
      // exists to be acted on, and one of these may have two minutes in it.
      const left =
        approval.expires_at === null
          ? ''
          : ` · ${bold(this.t('bot.left', { duration: formatAge(Math.max(approval.expires_at - now, 0), this.i18n) }))}`;
      const ago = this.h('bot.ago', { duration: formatAge(now - approval.requested_at, this.i18n) });
      lines.push(
        '',
        `<code>${escapeHtml(approval.approval_id)}</code> · ${approval.kind === 'clarification' ? '❓ ' : ''}${bold(headline)} · ${escapeHtml(this.labelFor(approval.session_id, approval.project))} · ${ago}${left}`,
        verbs,
      );
    }
    await this.sendChunked(lines, 'reply');
  }

  private async decideByText(argument: string, decision: ApprovalDecision): Promise<void> {
    const [approvalId = '', ...reason] = argument.split(/\s+/);
    if (!approvalId) {
      await this.reply(this.h('bot.usageDecide', { command: decision === 'deny' ? '/deny' : '/approve' }));
      return;
    }
    const approval = this.approvals.get(approvalId);
    if (!approval) {
      await this.reply(this.h('bot.notPending', { id: c(approvalId) }));
      return;
    }
    this.options.link.send(
      command({
        type: 'approval.decide',
        session_id: approval.session_id,
        approval_id: approvalId,
        decision,
        message: reason.length > 0 ? reason.join(' ') : null,
        answers: null,
        decided_by: `telegram:${this.operatorId ?? 'unknown'}`,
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
        decided_by: `telegram:${this.operatorId ?? 'unknown'}`,
      }),
    );
  }

  /**
   * `/kill [session]`. Without a target, offers the running ones.
   *
   * There is no "the current task" to fall back on any more, and guessing would
   * eventually kill the wrong one — silently, since nobody is watching a task they
   * fired and forgot.
   */
  private async killSession(argument: string): Promise<void> {
    const sessionId = argument.trim();
    if (sessionId) {
      this.options.link.send(command({ type: 'session.kill', session_id: sessionId }));
      return;
    }
    const result = await this.query<InventoryResultEvent>('inventory.query', 'inventory.result');
    if (!result) return void (await this.reply(this.h('bot.daemonTimeout')));
    const killable = result.sessions.filter((session) => sessionActions(session).kill);
    if (killable.length === 0) return void (await this.reply(this.h('bot.noControllableSession')));
    await this.reply(bold(this.t('bot.killWhich')), {
      reply_markup: {
        inline_keyboard: rows(
          killable.map((session) => ({
            text: label(session.session_id, session.project, session.title, this.i18n, session.cwd),
            callback_data: `k:${session.session_id}`,
          })),
        ),
      },
    });
  }

  /**
   * `/stop [session]`: end the Turn in flight and keep the task — unlike `/kill`,
   * which ends the task. The mandated text fallback for a draft's Stop button, and
   * the only Stop there is when drafts are unavailable.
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
    await this.reply(bold(this.t('bot.stopWhich')), {
      reply_markup: {
        inline_keyboard: rows(
          running.map((session) => ({
            text: label(session.session_id, session.project, session.title, this.i18n, session.cwd),
            callback_data: `s:${session.session_id}`,
          })),
        ),
      },
    });
  }

  private interrupt(sessionId: string): void {
    this.options.link.send(
      command({ type: 'turn.interrupt', session_id: sessionId, decided_by: `telegram:${this.operatorId ?? 'unknown'}` }),
    );
  }

  /**
   * The Stop button on a draft. The update names no sender, but a draft only exists
   * in a private chat, where the only person who can press anything is the other
   * party — so a private chat that is the Operator's, by their id or by being the chat
   * learned from their own messages, is as good as a checked sender (ARCHITECTURE §5).
   */
  private async onDraftStopped(stopped: MessageGenerationStopped): Promise<void> {
    const operatorsChat =
      stopped.chat.type === 'private' &&
      this.operatorId !== null &&
      (stopped.chat.id === this.operatorId || stopped.chat.id === this.chatId);
    if (!operatorsChat) {
      this.logger.warn('ignoring a Stop from a chat that is not the Operator', { chat_id: stopped.chat.id });
      return;
    }
    const sessionId = this.drafts.get(stopped.draft_id);
    if (!sessionId) {
      this.logger.debug('a Stop arrived for a draft that has already ended', { draft_id: stopped.draft_id });
      return;
    }
    this.endDraft(sessionId);
    this.interrupt(sessionId);
  }

  /** `category` is the tap's answer, or the request's when its card could not hold all of it. */
  private async expand(approvalId: string, category: NotificationCategory): Promise<void> {
    const approval = this.approvals.get(approvalId);
    if (!approval) return void (await this.reply(this.h('bot.approvalGone', { id: c(approvalId) })));
    const card = summariseTool(approval.tool_name, approval.tool_input, this.i18n);
    const chatId = this.chatId;
    if (chatId === null) return;
    await this.queue
      .run(chatId, () =>
        this.outbox.sendDocument({
          chat_id: chatId,
          filename: `approval-${approvalId}-${card.filename}`,
          content: approval.kind === 'approval' ? card.full : JSON.stringify({ tool_input: approval.tool_input, questions: approval.questions }, null, 2),
          caption: this.t('bot.expandCaption', { headline: card.headline, id: approvalId }),
        }, category),
      )
      .catch((error) => this.logger.warn('sendDocument failed', { error: String(error) }));
  }

  /* ── outbound: Control Protocol → Telegram ─────────────────────────── */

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

      case 'turn.started': {
        // No message announces it (ADR-0018, amended): a Turn starting asks nothing of the
        // Operator, and every prompt typed into a terminal starts one.
        this.turns.set(controlEvent.session_id, { turnId: controlEvent.turn_id, source: controlEvent.source, typing: null, draft: null });
        if (!controlEvent.observed && !this.beginDraft(controlEvent.session_id)) this.startTyping(controlEvent.session_id);
        break;
      }

      case 'turn.delta': {
        const draft = this.turns.get(controlEvent.session_id)?.draft;
        if (!draft) break;
        draft.text += controlEvent.text;
        draft.activity = null;
        draft.paused = false;
        this.scheduleDraft(controlEvent.session_id);
        break;
      }

      case 'turn.activity': {
        await this.words.activity(controlEvent);
        const draft = this.turns.get(controlEvent.session_id)?.draft;
        if (draft) {
          draft.activity = controlEvent.tool_name;
          draft.paused = false;
          this.scheduleDraft(controlEvent.session_id);
        } else {
          this.startTyping(controlEvent.session_id);
        }
        break;
      }

      case 'turn.output': {
        const state = this.turns.get(controlEvent.session_id);
        // This prose is about to be a real message, or none, so the preview of it is done.
        if (state?.draft) {
          state.draft.text = '';
          state.draft.activity = null;
        }
        await this.words.output(controlEvent);
        break;
      }

      case 'turn.completed':
      case 'session.settled': {
        const completed = turnCompletion(controlEvent, this.sessions.get(controlEvent.session_id)?.origin);
        if (!completed) break;
        this.stopTyping(controlEvent.session_id);
        this.endDraft(controlEvent.session_id);
        this.turns.delete(controlEvent.session_id);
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
          ...(bits.length > 0 ? [escapeHtml(bits.join(' · '))] : []),
        ].join(' · ');
        // Nobody is going to ask what happened, so this message has to say it.
        if (message.words) await this.sendLongText(message.words, controlEvent.session_id, message.category, header);
        else await this.send(header, message.category, {}, controlEvent.session_id);
        break;
      }

      case 'approval.requested': {
        if (this.operatorId === null || this.chatId === null) break;
        await this.sendApprovalCard({ ...controlEvent, said: await this.words.asked(controlEvent) });
        break;
      }

      case 'approval.decided': {
        const approval = this.approvals.get(controlEvent.approval_id);
        const card = this.cards.get(controlEvent.approval_id);
        this.approvals.delete(controlEvent.approval_id);
        this.answers.delete(controlEvent.approval_id);
        await this.retireCard(
          controlEvent.approval_id,
          controlEvent.outcome,
          controlEvent.decided_by,
          controlEvent.reason,
        );
        if (controlEvent.reason === 'agent_park_cap' && this.notifications.permits(controlEvent)) {
          await this.announceRanOutOfTime(controlEvent.approval_id, approval, card?.messageId ?? null, this.categoryOf(controlEvent));
        }
        break;
      }

      case 'approval.reminder': {
        if (!this.notifications.permits(controlEvent)) break;
        const approval = this.approvals.get(controlEvent.approval_id);
        const headline = approval ? this.headlineFor(approval) : null;
        const asking = approval !== undefined && approval.kind !== 'approval';
        const record = this.cards.get(controlEvent.approval_id);
        const remaining = controlEvent.expires_at === null ? null : Math.max(controlEvent.expires_at - Date.now(), 0);
        // A heartbeat that arrives with ninety seconds left is a different message from
        // one that arrives after an hour, and should not look the same.
        const urgent = remaining !== null && remaining <= 150_000;
        const left = remaining === null ? '' : ` · ${bold(this.t('bot.left', { duration: formatAge(remaining, this.i18n) }))}`;
        const waiting = this.h('bot.stillWaiting', { id: c(controlEvent.approval_id) });
        const old = this.h('bot.old', { duration: formatAge(controlEvent.age_ms, this.i18n) });
        await this.send(
          [
            `${urgent ? '⚠️' : '⏳'} ${waiting}${headline ? ` · ${bold(headline)}` : ''} · ${old}${left}`,
            asking ? this.h('bot.answerCommand', { id: controlEvent.approval_id }) : decideVerbs(controlEvent.approval_id),
          ].join('\n'),
          this.categoryOf(controlEvent),
          record ? { reply_to_message_id: record.messageId } : {},
        );
        break;
      }

      case 'session.exited': {
        await this.words.exited(controlEvent.session_id);
        this.stopTyping(controlEvent.session_id);
        this.endDraft(controlEvent.session_id);
        this.turns.delete(controlEvent.session_id);
        // Eviction, shutdown and a terminal simply being closed, or its agent simply
        // gone, are bookkeeping: the transcript survives either way and there is
        // nothing for the Operator to do. A crash or a kill is not, and still gets
        // said out loud.
        if (
          controlEvent.reason === 'evicted' ||
          controlEvent.reason === 'daemon_shutdown' ||
          controlEvent.reason === 'ended' ||
          controlEvent.reason === 'vanished'
        ) {
          this.logger.debug('Session went cold', { session_id: controlEvent.session_id, reason: controlEvent.reason });
          // An ended terminal Session is over for good; only evicted (resumable)
          // and shutdown (may come back) entries are worth keeping for labels.
          if (controlEvent.reason === 'ended' || controlEvent.reason === 'vanished') this.sessions.delete(controlEvent.session_id);
          break;
        }
        if (this.notifications.permits(controlEvent)) {
          const reason = this.i18n.has(`common.exitReason.${controlEvent.reason}`)
            ? this.t(`common.exitReason.${controlEvent.reason}`)
            : controlEvent.reason;
          await this.send(
            `🪦 ${bold(this.labelFor(controlEvent.session_id, controlEvent.source))} ${escapeHtml(reason)}${controlEvent.detail ? ` (${escapeHtml(controlEvent.detail)})` : ''}`,
            this.categoryOf(controlEvent),
          );
        }
        // Completed, crashed or killed: this Session is not coming back, so its
        // label entry must not accumulate forever in a long-lived Daemon.
        this.sessions.delete(controlEvent.session_id);
        break;
      }

      case 'notice': {
        if (!this.notifications.permits(controlEvent)) break;
        const icon = controlEvent.level === 'error' ? '⛔' : controlEvent.level === 'warn' ? '⚠️' : 'ℹ️';
        const source = controlEvent.source ? `[${escapeHtml(controlEvent.source)}] ` : '';
        await this.send(`${icon} ${source}${localiseMarkup(this.i18n, escapeHtml, controlEvent)}`, this.categoryOf(controlEvent));
        break;
      }

      default:
        break;
    }
    if (ended) await this.fileInbox.handle(controlEvent);
  }

  /**
   * The Operator's answer to a Clarification, accumulating one question at a time.
   *
   * In memory only, and that is not an oversight: a Daemon restart severs the hook's
   * socket, so the Clarification it belongs to is abandoned and its card retired
   * (ADR-0004). Persisting a half-finished answer would let one be completed against
   * a question nothing is still waiting on.
   */
  private answers = new Map<string, ClarificationProgress>();

  /**
   * A Clarification is not an Approval and must not look like one.
   *
   * Allow and Deny are not answers to "tabs or spaces?", and a card offering them
   * would be asking the Operator to guess which of them means what. The agent
   * supplied the options; those are the buttons.
   */
  private async sendClarificationCard(approval: ApprovalRequestedEvent, questions: ClarificationQuestion[]): Promise<void> {
    this.approvals.set(approval.approval_id, approval);
    this.answers.set(approval.approval_id, {
      chosen: questions.map(() => []),
      committed: questions.map(() => false),
    });
    this.stopTyping(approval.session_id);
    const category = this.categoryOf(approval);
    const message = await this.send(this.clarificationHtml(approval, questions), category, {
      reply_markup: this.clarificationKeyboard(approval.approval_id, questions, 0, []),
    });
    if (message) {
      this.cards.set(approval.approval_id, {
        chatId: message.chat.id,
        messageId: message.message_id,
        html: this.clarificationHtml(approval, questions),
        category,
      });
      this.saveCards();
    }
    const prose = [formMessage(approval), ...questions.flatMap((question) => [question.question, ...question.options.map((option) => option.description ?? '')])].join('\n\n');
    if (message && prose.length > DEFAULT_LIMIT) await this.expand(approval.approval_id, category);
  }

  private clarificationHtml(approval: AskedRequest, questions: ClarificationQuestion[]): string {
    const progress = this.answers.get(approval.approval_id);
    const chosen = progress?.chosen ?? [];
    const committed = progress?.committed ?? [];
    const index = questions.findIndex((_, at) => !committed[at]);
    const form = approval.kind === 'elicitation';
    const lines = form
      ? [
          `📝 ${bold(this.t('bot.formFrom', { server: this.formServer(approval) }))} · ${bold(this.labelFor(approval.session_id, approval.project))}`,
          ...this.saidFirst(approval.said),
          ...renderMarkdown(prosePreview(formMessage(approval), 600)),
          '',
        ]
      : [`❓ ${bold(this.t('bot.askingYou'))} · ${bold(this.labelFor(approval.session_id, approval.project))}`, ...this.saidFirst(approval.said), ''];
    // Everything agent-authored is clamped: Telegram rejects over-long messages
    // outright rather than truncating, and a dropped card is a Parked Session
    // the Operator never hears about.
    questions.forEach((question, at) => {
      const picked = chosen[at] ?? [];
      const marker = committed[at] ? '✅' : at === index ? '▶️' : '•';
      lines.push(`${marker} ${bold(ellipsise(question.header, 120))}`);
      if (at === index || picked.length > 0) lines.push(...renderMarkdown(prosePreview(question.question, 500)));
      if (picked.length > 0) lines.push(`   <i>${escapeHtml(ellipsise(picked.join(', '), 300))}</i>`);
    });
    const current = questions[index];
    if (current) {
      for (const option of current.options) {
        if (option.description) {
          lines.push(bold(ellipsise(option.label, 100)), ...renderMarkdown(prosePreview(option.description, 200)));
        }
      }
      const window =
        approval.expires_at === null
          ? this.h('bot.mayStopWaiting')
          : this.h('bot.answerableFor', { duration: formatAge(roundToMinute(approval.expires_at - Date.now()), this.i18n) });
      const footer = ['', `<i>${window} ${this.h('bot.restartLoss')}</i>`];
      if (current.freeText) {
        // A field that wants typing has no buttons to press; this line is the answer.
        footer.push(this.h('bot.replyWith', { id: approval.approval_id, what: current.freeText }));
      } else if (!form) {
        // Free text is not a fallback here so much as a first-class answer: the agent's
        // own dialog offers "Type something", so none of the options may be right.
        footer.push(this.h('bot.ownWords', { id: approval.approval_id }));
      }
      return `${truncateHtml(lines.join('\n'), DEFAULT_LIMIT - renderedLength(footer.join('\n')) - 1)}\n${footer.join('\n')}`;
    }
    return truncateHtml(lines.join('\n'), DEFAULT_LIMIT);
  }

  private clarificationKeyboard(
    approvalId: string,
    questions: ClarificationQuestion[],
    questionIndex: number,
    picked: string[],
  ): InlineKeyboardMarkup {
    const question = questions[questionIndex];
    if (!question) return { inline_keyboard: [] };
    if (this.approvals.get(approvalId)?.kind === 'elicitation') return this.formKeyboard(approvalId, question, questionIndex, picked);
    const buttons = question.options.map((option, at) => ({
      text: picked.includes(option.label) ? `✓ ${option.label}` : option.label,
      callback_data: `q:${approvalId}:${questionIndex}:${at}`,
    }));
    const keyboard = rows(buttons);
    // A multi-select question cannot know it is finished, so it needs a full stop.
    if (question.multiSelect) {
      keyboard.push([{ text: `✅ ${this.t('bot.button.thatsAll')}`, callback_data: `q:${approvalId}:${questionIndex}:done` }]);
    }
    keyboard.push([{ text: `🚫 ${this.t('bot.button.skip')}`, callback_data: `q:${approvalId}:${questionIndex}:skip` }]);
    return { inline_keyboard: keyboard };
  }

  /**
   * A form's keyboard. Unlike the agent's own questions, a form has fields that may be
   * left blank and a server that can be told no: Skip moves past an optional field, and
   * Decline refuses the whole form — which is not the same as answering it emptily.
   */
  private formKeyboard(approvalId: string, question: ClarificationQuestion, questionIndex: number, picked: string[]): InlineKeyboardMarkup {
    const keyboard = rows(
      question.options.map((option, at) => ({
        text: picked.includes(option.label) ? `✓ ${option.label}` : option.label,
        callback_data: `q:${approvalId}:${questionIndex}:${at}`,
      })),
    );
    if (question.multiSelect) {
      keyboard.push([{ text: `✅ ${this.t('bot.button.thatsAll')}`, callback_data: `q:${approvalId}:${questionIndex}:done` }]);
    }
    const last: InlineKeyboardButton[] = [];
    if (question.required === false) last.push({ text: `⏭ ${this.t('bot.button.skip')}`, callback_data: `q:${approvalId}:${questionIndex}:skip` });
    last.push({ text: `🚫 ${this.t('bot.button.decline')}`, callback_data: `q:${approvalId}:${questionIndex}:decline` });
    keyboard.push(last);
    return { inline_keyboard: keyboard };
  }

  /**
   * One tap on a Clarification.
   *
   * Single-select advances immediately; multi-select toggles and waits for "That's
   * all". Either way the decision is only sent once every question has an answer,
   * because the agent asked them as one tool call and gets one reply.
   */
  private async onClarificationChoice(
    approvalId: string,
    questionIndex: number,
    choice: number | 'done' | 'skip' | 'decline',
  ): Promise<void> {
    const approval = this.approvals.get(approvalId);
    const questions = approval?.questions;
    const progress = this.answers.get(approvalId);
    if (!approval || !questions || !progress) {
      await this.reply(this.h('bot.questionGone'));
      return;
    }
    const question = questions[questionIndex];
    if (!question) return;
    const { chosen, committed } = progress;
    const form = approval.kind === 'elicitation';

    if (choice === 'decline') {
      this.answers.delete(approvalId);
      this.options.link.send(
        command({
          type: 'approval.decide',
          session_id: approval.session_id,
          approval_id: approvalId,
          decision: 'deny',
          message: 'Declined from Telegram.',
          answers: null,
          decided_by: `telegram:${this.operatorId ?? 'unknown'}`,
        }),
      );
      return;
    }
    if (choice === 'skip' && form) {
      // One optional field left blank; the rest of the form still wants answering.
      if (question.required !== false) return;
      chosen[questionIndex] = [];
      committed[questionIndex] = true;
      return this.advance(approval, questions, progress);
    }
    if (choice === 'skip') {
      // Deliberately answering nothing at all, which the hook renders as an explicit
      // "the Operator declined" rather than as silence the model has to interpret.
      this.answers.delete(approvalId);
      await this.sendAnswer(approval, questions.map(() => []));
      return;
    }
    if (typeof choice === 'number') {
      const option = question.options[choice];
      if (!option) return;
      const current = chosen[questionIndex] ?? [];
      chosen[questionIndex] = question.multiSelect
        ? current.includes(option.label)
          ? current.filter((label) => label !== option.label)
          : [...current, option.label]
        : [option.label];
      // One tap answers a single-select. A multi-select stays open for more
      // toggles — having picks is not the same as being finished — and commits
      // only on "That's all".
      if (!question.multiSelect) committed[questionIndex] = true;
    }
    if (choice === 'done') {
      // `done` on an empty multi-select would send an answer nobody gave.
      if ((chosen[questionIndex] ?? []).length === 0) return;
      committed[questionIndex] = true;
    }
    await this.advance(approval, questions, progress);
  }

  /** Sends the answer once every question is committed, else redraws the card at the next one. */
  private async advance(approval: ApprovalRequestedEvent, questions: ClarificationQuestion[], progress: ClarificationProgress): Promise<void> {
    const approvalId = approval.approval_id;
    const { chosen, committed } = progress;
    const next = questions.findIndex((_, at) => !committed[at]);
    if (next === -1) {
      // Record the final state before the answer goes: the retire edit re-renders
      // from `record.html`, and stale HTML would erase the recorded answers.
      const record = this.cards.get(approvalId);
      if (record) {
        record.html = this.clarificationHtml(approval, questions);
        this.saveCards();
      }
      this.answers.delete(approvalId);
      await this.sendAnswer(approval, chosen);
      return;
    }
    // More to ask, or a multi-select still being built: redraw where we are.
    const record = this.cards.get(approvalId);
    if (record) {
      const html = this.clarificationHtml(approval, questions);
      record.html = html;
      this.saveCards();
      await this.editText(record.messageId, html, cardCategory(record), {
        reply_markup: this.clarificationKeyboard(approvalId, questions, next, chosen[next] ?? []),
      });
    }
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
        decided_by: `telegram:${this.operatorId ?? 'unknown'}`,
      }),
    );
  }

  /** `/answer <id> <words>` — for when none of the agent's options is the answer. */
  private async answerByText(argument: string): Promise<void> {
    const [approvalId = '', ...words] = argument.trim().split(/\s+/);
    const approval = approvalId ? this.approvals.get(approvalId) : undefined;
    const questions = approval?.questions;
    const progress = this.answers.get(approvalId);
    if (!approval || !questions) {
      await this.reply(this.h('bot.usageAnswer'));
      return;
    }
    // Answered already, and the Daemon has yet to say so.
    if (!progress) return void (await this.reply(this.h('bot.questionGone')));
    const said = words.join(' ').trim();
    if (said === '') return void (await this.reply(this.h('bot.usageAnswerShort')));
    // The words fill the question the card has up — the first not yet committed — and
    // only that one: the others keep what was tapped, and are still asked. On the
    // agent's own multi-select they join the picks; a form's field is just the words.
    const form = approval.kind === 'elicitation';
    const at = progress.committed.findIndex((done) => !done);
    const question = questions[at];
    if (!question) return;
    const picked = progress.chosen[at] ?? [];
    progress.chosen[at] = question.multiSelect && !form ? [...picked.filter((label) => label !== said), said] : [said];
    progress.committed[at] = true;
    const next = questions[progress.committed.findIndex((done) => !done)];
    await this.advance(approval, questions, progress);
    // The card is edited in place, which notifies nobody, and may be well up the chat
    // from where the words were typed; so say what happened down here.
    if (next && !form) {
      await this.reply(this.h('bot.answerNoted', { header: b(ellipsise(question.header, 120)), next: b(ellipsise(next.header, 120)) }));
    }
  }

  private async sendApprovalCard(approval: AskedRequest): Promise<void> {
    if (approval.kind !== 'approval' && approval.questions && approval.questions.length > 0) {
      return this.sendClarificationCard(approval, approval.questions);
    }
    this.approvals.set(approval.approval_id, approval);
    this.stopTyping(approval.session_id);
    const card = summariseTool(approval.tool_name, approval.tool_input, this.i18n);

    const header = [
      `⏸️ ${bold(this.t('bot.approvalNeeded'))} · ${bold(this.labelFor(approval.session_id, approval.project))}`,
      ...this.saidFirst(approval.said),
      `${bold(card.headline)}`,
    ].join('\n');
    // The old footer said the buttons never expire. Telegram's do not; the agent's
    // patience does, and it is the shorter of the two by a wide margin (ADR-0004).
    const window =
      approval.expires_at === null
        ? this.h('bot.noDeadline')
        : this.h('bot.answerableUntil', { duration: formatAge(roundToMinute(approval.expires_at - Date.now()), this.i18n) });
    const footer = `\n<i>${window} ${this.h('bot.restartLoss')}</i>\n${decideVerbs(approval.approval_id)}`;

    const blocks: Block[] = [...card.blocks];
    const body = renderBlocks(blocks, DEFAULT_LIMIT - header.length - footer.length - 32);
    // Explicit separator: renderBlocks drops an empty piece entirely, so an
    // empty-text spacer block never produced one and the headline ran straight
    // into the body.
    const html = `${header}${body[0] ? `\n${body[0]}` : ''}${footer}`;

    const category = this.categoryOf(approval);
    const message = await this.send(html, category, { reply_markup: this.approvalKeyboard(approval.approval_id, approval.session_scope !== false) });
    if (message) {
      this.cards.set(approval.approval_id, { chatId: message.chat.id, messageId: message.message_id, html, category });
      this.saveCards();
    }
    // Anything that did not fit goes as a file rather than as a second card.
    if (body.length > 1) {
      await this.expand(approval.approval_id, category);
    }
  }

  /**
   * Three buttons, not two.
   *
   * Binary approval trains people to spam Allow, which is the failure mode this
   * whole product is supposed to remove (ARCHITECTURE §4.7). "Allow for this Session" is
   * free because the agent offers the permission update itself — and so is shown only
   * where it did (`session_scope`): with no offer there is nothing for it to mean, and
   * Boss Agent does not quietly make it mean "once" (ADR-0011).
   */
  private approvalKeyboard(approvalId: string, sessionScope: boolean): InlineKeyboardMarkup {
    const style = (value: InlineKeyboardButton['style'], button: InlineKeyboardButton): InlineKeyboardButton =>
      this.options.config.buttonStyles ? { ...button, style: value } : button;
    return {
      inline_keyboard: [
        [
          style('success', { text: `✅ ${this.t('bot.button.allowOnce')}`, callback_data: `a:${approvalId}:o` }),
          style('danger', { text: `⛔ ${this.t('bot.button.deny')}`, callback_data: `a:${approvalId}:d` }),
        ],
        ...(sessionScope ? [[style('primary', { text: `🔓 ${this.t('bot.button.allowSession')}`, callback_data: `a:${approvalId}:s` })]] : []),
        [{ text: `🔍 ${this.t('bot.button.expand')}`, callback_data: `x:${approvalId}` }],
      ],
    };
  }

  /**
   * The one abandonment that has to interrupt.
   *
   * Every outcome is reported by editing the card, and an edited message raises no
   * notification on the Operator's phone. That is right when they are the one who
   * decided, and wrong here, because nobody did: the agent gave up waiting, the tool
   * was refused without a refusal, and the card would quietly grow a verdict it never
   * received. Sent as a reply to the card, so it lands in context.
   */
  private async announceRanOutOfTime(
    approvalId: string,
    approval: ApprovalRequestedEvent | undefined,
    cardMessageId: number | null,
    category: NotificationCategory,
  ): Promise<void> {
    const headline = approval ? this.headlineFor(approval) : null;
    const lines = [
      `⌛ ${bold(this.t('bot.ranOutOfTime'))} · <code>${escapeHtml(approvalId)}</code>${headline ? ` · ${bold(headline)}` : ''}`,
      this.h('bot.ranOutExplain'),
    ];
    // The explicitly observed answer surface determines local fallback.
    if (approval?.terminal_prompt === true) {
      lines.push(this.h('bot.ranOutTerminal', { label: b(this.labelFor(approval.session_id)) }));
    } else if (approval) {
      const who = { label: b(this.labelFor(approval.session_id)) };
      lines.push(approval.terminal_prompt === undefined ? this.h('bot.ranOutUnknown', who)
        : approval.kind !== 'approval' ? this.h('bot.ranOutGaveUp', who) : this.h('bot.ranOutRefused', who));
    }
    await this.send(lines.join('\n'), category, cardMessageId === null ? {} : { reply_to_message_id: cardMessageId });
  }

  private async retireCard(
    approvalId: string,
    outcome: string,
    decidedBy: string | null,
    reason: ApprovalAbandonReason | null = null,
  ): Promise<void> {
    const record = this.cards.get(approvalId);
    this.cards.delete(approvalId);
    this.saveCards();
    if (!record) return;
    // The reason is what the Operator actually needs: "abandoned" alone tells them an
    // agent's own deadline and a Session they killed themselves are the same event.
    const verdict = escapeHtml(verdictFor(outcome, reason, this.i18n));
    const by = decidedBy ? ` (${escapeHtml(decidedBy)})` : '';
    const footer = `${verdict}${by}`;
    await this.queue
      .run(record.chatId, () =>
        this.outbox.editMessageText({
          chat_id: record.chatId,
          message_id: record.messageId,
          text: `${truncateHtml(record.html, DEFAULT_LIMIT - renderedLength(footer) - 2)}\n\n${footer}`,
          parse_mode: 'HTML',
          // Omitting reply_markup strips the buttons. There is no documented time
          // limit on a bot editing its own message.
          link_preview_options: { is_disabled: true },
        }, cardCategory(record)),
      )
      .catch((error) => this.logger.warn('could not update the Approval card', { approval_id: approvalId, error: String(error) }));
  }

  private async retireStaleCards(): Promise<void> {
    const stale = [...this.cards.keys()];
    for (const approvalId of stale) {
      await this.retireCard(approvalId, 'stale', null);
    }
    if (stale.length > 0) this.logger.info('retired Approval cards left over from a previous run', { count: stale.length });
  }

  /* ── sending ───────────────────────────────────────────────────────── */

  private async sendLongText(body: string, sessionId: string, category: NotificationCategory, header?: string): Promise<void> {
    const chatId = this.chatId;
    if (chatId === null) return;
    const prefix = header === undefined ? '' : `${header}\n\n`;
    if (body.length > this.options.config.documentThresholdChars) {
      // Never paginate something huge across ten messages: it exhausts the
      // per-chat rate budget and is unreadable anyway.
      const head = body.slice(0, 900);
      await this.sendProse(`${prefix}${renderMarkdown(head).join('\n\n')}\n\n<i>${this.h('bot.moreAttached', { count: body.length - head.length })}</i>`, category, header === undefined ? undefined : sessionId);
      await this.queue
        .run(chatId, () =>
          this.outbox.sendDocument({
            chat_id: chatId,
            filename: `${abbreviateSessionId(sessionId)}-output.md`,
            content: body,
            caption: this.t('bot.fullOutput', { label: this.labelFor(sessionId) }),
          }, category),
        )
        .catch((error) => this.logger.warn('sendDocument failed', { error: String(error) }));
      return;
    }
    // The header rides on the first chunk only; repeating "✅ Done" above every
    // page of a long answer would read as several finished tasks.
    let first = true;
    // Leave room for a later Title, including its HTML entities, without losing prose.
    const titleRoom = header === undefined ? 0 : SESSION_TITLE_MAX * 6;
    for (const chunk of renderMarkdown(body, DEFAULT_LIMIT - prefix.length - titleRoom)) {
      await this.sendProse(first ? `${prefix}${chunk}` : chunk, category, first && header !== undefined ? sessionId : undefined);
      first = false;
    }
  }

  /**
   * The agent's Markdown, rendered, with a way back: should Telegram refuse the
   * formatting, the same words go again with the tags taken out, so a markup mistake
   * costs the Operator the bold and never the answer.
   */
  private async sendProse(html: string, category: NotificationCategory, completionSessionId?: string): Promise<void> {
    if (await this.send(html, category, {}, completionSessionId)) return;
    const bare = html.replace(/<[^>]*>/g, '');
    if (bare !== html && this.chatId !== null) await this.send(bare, category, {}, completionSessionId);
  }


  private async send(html: string, category: NotificationCategory, extra: Partial<SendMessageParams> = {}, completionSessionId?: string): Promise<{ message_id: number; chat: { id: number } } | null> {
    const chatId = this.chatId;
    if (chatId === null) {
      this.logger.debug('dropping a message: no chat learned yet', { preview: ellipsise(html, 80) });
      return null;
    }
    try {
      const sent = await this.queue.run(chatId, () =>
        this.outbox.sendMessage({
          chat_id: chatId,
          text: html,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
          ...extra,
        }, category),
      );
      if (completionSessionId) this.completions.remember(completionSessionId, this.labelFor(completionSessionId), {
        chatId: sent.chat.id, messageId: sent.message_id, html, category,
      });
      return sent;
    } catch (error) {
      this.logger.warn('sendMessage failed', { error: String(error), preview: ellipsise(html, 80) });
      return null;
    }
  }

  /** An answer to the Operator's own command or tap, which is always sent (ADR-0044). */
  private reply(html: string, extra: Partial<SendMessageParams> = {}): Promise<{ message_id: number; chat: { id: number } } | null> {
    return this.send(html, 'reply', extra);
  }

  private async retitleCompletion(sessionId: string): Promise<void> {
    const record = this.completions.get(sessionId);
    const label = this.labelFor(sessionId);
    if (!record || record.label === label || record.message.chatId !== this.chatId) return;
    const { html, chatId, messageId, category } = record.message;
    const at = html.indexOf('\n');
    const header = at < 0 ? html : html.slice(0, at);
    const formatted = header.includes(bold(record.label));
    const old = formatted ? bold(record.label) : escapeHtml(record.label);
    if (!header.includes(old)) return;
    const updated = header.replace(old, () => formatted ? bold(label) : escapeHtml(label)) + (at < 0 ? '' : html.slice(at));
    try {
      // A message kept from before categories was a completion's, nearly always one that was done.
      await this.queue.run(chatId, () => this.outbox.editMessageText({
        chat_id: chatId, message_id: messageId, text: updated, parse_mode: 'HTML', link_preview_options: { is_disabled: true },
      }, isNotificationCategory(category) ? category : 'done'));
      this.completions.remember(sessionId, label, { ...record.message, html: updated }, record.at);
    } catch (error) {
      this.logger.warn('could not update a completed Session\'s name', { session_id: sessionId, error: String(error) });
    }
  }

  /**
   * Keeps a "typing" indicator alive for the length of a Turn. The indicator lasts
   * about five seconds, so it needs refreshing; it is the MVP's stand-in for
   * streaming (ARCHITECTURE §6).
   */
  private startTyping(sessionId: string): void {
    const chatId = this.chatId;
    if (chatId === null) return;
    const state = this.turns.get(sessionId);
    if (!state || state.typing) return;
    const ping = () => void this.api.sendChatAction(chatId, 'typing').catch(() => {});
    ping();
    const timer = setInterval(ping, 4_000);
    timer.unref();
    state.typing = timer;
  }

  /** Also pauses a draft: the callers are the places the Turn stops to wait on the Operator. */
  private stopTyping(sessionId: string): void {
    const state = this.turns.get(sessionId);
    if (state?.typing) {
      clearInterval(state.typing);
      state.typing = null;
    }
    if (state?.draft) state.draft.paused = true;
  }

  /**
   * Starts drafting a Turn, with an empty draft straight away: Telegram shows that as
   * "Thinking…" with the Stop button, so the task is stoppable from its first second
   * rather than from its first word. False when drafts are not available here, or what
   * they show is switched off.
   */
  private beginDraft(sessionId: string): boolean {
    const state = this.turns.get(sessionId);
    const chatId = this.chatId;
    // Drafts exist only in private chats, whose ids are positive; a group's are not.
    if (!state || this.draftsUnavailable || chatId === null || chatId <= 0 || !this.notifications.allows('progress')) return false;
    const draft: DraftState = {
      id: this.nextDraftId++,
      text: '',
      activity: null,
      paused: false,
      lastSentAt: 0,
      throttle: null,
      keepAlive: null,
      inFlight: false,
      dirty: false,
    };
    state.draft = draft;
    this.drafts.set(draft.id, sessionId);
    draft.keepAlive = setInterval(() => {
      if (!draft.paused) this.scheduleDraft(sessionId);
    }, DRAFT_KEEPALIVE_MS);
    draft.keepAlive.unref();
    this.scheduleDraft(sessionId);
    return true;
  }

  private scheduleDraft(sessionId: string): void {
    const draft = this.turns.get(sessionId)?.draft;
    if (!draft || draft.throttle) return;
    const wait = Math.max(0, draft.lastSentAt + DRAFT_THROTTLE_MS - Date.now());
    draft.throttle = setTimeout(() => {
      draft.throttle = null;
      void this.flushDraft(sessionId, draft);
    }, wait);
    draft.throttle.unref();
  }

  private async flushDraft(sessionId: string, draft: DraftState): Promise<void> {
    const chatId = this.chatId;
    if (chatId === null || this.turns.get(sessionId)?.draft !== draft) return;
    // Asked of every draft, as of every message: switched off mid-Turn, the preview stops,
    // and the Turn shows as typing, as one started with progress off does.
    if (!this.notifications.allows('progress')) {
      this.endDraft(sessionId);
      if (!draft.paused) this.startTyping(sessionId);
      return;
    }
    if (draft.inFlight) {
      draft.dirty = true;
      return;
    }
    draft.inFlight = true;
    draft.dirty = false;
    draft.lastSentAt = Date.now();
    // Rendered as the message it will become. All of the prose is read, not just its
    // tail, so a fence opened above the cut is still known for one; the draft then
    // shows the last page, which is where the agent is writing.
    const source = this.turns.get(sessionId)?.source;
    const header = source ? bold(this.labelFor(sessionId, source)) : '';
    const pages = draft.text.trim() ? renderMarkdown(draft.text, DEFAULT_LIMIT - DRAFT_ACTIVITY_ROOM - header.length - 4) : [];
    const prose = pages.length > 1 ? `…\n${pages.at(-1)!}` : (pages[0] ?? '');
    const parts = [header, prose, draft.activity ? `<i>⚙️ ${escapeHtml(draft.activity)}…</i>` : ''];
    try {
      await this.outbox.sendMessageDraft({
        chat_id: chatId,
        draft_id: draft.id,
        text: parts.filter(Boolean).join('\n\n'),
        parse_mode: 'HTML',
        can_stop: true,
      }, 'progress');
    } catch (error) {
      if (error instanceof TelegramError && error.statusCode === 400) {
        // Not a private chat, or a server that predates drafts: either way, every
        // later Turn would fail the same way. Fall back to typing for good.
        this.logger.warn('this chat does not take message drafts; falling back to a typing indicator', {
          detail: error.description,
        });
        this.draftsUnavailable = true;
        this.endDraft(sessionId);
        this.startTyping(sessionId);
        return;
      }
      this.logger.debug('sendMessageDraft failed', { error: String(error) });
    } finally {
      draft.inFlight = false;
    }
    if (draft.dirty) this.scheduleDraft(sessionId);
  }

  private endDraft(sessionId: string): void {
    const state = this.turns.get(sessionId);
    const draft = state?.draft;
    if (!state || !draft) return;
    if (draft.throttle) clearTimeout(draft.throttle);
    if (draft.keepAlive) clearInterval(draft.keepAlive);
    this.drafts.delete(draft.id);
    state.draft = null;
  }

  /* ── plumbing ──────────────────────────────────────────────────────── */

  /** The category of the message `event` makes; only events that make one are asked. */
  private categoryOf(event: ControlEvent): NotificationCategory {
    return this.notifications.category(event) ?? 'info';
  }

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

  /** `category` is the edited message's, which an edit keeps. */
  private async editText(messageId: number, html: string, category: NotificationCategory, extra: { reply_markup?: InlineKeyboardMarkup } = {}): Promise<void> {
    const chatId = this.chatId;
    if (chatId === null) return;
    await this.queue
      .run(chatId, () =>
        this.outbox.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: html,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
          ...extra,
        }, category),
      )
      .catch((error) => this.logger.warn('could not edit a message', { message_id: messageId, error: String(error) }));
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

  private rememberChat(chatId: number): void {
    if (this.chatId === chatId) return;
    this.chatId = chatId;
    this.options.store.set(CHAT_KEY, String(chatId));
    this.logger.info('learned the Operator chat', { chat_id: chatId });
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

/** The plan as its card holds it, or null when it is too long for one message. */
function wholePlan(value: IncomingPlan): string[] | null {
  const pages = renderMarkdown(value.text, DEFAULT_LIMIT - PLAN_CARD_ROOM);
  return pages.length > 1 ? null : pages;
}

/** What the spinner says when a button is pressed, before any work is done. */
function acknowledgementFor(parsed: CallbackAction | null, { t }: BossTranslator): string {
  if (!parsed) return t('bot.ack.unrecognised');
  switch (parsed.kind) {
    case 'expand':
      return t('bot.ack.expand');
    case 'start':
      return t('bot.ack.starting');
    case 'choose':
      return t('bot.ack.optionSet');
    case 'kill':
      return t('bot.ack.stopping');
    case 'interrupt':
      return t('bot.ack.interrupting');
    case 'clarify':
      return parsed.choice === 'skip' ? t('bot.ack.skipped') : parsed.choice === 'decline' ? t('bot.ack.declined') : t('bot.ack.noted');
    case 'decision':
      return t(`bot.ack.${parsed.decision}`);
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

function help(h: TranslateMarkup<Parameters<BossTranslator['t']>[0]>): string {
  return [
    `${bold('Boss Agent')}`,
    '',
    h('bot.help.intro', { justType: raw(`<b>${h('bot.help.justType')}</b>`) }),
    '',
    h('bot.help.new'),
    h('bot.help.flags'),
    h('bot.help.projects'),
    h('files.usage'),
    h('bot.help.status'),
    h('bot.help.pending'),
    h('bot.help.decide'),
    h('bot.help.answer'),
    h('bot.help.cancel'),
    h('bot.help.stop'),
    h('settings.usage'),
    h('bot.help.kill'),
    h('telegram.helpWhoami'),
  ].join('\n');
}

/** Commands are not translated: `/approve` is what the Operator has to type. */
function decideVerbs(approvalId: string): string {
  return `/approve ${escapeHtml(approvalId)} · /deny ${escapeHtml(approvalId)}`;
}

/** A parameter shown bold, or as code: markup built here, so `raw()` is safe. */
function b(value: string): Markup {
  return raw(bold(value));
}

function c(value: string): Markup {
  return raw(`<code>${escapeHtml(value)}</code>`);
}

export type CallbackAction =
  | { kind: 'decision'; approvalId: string; decision: ApprovalDecision }
  | { kind: 'expand'; approvalId: string }
  | { kind: 'start'; key: string; index: number }
  | { kind: 'choose'; key: string; what: 'agent'; index: number }
  | { kind: 'choose'; key: string; what: 'mode'; mode: string | null }
  | { kind: 'kill'; sessionId: string }
  | { kind: 'interrupt'; sessionId: string }
  | { kind: 'clarify'; approvalId: string; questionIndex: number; choice: number | 'done' | 'skip' | 'decline' };

/**
 * `a:<id>:o|s|d` decides, `x:<id>` expands, `n:<key>:<i>` starts a task in the i-th
 * offered Project, `g:<key>:<i>` chooses its agent and `m:<key>:<mode>` its Mode — empty for the agent's default — `k:<session>` kills one, `s:<session>` stops its Turn,
 * `q:<id>:<question>:<option|done|skip>`
 * answers a Clarification. All well inside the 64-byte cap — which
 * is why `n:` carries a key into the pending table rather than the prompt itself.
 */
export function parseCallbackData(data: string): CallbackAction | null {
  const parts = data.split(':');
  if (parts[0] === 'x' && parts[1]) return { kind: 'expand', approvalId: parts[1] };
  if (parts[0] === 'k' && parts[1]) return { kind: 'kill', sessionId: parts[1] };
  if (parts[0] === 's' && parts[1]) return { kind: 'interrupt', sessionId: parts[1] };
  if (parts[0] === 'q' && parts[1] && parts[2] && parts[3]) {
    const questionIndex = Number(parts[2]);
    if (!Number.isInteger(questionIndex) || questionIndex < 0) return null;
    if (parts[3] === 'done' || parts[3] === 'skip' || parts[3] === 'decline') {
      return { kind: 'clarify', approvalId: parts[1], questionIndex, choice: parts[3] };
    }
    const choice = Number(parts[3]);
    if (Number.isInteger(choice) && choice >= 0) return { kind: 'clarify', approvalId: parts[1], questionIndex, choice };
  }
  if (parts[0] === 'n' && parts[1] && parts[2]) {
    const index = Number(parts[2]);
    if (Number.isInteger(index) && index >= 0) return { kind: 'start', key: parts[1], index };
  }
  if (parts[0] === 'g' && parts[1] && parts[2]) {
    const index = Number(parts[2]);
    if (Number.isInteger(index) && index >= 0) return { kind: 'choose', key: parts[1], what: 'agent', index };
  }
  if (parts[0] === 'm' && parts[1] && parts[2] !== undefined) return { kind: 'choose', key: parts[1], what: 'mode', mode: parts[2] || null };
  if (parts[0] === 'a' && parts[1] && parts[2]) {
    const decision = { o: 'allow_once', s: 'allow_session', d: 'deny' }[parts[2]] as ApprovalDecision | undefined;
    if (decision) return { kind: 'decision', approvalId: parts[1], decision };
  }
  return null;
}

/** Two buttons to a row: long Project names are unreadable three abreast. */
function rows(buttons: InlineKeyboardButton[]): InlineKeyboardButton[][] {
  const out: InlineKeyboardButton[][] = [];
  for (let index = 0; index < buttons.length; index += 2) out.push(buttons.slice(index, index + 2));
  return out;
}

export function buildCallbackData(approvalId: string, decision: ApprovalDecision): string {
  const suffix = decision === 'allow_once' ? 'o' : decision === 'allow_session' ? 's' : 'd';
  return `a:${approvalId}:${suffix}`;
}

function formMessage(approval: { tool_input: Record<string, unknown> }): string {
  return typeof approval.tool_input.message === 'string' ? approval.tool_input.message : '';
}

function label(sessionId: string, project: string, title: string | null | undefined, i18n: BossTranslator, cwd?: string): string {
  return sessionLabel(sessionId, project, title, i18n, cwd);
}

/** "about 9m59s" is a strange thing to say. Only used where the text says "about". */
function roundToMinute(ms: number): number {
  return Math.max(Math.round(ms / 60_000), 1) * 60_000;
}

/** A card's request's category; a card saved before categories counts as an Approval's, as in the gate. */
function cardCategory(record: CardRecord): NotificationCategory {
  return isNotificationCategory(record.category) ? record.category : 'approval';
}

function numberOrNull(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
