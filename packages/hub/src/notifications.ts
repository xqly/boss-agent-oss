import { LOCKED_NOTIFICATIONS, NOTIFICATION_GROUPS, type NotificationCategory, type NotificationFilter, type NotificationGroupId } from '@boss/protocol';
import type { HubStore } from './store.js';

/**
 * A User's choice of what reaches them (ADR-0029), read afresh for every message, so
 * a change applies to the next one without reconnecting anything. Locked categories
 * are the gate's to keep on; this only reports what is stored.
 */
export function notificationFilter(store: HubStore, userId: string): NotificationFilter {
  return (category) => !store.notificationsOff(userId).includes(category);
}

export interface NotificationsView {
  groups: Array<{
    id: NotificationGroupId;
    categories: Array<{ id: NotificationCategory; locked: boolean; on: boolean }>;
  }>;
}

/** Every group and category in order, with whether each reaches the User. */
export function notificationsView(off: readonly NotificationCategory[]): NotificationsView {
  const muted = new Set(off);
  return {
    groups: NOTIFICATION_GROUPS.map((group) => ({
      id: group.id,
      categories: group.categories.map((id) => {
        const locked = LOCKED_NOTIFICATIONS.has(id);
        return { id, locked, on: locked || !muted.has(id) };
      }),
    })),
  };
}
