import { validExecResult, validExecRun, validAttachmentChunk, validAttachmentResult, validFileOperation, validFileResult, validLogsQuery, validLogsResult, isControlEvent, validBuild, validUpdateProgress, validSessionBackground, isShellCommand, validShellCommand, validShellsResult, validShellViewerEvent, normalizeSessionState, PULL_REQUESTS_MAX, PULL_REQUEST_LOOKUP_ERRORS, PULL_REQUEST_REPOSITORY, PULL_REQUEST_STATES, PULL_REQUEST_TITLE_MAX, SEARCH_HITS_MAX } from '@boss/protocol';
import type { ControlCommand, ControlEvent, NotificationCategory, SessionSummary } from '@boss/protocol';

/**
 * What travels on the Hub's two sockets, and nothing else.
 *
 * A frame wraps a Control Protocol event or command. Legacy Session state names are
 * normalized on receipt. A Node is named in the frame around a message — the
 * envelope — and never inside it, so the Daemon stays unaware that it has company
 * (ADR-0001, ADR-0008).
 */

/** Node link version. A Node that speaks another one is refused with CLOSE_BAD_PROTOCOL. */
export const NODE_PROTOCOL_VERSION = 1;

/** Client API version, in every path (`/api/v1`) and in `/health`. */
export const API_VERSION = 1;

export const NODE_PATH = '/node/v1';
export const STREAM_PATH = '/api/v1/stream';
/** One page connection to one Shell (ADR-0024): binary frames carry bytes, text frames control. */
export const SHELL_PATH = '/api/v1/shell';

/**
 * Generous for one Control message, which is at most a tool input and an agent's
 * reply; small enough that a misbehaving peer cannot make the Hub buffer a disk.
 */
export const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

/** On every answer of HQ's own, so that the page can tell one from a proxy's (ADR-0054). */
export const HQ_HEADER = 'X-Boss-HQ';

/** A newer connection for the same Node replaced this one. Do not race it. */
export const CLOSE_SUPERSEDED = 4001;
/** The peer spoke a Node link version this Hub does not. */
export const CLOSE_BAD_PROTOCOL = 4400;
/** No token, a wrong token, a token of the wrong scope, or one revoked mid-connection. */
export const CLOSE_UNAUTHORISED = 4401;
/** Its reason when no sign-in came in time. The page reads it: nothing is wrong with the sign-in, so it tries again. */
export const AUTH_LATE = 'auth required';
/** A good sign-in that may not follow the stream: the Admin's, who owns no Nodes. */
export const CLOSE_FORBIDDEN = 4403;

/* Close codes of the Shell socket, beside 4401 and 4403 above. */
/** The first frame was not a well-formed request for one Shell. */
export const CLOSE_SHELL_INVALID = 4400;
/** No such Node among the User's own, answered alike for another User's. */
export const CLOSE_SHELL_UNKNOWN = 4404;
/** The Node cannot open Shells: an older build, or not ready (the reason says why). */
export const CLOSE_SHELL_UNAVAILABLE = 4409;
/** The Shell exited, was closed, or no longer exists. Reconnecting will not bring it back. */
export const CLOSE_SHELL_ENDED = 4410;
/** Too many Shell connections, for this User or on this Node. */
export const CLOSE_SHELL_BUSY = 4429;
/** The Node went away. Reconnecting may work once it is back. */
export const CLOSE_SHELL_OFFLINE = 4503;
/** The Node did not answer in time. */
export const CLOSE_SHELL_TIMEOUT = 4504;

/**
 * Node names appear in URL paths, log lines and the page's sidebar. Lower-case, short,
 * and safe in all three without escaping.
 */
export const NODE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function isNodeName(value: unknown): value is string {
  return typeof value === 'string' && NODE_NAME.test(value);
}

/* ── Node link: Node ⇄ Hub ─────────────────────────────────────────────── */

