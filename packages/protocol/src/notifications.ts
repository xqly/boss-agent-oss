import type { ControlEvent } from './control.js';
import type { ParkKind } from './session.js';

/**
 * Every message's category (ADR-0029, ADR-0044).
 *
 * Every message a channel sends and every line Activity shows belongs to exactly one
 * category, and says which. Each User chooses, per category, what reaches their channels
 * and what Activity shows. The requests that leave an agent waiting on the Operator, and
 * the answers to what the Operator asked, cannot be switched off: a request nobody hears
 * of waits until its agent gives up (ADR-0004), and an answer withheld is a question
 * ignored. An edit of something already sent keeps the category of what it edits.
 *
 * The choice is the User's, kept by the Hub. An upstream given no filter, such as a
 * standalone Node's own, sends everything, which is also every User's starting point.
 */

export const NOTIFICATION_GROUPS = [
  { id: 'attention', categories: ['approval', 'question', 'plan', 'reminder'] },
  { id: 'yours', categories: ['output', 'done', 'failed', 'files'] },
  { id: 'agent', categories: ['agent_turn'] },
  { id: 'other', categories: ['exit', 'warning', 'info', 'online', 'auto_update', 'task', 'leader'] },
  { id: 'answers', categories: ['reply', 'secretary'] },
] as const;

export type NotificationGroupId = (typeof NOTIFICATION_GROUPS)[number]['id'];
export type NotificationCategory = (typeof NOTIFICATION_GROUPS)[number]['categories'][number];

/** Every category, in the order the groups list them. */
export const NOTIFICATION_CATEGORIES: readonly NotificationCategory[] = NOTIFICATION_GROUPS.flatMap(
  (group): readonly NotificationCategory[] => group.categories,
);

/**
 * Where a message can be seen: `activity` is the page's Activity, `push` every channel a
 * User's messages go out on (the Connectors HQ hosts, and Device push).
 */
export type NotificationSurface = 'activity' | 'push';

export const NOTIFICATION_SURFACES: readonly NotificationSurface[] = ['activity', 'push'];

const BOTH: readonly NotificationSurface[] = ['activity', 'push'];
const ACTIVITY: readonly NotificationSurface[] = ['activity'];
const PUSH: readonly NotificationSurface[] = ['push'];

/**
 * Where each category's messages appear. File offers, the channel's greeting, its replies
 * and the Secretary's words exist only in a chat; a task starting or being archived, and a
 * Leader coming or going, only in Activity.
 */
const SURFACES: Readonly<Record<NotificationCategory, readonly NotificationSurface[]>> = {
  approval: BOTH, question: BOTH, plan: BOTH, reminder: BOTH,
  output: BOTH, done: BOTH, failed: BOTH, files: PUSH,
  agent_turn: BOTH,
  exit: BOTH, warning: BOTH, info: BOTH, online: PUSH, auto_update: BOTH, task: ACTIVITY, leader: ACTIVITY,
  reply: PUSH, secretary: PUSH,
};

/** Whether `category`'s messages can appear on `surface` at all. */
export function appearsOn(category: NotificationCategory, surface: NotificationSurface): boolean {
  return SURFACES[category].includes(surface);
}

/**
 * Always sent and always shown: the requests that stop an agent until the Operator
 * answers, a channel's replies to the Operator's own commands, and the Secretary's
 * answers, which are only ever to something the Operator said.
 */
export const LOCKED_NOTIFICATIONS: ReadonlySet<NotificationCategory> = new Set<NotificationCategory>(['approval', 'question', 'plan', 'reply', 'secretary']);

/**
 * The key of the notice HQ sends when a Leader it updated on its own could not follow it
 * (ADR-0042). It is the one notice with a category of its own, so the Operator can keep
 * these and still mute the Leaders' other warnings, or the other way round.
 */
export const AUTO_UPDATE_NOTICE = 'notice.autoUpdateFailed';

