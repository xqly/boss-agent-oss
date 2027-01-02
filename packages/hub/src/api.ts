import { appearsOn, validAgentsChange, isNotificationCategory, isNotificationSurface, isSessionArchived, isSideChat, LOCKED_NOTIFICATIONS, validSkillSelection, validShellId, validShellSize, type ShellsResultEvent, type SkillSelection } from '@boss/protocol';
import { FileClient, validSettingsPatch, validSettingsOperationId, type SessionSettingsSnapshot } from '@boss/protocol';
import { nodeFiles, serveFiles } from './files.js';
import { attachmentLimit, AttachmentUploadError, readUpload, requestAttachments, storeAttachment } from './attachments.js';
import { notificationsView, storedNotifications } from './notifications.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { EXEC_COMMAND_LIMIT, EXEC_DEFAULT_TIMEOUT_MS, EXEC_MAX_TIMEOUT_MS, validExecRun } from '@boss/protocol';
import { COMMIT_ID, command, describeError, UNKNOWN_BUILD, validUpdateProgress, updateFinished, newRequestId, newSessionId, logsQuery, readServiceLog, SEARCH_HITS_MAX, SEARCH_TEXT_MAX } from '@boss/protocol';
import type { ApprovalDecision, ApprovalOutcome, ControlEvent, Logger, LogsQuery, LogsResult, PromptOptions, SessionArchiveFilter, SessionOptions, SessionState, SessionSummary } from '@boss/protocol';
import { AccountError, canUpdateHub, clientAddress, createUser, resetPassword } from './accounts.js';
import type { Accounts, SignedIn } from './accounts.js';
import { ChannelSetupError, type ChannelSetup } from './channels.js';
import { HubUpdateError, type HubSelfUpdate } from './self-update.js';
import { english, type MessageKey } from '@boss/i18n';
import type { EventFeed } from './feed.js';
import { sendText } from './packing.js';
import { MAX_PASSWORD_LENGTH } from './passwords.js';
import { NodeOfflineError, QueryTimeoutError } from './registry.js';
import type { NodeRegistry } from './registry.js';
import { groupProjects } from './node-status.js';
import { startSession, submitText } from './session-start.js';
import { AssistantUnavailableError, MAX_ASSISTANT_MESSAGE } from './assistant-host.js';
import type { AssistantHost } from './assistant-host.js';
import { CardError, confirmCard, dismissCard, retryStep, startCard, stepOptions } from './assistant-cards.js';
import type { CardDeps, StepInput } from './assistant-cards.js';
import { KnowledgeError, knowledgeScope } from './knowledge.js';
import type { ProjectKnowledge } from './knowledge.js';
import type { KnowledgeRow } from './store.js';
import type { HubApproval, HubSession, HubState } from './state.js';
import type { DevicePlatform, HubStore, TodoRow, TodoStepRow, UserRow } from './store.js';
import { HubStoreError, MAX_PINS, MAX_TODOS } from './store.js';
import { pinnedSessions } from './pins.js';
import type { HubMetrics } from './hub-metrics.js';
import { METRIC_RANGES, metricHistory, type MetricRange } from './metrics.js';
import { bearerToken, generateToken, hashToken, tokenScope } from './tokens.js';
import { nodeSourceBundle } from './node-source.js';
import { NodeUpdateRefused, startNodeUpdate, updateView } from './node-updates.js';
import type { LeaderFollow } from './leader-follow.js';
import { AGENT_UPDATE_MODES, DEFAULT_AGENT_UPDATE_MODE, type AgentUpdateMode } from './agent-follow.js';
import { API_VERSION, isNodeName, isRecord } from './wire.js';
import { internalAccount } from './api-internal.js';
import { AssistantFileError } from './assistant-files.js';
import type { AssistantFiles } from './assistant-files.js';
import { AssistantKeyError } from './assistant-account.js';
import type { AssistantAccounts } from './assistant-account.js';
import type { PushStreams } from './push-stream.js';
import type { AndroidOffer, AndroidPackage } from './android-app.js';
import type { InternalAnswer, InternalCall } from './api-internal.js';

/**
 * The Client API, v1: what the web page uses and what the phone apps will.
 *
 * `docs/hub-api.md` is its specification and must move with it. Every route but
 * `/health`, `/signin` and the Android app's package needs a sign-in token; a Node token
 * is refused here, as a sign-in token is refused on the Node link.
 *
 * Users own Nodes (ADR-0012). A User sees and steers their own Nodes and nothing of
 * anyone else's: another User's Node answers exactly as a Node that does not exist.
 * The Admin manages the accounts and steers no Node at all.
 *
 * A follow-up prompt has a route, and it may reopen a finished task (ADR-0010, which
 * narrows ADR-0005 for the Hub).
 */

export interface ApiContext {
  registry: NodeRegistry;
  state: HubState;
  feed: EventFeed;
  store: HubStore;
  accounts: Accounts;
  /** Closes those of a User's streams whose sign-ins have ended. */
  revoke: (userId: string) => void;
  /** Tells the User's open pages that one of their Todos changed (ADR-0026). */
  todoChanged: (userId: string, todoId: string) => void;
  /** Tells the User's open pages that what Activity shows, or the channels send, changed (ADR-0044). */
  notificationsChanged?: (userId: string) => void;
  /** Tells the User's open pages that what they pinned changed (ADR-0059). */
  pinsChanged: (userId: string) => void;
  /** Cuts off a Node that was just removed, and forgets what the Hub knew of it. */
  forgetNode: (node: string) => void;
  version: string;
  build?: import('@boss/protocol').BuildInfo;
  /** Which page HQ serves now, which changes with the checkout as well as with a restart (ADR-0047). */
  pageVersion?: () => Promise<string>;
  sourceRepository?: string;
  logger: Logger;
  /** Where the Hub's own service logs are kept, for the Admin to read. */
  logDirectory?: string;
  /** How long a decide or cancel waits to learn whether it won. */
  decideWaitMs: number;
  /** How long a new Session, or a prompt, waits for the Daemon to accept or refuse it. */
  createWaitMs: number;
  /** Account-scoped upstream setup, installed by the composer. */
  channels?: ChannelSetup;
  metrics: HubMetrics;
  /** Updates this Hub from origin/main, installed by the composer. */
  selfUpdate?: HubSelfUpdate;
  /** Brings the Leaders of Users who asked for it along after HQ updates (ADR-0042). */
  follow?: LeaderFollow;
  /** Each User's Assistant (ADR-0032); absent from test fixtures that do not need it. */
  assistant?: AssistantHost;
  /** Each User's Project knowledge (ADR-0033); absent from test fixtures that do not need it. */
  knowledge?: ProjectKnowledge;
  /** This API, called inside HQ as one account (ADR-0036): what confirmed cards run through. */
  call?: (accountId: string, call: InternalCall) => Promise<InternalAnswer>;
  /** Tells the watcher a confirmed card waits on a change that finishes later. */
  watchCards?: () => void;
  /** Files the Operator sends their Secretary (ADR-0038); absent from fixtures that send none. */
  assistantFiles?: AssistantFiles;
  /** Each account's own Secretary key, model and usage (ADR-0049). */
  assistantAccounts?: AssistantAccounts;
  /** The connections the phone apps hold for their pushes (ADR-0046); absent from fixtures that hold none. */
  pushStreams?: PushStreams;
  /** The release of the Android app HQ offers its phones (ADR-0048); absent from fixtures that offer none. */
  android?: AndroidOffer;
}

/** Bodies are commands and short answers. Nothing legitimate comes near this. */
export const MAX_BODY_BYTES = 64 * 1024;

const DECISIONS = new Set<ApprovalDecision>(['allow_once', 'allow_session', 'deny', 'answer']);
const STATES = new Set<SessionState>(['working', 'settled', 'parked', 'exited']);

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
    readonly key?: MessageKey,
    readonly params?: Readonly<Record<string, string | number>>,
  ) {
    super(message);
  }
}

/**
 * Refuses what a connected Node does not offer. A Node whose Runtime has yet to take an
 * update it already has is told that, rather than to update again.
 */
function unsupported(node: string, ctx: ApiContext, code: string, message: string, key?: MessageKey): HttpError {
  return ctx.registry.updatePending(node)
    ? new HttpError(409, code, 'This Node\'s update is pending until its tasks finish', {}, 'nodeUpdate.pending')
    : new HttpError(409, code, message, {}, key);
}

/** Returns false when the path is not the API's, so the caller can try static files. */
export async function handleApi(req: IncomingMessage, res: ServerResponse, ctx: ApiContext): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://hub.invalid');
  const path = url.pathname;
  if (!path.startsWith('/api/') && !path.startsWith('/node/')) return false;

  res.setHeader('Cache-Control', 'no-store');
  try {
    await route(req, res, url, ctx);
  } catch (error) {
    if (error instanceof HubStoreError && error.message === 'idempotency_conflict') { sendJson(res, 409, { error: { code: 'idempotency_conflict', message: english.t('recovery.idempotencyConflict'), key: 'recovery.idempotencyConflict' } }); return true; }
    if (error instanceof ChannelSetupError) {
      sendJson(res, error.status, { error: { code: error.code, message: english.t(error.key), key: error.key } });
    } else if (error instanceof HubUpdateError) {
      sendJson(res, error.status, { ...error.extra, error: { code: error.code, message: english.t(error.key), key: error.key } });
    } else if (error instanceof CardError) {
      sendError(res, error.status, error.code, error.message, error.extra);
    } else if (error instanceof KnowledgeError) {
      if (error.key) sendJson(res, error.status, { error: { code: error.code, message: error.message, key: error.key } });
      else sendError(res, error.status, error.code, error.message);
    } else if (error instanceof AssistantUnavailableError) {
      sendError(res, 409, 'assistant_unavailable', error.message);
    } else if (error instanceof AssistantKeyError) {
      sendJson(res, error.status, { error: { code: error.code, message: english.t(error.key), key: error.key } });
    } else if (error instanceof AssistantFileError) {
      sendJson(res, error.status, { error: { code: error.code, message: english.t(error.key as MessageKey, error.params), key: error.key, params: error.params } });
    } else if (error instanceof AttachmentUploadError) {
      sendJson(res, error.status, { error: { code: error.code, message: english.t(error.key, error.params), key: error.key, params: error.params } });
    } else if (error instanceof HttpError) {
      if (error.key) sendJson(res, error.status, { ...error.extra, error: {
        code: error.code,
        // A newer Leader's key this HQ does not know keeps the Leader's own words.
        message: english.has(error.key) || !error.message ? english.t(error.key, error.params) : error.message,
        key: error.key, ...(error.params ? { params: error.params } : {}),
      } });
      else sendError(res, error.status, error.code, error.message, error.extra);
    } else if (error instanceof NodeOfflineError) {
      sendError(res, 503, 'node_offline', error.message);
    } else if (error instanceof QueryTimeoutError) {
      sendError(res, 504, 'node_timeout', error.message);
    } else {
      // Session routes already identify the work even when handling that request fails.
      const match = /^\/api\/v1\/nodes\/([^/]+)\/sessions\/([^/]+)(?:\/|$)/.exec(path);
      let sessionFields: Record<string, string> = {};
      if (match) {
        try { sessionFields = { node: decodeURIComponent(match[1]!), session_id: decodeURIComponent(match[2]!) }; } catch { /* A malformed path still gets its original error log. */ }
      }
      ctx.logger.error('API request failed', { method: req.method, path, ...sessionFields, error: describeError(error) });
      sendError(res, 500, 'internal', 'the Hub could not handle this request');
    }
  }
  return true;
}

