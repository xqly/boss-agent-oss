/**
 * The Hub (ADR-0008): one upstream for every Node.
 *
 * Nodes dial in over `/node/v1` and carry the Control Protocol unchanged; the Operator
 * reaches all of them through the Client API (`docs/hub-api.md`) — the web page served
 * from `web/` today, the phone apps later.
 *
 * Like the protocol package, nothing here may name an instant-messaging platform or an
 * agent's wire format. `scripts/check-seam.sh` enforces it.
 */

export * from './wire.js';
export * from './tokens.js';
export * from './passwords.js';
export * from './store.js';
export * from './accounts.js';
export * from './channels.js';
export * from './self-update.js';
export * from './android-app.js';
export * from './config.js';
export * from './feed.js';
export * from './state.js';
export * from './push.js';
export * from './notifications.js';
export * from './registry.js';
export * from './metrics.js';
export * from './hub-metrics.js';
export * from './api.js';
export * from './static.js';
export * from './server.js';
export * from './node-client.js';
export * from './control-link.js';

export * from './files.js';
export { assistantAccess } from './assistant-access.js';
export { assistantTurnLog, recentAssistantTurns, turnOutcome, waitingAssistantMessages } from './assistant-log.js';
export type { AssistantTurnLog, AssistantTurnSummary, LoggedEntry, TurnOutcome, WaitingMessage } from './assistant-log.js';