export interface NodeHelloFrame {
  execution_source?: string;
  t: 'hello';
  proto: number;
  /** The Leader's release. */
  boss_version: string;
  build?: import('@boss/protocol').BuildInfo;
  /**
   * The Node dropped events while it could not reach the Hub. The Hub re-reads the
   * Node's inventory on every connection anyway; this says the feed has a hole too.
   */
  gap: boolean;
  /**
   * What this Node's Daemon can be asked beyond what every one can: see
   * `NODE_FEATURES`. The Hub asks nothing a Node has not named, so an older Node — which
   * sends none, and would log every unknown command it was sent — is left alone. An
   * older Hub drops the field.
   */
  features: string[];
}

/**
 * - `node.query` — answers with its Node report.
 * - `inventory.exited` — lists the Sessions that ended in the last day when asked.
 * - `files.preview` — lists folders and reads regular files in bounded chunks.
 * - `directories.query` — browses folders on the Node.
 * - `project.add` — registers an existing folder in the Node's configuration.
 * - `project.remove` — removes a registration while preserving the folder and Sessions.
 * - `directory.create` — makes one folder inside an existing one, without registering it.
 * - `session.cwd` — starts a Session in an existing folder without a configured Project.
 * - `agent.options` — reads native model and configuration choices.
 * - `agent.skills` — discovers native workflows and accepts a selected skill with input.
 * - `session.options` — persists per-conversation model, effort and work mode.
 * - `prompt.options` — changes saved modes before an idle Session's next Turn.
 * - `prompt.settings` — also accepts model and reasoning effort with that message.
 * - `session.archive` — marks work complete, restores it and filters task history.
 * - `session.side` — starts side chats: `session.create` with `side_of` (ADR-0027).
 * - `session.pull_requests` — lists the GitHub pull requests a Session names (ADR-0030).
 * - `session.background_details` — lists the background work it counts, with `background.details` (ADR-0031).
 * - `prompt.attachments` — keeps files sent by `attachment.put` and hands them over with a message (ADR-0035).
 * - `session.attachments` — hands such files over with a new Session's first message too (ADR-0038).
 * - `attachments.25mib` — takes files up to 25 MiB; without it, a chunk of one over 10 MiB is dropped unanswered (ADR-0035).
 * - `agents.manage` — reads, installs, updates, removes and sets its agents: `agents.query` and `agents.change` (ADR-0050).
 * - `session.search` — finds Sessions by their titles, Projects and conversations: `search.query` (ADR-0061).
 *
 * `logs.query` (reads the Node's own service logs), `node.update`, `shell` (Shells,
 * ADR-0024), `shell.login` (a Shell that starts an agent's sign-in, ADR-0050) and `exec`
 * (runs one command for a confirmed Proposal, ADR-0038) are not in this list: the process holding the Hub link answers them itself
 * and adds them to what it announces, because the execution service behind it may be an
 * older build, or the thing that is broken.
 */
export const NODE_FEATURES = ['agent.skills', 'session.settings', 'files.preview', 'session.plan', 'node.query', 'inventory.exited', 'directories.query', 'project.add', 'project.remove', 'directory.create', 'session.cwd', 'agent.options', 'session.options', 'prompt.options', 'prompt.settings', 'session.archive', 'session.side', 'session.pull_requests', 'session.background_details', 'prompt.attachments', 'session.attachments', 'attachments.25mib', 'agents.manage', 'session.search'] as const;

export interface NodeEventFrame {
  t: 'event';
  event: ControlEvent;
}

export type NodeToHubFrame = NodeHelloFrame | NodeEventFrame;

export interface WelcomeFrame {
  execution_ack?: { source: string; seq: number };
  t: 'welcome';
  /** Resolved from the token. The Node does not get to say who it is. */
  node: string;
  hub_epoch: string;
  now: number;
}

export interface HubCommandFrame {
  t: 'command';
  command: ControlCommand;
}

export type HubToNodeFrame = WelcomeFrame | HubCommandFrame | { t: 'execution.ack'; cursor: { source: string; seq: number } };

/* ── Client stream: page or app ⇄ Hub ──────────────────────────────────── */

/** The first frame a client sends: the token travels here, not in the URL. */
export interface ClientAuthFrame {
  t: 'auth';
  token: string;
}

/**
 * All a client may send after that: is this connection still there? A page cannot see the
 * WebSocket's own pings, and nothing else tells it that a connection died in silence (ADR-0054).
 */
export interface ClientPingFrame {
  t: 'ping';
  id: number;
}