async function route(req: IncomingMessage, res: ServerResponse, url: URL, ctx: ApiContext): Promise<void> {
  const method = req.method ?? 'GET';
  const parts = url.pathname.split('/').filter(Boolean).map(decodeSegment);

  if (url.pathname === '/api/v1/health') {
    allow(method, ['GET']);
    const page = ctx.pageVersion ? await ctx.pageVersion() : null;
    const android = ctx.android?.offer();
    return sendJson(res, 200, {
      ok: true, version: ctx.version, api: API_VERSION, ...(ctx.build ? { build: ctx.build } : {}), ...(page ? { page } : {}),
      ...(android ? { android: { code: android.code, name: android.name, sha256: android.sha256, size: android.size } } : {}),
      now: Date.now(),
    });
  }

  // The Android app HQ offers (ADR-0048), with no sign-in, as health: it is the package GitHub
  // publishes for anyone, and a phone downloads it before the app is there to sign in with.
  if (url.pathname === '/api/v1/android/app.apk') {
    allow(method, ['GET', 'HEAD']);
    const android = ctx.android?.offer();
    if (!android) throw new HttpError(404, 'not_found', 'HQ offers no Android app');
    return sendPackage(req, res, android);
  }

  if (parts[0] === 'node' && parts[1] === 'v1' && parts[2] === 'updates') {
    const token = bearerToken(req.headers.authorization);
    if (token && tokenScope(token) === 'user') throw new HttpError(403, 'wrong_scope', 'a Node token is required');
    const auth = ctx.registry.authenticate(token);
    if (!auth) throw new HttpError(401, 'unauthorised', 'a valid Node token is required');
    const job = ctx.store.nodeUpdate(auth.node);
    if (!job || job.update_id !== parts[3]) throw new HttpError(404, 'not_found', 'no such update');
    if (parts.length === 5 && parts[4] === 'source.bundle') {
      allow(method, ['GET']);
      if (updateFinished(job.stage)) throw new HttpError(409, 'update_finished', 'update has finished');
      const bundle = await nodeSourceBundle(ctx.sourceRepository, job.target_commit);
      if (!ctx.registry.authenticate(token)) throw new HttpError(401, 'unauthorised', 'Node token was revoked');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bundle.length });
      res.end(bundle);
      return;
    }
    if (parts.length !== 4) throw new HttpError(404, 'not_found', 'no such endpoint');
    allow(method, ['GET', 'PUT']);
    if (method === 'PUT') {
      const progress = await readJsonObject(req);
      if (!validUpdateProgress(progress) || progress.update_id !== job.update_id || progress.stage === 'succeeded') {
        throw new HttpError(400, 'bad_request', 'invalid update progress');
      }
      if (!ctx.registry.authenticate(token)) throw new HttpError(401, 'unauthorised', 'Node token was revoked');
      ctx.store.progressNodeUpdate(auth.node, progress);
      ctx.registry.confirmUpdateIfReady(auth.node);
    }
    return sendJson(res, 200, { update: updateView(ctx.store.nodeUpdate(auth.node)!) });
  }

  if (url.pathname === '/node/v1/whoami') {
    allow(method, ['GET']);
    const token = bearerToken(req.headers.authorization);
    if (token && tokenScope(token) === 'user') throw new HttpError(403, 'wrong_scope', 'this is a sign-in token; a Node token is needed here');
    const auth = ctx.registry.authenticate(token);
    if (!auth) throw new HttpError(401, 'unauthorised', 'a valid Node token is required');
    return sendJson(res, 200, { node: auth.node, online: ctx.registry.isOnline(auth.node) });
  }

  if (url.pathname === '/node/v1/install.bundle') {
    allow(method, ['GET']);
    const token = bearerToken(req.headers.authorization);
    if (token && tokenScope(token) === 'user') throw new HttpError(403, 'wrong_scope', 'a Node token is required');
    if (!ctx.registry.authenticate(token)) throw new HttpError(401, 'unauthorised', 'a valid Node token is required');
    const bundle = await nodeSourceBundle(ctx.sourceRepository);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="boss-agent.bundle"',
      'Content-Length': bundle.length,
    });
    res.end(bundle);
    return;
  }

  if (url.pathname === '/api/v1/signin') {
    allow(method, ['POST']);
    return signIn(req, res, ctx);
  }

  if (parts[0] !== 'api' || parts[1] !== 'v1') throw new HttpError(404, 'not_found', 'no such endpoint');
  const signedIn = authorise(req, ctx);
  const { user } = signedIn;
  const rest = parts.slice(2);
  // Sign-ins, push devices and pushes, and the Secretary itself are the account holder's alone.
  if (internalAccount(req) !== undefined && ['me', 'signout', 'devices', 'push', 'assistant'].includes(rest[0] ?? '')) {
    throw new HttpError(403, 'not_internal', 'this is not reachable from inside HQ');
  }

  // Anyone signed in.
  // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- Other or absent path segments continue through routing below.
  switch (rest[0]) {
    case 'me':
      if (rest.length === 1) {
        allow(method, ['GET']);
        return sendJson(res, 200, { user: publicUser(user), decided_by: `hub:${user.username}` });
      }
      if (rest.length === 2 && rest[1] === 'password') {
        allow(method, ['POST']);
        return changePassword(req, res, signedIn, ctx);
      }
      throw new HttpError(404, 'not_found', 'no such endpoint');
    case 'signout':
      allow(method, ['POST']);
      await readBody(req);
      ctx.accounts.signOut(signedIn.tokenHash);
      // Its stream and Shell connections end now, not at the next ping.
      ctx.revoke(signedIn.user.id);
      res.writeHead(204).end();
      return;
    case 'status':
      if (rest.length !== 1) throw new HttpError(404, 'not_found', 'no such endpoint');
      allow(method, ['GET']);
      return sendJson(res, 200, statusOverview(user, ctx));
    case 'hub': {
      const resource = rest.slice(1).join('/');
      if (!['metrics', 'logs', 'update', 'update/check'].includes(resource)) throw new HttpError(404, 'not_found', 'no such endpoint');
      if (resource === 'update' || resource === 'update/check') {
        requireHubUpdate(user);
        return hubUpdateRoute(req, res, method, resource, ctx);
      }
      if (user.role !== 'admin') throw new HttpError(403, 'admin_only', 'only the Admin can see Hub resources');
      allow(method, ['GET']);
      if (rest[1] === 'logs') {
        // The Hub's log names every User's Nodes, so it is the Admin's, as its metrics are.
        const query = logsQueryParam(url);
        const result: LogsResult = ctx.logDirectory ? readServiceLog(ctx.logDirectory, query) : { error: 'unavailable' };
        if ('error' in result) throw new HttpError(503, 'logs_unavailable', 'the Hub could not read its service logs');
        ctx.logger.debug('Hub service logs read', { user: user.username, level: query.level, entries: result.entries.length });
        return sendJson(res, 200, { ...result, now: Date.now() });
      }
      return sendJson(res, 200, readMetrics(null, null, url, ctx));
    }
    case 'users':
      if (user.role !== 'admin') throw new HttpError(403, 'admin_only', 'only the Admin manages accounts');
      return userRoute(req, res, method, rest.slice(1), ctx);
  }

  // Each account's own Secretary settings (ADR-0049), the Admin's as well as a User's.
  if (rest[0] === 'settings' && rest[1] === 'assistant' && rest.length === 2) return assistantSettingsRoute(req, res, url, method, user, ctx);

  // The Admin's own Secretary (ADR-0037): accounts and HQ, never a Node.
  if (rest[0] === 'assistant' && user.role === 'admin') return assistantRoute(req, res, url, method, rest.slice(1), user, `hub:${user.username}`, ctx);

  // Everything else is about Nodes, and the Admin has none.
  if (user.role !== 'user') throw new HttpError(403, 'users_only', 'the Admin manages accounts and steers no Node');
  if (rest[0] === 'channels') return channelRoute(req, res, method, rest.slice(1), user, ctx);
  if (rest[0] === 'notifications') return notificationRoute(req, res, method, rest.slice(1), user, ctx);
  if (rest[0] === 'settings') return settingsRoute(req, res, method, rest.slice(1), user, ctx);
  if (rest[0] === 'push') {
    // The phone app's own connection for its pushes (ADR-0046), open until it or HQ ends it.
    if (rest.length !== 1 || !ctx.pushStreams) throw new HttpError(404, 'not_found', 'no such endpoint');
    allow(method, ['GET']);
    ctx.pushStreams.attach(req, res, user.id, signedIn.tokenHash);
    return;
  }
  const deviceId = deviceOf(req, user, ctx);
  const decidedBy = deviceId ? `hub:${user.username}@${deviceId}` : `hub:${user.username}`;
  const owned = new Set(ctx.store.listNodes(user.id).map((row) => row.name));
  // Enrolment can change from the CLI while the Hub is running. A reused name must
  // not expose the previous owner's picture before the registry's next sweep.
  for (const node of owned) {
    if (!ctx.registry.ownsState(node, user.id)) ctx.state.forget(node);
  }

  // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- Other or absent path segments continue through routing below.
  switch (rest[0]) {
    case 'nodes':
      if (rest.length === 1) {
        allow(method, ['GET', 'POST']);
        if (method === 'POST') return addNode(req, res, user, ctx);
        return sendJson(res, 200, { nodes: ctx.registry.nodes(user.id).map((node) => ({ ...node, update: node.update ? updateView(node.update) : null })), hub_build: ctx.build ?? UNKNOWN_BUILD });
      }
      if (!owned.has(rest[1]!)) throw new HttpError(404, 'unknown_node', `no Node named "${rest[1]}"`);
      if (rest[2] === 'files') {
        allow(method, ['GET']);
        if (rest.length > 4 || rest.length === 4 && !['preview', 'content'].includes(rest[3]!)) throw new HttpError(404, 'not_found', 'no such endpoint');
        const access = nodeFiles(ctx.store, ctx.registry, user.id);
        const authorize = () => { if (authorise(req, ctx).user.id !== user.id || ctx.store.node(rest[1]!)?.owner_id !== user.id) throw new HttpError(404, 'unknown_node', 'no such Node'); };
        return serveFiles(req, res, new FileClient(async (operation, signal) => { authorize(); const result = await access.request(rest[1]!, operation, signal); authorize(); return result; }), rest.slice(3), authorize);
      }
      if (rest[2] === 'attachments') {
        allow(method, ['POST']);
        if (rest.length !== 3) throw new HttpError(404, 'not_found', 'no such endpoint');
        return uploadAttachment(req, res, url, rest[1]!, user.id, ctx);
      }
      return nodeRoute(req, res, url, method, rest.slice(1), decidedBy, user.id, ctx);
    case 'inventory': {
      allow(method, ['GET']);
      const includeExited = includesExited(url);
      const nodes = await Promise.all([...owned].map((name) => inventoryFor(name, ctx, includeExited)));
      return sendJson(res, 200, { nodes, now: Date.now() });
    }
    case 'projects': {
      allow(method, ['GET']);
      return sendJson(res, 200, { ...(await projectsOverview(owned, ctx, user.id)), now: Date.now() });
    }
    case 'approvals': {
      allow(method, ['GET']);
      const node = url.searchParams.get('node') ?? undefined;
      const approvals = node === undefined || owned.has(node) ? ctx.state.approvals(node).filter((a) => owned.has(a.node)) : [];
      return sendJson(res, 200, { approvals, now: Date.now() });
    }
    case 'sessions': {
      allow(method, ['GET']);
      const node = url.searchParams.get('node') ?? undefined;
      const state = stateParam(url);
      const repository = url.searchParams.get('repository');
      const sessions = (node === undefined || owned.has(node) ? ctx.state.sessions(node, { includeExited: state === 'exited' || includesExited(url) }) : [])
        .filter((s) => owned.has(s.node))
        .filter((s) => state === null || s.state === state)
        .filter((s) => repository === null || s.repository === repository);
      return sendJson(res, 200, { sessions, now: Date.now() });
    }
    case 'events': {
      allow(method, ['GET']);
      const since = url.searchParams.has('since') ? intParam(url, 'since', 0) : null;
      const limit = Math.min(intParam(url, 'limit', 500), 1000);
      const replay = since === null
        ? ctx.feed.recent(user.id, limit)
        : ctx.feed.since(since, user.id, { epoch: url.searchParams.get('epoch'), limit });
      return sendJson(res, 200, {
        hub_epoch: replay.hub_epoch,
        events: replay.frames,
        next: replay.next,
        resync: replay.resync,
      });
    }
    case 'devices':
      return deviceRoute(req, res, method, rest.slice(1), user, ctx);
    case 'todos':
      return todoRoute(req, res, method, rest.slice(1), user, ctx);
    case 'pins':
      if (rest.length !== 1) throw new HttpError(404, 'not_found', 'no such endpoint');
      allow(method, ['GET']);
      return sendJson(res, 200, { pins: pinnedSessions(ctx.store, ctx.state, user.id), now: Date.now() });
    case 'assistant':
      return assistantRoute(req, res, url, method, rest.slice(1), user, decidedBy, ctx);
    default:
      throw new HttpError(404, 'not_found', 'no such endpoint');
  }
}

function requireHubUpdate(user: UserRow): void {
  if (!canUpdateHub(user)) throw new HttpError(403, 'update_forbidden', 'this account cannot update the Hub');
}

/**
 * The Hub's own update. Refusals are 409s, never 502 to 504: a page watching an
 * update reads those as the Hub restarting.
 */
async function hubUpdateRoute(req: IncomingMessage, res: ServerResponse, method: string, resource: string, ctx: ApiContext): Promise<void> {
  const updater = ctx.selfUpdate;
  if (resource === 'update/check') {
    allow(method, ['POST']);
    await readBody(req);
    requireHubUpdate(authorise(req, ctx).user);
    if (!updater) throw new HubUpdateError(409, 'hub_update_refused', 'hubUpdate.unsupported');
    const check = await updater.check();
    return sendJson(res, 200, { check: { ...check, follow: await followers(authorise(req, ctx).user, check.target.commit, ctx) } });
  }
  allow(method, ['GET', 'POST']);
  if (method === 'GET') {
    if (!updater) return sendJson(res, 200, { build: ctx.build ?? UNKNOWN_BUILD, supported: false, reason_key: 'hubUpdate.unsupported', update: null });
    return sendJson(res, 200, await updater.status());
  }
  const body = await readJsonObject(req);
  if (Object.keys(body).length !== 1 || typeof body.commit !== 'string' || !COMMIT_ID.test(body.commit)) {
    throw new HttpError(400, 'bad_request', 'an update names exactly one commit, as a full SHA-1');
  }
  const user = authorise(req, ctx).user;
  requireHubUpdate(user);
  if (!updater) throw new HubUpdateError(409, 'hub_update_refused', 'hubUpdate.unsupported');
  const result = await updater.start(body.commit, user.username);
  return sendJson(res, 'update' in result ? 202 : 200, result);
}

/**
 * The Leaders an update to `target` brings along once HQ runs it (ADR-0042): their names
 * for a User, who sees only their own, and only how many for the Admin, who steers none.
 */
async function followers(user: UserRow, target: string, ctx: ApiContext): Promise<{ count: number; nodes?: string[] }> {
  const nodes = await ctx.follow?.followers(target, user.role === 'user' ? user.id : undefined) ?? [];
  return user.role === 'user' ? { count: nodes.length, nodes } : { count: nodes.length };
}

/** No account settings, secret paths or other Users' activity enter the overview. */
function statusOverview(user: UserRow, ctx: ApiContext): Record<string, unknown> {
  const now = Date.now();
  const basic = { ok: true, version: ctx.version };
  if (user.role === 'admin') {
    const nodes = ctx.store.listNodes();
    return {
      now,
      hub: {
        ...basic, ...ctx.metrics.current,
        counts: {
          accounts: ctx.store.listUsers().length,
          nodes: nodes.length,
          online_nodes: nodes.filter((node) => ctx.registry.isOnline(node.name)).length,
        },
      },
    };
  }
  return {
    now,
    hub: basic,
    nodes: ctx.registry.nodes(user.id).map(({ name, online, version, last_seen_at, report, report_at }) =>
      ({ name, online, version, last_seen_at, report, report_at })),
    channels_available: ctx.channels !== undefined,
    channels: ctx.channels?.list(user.id).map((channel) => ({
      kind: channel.definition.kind, name_key: channel.definition.nameKey,
      configured: channel.configured, enabled: channel.enabled, running: channel.running,
      starting: channel.starting === true, secret_set: channel.secretSet,
      identity: channel.identity, operator: channel.operator, pinned: channel.pinned,
      checked_at: channel.checked_at, error: channel.error,
    })) ?? [],
  };
}

function readMetrics(node: string | null, ownerId: string | null, url: URL, ctx: ApiContext): Record<string, unknown> {
  const requested = url.searchParams.get('range') ?? '24h';
  if (!Object.hasOwn(METRIC_RANGES, requested)) {
    throw new HttpError(400, 'bad_request', 'range must be 1h, 24h or 7d', {}, 'web.status.invalidRange');
  }
  const range = requested as MetricRange;
  const now = Date.now();
  return {
    node,
    ...metricHistory(ctx.store.metricSamples(node, ownerId, now - METRIC_RANGES[range].duration, now), range, now),
  };
}

/**
 * What reaches this User's channels and what their Activity shows, one category and one
 * surface at a time (ADR-0029, ADR-0044). A body without `surface` means the channels,
 * as it always did.
 */
async function notificationRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  parts: string[],
  user: UserRow,
  ctx: ApiContext,
): Promise<void> {
  if (parts.length === 0) {
    allow(method, ['GET']);
    return sendJson(res, 200, notificationsView(storedNotifications(ctx.store, user.id)));
  }
  if (parts.length !== 1) throw new HttpError(404, 'not_found', 'no such endpoint');
  allow(method, ['PUT']);
  const body = await readJsonObject(req);
  const category = parts[0]!;
  if (!isNotificationCategory(category)) throw new HttpError(404, 'unknown_category', `no notification category "${category}"`);
  const fields = Object.keys(body);
  if (typeof body.on !== 'boolean' || fields.some((field) => field !== 'on' && field !== 'surface') || (body.surface !== undefined && !isNotificationSurface(body.surface))) {
    throw new HttpError(400, 'bad_request', '"on" must be a boolean and "surface", if given, "activity" or "push", with no other fields');
  }
  const surface = body.surface === 'activity' ? 'activity' : 'push';
  if (LOCKED_NOTIFICATIONS.has(category)) throw new HttpError(409, 'category_locked', `"${category}" is a request an agent waits on or an answer to the Operator, so it is always sent and shown`);
  if (!appearsOn(category, surface)) throw new HttpError(409, 'category_not_on_surface', `"${category}" never appears on ${surface}`);
  // Only an ordinary User reaches this route, so the store always has them.
  ctx.store.setNotification(user.id, category, body.on, surface);
  ctx.logger.info('notification category changed', { user: user.username, category, surface, on: body.on });
  ctx.notificationsChanged?.(user.id);
  return sendJson(res, 200, notificationsView(storedNotifications(ctx.store, user.id)));
}

/** A User's own settings that HQ keeps, rather than their browser (ADR-0042). */
async function settingsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  parts: string[],
  user: UserRow,
  ctx: ApiContext,
): Promise<void> {
  if (parts.length !== 0) throw new HttpError(404, 'not_found', 'no such endpoint');
  allow(method, ['GET', 'PUT']);
  if (method === 'GET') return sendJson(res, 200, settingsView(ctx.store.user(user.id) ?? user));
  const body = await readJsonObject(req);
  const fields = Object.keys(body);
  if (fields.length === 1 && typeof body.auto_update_leaders === 'boolean') {
    // Only an ordinary User reaches this route, so the store always has them.
    const since = ctx.store.setAutoUpdate(user.id, body.auto_update_leaders, ctx.build?.commit ?? null) ?? null;
    ctx.logger.info('Leader updates after HQ\'s switched', { user: user.username, on: body.auto_update_leaders, since });
  } else if (fields.length === 1 && (AGENT_UPDATE_MODES as readonly unknown[]).includes(body.agent_updates)) {
    ctx.store.setAgentUpdates(user.id, body.agent_updates as AgentUpdateMode);
    ctx.logger.info('agent updates set', { user: user.username, mode: body.agent_updates });
  } else {
    throw new HttpError(400, 'bad_request', 'one setting: "auto_update_leaders" a boolean, or "agent_updates" off, remind or auto');
  }
  return sendJson(res, 200, settingsView(ctx.store.user(user.id) ?? user));
}

function settingsView(user: UserRow): { auto_update_leaders: boolean; agent_updates: AgentUpdateMode } {
  const mode = (AGENT_UPDATE_MODES as readonly string[]).includes(user.agent_updates ?? '') ? user.agent_updates as AgentUpdateMode : DEFAULT_AGENT_UPDATE_MODE;
  return { auto_update_leaders: user.auto_update_since !== null, agent_updates: mode };
}

