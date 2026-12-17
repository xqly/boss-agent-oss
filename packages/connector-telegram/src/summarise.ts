/**
 * The summarisers moved to `@boss/connector-common` when the Feishu and DingTalk
 * Connectors arrived: what an Approval card *says* must not depend on which app
 * buzzed. Re-exported here so this package's public surface did not change.
 */
export { summariseTool, type ToolCard } from '@boss/connector-common';
