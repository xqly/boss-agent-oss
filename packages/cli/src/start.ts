import { readClaudeSkills } from '@boss/agent-claude';
import { readCodexSkills } from '@boss/agent-codex';
import { dirname, join } from 'node:path';
import {
  createLogger,
  withSessionDebugIds,
  SessionDebugIndex,
  createServiceLog,
  readServiceLog,
  serviceLogDirectory,
  event,
  describeError,
  isShellCommand,
  OWNER_SENTINEL,
  type Logger,
  type LogLevel,
  type ShellCommand,
  type UpstreamSideLink,
  type DaemonSideLink,
} from '@boss/protocol';
import { EventLog, UpstreamStore, RuntimeClient, RuntimeServer, UpdateMaintenance, acquireRuntimeLease, runtimeSocketPath, Daemon, KNOWN_AGENT_KINDS, agentBinFor, agentKindFor, loadConfig, type DaemonConfig, type RuntimeHandoff, type SessionModeResolver } from '@boss/daemon';
import type { AgentAdapterFactory, AgentOptions, AgentOptionsReader, AgentSkills, AgentSkillsReader, BuildInfo } from '@boss/protocol';
import {
  CLAUDE_HOOK_PARK_CAP_MS,
  CLAUDE_MANAGED_DEFAULT_MODE,
  CLAUDE_MODES,
  ClaudePersistentTerminals,
  ClaudeSessionRegistry,
  terminalRoot,
  createClaudeAdapterFactory,
  readClaudeOptions,
  resolveClaudeManagedMode,
  readClaudeTranscriptInterrupted,
  readClaudeTranscriptModel,
  readClaudeTranscriptTail,
  readClaudeTranscriptTitle,
} from '@boss/agent-claude';
import { CODEX_MODES, CODEX_WORK_MODES, CodexTerminalRequests, createCodexAdapterFactory, createCodexSessionTitleReader, readCodexOptions } from '@boss/agent-codex';
import { CommandRunner } from './command-runner.js';
import { HubClient, NODE_FEATURES, parseHubLinkConfig } from '@boss/hub';
import { translator } from '@boss/i18n';
import { buildHookCommand } from './hook-command.js';
import { ShellHost } from './shell-host.js';
import { ensureContainment } from './containment.js';
import { ensureTerminalHost } from './terminal-service.js';
import { NodeUpdater } from './node-update.js';
import { buildInfo } from './build-info.js';
import { announceService } from './service-logs.js';
import { BOSS_VERSION } from './version.js';
import { AgentManager } from './agent-manager.js';
import { integrateAgent } from './agent-integrate.js';
import { prepareConnector } from './connectors.js';
import { inspectExecution } from './recovery.js';
import { createNativeHistoryReader } from './native-history.js';
import { createNativePullRequestReader } from './native-pull-requests.js';
import { createPullRequestLookup } from './pull-request-state.js';
import { activateRuntimeRelease, pendingRuntimeRelease, pinnedRelease, pruneRuntimeReleases, runtimeGenerationEntry } from './runtime-release.js';
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * The half of an upstream the composer needs: a lifecycle. `diagnose()` is doctor's
 * concern, not start's, and Telegram's predates the shared `ConnectorDiagnosis`
 * shape — so this deliberately asks for less than the full `Connector` interface.
 * The HubClient is one of these too, without being a Connector.
 */