async function channelRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  parts: string[],
  user: UserRow,
  ctx: ApiContext,
): Promise<void> {
  if (!ctx.channels) throw new ChannelSetupError(503, 'setup_unavailable', 'web.channels.unavailable');
  if (parts.length === 0) {
    allow(method, ['GET']);
    return sendJson(res, 200, { channels: ctx.channels.list(user.id) });
  }
  if (parts.length === 1) {
    allow(method, ['PUT', 'DELETE']);
    if (method === 'DELETE') {
      await readBody(req);
      await ctx.channels.remove(user.id, parts[0]!);
      res.writeHead(204).end();
      return;
    }
    return sendJson(res, 200, { channel: await ctx.channels.save(user.id, parts[0]!, await readJsonObject(req)) });
  }
  if (parts.length === 2 && (parts[1] === 'test' || parts[1] === 'reconnect')) {
    allow(method, ['POST']);
    const input = await readJsonObject(req);
    if (parts[1] === 'test') return sendJson(res, 200, await ctx.channels.test(user.id, parts[0]!, input));
    return sendJson(res, 200, { channel: await ctx.channels.reconnect(user.id, parts[0]!) });
  }
  if (parts.length === 2 && parts[1] === 'scan') {
    allow(method, ['GET', 'POST', 'DELETE']);
    const { beginScan, scan, cancelScan } = ctx.channels;
    if (!beginScan || !scan || !cancelScan) throw new ChannelSetupError(503, 'scan_unavailable', 'web.channels.scan.unavailable');
    let result;
    if (method === 'GET') result = scan.call(ctx.channels, user.id, parts[0]!);
    else {
      const input = await readJsonObject(req);
      if (Object.keys(input).length) throw new ChannelSetupError(400, 'invalid_settings', 'web.channels.invalid');
      result = method === 'POST'
        ? await beginScan.call(ctx.channels, user.id, parts[0]!)
        : await cancelScan.call(ctx.channels, user.id, parts[0]!);
    }
    return sendJson(res, 200, {
      scan: result,
      channel: ctx.channels.list(user.id).find((item) => item.definition.kind === parts[0]),
    });
  }
  throw new HttpError(404, 'not_found', 'no such endpoint');
}

async function signIn(req: IncomingMessage, res: ServerResponse, ctx: ApiContext): Promise<void> {
  const body = await readJsonObject(req);
  const { username, password } = body;
  if (typeof username !== 'string' || typeof password !== 'string' || username.length > 64 || password.length > MAX_PASSWORD_LENGTH) {
    throw new HttpError(400, 'bad_request', '"username" and "password" are required');
  }
  const result = await ctx.accounts.signIn(username.trim(), password, clientAddress(req));
  if (!result.ok) {
    if (result.reason === 'throttled') {
      res.setHeader('Retry-After', '900');
      throw new HttpError(429, 'too_many_attempts', 'too many failed sign-ins; try again later');
    }
    throw new HttpError(401, 'wrong_password', 'that username and password do not match');
  }
  ctx.logger.info('signed in', { user: result.user.username });
  return sendJson(res, 200, { token: result.token, user: publicUser(result.user), expires_at: result.expiresAt });
}

async function changePassword(req: IncomingMessage, res: ServerResponse, signedIn: SignedIn, ctx: ApiContext): Promise<void> {
  const body = await readJsonObject(req);
  if (typeof body.current !== 'string' || typeof body.password !== 'string') {
    throw new HttpError(400, 'bad_request', '"current" and "password" are required');
  }
  let changed: boolean;
  try {
    changed = await ctx.accounts.changePassword(signedIn, body.current, body.password);
  } catch (error) {
    if (error instanceof AccountError) throw new HttpError(400, 'weak_password', error.message);
    throw error;
  }
  if (!changed) throw new HttpError(403, 'wrong_password', 'the current password is wrong');
  // The User's other sign-ins have just ended; so do their streams.
  ctx.revoke(signedIn.user.id);
  res.writeHead(204).end();
}

/** A User adds a Node of their own. The token is in the answer and nowhere else, ever. */
async function addNode(req: IncomingMessage, res: ServerResponse, user: UserRow, ctx: ApiContext): Promise<void> {
  const body = await readJsonObject(req);
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!isNodeName(name)) {
    throw new HttpError(400, 'bad_request', 'a Node name is 1–32 characters: lower-case letters, digits and "-", starting with a letter or digit');
  }
  // Node names are the Hub's, not each User's: one taken by anyone is taken.
  if (ctx.store.node(name)) throw new HttpError(409, 'name_taken', `the name "${name}" is taken`);
  const token = generateToken('node');
  const row = ctx.store.addNode(name, user.id, hashToken(token));
  ctx.logger.info('Node added', { node: name, user: user.username });
  return sendJson(res, 201, { node: { name: row.name, created_at: row.created_at }, token });
}

/** The Admin's routes: every account, and nothing inside any of them. */
async function userRoute(req: IncomingMessage, res: ServerResponse, method: string, parts: string[], ctx: ApiContext): Promise<void> {
  if (parts.length === 0) {
    allow(method, ['GET', 'POST']);
    if (method === 'GET') {
      const users = ctx.store.listUsers().map((row) => ({
        ...publicUser(row),
        created_at: row.created_at,
        disabled: row.disabled_at !== null,
        last_signin_at: row.last_signin_at,
        // Whether each is online and when it was last seen. Never what it is doing.
        nodes: row.role === 'user'
          ? ctx.registry.nodes(row.id).map((node) => ({ name: node.name, online: node.online, last_seen_at: node.last_seen_at }))
          : [],
      }));
      return sendJson(res, 200, { users });
    }
    const body = await readJsonObject(req);
    if (typeof body.username !== 'string') throw new HttpError(400, 'bad_request', '"username" is required');
    if (body.password !== undefined && body.password !== null && typeof body.password !== 'string') {
      throw new HttpError(400, 'bad_request', '"password" must be a string');
    }
    const password = typeof body.password === 'string' && body.password !== '' ? body.password : null;
    try {
      const created = await createUser(ctx.store, { username: body.username.trim().toLowerCase(), role: 'user', password });
      ctx.logger.info('User created', { user: created.user.username });
      return sendJson(res, 201, { user: publicUser(created.user), password: created.password });
    } catch (error) {
      if (!(error instanceof AccountError)) throw error;
      if (ctx.store.userByName(body.username.trim().toLowerCase())) throw new HttpError(409, 'username_taken', error.message);
      throw new HttpError(400, 'bad_request', error.message);
    }
  }

  const target = ctx.store.userByName(parts[0]!);
  // Other Admins are managed from the Hub's own command line, not from here.
  if (!target || target.role !== 'user') throw new HttpError(404, 'unknown_user', `no User named "${parts[0]}"`);
  if (parts.length === 2 && parts[1] === 'permissions') {
    allow(method, ['PUT']);
    const body = await readJsonObject(req);
    if (Object.keys(body).length !== 1 || typeof body.update !== 'boolean') {
      throw new HttpError(400, 'bad_request', '"update" must be a boolean, with no other fields');
    }
    const actor = authorise(req, ctx).user;
    if (actor.role !== 'admin') throw new HttpError(403, 'admin_only', 'only the Admin manages accounts');
    ctx.store.setUpdatePermission(target.id, body.update);
    ctx.logger.info('User update permission changed', { user: target.username, update: body.update, by: actor.username });
    return sendJson(res, 200, { user: publicUser(ctx.store.user(target.id)!) });
  }
  if (parts.length === 2) {
    allow(method, ['POST']);
    await readBody(req);
    // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- Unknown or absent actions use the not-found fallback.
    switch (parts[1]) {
      case 'password': {
        const password = await resetPassword(ctx.store, target.id);
        ctx.revoke(target.id);
        ctx.logger.info('password reset', { user: target.username });
        return sendJson(res, 200, { user: publicUser(target), password });
      }
      case 'disable':
        ctx.store.setDisabled(target.id, true);
        ctx.revoke(target.id);
        ctx.logger.info('User disabled', { user: target.username });
        res.writeHead(204).end();
        return;
      case 'enable':
        ctx.store.setDisabled(target.id, false);
        ctx.logger.info('User enabled', { user: target.username });
        res.writeHead(204).end();
        return;
    }
  }
  throw new HttpError(404, 'not_found', 'no such endpoint');
}

