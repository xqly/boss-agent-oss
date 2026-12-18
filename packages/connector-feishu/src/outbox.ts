import type { FileInfo, NotificationCategory } from '@boss/protocol';
import type { BossTranslator } from '@boss/i18n';
import { categoryName } from '@boss/connector-common';
import type { FeishuApi, SentMessage } from './api.js';
import { labelCard } from './label.js';
import type { PendingCard } from './pending-card.js';
import type { ProseCard } from './render.js';

/**
 * The one way a message leaves for Feishu (ADR-0044). Every send and every edit names
 * its category and goes out wearing it; `pnpm lint` refuses a call to the API's sending
 * methods anywhere else in the Connector. A file carries its category too, though
 * Feishu gives a file nowhere to show it.
 */
export class FeishuOutbox {
  constructor(private readonly api: FeishuApi, private readonly i18n: BossTranslator) {}

  /** The card as it goes out, label and all; what to keep for a later edit. */
  label<T extends PendingCard | ProseCard>(card: T, category: NotificationCategory): T {
    return labelCard(card, categoryName(this.i18n, category));
  }

  sendCard(openId: string, card: PendingCard | ProseCard, category: NotificationCategory): Promise<SentMessage | null> {
    return this.api.sendCard(openId, this.label(card, category));
  }

  /** An edit keeps the category of the message it changes. */
  updateCard(messageId: string, card: PendingCard | ProseCard, category: NotificationCategory): Promise<void> {
    return this.api.updateCard(messageId, this.label(card, category));
  }

  sendFile(openId: string, filename: string, content: string, _category: NotificationCategory): Promise<void> {
    return this.api.sendFile(openId, filename, content);
  }

  get canSendMedia(): boolean {
    return !!this.api.sendMedia;
  }

  sendMedia(openId: string, file: FileInfo, data: Uint8Array, _category: NotificationCategory): Promise<'native' | 'file' | 'unsupported'> {
    if (!this.api.sendMedia) throw new Error('this Feishu API sends no media');
    return this.api.sendMedia(openId, file, data);
  }
}