export interface StreamHelloFrame {
  t: 'hello';
  hub_epoch: string;
  /** The newest feed sequence number at the moment of connecting. */
  seq: number;
  /** The Hub's clock, so a client can correct deadlines for its own skew. */
  now: number;
  /** This Hub answers `ping`. One from before says nothing, and leaves a ping without a word. */
  pings: true;
}

/** The answer to the `ping` with this `id`, sent at once. */
export interface StreamPongFrame {
  t: 'pong';
  id: number;
}

/**
 * One Control event from one Node.
 *
 * `seq` is null for progress that is delivered live and never kept — `turn.delta` and
 * `turn.activity` — because there is nothing to resume from: the whole of it arrives
 * again on `turn.output`.
 */
export interface EventEnvelope {
  historical?: boolean;
  t: 'event';
  seq: number | null;
  hub_epoch: string;
  node: string;
  /** The Hub's clock when it arrived; `event.ts` is the Node's. */
  received_at: number;
  event: ControlEvent;
  /**
   * The category of whatever message the event makes, or null when it makes none
   * (ADR-0044). HQ names it, having seen every event before it, so the page never has to
   * know who started a Turn. Absent from frames an older HQ kept.
   */
  category?: NotificationCategory | null;
  /**
   * On a completion, how much of the Session's background work goes on: tasks still
   * running, and wake-ups the agent set itself to carry on with (ADR-0052). Absent when
   * none does.
   */
  running?: number;
}

/**
 * A Node came or went. `resynced` is set when the Hub has just replaced its picture of
 * the Node from a fresh inventory, which is the cue for a client to re-fetch.
 */
export interface NodeStatusFrame {
  t: 'node.status';
  seq: number;
  hub_epoch: string;
  node: string;
  received_at: number;
  online: boolean;
  resynced: boolean;
  /** Always the Leader category (ADR-0044); absent from frames an older HQ kept. */
  category?: NotificationCategory;
}

/** A read receipt from another page or device owned by the same User. */
export interface SessionReadFrame {
  t: 'session.read';
  seq: number;
  hub_epoch: string;
  node: string;
  session_id: string;
  result_id: string;
  received_at: number;
}

/** What the feed keeps and replays. */
export type FeedFrame = EventEnvelope | NodeStatusFrame | SessionReadFrame;

/**
 * One of the User's Todos was added, changed or deleted, on this page or another
 * (ADR-0026). Sent live to that User's streams alone, and never kept, replayed, put in
 * Activity or handed to a Connector, so a client re-reads `/todos` whenever it connects.
 */
export interface TodoChangedFrame {
  t: 'todo.changed';
  seq: null;
  hub_epoch: string;
  todo_id: string;
  received_at: number;
}

/**
 * The client asked to resume from a point the Hub no longer holds — too long ago, or
 * before a Hub restart. Whatever it knows may be wrong: re-fetch, then carry on live.
 */
export interface ResyncFrame {
  t: 'resync';
  hub_epoch: string;
  seq: number;
}

/**
 * The User's Assistant window changed, or its running turn streamed a few words or
 * started a tool (ADR-0032). Live to that User's streams alone, never kept or replayed,
 * like `todo.changed`: a page re-reads `/assistant` on `assistant.changed` and whenever
 * it connects.
 */
export type AssistantFrame =
  | { t: 'assistant.changed'; seq: null; hub_epoch: string; received_at: number }
  | { t: 'assistant.delta'; seq: null; hub_epoch: string; turn: string; text: string }
  | { t: 'assistant.activity'; seq: null; hub_epoch: string; turn: string; tool: string | null };

/**
 * The User's Project knowledge changed: an initialization started, answered or failed,
 * or they edited it (ADR-0033). Live to that User's streams alone, like `todo.changed`;
 * a page re-reads `/projects` on it.
 */
export interface KnowledgeChangedFrame {
  t: 'knowledge.changed';
  seq: null;
  hub_epoch: string;
  received_at: number;
}

/**
 * The User switched a category on or off, on this page or another (ADR-0044). Live to
 * that User's streams alone, like `todo.changed`; a page re-reads `/notifications` on it,
 * so Activity hides or shows that category everywhere at once.
 */
