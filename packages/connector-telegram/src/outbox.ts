import { categoryPrefix } from '@boss/connector-common';
import type { BossTranslator } from '@boss/i18n';
import type { FileInfo, NotificationCategory } from '@boss/protocol';
import type { BotApi } from './api.js';
import { escapeHtml } from './render.js';
import type { EditMessageTextParams, SendMessageDraftParams, SendMessageParams, TelegramMessage } from './types.js';

type ParseMode = SendMessageParams['parse_mode'];

/**
 * The one place a message leaves for Telegram, and so the one place every message is
 * given its category (ADR-0044): its text starts with the category's label, written for
 * the text's parse mode, and captions, which go without one, as plain text.
 *
 * An edit replaces the whole text, so it is labelled again with the category of the
 * message it edits, and only once, whatever the text it is given starts with. A draft
 * with nothing in it yet is Telegram's "Thinking…", and has no words to label.
 */
export class TelegramOutbox {
  constructor(
    private readonly api: BotApi,
    private readonly i18n: BossTranslator,
  ) {}

  sendMessage(params: SendMessageParams, category: NotificationCategory): Promise<TelegramMessage> {
    return this.api.sendMessage({ ...params, text: this.labelled(params.text, params.parse_mode, category) });
  }

  editMessageText(params: EditMessageTextParams, category: NotificationCategory): Promise<TelegramMessage | boolean> {
    return this.api.editMessageText({ ...params, text: this.labelled(params.text, params.parse_mode, category) });
  }

  sendMessageDraft(params: SendMessageDraftParams, category: NotificationCategory): Promise<boolean> {
    return this.api.sendMessageDraft(params.text ? { ...params, text: this.labelled(params.text, params.parse_mode, category) } : params);
  }

  sendDocument(params: Parameters<BotApi['sendDocument']>[0], category: NotificationCategory): Promise<TelegramMessage> {
    return this.api.sendDocument(params.caption ? { ...params, caption: this.labelled(params.caption, undefined, category) } : params);
  }

  /** Captioned with the file's name. */
  sendMedia(chatId: number, file: FileInfo, data: Uint8Array, category: NotificationCategory): Promise<'native' | 'file'> {
    return this.api.sendMedia(chatId, file, data, this.labelled(file.name, undefined, category));
  }

  private labelled(text: string, parseMode: ParseMode, category: NotificationCategory): string {
    const plain = categoryPrefix(this.i18n, category);
    const label = parseMode === 'HTML' ? escapeHtml(plain) : parseMode === 'MarkdownV2' ? plain.replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, '\\$&') : plain;
    return text.startsWith(`${label} `) ? text : `${label} ${text}`;
  }
}