async function nodeRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  parts: string[],
  decidedBy: string,
  ownerId: string,
  ctx: ApiContext,
): Promise<void> {
  // The caller has checked that the Node is the User's own.
  const node = parts[0]!;

  // /nodes/:node
  if (parts.length === 1) {
    allow(method, ['DELETE']);
    await readBody(req);
    ctx.store.removeNode(node);
    ctx.forgetNode(node);
    ctx.logger.info('Node removed', { node });
    res.writeHead(204).end();
    return;
  }

  if (parts[1] === 'updates') {
    if (parts.length === 3) {
      allow(method, ['GET']);
      const job = ctx.store.nodeUpdate(node);
      if (!job || job.update_id !== parts[2]) throw new HttpError(404, 'not_found', 'no such update');
      if (!updateFinished(job.stage) && Date.now() - job.updated_at > 60_000 && ctx.registry.isOnline(node)) {
        ctx.registry.send(node, command({ type: 'node.update.query', update_id: job.update_id, after_seq: job.seq }));
      }
      return sendJson(res, 200, { update: updateView(job) });
    }
    if (parts.length !== 2) throw new HttpError(404, 'not_found', 'no such endpoint');
    allow(method, ['POST']);
    const body = await readJsonObject(req);
    if (Object.keys(body).length) throw new HttpError(400, 'bad_request', 'update takes no options');
    try {
      const started = await startNodeUpdate(ctx, node, ownerId);
      return sendJson(res, 'update' in started ? 202 : 200, started);
    } catch (error) {
      if (error instanceof NodeUpdateRefused) throw new HttpError(error.status, error.code, error.message, error.extra, error.key);
      throw error;
    }
  }

  // /nodes/:node/inventory · /projects · /directories · /sessions · /history
  if (parts.length === 2) {
    // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- Unknown or absent resources continue through routing below.
    switch (parts[1]) {
      case 'inventory':
        allow(method, ['GET']);
        return sendJson(res, 200, { ...(await inventoryFor(node, ctx, includesExited(url))), now: Date.now() });
      case 'projects': {
        allow(method, ['GET', 'POST']);
        if (method === 'POST') return addProject(req, res, node, ctx);
        const { projects, agents, modes, mode_defaults } = await ctx.registry.askProjects(node);
        // A Daemon from before agents could be chosen names none; it runs its default.
        return sendJson(res, 200, {
          node, projects, agents: agents ?? [], modes: modes ?? {}, mode_defaults: mode_defaults ?? {},
          session_options: ctx.registry.supports(node, 'session.options'),
          session_attachments: ctx.registry.supports(node, 'session.attachments'),
          attachment_limit: attachmentLimit(ctx.registry, node),
          project_add: ctx.registry.supports(node, 'project.add'),
          project_remove: ctx.registry.supports(node, 'project.remove'),
        });
      }
      case 'directories': {
        allow(method, ['GET', 'POST']);
        if (method === 'POST') return createDirectory(req, res, node, ctx);
        const path = url.searchParams.get('path');
        if (path !== null && (!path.trim() || path.includes('\0'))) throw new HttpError(400, 'bad_request', '"path" must name a folder');
        requireDirectoryFeature(node, 'directories.query', ctx);
        const result = await ctx.registry.query(node, { kind: 'directories', path });
        if (result.error) {
          return sendJson(res, 422, {
            error: {
              code: 'directory_unavailable',
              message: `Cannot access folder "${result.path}". Choose an existing, accessible folder.`,
              key: 'notice.directoryUnavailable',
              params: { path: result.path },
            },
          });
        }
        const { path: folder, parent, directories, truncated, agent, agents, modes, mode_defaults, session_options } = result;
        return sendJson(res, 200, {
          node, path: folder, parent, directories, truncated, agent, agents, modes, mode_defaults: mode_defaults ?? {}, session_options,
          directory_create: ctx.registry.supports(node, 'directory.create'),
        });
      }
      case 'agent-skills': {
        allow(method, ['GET']);
        const agent = url.searchParams.get('agent');
        const cwd = url.searchParams.get('cwd');
        // eslint-disable-next-line no-control-regex -- Validation deliberately rejects control characters.
        if (!agent?.trim() || !cwd?.trim() || /[\u0000-\u001f\u007f]/.test(agent + cwd)) throw new HttpError(400, 'bad_request', '"agent" and "cwd" are required');
        requireSkillsFeature(node, ctx);
        const result = await ctx.registry.query(node, { kind: 'agent.skills', agent: agent.trim(), cwd, refresh: url.searchParams.get('refresh') === '1' });
        return sendJson(res, 200, { node, agent: result.agent, skills: result.skills, error: result.error });
      }
      case 'agent-options': {
        allow(method, ['GET']);
        const agent = url.searchParams.get('agent');
        const cwd = url.searchParams.get('cwd');
        // eslint-disable-next-line no-control-regex -- Validation deliberately rejects control characters.
        if (!agent?.trim() || !cwd?.trim() || /[\u0000-\u001f\u007f]/.test(agent + cwd)) {
          throw new HttpError(400, 'bad_request', '"agent" and "cwd" are required');
        }
        requireOptionsFeature(node, 'agent.options', ctx);
        const result = await ctx.registry.query(node, { kind: 'agent.options', agent: agent.trim(), cwd });
        return sendJson(res, 200, { node, agent: result.agent, options: result.options, error: result.error });
      }
      case 'status': {
        allow(method, ['GET']);
        return sendJson(res, 200, { ...(await nodeStatus(node, ctx)), now: Date.now() });
      }
      case 'metrics':
        allow(method, ['GET']);
        return sendJson(res, 200, readMetrics(node, ownerId, url, ctx));
      case 'logs': {
        // What the Node's own services logged, read from its disk over the link it
        // already holds: the reason not to need a shell on that machine.
        allow(method, ['GET']);
        const query = logsQueryParam(url);
        if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
        if (!ctx.registry.supports(node, 'logs.query')) {
          throw new HttpError(409, 'logs_unsupported', 'the Node needs an update before its service logs can be read');
        }
        const { result } = await ctx.registry.query(node, { kind: 'logs', query });
        if (ctx.store.node(node)?.owner_id !== ownerId) throw new HttpError(404, 'unknown_node', 'no such Node');
        if ('error' in result) throw new HttpError(422, 'logs_unavailable', 'the Node could not read its service logs');
        ctx.logger.debug('Node service logs read', { node, level: query.level, entries: result.entries.length });
        return sendJson(res, 200, { node, ...result, now: Date.now() });
      }
      case 'commands':
        // One command, run once, non-interactively (ADR-0038): what a confirmed Proposal runs.
        allow(method, ['POST']);
        return runCommand(req, res, node, ownerId, ctx);
      case 'agents':
        // The Leader's agents as its Boss keeps them (ADR-0050): read, installed, updated,
        // removed and set. Nothing of it is stored here; a variable's value passes through
        // to the Leader and is never sent back.
        allow(method, ['GET', 'POST']);
        return agentsRoute(req, res, url, method, node, ownerId, ctx);
      case 'sessions':
        allow(method, ['POST']);
        return createSession(req, res, node, ctx);
      case 'shells': {
        // Interactive shells on the Node (ADR-0024). Listed even when they cannot be
        // opened now, so the page can say why.
        allow(method, ['GET', 'POST']);
        if (method === 'POST') return openShell(req, res, node, ownerId, ctx);
        requireShellFeature(node, ctx);
        const result = await ctx.registry.query(node, { kind: 'shells', action: { op: 'list' } });
        if (ctx.store.node(node)?.owner_id !== ownerId) throw new HttpError(404, 'unknown_node', 'no such Node');
        return sendJson(res, 200, { node, status: result.status, shells: result.shells, limit: result.limit, now: Date.now() });
      }
      case 'token': {
        // A new token, and the old one's connection cut off now: whoever copied it is out.
        allow(method, ['POST']);
        await readBody(req);
        const token = generateToken('node');
        ctx.store.rotateNodeToken(node, hashToken(token));
        ctx.registry.disconnect(node, undefined, 'token rotated');
        ctx.logger.info('Node token rotated', { node });
        return sendJson(res, 200, { node, token });
      }
      case 'search': {
        // What its tasks are called and what was said in them, looked through on the Node itself (ADR-0061).
        allow(method, ['GET']);
        const text = (url.searchParams.get('q') ?? '').trim();
        if (!text || text.length > SEARCH_TEXT_MAX) throw new HttpError(400, 'bad_request', `"q" must be 1 to ${SEARCH_TEXT_MAX} characters`);
        const archive = archiveParam(url);
        if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
        if (!ctx.registry.supports(node, 'session.search')) throw unsupported(node, ctx, 'search_unsupported', 'Update this Node to search its conversations');
        const result = await ctx.registry.query(node, {
          kind: 'search', text, archive, project: url.searchParams.get('project'), repository: url.searchParams.get('repository'),
          limit: Math.min(Math.max(1, intParam(url, 'limit', SEARCH_HITS_MAX)), SEARCH_HITS_MAX),
        });
        if (ctx.store.node(node)?.owner_id !== ownerId) throw new HttpError(404, 'unknown_node', 'no such Node');
        const hits = result.hits.map((hit) => ({ ...hit, session: ctx.state.describeSummary(node, hit.session) }));
        return sendJson(res, 200, { node, hits, more: result.more, now: Date.now() });
      }
      case 'history': {
        allow(method, ['GET']);
        const limit = url.searchParams.has('limit') ? Math.max(1, intParam(url, 'limit', 50)) : null;
        const archive = archiveParam(url);
        const result = await ctx.registry.query(node, { kind: 'sessions', limit, archive });
        const sessions = result.sessions.filter((session) =>
          archive === 'all' || (session.archived_at != null) === (archive === 'archived'))
          .map((session) => ctx.state.describeSummary(node, session));
        return sendJson(res, 200, { node, sessions, now: Date.now() });
      }
    }
  }

  if (parts.length === 3 && parts[1] === 'projects') {
    allow(method, ['DELETE']);
    return removeProject(req, res, node, parts[2]!, ctx);
  }

  // /nodes/:node/projects/:project/knowledge — what the Project is, for the Assistant (ADR-0033).
  if (parts.length === 4 && parts[1] === 'projects' && parts[3] === 'knowledge') {
    allow(method, ['POST', 'PUT']);
    if (!ctx.knowledge) throw new HttpError(404, 'not_found', 'no such endpoint');
    const project = parts[2]!;
    if (method === 'POST') {
      await readBody(req);
      return sendJson(res, 202, { knowledge: knowledgeView(await ctx.knowledge.initialize(ownerId, node, project)) });
    }
    const body = await readJsonObject(req);
    if (typeof body.text !== 'string') throw new HttpError(400, 'bad_request', '"text" must be a string');
    const text = body.text.replace(/\r\n?/g, '\n').trim();
    if (text.length > MAX_KNOWLEDGE_TEXT) throw new HttpError(400, 'bad_request', `"text" is limited to ${MAX_KNOWLEDGE_TEXT} characters`);
    const known = (await ctx.registry.projects(node)).projects.find((p) => p.name === project);
    if (!known) throw new HttpError(404, 'unknown_project', `${node} has no Project named "${project}"`);
    return sendJson(res, 200, { knowledge: knowledgeView(ctx.knowledge.edit(ownerId, node, known, text)) });
  }

  if (parts.length === 3 && parts[1] === 'shells') {
    allow(method, ['DELETE']);
    return closeShell(req, res, node, parts[2]!, ownerId, ctx);
  }

  if (parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'settings') {
    allow(method, ['GET', 'POST']);
    requireOptionsFeature(node, 'session.settings', ctx);
    if (method === 'GET') {
      const operationId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('operation_id');
      if (operationId !== null && !validSettingsOperationId(operationId)) throw new HttpError(400, 'invalid_settings', '', {}, 'settings.invalid');
      return sendJson(res, 200, await querySessionSettings(node, parts[2]!, ctx, operationId ?? undefined));
    }
    return updateSessionSettings(req, res, node, parts[2]!, ctx);
  }

  // Only the result actually loaded by the foreground task view may be acknowledged.
  if (parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'read') {
    allow(method, ['POST']);
    const body = await readJsonObject(req);
    if (typeof body.result_id !== 'string' || !/^[1-9]\d{0,19}$/.test(body.result_id)) {
      throw new HttpError(400, 'bad_request', 'result_id must identify a recorded completion');
    }
    const sessionId = parts[2]!;
    const known = ctx.state.session(node, sessionId);
    const historical = known ? null : (await ctx.registry.query(node, { kind: 'history', sessionId })).session;
    if (ctx.store.node(node)?.owner_id !== ownerId) throw new HttpError(404, 'unknown_node', 'no such Node');
    const session = ctx.state.session(node, sessionId) ?? historical;
    if (!session) throw new HttpError(404, 'unknown_session', 'no such Session');
    const read = session.last_turn?.result_id === body.result_id;
    if (read && ctx.store.readResult(node, ownerId, sessionId, body.result_id)) {
      ctx.feed.publishRead(node, ownerId, sessionId, body.result_id);
    }
    return sendJson(res, 200, { read, result_id: body.result_id });
  }

  // /nodes/:node/sessions/:sid/history
  if (parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'history') {
    allow(method, ['GET']);
    const result = await ctx.registry.query(node, { kind: 'history', sessionId: parts[2]! });
    if (!result.session) throw new HttpError(404, 'unknown_session', `${node} has no Session ${parts[2]}`);
    // `activity` only when the Node keeps it: absent tells the page to rely on the stream.
    return sendJson(res, 200, { node, session: ctx.state.describeSummary(node, result.session), entries: result.entries, truncated: result.truncated,
      ...(result.activity !== undefined ? { activity: result.activity } : {}), session_settings: ctx.registry.supports(node, 'session.settings'), prompt_options: ctx.registry.supports(node, 'prompt.options'), prompt_settings: ctx.registry.supports(node, 'prompt.settings'), side_chats: ctx.registry.supports(node, 'session.side'),
      attachments: ctx.registry.supports(node, 'prompt.attachments'), session_attachments: ctx.registry.supports(node, 'session.attachments'), attachment_limit: attachmentLimit(ctx.registry, node),
      pull_requests: ctx.registry.supports(node, 'session.pull_requests'), background_details: ctx.registry.supports(node, 'session.background_details') });
  }

  // /nodes/:node/sessions/:sid/pull-requests — what the task names on GitHub (ADR-0030).
  if (parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'pull-requests') {
    allow(method, ['GET']);
    if (!ctx.registry.supports(node, 'session.pull_requests')) throw unsupported(node, ctx, 'pull_requests_unsupported', 'Update this Node to list the pull requests a task names');
    const result = await ctx.registry.query(node, { kind: 'pull_requests', sessionId: parts[2]!, refresh: url.searchParams.get('refresh') === '1' });
    return sendJson(res, 200, { node, session_id: parts[2], pull_requests: result.pull_requests, error: result.error });
  }

  if (parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'plan') {
    allow(method, ['POST']);
    if (!ctx.registry.supports(node, 'session.plan')) throw unsupported(node, ctx, 'plan_unsupported', 'Update this Node to handle plans', 'notice.planUnsupported');
    const sessionId = parts[2]!;
    const body = await readJsonObject(req);
    if (typeof body.plan_id !== 'string' || !/^plan-[a-z0-9]{8}$/.test(body.plan_id)
      || !['execute', 'continue_planning', 'revise'].includes(String(body.action))
      || (body.action === 'revise' && (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 100_000))) {
      throw new HttpError(400, 'bad_request', 'Invalid plan response', {}, 'notice.planInvalid');
    }
    const requestId = newRequestId();
    const skill = requestSkill(body.skill, node, ctx);
    if (skill && body.action !== 'revise') throw new HttpError(400, 'bad_request', 'A skill is only supported for plan feedback');
    const commandId = submissionId(req, node, sessionId + '/plan');
    const waiting = ctx.registry.waitFor<ControlEvent>(node, (e) => {
      if (e.type === 'command.ack' && e.command_id === commandId) return e;
      if (!('session_id' in e) || e.session_id !== sessionId) return undefined;
      if (e.type === 'plan.resolved' && e.request_id === requestId) return e;
      if (e.type === 'plan.updated' && e.plan.plan_id === body.plan_id && e.plan.state === 'editing' && body.action === 'continue_planning') return e;
      if (e.type === 'notice' && e.request_id === requestId && e.level !== 'info') return e;
      return undefined;
    }, ctx.createWaitMs);
    ctx.registry.send(node, command({ type: 'plan.respond', command_id: commandId, session_id: sessionId, plan_id: body.plan_id,
      action: body.action as import('@boss/protocol').PlanAction, ...(typeof body.text === 'string' ? { text: body.text } : {}),
      decided_by: decidedBy, request_id: requestId, ...(skill ? { skill } : {}) }));
    const result = await waiting;
    if (!result) return sendJson(res, 202, { status: 'sent' });
    if (result.type === 'command.ack') {
      if (result.error) return sendJson(res, 409, { error: { code: 'plan_conflict', message: result.error.text, key: result.error.key, params: result.error.params } });
      return sendJson(res, 202, { status: 'sent', acknowledged: true });
    }
    if (result.type === 'notice') return sendJson(res, 409, { error: { code: 'plan_conflict', message: result.text, key: result.key, params: result.params } });
    return sendJson(res, 200, { plan: result });
  }

  if (parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'recovery') {
    allow(method, ['POST']);
    if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
    if (!ctx.registry.supports(node, 'session.recovery')) throw new HttpError(409, 'recovery_unsupported', '', {}, 'recovery.unsupported');
    const body = await readJsonObject(req);
    const sessionId = parts[2]!;
    const recovery = ctx.state.session(node, sessionId)?.recovery;
    if (!recovery || recovery.recovery_id !== body.recovery_id || recovery.status === 'recovering' || !['continue', 'cancel'].includes(String(body.action))) throw new HttpError(409, 'recovery_conflict', '', {}, 'recovery.conflict');
    ctx.registry.send(node, command({ type: 'session.recover', session_id: sessionId, recovery_id: recovery.recovery_id, action: body.action as 'continue' | 'cancel', command_id: submissionId(req, node, sessionId + '/recovery') }));
    return sendJson(res, 202, { accepted: true });
  }

  if (parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'input') {
    allow(method, ['POST']);
    if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
    if (!ctx.registry.supports(node, 'session.input')) throw new HttpError(409, 'input_unsupported', '', {}, 'terminal.unavailable');
    const sessionId = parts[2]!;
    const body = await readJsonObject(req);
    if (body.owner !== 'remote' || !Number.isSafeInteger(body.generation) || (body.generation as number) < 0) throw new HttpError(400, 'bad_request', '', {}, 'terminal.conflict');
    const requestId = newRequestId();
    const waiting = ctx.registry.waitFor<ControlEvent>(node, (e) => {
      if (e.type === 'notice' && e.request_id === requestId) return e;
      if (e.type === 'session.controls' && e.request_id === requestId && e.session_id === sessionId && e.input_control && e.input_control.owner === body.owner && e.input_control.generation > (body.generation as number)) return e;
      return undefined;
    }, ctx.createWaitMs);
    ctx.registry.send(node, command({ type: 'session.input', session_id: sessionId, owner: 'remote', generation: body.generation as number, request_id: requestId }));
    const result = await waiting;
    if (result?.type === 'notice') return sendJson(res, 409, { error: { code: 'input_conflict', message: result.text, key: result.key, params: result.params } });
    return sendJson(res, result ? 200 : 202, { input_control: result?.type === 'session.controls' ? result.input_control : null });
  }

  // /nodes/:node/sessions/:sid/prompt
  if (parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'prompt') {
    allow(method, ['POST']);
    return submitPrompt(req, res, node, parts[2]!, ctx);
  }

  // /nodes/:node/sessions/:sid/side — a side chat of this Session (ADR-0027)
  if (parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'side') {
    allow(method, ['POST']);
    return createSideChat(req, res, node, parts[2]!, ctx);
  }

  if (parts.length === 4 && parts[1] === 'sessions' && (parts[3] === 'archive' || parts[3] === 'unarchive')) {
    allow(method, ['POST']);
    return changeSessionArchive(req, res, node, parts[2]!, parts[3] === 'archive', ctx);
  }

  // The Hub alone keeps what is pinned (ADR-0059): a Node that is away need not be asked.
  if (parts.length === 4 && parts[1] === 'sessions' && (parts[3] === 'pin' || parts[3] === 'unpin')) {
    allow(method, ['POST']);
    await readBody(req);
    return parts[3] === 'pin' ? pinSession(res, node, parts[2]!, ownerId, ctx) : unpinSession(res, node, parts[2]!, ownerId, ctx);
  }

  // /nodes/:node/sessions/:sid/(interrupt|kill)
  if (parts.length === 4 && parts[1] === 'sessions') {
    const sessionId = parts[2]!;
    allow(method, ['POST']);
    await readBody(req);
    if (parts[3] === 'interrupt') {
      ctx.registry.send(node, command({ type: 'turn.interrupt', session_id: sessionId, decided_by: decidedBy }));
      return sendJson(res, 202, { accepted: true });
    }
    if (parts[3] === 'kill') {
      ctx.registry.send(node, command({ type: 'session.kill', session_id: sessionId }));
      return sendJson(res, 202, { accepted: true });
    }
  }

  // /nodes/:node/approvals/:aid/(decide|cancel)
  if (parts.length === 4 && parts[1] === 'approvals' && (parts[3] === 'decide' || parts[3] === 'cancel')) {
    allow(method, ['POST']);
    return resolveApproval(req, res, node, parts[2]!, parts[3], decidedBy, ctx);
  }

  throw new HttpError(404, 'not_found', 'no such endpoint');
}

/** Keeps a Session at hand, after those already there; one that is there stays where it is. */
async function pinSession(res: ServerResponse, node: string, sessionId: string, ownerId: string, ctx: ApiContext): Promise<void> {
  let pin = ctx.store.pin(node, sessionId);
  if (!pin) {
    const historical = ctx.state.summary(node, sessionId) ? null : (await ctx.registry.query(node, { kind: 'history', sessionId })).session;
    if (ctx.store.node(node)?.owner_id !== ownerId) throw new HttpError(404, 'unknown_node', 'no such Node');
    const session = ctx.state.summary(node, sessionId) ?? historical;
    if (!session) throw new HttpError(404, 'unknown_session', 'no such Session');
    if (isSideChat(session)) throw new HttpError(409, 'side_chat', 'a side chat is pinned with its Session');
    if (isSessionArchived(session)) throw new HttpError(409, 'session_archived', '', {}, 'web.archive.marked');
    try {
      pin = ctx.store.addPin(ownerId, node, sessionId, JSON.stringify(session));
    } catch (error) {
      if (error instanceof HubStoreError && error.message === 'pin_limit') throw new HttpError(409, 'pin_limit', '', {}, 'web.pins.full', { count: MAX_PINS });
      throw error;
    }
    ctx.pinsChanged(ownerId);
  }
  sendJson(res, 200, { session_id: sessionId, pinned_at: pin.pinned_at });
}

function unpinSession(res: ServerResponse, node: string, sessionId: string, ownerId: string, ctx: ApiContext): void {
  if (ctx.store.removePin(node, sessionId)) ctx.pinsChanged(ownerId);
  sendJson(res, 200, { session_id: sessionId, pinned_at: null });
}

