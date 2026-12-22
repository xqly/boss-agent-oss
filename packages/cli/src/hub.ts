import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  AndroidApp,
  DEFAULT_HUB_PORT,
  HubConfigError,
  HubServer,
  HubStore,
  NODE_NAME,
  createUser,
  defaultHubConfigPath,
  generateToken,
  hashToken,
  hubHome,
  isNodeName,
  loadHubServerConfig,
  parseHubServerConfig,
  resetPassword,
  splitHostPort,
} from '@boss/hub';
import type { HubServerConfig, NodeRow, UserRole, UserRow } from '@boss/hub';
import { createLogger, createServiceLog, describeError, serviceLogDirectory } from '@boss/protocol';
import { announceService } from './service-logs.js';
import type { LogLevel } from '@boss/protocol';
import { buildInfo } from './build-info.js';
import { BOSS_VERSION } from './version.js';
import { HubChannelSetup } from './channel-setup.js';
import { HubUpdater } from './hub-update.js';

/**
 * `boss hq …`: set up and run a Hub (ADR-0008), and manage its Users and their
 * Nodes (ADR-0012).
 *
 * These work on the store directly rather than through the running Hub, so they need
 * no sign-in and work with the Hub stopped: whoever can run them on the Hub's machine
 * owns the Hub anyway. SQLite's WAL is what makes that safe while it is running; the
 * Hub notices a removed or rotated Node, or a reset password, at its next sweep.
 */

export interface HubInitOptions {
  configPath?: string;
  /** `host:port`. */
  listen?: string;
  /** Allow a non-loopback `listen` without TLS, for a private network or a TLS proxy. */
  insecure?: boolean;
  force?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface HubInitResult {
  configPath: string;
  created: boolean;
  /**
   * The Admin account made because the Hub had none, and its password, shown this
   * once. Null when there was an Admin already.
   */
  admin: { username: string; password: string } | null;
  /** Where the page is, as far as this machine can tell. */
  url: string;
}

/** The Admin `hub init` creates. */
export const FIRST_ADMIN = 'admin';

export async function runHubInit(options: HubInitOptions = {}): Promise<HubInitResult> {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? defaultHubConfigPath(env);

  let listen = `127.0.0.1:${DEFAULT_HUB_PORT}`;
  if (options.listen !== undefined) {
    const parsed = splitHostPort(options.listen);
    if (!parsed) throw new HubConfigError(`--listen "${options.listen}" is not host:port`);
    listen = options.listen;
  }
  const raw: Record<string, unknown> = {
    listen,
    tls: null,
    ...(options.insecure ? { insecure: true } : {}),
    logLevel: 'info',
    // Origins other than the Hub's own that may open the stream, such as the name a
    // reverse proxy serves it under.
    allowedOrigins: [],
    connectors: [],
  };
  // Refuse a config the Hub would refuse, before writing anything.
  const config = parseHubServerConfig(raw, { configPath, env });

  if (existsSync(configPath) && !options.force) {
    // Still make sure there is an Admin: a Hub from before Users has a config and none.
    const existing = loadHubServerConfig(configPath, env);
    return { configPath, created: false, admin: await ensureAdmin(existing), url: pageUrl(existing) };
  }

  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  writeFileSync(configPath, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  // Rewriting the config leaves the accounts alone: nobody is signed out.
  return { configPath, created: true, admin: await ensureAdmin(config), url: pageUrl(config) };
}

async function ensureAdmin(config: HubServerConfig): Promise<{ username: string; password: string } | null> {
  return withStore(config, async (store) => {
    if (store.hasAdmin()) return null;
    if (store.userByName(FIRST_ADMIN)) {
      throw new HubConfigError(`there is no Admin, and a User is already named "${FIRST_ADMIN}"; make one with: boss hq add-user <name> --admin`);
    }
    const { password } = await createUser(store, { username: FIRST_ADMIN, role: 'admin' });
    return { username: FIRST_ADMIN, password: password! };
  });
}

export interface HubStartOptions {
  configPath?: string;
  logLevel?: LogLevel;
  json?: boolean;
}

export async function runHubStart(options: HubStartOptions = {}): Promise<void> {
  const config = loadHubServerConfig(options.configPath);
  // Beside the database, so a Hub given its own paths keeps its logs with them.
  const logDirectory = serviceLogDirectory(dirname(config.databasePath));
  const logger = createLogger({
    level: options.logLevel ?? config.logLevel,
    ...(options.json === undefined ? {} : { json: options.json }),
    component: 'hq',
    sink: createServiceLog(logDirectory, 'hub').write,
  });
  announceService(logger, 'Hub', options.logLevel ?? config.logLevel);
  // The single-Operator Hub's token (ADR-0008) opens nothing now; it is only clutter.
  const legacyToken = join(hubHome(), 'hub-operator.token');
  if (existsSync(legacyToken)) logger.warn('the old Operator token file is no longer used; delete it', { path: legacyToken });
  const store = new HubStore(config.databasePath);
  const channels = new HubChannelSetup(config, { store, logger, server: () => server });
  // Beside the database, as the logs are. A Node download from this Hub holds an update back.
  const selfUpdate = new HubUpdater({
    stateDir: join(dirname(config.databasePath), 'updates', 'hub'),
    build: buildInfo,
    logger,
    nodeUpdating: () => store.activeNodeUpdates().length > 0,
    localNode: (tokenHash, source) => server.registry.localDeployment(tokenHash, source),
  });
  // Beside the database too: the release of the Android app HQ offers its phones (ADR-0048).
  const android = new AndroidApp({ dir: join(dirname(config.databasePath), 'android'), build: buildInfo, logger });
  const server: HubServer = new HubServer({
    config, store, logger, version: BOSS_VERSION, build: buildInfo, channels, logDirectory, selfUpdate, android,
    assistantFilesDir: join(dirname(config.databasePath), 'assistant-files'),
    // And each account's own Secretary key (ADR-0049), one file each.
    assistantKeysDir: join(dirname(config.databasePath), 'assistant-keys'),
  });
  const stop = async () => {
    try {
      // Disconnect Nodes while their fleet links are still listening. Anything
      // produced after this belongs in the Node's outbox for the next Hub run.
      await server.stop();
    } finally {
      await channels.stop();
    }
  };
  try {
    // Keep account setup reachable while platform checks run. Each fleet link
    // recovers pending requests from the authoritative snapshot when it starts.
    void channels.start().catch(() => logger.warn('channel setup needs attention'));
    await server.start();
  } catch (error) {
    await stop().catch(() => {});
    store.close();
    throw error;
  }
  // Listening now: a restart this Hub's own update asked for is answered.
  void selfUpdate.startup().catch((error: unknown) => logger.warn('the Hub update state could not be read', { error: describeError(error) }));
  if (!store.hasAdmin()) logger.warn('there is no Admin to create accounts; run "boss hq init" or "boss hq add-user <name> --admin"');
  else if (store.listNodes().length === 0) logger.warn('no Nodes are enrolled yet; Users add theirs from the page');

  await new Promise<void>((resolve) => {
    let stopping = false;
    const shutdown = (signal: string) => {
      if (stopping) return;
      stopping = true;
      logger.info('shutting down', { signal });
      void stop()
        .catch((error: unknown) => logger.error('shutdown was not clean', { error: describeError(error) }))
        .finally(() => {
          store.close();
          resolve();
        });
    };
    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));
  });
}

