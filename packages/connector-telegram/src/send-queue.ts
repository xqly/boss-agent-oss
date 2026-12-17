/**
 * The queue moved to `@boss/connector-common` when the Feishu and DingTalk
 * Connectors arrived: every platform meters sends per conversation, and the
 * ordering rules are the same everywhere. Re-exported here so this package's
 * public surface did not change. Telegram's own budget — 1 message per second
 * per chat — lives in `config.minSendIntervalMs`.
 */
export { SendQueue, type SendQueueOptions } from '@boss/connector-common';