interface RunningUpstream {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** A bound Node uses its Hub exclusively; an unbound Node uses its own Connector. */
interface Upstreams {
  connector: RunningUpstream | null;
  hub: RunningUpstream | null;
}

export interface StartOptions {
  configPath?: string;
  logLevel?: LogLevel;
  json?: boolean;
}

/** What a Runtime of this build offers. One running from a release adds `runtime.pinned`. */
export const RUNTIME_FEATURES: readonly string[] = [...NODE_FEATURES, 'durable.execution', 'session.recovery', 'session.input'];

/**
 * The Runtime's features this gateway can carry to its Hub, and those it cannot.
 *
 * The gateway passes on only the commands and events its own build knows, and
 * the Runtime behind it can be on a newer build: an update that fails after the
 * Runtime has switched release leaves the gateway unrestarted. Told of a feature
 * that only the Runtime knows, the Hub asks for it and waits for an answer the
 * gateway has dropped. Naming what both builds know has the Hub say at once that
 * the Node needs updating.
 */
export function relayedFeatures(offered: readonly string[]): { relayed: string[]; withheld: string[] } {
  const known = new Set<string>([...RUNTIME_FEATURES, 'runtime.pinned']);
  return {
    relayed: offered.filter((feature) => known.has(feature)),
    withheld: offered.filter((feature) => !known.has(feature)),
  };
}

/** Live adoption is not a database migration; incompatible stores need a cold restart. */
export const runtimeGenerationSchemaV1 = EventLog.currentSchema;

interface GenerationContext {
  lease: ReturnType<typeof acquireRuntimeLease>;
  databasePath: string;
  signal: AbortSignal;
  tried: Set<string>;
  incoming?: RuntimeHandoff;
  expected: string | null;
  restoreConfig?: DaemonConfig;
  publish: () => void;
}
interface NextGeneration {
  release: string;
  run: typeof runRuntimeGenerationV1;
  handoff: RuntimeHandoff;
  oldConfig: DaemonConfig;
}

export async function runRuntime(options: StartOptions = {}): Promise<void> {
  const config = loadConfig(options.configPath);
  const lease = acquireRuntimeLease(runtimeSocketPath(config.socketPath));
  const stopping = new AbortController();
  const stop = () => stopping.abort();
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
  const tried = new Set<string>();
  let run = runRuntimeGenerationV1;
  let expected = pinnedRelease(config, realpathSync(fileURLToPath(new URL('./main.js', import.meta.url))));
  let previous: { run: typeof run; release: string | null; config: DaemonConfig } | null = null;
  let restoreConfig: DaemonConfig | undefined;
  let incoming: RuntimeHandoff | undefined;
  try {
    for (;;) {
      try {
        const next = await run(options, { lease, databasePath: config.databasePath, expected, incoming, restoreConfig, signal: stopping.signal, tried, publish: () => {
          previous = null;
          incoming = undefined;
          restoreConfig = undefined;
        } });
        if (!next) return;
        previous = { run, release: expected, config: next.oldConfig };
        run = next.run; expected = next.release; incoming = next.handoff;
      } catch (error) {
        // No incoming adapter has been consumed. Reopen the old generation, with
        // the same buffered native events, instead of exiting and killing its children.
        if (!previous || !incoming) throw error;
        console.error('Runtime could not take over resident sessions; restoring the previous release:', describeError(error));
        run = previous.run; expected = previous.release; restoreConfig = previous.config; previous = null;
      }
    }
  } finally {
    process.off('SIGTERM', stop); process.off('SIGINT', stop);
    lease.close();
  }
}

/** An in-process ABI. Incompatible releases must wait for a normal idle restart. */
export async function runRuntimeGenerationV1(options: StartOptions, context: GenerationContext): Promise<NextGeneration | null> {
  const config = context.restoreConfig ?? loadConfig(options.configPath);
  if (runtimeSocketPath(config.socketPath) !== context.lease.path || config.databasePath !== context.databasePath) throw new Error('Runtime configuration moved');
  const runningEntry = realpathSync(fileURLToPath(new URL('./main.js', import.meta.url)));
  const running = pinnedRelease(config, runningEntry);
  if (running !== context.expected) throw new Error('Runtime generation does not belong to the expected release');
  const baseLogger = createLogger({
    level: options.logLevel ?? config.logLevel, json: options.json, component: 'runtime',
    sink: createServiceLog(serviceLogDirectory(config.home), 'runtime').write,
  });
  announceService(baseLogger, 'Runtime', options.logLevel ?? config.logLevel);
  requireSupported(config);
  const log = new EventLog(config.databasePath);
  const logger = withSessionDebugIds(baseLogger, (id) => log.getSessionDebugId(id));
  const server = new RuntimeServer({ path: runtimeSocketPath(config.socketPath), processLease: context.lease, store: log.execution, logger, build: buildInfo, features: [...RUNTIME_FEATURES] });
  let daemon: Daemon | null = null;
  const pinned = running !== null;
  let draining = false;
  let prepared: { id: string; run: typeof runRuntimeGenerationV1 } | undefined;
  const updateMaintenance = new UpdateMaintenance(log.execution, () => !daemon || daemon.updateBusy() || server.executing || log.execution.pendingCommands().length > 0);
  server.isDraining = () => draining || updateMaintenance.active;
  server.maintenance = (action, id) => updateMaintenance.request(action, id);
  try {
    await server.start();
    // Until a staged release is tried, a live switch is assumed possible; one found
    // incompatible, or past the limit, waits for idle like any other.
    const liveSwitch = () => {
      const release = pendingRuntimeRelease(config);
      return !!release && pinned && !updateMaintenance.active
        && (prepared?.id === release || !context.tried.has(release) && context.tried.size < 8);
    };
    daemon = buildExecutionDaemon(config, server, logger, log, updateMaintenance, liveSwitch, context.incoming);
    if (pinned) server.features.push('runtime.pinned');
    await daemon.start();
    // The build the handed-over agents ran on, before this generation records its own.
    const predecessor = context.incoming ? parseBuild(log.execution.get('runtime_build')) : null;
    const ranBefore = log.execution.get('runtime_release');
    log.execution.set('runtime_pinned', String(pinned));
    // `boss desk stage` waits for the release it staged to appear here.
    log.execution.set('runtime_release', running ?? '');
    log.execution.set('runtime_build', JSON.stringify(buildInfo));
    log.execution.set('runtime_features', JSON.stringify(server.features));
    log.execution.set('runtime_features_build', JSON.stringify(buildInfo));
    const transferred = !!context.incoming;
    if (transferred) {
      daemon.adoptRuntimeHandoff(predecessor);
      context.incoming = undefined;
    }
    context.publish();
    let needsActivation = transferred && !context.restoreConfig && running !== null;
    let activationError = false;
    const persistActivation = () => {
      if (!needsActivation) return true;
      try {
        // A failed adoption must leave current pointing at the sender. An I/O
        // failure *after* adoption must not terminate the transferred processes.
        activateRuntimeRelease(config, running!);
        needsActivation = false;
        return true;
      } catch (error) {
        if (!activationError) logger.error('Could not persist running Runtime release; will retry', { release: running, error: describeError(error) });
        activationError = true;
        return false;
      }
    };
    persistActivation();
    server.activate();
    // Never at a live switch: the agents handed over still call the hook of the release that started them.
    if (running && !transferred) {
      void pruneRuntimeReleases(config, running, ranBefore).then(
        (deleted) => { if (deleted.length) logger.info('deleted old Desk releases', { releases: deleted }); },
        (error) => logger.warn('could not delete old Desk releases', { error: describeError(error) }),
      );
    }
    await server.replayCommands().catch((error) => {
      if (!transferred) throw error;
      logger.error('Could not replay pending Runtime commands after handoff', { error: describeError(error) });
    });
    const owner = daemon;
    return await new Promise<NextGeneration | null>((resolve) => {
      let finished = false, loading = false;
      const stop = (next: NextGeneration | null) => {
        finished = true;
        clearInterval(timer);
        context.signal.removeEventListener('abort', abort);
        resolve(next);
      };
      const abort = () => stop(null);
      const tick = async () => {
        if (finished || loading || !pinned || !persistActivation() || server.executing || log.execution.pendingCommands().length) return;
        const release = pendingRuntimeRelease(config);
        if (release === running) return;
        if (!owner.updateBusy() && !log.execution.pending().length) {
          // ESM cannot unload a generation. Once the last resident finishes, a
          // fully idle supervisor can restart on current and release its old code.
          if (!release && (!context.tried.size || updateMaintenance.active)) return;
          if (release) activateRuntimeRelease(config, release);
          draining = true; stop(null); return;
        }
        if (!release || updateMaintenance.active || !owner.canTakeRuntimeHandoff()) return;
        if (prepared?.id !== release) {
          if (context.tried.has(release) || context.tried.size >= 8) return;
          context.tried.add(release);
          loading = true;
          try {
            const target = await import(pathToFileURL(runtimeGenerationEntry(config, release)).href);
            if (typeof target.runRuntimeGenerationV1 !== 'function' || target.runtimeGenerationSchemaV1 !== log.schemaVersion) {
              logger.warn('Runtime release requires an idle restart', { release }); return;
            }
            prepared = { id: release, run: target.runRuntimeGenerationV1 };
          } catch (error) {
            logger.warn('Could not load Runtime generation', { release, error: describeError(error) }); return;
          } finally { loading = false; }
        }
        // Import yielded: a command, a signal, a reservation or another target
        // may have arrived. Validate and close admission in one synchronous turn.
        if (finished || pendingRuntimeRelease(config) !== release || updateMaintenance.active || server.executing || log.execution.pendingCommands().length) return;
        draining = true;
        const handoff = owner.takeRuntimeHandoff();
        if (!handoff) { draining = false; return; }
        stop({ release, run: prepared.run, handoff, oldConfig: config });
      };
      const timer = setInterval(() => { void tick().catch((error) => logger.warn('Runtime update check failed', { error: describeError(error) })); }, 2000);
      timer.unref();
      if (context.signal.aborted) abort();
      else context.signal.addEventListener('abort', abort, { once: true });
    });
  } finally {
    await server.stop();
    if (daemon) await daemon.stop(); else log.close();
  }
}

function parseBuild(text: string | null | undefined): BuildInfo | null {
  try {
    const value = JSON.parse(text ?? 'null') as BuildInfo | null;
    return value && typeof value.commit === 'string' && typeof value.dirty === 'boolean' ? { commit: value.commit, dirty: value.dirty } : null;
  } catch { return null; }
}

function buildExecutionDaemon(config: DaemonConfig, link: DaemonSideLink, logger: Logger, log: EventLog, maintenance: UpdateMaintenance, liveSwitch: () => boolean, runtimeHandoff?: RuntimeHandoff): Daemon {
  const readCodexTitle = createCodexSessionTitleReader(undefined, (error) => {
    logger.debug('could not read native session names', { error: describeError(error) });
  });
  // The Leader's agents as its Boss keeps them from HQ (ADR-0050); every agent this Desk
  // starts is found, and run with its variables, through it.
  let daemon: Daemon | null = null;
  const agents = new AgentManager({
    config, logger: logger.child({ component: 'agents' }), store: log.keyValueStore('agents'),
    integrate: async (kind, path) => { await integrateAgent(kind, path, { config, logger }); },
    stopInterns: async (kind) => { await daemon?.stopAgentsOf(kind); },
    kindBusy: (kind) => daemon?.agentAtWork(kind) ?? false,
  });
  config.agent.resolveAuto = () => agents.defaultKind();
  agents.start();
  const readAgentOptions = buildAgentOptionsReader(config, agents);
  daemon = new Daemon({
    runtimeHandoff,
    isUpdating: () => maintenance.active, onUpdateWork: () => maintenance.cancel(),
    log, durable: true, onCommandRejected: (command, error) => { if (link instanceof RuntimeServer) link.reject(command, error); }, inspectRecovery: inspectExecution, runtimeUpdatePending: () => pendingRuntimeRelease(config) !== null, runtimeLiveSwitch: liveSwitch, build: buildInfo,
    config,
    logger,
    createAdapter: buildAdapterFactory(config, agents),
    link,
    hookCommand: buildHookCommand({ socketPath: config.socketPath, auditPath: config.auditLogPath, owner: OWNER_SENTINEL }),
    // These are facts about the agents, so they arrive the same way the hook command
    // does: from the composer, which is the only thing here that knows which agent
    // this is.
    modes: AGENT_MODES,
    modeDefaults: AGENT_MODE_DEFAULTS,
    resolveSessionMode: buildSessionModeResolver(readAgentOptions),
    workModes: { codex: CODEX_WORK_MODES },
    readAgentOptions,
    readAgentSkills: buildAgentSkillsReader(config, agents),
    hookParkCapMs: CLAUDE_HOOK_PARK_CAP_MS,
    readTranscriptTail: readClaudeTranscriptTail,
    readTranscriptTitle: readClaudeTranscriptTitle,
    readSessionTitle: ({ agent, agentSessionId, transcriptPath }) => agent === 'codex'
      ? readCodexTitle(agentSessionId)
      : transcriptPath ? readClaudeTranscriptTitle(transcriptPath) : Promise.resolve(null),
    readSessionHistory: createNativeHistoryReader(),
    // The pull requests a task names, and their state from this Node's own gh login (ADR-0030).
    readSessionPullRequests: createNativePullRequestReader(),
    lookupPullRequests: createPullRequestLookup(),
    readTranscriptModel: readClaudeTranscriptModel,
    readTranscriptInterrupted: readClaudeTranscriptInterrupted,
    terminalRequestObservers: [
      new ClaudePersistentTerminals(terminalRoot(config.socketPath), (error) => logger.warn('persistent terminal observation failed', { error: String(error) })),
      // Messages to a terminal Codex thread go through its shared server, journaled
      // here so a restart never sends one twice (ADR-0025).
      new CodexTerminalRequests({ get bin() { return agents.binFor('codex'); }, logger, journal: log.keyValueStore('codex_deliveries') }),
    ],
    // Claude Code's own register of open conversations: the Runtime takes over a
    // terminal one only once nothing else has it open (ADR-0025).
    nativeSessionHolders: [new ClaudeSessionRegistry()],
    version: BOSS_VERSION,
    describeAgents: () => agents.describe(),
    agents,
    agentProblem: (kind) => agents.problem(kind),
  });
  return daemon;
}

export async function runStart(options: StartOptions = {}): Promise<void> {
  const config = loadConfig(options.configPath);
  const logDirectory = serviceLogDirectory(config.home);
  const debugIds = new SessionDebugIndex();
  const logger = withSessionDebugIds(createLogger({
    level: options.logLevel ?? config.logLevel, json: options.json, component: 'leader',
    sink: createServiceLog(logDirectory, 'node').write,
  }), (id) => debugIds.get(id));
  announceService(logger, 'Node', options.logLevel ?? config.logLevel);
  // This process owns only an attachment. Its service manager may restart it freely.
  let hub: HubClient | null = null;
  const runtime = new RuntimeClient({ path: runtimeSocketPath(config.socketPath), logger, debugIds, manualReplay: true, localAcknowledgements: !config.hub,
    onConnection: (connected) => { if (hub) hub.resync(); else if (connected && upstreams?.connector) runtime.replay(null); } });
  let store: UpstreamStore | null = null;
  let updater: NodeUpdater | null = null;
  let upstreams: Upstreams | null = null;
  let shells: ShellHost | null = null;
  const stopping = new AbortController();
  try {
    try { await runtime.start(); }
    catch (error) {
      logger.warn('could not attach to execution Runtime', { error: String(error) });
      const text = translator(config.language);
      throw new Error(text.t('recovery.unavailable') + '. ' + text.t('recovery.startExecutionStep'), { cause: error });
    }
    store = new UpstreamStore(config.databasePath);
    if (config.hub && config.configPath) {
      const binding = parseHubLinkConfig(config.hub, { logger, baseDir: dirname(config.configPath) });
      if (binding.tokenPath && runtime.features.includes('runtime.pinned')) updater = new NodeUpdater({ config, busy: () => false,
        publish: (progress) => runtime.deliver(event({ type: 'node.update.status', ...progress })) });
    }
    // Shells are the Hub page's, and live in the terminal host whatever this process does.
    if (config.hub) shells = new ShellHost({
      root: terminalRoot(config.socketPath), enabled: config.shells, logger,
      emit: (e) => { if (hub?.connected) runtime.deliver(e); },
      bufferedAmount: () => hub?.bufferedAmount ?? 0,
      // Read afresh each time: the Desk saves a command the Boss sets for an agent (ADR-0050).
      loginCommand: (kind) => {
        try { return new AgentManager({ config: loadConfig(config.configPath ?? undefined), logger }).loginCommand(kind); } catch { return null; }
      },
    });
    // Commands a confirmed Proposal runs (ADR-0038) are the gateway's too, and refused when the config says `commands: false`.
    const commands = config.hub ? new CommandRunner({ enabled: config.commands, logger: logger.child({ component: 'commands' }) }) : null;
    const link = composeGatewayLink({ runtime, updater, logDirectory, shells, commands });
    upstreams = buildUpstreams(config, {
      link, daemon: store, logger, updateSupported: updater?.supported ?? false, runtime,
      localFeatures: ['logs.query', ...(shells ? ['shell', 'shell.login'] : []), ...(commands ? ['exec'] : [])],
      // A lost link has ended every page connection behind it; their clients leave too.
      onLink: (up) => { if (!up) shells?.detachAll(); },
    });
    hub = upstreams.hub instanceof HubClient ? upstreams.hub : null;
    updater?.start();
    for (const upstream of [upstreams.connector, upstreams.hub]) await upstream?.start();
    if (!config.hub) runtime.replay(null);
    // The installed service installs or starts the host its Shells live in, when it is missing.
    if (shells) void ensureTerminalHost({ config, host: shells, logger, signal: stopping.signal });
    // And keeps a process killed for memory from stopping the Desk and every intern in it.
    void ensureContainment({ logger, signal: stopping.signal });
    await untilStopped();
  } finally {
    stopping.abort();
    updater?.stop();
    await shells?.stop();
    await upstreams?.connector?.stop();
    await upstreams?.hub?.stop();
    runtime.close();
    store?.close();
  }
}

/**
 * What the gateway's upstream sends goes to the Runtime, except what this process
 * answers itself: its own updates, its service logs, and Shells (ADR-0024). Those stay
 * answerable while the Runtime is down, and a Shell's bytes never enter its journal.
 */
export function composeGatewayLink(parts: {
  runtime: Pick<RuntimeClient, 'closed' | 'close' | 'onClose' | 'onMessage' | 'send' | 'deliver'>;
  updater: Pick<NodeUpdater, 'accept' | 'query'> | null;
  logDirectory: string;
  shells: Pick<ShellHost, 'handle'> | null;
  commands?: Pick<CommandRunner, 'run'> | null;
}): UpstreamSideLink {
  const { runtime, updater, logDirectory, shells, commands } = parts;
  return {
    get closed() { return runtime.closed; },
    close: () => runtime.close(), onClose: (handler) => runtime.onClose(handler), onMessage: (handler) => runtime.onMessage(handler),
    send: (command) => {
      if (command.type === 'node.update') { void updater?.accept(command); return; }
      if (command.type === 'node.update.query') { void updater?.query(command.update_id, command.after_seq); return; }
      if (command.type === 'logs.query') {
        // Answered here, from disk, and not by the Runtime: its own log has to stay
        // readable while it is the thing that is down.
        runtime.deliver(event({ type: 'logs.result', request_id: command.request_id, result: readServiceLog(logDirectory, command.query) }));
        return;
      }
      if (isShellCommand(command.type)) { void shells?.handle(command as ShellCommand); return; }
      if (command.type === 'exec.run') {
        // Run here, never journaled: a run is answered once, and never replayed (ADR-0038).
        const run = commands ? commands.run(command) : Promise.resolve({ status: 'refused' as const, error: 'disabled' as const });
        void run.then((result) => runtime.deliver(event({ type: 'exec.result', request_id: command.request_id, result })));
        return;
      }
      runtime.send(command);
    },
  };
}

function untilStopped(register?: (stop: () => void) => void): Promise<void> {
  return new Promise((resolve) => {
    const stop = () => { process.off('SIGTERM', stop); process.off('SIGINT', stop); resolve(); };
    process.once('SIGTERM', stop); process.once('SIGINT', stop);
    register?.(stop);
  });
}

function requireSupported(config: DaemonConfig): void {
  const known = new Set<string>(KNOWN_AGENT_KINDS);
  const named = [
    ...(config.agent.kind === 'auto' ? [] : [['agent.kind', config.agent.kind]]),
    ...config.projects.map((project) => [`projects "${project.name}" agent`, agentKindFor(config, project)]),
  ];
  for (const [where, kind] of named) {
    if (!known.has(kind!)) throw new Error(`${where} is "${kind}"; Boss Agent runs ${[...known].join(' or ')}`);
  }
  // The Connector is validated by buildUpstreams, which knows the full set of kinds.
}

/** Each agent's own Modes, as its adapter lists them (ADR-0011). */
export const AGENT_MODES: Readonly<Record<string, readonly string[]>> = { claude: CLAUDE_MODES, codex: CODEX_MODES };

/** Defaults Boss Agent owns for managed Sessions; agents not named here retain their own. */
export const AGENT_MODE_DEFAULTS: Readonly<Record<string, string>> = { claude: CLAUDE_MANAGED_DEFAULT_MODE };

export function buildSessionModeResolver(readOptions: AgentOptionsReader): SessionModeResolver {
  return async ({ agentKind, cwd, model, mode }) => {
    if (agentKind !== 'claude' || mode !== CLAUDE_MANAGED_DEFAULT_MODE) return mode;
    try {
      return resolveClaudeManagedMode(await readOptions(agentKind, cwd), model, mode);
    } catch {
      return mode;
    }
  };
}

/**
 * One factory for the Daemon, dispatching on the kind each Session was created with.
 *
 * The Daemon hands over the kind as an opaque key and never learns what it means: which
 * executable, which protocol, which adapter. That knowledge stops here, in the composer.
 */
export function buildAdapterFactory(config: DaemonConfig, agents?: Pick<AgentManager, 'binFor' | 'envFor'>): AgentAdapterFactory {
  const { titleTasks } = config.agent;
  const binFor = (kind: string) => agents?.binFor(kind) ?? agentBinFor(config, kind);
  const claude = createClaudeAdapterFactory({ bin: () => binFor('claude'), runtimeDir: join(dirname(config.socketPath), 'pty'), titleTasks });
  const codex = createCodexAdapterFactory({ bin: () => binFor('codex'), titleTasks });
  // The variables the Boss set for an agent, under whatever a Session brings of its own.
  const withEnv = (spec: Parameters<AgentAdapterFactory>[0]) => (agents ? { ...spec, env: { ...agents.envFor(spec.agentKind), ...spec.env } } : spec);
  const factory: AgentAdapterFactory = (spec) => (spec.agentKind === 'codex' ? codex(withEnv(spec)) : claude(withEnv(spec)));
  // Only Claude keeps an agent between Turns, so only Claude agents are ever handed over.
  factory.takeOver = (from) => claude.takeOver?.(from) ?? null;
  return factory;
}

/** A short, bounded metadata cache; each native reader closes its own process. */
export function buildAgentOptionsReader(config: DaemonConfig, agents?: Pick<AgentManager, 'binFor'>): AgentOptionsReader {
  const cache = new Map<string, { until: number; options: Promise<AgentOptions> }>();
  return (agentKind, cwd) => {
    const key = JSON.stringify([agentKind, cwd]);
    const cached = cache.get(key);
    if (cached && cached.until > Date.now()) return cached.options;
    const read = agentKind === 'claude' ? readClaudeOptions : readCodexOptions;
    const options = read(cwd, { bin: agents?.binFor(agentKind) ?? agentBinFor(config, agentKind) });
    cache.set(key, { until: Date.now() + 60_000, options });
    if (cache.size > 32) cache.delete(cache.keys().next().value!);
    const forget = () => {
      if (cache.get(key)?.options === options) cache.delete(key);
    };
    void options.then((result) => { if (result.incomplete) forget(); }, forget);
    return options;
  };
}

/**
 * Selects the Node's upstream. Binding to a Hub transfers all messaging to the Hub,
 * even while it is unreachable. Old local Connector settings need no credential.
 */
export function buildUpstreams(
  config: DaemonConfig,
  deps: { link: UpstreamSideLink; daemon: Pick<Daemon, 'keyValueStore'>; logger: Logger; updateSupported?: boolean; runtime?: RuntimeClient; localFeatures?: readonly string[]; onLink?: (up: boolean) => void },
): Upstreams {
  const { link, daemon, logger } = deps;
  const baseDir = config.configPath ? dirname(config.configPath) : config.home;
  if (config.hub) {
    if (config.connector) logger.info(translator(config.language).t('hubConfig.connectorIgnored'));
    return {
      connector: null,
      hub: new HubClient({
        link,
        config: parseHubLinkConfig(config.hub, {
          logger,
          baseDir,
        }),
        logger,
        version: BOSS_VERSION,
        build: buildInfo,
        updateSupported: deps.updateSupported,
        localFeatures: deps.localFeatures,
        onLink: deps.onLink,
        execution: deps.runtime ? {
          source: () => deps.runtime!.source,
          // Read at every hello: the Runtime can switch release under a running gateway.
          features: () => {
            const { relayed, withheld } = relayedFeatures(deps.runtime!.features);
            if (withheld.length) {
              logger.warn('the Runtime offers features this gateway build cannot carry; the Hub is not told of them until the gateway restarts on the Runtime\'s build', {
                withheld, runtime_build: deps.runtime!.build?.commit ?? null, gateway_build: buildInfo.commit,
              });
            }
            return relayed;
          },
          acknowledge: (cursor) => deps.runtime!.acknowledge(cursor), replay: (cursor, ready) => deps.runtime!.replay(cursor, ready),
        } : undefined,
      }),
    };
  }
  return {
    connector: config.connector ? prepareConnector(config.connector, {
      link,
      store: daemon.keyValueStore(config.connector.kind),
      logger,
      language: config.language,
      baseDir,
    }).connector : null,
    hub: null,
  };
}

/** Bounded discovery cache; refreshing replaces a settled result, never an in-flight read. */
export function buildAgentSkillsReader(config: DaemonConfig, agents?: Pick<AgentManager, 'binFor'>): AgentSkillsReader {
  const cache = new Map<string, { until: number; pending: boolean; result: Promise<AgentSkills> }>();
  return (agent, cwd, refresh = false) => {
    const key = JSON.stringify([agent, cwd]);
    const previous = cache.get(key);
    if (previous && (previous.pending || !refresh && previous.until > Date.now())) return previous.result;
    const read = agent === 'claude' ? readClaudeSkills : readCodexSkills;
    const result = read(cwd, { bin: agents?.binFor(agent) ?? agentBinFor(config, agent) });
    const entry = { until: Date.now() + 60_000, pending: true, result };
    cache.set(key, entry);
    if (cache.size > 32) cache.delete(cache.keys().next().value!);
    const forget = () => { if (cache.get(key) === entry) cache.delete(key); };
    void result.then((value) => { entry.pending = false; if (value.incomplete) forget(); }, forget);
    return result;
  };
}
