import type { ControlEvent } from './control.js';
import type { ParkKind, SessionBackground } from './session.js';

/**
 * Every message's category (ADR-0029, ADR-0044, ADR-0052).
 *
 * Every message a channel sends and every line Activity shows belongs to exactly one
 * category, and says which. Each User chooses, per category, what reaches their channels
 * and what Activity shows. The requests that leave an agent waiting on the Operator, and
 * the answers to what the Operator asked, cannot be switched off: a request nobody hears
 * of waits until its agent gives up (ADR-0004), and an answer withheld is a question
 * ignored. An edit of something already sent keeps the category of what it edits.
 *
 * The choice is the User's, kept by the Hub, and starts as `NOTIFICATIONS_START_OFF` says.
 * An upstream given no filter, such as a standalone Node's own, sends everything.
 *
 * The page loads this module as it is, so it imports nothing at run time.
 */

export const NOTIFICATION_GROUPS = [
  { id: 'attention', categories: ['approval', 'question', 'plan', 'reminder'] },
  { id: 'work', categories: ['progress', 'output', 'done', 'failed', 'files', 'agent_turn'] },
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
  progress: BOTH, output: BOTH, done: BOTH, failed: BOTH, files: PUSH, agent_turn: BOTH,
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
 * What a new User has switched off. An agent says a line between any two steps, so its
 * progress would ring the phone all day (ADR-0052); Activity shows it, one line a task.
 */
export const NOTIFICATIONS_START_OFF: Readonly<Record<NotificationSurface, readonly NotificationCategory[]>> = {
  activity: [],
  push: ['progress'],
};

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

/** Words this long are worth reading by themselves; what an agent says between two steps almost never is. */
const SUBSTANTIAL_LENGTH = 300;

/** A heading, a list item, a table's row or a fence, at the start of a line. */
const STRUCTURE = /^[ \t]*(?:#{1,6}[ \t]|[-*+][ \t]|\d{1,3}(?:[.)][ \t]|、)|\|.*\||```|~~~)/m;

/**
 * Whether what an agent said holds something to read, rather than a word on what it does
 * next: by its length and its form alone, so everybody who asks gets one answer (ADR-0052).
 */
export function isSubstantial(text: string | null | undefined): boolean {
  const words = text?.trim() ?? '';
  // A character past the first 65,536 takes two units, so only a short text needs counting.
  if (words.length >= SUBSTANTIAL_LENGTH * 2 || (words.length >= SUBSTANTIAL_LENGTH && Array.from(words).length >= SUBSTANTIAL_LENGTH)) return true;
  return STRUCTURE.test(words);
}

/**
 * How much background work goes on once a Turn has ended: tasks still running, and the
 * wake-ups the agent set itself to carry on with. A schedule that repeats is not work left
 * over, since it never ends, and counts the agent did not confirm are not counted.
 */
export function runningBackground(background: SessionBackground | undefined): number {
  if (!background?.known) return 0;
  return background.tasks + (background.details?.scheduled ?? []).filter((entry) => !entry.recurring).length;
}

/** What came before an event, as far as its category depends on it. */
export interface EventContext {
  /** The agent started the Turn itself, a background report or a wake-up, rather than the Operator. */
  native?: boolean;
  /** What a decided request had asked; a decision belongs with its request. */
  requestKind?: ParkKind | null;
  /** The Session's `runningBackground`. */
  running?: number;
}

/**
 * The category of every message `event` can produce, or null when it produces none
 * anywhere: a query's reply, bookkeeping, a Turn starting. Every event type is named
 * here, so a new one cannot be added without saying which it is (ADR-0044). Whether an
 * event produces a message at all stays each surface's own rule.
 */
export function notificationCategory(event: ControlEvent, { native = false, requestKind = null, running = 0 }: EventContext = {}): NotificationCategory | null {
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
    // A fragment is a preview of words that say what they are only once they are whole.
    case 'turn.delta':
      return 'progress';
    case 'turn.output':
      if (!isSubstantial(event.text)) return 'progress';
      return native ? 'agent_turn' : 'output';
    case 'turn.completed':
      // A completion that carries a plan is that plan's notification, not a result.
      if (event.plan_ready) return 'plan';
      if (!native) return event.is_error || event.interrupted ? 'failed' : 'done';
      // An agent that reports in while its background work goes on has not finished: the
      // Turn that brings the result will say so.
      return running > 0 && !event.is_error && !event.interrupted && !isSubstantial(event.result) ? 'progress' : 'agent_turn';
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
    case 'search.result':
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

/** Enough to cover every Turn still running, every request still waiting and every Session with work left, on a busy fleet. */
const REMEMBERED = 1000;

/**
 * One reader's view of the categories of a stream of events. It has to see every event,
 * because only `turn.started` says who started a Turn, only `approval.requested` what a
 * request asked, and only `session.background` what goes on when a Turn has ended; give it
 * each one before anything else may swallow it. A Turn whose start it never saw counts as
 * the Operator's, a request it never saw as an Approval, and work it never saw as none.
 */
export class NotificationGate {
  private readonly native = new Set<string>();
  private readonly kinds = new Map<string, ParkKind>();
  private readonly backgrounds = new Map<string, number>();

  constructor(private readonly filter?: NotificationFilter) {}

  /** `scope` separates Nodes whose Session ids are not qualified, as the Hub's own are not. */
  observe(event: ControlEvent, scope = ''): void {
    if (event.type === 'approval.requested') remember(this.kinds, keyOf(scope, event.approval_id), event.kind);
    else if (event.type === 'session.background') {
      const running = runningBackground(event.background);
      if (running > 0) remember(this.backgrounds, keyOf(scope, event.session_id), running);
      else this.backgrounds.delete(keyOf(scope, event.session_id));
    } else if (event.type === 'turn.started' && event.trigger === 'native') {
      const key = keyOf(scope, event.session_id, event.turn_id);
      this.native.delete(key);
      this.native.add(key);
      while (this.native.size > REMEMBERED) this.native.delete(this.native.values().next().value!);
    }
  }

  /** Whether the agent started this Turn itself. */
  startedByAgent(sessionId: string, turnId: string | null | undefined, scope = ''): boolean {
    return typeof turnId === 'string' && this.native.has(keyOf(scope, sessionId, turnId));
  }

  /** How much of the Session's background work goes on now that `event` ended a Turn; 0 for any other event. */
  running(event: ControlEvent, scope = ''): number {
    if (event.type !== 'turn.completed' && (event.type !== 'session.settled' || event.completion === false)) return 0;
    return this.backgrounds.get(keyOf(scope, event.session_id)) ?? 0;
  }

  category(event: ControlEvent, scope = ''): NotificationCategory | null {
    return notificationCategory(event, {
      native: (event.type === 'turn.output' || event.type === 'turn.completed') && this.startedByAgent(event.session_id, event.turn_id, scope),
      requestKind: event.type === 'approval.decided' ? this.kinds.get(keyOf(scope, event.approval_id)) ?? null : null,
      running: this.running(event, scope),
    });
  }

  /** The category of the files offered once `completion` ends its Turn: its own, when the agent started that Turn. */
  filesCategory(completion: ControlEvent, scope = ''): NotificationCategory {
    if (completion.type !== 'turn.completed' || !this.startedByAgent(completion.session_id, completion.turn_id, scope)) return 'files';
    return this.category(completion, scope) === 'progress' ? 'progress' : 'agent_turn';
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
}

function keyOf(...parts: string[]): string {
  return parts.join('\u0000');
}

/** Keeps `value` as the newest of `map`, which holds no more than `REMEMBERED`. */
function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > REMEMBERED) map.delete(map.keys().next().value!);
}
