import type { NotificationCategory } from '@boss/protocol';
import type { BossTranslator } from '@boss/i18n';

/**
 * A message's category, in the words every surface uses for it (ADR-0044): the same
 * name the page's Notifications view gives its row, so a label found on a message is
 * the switch to look for.
 */
export function categoryName(i18n: BossTranslator, category: NotificationCategory): string {
  return i18n.t(`web.notifications.categories.${category}`);
}

/** The name as plain text at the start of a message, for a channel without tags: `[Done]`, `【完成】`. */
export function categoryPrefix(i18n: BossTranslator, category: NotificationCategory): string {
  return i18n.t('common.categoryLabel', { name: categoryName(i18n, category) });
}