export interface AddNodeOptions {
  configPath?: string;
  name: string;
  /** The User whose Node it is. Needed to add one; ignored on --rotate. */
  user?: string;
  /** Replace an enrolled Node's token, cutting off whatever holds the old one. */
  rotate?: boolean;
  /** The URL the Node should dial, when this machine cannot tell (a proxy, a public name). */
  url?: string;
  env?: NodeJS.ProcessEnv;
}

export interface AddNodeResult {
  node: string;
  /** Shown once. Only its hash is kept. */
  token: string;
  rotated: boolean;
  /** The `hub` section for the Node's config. */
  snippet: string;
  /** Where that snippet expects the token, on the Node. */
  tokenPath: string;
}

export function runAddNode(options: AddNodeOptions): AddNodeResult {
  const env = options.env ?? process.env;
  if (!isNodeName(options.name)) {
    throw new HubConfigError(`"${options.name}" is not a Node name: it must match ${NODE_NAME.source}`);
  }
  const config = loadHubServerConfig(options.configPath, env);
  const token = generateToken('node');
  const store = new HubStore(config.databasePath);
  try {
    if (options.rotate) {
      if (!store.rotateNodeToken(options.name, hashToken(token))) {
        throw new HubConfigError(`no Node named "${options.name}" is enrolled; drop --rotate to add it`);
      }
    } else {
      if (!options.user) throw new HubConfigError('every Node is some User\'s: name them with --user <username>');
      const owner = store.userByName(options.user);
      if (!owner) throw new HubConfigError(`no User named "${options.user}"; add them with: boss hq add-user ${options.user}`);
      store.addNode(options.name, owner.id, hashToken(token));
    }
  } finally {
    store.close();
  }
  // Beside the Leader's config in `~/.boss`, which resolves a relative path against its own directory.
  const tokenPath = 'hub-node.token';
  const url = options.url ?? nodeUrl(config);
  return {
    node: options.name,
    token,
    rotated: options.rotate === true,
    snippet: JSON.stringify({ hub: { url, tokenPath } }, null, 2),
    tokenPath,
  };
}

export function runRemoveNode(options: { configPath?: string; name: string; env?: NodeJS.ProcessEnv }): boolean {
  const config = loadHubServerConfig(options.configPath, options.env);
  const store = new HubStore(config.databasePath);
  try {
    return store.removeNode(options.name);
  } finally {
    store.close();
  }
}

/** A Node as `hub nodes` lists it: its owner by name. */
export type ListedNode = Omit<NodeRow, 'token_hash' | 'owner_id'> & { owner: string };