/**
 * The key of the notice HQ sends when an agent it updated on its own could not update
 * (ADR-0050). Automatic updates too, beside a Leader's own.
 */
export const AGENT_AUTO_UPDATE_NOTICE = 'notice.agentAutoUpdateFailed';

/** A Leader coming or going, which is HQ's news rather than any Node's event. */
export const NODE_STATUS_CATEGORY: NotificationCategory = 'leader';

/** Whether a category reaches this User. Asked for every message, so a change applies to the next one. */
export type NotificationFilter = (category: NotificationCategory) => boolean;

const KNOWN = new Set<string>(NOTIFICATION_CATEGORIES);

export function isNotificationCategory(value: unknown): value is NotificationCategory {
  return typeof value === 'string' && KNOWN.has(value);
}

export function isNotificationSurface(value: unknown): value is NotificationSurface {
  return value === 'activity' || value === 'push';
}

/**
 * The categories a User switched off on `surface`, as stored: known, unlocked, found on
 * that surface, once each, in list order. Anything else is dropped rather than refused,
 * so a stored value written by a later or earlier Hub never silences a category it did
 * not mean to.
 */
export function parseNotificationsOff(stored: string | null | undefined, surface: NotificationSurface = 'push'): NotificationCategory[] {
  if (!stored) return [];
  let value: unknown;
  try {
    value = JSON.parse(stored);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const off = new Set<unknown>(value);
  return NOTIFICATION_CATEGORIES.filter((category) => off.has(category) && !LOCKED_NOTIFICATIONS.has(category) && appearsOn(category, surface));
}

/** The category of a request of `kind`, and of its decision: `null` is an Approval's. */
export function requestCategory(kind: ParkKind | null): NotificationCategory {
  return kind === null || kind === 'approval' ? 'approval' : 'question';
}

/**
 * The category of every message `event` can produce, or null when it produces none
 * anywhere: a query's reply, bookkeeping, a Turn starting. Every event type is named
 * here, so a new one cannot be added without saying which it is (ADR-0044). Whether an
 * event produces a message at all stays each surface's own rule.
 *
 * `native` says the agent started the Turn itself, a background report or a wake-up,
 * rather than the Operator. `requestKind` is what a decided request had asked; a decision
 * belongs with its request.
 */
export function notificationCategory(event: ControlEvent, native = false, requestKind: ParkKind | null = null): NotificationCategory | null {
  switch (event.type) {
    case 'approval.requested':
      return requestCategory(event.kind);
    case 'approval.decided':
      // The agent giving up is a reminder's last word; any other decision ends its request.
      if (event.reason === 'agent_park_cap') return 'reminder';
      return requestCategory(requestKind);
    case 'approval.reminder':
      return 'reminder';
    case 'plan.ready':
    case 'plan.updated':
    case 'plan.resolved':
      return 'plan';
    case 'turn.delta':
    case 'turn.output':
      return native ? 'agent_turn' : 'output';
    case 'turn.completed':
      // A completion that carries a plan is that plan's notification, not a result.
      if (event.plan_ready) return 'plan';
      return native ? 'agent_turn' : event.is_error || event.interrupted ? 'failed' : 'done';
    case 'session.settled':
      if (event.plan_ready) return 'plan';
      // A settlement names no Turn, so it is never known to be the agent's own.
      return event.outcome === 'failed' || event.outcome === 'interrupted' ? 'failed' : 'done';
    case 'session.exited':
      return 'exit';
    case 'session.created':
    case 'session.archived':
    case 'session.unarchived':
      return 'task';
    case 'notice':
      if (event.key === AUTO_UPDATE_NOTICE || event.key === AGENT_AUTO_UPDATE_NOTICE) return 'auto_update';
      return event.level === 'info' ? 'info' : 'warning';
    // Bookkeeping, progress shown as a state, and the replies to queries: no message.
    case 'turn.started':
    case 'turn.activity':
    case 'session.titled':
    case 'session.model':
    case 'session.controls':
    case 'session.settings.result':
    case 'session.settings.updated':
    case 'session.recovery':
    case 'session.background':
    case 'session.history.updated':
    case 'command.ack':
    case 'node.update.status':
    case 'inventory.result':
    case 'projects.result':
    case 'project.added':
    case 'project.removed':
    case 'directory.created':
    case 'directories.result':
    case 'agent.skills.result':
    case 'agent.options.result':
    case 'node.result':
    case 'agents.result':
    case 'sessions.result':
    case 'history.result':
    case 'pull_requests.result':
    case 'files.result':
    case 'attachment.result':
    case 'logs.result':
    case 'exec.result':
    case 'shells.result':
    case 'shell.attached':
    case 'shell.output':
    case 'shell.detached':
      return null;
  }
}

/** Enough to cover every Turn still running, and every request still waiting, on a busy fleet. */
const REMEMBERED = 1000;

/**
 * One reader's view of the categories of a stream of events. It has to see every event,
 * because only `turn.started` says who started a Turn and only `approval.requested` what a
 * request asked; give it each one before anything else may swallow it. A Turn whose start
 * it never saw counts as the Operator's, and a request it never saw as an Approval.
 */
export class NotificationGate {
  private readonly native = new Set<string>();
  private readonly kinds = new Map<string, ParkKind>();

  constructor(private readonly filter?: NotificationFilter) {}

  /** `scope` separates Nodes whose Session ids are not qualified, as the Hub's own are not. */
  observe(event: ControlEvent, scope = ''): void {
    if (event.type === 'approval.requested') {
      const key = `${scope}\u0000${event.approval_id}`;
      this.kinds.delete(key);
      this.kinds.set(key, event.kind);
      while (this.kinds.size > REMEMBERED) this.kinds.delete(this.kinds.keys().next().value!);
      return;
    }
    if (event.type !== 'turn.started' || event.trigger !== 'native') return;
    const key = turnKey(scope, event.session_id, event.turn_id);
    this.native.delete(key);
    this.native.add(key);
    while (this.native.size > REMEMBERED) this.native.delete(this.native.values().next().value!);
  }

  /** Whether the agent started this Turn itself. */
  startedByAgent(sessionId: string, turnId: string | null | undefined, scope = ''): boolean {
    return typeof turnId === 'string' && this.native.has(turnKey(scope, sessionId, turnId));
  }

  category(event: ControlEvent, scope = ''): NotificationCategory | null {
    const kind = event.type === 'approval.decided' ? this.kinds.get(`${scope}\u0000${event.approval_id}`) ?? null : null;
    return notificationCategory(event, this.startedByEventAgent(event, scope), kind);
  }

  /** The category of the files offered once `completion` ends its Turn. */
  filesCategory(completion: ControlEvent, scope = ''): NotificationCategory {
    return this.startedByEventAgent(completion, scope) ? 'agent_turn' : 'files';
  }

  /** Locked categories and messages with no category always go. A filter that fails lets it go too. */
  allows(category: NotificationCategory | null): boolean {
    if (category === null || LOCKED_NOTIFICATIONS.has(category) || !this.filter) return true;
    try {
      return this.filter(category);
    } catch {
      return true;
    }
  }

  /** Whether the message `event` would produce may be sent. */
  permits(event: ControlEvent, scope = ''): boolean {
    return this.allows(this.category(event, scope));
  }

  private startedByEventAgent(event: ControlEvent, scope: string): boolean {
    if (event.type !== 'turn.output' && event.type !== 'turn.completed' && event.type !== 'turn.delta') return false;
    return this.startedByAgent(event.session_id, event.turn_id, scope);
  }
}

function turnKey(scope: string, sessionId: string, turnId: string): string {
  return `${scope}\u0000${sessionId}\u0000${turnId}`;
}
