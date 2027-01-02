/**
 * The Control Protocol.
 *
 * This package is the seam described in ADR-0001. Nothing in it — no type, no
 * identifier, no comment — may mention an instant-messaging platform. It speaks
 * only Sessions, Turns, Approvals and Clarifications; translating those into
 * messages, buttons and threads is entirely the Connector's job.
 *
 * `scripts/check-seam.sh` enforces this mechanically.
 *
 * It also carries the Agent Adapter port (`agent.ts`), the Daemon's *downstream*
 * seam. Same rule applies in the other direction: no agent CLI's flags or
 * envelope shapes appear there either.
 */

export * from './ids.js';
export * from './session.js';
export * from './plan.js';
export * from './assistant.js';
export * from './status.js';
export * from './node-report.js';
export * from './agents.js';
export * from './system-report.js';
export * from './elicitation.js';
export * from './control.js';
export * from './completion.js';
export * from './notifications.js';
export * from './agent.js';
export * from './transcript.js';
export * from './pull-requests.js';
export * from './agent-options.js';
export * from './skills.js';
export * from './session-settings.js';
export * from './link.js';
export * from './ndjson.js';
export * from './hook-ipc.js';
export * from './names.js';
export * from './store.js';
export * from './logging.js';
export * from './session-debug.js';
export * from './service-log.js';
export * from './deployment.js';

export * from './files.js';
export * from './attachments.js';
export * from './exec.js';
export * from './shells.js';
export * from './file-reference.js';
export * from './search.js';