/** Waits for this Node's durable marker rather than treating command delivery as success. */
async function changeSessionArchive(
  req: IncomingMessage, res: ServerResponse, node: string, sessionId: string, archived: boolean, ctx: ApiContext,
): Promise<void> {
  await readBody(req);
  if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
  if (!ctx.registry.supports(node, 'session.archive')) {
    throw unsupported(node, ctx, 'session_archive_unsupported', 'Update this Node to archive Sessions', 'web.archive.unsupported');
  }
  const requestId = newRequestId();
  const expected = archived ? 'session.archived' : 'session.unarchived';
  type Answer = { session: SessionSummary } | { text: string; key?: string | undefined; params?: Record<string, string | number> | undefined };
  const outcome = ctx.registry.waitFor<Answer>(node, (e) => {
    if (e.type === expected && e.session_id === sessionId && e.request_id === requestId) {
      return { session: e.session };
    }
    if (e.type === 'notice' && e.session_id === sessionId && e.request_id === requestId && e.level !== 'info') {
      return { text: e.text, key: e.key, params: e.params };
    }
    return undefined;
  }, ctx.createWaitMs);
  ctx.registry.send(node, command({
    type: archived ? 'session.archive' : 'session.unarchive', session_id: sessionId, request_id: requestId,
  }));
  const result = await outcome;
  if (!result) return sendJson(res, 202, { session_id: sessionId, status: 'pending' });
  if ('session' in result) return sendJson(res, 200, { session_id: sessionId, archived_at: result.session.archived_at ?? null,
    ...(result.session.archive_reason !== undefined ? { archive_reason: result.session.archive_reason } : {}) });
  const code = result.key === 'notice.noSuchSession' ? 'unknown_session'
    : result.key === 'notice.sessionArchiveBusy' ? 'session_busy' : 'rejected';
  const status = code === 'unknown_session' ? 404 : code === 'session_busy' ? 409 : 422;
  return sendJson(res, status, {
    error: { code, message: result.text, ...(result.key ? { key: result.key, params: result.params ?? {} } : {}) },
  });
}

async function addProject(req: IncomingMessage, res: ServerResponse, node: string, ctx: ApiContext): Promise<void> {
  const body = await readJsonObject(req);
  if (typeof body.cwd !== 'string' || !body.cwd.trim() || body.cwd.includes('\0')) {
    throw new HttpError(400, 'bad_request', '"cwd" must name a folder');
  }
  if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
  if (!ctx.registry.supports(node, 'project.add')) {
    throw unsupported(node, ctx, 'project_add_unsupported', 'Update this Node to add projects', 'web.projects.addUnsupported');
  }
  const requestId = newRequestId();
  type Outcome = Extract<ControlEvent, { type: 'project.added' | 'notice' }>;
  const outcome = ctx.registry.waitFor<Outcome>(node, (e) => {
    if ((e.type === 'project.added' || e.type === 'notice' && e.level !== 'info') && e.request_id === requestId) return e;
    return undefined;
  }, ctx.createWaitMs);
  ctx.registry.send(node, command({ type: 'project.add', request_id: requestId, cwd: body.cwd }));
  const result = await outcome;
  if (!result) {
    if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
    throw new QueryTimeoutError(node, 'project.add');
  }
  if (result.type === 'project.added') return sendJson(res, result.created ? 201 : 200, { node, project: result.project });
  return projectSaveError(res, result);
}

async function removeProject(req: IncomingMessage, res: ServerResponse, node: string, project: string, ctx: ApiContext): Promise<void> {
  await readBody(req);
  if (!project.trim() || project.includes('\0')) throw new HttpError(400, 'bad_request', '"project" must name a Project');
  if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
  if (!ctx.registry.supports(node, 'project.remove')) {
    throw unsupported(node, ctx, 'project_remove_unsupported', 'Update this Node to remove projects', 'web.projects.removeUnsupported');
  }
  const requestId = newRequestId();
  type Outcome = Extract<ControlEvent, { type: 'project.removed' | 'notice' }>;
  const outcome = ctx.registry.waitFor<Outcome>(node, (e) => {
    if (!('request_id' in e) || e.request_id !== requestId) return undefined;
    if (e.type === 'project.removed' && e.project === project || e.type === 'notice' && e.level !== 'info') return e;
    return undefined;
  }, ctx.createWaitMs);
  ctx.registry.send(node, command({ type: 'project.remove', request_id: requestId, project }));
  const result = await outcome;
  if (!result) {
    if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
    throw new QueryTimeoutError(node, 'project.remove');
  }
  if (result.type === 'project.removed') {
    res.writeHead(204).end();
    return;
  }
  return projectSaveError(res, result);
}

async function createDirectory(req: IncomingMessage, res: ServerResponse, node: string, ctx: ApiContext): Promise<void> {
  const body = await readJsonObject(req);
  const { parent, name } = body;
  if (typeof parent !== 'string' || !parent.trim() || parent.includes('\0') || typeof name !== 'string' || !name || name.includes('\0')) {
    throw new HttpError(400, 'bad_request', '"parent" must name a folder and "name" the folder to create');
  }
  if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
  if (!ctx.registry.supports(node, 'directory.create')) {
    throw unsupported(node, ctx, 'directory_create_unsupported', 'Update this Node to create folders', 'web.directory.createUnsupported');
  }
  const requestId = newRequestId();
  type Outcome = Extract<ControlEvent, { type: 'directory.created' | 'notice' }>;
  const outcome = ctx.registry.waitFor<Outcome>(node, (e) => {
    if ((e.type === 'directory.created' || e.type === 'notice' && e.level !== 'info') && e.request_id === requestId) return e;
    return undefined;
  }, ctx.createWaitMs);
  ctx.registry.send(node, command({ type: 'directory.create', request_id: requestId, parent, name }));
  const result = await outcome;
  if (!result) {
    if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
    throw new QueryTimeoutError(node, 'directory.create');
  }
  if (result.type === 'directory.created') return sendJson(res, result.created ? 201 : 200, { node, path: result.path, created: result.created });
  const code = result.key === 'notice.directoryUnavailable' ? 'directory_unavailable'
    : result.key === 'notice.directoryNameInvalid' ? 'directory_name_invalid' : 'directory_create_failed';
  const status = result.key === 'notice.directoryUnavailable' || result.key === 'notice.directoryNameInvalid' || result.key === 'notice.directoryCreateFailed' ? 422 : 500;
  return sendJson(res, status, { error: {
    code, message: result.text, ...(result.key ? { key: result.key, params: result.params ?? {} } : {}),
  } });
}

function projectSaveError(res: ServerResponse, result: Extract<ControlEvent, { type: 'notice' }>): void {
  const code = result.key === 'notice.directoryUnavailable' ? 'directory_unavailable'
    : result.key === 'notice.projectConfigChanged' ? 'project_config_changed'
    : result.key === 'notice.projectConfigUnavailable' ? 'project_config_unavailable' : 'project_save_failed';
  const status = code === 'directory_unavailable' ? 422 : code === 'project_config_changed' ? 409 : 500;
  return sendJson(res, status, { error: {
    code, message: result.text, ...(result.key ? { key: result.key, params: result.params ?? {} } : {}),
  } });
}

