/** The slice of the Telegram Bot API (10.3) that this Connector actually uses. */

export interface TelegramUser {
  /**
   * Up to 52 significant bits, and the **only** thing to authorise on. Usernames
   * are optional, freely reassignable, and reclaimable by someone else after
   * release (ARCHITECTURE §5).
   */
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
  can_manage_bots?: boolean;
}

export interface TelegramChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  username?: string;
}

export interface TelegramMessage {
  message_id: number;
  /** Optional in the schema — absent for channel posts and anonymous admins. */
  from?: TelegramUser;
  chat: TelegramChat;
  date: number;
  text?: string;
  /** Present once topics are in play. Overloaded; verify before depending on it. */
  message_thread_id?: number;
  is_topic_message?: boolean;
}

export interface TelegramCallbackQuery {
  id: string;
  /** Always present, and it is the *presser* — not the message author. */
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

/**
 * The Operator pressed Stop on a draft sent with `can_stop` (Bot API 10.3). Carries no
 * sender: a draft only exists in a private chat, so the chat *is* the presser.
 */
export interface MessageGenerationStopped {
  chat: TelegramChat;
  message_thread_id?: number;
  draft_id: number;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
  stopped_message_generation?: MessageGenerationStopped;
}

/**
 * An ephemeral preview of a message still being written (Bot API 9.3; `can_stop` and
 * `keep_on_stop` 10.3). Private chats only. It lives about thirty seconds unless
 * refreshed and vanishes when the bot sends a real message, which is what persists it.
 */
export interface SendMessageDraftParams {
  chat_id: number;
  message_thread_id?: number;
  /** Non-zero. Updates to the same id animate; a new id replaces without animation. */
  draft_id: number;
  /** Empty shows a "Thinking…" placeholder. */
  text?: string;
  parse_mode?: 'HTML' | 'MarkdownV2';
  can_stop?: boolean;
  keep_on_stop?: boolean;
}

export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
  /** Bot API 10.3. Omitted unless configured, in case the server predates it. */
  style?: 'danger' | 'success' | 'primary';
  disabled?: boolean;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface SendMessageParams {
  chat_id: number;
  text: string;
  parse_mode?: 'HTML' | 'MarkdownV2';
  reply_markup?: InlineKeyboardMarkup;
  message_thread_id?: number;
  reply_to_message_id?: number;
  link_preview_options?: { is_disabled?: boolean };
}

export interface EditMessageTextParams {
  chat_id: number;
  message_id: number;
  text: string;
  parse_mode?: 'HTML' | 'MarkdownV2';
  /** Omit entirely to strip the buttons. */
  reply_markup?: InlineKeyboardMarkup;
  link_preview_options?: { is_disabled?: boolean };
}

export interface AnswerCallbackQueryParams {
  callback_query_id: string;
  /** 0–200 characters. */
  text?: string;
  show_alert?: boolean;
}