export interface NotificationsChangedFrame {
  t: 'notifications.changed';
  seq: null;
  hub_epoch: string;
  received_at: number;
}

/**
 * The User pinned or unpinned a Session, on this page or another, or what the Hub knows of a
 * pinned one it does not list otherwise changed (ADR-0059). Live to that User's streams alone,
 * like `todo.changed`; a page re-reads `/pins` on it.
 */
export interface PinsChangedFrame {
  t: 'pins.changed';
  seq: null;
  hub_epoch: string;
  received_at: number;
}

export type StreamFrame = StreamHelloFrame | StreamPongFrame | FeedFrame | ResyncFrame | TodoChangedFrame | AssistantFrame | KnowledgeChangedFrame | NotificationsChangedFrame | PinsChangedFrame;

/* ── Validation ────────────────────────────────────────────────────────── */

/**
 * Parses one frame from a Node, or returns null for anything malformed.
 *
 * A Node is authenticated but not trusted to be bug-free, and what it sends is
 * rendered on the Operator's screen. Shape is checked here so every consumer after
 * this point can rely on the fields it reads.
 */
export function validDelivery(value: unknown): value is { source: string; seq: number } {
  return isRecord(value) && typeof value.source === 'string' && value.source.length > 0 && value.source.length <= 100 && Number.isSafeInteger(value.seq) && (value.seq as number) >= 0;
}

export function parseNodeFrame(raw: string): NodeToHubFrame | null {
  const value = safeJson(raw);
  if (!isRecord(value)) return null;
  if (value.t === 'hello') {
    const version = value.boss_version;
    if (typeof value.proto !== 'number' || typeof version !== 'string') return null;
    const features = Array.isArray(value.features) ? value.features.filter((f): f is string => typeof f === 'string') : [];
    return { t: 'hello', ...(typeof value.execution_source === 'string' && value.execution_source.length <= 100 ? { execution_source: value.execution_source } : {}), proto: value.proto, boss_version: version, gap: value.gap === true, features, ...(validBuild(value.build) ? { build: value.build } : {}) };
  }
  if (value.t === 'event') {
    if (isRecord(value.event) && value.event.delivery !== undefined && !validDelivery(value.event.delivery)) return null;
    if (isRecord(value.event) && value.event.type === 'inventory.result' && value.event.snapshot_cursor !== undefined && !validDelivery(value.event.snapshot_cursor)) return null;
    return isWellFormedEvent(value.event) ? { t: 'event', event: normalizeSessionStates(value.event) } : null;
  }
  return null;
}

/** Read old Nodes' `starting` as working on inventories, history and live events alike. */
function normalizeSessionStates(event: ControlEvent): ControlEvent {
  const normalize = <T extends SessionSummary>(session: T): T => session && normalizeSessionState(session.state) !== session.state
    ? { ...session, state: normalizeSessionState(session.state) } : session;
  if (event.type === 'session.created' && event.state !== undefined) return { ...event, state: normalizeSessionState(event.state) };
  if (event.type === 'inventory.result' || event.type === 'sessions.result') return { ...event, sessions: event.sessions.map(normalize) };
  if ('session' in event && event.session) return { ...event, session: normalize(event.session) };
  if (event.type === 'session.settings.result' || event.type === 'session.settings.updated') {
    return { ...event, settings: { ...event.settings, session: normalize(event.settings.session) } };
  }
  return event;
}

export function parseHubFrame(raw: string): HubToNodeFrame | null {
  const value = safeJson(raw);
  if (!isRecord(value)) return null;
  if (value.t === 'welcome') {
    if (!isNodeName(value.node) || typeof value.hub_epoch !== 'string' || typeof value.now !== 'number') return null;
    return { t: 'welcome', node: value.node, hub_epoch: value.hub_epoch, now: value.now, ...(validDelivery(value.execution_ack) ? { execution_ack: value.execution_ack } : {}) };
  }
  if (value.t === 'execution.ack' && validDelivery(value.cursor)) return { t: 'execution.ack', cursor: value.cursor };
  if (value.t === 'command') {
    const cmd = value.command;
    if (!isRecord(cmd) || typeof cmd.type !== 'string' || typeof cmd.ts !== 'number') return null;
    if (cmd.type === 'files.query' && (typeof cmd.request_id !== 'string' || !validFileOperation(cmd.operation))) return null;
    if (cmd.type === 'attachment.put' && (typeof cmd.request_id !== 'string' || !validAttachmentChunk(cmd.chunk))) return null;
    if (cmd.type === 'logs.query' && (typeof cmd.request_id !== 'string' || !validLogsQuery(cmd.query))) return null;
    if (cmd.type === 'exec.run' && (typeof cmd.request_id !== 'string' || !validExecRun(cmd))) return null;
    if (isShellCommand(cmd.type) && !validShellCommand(cmd)) return null;
    return { t: 'command', command: cmd as unknown as ControlCommand };
  }
  return null;
}