async function createSession(req: IncomingMessage, res: ServerResponse, node: string, ctx: ApiContext): Promise<void> {
  const body = await readJsonObject(req);
  const project = body.project ?? null;
  const cwd = body.cwd ?? null;
  if ((project === null) === (cwd === null)) throw new HttpError(400, 'bad_request', 'choose exactly one of "project" and "cwd"');
  if (project !== null && (typeof project !== 'string' || !project.trim())) throw new HttpError(400, 'bad_request', '"project" must name a Project');
  if (cwd !== null && (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0'))) throw new HttpError(400, 'bad_request', '"cwd" must name a folder');
  const prompt = body.prompt ?? null;
  const skill = requestSkill(body.skill, node, ctx);
  if (skill && (typeof prompt !== 'string' || !prompt.trim())) throw new HttpError(400, 'bad_request', 'A skill requires a prompt');
  if (prompt !== null && typeof prompt !== 'string') throw new HttpError(400, 'bad_request', '"prompt" must be a string');
  // Which agents a Node runs is the Node's to say; it refuses one it does not.
  const agent = body.agent ?? null;
  if (agent !== null && (typeof agent !== 'string' || agent.trim() === '')) throw new HttpError(400, 'bad_request', '"agent" must be an agent\'s name');
  // Likewise its agents' Modes: the agent's own names, which the Node checks against
  // the agent it starts. Absent or null is none, and the agent's own default.
  const mode = body.mode ?? null;
  if (mode !== null && (typeof mode !== 'string' || mode.trim() === '')) throw new HttpError(400, 'bad_request', '"mode" must be one of the agent\'s modes');
  const overrides: SessionOptions = {};
  for (const key of ['model', 'reasoning_effort', 'work_mode'] as const) {
    const value = body[key];
    if (value == null) continue;
    // eslint-disable-next-line no-control-regex -- Validation deliberately rejects control characters.
    if (typeof value !== 'string' || !value.trim() || value.length > 2000 || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new HttpError(400, 'bad_request', `"${key}" must be a non-empty string`);
    }
    overrides[key] = value.trim();
  }
  if (Object.keys(overrides).length) requireOptionsFeature(node, 'session.options', ctx);
  if (cwd !== null) requireDirectoryFeature(node, 'session.cwd', ctx);
  const attachments = requestAttachments(body.attachments);
  if (attachments) requireStartAttachments(node, ctx);
  // A Leader starts a first message only for words, so files sent alone follow the
  // create as that message, the way a task's box sends them (ADR-0035).
  const alone = attachments !== undefined && (typeof prompt !== 'string' || !prompt.trim());

  const commandId = submissionId(req, node, 'create');
  const sessionId = req.headers['idempotency-key'] ? 's_' + commandId.slice(0, 24) : newSessionId();
  const result = await startSession(ctx.registry, ctx.createWaitMs, {
    node, project: project === null ? null : project, ...(cwd === null ? {} : { cwd }),
    prompt: prompt as string | null, ...(skill ? { skill } : {}), agent: agent as string | null, mode: mode as string | null,
    overrides, commandId, sessionId, ...(attachments && !alone ? { attachments } : {}),
  });
  if (alone && result.status === 'started') {
    const sent = await submitText(ctx.registry, ctx.createWaitMs, {
      node, sessionId, text: '', overrides: {}, changing: false, commandId: submissionId(req, node, 'create/files'), attachments: attachments!,
    });
    if (sent.status === 'started') return sendJson(res, 201, { session_id: sessionId });
    if (sent.status === 'sent') return sendJson(res, 202, { session_id: sessionId, status: 'pending' });
    const refused = sent.key === undefined ? {} : { key: sent.key, params: sent.params ?? {} };
    return sendJson(res, 422, { error: { code: 'rejected', message: sent.text, ...refused }, session_id: sessionId });
  }
  // Unconfirmed, the files were not sent. The same request with its Idempotency-Key
  // sends them: the Leader answers a repeated create without making a second task.
  if (alone && result.status === 'pending') throw new QueryTimeoutError(node, 'session.create');
  if (result.status === 'pending') return sendJson(res, 202, { session_id: sessionId, status: 'pending' });
  if (result.status === 'started') return sendJson(res, 201, { session_id: sessionId });
  // The Daemon's own words, and the catalog key they came from so a client can show
  // them in the Operator's language.
  const words = result.key === undefined ? {} : { key: result.key, params: result.params ?? {} };
  return sendJson(res, 422, { error: { code: 'rejected', message: result.text, ...words }, session_id: sessionId });
}

/**
 * Starts a side chat of a Session (ADR-0027): a new Session forking its conversation, whose
 * first message is the question. The Node takes the source's agent, folder and settings
 * unless the request names others. An older Node is never sent one: it would start an
 * ordinary task without the conversation.
 */
async function createSideChat(req: IncomingMessage, res: ServerResponse, node: string, sourceId: string, ctx: ApiContext): Promise<void> {
  if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
  if (!ctx.registry.supports(node, 'session.side')) throw unsupported(node, ctx, 'side_unsupported', 'Update this Node to start side chats', 'notice.sideChatUnsupported');
  const body = await readJsonObject(req);
  const prompt = body.prompt;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 100_000) throw new HttpError(400, 'bad_request', '"prompt" must be the question');
  const source = ctx.state.session(node, sourceId);
  if (!source) throw new HttpError(404, 'unknown_session', `${node} has no Session ${sourceId}`);
  if (isSideChat(source)) throw new HttpError(409, 'side_nested', 'A side chat cannot have side chats of its own', {}, 'notice.sideChatNested');
  const overrides: SessionOptions & { mode?: string } = {};
  for (const key of ['mode', 'model', 'reasoning_effort', 'work_mode'] as const) {
    const value = body[key];
    if (value == null) continue;
    // eslint-disable-next-line no-control-regex -- Validation deliberately rejects control characters.
    if (typeof value !== 'string' || !value.trim() || value.length > 2000 || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new HttpError(400, 'bad_request', `"${key}" must be a non-empty string`);
    }
    overrides[key] = value.trim();
  }
  if (overrides.model || overrides.reasoning_effort || overrides.work_mode) requireOptionsFeature(node, 'session.options', ctx);
  const attachments = requestAttachments(body.attachments);
  if (attachments) requireStartAttachments(node, ctx);

  const commandId = submissionId(req, node, sourceId + '/side');
  const sessionId = req.headers['idempotency-key'] ? 's_' + commandId.slice(0, 24) : newSessionId();
  type Refusal = { ok: false; text: string; key?: string | undefined; params?: Record<string, string | number> | undefined };
  const outcome = ctx.registry.waitFor<{ ok: true } | Refusal>(
    node,
    (e) => {
      if (e.type === 'command.ack' && e.command_id === commandId) return e.error ? { ok: false as const, text: e.error.text, key: e.error.key, params: e.error.params } : { ok: true as const };
      if (e.type === 'session.created' && e.session_id === sessionId) return { ok: true };
      if (e.type === 'notice' && e.session_id === sessionId && e.level !== 'info') return { ok: false, text: e.text, key: e.key, params: e.params };
      return undefined;
    },
    ctx.createWaitMs,
  );
  ctx.registry.send(node, command({
    type: 'session.create', command_id: commandId, session_id: sessionId, project: null, prompt,
    request_id: newRequestId(), agent: null, side_of: sourceId, ...overrides, ...(attachments ? { attachments } : {}),
  }));
  const result = await outcome;
  if (!result) return sendJson(res, 202, { session_id: sessionId, side_of: sourceId, status: 'pending' });
  if (result.ok) return sendJson(res, 201, { session_id: sessionId, side_of: sourceId });
  const words = result.key === undefined ? {} : { key: result.key, params: result.params ?? {} };
  return sendJson(res, 422, { error: { code: 'rejected', message: result.text, ...words }, session_id: sessionId });
}

/**
 * Files for a new conversation's first message go only to a Leader that hands them over
 * with it (ADR-0038); an older one would start the conversation without them.
 */
function requireStartAttachments(node: string, ctx: ApiContext): void {
  if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
  if (!ctx.registry.supports(node, 'session.attachments')) throw unsupported(node, ctx, 'attachments_unsupported', 'Update this Node to send attachments', 'attachments.unsupported');
}

/** Older Nodes must refuse an override instead of silently starting with other settings. */
function requireOptionsFeature(node: string, feature: 'agent.options' | 'session.options' | 'session.settings', ctx: ApiContext): void {
  if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
  if (!ctx.registry.supports(node, feature)) {
    throw unsupported(node, ctx, 'session_options_unsupported', 'Update this Node to configure conversations', feature === 'session.settings' ? 'settings.unsupported' : 'web.newTask.optionsUnsupported');
  }
}

async function querySessionSettings(node: string, sessionId: string, ctx: ApiContext, operationId?: string): Promise<SessionSettingsSnapshot> {
  const requestId = newRequestId();
  const waiting = ctx.registry.waitFor<ControlEvent>(node, (e) => 'request_id' in e && e.request_id === requestId
    && (e.type === 'session.settings.result' || e.type === 'notice') ? e : undefined, ctx.createWaitMs);
  ctx.registry.send(node, command({ type: 'session.settings.query', session_id: sessionId, request_id: requestId, ...(operationId ? { operation_id: operationId } : {}) }));
  const result = await waiting;
  if (!result) throw new HttpError(504, 'settings_timeout', '', {}, 'settings.pending');
  if (result.type === 'notice') throw new HttpError(422, 'settings_rejected', result.text, {}, result.key as MessageKey, result.params);
  return (result as Extract<ControlEvent, { type: 'session.settings.result' | 'session.settings.updated' }>).settings;
}

async function updateSessionSettings(req: IncomingMessage, res: ServerResponse, node: string, sessionId: string, ctx: ApiContext): Promise<void> {
  const body = await readJsonObject(req);
  if (!validSettingsPatch(body.changes) || body.operation_id !== undefined && !validSettingsOperationId(body.operation_id) || !Number.isSafeInteger(body.expected_revision) || Number(body.expected_revision) < 0
    // eslint-disable-next-line no-control-regex -- Validation deliberately rejects control characters.
    || (body.interrupt_turn_id !== undefined && (typeof body.interrupt_turn_id !== 'string' || !body.interrupt_turn_id || /[\u0000-\u001f\u007f]/.test(body.interrupt_turn_id)))) {
    throw new HttpError(400, 'invalid_settings', '', {}, 'settings.invalid');
  }
  const requestId = newRequestId();
  const commandId = submissionId(req, node, sessionId + '/settings');
  const waiting = ctx.registry.waitFor<ControlEvent>(node, (e) => {
    if (e.type === 'command.ack' && e.command_id === commandId) return e;
    if ('request_id' in e && e.request_id === requestId && (e.type === 'session.settings.updated' || e.type === 'notice')) return e;
    return undefined;
  }, ctx.createWaitMs);
  ctx.registry.send(node, command({ type: 'session.settings.update', session_id: sessionId, command_id: commandId, request_id: requestId,
    expected_revision: Number(body.expected_revision), changes: body.changes, ...(typeof body.operation_id === 'string' ? { operation_id: body.operation_id } : {}), ...(typeof body.interrupt_turn_id === 'string' ? { interrupt_turn_id: body.interrupt_turn_id } : {}) }));
  const result = await waiting;
  if (!result) return sendJson(res, 202, { status: 'pending', command_id: commandId });
  const error = result.type === 'notice' ? { key: result.key, text: result.text, params: result.params } : result.type === 'command.ack' ? result.error : undefined;
  if (error) return sendJson(res, ['settings.conflict', 'settings.busy', 'settings.queued', 'settings.interruptRequired'].includes(error.key ?? '') ? 409 : 422,
    { error: { code: 'settings_rejected', message: error.text, key: error.key, params: error.params ?? {} } });
  return sendJson(res, 200, result.type === 'session.settings.updated' ? result.settings : await querySessionSettings(node, sessionId, ctx, typeof body.operation_id === 'string' ? body.operation_id : undefined));
}

/**
 * Runs one command on a Node (ADR-0038): in a folder, with nothing on its input and no
 * terminal, stopped at its time limit, once per Idempotency-Key. The Node keeps no record
 * of it beyond its own log's line that one ran; what it printed comes back here alone.
 */
async function runCommand(req: IncomingMessage, res: ServerResponse, node: string, ownerId: string, ctx: ApiContext): Promise<void> {
  const body = await readJsonObject(req);
  const timeoutMs = body.timeout_ms === undefined ? EXEC_DEFAULT_TIMEOUT_MS : body.timeout_ms;
  const runId = req.headers['idempotency-key'] === undefined ? randomBytes(16).toString('hex') : submissionId(req, node, 'command').slice(0, 32);
  const run = { run_id: runId, cwd: body.cwd, command: body.command, timeout_ms: timeoutMs };
  if (!validExecRun(run)) {
    throw new HttpError(400, 'bad_request', `"cwd" must name a folder, "command" hold up to ${EXEC_COMMAND_LIMIT} characters, and "timeout_ms" be 1000 to ${EXEC_MAX_TIMEOUT_MS}`);
  }
  if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
  if (!ctx.registry.supports(node, 'exec')) throw unsupported(node, ctx, 'commands_unsupported', 'Update this Node to run commands', 'web.assistant.commandUnsupported');
  const { result } = await ctx.registry.query(node, { kind: 'exec', run: run as { run_id: string; cwd: string; command: string; timeout_ms: number } }, (timeoutMs as number) + 30_000);
  if (ctx.store.node(node)?.owner_id !== ownerId) throw new HttpError(404, 'unknown_node', 'no such Node');
  if (result.status === 'refused') {
    switch (result.error) {
      case 'disabled': throw new HttpError(409, 'commands_disabled', '', {}, 'web.assistant.commandDisabled');
      case 'busy': throw new HttpError(409, 'commands_busy', '', {}, 'web.assistant.commandBusy');
      case 'cwd_unavailable': return sendJson(res, 422, { error: { code: 'directory_unavailable', message: `Cannot access folder "${String(body.cwd)}".`, key: 'notice.directoryUnavailable', params: { path: String(body.cwd) } } });
      case 'invalid': throw new HttpError(400, 'bad_request', 'the Node refused the command as invalid');
    }
  }
  ctx.logger.info('a command ran on a Node', { node, exit_code: result.exit_code, timed_out: result.timed_out, ms: result.duration_ms });
  return sendJson(res, 200, { node, result });
}

/** Only a Node whose gateway knows Shells is asked about them. */
function requireShellFeature(node: string, ctx: ApiContext): void {
  if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
  if (!ctx.registry.supports(node, 'shell')) throw new HttpError(409, 'shell_unsupported', '', {}, 'web.shell.unsupported');
}

/**
 * Opens a Shell. Its id comes from the request's Idempotency-Key, so a retry after an
 * uncertain failure finds the Shell the first attempt opened instead of opening another.
 */
async function openShell(req: IncomingMessage, res: ServerResponse, node: string, ownerId: string, ctx: ApiContext): Promise<void> {
  const body = await readJsonObject(req);
  const cwd = body.cwd ?? null;
  if (cwd !== null && (typeof cwd !== 'string' || !cwd.trim() || cwd.length > 4096 || cwd.includes('\0'))) throw new HttpError(400, 'bad_request', '"cwd" must name a folder');
  const cols = body.cols ?? 120;
  const rows = body.rows ?? 32;
  if (!validShellSize(cols, rows)) throw new HttpError(400, 'bad_request', '"cols" and "rows" must be a terminal size');
  // A Shell that starts an agent's own sign-in, as the Boss would type it (ADR-0050).
  const login = body.login ?? null;
  if (login !== null && !(KNOWN_AGENTS as readonly unknown[]).includes(login)) throw new HttpError(400, 'bad_request', '"login" must name an agent');
  requireShellFeature(node, ctx);
  if (login !== null && !ctx.registry.supports(node, 'shell.login')) throw unsupported(node, ctx, 'login_unsupported', 'Update this Leader to sign its agents in from here', 'web.agents.loginUnsupported');
  const shellId = req.headers['idempotency-key'] === undefined ? randomBytes(16).toString('hex') : submissionId(req, node, 'shell.open').slice(0, 32);
  const result = await ctx.registry.query(node, { kind: 'shells', action: { op: 'open', shell_id: shellId, cwd: cwd as string | null, cols: cols as number, rows: rows as number, ...(login ? { login: login as string } : {}) } });
  if (ctx.store.node(node)?.owner_id !== ownerId) throw new HttpError(404, 'unknown_node', 'no such Node');
  if (result.error) return sendShellError(res, result);
  const shell = result.shells.find((entry) => entry.shell_id === shellId);
  if (!shell) throw new HttpError(500, 'shell_failed', '', {}, 'web.shell.failed');
  ctx.logger.info('Shell opened', { node, shell: shellId, created: result.created !== false });
  return sendJson(res, result.created === false ? 200 : 201, { node, shell, created: result.created !== false, status: result.status, shells: result.shells, limit: result.limit });
}

/** The agents a Leader may be asked about. */
const KNOWN_AGENTS = ['claude', 'codex'] as const;

/** Reads or changes a Leader's agents (ADR-0050). A refusal answers 409 with the state it left. */
async function agentsRoute(req: IncomingMessage, res: ServerResponse, url: URL, method: string, node: string, ownerId: string, ctx: ApiContext): Promise<void> {
  if (!ctx.registry.supports(node, 'agents.manage')) {
    if (method === 'POST') await readBody(req);
    throw unsupported(node, ctx, 'agents_unsupported', 'Update this Leader to manage its agents', 'web.agents.unsupported');
  }
  let reply;
  if (method === 'GET') {
    const refresh = url.searchParams.get('refresh') === '1';
    // A fresh look reads the login shell's path, each agent's version and its maker's release.
    reply = await ctx.registry.query(node, { kind: 'agents', refresh }, refresh ? 90_000 : 20_000);
  } else {
    const change: unknown = await readJsonObject(req);
    if (!validAgentsChange(change, KNOWN_AGENTS)) throw new HttpError(400, 'bad_request', 'not a change to a Leader\'s agents');
    reply = await ctx.registry.query(node, { kind: 'agents', change }, 30_000);
    // The action and the agent, never a variable's value.
    ctx.logger.info('a Leader\'s agents changed', { node, action: change.action, ...('kind' in change ? { agent: change.kind } : {}), ...(reply.error ? { refused: reply.error.key } : {}) });
  }
  if (ctx.store.node(node)?.owner_id !== ownerId) throw new HttpError(404, 'unknown_node', 'no such Node');
  const view = { node, state: reply.state, login: ctx.registry.supports(node, 'shell.login'), now: Date.now() };
  if (reply.error) {
    const key = reply.error.key as MessageKey;
    return sendJson(res, reply.state ? 409 : 422, { ...view, error: { code: 'agents_refused', key, params: reply.error.params, message: english.t(key, reply.error.params) } });
  }
  return sendJson(res, 200, view);
}

/** Ends a Shell and everything running in it. */
async function closeShell(req: IncomingMessage, res: ServerResponse, node: string, shellId: string, ownerId: string, ctx: ApiContext): Promise<void> {
  await readBody(req);
  if (!validShellId(shellId)) throw new HttpError(404, 'unknown_shell', '', {}, 'web.shell.missing');
  requireShellFeature(node, ctx);
  const result = await ctx.registry.query(node, { kind: 'shells', action: { op: 'close', shell_id: shellId } });
  if (ctx.store.node(node)?.owner_id !== ownerId) throw new HttpError(404, 'unknown_node', 'no such Node');
  if (result.error) return sendShellError(res, result);
  ctx.logger.info('Shell closed', { node, shell: shellId });
  res.writeHead(204).end();
}

const SHELL_STATUS_KEYS: Record<ShellsResultEvent['status'], MessageKey> = {
  ready: 'web.shell.failed',
  disabled: 'web.shell.status.disabled',
  unsupported: 'web.shell.status.unsupported',
  tmux_missing: 'web.shell.status.tmuxMissing',
  host_stopped: 'web.shell.status.hostStopped',
};

function sendShellError(res: ServerResponse, result: ShellsResultEvent): void {
  const keyed = (status: number, code: string, key: MessageKey, params: Record<string, string> = {}, extra: Record<string, unknown> = {}) =>
    sendJson(res, status, { ...extra, error: { code, message: english.t(key, params), key, params } });
  switch (result.error) {
    case 'unavailable': return keyed(409, 'shell_unavailable', SHELL_STATUS_KEYS[result.status], {}, { status: result.status });
    case 'limit': return keyed(409, 'shell_limit', 'web.shell.limit');
    case 'missing': return keyed(404, 'unknown_shell', 'web.shell.missing');
    case 'cwd_unavailable': return keyed(422, 'directory_unavailable', 'notice.directoryUnavailable', { path: result.path ?? '' });
    case 'failed':
    case undefined:
      return keyed(500, 'shell_failed', 'web.shell.failed');
  }
}

/** An old Node must never silently ignore a requested working folder. */
function requireDirectoryFeature(node: string, feature: 'directories.query' | 'session.cwd', ctx: ApiContext): void {
  if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
  if (!ctx.registry.supports(node, feature)) {
    throw unsupported(node, ctx, 'directory_browsing_unsupported', 'Update this Node to browse folders and start conversations in them');
  }
}

/**
 * Sends a follow-up into a task, reopening it first when it has finished (ADR-0010),
 * including one started in a terminal when its Node has a single-writer path to it
 * (ADR-0025).
 *
 * 200 means the Turn started; 422 carries the Daemon's refusal, such as a conversation
 * a terminal still has open; 202 means the prompt was delivered but the Node did not
 * confirm in time.
 */
/**
 * Stores one file on a Node for a message to carry (ADR-0035). The body is the file
 * itself and `?name=` its name; the answer is what the Node stored.
 */
async function uploadAttachment(req: IncomingMessage, res: ServerResponse, url: URL, node: string, userId: string, ctx: ApiContext): Promise<void> {
  const name = url.searchParams.get('name') ?? '';
  if (!name.trim() || name.length > 1024 || name.includes('\0')) throw new HttpError(400, 'bad_request', '"name" is required');
  if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
  if (!ctx.registry.supports(node, 'prompt.attachments')) throw unsupported(node, ctx, 'attachments_unsupported', 'Update this Node to send attachments', 'attachments.unsupported');
  const body = await readUpload(req);
  const allowed = () => { if (authorise(req, ctx).user.id !== userId || ctx.store.node(node)?.owner_id !== userId) throw new HttpError(404, 'unknown_node', 'no such Node'); };
  allowed();
  return sendJson(res, 200, { attachment: await storeAttachment(ctx.registry, node, name, body, allowed) });
}

async function submitPrompt(req: IncomingMessage, res: ServerResponse, node: string, sessionId: string, ctx: ApiContext): Promise<void> {
  const body = await readJsonObject(req);
  const attachments = requestAttachments(body.attachments);
  // Files alone are a message too.
  if (typeof body.text !== 'string' || (body.text.trim() === '' && !attachments)) throw new HttpError(400, 'bad_request', '"text" is required');
  if (attachments) {
    if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
    if (!ctx.registry.supports(node, 'prompt.attachments')) throw unsupported(node, ctx, 'attachments_unsupported', 'Update this Node to send attachments', 'attachments.unsupported');
  }

  const overrides: PromptOptions = {};
  for (const key of ['mode', 'work_mode', 'model', 'reasoning_effort'] as const) {
    const value = body[key];
    if (value == null) continue;
    // eslint-disable-next-line no-control-regex -- Validation deliberately rejects control characters.
    if (typeof value !== 'string' || !value.trim() || value.length > 2000 || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new HttpError(400, 'bad_request', `"${key}" must be a non-empty string`);
    }
    overrides[key] = value.trim();
  }
  const changing = Object.keys(overrides).length > 0;
  const skill = requestSkill(body.skill, node, ctx);
  if (skill) overrides.skill = skill;
  if (changing) {
    if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
    if ((overrides.model || overrides.reasoning_effort) && !ctx.registry.supports(node, 'prompt.settings')) {
      throw unsupported(node, ctx, 'prompt_settings_unsupported', 'Update this Node to change settings with a message', 'settings.unsupported');
    }
    if (!ctx.registry.supports(node, 'prompt.options')) {
      throw unsupported(node, ctx, 'prompt_options_unsupported', 'Update this Node to change conversation modes', 'web.task.modeUnsupported');
    }
  }
  const commandId = submissionId(req, node, sessionId + '/prompt');
  const result = await submitText(ctx.registry, ctx.createWaitMs, { node, sessionId, text: body.text, overrides, changing, commandId, ...(attachments ? { attachments } : {}) });
  if (result.status === 'sent') return sendJson(res, 202, { status: 'sent' });
  if (result.status === 'started') return sendJson(res, 200, { turn_id: result.turn_id });
  const words = result.key === undefined ? {} : { key: result.key, params: result.params ?? {} };
  return sendJson(res, 422, { error: { code: 'rejected', message: result.text, ...words } });
}

/**
 * Answers or cancels an Approval, and says whether this request was the one that
 * settled it.
 *
 * Several surfaces may hold the same Approval — the page, a phone, the Node's own IM
 * bot — and the Daemon takes the first answer. 200 means this one won; 409 means
 * another got there first, and says what it decided; 202 means the answer was delivered
 * but the Node did not confirm in time.
 */
async function resolveApproval(
  req: IncomingMessage,
  res: ServerResponse,
  node: string,
  approvalId: string,
  action: 'decide' | 'cancel',
  decidedBy: string,
  ctx: ApiContext,
): Promise<void> {
  const body = await readJsonObject(req);

  let decision: ApprovalDecision | null = null;
  let message: string | null = null;
  let answers: string[][] | null = null;
  if (action === 'decide') {
    if (!DECISIONS.has(body.decision as ApprovalDecision)) {
      throw new HttpError(400, 'bad_request', '"decision" must be one of allow_once, allow_session, deny, answer');
    }
    decision = body.decision as ApprovalDecision;
    if (body.message !== undefined && body.message !== null && typeof body.message !== 'string') {
      throw new HttpError(400, 'bad_request', '"message" must be a string');
    }
    message = typeof body.message === 'string' && body.message.trim() ? body.message : null;
    if (decision === 'answer') {
      if (!isAnswers(body.answers)) {
        throw new HttpError(400, 'bad_request', '"answers" must be an array of arrays of strings, one per question');
      }
      answers = body.answers;
    } else if (body.answers !== undefined && body.answers !== null) {
      throw new HttpError(400, 'bad_request', '"answers" belongs only to decision "answer"');
    }
  }

  const approval: HubApproval | null = ctx.state.approval(node, approvalId);
  if (!approval) {
    const resolution = ctx.state.resolution(node, approvalId);
    if (resolution) {
      return sendError(res, 409, 'already_resolved', `Approval ${approvalId} is no longer pending`, {
        outcome: resolution.outcome,
        decided_by: resolution.decided_by,
      });
    }
  }
  const sessionId = approval?.session_id ?? (typeof body.session_id === 'string' ? body.session_id : null);
  if (!sessionId) throw new HttpError(404, 'unknown_approval', `the Hub knows no pending Approval ${approvalId} on ${node}`);

  if (approval && decision) {
    if (decision === 'answer' && approval.kind === 'approval') {
      throw new HttpError(422, 'wrong_decision', 'an Approval is allowed or denied, not answered');
    }
    if (decision.startsWith('allow') && approval.kind !== 'approval') {
      throw new HttpError(422, 'wrong_decision', `a ${approval.kind} is answered or declined, not allowed`);
    }
    // The agent's offer to make, not the Hub's (ADR-0011).
    if (decision === 'allow_session' && approval.session_scope === false) {
      throw new HttpError(422, 'wrong_decision', 'the agent did not offer to allow this for the session');
    }
  }

  type Verdict = { outcome: ApprovalOutcome; decided_by: string | null } | { stale: string };
  const verdict = ctx.registry.waitFor<Verdict>(
    node,
    (e: ControlEvent) => {
      if (e.type === 'approval.decided' && e.approval_id === approvalId) return { outcome: e.outcome, decided_by: e.decided_by };
      // The Daemon's word for an answer that came too late. Notices carry no request
      // id, so the Approval's id in the text is the only thing that ties it here.
      if (e.type === 'notice' && e.session_id === sessionId && e.level === 'warn' && e.text.includes(approvalId)) {
        return { stale: e.text };
      }
      return undefined;
    },
    ctx.decideWaitMs,
  );

  if (action === 'decide') {
    ctx.registry.send(
      node,
      command({
        type: 'approval.decide',
        session_id: sessionId,
        approval_id: approvalId,
        decision: decision!,
        message,
        answers,
        decided_by: decidedBy,
      }),
    );
  } else {
    ctx.registry.send(node, command({ type: 'approval.cancel', session_id: sessionId, approval_id: approvalId, decided_by: decidedBy }));
  }

  const result = await verdict;
  if (!result) return sendJson(res, 202, { status: 'sent' });
  if ('stale' in result) {
    const resolution = ctx.state.resolution(node, approvalId);
    return sendError(res, 409, 'already_resolved', result.stale, {
      outcome: resolution?.outcome ?? null,
      decided_by: resolution?.decided_by ?? null,
    });
  }
  if (result.decided_by === decidedBy) return sendJson(res, 200, result);
  return sendError(res, 409, 'already_resolved', `Approval ${approvalId} was resolved elsewhere`, result);
}

async function deviceRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  parts: string[],
  user: UserRow,
  ctx: ApiContext,
): Promise<void> {
  if (parts.length === 0) {
    allow(method, ['GET', 'POST']);
    if (method === 'GET') {
      return sendJson(res, 200, { devices: ctx.store.listDevices(user.id).map(({ token: _token, user_id: _user, ...device }) => device) });
    }
    const body = await readJsonObject(req);
    if (body.platform !== 'apns' && body.platform !== 'fcm') throw new HttpError(400, 'bad_request', '"platform" must be "apns" or "fcm"');
    if (typeof body.token !== 'string' || body.token.length === 0 || body.token.length > 4096) {
      throw new HttpError(400, 'bad_request', '"token" must be the platform push token');
    }
    const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 100) : null;
    const { token: _token, user_id: _user, ...device } = ctx.store.addDevice({
      userId: user.id,
      platform: body.platform as DevicePlatform,
      token: body.token,
      label,
    });
    return sendJson(res, 201, { device });
  }
  if (parts.length === 1) {
    allow(method, ['DELETE']);
    if (!ctx.store.removeDevice(parts[0]!, user.id)) throw new HttpError(404, 'unknown_device', 'no such device');
    res.writeHead(204).end();
    return;
  }
  throw new HttpError(404, 'not_found', 'no such endpoint');
}