export function runListNodes(options: { configPath?: string; env?: NodeJS.ProcessEnv } = {}): ListedNode[] {
  const config = loadHubServerConfig(options.configPath, options.env);
  const store = new HubStore(config.databasePath);
  try {
    const names = new Map(store.listUsers().map((user) => [user.id, user.username]));
    return store.listNodes().map(({ token_hash: _hash, owner_id, ...row }) => ({ ...row, owner: names.get(owner_id) ?? owner_id }));
  } finally {
    store.close();
  }
}

export function formatNodes(rows: ListedNode[], now = Date.now()): string {
  if (rows.length === 0) return 'No Leaders are enrolled. Users add theirs from the page, or: boss hq add-leader <name> --user <username>';
  const width = Math.max(4, ...rows.map((row) => row.name.length));
  const ownerWidth = Math.max(5, ...rows.map((row) => row.owner.length));
  return [
    `${'NODE'.padEnd(width)}  ${'OWNER'.padEnd(ownerWidth)}  LAST SEEN`,
    ...rows.map(
      (row) =>
        `${row.name.padEnd(width)}  ${row.owner.padEnd(ownerWidth)}  ${row.last_seen_at === null ? 'never' : `${ago(now - row.last_seen_at)} ago`}`,
    ),
  ].join('\n');
}

/* ── users ─────────────────────────────────────────────────────────────── */

export interface AddUserOptions {
  configPath?: string;
  username: string;
  role?: UserRole;
  env?: NodeJS.ProcessEnv;
}

/** Adds a User with a generated password, returned this once. */
export async function runAddUser(options: AddUserOptions): Promise<{ user: UserRow; password: string }> {
  const config = loadHubServerConfig(options.configPath, options.env);
  return withStore(config, async (store) => {
    const { user, password } = await createUser(store, { username: options.username, role: options.role ?? 'user' });
    return { user, password: password! };
  });
}

/**
 * Gives any account, the Admin's included, a new generated password and ends its
 * sign-ins. The way back in for an Admin who has forgotten theirs.
 */
export async function runResetPassword(options: { configPath?: string; username: string; env?: NodeJS.ProcessEnv }): Promise<string> {
  const config = loadHubServerConfig(options.configPath, options.env);
  return withStore(config, async (store) => {
    const user = store.userByName(options.username);
    if (!user) throw new HubConfigError(`no User named "${options.username}"`);
    return resetPassword(store, user.id);
  });
}

/** An account as `hub users` lists it. Never its password's hash. */
export interface ListedUser {
  username: string;
  role: UserRole;
  disabled: boolean;
  nodes: number;
  created_at: number;
  last_signin_at: number | null;
}

export function runListUsers(options: { configPath?: string; env?: NodeJS.ProcessEnv } = {}): ListedUser[] {
  const config = loadHubServerConfig(options.configPath, options.env);
  const store = new HubStore(config.databasePath);
  try {
    return store.listUsers().map((user) => ({
      username: user.username,
      role: user.role,
      disabled: user.disabled_at !== null,
      nodes: store.listNodes(user.id).length,
      created_at: user.created_at,
      last_signin_at: user.last_signin_at,
    }));
  } finally {
    store.close();
  }
}

export function formatUsers(rows: ListedUser[], now = Date.now()): string {
  if (rows.length === 0) return 'There are no accounts. Make the Admin with: boss hq init';
  const width = Math.max(4, ...rows.map((row) => row.username.length));
  return [
    `${'USER'.padEnd(width)}  ROLE   NODES  LAST SIGN-IN`,
    ...rows.map((row) => {
      const role = (row.disabled ? 'off' : row.role).padEnd(5);
      const seen = row.last_signin_at === null ? 'never' : `${ago(now - row.last_signin_at)} ago`;
      return `${row.username.padEnd(width)}  ${role}  ${String(row.nodes).padStart(5)}  ${seen}`;
    }),
  ].join('\n');
}

async function withStore<T>(config: HubServerConfig, use: (store: HubStore) => Promise<T>): Promise<T> {
  const store = new HubStore(config.databasePath);
  try {
    return await use(store);
  } finally {
    store.close();
  }
}

function ago(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86_400)}d`;
}

/** A wildcard bind is not an address anyone can dial; say so rather than print one. */
function shownHost(config: HubServerConfig): string {
  const { host } = config.listen;
  if (host === '0.0.0.0' || host === '::' || host === '') return '<this-machine>';
  return host.includes(':') ? `[${host}]` : host;
}

function pageUrl(config: HubServerConfig): string {
  return `${config.tls ? 'https' : 'http'}://${shownHost(config)}:${config.listen.port}/`;
}

/**
 * Right for a Node on this machine. A Node elsewhere reaching a loopback Hub through a
 * tunnel or proxy needs `--url`, because only whoever set it up knows that address.
 */
function nodeUrl(config: HubServerConfig): string {
  return `${config.tls ? 'wss' : 'ws'}://${shownHost(config)}:${config.listen.port}`;
}

