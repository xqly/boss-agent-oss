import {
  LOCKED_NOTIFICATIONS,
  NOTIFICATION_GROUPS,
  appearsOn,
  type NotificationCategory,
  type NotificationFilter,
  type NotificationGroupId,
  type NotificationSurface,
} from '@boss/protocol';
import type { HubStore } from './store.js';

/**
 * A User's choice of what reaches their channels (ADR-0029), read afresh for every
 * message, so a change applies to the next one without reconnecting anything. Locked
 * categories are the gate's to keep on; this only reports what is stored.
 */
export function notificationFilter(store: HubStore, userId: string): NotificationFilter {
  return (category) => !store.notificationsOff(userId).includes(category);
}

/** One category's place on each surface: null where it never appears, else whether it does. */
export interface NotificationRow {
  id: NotificationCategory;
  locked: boolean;
  activity: boolean | null;
  push: boolean | null;
}

export interface NotificationsView {
  groups: Array<{ id: NotificationGroupId; categories: NotificationRow[] }>;
}

/** Every group and category in order, with whether each shows in Activity and reaches the channels. */
export function notificationsView(off: Readonly<Record<NotificationSurface, readonly NotificationCategory[]>>): NotificationsView {
  const muted = { activity: new Set(off.activity), push: new Set(off.push) };
  const on = (id: NotificationCategory, locked: boolean, surface: NotificationSurface): boolean | null =>
    appearsOn(id, surface) ? locked || !muted[surface].has(id) : null;
  return {
    groups: NOTIFICATION_GROUPS.map((group) => ({
      id: group.id,
      categories: group.categories.map((id) => {
        const locked = LOCKED_NOTIFICATIONS.has(id);
        return { id, locked, activity: on(id, locked, 'activity'), push: on(id, locked, 'push') };
      }),
    })),
  };
}

/** What `notificationsView` needs of the store for one User. */
export function storedNotifications(store: HubStore, userId: string): Record<NotificationSurface, NotificationCategory[]> {
  return { activity: store.notificationsOff(userId, 'activity'), push: store.notificationsOff(userId, 'push') };
}
