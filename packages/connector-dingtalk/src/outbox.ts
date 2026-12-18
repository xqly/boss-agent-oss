import { categoryPrefix } from '@boss/connector-common';
import type { BossTranslator } from '@boss/i18n';
import type { FileInfo, NotificationCategory } from '@boss/protocol';
import type { DingTalkApi } from './api.js';
import type { ActionButton } from './render.js';

/**
 * Markdown reads a heading, a quote, a list, a fence, a rule or indented code only at the
 * start of a line, so a body that opens with one keeps it on a line of its own.
 */
const BLOCK_START = /^(?: {4}| {0,3}(?:#{1,6}(?: |$)|>|[-+*](?: |$)|\d{1,9}[.)](?: |$)|`{3}|~{3}|(?:[-*_] *){3,}$))/;

/**
 * The one place a message leaves for DingTalk, and so the one place every message is
 * given its category (ADR-0044).
 *
 * A message has two texts that are never on screen together: the title, which the
 * conversation list and the phone's notification show, and the body, which the chat
 * shows. Both start with the label, so it is the first thing read wherever the message
 * is read. The label is catalog words with no markup in them, and goes in unescaped as
 * this Connector's help and usage lines do: brackets followed by a space are no link,
 * and escaped they would show their backslashes. A file has no words to label.
 */
export class DingTalkOutbox {
  constructor(
    private readonly api: DingTalkApi,
    private readonly i18n: BossTranslator,
  ) {}

  sendMarkdown(staffId: string, title: string, text: string, category: NotificationCategory): Promise<void> {
    return this.api.sendMarkdown(staffId, this.title(title, category), this.body(text, category));
  }

  sendActionCard(staffId: string, card: { title: string; text: string; buttons: ActionButton[] }, category: NotificationCategory): Promise<void> {
    return this.api.sendActionCard(staffId, { ...card, title: this.title(card.title, category), text: this.body(card.text, category) });
  }

  /** 'unsupported' where this robot cannot send files at all. */
  async sendMedia(staffId: string, file: FileInfo, data: Uint8Array, _category: NotificationCategory): Promise<'native' | 'file' | 'unsupported'> {
    return this.api.sendMedia ? this.api.sendMedia(staffId, file, data) : 'unsupported';
  }

  /** What the label takes of a body, so a body cut to a budget leaves room for it. */
  labelRoom(category: NotificationCategory): number {
    return categoryPrefix(this.i18n, category).length + 2;
  }

  private title(title: string, category: NotificationCategory): string {
    return `${categoryPrefix(this.i18n, category)} ${title}`;
  }

  private body(text: string, category: NotificationCategory): string {
    const label = categoryPrefix(this.i18n, category);
    return BLOCK_START.test(text.split('\n', 1)[0] ?? '') ? `${label}\n\n${text}` : `${label} ${text}`;
  }
}