export function parseClientAuthFrame(raw: string): ClientAuthFrame | null {
  const value = safeJson(raw);
  if (!isRecord(value) || value.t !== 'auth' || typeof value.token !== 'string') return null;
  return { t: 'auth', token: value.token };
}

export function parseClientPingFrame(raw: string): ClientPingFrame | null {
  const value = safeJson(raw);
  if (!isRecord(value) || value.t !== 'ping' || !Number.isSafeInteger(value.id)) return null;
  return { t: 'ping', id: value.id as number };
}

/** Fields each event must carry as strings, beyond `type` and `ts`. */
const REQUIRED_STRINGS: Partial<Record<ControlEvent['type'], string[]>> = {
  'session.created': ['session_id', 'project', 'origin', 'cwd'],
  'session.titled': ['session_id', 'project', 'title'],
  'session.model': ['session_id', 'model'],
  'session.settings.result': ['session_id', 'request_id'],
  'session.settings.updated': ['session_id', 'request_id'],
  'session.controls': ['session_id'],
  'session.archived': ['session_id'],
  'session.unarchived': ['session_id'],
  'turn.started': ['session_id', 'turn_id'],
  'turn.activity': ['session_id', 'turn_id', 'tool_name'],
  'turn.delta': ['session_id', 'turn_id', 'text'],
  'turn.output': ['session_id', 'turn_id', 'text'],
  'turn.completed': ['session_id', 'turn_id'],
  'session.settled': ['session_id'],
  'session.exited': ['session_id', 'reason'],
  'approval.requested': ['session_id', 'approval_id', 'project', 'origin', 'kind', 'tool_name'],
  'approval.decided': ['session_id', 'approval_id', 'outcome'],
  'approval.reminder': ['session_id', 'approval_id'],
  'inventory.result': ['request_id'],
  'projects.result': ['request_id'],
  'project.added': ['request_id'],
  'project.removed': ['request_id', 'project'],
  'directory.created': ['request_id', 'path'],
  'directories.result': ['request_id', 'path', 'agent'],
  'files.result': ['request_id'],
  'attachment.result': ['request_id'],
  'logs.result': ['request_id'],
  'exec.result': ['request_id'],
  'agent.skills.result': ['request_id', 'agent'],
  'agent.options.result': ['request_id', 'agent'],
  'node.result': ['request_id'],
  'sessions.result': ['request_id'],
  'search.result': ['request_id'],
  'history.result': ['request_id', 'session_id'],
  'pull_requests.result': ['request_id', 'session_id'],
  'shells.result': ['request_id', 'status'],
  'shell.attached': ['attach_id', 'shell_id'],
  'shell.output': ['attach_id', 'data'],
  'shell.detached': ['attach_id', 'reason'],
  notice: ['level', 'text'],
};