/** A Todo's title is one line, as the page's field writes it. */
const MAX_TODO_TITLE = 200;
const MAX_TODO_NOTES = 4000;

/**
 * A User's Todos (ADR-0026). They belong to the User, not to any Node, so no Node is
 * asked or told anything, and another User's Todo answers as one that does not exist.
 */
async function todoRoute(req: IncomingMessage, res: ServerResponse, method: string, parts: string[], user: UserRow, ctx: ApiContext): Promise<void> {
  if (parts.length === 0) {
    allow(method, ['GET', 'POST']);
    if (method === 'GET') {
      const steps = new Map<string, TodoStepRow[]>();
      for (const step of ctx.store.todoSteps(user.id)) steps.set(step.todo_id, [...(steps.get(step.todo_id) ?? []), step]);
      return sendJson(res, 200, { todos: ctx.store.listTodos(user.id).map((todo) => ({ ...todoView(todo), steps: (steps.get(todo.id) ?? []).map((step) => todoStepView(step, user.id, ctx)) })), now: Date.now() });
    }
    const submission = req.headers['idempotency-key'] === undefined ? null : submissionId(req, user.id, 'todo.add');
    const body = await readJsonObject(req);
    const title = todoTitle(body.title);
    const notes = body.notes === undefined ? '' : todoNotes(body.notes);
    let added: { todo: TodoRow; created: boolean };
    try {
      added = ctx.store.addTodo(user.id, { title, notes, submission });
    } catch (error) {
      if (error instanceof HubStoreError && error.message === 'todo_limit') throw new HttpError(409, 'todo_limit', `you have ${MAX_TODOS} todos; delete some to add more`);
      throw error;
    }
    if (added.created) ctx.todoChanged(user.id, added.todo.id);
    return sendJson(res, 201, { todo: todoWithSteps(added.todo, user.id, ctx) });
  }
  if (parts.length === 1) {
    allow(method, ['PATCH', 'DELETE']);
    const id = parts[0]!;
    if (method === 'DELETE') {
      if (!ctx.store.removeTodo(user.id, id)) throw new HttpError(404, 'unknown_todo', 'no such todo');
      ctx.todoChanged(user.id, id);
      res.writeHead(204).end();
      return;
    }
    const body = await readJsonObject(req);
    const patch: { title?: string; notes?: string; done?: boolean } = {};
    if (body.title !== undefined) patch.title = todoTitle(body.title);
    if (body.notes !== undefined) patch.notes = todoNotes(body.notes);
    if (body.done !== undefined) {
      if (typeof body.done !== 'boolean') throw new HttpError(400, 'bad_request', '"done" must be true or false');
      patch.done = body.done;
    }
    if (Object.keys(patch).length === 0) throw new HttpError(400, 'bad_request', 'give "title", "notes" or "done"');
    const todo = ctx.store.updateTodo(user.id, id, patch);
    if (!todo) throw new HttpError(404, 'unknown_todo', 'no such todo');
    ctx.todoChanged(user.id, id);
    return sendJson(res, 200, { todo: todoWithSteps(todo, user.id, ctx) });
  }
  // /todos/:id/steps/:step and /todos/:id/steps/:step/start
  if (parts[1] === 'steps' && (parts.length === 3 || (parts.length === 4 && parts[3] === 'start'))) {
    const [todoId, , stepId] = parts as [string, string, string];
    if (!ctx.store.todo(user.id, todoId)) throw new HttpError(404, 'unknown_todo', 'no such todo');
    if (parts.length === 4) {
      allow(method, ['POST']);
      await readBody(req);
      if (!ctx.assistant) throw new HttpError(404, 'unknown_step', 'no such step');
      const status = await retryStep(cardDeps(ctx), user.id, todoId, stepId);
      return sendJson(res, 200, { step: status });
    }
    allow(method, ['PATCH', 'DELETE']);
    if (method === 'DELETE') {
      if (!ctx.store.removeTodoStep(user.id, todoId, stepId)) throw new HttpError(404, 'unknown_step', 'no such step');
      ctx.todoChanged(user.id, todoId);
      res.writeHead(204).end();
      return;
    }
    const body = await readJsonObject(req);
    if (typeof body.done !== 'boolean') throw new HttpError(400, 'bad_request', '"done" must be true or false');
    const step = ctx.store.updateTodoStep(user.id, todoId, stepId, { done: body.done });
    if (!step) throw new HttpError(404, 'unknown_step', 'no such step');
    ctx.todoChanged(user.id, todoId);
    return sendJson(res, 200, { step: todoStepView(step, user.id, ctx) });
  }
  throw new HttpError(404, 'not_found', 'no such endpoint');
}

function todoWithSteps(todo: TodoRow, userId: string, ctx: ApiContext): Record<string, unknown> {
  return { ...todoView(todo), steps: ctx.store.todoSteps(userId, todo.id).map((step) => todoStepView(step, userId, ctx)) };
}

/** A Todo's step, with the live state of the task it started when the Hub knows it. */
function todoStepView(step: TodoStepRow, userId: string, ctx: ApiContext): Record<string, unknown> {
  const owned = ctx.store.node(step.node)?.owner_id === userId && ctx.registry.ownsState(step.node, userId);
  const session = step.session_id && owned ? ctx.state.session(step.node, step.session_id) : null;
  return {
    id: step.id,
    position: step.position,
    node: step.node,
    project: step.project,
    agent: step.agent,
    approach: step.approach,
    mode: step.mode,
    prompt: step.prompt,
    session_id: step.session_id,
    status: session ? session.state : null,
    node_removed: !ctx.store.node(step.node),
    start_error: step.start_error ? JSON.parse(step.start_error) : null,
    created_at: step.created_at,
    done_at: step.done_at,
  };
}

function cardDeps(ctx: ApiContext): CardDeps {
  if (!ctx.assistant) throw new AssistantUnavailableError();
  const call = ctx.call ?? (() => Promise.reject(new Error('this HQ cannot run cards of changes')));
  return {
    store: ctx.store, registry: ctx.registry, state: ctx.state, assistant: ctx.assistant, logger: ctx.logger, createWaitMs: ctx.createWaitMs, todoChanged: ctx.todoChanged,
    call, ...(ctx.watchCards ? { watch: ctx.watchCards } : {}), ...(ctx.assistantFiles ? { files: ctx.assistantFiles } : {}),
  };
}

const APPROACHES = new Set(['plan', 'direct']);
const MAX_CARD_STEPS = 10;
const MAX_STEP_PROMPT = 8000;

/**
 * Each User's Assistant window (ADR-0032). The model it runs can read and propose and
 * nothing else; Start, Confirm and Dismiss here are the Operator's own acts.
 */
async function assistantRoute(req: IncomingMessage, res: ServerResponse, url: URL, method: string, parts: string[], user: UserRow, decidedBy: string, ctx: ApiContext): Promise<void> {
  if (parts.length === 1 && parts[0] === 'key') return assistantKeyRoute(req, res, method, user, ctx);
  const host = ctx.assistant;
  if (parts.length === 0) {
    allow(method, ['GET']);
    if (!host) return sendJson(res, 200, { available: false, model: null, entries: [], more: false, cards: [], running: null, now: Date.now() });
    const before = url.searchParams.has('before') ? intParam(url, 'before', 0) : 0;
    return sendJson(res, 200, host.view(user.id, before > 0 ? { before } : {}));
  }
  if (!host) throw new AssistantUnavailableError();
  if (parts.length === 1 && parts[0] === 'messages') {
    allow(method, ['POST']);
    const submission = req.headers['idempotency-key'] === undefined ? null : submissionId(req, user.id, 'assistant.say');
    const body = await readJsonObject(req);
    const files = assistantFileIds(body.files);
    if (files && user.role !== 'user') throw new HttpError(403, 'users_only', 'the Admin sends its Secretary no files');
    if (typeof body.text !== 'string' || (!body.text.trim() && !files)) throw new HttpError(400, 'bad_request', '"text" is required');
    if (body.text.length > MAX_ASSISTANT_MESSAGE) throw new HttpError(400, 'bad_request', `"text" is limited to ${MAX_ASSISTANT_MESSAGE} characters`);
    let timeZone: string | null = null;
    if (typeof body.time_zone === 'string' && body.time_zone.length <= 64) {
      try { timeZone = new Intl.DateTimeFormat('en', { timeZone: body.time_zone }).resolvedOptions().timeZone; } catch { timeZone = null; }
    }
    let todoId: string | null = null;
    if (body.todo_id !== undefined && body.todo_id !== null) {
      if (user.role !== 'user') throw new HttpError(403, 'users_only', 'the Admin keeps no Todos');
      if (typeof body.todo_id !== 'string' || !ctx.store.todo(user.id, body.todo_id)) throw new HttpError(404, 'unknown_todo', 'no such todo');
      todoId = body.todo_id;
    }
    const said = host.say(user.id, { text: body.text.trim(), surface: 'page', submission, timeZone, todoId, ...(files ? { files } : {}) });
    return sendJson(res, 202, said);
  }
  if (parts.length === 1 && parts[0] === 'stop') {
    allow(method, ['POST']);
    await readBody(req);
    return sendJson(res, 200, { stopped: host.stop(user.id) });
  }
  if (parts.length === 1 && parts[0] === 'files') {
    // A file for the Secretary (ADR-0038): kept on HQ until a card hands it to an intern's Leader.
    allow(method, ['POST']);
    if (user.role !== 'user') throw new HttpError(403, 'users_only', 'the Admin sends its Secretary no files');
    if (!ctx.assistantFiles?.available) throw new AssistantFileError(503, 'files_unavailable', 'attachments.failed');
    const name = url.searchParams.get('name');
    if (!name || name.length > 1024) throw new HttpError(400, 'bad_request', '"name" is required');
    const saved = await ctx.assistantFiles.save(user.id, name, await readUpload(req));
    return sendJson(res, 201, { file: { id: saved.id, name: saved.name, size: saved.size, mime: saved.mime, image: saved.image === 1 } });
  }
  if (parts.length === 3 && parts[0] === 'cards' && ['start', 'confirm', 'dismiss'].includes(parts[2]!)) {
    allow(method, ['POST']);
    const cardId = parts[1]!;
    const deps = cardDeps(ctx);
    const submission = req.headers['idempotency-key'] === undefined ? null : submissionId(req, user.id, `assistant.card/${cardId}`);
    if (parts[2] === 'dismiss') {
      await readBody(req);
      dismissCard(deps, user.id, cardId);
      res.writeHead(204).end();
      return;
    }
    if (parts[2] === 'confirm') {
      const body = await readJsonObject(req);
      const secrets = cardSecrets(body.secrets);
      const answer = await confirmCard(deps, user.id, cardId, decidedBy, submission, { surface: 'page', ...(secrets ? { secrets } : {}) });
      return sendJson(res, answer.status === 'running' ? 202 : 200, answer);
    }
    if (user.role !== 'user') throw new HttpError(403, 'users_only', 'the Admin starts no task');
    const body = await readJsonObject(req);
    const title = todoTitle(body.title);
    const notes = body.notes === undefined ? '' : todoNotes(body.notes);
    const steps = cardSteps(body.steps);
    const started = await startCard(deps, user.id, cardId, { title, notes, steps }, submission);
    return sendJson(res, started.starting ? 202 : 200, started);
  }
  throw new HttpError(404, 'not_found', 'no such endpoint');
}

/**
 * An account's own Secretary key (ADR-0049): its first and last characters, a new one
 * checked with DeepSeek before it is kept, or none. It is under /assistant, which nothing
 * inside HQ reaches, the Secretary least of all; no answer carries the key itself.
 */
