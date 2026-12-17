/**
 * Shells: interactive login shells the Operator runs on a Node from the Hub page
 * (ADR-0024).
 *
 * A Shell is not a Session. It has no agent, no Turns and no transcript, and nothing
 * about it is recorded: every message here is ephemeral. None is journaled, queued for
 * a Node that is away, saved by the Hub, put in Activity or replayed. They are
 * answered by the process holding the Hub link, never by the execution Runtime, so a
 * Shell stays reachable while the Runtime is what is broken.
 *
 * Bytes cross the Node link base64-encoded, in both directions.
 */

/** A Shell's id. Its tmux session is `shell-<id>`; Claude's persistent terminals use `boss-<uuid>`. */
export const SHELL_ID = /^[a-f0-9]{32}$/;
/** One viewer's attachment to a Shell, chosen by the Hub for each page connection. */
export const ATTACH_ID = /^[a-f0-9]{32}$/;

/** At most this many Shells on one Node. */
export const SHELL_LIMIT = 16;
/** Scrollback each Shell keeps, and the most a viewer may ask to be sent when it attaches. */
export const SHELL_HISTORY_LINES = 5000;
/** The most output bytes in one `shell.output`. */
export const SHELL_OUTPUT_CHUNK = 32 * 1024;
/** The most input bytes in one `shell.input`. */
export const SHELL_INPUT_CHUNK = 16 * 1024;

export const SHELL_COLS = { min: 2, max: 500 } as const;
export const SHELL_ROWS = { min: 1, max: 300 } as const;

/**
 * Whether this Node can open Shells now, and why not:
 * - `disabled`: its config sets `shells: false`;
 * - `unsupported`: not Linux;
 * - `tmux_missing`: no tmux 3.4 or newer;
 * - `host_stopped`: its terminal host (`boss-terminal`) is not running.
 */
export type ShellStatus = 'ready' | 'disabled' | 'unsupported' | 'tmux_missing' | 'host_stopped';
export const SHELL_STATUSES: readonly ShellStatus[] = ['ready', 'disabled', 'unsupported', 'tmux_missing', 'host_stopped'];

/** Why an open or a close did not happen. */
export type ShellError = 'unavailable' | 'limit' | 'missing' | 'cwd_unavailable' | 'failed';
export const SHELL_ERRORS: readonly ShellError[] = ['unavailable', 'limit', 'missing', 'cwd_unavailable', 'failed'];

/**
 * Why a viewer is no longer attached:
 * - `detached`: it asked to be, or its client left;
 * - `ended`: the Shell exited;
 * - `closed`: the Operator closed it;
 * - `missing`: there is no such Shell;
 * - `unavailable`: Shells cannot be used on this Node now (`status` says why);
 * - `busy`: the Node has as many viewers as it allows;
 * - `host_stopped`: the terminal host went away;
 * - `failed`: the Node could not attach;
 * - `stopping`: the Node's gateway is stopping.
 */
export type ShellDetachReason = 'detached' | 'ended' | 'closed' | 'missing' | 'unavailable' | 'busy' | 'host_stopped' | 'failed' | 'stopping';
export const SHELL_DETACH_REASONS: readonly ShellDetachReason[] = ['detached', 'ended', 'closed', 'missing', 'unavailable', 'busy', 'host_stopped', 'failed', 'stopping'];

/**
 * One Shell as the Node lists it. `command` is what runs in it now and `cwd` where;
 * no title is reported, because programs set a terminal's title themselves.
 */
export interface ShellSummary {
  shell_id: string;
  created_at: number;
  activity_at: number | null;
  /** Clients attached to it right now, the Hub's viewers included. */
  attached: number;
  command: string | null;
  cwd: string | null;
}

/** The commands that concern Shells. None is ever journaled, queued or replayed. */
export const SHELL_COMMAND_TYPES: ReadonlySet<string> = new Set([
  'shells.query', 'shell.open', 'shell.close',
  'shell.attach', 'shell.input', 'shell.resize', 'shell.ack', 'shell.detach',
]);

/** The events that belong to one viewer alone, routed by `attach_id`. */
export const SHELL_VIEWER_EVENT_TYPES: ReadonlySet<string> = new Set(['shell.attached', 'shell.output', 'shell.detached']);

export function isShellCommand(type: unknown): boolean {
  return typeof type === 'string' && SHELL_COMMAND_TYPES.has(type);
}