export function isWellFormedEvent(value: unknown): value is ControlEvent {
  if (!isControlEvent(value)) return false;
  const record = value as unknown as Record<string, unknown>;
  if (typeof record.ts !== 'number') return false;
  for (const field of REQUIRED_STRINGS[value.type] ?? []) {
    if (typeof record[field] !== 'string') return false;
  }
  // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- Only events with additional wire validation need a branch here.
  switch (value.type) {
    case 'session.settings.result':
    case 'session.settings.updated':
      return isRecord(record.settings) && isRecord(record.settings.session)
        && record.settings.session.session_id === record.session_id
        && Number.isSafeInteger(record.settings.revision) && Number(record.settings.revision) >= 0
        && (record.settings.active_turn_id === null || typeof record.settings.active_turn_id === 'string')
        && Number.isSafeInteger(record.settings.queued) && Number(record.settings.queued) >= 0
        && Array.isArray(record.settings.modes) && record.settings.modes.every((mode) => typeof mode === 'string')
        && (record.settings.options === null || validAgentOptions(record.settings.options))
        && (record.settings.operation === null || isRecord(record.settings.operation) && typeof record.settings.operation.command_id === 'string'
          && ['validating', 'interrupting', 'stopping', 'saved', 'failed'].includes(String(record.settings.operation.phase)));
    case 'command.ack': return typeof record.command_id === 'string';
    case 'session.recovery': return isRecord(record.session) && record.session.session_id === record.session_id;
    case 'session.background': return typeof record.session_id === 'string' && validSessionBackground(record.background);
    case 'node.update.status': return validUpdateProgress(value);
    case 'session.controls':
      return isRecord(record.controls) && typeof record.controls.interrupt === 'boolean' && typeof record.controls.kill === 'boolean'
        && (record.controls.prompt === undefined || typeof record.controls.prompt === 'boolean')
        // A reason a newer Node names is kept; the page shows only the ones it knows.
        && (record.controls.prompt_reason === undefined || typeof record.controls.prompt_reason === 'string')
        && (record.execution === undefined || ['persistent', 'observed', 'runtime'].includes(String(record.execution)))
        && (record.input_control === undefined || (isRecord(record.input_control)
          && ['terminal', 'remote'].includes(String(record.input_control.owner))
          && Number.isSafeInteger(record.input_control.generation) && (record.input_control.generation as number) >= 0
          && typeof record.input_control.pending === 'boolean' && typeof record.input_control.attention === 'boolean'));
    case 'session.archived':
    case 'session.unarchived': {
      const session = record.session;
      return isRecord(session) && session.session_id === record.session_id
        && typeof session.project === 'string' && typeof session.cwd === 'string'
        && (session.origin === 'daemon' || session.origin === 'terminal')
        && ['starting', 'working', 'parked', 'settled', 'exited'].includes(String(session.state))
        && (session.residency === 'warm' || session.residency === 'cold')
        && typeof session.created_at === 'number' && typeof session.last_activity_at === 'number'
        && Array.isArray(session.parked_on) && session.parked_on.every((id) => typeof id === 'string')
        && (record.request_id === null || typeof record.request_id === 'string')
        && (session.archive_reason === undefined || session.archive_reason === null || session.archive_reason === 'manual' || session.archive_reason === 'empty')
        && (value.type === 'session.archived'
          ? typeof session.archived_at === 'number' && Number.isFinite(session.archived_at)
            && (session.state === 'settled' || session.state === 'exited') && session.parked_on.length === 0
          : session.archived_at === null);
    }
    case 'session.created':
      return record.side_of === undefined || record.side_of === null || (typeof record.side_of === 'string' && record.side_of !== '');
    case 'approval.requested':
      return isRecord(record.tool_input) && Array.isArray(record.suggestions);
    case 'inventory.result':
      return Array.isArray(record.sessions) && Array.isArray(record.approvals);
    case 'projects.result':
      return Array.isArray(record.projects)
        && (record.mode_defaults === undefined || validModeDefaults(record.mode_defaults));
    case 'project.added':
      return typeof record.created === 'boolean' && isRecord(record.project)
        && typeof record.project.name === 'string' && !!record.project.name.trim()
        && typeof record.project.cwd === 'string' && !!record.project.cwd.trim()
        && (record.project.description === null || typeof record.project.description === 'string');
    case 'project.removed':
      return typeof record.project === 'string' && !!record.project.trim() && !record.project.includes('\0');
    case 'directory.created':
      return typeof record.created === 'boolean' && !!(record.path as string).trim() && !(record.path as string).includes('\0');
    case 'files.result': return validFileResult(record.result);
    case 'attachment.result': return validAttachmentResult(record.result);
    case 'logs.result': return validLogsResult(record.result);
    case 'exec.result': return validExecResult(record.result);
    case 'directories.result':
      return (record.parent === null || typeof record.parent === 'string')
        && typeof record.truncated === 'boolean'
        && (record.error === null || record.error === 'unavailable')
        && Array.isArray(record.directories)
        && record.directories.every((entry) => isRecord(entry) && typeof entry.name === 'string' && typeof entry.path === 'string')
        && Array.isArray(record.agents) && record.agents.every((agent) => typeof agent === 'string')
        && isRecord(record.modes)
        && Object.values(record.modes).every((modes) => Array.isArray(modes) && modes.every((mode) => typeof mode === 'string'))
        && (record.mode_defaults === undefined || validModeDefaults(record.mode_defaults));
    case 'agent.skills.result':
      return typeof record.error === 'boolean' && Array.isArray(record.skills) && record.skills.every((entry) => isRecord(entry)
        && ['id', 'name', 'description', 'invocation'].every((key) => typeof entry[key] === 'string')
        && (entry.path === undefined || typeof entry.path === 'string') && (entry.argument_hint === undefined || typeof entry.argument_hint === 'string'));
    case 'agent.options.result':
      return typeof record.error === 'boolean' && (record.options === null || validAgentOptions(record.options));
    case 'node.result':
      return isRecord(record.report);
    case 'sessions.result':
      return Array.isArray(record.sessions);
    case 'search.result':
      return typeof record.more === 'boolean' && Array.isArray(record.hits) && record.hits.length <= SEARCH_HITS_MAX && record.hits.every(validSearchHit);
    case 'history.result':
      return Array.isArray(record.entries);
    case 'pull_requests.result':
      return Array.isArray(record.pull_requests) && record.pull_requests.length <= PULL_REQUESTS_MAX
        && record.pull_requests.every(validPullRequest)
        && (record.error === null || (PULL_REQUEST_LOOKUP_ERRORS as readonly unknown[]).includes(record.error));
    case 'shells.result':
      return validShellsResult(record);
    case 'shell.attached':
    case 'shell.output':
    case 'shell.detached':
      return validShellViewerEvent(record);
    default:
      return true;
  }
}

