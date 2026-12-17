import type { ControlEvent } from './control.js';

/**
 * What reaches the Operator unasked, by category (ADR-0029).
 *
 * Every message an upstream sends on its own initiative belongs to exactly one
 * category, and each User chooses which categories reach them. The three that leave
 * an agent waiting on the Operator cannot be switched off: a request nobody hears of
 * waits until its agent gives up (ADR-0004). A reply to something the Operator asked
 * for, and an edit of something already sent, belong to no category and always go.
 *
 * The choice is the User's, kept by the Hub. An upstream given no filter, such as a
 * standalone Node's own, sends everything, which is also every User's starting point.
 */

export const NOTIFICATION_GROUPS = [
  { id: 'attention', categories: ['approval', 'question', 'plan', 'reminder'] },
  { id: 'yours', categories: ['output', 'done', 'failed', 'files'] },
  { id: 'agent', categories: ['agent_turn'] },
  { id: 'other', categories: ['exit', 'warning', 'info', 'online', 'auto_update'] },
] as const;

export type NotificationGroupId = (typeof NOTIFICATION_GROUPS)[number]['id'];
export type NotificationCategory = (typeof NOTIFICATION_GROUPS)[number]['categories'][number];

/** Every category, in the order the groups list them. */
export const NOTIFICATION_CATEGORIES: readonly NotificationCategory[] = NOTIFICATION_GROUPS.flatMap(
  (group): readonly NotificationCategory[] => group.categories,
);

/** Requests that stop an agent until the Operator answers. Always sent. */
export const LOCKED_NOTIFICATIONS: ReadonlySet<NotificationCategory> = new Set<NotificationCategory>(['approval', 'question', 'plan']);

/**
 * The key of the notice HQ sends when a Leader it updated on its own could not follow it
 * (ADR-0042). It is the one notice with a category of its own, so the Operator can keep
 * these and still mute the Leaders' other warnings, or the other way round.
 */
export const AUTO_UPDATE_NOTICE = 'notice.autoUpdateFailed';

/** Whether a category reaches this User. Asked for every message, so a change applies to the next one. */
export type NotificationFilter = (category: NotificationCategory) => boolean;

const KNOWN = new Set<string>(NOTIFICATION_CATEGORIES);

export function isNotificationCategory(value: unknown): value is NotificationCategory {
  return typeof value === 'string' && KNOWN.has(value);
}

/**
 * The categories a User switched off, as stored: known, unlocked, once each, in list
 * order. Anything else is dropped rather than refused, so a stored value written by a
 * later or earlier Hub never silences a category it did not mean to.
 */
export function parseNotificationsOff(stored: string | null | undefined): NotificationCategory[] {
  if (!stored) return [];
  let value: unknown;
  try {
    value = JSON.parse(stored);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const off = new Set<unknown>(value);
  return NOTIFICATION_CATEGORIES.filter((category) => off.has(category) && !LOCKED_NOTIFICATIONS.has(category));
}

/**
 * The category of the message `event` would produce, or null for one that is not a
 * notification. `native` says the agent started the Turn itself — a background report
 * or a wake-up — rather than the Operator. Whether the event produces a message at all
 * stays the upstream's own rule; this only says which switch governs it.
 */
export function notificationCategory(event: ControlEvent, native = false): NotificationCategory | null {
  // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- Any other event is no notification of its own.
  switch (event.type) {
    case 'approval.requested':
      return event.kind === 'approval' ? 'approval' : 'question';
    case 'plan.ready':
    case 'plan.updated':
      return 'plan';
    case 'approval.reminder':
      return 'reminder';
    case 'approval.decided':
      // Only the agent giving up is news; a decision edits what was already sent.
      return event.reason === 'agent_park_cap' ? 'reminder' : null;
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
    case 'notice':
      if (event.key === AUTO_UPDATE_NOTICE) return 'auto_update';
      return event.level === 'info' ? 'info' : 'warning';
    default:
      return null;
  }
}

/** Enough to cover every Turn still running on a busy fleet. */
const NATIVE_TURN_LIMIT = 1000;

/**
 * One upstream's view of a User's choice. It has to see every event, because only
 * `turn.started` says who started a Turn; give it each one before anything else may
 * swallow it. A Turn whose start it never saw counts as the Operator's.
 */
export class NotificationGate {
  private readonly native = new Set<string>();

  constructor(private readonly filter?: NotificationFilter) {}

  /** `scope` separates Nodes whose Session ids are not qualified, as the Hub's own are not. */
  observe(event: ControlEvent, scope = ''): void {
    if (event.type !== 'turn.started' || event.trigger !== 'native') return;
    const key = turnKey(scope, event.session_id, event.turn_id);
    this.native.delete(key);
    this.native.add(key);
    while (this.native.size > NATIVE_TURN_LIMIT) this.native.delete(this.native.values().next().value!);
  }

  /** Whether the agent started this Turn itself. */
  startedByAgent(sessionId: string, turnId: string | null | undefined, scope = ''): boolean {
    return typeof turnId === 'string' && this.native.has(turnKey(scope, sessionId, turnId));
  }

  category(event: ControlEvent, scope = ''): NotificationCategory | null {
    return notificationCategory(event, this.startedByEventAgent(event, scope));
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
    if (event.type !== 'turn.output' && event.type !== 'turn.completed') return false;
    return this.startedByAgent(event.session_id, event.turn_id, scope);
  }
}

function turnKey(scope: string, sessionId: string, turnId: string): string {
  return `${scope}\u0000${sessionId}\u0000${turnId}`;
}