export function isShellViewerEvent(type: unknown): boolean {
  return typeof type === 'string' && SHELL_VIEWER_EVENT_TYPES.has(type);
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Canonical base64 that decodes to at most `maxBytes`, and to at least one byte. */
export function validBase64(value: unknown, maxBytes: number): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4 * Math.ceil(maxBytes / 3) || !BASE64.test(value)) return false;
  const bytes = value.length / 4 * 3 - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0);
  return bytes > 0 && bytes <= maxBytes;
}

export function validShellSize(cols: unknown, rows: unknown): boolean {
  return Number.isSafeInteger(cols) && (cols as number) >= SHELL_COLS.min && (cols as number) <= SHELL_COLS.max
    && Number.isSafeInteger(rows) && (rows as number) >= SHELL_ROWS.min && (rows as number) <= SHELL_ROWS.max;
}

export function validShellId(value: unknown): value is string {
  return typeof value === 'string' && SHELL_ID.test(value);
}

export function validAttachId(value: unknown): value is string {
  return typeof value === 'string' && ATTACH_ID.test(value);
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function requestId(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 200;
}

/** A Shell command as it may arrive at a Node: every field present and in range. */
export function validShellCommand(value: unknown): boolean {
  const v = record(value);
  if (!v) return false;
  switch (v.type) {
    case 'shells.query': return requestId(v.request_id);
    case 'shell.open':
      return requestId(v.request_id) && validShellId(v.shell_id) && validShellSize(v.cols, v.rows)
        && (v.cwd === null || (typeof v.cwd === 'string' && v.cwd.length > 0 && v.cwd.length <= 4096 && !v.cwd.includes('\0')));
    case 'shell.close': return requestId(v.request_id) && validShellId(v.shell_id);
    case 'shell.attach':
      return validAttachId(v.attach_id) && validShellId(v.shell_id) && validShellSize(v.cols, v.rows)
        && Number.isSafeInteger(v.history) && (v.history as number) >= 0 && (v.history as number) <= SHELL_HISTORY_LINES;
    case 'shell.input': return validAttachId(v.attach_id) && validBase64(v.data, SHELL_INPUT_CHUNK);
    case 'shell.resize': return validAttachId(v.attach_id) && validShellSize(v.cols, v.rows);
    case 'shell.ack': return validAttachId(v.attach_id) && Number.isSafeInteger(v.bytes) && (v.bytes as number) >= 0;
    case 'shell.detach': return validAttachId(v.attach_id);
    default: return false;
  }
}

export function validShellSummary(value: unknown): value is ShellSummary {
  const v = record(value);
  const text = (entry: unknown) => entry === null || (typeof entry === 'string' && entry.length <= 4096);
  return !!v && validShellId(v.shell_id)
    && Number.isSafeInteger(v.created_at) && (v.created_at as number) >= 0
    && (v.activity_at === null || (Number.isSafeInteger(v.activity_at) && (v.activity_at as number) >= 0))
    && Number.isSafeInteger(v.attached) && (v.attached as number) >= 0
    && text(v.command) && text(v.cwd);
}

/** The fields of a `shells.result` beyond its `request_id`. */
export function validShellsResult(value: unknown): boolean {
  const v = record(value);
  return !!v && SHELL_STATUSES.includes(v.status as ShellStatus)
    && Array.isArray(v.shells) && v.shells.length <= SHELL_LIMIT * 4 && v.shells.every(validShellSummary)
    && Number.isSafeInteger(v.limit) && (v.limit as number) >= 0
    && (v.shell_id === undefined || validShellId(v.shell_id))
    && (v.created === undefined || typeof v.created === 'boolean')
    && (v.error === undefined || SHELL_ERRORS.includes(v.error as ShellError))
    && (v.path === undefined || (typeof v.path === 'string' && v.path.length <= 4096));
}

/** A viewer's event as it may arrive at the Hub. */
export function validShellViewerEvent(value: unknown): boolean {
  const v = record(value);
  if (!v || !validAttachId(v.attach_id)) return false;
  switch (v.type) {
    case 'shell.attached': return validShellId(v.shell_id);
    case 'shell.output': return validBase64(v.data, 2 * SHELL_OUTPUT_CHUNK);
    case 'shell.detached':
      return SHELL_DETACH_REASONS.includes(v.reason as ShellDetachReason)
        && (v.status === undefined || SHELL_STATUSES.includes(v.status as ShellStatus));
    default: return false;
  }
}