function validSearchHit(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.session) || typeof value.session.session_id !== 'string') return false;
  const { said } = value;
  return typeof value.named === 'boolean' && Number.isSafeInteger(value.places) && (value.places as number) >= 0
    && (said === null || isRecord(said) && (said.kind === 'prompt' || said.kind === 'output') && typeof said.at === 'number' && typeof said.text === 'string');
}

function validModeDefaults(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every((mode) => typeof mode === 'string');
}

function validAgentOptions(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const strings = (entry: unknown) => Array.isArray(entry) && entry.every((word) => typeof word === 'string');
  const optionalString = (entry: unknown) => entry === null || typeof entry === 'string';
  return strings(value.reasoning_efforts) && strings(value.work_modes)
    && optionalString(value.default_model) && optionalString(value.default_reasoning_effort)
    && (value.default_model_source === undefined || typeof value.default_model_source === 'string')
    && (value.default_permission_mode === undefined || optionalString(value.default_permission_mode))
    && (value.incomplete === undefined || typeof value.incomplete === 'boolean')
    && Array.isArray(value.models) && value.models.every((model) => isRecord(model)
      && typeof model.id === 'string' && typeof model.label === 'string'
      && strings(model.reasoning_efforts) && optionalString(model.default_reasoning_effort)
      && (model.reasoning_efforts_known === undefined || typeof model.reasoning_efforts_known === 'boolean')
      && (model.resolved_model === undefined || typeof model.resolved_model === 'string')
      && (model.supports_auto_mode === undefined || typeof model.supports_auto_mode === 'boolean'));
}

/** Links are rebuilt from these parts, so only a plain `owner/repo` and a number may reach the page. */
function validPullRequest(value: unknown): boolean {
  return isRecord(value) && typeof value.repository === 'string' && PULL_REQUEST_REPOSITORY.test(value.repository)
    && Number.isSafeInteger(value.number) && (value.number as number) > 0 && (value.number as number) <= 2 ** 31 - 1
    && (value.title === undefined || (typeof value.title === 'string' && value.title.length <= PULL_REQUEST_TITLE_MAX))
    && (value.state === undefined || (PULL_REQUEST_STATES as readonly unknown[]).includes(value.state));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
