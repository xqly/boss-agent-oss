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
  type NotificationCategory,
  type NotificationFilter,
  type ProjectsResultEvent,
  type ProjectSummary,
  type UpstreamSideLink,
} from '@boss/protocol';
import {
  SendQueue,
  reconcileInventory,
  describeRunsOn,
  pickerAgent,
  projectPickerLabels,
  parseNewCommand,
  parseTaskText,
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
import { DingTalkError, DingTalkRobotApi, type DingTalkApi } from './api.js';
import type { DingTalkConfig } from './config.js';
import { StreamGateway, type DingTalkGateway, type GatewayHandlers, type IncomingMessage } from './gateway.js';
import { DingTalkOutbox } from './outbox.js';
import {
  bold,
  blocksToMarkdown,
  codeSpan,
  dtmd,
  ellipsise,
  escapeMd,
  fence,
  formatAge,
  formatCost,
  formatDuration,
  italic,
  markdownToDingTalk,
  roundToMinute,
  type ActionButton,
} from './render.js';

export interface DingTalkConnectorOptions {
  files?: FileAccess;
  /** What the User chose to be told (ADR-0029). Unset, everything is sent. */
  notifications?: NotificationFilter;
  link: UpstreamSideLink;
  /** Lent by the Daemon; holds the pinned Operator and the pending-task table. */
  store: KeyValueStore;
  logger: Logger;
  config: DingTalkConfig;
  /** Injectable for tests. */
  api?: DingTalkApi;
  /** Injectable for tests. Given the connector's handlers, returns the transport. */
  createGateway?: (handlers: GatewayHandlers) => DingTalkGateway;
  /** The language the Operator reads; English when unset. */
  i18n?: BossTranslator;
}

/**
 * A task the Operator has described but not yet aimed at a Project.
 *
 * Held here rather than on the button, and persisted: a Daemon restart between
 * typing and tapping loses the buttons but not the words. A `dtmd://` button carries
 * only a short command, so the prompt has to live somewhere it survives; this is it.
 */
interface PendingStart {
  text: string;
  projects: string[];
  at: number;
  /**
   * Chosen with flags; absent in an entry saved before there were any. There are no
   * buttons to change them here: the card's six all go to Projects.
   */
  agent?: string | null;
  mode?: TaskOptions['mode'];
}

const OPERATOR_KEY = 'operator_staff_id';
const PENDING_KEY = 'pending_starts';

const PENDING_LIMIT = 10;
const PENDING_TTL_MS = 24 * 3_600_000;


/**
 * The DingTalk Connector.
 *
 * Everything platform-specific lives here: the Stream connection, the operator
 * allowlist keyed on staff id, the markdown flavour, the `dtmd://` command buttons,
 * the rate budget. The Daemon knows none of it (ADR-0001).
 *
 * Two DingTalk constraints shape it, both from ADR-0003. A tap is not a callback but
 * a message the client sends on the Operator's behalf, so there is one inbound path
 * and buttons are pre-filled commands. And a robot cannot edit a message it has
 * sent, so an outcome is a follow-up rather than a rewrite — a card is never retired,
 * only answered.
 */
export class DingTalkConnector implements Connector {
  private readonly plans: PlanInbox;
  private readonly api: DingTalkApi;
  /** Every message goes out through here, which labels it with its category (ADR-0044). */
  private readonly outbox: DingTalkOutbox;
  private readonly queue: SendQueue;
  private readonly logger: Logger;
  private readonly handlers: GatewayHandlers = {
    onMessage: (message) => this.onMessage(message),
  };
  private gateway: DingTalkGateway | null = null;
  private unsubscribe: (() => void) | null = null;

  private operator: string | null;
  private startedAt = Date.now();

  private approvals = new Map<string, ApprovalRequestedEvent>();
  /** What each Session is: its origin is null when only its Title has been heard of. */
  private sessions = new Map<string, KnownSession>();
  private pending = new Map<string, PendingStart>();
  private queries = new Map<string, (event: ControlEvent) => void>();
  /**
   * The Operator's answer to a Clarification, accumulating one question at a time.
   * In memory only: a Daemon restart abandons the Clarification, and a half-finished
   * answer persisted across it could be completed against a question nothing is
   * still waiting on (ADR-0004).
   */
  private answers = new Map<string, string[][]>();
  /**
   * Which of a form's fields are done, for forms only. A form's optional field can be
   * left blank on purpose, so "done" cannot be read off having a value.
   */
  private formCommitted = new Map<string, boolean[]>();
  /**
   * Which question the latest card has up (▶️), so `/answer` fills the one the
   * Operator is looking at. Kept rather than recomputed as "first unanswered" for
   * the reason {@link postClarification} is handed its index: a multi-select being
   * built already has a pick.
   */
  private active = new Map<string, number>();

  /**
   * Rendering is strictly sequential — the same reason as the other Connectors: the
   * Daemon emits events in order, and handling them concurrently would let a fast
   * one (an Approval abandoned the instant it is raised) overtake the slow one that
   * announced it. This is the only place that order can be kept.
   */
  private renderTail: Promise<void> = Promise.resolve();
  private readonly i18n: BossTranslator;
  /** Plain words, for buttons, card titles and text that is escaped where it is used. */
  private readonly t: BossTranslator['t'];
  /** DingTalk markdown: the words escaped, and only `raw()` parameters left as they are. */
  private readonly h: TranslateMarkup<Parameters<BossTranslator['t']>[0]>;

  private readonly fileInbox: FileInbox;
  private readonly settingsInbox: SettingsInbox;
  private readonly notifications: NotificationGate;
  private readonly words: TurnWords;

  constructor(private readonly options: DingTalkConnectorOptions) {
    this.logger = options.logger.child({ component: 'connector' });
    this.i18n = options.i18n ?? english;
    this.t = this.i18n.t;
    this.plans = new PlanInbox({ link: options.link, store: options.store, i18n: this.i18n,
      actor: () => `dingtalk:${this.operator}`, show: (value) => this.showPlan(value), close: (value, message) => this.closePlan(value, message),
      // The Operator's own tap or command, answered: a plan gone, or the list of those waiting.
      say: (message) => this.reply(escapeMd(message)),
    });
    this.h = this.i18n.markup(escapeMd);
    this.api =
      options.api ??
      new DingTalkRobotApi({
        clientId: options.config.clientId,
        clientSecret: options.config.clientSecret,
        robotCode: options.config.robotCode,
        apiBaseUrl: options.config.apiBaseUrl,
        logger: this.logger,
      });
    this.outbox = new DingTalkOutbox(this.api, this.i18n);
    this.queue = new SendQueue({ logger: this.logger, minIntervalMs: options.config.minSendIntervalMs });
    this.operator = options.config.operatorStaffId ?? options.store.get(OPERATOR_KEY) ?? null;
    this.notifications = new NotificationGate(options.notifications);
    this.words = new TurnWords({ notifications: this.notifications,
      send: (said, category) => this.sendLongText(said.text, category, said.source ? bold(this.labelFor(said.session_id, said.source)) : undefined),
      later: (work) => { this.renderTail = this.renderTail.then(work).catch((error) => this.logger.error('failed to send what an agent said', { error: String(error) })); },
    });
    this.fileInbox = new FileInbox({ access: options.files, i18n: this.i18n, sessions: this.sessions, notifications: this.notifications,
      say: (text, buttons, category) => this.card(this.t('files.title'), markdownToDingTalk(text), buttons.map((entry) => ({ title: entry.label, url: entry.url ?? dtmd(entry.command!) })), category),
      deliver: (file, data, category) => {
        const operator = this.operator;
        return operator === null ? Promise.resolve('unsupported') : this.queue.run(operator, () => this.outbox.sendMedia(operator, file, data, category));
      },
    });
    this.settingsInbox = new SettingsInbox({ link: options.link, store: options.store, i18n: this.i18n, say: (text) => this.reply(escapeMd(text)) });
    this.loadPending();
  }

  async start(): Promise<void> {
    this.fileInbox.start();
    try {
      const identity = await this.api.reach();
      this.logger.info('reached the DingTalk app', { robot: identity, operator: this.operator });
    } catch (error) {
      // Not fatal: the Stream connection retries on its own, and doctor is where a
      // broken credential is meant to surface. Never log the secret.
      this.logger.warn('could not confirm the DingTalk app on start-up', {
        error: error instanceof DingTalkError ? error.message : String(error),
      });
    }

    this.unsubscribe = this.options.link.onMessage((controlEvent) => {
      const delivery = this.renderTail.then(() => this.onControlEvent(controlEvent));
      this.renderTail = delivery.catch((error) => this.logger.error('failed to render a Control Protocol event', { type: controlEvent.type, error: String(error) }));
      return delivery;
    });

    this.gateway = (this.options.createGateway ?? ((handlers) => this.buildGateway(handlers)))(this.handlers);
    await this.gateway.start();

    if (this.operator !== null) {
      if (this.notifications.allows('online')) await this.say(this.h('bot.upOn', { product: b('Boss Agent'), node: this.options.config.nodeName }), 'online');
    } else {
      this.logger.info('waiting for the Operator to message the bot so the staff id can be learned');
    }
  }

  async stop(): Promise<void> {
    this.fileInbox.stop();
    this.settingsInbox.stop();
    this.unsubscribe?.();
    this.unsubscribe = null;
    await this.gateway?.stop();
    this.gateway = null;
    await this.renderTail.catch(() => {});
    await this.words.stop();
    await this.queue.drain();
  }

  async diagnose(): Promise<ConnectorDiagnosis> {
    const problems: string[] = [];
    let identity: string | null = null;
    try {
      identity = await this.api.reach();
    } catch (error) {
      problems.push(`could not reach the app: ${error instanceof DingTalkError ? error.message : String(error)}`);
    }
    if (this.operator === null) {
      problems.push('no Operator staff id yet — message the bot, then pin connector.operatorStaffId');
    }
    return { ok: problems.length === 0, identity, operator: this.operator, problems };
  }

  private buildGateway(handlers: GatewayHandlers): DingTalkGateway {
    return new StreamGateway({
      clientId: this.options.config.clientId,
      clientSecret: this.options.config.clientSecret,
      apiBaseUrl: this.options.config.apiBaseUrl,
      logger: this.logger,
      handlers,
    });
  }

  /* ── inbound: DingTalk → Control Protocol ──────────────────────────── */

  private async onMessage(message: IncomingMessage): Promise<void> {
    const body = message.text.trim();
    if (!this.authorise(message.staffId)) return;
    await this.handleCommand(body, message.messageId);
  }

  /**
   * Identity is pinned on the staff id and nothing else: it is the immutable org
   * user id, where a nickname is a display string that can be changed to anyone's
   * (ARCHITECTURE §5). With no pinned Operator, the first message inside the bootstrap
   * window claims the bot — trust-on-first-use, convenient and strictly weaker, which
   * is why the claim tells the Operator to pin it.
   */
  private authorise(staffId: string): boolean {
    if (this.operator !== null) {
      if (staffId === this.operator) return true;
      // Say nothing: a bot that answers strangers is a bot that confirms it exists.
      this.logger.warn('ignoring a message from a non-Operator');
      return false;
    }

    const elapsed = Date.now() - this.startedAt;
    if (elapsed > this.options.config.bootstrapWindowMs) {
      this.logger.error('refusing to claim an Operator outside the bootstrap window; set connector.operatorStaffId in the config file', {
        window_ms: this.options.config.bootstrapWindowMs,
      });
      return false;
    }

    this.operator = staffId;
    this.options.store.set(OPERATOR_KEY, staffId);
    this.options.link.send(command({ type: 'inventory.query', request_id: newRequestId() }));
    this.logger.warn('claimed an Operator on first message; pin this in the config file', { operator: staffId });
    void this.reply(
      [
        this.h('bot.claimed', { product: b('Boss Agent'), node: this.options.config.nodeName }),
        this.h('dingtalk.claimedPin', { id: c(staffId), setting: c('connector.operatorStaffId') }),
        '',
        this.h('bot.claimedHelp'),
      ].join('\n\n'),
    );
    // The claiming message is not also acted on: a stray "fix the bug" should not
    // launch a task before the Operator even knows the bot is theirs.
    return false;
  }

  private async handleCommand(body: string, receipt?: string): Promise<void> {
    const [head = ''] = body.split(/\s+/);
    const verb = head.startsWith('/') ? head.toLowerCase() : null;
    const argument = body.slice(head.length).trim();

    if (await this.settingsInbox.text(verb, argument, receipt)) return;
    if (await this.fileInbox.text(verb, argument)) return;
    if (await this.plans.text(verb, argument)) return;
    switch (verb) {
      case null:
        // Bare text starts a task. There is no "current conversation" to send it to.
        return this.startFromText(body);
      case '/start':
        this.options.link.send(command({ type: 'inventory.query', request_id: newRequestId() }));
        return this.reply(this.h('bot.hello', { product: b('Boss Agent'), node: this.options.config.nodeName }));
      case '/help':
        return this.reply(help(this.i18n));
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
      case '/allow':
        return this.decideByText(argument, 'allow_session');
      case '/deny':
        return this.decideByText(argument, 'deny');
      case '/expand':
        return this.expand(argument.trim());
      case '/answer':
        return this.answerByText(argument);
      case '/pick':
        return this.pickByText(argument);
      case '/proj':
        return this.projByText(argument);
      case '/cancel':
        return this.cancelByText(argument);
      case '/kill':
        return this.killSession(argument);
      case '/stop':
        return this.stopTurn(argument);
      case '/whoami':
        return this.reply(this.h('dingtalk.whoami', { id: c(this.operator ?? this.t('bot.unset')) }));
      default:
        return this.reply(this.h('bot.unknownCommand', { command: verb }));
    }
  }

  /* ── commands ──────────────────────────────────────────────────────── */

  private async showPlan(value: IncomingPlan): Promise<void> {
    const { plan } = value;
    const key = `plan_card:${plan.plan_id}`;
    // A robot cannot edit its card, so what becomes of the plan is a card of its own, which
    // need not hold all of it again.
    const first = !this.options.store.get(key);
    this.options.store.set(key, 'sent');
    const title = this.t(plan.state === 'editing' ? 'plan.editing' : 'plan.ready');
    // The plan comes last: a card is cut at its end.
    const body = [bold(title), ...(first ? this.saidFirst(value.said) : []), `${escapeMd(this.labelFor(value.session_id))} · ${codeSpan(plan.plan_id)}`,
      plan.state === 'editing' ? escapeMd(this.t('plan.feedbackCommand', { id: plan.plan_id })) : '',
      !plan.capabilities.feedback ? escapeMd(this.t('notice.planUnavailable')) : '',
      markdownToDingTalk(first ? value.text : plan.preview)].filter(Boolean).join('\n\n');
    await this.pendingCard(title, body, plan.state === 'pending' && plan.capabilities.execute ? [
      { title: this.t('web.task.implement'), url: dtmd(`/approve ${plan.plan_id}`) },
      { title: this.t('web.task.keepPlanning'), url: dtmd(`/answer ${plan.plan_id}`) },
    ] : [], 'plan');
  }

  /** A robot cannot edit the plan's card, so its outcome follows it, as the plan's. */
  private async closePlan({ plan }: IncomingPlan, message: string): Promise<void> {
    this.options.store.delete(`plan_card:${plan.plan_id}`);
    await this.say(`${escapeMd(message)} · ${codeSpan(plan.plan_id)}`, 'plan');
  }

  /** What the agent said right before it asked, at the top of what it asks (ADR-0052). */
  private saidFirst(said: string | null | undefined): string[] {
    return said ? [this.h('bot.internSays', { words: raw(markdownToDingTalk(said)) })] : [];
  }

  private async showProjects(): Promise<void> {
    const result = await this.query<ProjectsResultEvent>('projects.query', 'projects.result');
    if (!result) return this.reply(this.h('bot.daemonTimeout'));
    if (result.projects.length === 0) return this.reply(this.h('bot.noProjects'));
    const lines = result.projects.map(
      (project) =>
        `- ${bold(projectDisplayName(project.name, project.cwd))} — ${codeSpan(project.cwd)}` +
        (project.repository ? `\n  ↳ ${codeSpan(project.repository)}${project.branch ? ` @ ${codeSpan(project.branch)}` : ''}` : '') +
        (project.description ? `\n  ${escapeMd(project.description)}` : ''),
    );
    const title = bold(this.t('bot.projectsOn', { node: this.options.config.nodeName }));
    await this.reply([title, ...lines, '', this.h('bot.startOne')].join('\n\n'));
  }

  /**
   * `/new [project] [message]`. The first word is the Project, always — never "the
   * first word if it happens to name one", which would turn a typo into a task
   * quietly launched elsewhere. The name is passed through unvalidated: the Daemon
   * owns the registry and answers an unknown one with a `notice`.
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
    await this.reply(escapeMd(this.t(problem.key, problem.params)));
  }

  private async startTask(body: string, options: TaskOptions = { agent: null, mode: null }): Promise<void> {
    const prompt = body.trim();
    const preferred = this.options.config.defaultProject;
    if (preferred) return void this.createTask(preferred, prompt, options);

    const result = await this.query<ProjectsResultEvent>('projects.query', 'projects.result');
    if (!result) return this.reply(this.h('bot.daemonTimeout'));
    if (result.projects.length === 0) return this.reply(this.h('bot.noProjectsAddOne'));
    const only = result.projects[0];
    if (result.projects.length === 1 && only) return void this.createTask(only.name, prompt, options);
    await this.offerProjects(prompt, result.projects, options, result.modes ?? {}, result.mode_defaults ?? {});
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
    modes: Record<string, string[]>,
    modeDefaults: Record<string, string>,
  ): Promise<void> {
    const key = newApprovalId();
    const names = projects.map((project) => project.name);
    const labels = projectPickerLabels(projects);
    const preview = body === '' ? italic(this.t('bot.emptySession')) : italic(ellipsise(body, 160));
    // Six buttons is the card template's cap; a seventh Project would silently
    // be unpickable, so the rest go into the body as /proj lines.
    const buttons = labels.slice(0, 6).map((name, index) => ({ title: name, url: dtmd(`/proj ${key} ${index}`) }));
    const spilled = labels.slice(6).map((name, at) => `${escapeMd(name)} — /proj ${key} ${at + 6}`);
    this.pending.set(key, { text: body, projects: names, at: Date.now(), ...options });
    this.savePending();
    const which = this.t('bot.whichProject');
    // Named as the agent names it, where the Projects agree on which agent that is.
    const agent = pickerAgent(options.agent, projects.map((project) => project.agent));
    const known = agent ? modes[agent] : undefined;
    const mode = options.mode && known
      ? resolveMode(known, options.mode) ?? options.mode
      : options.mode ?? (agent ? modeDefaults[agent] ?? null : null);
    const runsOn = escapeMd(describeRunsOn(this.i18n, options.agent, mode, agent));
    await this.card(
      which,
      `${bold(which)}\n\n${preview}\n\n${runsOn}${spilled.length > 0 ? `\n\n${spilled.join('\n')}` : ''}`,
      buttons,
      'reply',
    );
  }

  private async projByText(argument: string): Promise<void> {
    const [key = '', indexText = ''] = argument.trim().split(/\s+/);
    // `Number('') === 0`: a truncated command must not silently pick Project 0.
    if (!key || !indexText) return this.reply(this.h('bot.pickerExpired'));
    const index = Number(indexText);
    const entry = this.pending.get(key);
    const project = entry?.projects[index];
    if (!entry || project === undefined || !Number.isInteger(index)) {
      return this.reply(this.h('bot.pickerExpired'));
    }
    this.pending.delete(key);
    this.savePending();
    await this.reply(`${this.h('bot.startingIn', { project: b(project) })}${entry.text ? `\n\n${italic(ellipsise(entry.text, 160))}` : ''}`);
    this.createTask(project, entry.text, { agent: entry.agent ?? null, mode: entry.mode ?? null });
  }

  private async showStatus(): Promise<void> {
    // This Node's report is asked alongside, and waited on only briefly.
    const report = this.query<NodeResultEvent>('node.query', 'node.result', STATUS_REPORT_WAIT_MS);
    const result = await this.query<InventoryResultEvent>('inventory.query', 'inventory.result', 8_000, { includeExited: true });
    if (!result) return this.reply(this.h('bot.daemonTimeout'));
    const lines = statusLines(
      { node: this.options.config.nodeName, sessions: result.sessions, approvals: result.approvals, report: (await report)?.report ?? null, nodes: result.nodes },
      { escape: escapeMd, bold, code: codeSpan },
      this.i18n,
    );
    await this.reply(lines.filter((line) => line !== '').join('\n\n'));
  }


  private async showPending(): Promise<void> {
    const result = await this.query<InventoryResultEvent>('inventory.query', 'inventory.result');
    if (!result) return this.reply(this.h('bot.daemonTimeout'));
    const planCount = await this.plans.showPending();
    if (result.approvals.length === 0 && planCount > 0) return;
    if (result.approvals.length === 0) return this.reply(this.h('bot.nothingWaiting'));
    const now = Date.now();
    const lines = [bold(this.t('bot.pendingHeader', { count: result.approvals.length }))];
    for (const approval of result.approvals) {
      const headline = this.headlineFor(approval);
      const verbs = approval.kind !== 'approval' ? this.h('bot.answerCommand', { id: approval.approval_id }) : decideVerbs(approval.approval_id);
      const left =
        approval.expires_at === null
          ? ''
          : ` · ${bold(this.t('bot.left', { duration: formatAge(Math.max(approval.expires_at - now, 0), this.i18n) }))}`;
      const ago = this.h('bot.ago', { duration: formatAge(now - approval.requested_at, this.i18n) });
      lines.push(
        `${codeSpan(approval.approval_id)} · ${approval.kind === 'clarification' ? '❓ ' : approval.kind === 'elicitation' ? '📝 ' : ''}${bold(headline)} · ${this.labelFor(approval.session_id, approval.project)} · ${ago}${left}`,
        verbs,
      );
    }
    await this.reply(lines.join('\n\n'));
  }

  private async decideByText(argument: string, decision: ApprovalDecision): Promise<void> {
    const [approvalId = '', ...reason] = argument.trim().split(/\s+/);
    if (!approvalId) {
      // Plain `t()`: markdown escaping would put backslashes before `[reason]`'s brackets.
      return this.reply(this.t('bot.usageDecide', { command: decision === 'deny' ? '/deny' : decision === 'allow_session' ? '/allow' : '/approve' }));
    }
    const approval = this.approvals.get(approvalId);
    if (!approval) return this.reply(this.h('bot.notPending', { id: c(approvalId) }));
    // Not quietly made into "once": the agent did not offer it, so it means nothing (ADR-0011).
    if (decision === 'allow_session' && approval.session_scope === false) {
      return this.reply(this.h('notice.decisionNotOffered', { id: c(approvalId) }));
    }
    this.options.link.send(
      command({
        type: 'approval.decide',
        session_id: approval.session_id,
        approval_id: approvalId,
        decision,
        message: reason.length > 0 ? reason.join(' ') : decision === 'deny' ? 'Denied from DingTalk.' : null,
        answers: null,
        decided_by: `dingtalk:${this.operator ?? 'unknown'}`,
      }),
    );
  }

  private async cancelByText(argument: string): Promise<void> {
    const approvalId = argument.trim().split(/\s+/)[0] ?? '';
    const approval = approvalId ? this.approvals.get(approvalId) : undefined;
    if (!approval) return this.reply(this.h('bot.usageCancel'));
    this.options.link.send(
      command({ type: 'approval.cancel', session_id: approval.session_id, approval_id: approvalId, decided_by: `dingtalk:${this.operator ?? 'unknown'}` }),
    );
  }

  private async killSession(argument: string): Promise<void> {
    const sessionId = argument.trim();
    if (sessionId) return void this.options.link.send(command({ type: 'session.kill', session_id: sessionId }));
    const result = await this.query<InventoryResultEvent>('inventory.query', 'inventory.result');
    if (!result) return this.reply(this.h('bot.daemonTimeout'));
    const killable = result.sessions.filter((session) => sessionActions(session).kill);
    if (killable.length === 0) return this.reply(this.h('bot.noControllableSession'));
    // Same six-button cap as everywhere else: the rest stay killable as /kill lines.
    const buttons = killable
      .slice(0, 6)
      .map((session) => ({ title: label(session.session_id, session.project, session.title, this.i18n, session.cwd), url: dtmd(`/kill ${session.session_id}`) }));
    const spilled = killable
      .slice(6)
      .map((session) => `${escapeMd(label(session.session_id, session.project, session.title, this.i18n, session.cwd))} — /kill ${session.session_id}`);
    const which = this.t('bot.killWhich');
    await this.card(
      which,
      `${bold(which)}${spilled.length > 0 ? `\n\n${spilled.join('\n')}` : ''}`,
      buttons,
      'reply',
    );
  }

  /**
   * `/stop [session]`: end the Turn in flight and keep the task — unlike `/kill`,
   * which ends the task. The buttons are `/stop <id>` links, so a tap and a typed
   * command arrive the same way.
   */
  private async stopTurn(argument: string): Promise<void> {
    const sessionId = argument.trim();
    if (sessionId) {
      this.options.link.send(
        command({ type: 'turn.interrupt', session_id: sessionId, decided_by: `dingtalk:${this.operator ?? 'unknown'}` }),
      );
      return;
    }
    const result = await this.query<InventoryResultEvent>('inventory.query', 'inventory.result');
    if (!result) return this.reply(this.h('bot.daemonTimeout'));
    const running = result.sessions.filter((session) => sessionActions(session).stop);
    if (running.length === 0) return this.reply(this.h('bot.noControllableSession'));
    const only = running[0];
    if (running.length === 1 && only) return this.stopTurn(only.session_id);
    const buttons = running
      .slice(0, 6)
      .map((session) => ({ title: label(session.session_id, session.project, session.title, this.i18n, session.cwd), url: dtmd(`/stop ${session.session_id}`) }));
    const spilled = running
      .slice(6)
      .map((session) => `${escapeMd(label(session.session_id, session.project, session.title, this.i18n, session.cwd))} — /stop ${session.session_id}`);
    const which = this.t('bot.stopWhich');
    await this.card(
      which,
      `${bold(which)}${spilled.length > 0 ? `\n\n${spilled.join('\n')}` : ''}`,
      buttons,
      'reply',
    );
  }

  private async expand(approvalId: string): Promise<void> {
    const approval = this.approvals.get(approvalId);
    if (!approval) return this.reply(this.h('bot.approvalGone', { id: c(approvalId) }));
    const toolCard = summariseTool(approval.tool_name, approval.tool_input, this.i18n);
    // No file to attach on DingTalk, so the payload goes as a fenced block, cut to
    // fit if it must. The head is what an Operator scans; the exact bytes were on the
    // card's summary already for anything small.
    const full = toolCard.full.length > this.options.config.documentThresholdChars
      ? `${toolCard.full.slice(0, this.options.config.documentThresholdChars)}\n${this.t('dingtalk.payloadCut', { count: toolCard.full.length - this.options.config.documentThresholdChars })}`
      : toolCard.full;
    await this.reply(`${bold(this.t('dingtalk.fullPayloadFor', { id: approvalId }))}\n\n${fence(full, 'json')}`, `🔍 ${this.t('dingtalk.fullPayload')}`);
  }

  /* ── outbound: Control Protocol → DingTalk ─────────────────────────── */

  private async onControlEvent(controlEvent: ControlEvent): Promise<void> {
    // First, since only a Turn's start says who started it, and an inbox may swallow that.
    this.notifications.observe(controlEvent);
    if (this.settingsInbox.handle(controlEvent)) return;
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
      for (const update of changes.events) await this.onControlEvent(update);
      return;
    }

    // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- Only events that need a chat notification are rendered here.
    switch (controlEvent.type) {
      case 'session.titled': {
        // Taken quietly: the next message about this Session carries its Title.
        const known = this.sessions.get(controlEvent.session_id);
        this.sessions.set(controlEvent.session_id, { project: controlEvent.project, cwd: known?.cwd, origin: known?.origin ?? null, title: controlEvent.title });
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
        // Not shown: streaming is deferred (ARCHITECTURE §6), and a robot has no cheap
        // "typing" affordance. It does tell what was said before it.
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
          ...(bits.length > 0 ? [escapeMd(bits.join(' · '))] : []),
        ].join(' · ');
        if (message.words) await this.sendLongText(message.words, message.category, header);
        else await this.say(header, message.category);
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
        // A robot cannot edit the original card, so the verdict is a follow-up. The
        // agent's own deadline gets the fuller message, because nobody decided it; with
        // reminders switched off it gets the plain verdict, which stands in for an edit.
        if (controlEvent.reason === 'agent_park_cap' && this.notifications.permits(controlEvent)) await this.announceRanOutOfTime(controlEvent.approval_id, approval, this.categoryOf(controlEvent));
        else await this.confirmOutcome(controlEvent.approval_id, approval, controlEvent.outcome, controlEvent.decided_by, controlEvent.reason);
        break;
      }

      case 'approval.reminder': {
        if (!this.notifications.permits(controlEvent)) break;
        const approval = this.approvals.get(controlEvent.approval_id);
        const headline = approval ? this.headlineFor(approval) : null;
        const asking = approval !== undefined && approval.kind !== 'approval';
        const remaining = controlEvent.expires_at === null ? null : Math.max(controlEvent.expires_at - Date.now(), 0);
        const urgent = remaining !== null && remaining <= 150_000;
        const left = remaining === null ? '' : ` · ${bold(this.t('bot.left', { duration: formatAge(remaining, this.i18n) }))}`;
        const waiting = this.h('bot.stillWaiting', { id: c(controlEvent.approval_id) });
        const old = this.h('bot.old', { duration: formatAge(controlEvent.age_ms, this.i18n) });
        await this.say(
          [
            `${urgent ? '⚠️' : '⏳'} ${waiting}${headline ? ` · ${bold(headline)}` : ''} · ${old}${left}`,
            asking ? this.h('bot.answerCommand', { id: controlEvent.approval_id }) : decideVerbs(controlEvent.approval_id),
          ].join('\n\n'),
          this.categoryOf(controlEvent),
        );
        break;
      }

      case 'session.exited': {
        await this.words.exited(controlEvent.session_id);
        // Eviction, shutdown and a terminal simply being closed, or its agent simply
        // gone, are bookkeeping. A crash or a kill is not, and still gets said out loud.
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
        await this.say(
          `🪦 ${bold(this.labelFor(controlEvent.session_id, controlEvent.source))} ${escapeMd(reason)}${controlEvent.detail ? ` (${escapeMd(controlEvent.detail)})` : ''}`,
          this.categoryOf(controlEvent),
        );
        break;
      }

      case 'notice': {
        if (!this.notifications.permits(controlEvent)) break;
        const icon = controlEvent.level === 'error' ? '⛔' : controlEvent.level === 'warn' ? '⚠️' : 'ℹ️';
        const source = controlEvent.source ? `[${escapeMd(controlEvent.source)}] ` : '';
        await this.say(`${icon} ${source}${localiseMarkup(this.i18n, escapeMd, controlEvent)}`, this.categoryOf(controlEvent));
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

    // The buttons never promised to expire, and it would be wrong to imply it: the
    // agent's patience is the real deadline, and far the shorter of the two (ADR-0004).
    const window =
      approval.expires_at === null
        ? this.t('bot.noDeadline')
        : this.t('bot.answerableUntil', { duration: formatAge(roundToMinute(approval.expires_at - Date.now()), this.i18n) });

    const body = [
      ...this.saidFirst(approval.said),
      `${bold(this.labelFor(approval.session_id, approval.project))} · ${bold(toolCard.headline)}`,
      blocksToMarkdown(toolCard.blocks),
      '---',
      `${italic(window)} ${italic(this.t('dingtalk.restartLoss'))}`,
      `\`/approve ${approval.approval_id}\` · \`/deny ${approval.approval_id}\``,
    ]
      .filter(Boolean)
      .join('\n\n');

    await this.pendingCard(`⏸️ ${this.t('bot.approvalNeeded')}`, body, this.approvalButtons(approval.approval_id, approval.session_scope !== false), this.categoryOf(approval));
  }

  /**
   * Three buttons, not two. Binary approval trains people to spam Allow, the failure
   * mode this whole product exists to remove (ARCHITECTURE §4.7). "Allow for this Session"
   * is free because the agent offers the permission update itself — and so is shown only
   * where it did (`session_scope`, ADR-0011). Each button is a `dtmd://` command, so a
   * tap arrives as `/approve <id>` and friends.
   */
  private approvalButtons(approvalId: string, sessionScope: boolean): ActionButton[] {
    return [
      { title: `✅ ${this.t('bot.button.allowOnce')}`, url: dtmd(`/approve ${approvalId}`) },
      { title: `⛔ ${this.t('bot.button.deny')}`, url: dtmd(`/deny ${approvalId}`) },
      ...(sessionScope ? [{ title: `🔓 ${this.t('bot.button.allowSession')}`, url: dtmd(`/allow ${approvalId}`) }] : []),
      { title: `🔍 ${this.t('bot.button.expand')}`, url: dtmd(`/expand ${approvalId}`) },
    ];
  }

  private async confirmOutcome(
    approvalId: string,
    approval: ApprovalRequestedEvent | undefined,
    outcome: string,
    decidedBy: string | null,
    reason: ApprovalAbandonReason | null,
  ): Promise<void> {
    const verdict = escapeMd(verdictFor(outcome, reason, this.i18n));
    const headline = approval ? this.headlineFor(approval) : null;
    const by = decidedBy ? ` (${escapeMd(decidedBy)})` : '';
    // A robot cannot edit the card, so this stands in for that edit, and keeps the request's
    // category rather than the decision's: an Approval it never saw counts as one, as in the gate.
    await this.say(`${verdict}${headline ? ` · ${bold(headline)}` : ''} · ${codeSpan(approvalId)}${by}`, approval ? this.categoryOf(approval) : 'approval');
  }

  /* ── the clarification card ────────────────────────────────────────── */

  /**
   * A Clarification is not an Approval and must not look like one. Allow and Deny are
   * not answers to "tabs or spaces?"; the agent supplied the options, so those are the
   * buttons. Because a robot cannot edit a message, each step posts a fresh card
   * rather than rewriting the last — the progress the Operator sees moves down the
   * chat instead of in place.
   */
  private async sendClarificationCard(approval: AskedRequest, questions: ClarificationQuestion[]): Promise<void> {
    this.approvals.set(approval.approval_id, approval);
    this.answers.set(approval.approval_id, questions.map(() => []));
    if (approval.kind === 'elicitation') this.formCommitted.set(approval.approval_id, questions.map(() => false));
    await this.postClarification(approval, questions, 0, approval.said);
  }

  /**
   * `activeIndex` is passed in rather than recomputed as "first unanswered": a
   * multi-select still being built already has a pick, so recomputing would move off
   * it the moment the Operator chose one option — taking the "That's all" button with
   * it and stranding them. The caller knows whether to stay (a multi-select mid-build)
   * or advance (a single-select just answered). `said` is for the first card alone, since
   * it stays above the others.
   */
  private async postClarification(approval: ApprovalRequestedEvent, questions: ClarificationQuestion[], activeIndex: number, said?: string | null): Promise<void> {
    this.active.set(approval.approval_id, activeIndex);
    const chosen = this.answers.get(approval.approval_id) ?? [];
    const committed = this.formCommitted.get(approval.approval_id);
    const form = approval.kind === 'elicitation';
    const lines: string[] = [...this.saidFirst(said), bold(this.labelFor(approval.session_id, approval.project))];
    if (form) lines.push(markdownToDingTalk(formMessage(approval)));
    questions.forEach((question, at) => {
      const picked = chosen[at] ?? [];
      const marker = at === activeIndex ? '▶️' : picked.length > 0 || committed?.[at] ? '✅' : '•';
      let line = `${marker} ${bold(question.header)}`;
      if (at === activeIndex || picked.length > 0) line += `\n\n${markdownToDingTalk(question.question)}`;
      if (picked.length > 0) line += `\n   ${italic(picked.join(', '))}`;
      lines.push(line);
    });

    const current = questions[activeIndex];
    const buttons: ActionButton[] = [];
    if (current) {
      for (const option of current.options) {
        if (option.description) lines.push(`${bold(option.label)}\n\n${markdownToDingTalk(option.description)}`);
      }
      const patience =
        approval.expires_at === null
          ? this.t('bot.mayStopWaiting')
          : this.t('bot.answerableFor', { duration: formatAge(roundToMinute(approval.expires_at - Date.now()), this.i18n) });
      // A form's typed field has no buttons at all, and its /answer line is the answer.
      const typing = current.freeText
        ? `\n${this.h('bot.replyWith', { id: approval.approval_id, what: current.freeText })}`
        : form
          ? ''
          : `\n${this.h('bot.ownWords', { id: approval.approval_id })}`;
      lines.push(`${italic(`${patience} ${this.t('dingtalk.restartLoss')}`)}${typing}`);

      const picked = chosen[activeIndex] ?? [];
      const controls: ActionButton[] = [];
      // A multi-select question cannot know it is finished, so it needs a full stop.
      if (current.multiSelect) {
        controls.push({ title: `✅ ${this.t('bot.button.thatsAll')}`, url: dtmd(`/pick ${approval.approval_id} ${activeIndex} done`) });
      }
      if (!form) {
        controls.push({ title: `🚫 ${this.t('bot.button.skip')}`, url: dtmd(`/pick ${approval.approval_id} ${activeIndex} skip`) });
      } else {
        // Skip passes over an optional field; Decline tells the server no.
        if (current.required === false) {
          controls.push({ title: `⏭ ${this.t('bot.button.skip')}`, url: dtmd(`/pick ${approval.approval_id} ${activeIndex} skip`) });
        }
        controls.push({ title: `🚫 ${this.t('bot.button.decline')}`, url: dtmd(`/pick ${approval.approval_id} ${activeIndex} decline`) });
      }
      // The card template shows six buttons at most, and the control buttons must
      // be among them: a multi-select without "That's all" can be toggled forever
      // but never submitted. Options that lose their button stay choosable as
      // /pick lines in the card body.
      const room = 6 - controls.length;
      const spilled: string[] = [];
      current.options.forEach((option, at) => {
        const title = picked.includes(option.label) ? `✓ ${option.label}` : option.label;
        if (at < room) {
          buttons.push({ title, url: dtmd(`/pick ${approval.approval_id} ${activeIndex} ${at}`) });
        } else {
          spilled.push(`${escapeMd(title)} — /pick ${approval.approval_id} ${activeIndex} ${at}`);
        }
      });
      if (spilled.length > 0) lines.push(spilled.join('\n'));
      buttons.push(...controls);
    }
    const title = form ? `📝 ${this.t('bot.formFrom', { server: this.formServer(approval) })}` : `❓ ${this.t('bot.askingYou')}`;
    // Each step is a fresh card standing in for an edit of the first, so all are the request's.
    await this.pendingCard(title, lines.join('\n\n'), buttons, this.categoryOf(approval));
  }

  private async pickByText(argument: string): Promise<void> {
    const [approvalId = '', questionText = '', choiceText = ''] = argument.trim().split(/\s+/);
    // `Number('') === 0`: a mangled /pick with a missing index or choice must not
    // silently record option 0 of question 0 as the Operator's answer.
    if (!approvalId || !questionText || !choiceText) return this.reply(this.h('bot.questionGone'));
    const questionIndex = Number(questionText);
    if (!Number.isInteger(questionIndex)) return this.reply(this.h('bot.questionGone'));
    const choice: number | 'done' | 'skip' | 'decline' =
      choiceText === 'done' || choiceText === 'skip' || choiceText === 'decline'
        ? choiceText
        : Number.isInteger(Number(choiceText))
          ? Number(choiceText)
          : -1;
    if (choice === -1) return;
    await this.onClarificationChoice(approvalId, questionIndex, choice);
  }

  /**
   * One tap on a Clarification. Single-select advances immediately; multi-select
   * toggles and waits for "That's all". The decision is only sent once every question
   * has an answer, because the agent asked them as one tool call and gets one reply.
   */
  private async onClarificationChoice(approvalId: string, questionIndex: number, choice: number | 'done' | 'skip' | 'decline'): Promise<void> {
    const approval = this.approvals.get(approvalId);
    const questions = approval?.questions;
    const chosen = this.answers.get(approvalId);
    if (!approval || !questions || !chosen) return this.reply(this.h('bot.questionGone'));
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
    if (choice === 'done' && (chosen[questionIndex] ?? []).length === 0) return;

    // A multi-select stays put until "That's all"; anything else advances.
    const stayOnMulti = question.multiSelect && choice !== 'done';
    await this.advanceClarification(approval, questions, chosen, stayOnMulti ? questionIndex : null);
  }

  /**
   * After a question of the agent's own is answered or added to: the answer goes
   * once every question has one, unless `stayAt` holds a multi-select still being
   * built; otherwise a fresh card asks the next unanswered question.
   */
  private async advanceClarification(
    approval: ApprovalRequestedEvent,
    questions: ClarificationQuestion[],
    chosen: string[][],
    stayAt: number | null,
  ): Promise<void> {
    const next = questions.findIndex((_, at) => (chosen[at] ?? []).length === 0);
    if (next === -1 && stayAt === null) {
      this.answers.delete(approval.approval_id);
      this.active.delete(approval.approval_id);
      await this.sendAnswer(approval, chosen);
      return;
    }
    await this.postClarification(approval, questions, stayAt ?? next);
  }

  /**
   * One step of a form. Its own path because a form's fields may be left blank on
   * purpose, so which fields are done is tracked outright rather than read off values.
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
          message: 'Declined from DingTalk.',
          answers: null,
          decided_by: `dingtalk:${this.operator ?? 'unknown'}`,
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
    // A multi-select mid-build stays where it is; otherwise move to the next open field.
    await this.postClarification(approval, questions, question.multiSelect && !committed[questionIndex] ? questionIndex : next);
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
        decided_by: `dingtalk:${this.operator ?? 'unknown'}`,
      }),
    );
  }

  /** `/answer <id> <words>` — for when none of the agent's options is the answer. */
  private async answerByText(argument: string): Promise<void> {
    const [approvalId = '', ...words] = argument.trim().split(/\s+/);
    const approval = approvalId ? this.approvals.get(approvalId) : undefined;
    const questions = approval?.questions;
    if (!approval || !questions) return this.reply(this.h('bot.usageAnswer'));
    const said = words.join(' ').trim();
    if (said === '') return this.reply(this.h('bot.usageAnswerShort'));
    const chosen = this.answers.get(approvalId);
    // Answered already, and the Daemon has yet to say so.
    if (!chosen) return this.reply(this.h('bot.questionGone'));
    const committed = this.formCommitted.get(approvalId);
    if (committed) {
      // A form is answered a field at a time: the words fill whichever field is up.
      const at = committed.findIndex((done) => !done);
      if (at === -1) return;
      return this.onFormChoice(approval, questions, chosen, committed, at, { typed: said });
    }
    // The words answer the question the latest card has up, and only that one: the
    // others keep what was tapped, and are still asked. On a multi-select they join
    // the picks. The fresh card that follows lands right under the words, so unlike
    // the Connectors that edit in place there is nothing more to say.
    const at = this.active.get(approvalId) ?? 0;
    const question = questions[at];
    if (!question) return;
    const picked = chosen[at] ?? [];
    chosen[at] = question.multiSelect ? [...picked.filter((label) => label !== said), said] : [said];
    await this.advanceClarification(approval, questions, chosen, null);
  }

  private async announceRanOutOfTime(approvalId: string, approval: ApprovalRequestedEvent | undefined, category: NotificationCategory): Promise<void> {
    const headline = approval ? this.headlineFor(approval) : null;
    const lines = [
      `⌛ ${bold(this.t('bot.ranOutOfTime'))} · ${codeSpan(approvalId)}${headline ? ` · ${bold(headline)}` : ''}`,
      this.h('bot.ranOutExplain'),
    ];
    if (approval?.terminal_prompt === true) {
      lines.push(this.h('bot.ranOutTerminal', { label: b(this.labelFor(approval.session_id)) }));
    } else if (approval) {
      const who = { label: b(this.labelFor(approval.session_id)) };
      lines.push(approval.terminal_prompt === undefined ? this.h('bot.ranOutUnknown', who)
        : approval.kind !== 'approval' ? this.h('bot.ranOutGaveUp', who) : this.h('bot.ranOutRefused', who));
    }
    await this.say(lines.join('\n\n'), category, `⌛ ${this.t('bot.ranOutOfTime')}`);
  }

  /* ── sending ───────────────────────────────────────────────────────── */

  private async sendLongText(body: string, category: NotificationCategory, header?: string): Promise<void> {
    const prefix = header ? `${header}\n\n` : '';
    if (body.length > this.options.config.documentThresholdChars) {
      // No attachment to fall back to, so a huge body is cut rather than split across
      // many messages: the cut says how much was lost and where the whole thing lives.
      const head = body.slice(0, this.options.config.documentThresholdChars);
      await this.say(`${prefix}${markdownToDingTalk(head)}\n\n${italic(this.t('dingtalk.outputCut', { count: body.length - head.length }))}`, category);
      return;
    }
    await this.say(`${prefix}${markdownToDingTalk(body)}`, category);
  }

  private async say(body: string, category: NotificationCategory, title = 'Boss Agent'): Promise<void> {
    const operator = this.operator;
    if (operator === null) {
      this.logger.debug('dropping a message: no Operator learned yet', { preview: ellipsise(body, 80) });
      return;
    }
    await this.queue.run(operator, () => this.outbox.sendMarkdown(operator, title, body, category)).catch((error) => this.logger.warn('send failed', { error: String(error) }));
  }

  /** An answer to the Operator's own command or tap, which is always sent (ADR-0044). */
  private reply(body: string, title?: string): Promise<void> {
    return this.say(body, 'reply', title);
  }

  private async card(title: string, body: string, buttons: ActionButton[], category: NotificationCategory): Promise<void> {
    const operator = this.operator;
    if (operator === null) {
      this.logger.debug('dropping a card: no Operator learned yet', { title });
      return;
    }
    if (buttons.length === 0) return this.say(body, category, title);
    await this.queue
      .run(operator, () => this.outbox.sendActionCard(operator, { title, text: body, buttons }, category))
      .catch((error) => this.logger.warn('sendActionCard failed', { error: String(error) }));
  }

  private async pendingCard(title: string, body: string, buttons: ActionButton[], category: NotificationCategory): Promise<void> {
    // The budget is the whole card's, the label the outbox puts in front of it included.
    const limit = this.options.config.documentThresholdChars - this.outbox.labelRoom(category);
    if (body.length <= limit) return this.card(title, body, buttons, category);
    const notice = (count: number) => italic(this.t('dingtalk.outputCut', { count }));
    let room = Math.max(1, limit - notice(body.length).length - 16);
    // Parse the generated excerpt again so a cut inside a fence still closes it.
    let excerpt = markdownToDingTalk(body.slice(0, room));
    while (room > 1 && excerpt.length + 2 + notice(body.length - room).length > limit) {
      room = Math.max(1, room - (excerpt.length + 2 + notice(body.length - room).length - limit) - 16);
      excerpt = markdownToDingTalk(body.slice(0, room));
    }
    await this.card(title, `${excerpt}\n\n${notice(body.length - room)}`, buttons, category);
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

/** The line an answered Approval's follow-up leads with. */
function verdictFor(outcome: string, reason: ApprovalAbandonReason | null, { t, has }: BossTranslator): string {
  if (reason && ABANDON_ICON[reason]) return `${ABANDON_ICON[reason]} ${t(`bot.abandon.${reason}`)}`;
  if (outcome === 'stale') return `${OUTCOME_ICON.stale} ${t('bot.stale')}`;
  const key = `common.outcome.${outcome}`;
  return has(key) ? `${OUTCOME_ICON[outcome] ?? '•'} ${t(key)}` : outcome;
}

/**
 * The command lines go in with plain `t()`: they are catalog text with no markup in
 * it, and markdown escaping would put backslashes before every `[optional]` bracket.
 */
function help({ t, markup }: BossTranslator): string {
  const h = markup(escapeMd);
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
    t('dingtalk.helpAllow'),
    t('bot.help.answer'),
    t('bot.help.cancel'),
    t('bot.help.stop'),
    t('settings.usage'),
    t('bot.help.kill'),
    t('dingtalk.helpWhoami'),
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

function label(sessionId: string, project: string, title: string | null | undefined, i18n: BossTranslator, cwd?: string): string {
  return sessionLabel(sessionId, project, title, i18n, cwd);
}

function formMessage(approval: { tool_input: Record<string, unknown> }): string {
  return typeof approval.tool_input.message === 'string' ? approval.tool_input.message : '';
}