async function assistantKeyRoute(req: IncomingMessage, res: ServerResponse, method: string, user: UserRow, ctx: ApiContext): Promise<void> {
  const accounts = ctx.assistantAccounts;
  if (!accounts?.enabled) throw new AssistantUnavailableError();
  allow(method, ['GET', 'PUT', 'DELETE']);
  if (method === 'GET') return sendJson(res, 200, { key: accounts.keyInfo(user.id) });
  if (method === 'DELETE') {
    await readBody(req);
    if (accounts.removeKey(user.id)) ctx.logger.info('a Secretary key was removed', { user: user.username });
    ctx.assistant?.changed(user.id);
    res.writeHead(204).end();
    return;
  }
  const body = await readJsonObject(req);
  if (Object.keys(body).length !== 1 || typeof body.key !== 'string' || body.key.length > 1_000) {
    throw new HttpError(400, 'bad_request', '"key" must be a string, with no other fields');
  }
  const saved = await accounts.saveKey(user.id, body.key);
  ctx.logger.info('a Secretary key was saved', { user: user.username });
  ctx.assistant?.changed(user.id);
  return sendJson(res, 200, saved);
}

/**
 * An account's own Secretary (ADR-0049): the model it runs on and may pick, its key's
 * balance, and what it has used, as days and months fall in `tz`. Reachable from inside
 * HQ, so the Secretary can say what it costs and pick a model when asked to.
 */
async function assistantSettingsRoute(req: IncomingMessage, res: ServerResponse, url: URL, method: string, user: UserRow, ctx: ApiContext): Promise<void> {
  const accounts = ctx.assistantAccounts;
  allow(method, ['GET', 'PUT']);
  if (!accounts?.enabled) {
    if (method === 'PUT') throw new AssistantUnavailableError();
    return sendJson(res, 200, { enabled: false });
  }
  if (method === 'PUT') {
    const body = await readJsonObject(req);
    if (Object.keys(body).length !== 1 || !('model' in body) || (body.model !== null && typeof body.model !== 'string')) {
      throw new HttpError(400, 'bad_request', '"model" must be a model id or null, with no other fields');
    }
    if (!accounts.setModel(user.id, body.model)) throw new HttpError(409, 'unknown_model', 'this account\'s key may not use that model', {}, 'web.secretary.modelGone');
    ctx.logger.info('a Secretary model was picked', { user: user.username, model: body.model });
    ctx.assistant?.changed(user.id);
    return sendJson(res, 200, await assistantSettingsView(user, url, accounts, false));
  }
  return sendJson(res, 200, await assistantSettingsView(user, url, accounts, url.searchParams.get('balance') !== '0'));
}

async function assistantSettingsView(user: UserRow, url: URL, accounts: AssistantAccounts, withBalance: boolean): Promise<Record<string, unknown>> {
  let zone = 'UTC';
  const asked = url.searchParams.get('tz');
  if (asked && asked.length <= 64) {
    try { zone = new Intl.DateTimeFormat('en', { timeZone: asked }).resolvedOptions().timeZone; } catch { zone = 'UTC'; }
  }
  const key = accounts.has(user.id);
  return {
    enabled: true,
    key,
    model: accounts.models(user.id),
    balance: key && withBalance ? await accounts.balance(user.id) : { status: 'none' },
    usage: accounts.usage(user.id, zone),
  };
}

/**
 * Secret channel fields the Operator typed on a card, by the index of the change they
 * belong to (ADR-0036). They go straight to the channel's save and are never stored.
 */
function cardSecrets(value: unknown): Record<string, Record<string, string>> | undefined {
  if (value === undefined || value === null) return undefined;
  const invalid = () => new HttpError(400, 'bad_request', '"secrets" must map an action\'s index to its secret fields');
  if (!isRecord(value)) throw invalid();
  const out: Record<string, Record<string, string>> = {};
  for (const [index, fields] of Object.entries(value)) {
    if (!/^\d{1,2}$/.test(index) || !isRecord(fields)) throw invalid();
    const entries = Object.entries(fields);
    if (entries.some(([name, text]) => !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) || typeof text !== 'string' || text.length > 4096)) throw invalid();
    out[index] = Object.fromEntries(entries) as Record<string, string>;
  }
  return out;
}

/** The ids of files a message or step names, checked for shape: absent or empty for none. */
function assistantFileIds(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > 10 || !value.every((id) => typeof id === 'string' && /^f_[A-Za-z0-9_-]{6,40}$/.test(id))) {
    throw new HttpError(400, 'bad_request', '"files" must list up to 10 file ids');
  }
  return value.length ? [...new Set(value as string[])] : undefined;
}

/** The steps the Operator starts, as edited on the card. Which Modes a Node offers is the Node's to check. */
function cardSteps(value: unknown): StepInput[] {
  if (!Array.isArray(value) || value.length === 0) throw new HttpError(400, 'bad_request', '"steps" must list at least one step');
  if (value.length > MAX_CARD_STEPS) throw new HttpError(400, 'bad_request', `a card holds at most ${MAX_CARD_STEPS} steps`);
  return value.map((raw, index) => {
    if (!isRecord(raw)) throw new HttpError(400, 'bad_request', `step ${index + 1} must be an object`);
    const text = (key: string, max: number): string => {
      const v = raw[key];
      // eslint-disable-next-line no-control-regex -- Names and modes carry no control characters.
      if (typeof v !== 'string' || !v.trim() || v.length > max || (key !== 'prompt' && /[\u0000-\u001f\u007f]/.test(v))) {
        throw new HttpError(400, 'bad_request', `step ${index + 1}: "${key}" must be a non-empty string`);
      }
      return v.trim();
    };
    if (!APPROACHES.has(String(raw.approach))) throw new HttpError(400, 'bad_request', `step ${index + 1}: "approach" must be plan or direct`);
    const mode = raw.mode === undefined || raw.mode === null ? null : text('mode', 100);
    const files = assistantFileIds(raw.files);
    let options: ReturnType<typeof stepOptions>;
    try {
      options = stepOptions(raw);
    } catch (error) {
      throw new HttpError(400, 'bad_request', `step ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return {
      node: text('node', 100), project: text('project', 200), agent: text('agent', 50),
      approach: raw.approach as 'plan' | 'direct', mode, prompt: text('prompt', MAX_STEP_PROMPT),
      ...(files ? { files } : {}), ...(options ? { options } : {}),
    };
  });
}

/** What a client sees of a Todo: not whose it is, nor the key it was added with. */
function todoView({ owner_id: _owner, submission: _submission, ...todo }: TodoRow): Omit<TodoRow, 'owner_id' | 'submission'> {
  return todo;
}

/** One line: runs of white space, line breaks included, become one space. */
function todoTitle(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, 'bad_request', '"title" must be a string');
  const title = value.replace(/\s+/g, ' ').trim();
  if (!title) throw new HttpError(400, 'bad_request', '"title" must not be empty');
  if (title.length > MAX_TODO_TITLE) throw new HttpError(400, 'bad_request', `"title" is limited to ${MAX_TODO_TITLE} characters`);
  return title;
}

function todoNotes(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, 'bad_request', '"notes" must be a string');
  const notes = value.replace(/\r\n?/g, '\n').trim();
  if (notes.length > MAX_TODO_NOTES) throw new HttpError(400, 'bad_request', `"notes" is limited to ${MAX_TODO_NOTES} characters`);
  return notes;
}

/**
 * One Node's Sessions and pending Approvals. Asked of the Node when it is connected —
 * the Hub's picture is refreshed from the answer — and taken from that picture, marked
 * stale, when it is not.
 */
async function inventoryFor(
  node: string,
  ctx: ApiContext,
  includeExited = false,
): Promise<{ node: string; online: boolean; sessions: HubSession[]; approvals: HubApproval[]; error: string | null }> {
  let error: string | null = null;
  if (ctx.registry.isOnline(node)) {
    try {
      const result = await ctx.registry.query(node, 'inventory');
      ctx.state.replace(node, result);
    } catch (caught) {
      error = describeError(caught);
    }
  } else {
    error = 'offline';
  }
  return {
    node,
    online: ctx.registry.isOnline(node),
    sessions: ctx.state.sessions(node, { includeExited }),
    approvals: ctx.state.approvals(node),
    error,
  };
}

/**
 * One Node as it is: asked for its report when it is connected, else what it last
 * reported, marked stale. A Node too old to report has none.
 */
async function nodeStatus(node: string, ctx: ApiContext): Promise<Record<string, unknown>> {
  const online = ctx.registry.isOnline(node);
  let error: string | null = online ? null : 'offline';
  if (online) {
    try {
      await ctx.registry.refreshReport(node);
    } catch (caught) {
      error = describeError(caught);
    }
  }
  // Asked afresh after the wait: the Node may have been removed while it was asked.
  const info = ctx.registry.node(node);
  if (!info) throw new HttpError(404, 'unknown_node', `no Node named "${node}"`);
  return { node, ...info, stale: error !== null, error };
}

/**
 * Every Project of the User's, grouped by Repository across their Nodes, with the
 * Sessions in each (ADR-0014). Each connected Node is asked for its Projects; an
 * offline one's are what it last said.
 */
async function projectsOverview(owned: ReadonlySet<string>, ctx: ApiContext, userId: string): Promise<Record<string, unknown>> {
  const answers = await Promise.all(
    [...owned].map(async (node) => ({
      node, online: ctx.registry.isOnline(node), ...(await ctx.registry.projects(node)),
      project_remove: ctx.registry.supports(node, 'project.remove'),
    })),
  );
  // A side chat is counted with no Project: it is not a task of its own (ADR-0027).
  const sessions = ctx.state.sessions(undefined, { includeExited: true }).filter((s) => owned.has(s.node) && !isSideChat(s));
  const overview = groupProjects(answers, sessions);
  const errors = answers.filter((answer) => answer.error !== null).map(({ node, error }) => ({ node, error }));
  // Each group is one knowledge entry: its Repository, or its one Node and Project (ADR-0033).
  const known = new Map(ctx.store.knowledgeFor(userId).map((row) => [row.scope, row]));
  const groups = overview.groups.map((group) => {
    const member = group.projects[0];
    const scope = group.repository ?? (member ? knowledgeScope(member.node, member).scope : null);
    const row = scope ? known.get(scope) : undefined;
    return { ...group, knowledge: row ? knowledgeView(row) : null };
  });
  return { ...overview, groups, errors };
}

const MAX_KNOWLEDGE_TEXT = 20_000;

/** What a client sees of a knowledge entry: not whose it is, nor the task's internals beyond where it runs. */
function knowledgeView(row: KnowledgeRow): Record<string, unknown> {
  return {
    scope: row.scope, text: row.text, state: row.state, error: row.error,
    task_node: row.task_node, session_id: row.session_id, edited_at: row.edited_at, updated_at: row.updated_at,
  };
}

function authorise(req: IncomingMessage, ctx: ApiContext): SignedIn {
  // A call made inside HQ for one account (ADR-0036) is that account, re-read each time.
  const internal = internalAccount(req);
  if (internal !== undefined) {
    const user = ctx.store.user(internal);
    if (!user || user.disabled_at !== null) throw new HttpError(401, 'unauthorised', 'this account is disabled');
    return { user, tokenHash: '' };
  }
  const token = bearerToken(req.headers.authorization);
  if (!token) throw new HttpError(401, 'unauthorised', 'sign in first');
  if (tokenScope(token) === 'node') throw new HttpError(403, 'wrong_scope', 'this is a Node token; sign in instead');
  const signedIn = ctx.accounts.authenticate(token);
  if (!signedIn) throw new HttpError(401, 'unauthorised', 'this sign-in has expired or was revoked; sign in again');
  return signedIn;
}

/** The calling device's id when it named one registered to this User. */
function deviceOf(req: IncomingMessage, user: UserRow, ctx: ApiContext): string | null {
  const header = req.headers['x-boss-device'];
  const deviceId = Array.isArray(header) ? header[0] : header;
  return deviceId && ctx.store.device(deviceId)?.user_id === user.id ? deviceId : null;
}

/** What anyone may be told about an account. Never the password's hash. */
function publicUser(user: UserRow): { id: string; username: string; role: UserRow['role']; permissions: { update: boolean } } {
  return { id: user.id, username: user.username, role: user.role, permissions: { update: canUpdateHub(user) } };
}

function allow(method: string, methods: string[]): void {
  if (!methods.includes(method)) throw new HttpError(405, 'method_not_allowed', `use ${methods.join(' or ')}`);
}

function isAnswers(value: unknown): value is string[][] {
  return Array.isArray(value) && value.every((row) => Array.isArray(row) && row.every((label) => typeof label === 'string'));
}

/** `?include=exited`: list the Sessions that ended in the last day too. */
function includesExited(url: URL): boolean {
  return url.searchParams.getAll('include').some((value) => value.split(',').includes('exited'));
}

function stateParam(url: URL): SessionState | null {
  const raw = url.searchParams.get('state');
  if (raw === null || raw === '') return null;
  if (!STATES.has(raw as SessionState)) throw new HttpError(400, 'bad_request', `"state" must be one of ${[...STATES].join(', ')}`);
  return raw as SessionState;
}

function archiveParam(url: URL): SessionArchiveFilter {
  const value = url.searchParams.get('archive') ?? 'unarchived';
  if (value !== 'unarchived' && value !== 'archived' && value !== 'all') {
    throw new HttpError(400, 'bad_request', '"archive" must be unarchived, archived or all');
  }
  return value;
}

/** `level`, `limit`, `source` (comma-separated), `since`, `until` and `contains`. */
function logsQueryParam(url: URL): LogsQuery {
  const param = (name: string) => url.searchParams.get(name) ?? undefined;
  const query = logsQuery({
    level: param('level'), limit: param('limit'), sources: param('source'),
    since: param('since'), until: param('until'), contains: param('contains'),
  });
  if ('invalid' in query) throw new HttpError(400, 'bad_request', `"${query.invalid === 'sources' ? 'source' : query.invalid}" is not valid`);
  return query;
}

function intParam(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new HttpError(400, 'bad_request', `"${name}" must be a non-negative integer`);
  return value;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, 'too_large', `bodies are limited to ${MAX_BODY_BYTES} bytes`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'too_large', `bodies are limited to ${MAX_BODY_BYTES} bytes`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readBody(req);
  if (text.trim() === '') return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'bad_request', 'the body is not valid JSON');
  }
  if (!isRecord(value)) throw new HttpError(400, 'bad_request', 'the body must be a JSON object');
  return value;
}

/** The package itself, as it was when offered: a newer one replacing it on disk leaves an open download as it was. */
async function sendPackage(req: IncomingMessage, res: ServerResponse, android: AndroidPackage): Promise<void> {
  const file = await open(android.path).catch(() => null);
  if (!file) throw new HttpError(404, 'not_found', 'HQ offers no Android app');
  res.writeHead(200, {
    'Content-Type': 'application/vnd.android.package-archive',
    'Content-Length': android.size,
    'Content-Disposition': `attachment; filename="boss-${android.name}.apk"`,
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') {
    await file.close();
    res.end();
    return;
  }
  // A phone that goes away mid-download is no error of HQ's.
  await pipeline(file.createReadStream(), res).catch(() => res.destroy());
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  sendText(res.req, res, status, JSON.stringify(body), { 'Content-Type': 'application/json; charset=utf-8' });
}

export function sendError(res: ServerResponse, status: number, code: string, message: string, extra: Record<string, unknown> = {}): void {
  sendJson(res, status, { error: { code, message }, ...extra });
}

function submissionId(req: IncomingMessage, node: string, operation: string): string {
  const key = req.headers['idempotency-key'];
  if (key === undefined) return randomUUID();
  if (typeof key !== 'string' || !key.trim() || key.length > 200 || /[^\x21-\x7e]/.test(key)) throw new HttpError(400, 'bad_request', '', {}, 'recovery.invalidSubmission');
  return createHash('sha256').update(node + '\0' + operation + '\0' + key).digest('hex');
}

function requireSkillsFeature(node: string, ctx: ApiContext): void {
  if (!ctx.registry.isOnline(node)) throw new NodeOfflineError(node);
  if (!ctx.registry.supports(node, 'agent.skills')) throw unsupported(node, ctx, 'skills_unsupported', 'Update this Node to select skills', 'skills.unsupported');
}
function requestSkill(value: unknown, node: string, ctx: ApiContext): SkillSelection | undefined {
  if (value === undefined) return undefined;
  if (!validSkillSelection(value)) throw new HttpError(400, 'bad_request', 'Invalid skill selection', {}, 'skills.changed');
  requireSkillsFeature(node, ctx);
  return { id: value.id };
}
