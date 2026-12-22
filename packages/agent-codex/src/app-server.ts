/**
 * The slice of Codex's app-server protocol this adapter speaks.
 *
 * ⚠️ Captured from `codex app-server generate-ts --experimental` on **codex-cli
 * 0.147.0**, where the command is itself marked experimental — so, like Claude
 * Code's stream-json envelope, not a stable public contract. Every field is read
 * defensively; `BOSS_SMOKE_CODEX=1` re-checks the whole loop against the real binary
 * (docs/research/codex-app-server.md).
 * The optional `approvalsReviewer` field was checked against 0.166.0.
 *
 * The wire format is JSON-RPC 2.0 over NDJSON on stdio, without the `jsonrpc` member.
 */

export const VERIFIED_AGAINST_CODEX = '0.147.0';

export interface JsonRpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

/* ── client → server ───────────────────────────────────────────────────── */

export type AskForApproval = 'untrusted' | 'on-request' | 'never';
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type ApprovalsReviewer = 'user' | 'auto_review';

export interface ThreadStartParams {
  cwd?: string | null;
  model?: string | null;
  approvalPolicy?: AskForApproval | null;
  approvalsReviewer?: ApprovalsReviewer | null;
  sandbox?: SandboxMode | null;
}

export interface ThreadResumeParams extends ThreadStartParams {
  threadId: string;
}

/**
 * A new thread holding a copy of `threadId`'s history (ADR-0027). Measured on 0.166.0 and
 * 0.172.0: another process may fork a thread while its own server runs a Turn in it;
 * the fork takes the writer lock of the new thread only, and the Turn in progress is
 * copied as interrupted. `attachToSource` writes to the source, so it is never sent.
 */
export interface ThreadForkParams extends ThreadStartParams {
  threadId: string;
}

export interface ThreadResponse {
  thread?: ThreadInfo;
  model?: string;
  /** Captured on 0.166.0, like the rest of the fields the title helper uses. */
  modelProvider?: string;
  reasoningEffort?: string | null;
  /** The legacy view of the thread's permissions; `{ type: 'readOnly' }` for a read-only one. */
  sandbox?: { type?: string } | null;
  /** The named or built-in profile behind them, such as `:workspace` or a user's own. */
  activePermissionProfile?: { id?: string } | null;
}

/**
 * What a thread says about itself. `name` is the one it was given — in Codex's own UI,
 * or by `thread/name/set` — and `preview` is Codex's own one-line view of its first
 * prompt, empty until there is one. The app-server never names a thread by itself.
 */
export interface ThreadInfo {
  path?: string | null;
  id?: string;
  name?: string | null;
  preview?: string;
}

export interface TurnStartResponse {
  turn?: { id?: string };
}

/* ── server → client notifications ─────────────────────────────────────── */

export interface ThreadItem {
  type?: string;
  id?: string;
  /** `agentMessage` or a completed `plan`. */
  text?: string;
  /** `agentMessage`: `commentary` for asides, `final_answer` for the answer. */
  phase?: string | null;
  /** `commandExecution` */
  command?: string;
  commandActions?: Array<{ type?: string; command?: string }> | null;
  /** `fileChange` */
  changes?: Array<{ path?: string; kind?: unknown }>;
  /** `mcpToolCall` */
  server?: string;
  tool?: string;
  arguments?: unknown;
}

export interface TurnPayload {
  id?: string;
  items?: ThreadItem[];
  status?: 'completed' | 'interrupted' | 'failed' | 'inProgress' | string;
  error?: { message?: string } | null;
  durationMs?: number | null;
}

/* ── server → client requests ──────────────────────────────────────────── */

export interface CommandApprovalParams {
  threadId?: string;
  turnId?: string;
  itemId?: string;
  command?: string | null;
  cwd?: string | null;
  reason?: string | null;
  commandActions?: Array<{ type?: string; command?: string }> | null;
  /** What this prompt will accept. Measured to omit `decline`, which is honoured anyway. */
  availableDecisions?: unknown[];
}

export interface FileChangeApprovalParams {
  threadId?: string;
  turnId?: string;
  itemId?: string;
  reason?: string | null;
  grantRoot?: string | null;
}

export interface UserInputParams {
  threadId?: string;
  turnId?: string;
  itemId?: string;
  questions?: Array<{
    id?: string;
    header?: string;
    question?: string;
    /** The agent will take an answer that is none of the options. */
    isOther?: boolean;
    isSecret?: boolean;
    options?: Array<{ label?: string; description?: string }> | null;
  }>;
}

export interface ElicitationParams {
  threadId?: string;
  turnId?: string | null;
  serverName?: string;
  mode?: 'form' | 'openai/form' | 'url' | string;
  message?: string;
  requestedSchema?: unknown;
}

export const METHOD = {
  initialize: 'initialize',
  initialized: 'initialized',
  threadStart: 'thread/start',
  threadResume: 'thread/resume',
  // Captured on 0.166.0 and 0.172.0 for side chats (ADR-0027).
  threadFork: 'thread/fork',
  turnStart: 'turn/start',
  turnInterrupt: 'turn/interrupt',
  threadRead: 'thread/read',
  // Captured on 0.166.0 for the title helper (ADR-0021).
  threadSetName: 'thread/name/set',
  threadUnsubscribe: 'thread/unsubscribe',
  accountRead: 'account/read',
  modelList: 'model/list',
  configRead: 'config/read',
  // Captured on 0.166.0 for trusting Boss Agent's own hooks (ADR-0050), as Codex's /hooks "Trust all" does.
  hooksList: 'hooks/list',
  configBatchWrite: 'config/batchWrite',
  collaborationModeList: 'collaborationMode/list',
  // notifications
  threadNameUpdated: 'thread/name/updated',
  turnStarted: 'turn/started',
  turnCompleted: 'turn/completed',
  itemStarted: 'item/started',
  itemCompleted: 'item/completed',
  messageDelta: 'item/agentMessage/delta',
  planDelta: 'item/plan/delta',
  requestResolved: 'serverRequest/resolved',
  error: 'error',
  // server requests
  commandApproval: 'item/commandExecution/requestApproval',
  fileChangeApproval: 'item/fileChange/requestApproval',
  userInput: 'item/tool/requestUserInput',
  elicitation: 'mcpServer/elicitation/request',
} as const;
