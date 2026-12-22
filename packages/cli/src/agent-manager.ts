import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { accessSync, constants, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { agentCommandFor, validateConfig, type DaemonConfig } from '@boss/daemon';
import {
  AGENT_DEFAULT_AUTO, describeError,
  type AgentJob, type AgentProblem, type AgentReport, type AgentsChange, type AgentsState, type AgentState, type KeyValueStore, type Logger,
} from '@boss/protocol';
import { AGENT_FACTS, AGENT_KINDS, isAgentKind, olderThan, type AgentKind } from './agent-catalog.js';
import { AgentJobError, installRelease, linkCopy, relinkCopy, removeCopy } from './agent-install.js';
import { agentPaths, bossCopy, executable, legacyCopy, locateAgent, readLoginShellPath, type AgentPaths, type Located } from './agent-locate.js';
import { latestRelease, type AgentRelease } from './agent-releases.js';

/** The product names the page and the notices say; the same in every language. */
export const AGENT_NAMES: Readonly<Record<AgentKind, string>> = { claude: 'Claude Code', codex: 'Codex' };

export interface AgentManagerOptions {
  /** The Daemon's own configuration, changed in place as the Boss changes it. */
  config: DaemonConfig;
  logger: Logger;
  env?: NodeJS.ProcessEnv;
  paths?: AgentPaths;
  fetch?: typeof fetch;
  now?: () => number;
  platform?: NodeJS.Platform;
  /** The Leader's own store, for what is done once. */
  store?: KeyValueStore;
  /** What an installed agent needs before its terminal sessions report: hooks, the wrapper, trust. */
  integrate?: (kind: AgentKind, path: string) => Promise<void>;
  /** Stops the interns running an agent whose copy is being removed. */
  stopInterns?: (kind: AgentKind) => Promise<void>;
  /** Whether an intern on this agent is at work or waiting, which an automatic update waits out. */
  kindBusy?: (kind: AgentKind) => boolean;
  /** Reads the login shell's path; tests pass their own. */
  readLoginPath?: () => Promise<string[]>;
  /** Runs an executable and resolves with its exit code and output; tests pass their own. */
  run?: AgentRunner;
  /** Looks up the newest release; tests pass their own. */
  lookup?: (kind: AgentKind) => Promise<AgentRelease | null>;
}

export type AgentRunner = (file: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<{ code: number | null; stdout: string; stderr: string }>;

interface Version { key: string; at: number; version: string | null; text: string | null; error: string | null }
interface Running { job: AgentJob; controller: AbortController; child?: ChildProcess | null; done: Promise<void> }

const HOUR = 3_600_000;
const VERSION_TTL_MS = HOUR;
const LATEST_TTL_MS = HOUR;
const LATEST_FAILURE_TTL_MS = 10 * 60_000;
const LOGIN_PATH_TTL_MS = 10 * 60_000;
const FINISHED_JOB_MS = HOUR;
const SUCCEEDED_JOB_MS = 10_000;
const JOB_LIMIT_MS = 45 * 60_000;
const OWN_UPDATE_LIMIT_MS = 30 * 60_000;
const SIGN_IN_TTL_MS = 60_000;
const MIGRATED = 'agents_migrated';

/**
 * A Leader's agents as its Boss keeps them (ADR-0050), in its Desk: which executable
 * each runs and with what, what installs and updates are under way, and the changes
 * the Boss makes, saved to the Leader's own configuration.
 */
export class AgentManager {
  readonly paths: AgentPaths;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly run: AgentRunner;
  private loginDirs: string[] = [];
  private loginAt = 0;
  private loginReading: Promise<void> | null = null;
  private readonly versions = new Map<AgentKind, Version>();
  private versionQueue: Promise<unknown> = Promise.resolve();
  private readonly latest = new Map<AgentKind, { at: number; release: AgentRelease | null; failed: boolean }>();
  private readonly latestReading = new Map<AgentKind, Promise<void>>();
  private readonly jobs = new Map<AgentKind, Running>();
  private readonly finished = new Map<AgentKind, AgentJob>();
  private readonly signIns = new Map<AgentKind, { at: number; signedOut: boolean; key: string }>();

  constructor(private readonly options: AgentManagerOptions) {
    this.env = options.env ?? process.env;
    this.paths = options.paths ?? agentPaths(this.env, options.config.home);
    this.now = options.now ?? Date.now;
    this.run = options.run ?? runFile;
  }

  /** Done at start: an earlier layout's settings are carried over once, lost copies are found again, then the paths are read. */
  start(): void {
    try { this.migrate(); } catch (error) { this.options.logger.warn('could not carry the agent settings over', { error: describeError(error) }); }
    try { this.repair(); } catch (error) { this.options.logger.warn('could not put the agent settings right', { error: describeError(error) }); }
    void this.refreshLoginPath();
  }

  /** The executable to start for an agent now: the one found, else its bare name, which fails as not installed. */
  binFor(kind: string): string {
    if (!isAgentKind(kind)) return kind;
    return this.locate(kind)?.path ?? AGENT_FACTS[kind].command;
  }

  /** What the Boss set for the agent, and for Claude its own updater off: updates are HQ's setting's to make. */
  envFor(kind: string): Record<string, string> {
    const own = this.options.config.agent.perKind[kind]?.env ?? {};
    return kind === 'claude' ? { DISABLE_AUTOUPDATER: '1', ...own } : { ...own };
  }

  /** The kind a task gets with nothing else naming one; null when none can run. */
  defaultKind(): string | null {
    const chosen = this.options.config.agent.kind;
    if (chosen !== AGENT_DEFAULT_AUTO) return chosen;
    return AGENT_KINDS.find((kind) => this.usable(kind)) ?? null;
  }

  /** Found, answering, new enough and offered: what `auto` may choose. */
  usable(kind: AgentKind): boolean {
    if (!this.enabled(kind) || !this.locate(kind)) return false;
    const version = this.versions.get(kind);
    // Not asked yet: a found agent counts until it is.
    if (!version) return true;
    return version.version !== null && !olderThan(version.version, AGENT_FACTS[kind].minimum);
  }

  /** An install, update or removal is running: the Desk keeps its release until it ends. */
  busy(): boolean {
    return this.jobs.size > 0;
  }

  /** The agents for the Leader's report, as `--version` and this manager know them. */
  async describe(): Promise<AgentReport[]> {
    // HQ asks for the report every minute and waits seconds for it: a release lookup is not waited on.
    const state = await this.state(false, false);
    return state.agents.map((agent) => ({
      kind: agent.kind, bin: agent.path ?? AGENT_FACTS[agent.kind as AgentKind].command, available: agent.available,
      version: this.versions.get(agent.kind as AgentKind)?.text ?? agent.version, error: agent.error, checked_at: state.checked_at,
      source: agent.source, enabled: agent.enabled, below_minimum: agent.below_minimum, latest: agent.latest,
      job: agent.job && !['succeeded', 'failed', 'cancelled'].includes(agent.job.stage) ? agent.job.stage : null,
      updatable: agent.updatable,
    }));
  }

  /** Everything about the agents; `refresh` looks again for each of them and their newest release. */
  async state(refresh = false, wait = true): Promise<AgentsState> {
    if (refresh) await this.refreshLoginPath(true);
    const agents: AgentState[] = [];
    for (const kind of AGENT_KINDS) agents.push(await this.describeOne(kind, refresh, wait));
    return { default: this.options.config.agent.kind, default_kind: this.defaultKind(), agents, checked_at: this.now() };
  }

  /** Makes one change and answers with the state it leaves. A refusal says why in `error`. */
  async change(change: AgentsChange, automatic = false): Promise<{ state: AgentsState; error: AgentProblem | null }> {
    let error: AgentProblem | null = null;
    try {
      switch (change.action) {
        case 'install':
        case 'reinstall':
        case 'update':
          this.startJob(asKind(change.kind), change.action, automatic);
          break;
        case 'remove':
          this.startJob(asKind(change.kind), 'remove', false);
          break;
        case 'cancel':
          this.jobs.get(asKind(change.kind))?.controller.abort();
          break;
        case 'default':
          this.save((agent) => { agent.kind = change.value; });
          break;
        case 'enabled':
          this.save((agent) => { section(agent, change.kind).enabled = change.value; });
          break;
        case 'command': {
          const value = change.value?.trim() || null;
          this.save((agent) => {
            const own = section(agent, change.kind);
            if (value) own.bin = value; else delete own.bin;
          });
          this.versions.delete(asKind(change.kind));
          break;
        }
        case 'env':
          this.save((agent) => {
            const own = section(agent, change.kind);
            const env = { ...(own.env && typeof own.env === 'object' ? own.env as Record<string, string> : {}) };
            for (const name of change.unset) delete env[name];
            Object.assign(env, change.set);
            if (Object.keys(env).length) own.env = env; else delete own.env;
          });
          this.signIns.delete(asKind(change.kind));
          break;
      }
    } catch (failure) {
      error = failure instanceof AgentJobError ? { key: failure.key, params: failure.params } : { key: 'agentConfig.saveFailed', params: {} };
      if (!(failure instanceof AgentJobError)) this.options.logger.warn('could not change the agents', { action: change.action, error: describeError(failure) });
    }
    return { state: await this.state(false), error };
  }

  /**
   * Why an agent cannot start a task now, as the notice that says so, or null. Errs
   * toward starting: what cannot be told in time does not stop a task.
   */
  async problem(kind: string): Promise<{ key: string; params: Record<string, string> } | null> {
    if (!isAgentKind(kind)) return null;
    const params = { agent: AGENT_NAMES[kind], kind };
    const located = this.locate(kind);
    if (!located) return { key: 'notice.agentMissing', params };
    const version = await this.version(kind, located, false);
    if (version.error === 'not_installed' || version.error === 'damaged') return { key: 'notice.agentMissing', params };
    if (version.version && olderThan(version.version, AGENT_FACTS[kind].minimum)) return { key: 'notice.agentOutdated', params };
    if (await this.signedOut(kind, located.path)) return { key: 'notice.agentSignedOut', params };
    return null;
  }

  /** The agent's own sign-in, as the Boss would type it in a terminal: the executable and its arguments. */
  loginCommand(kind: string): string[] | null {
    if (!isAgentKind(kind)) return null;
    const located = this.locate(kind);
    return located ? [located.path, ...AGENT_FACTS[kind].login] : null;
  }

  /* ── finding ──────────────────────────────────────────────────────────── */

  private locate(kind: AgentKind): Located | null {
    return locateAgent({
      kind, command: this.command(kind), paths: this.paths, platform: this.options.platform,
      pathDirs: [...(this.env.PATH ?? '').split(':').filter(Boolean), ...this.loginDirs],
    });
  }

  private command(kind: AgentKind): string | null {
    return agentCommandFor(this.options.config, kind);
  }

  private enabled(kind: AgentKind): boolean {
    return this.options.config.agent.perKind[kind]?.enabled !== false;
  }

  private async refreshLoginPath(force = false): Promise<void> {
    if (!force && this.now() - this.loginAt < LOGIN_PATH_TTL_MS && this.loginAt) return;
    this.loginReading ??= (async () => {
      try {
        const read = this.options.readLoginPath ?? (() => readLoginShellPath({ env: this.env }));
        this.loginDirs = await read();
      } catch { /* Keep the last. */ } finally {
        this.loginAt = this.now();
        this.loginReading = null;
      }
    })();
    await this.loginReading;
  }

  private async describeOne(kind: AgentKind, refresh: boolean, wait: boolean): Promise<AgentState> {
    const located = this.locate(kind);
    const facts = AGENT_FACTS[kind];
    const version = located ? await this.version(kind, located, refresh) : null;
    const latest = await this.latestRelease(kind, refresh, wait);
    const job = this.jobFor(kind);
    const own = this.options.config.agent.perKind[kind];
    const blocked = located && located.source !== 'boss' ? updateBlocked(kind, located.path) : null;
    return {
      kind,
      source: located?.source ?? null,
      path: located?.path ?? null,
      version: version?.version ?? null,
      available: !!version && version.error === null,
      error: located ? version?.error ?? null : 'not_installed',
      enabled: this.enabled(kind),
      minimum: facts.minimum,
      below_minimum: !!version?.version && olderThan(version.version, facts.minimum),
      latest: latest?.version ?? null,
      updatable: !!located && !blocked,
      update_blocked: blocked,
      boss_copy: bossCopy(kind, this.paths) !== null,
      command: this.command(kind),
      env: Object.keys(own?.env ?? {}).sort(),
      download_bytes: latest?.file.bytes ?? null,
      job,
    };
  }

  /** Asks an agent its version, once per executable as it now is, one agent at a time. */
  private version(kind: AgentKind, located: Located, refresh: boolean): Promise<Version> {
    const key = identity(located.path);
    const known = this.versions.get(kind);
    if (!refresh && known && known.key === key && this.now() - known.at < VERSION_TTL_MS) return Promise.resolve(known);
    const asked = this.versionQueue.then(async () => {
      const again = this.versions.get(kind);
      if (!refresh && again && again.key === key && this.now() - again.at < VERSION_TTL_MS) return again;
      const answer = await this.askVersion(kind, located);
      const entry: Version = { key, at: this.now(), ...answer };
      this.versions.set(kind, entry);
      return entry;
    });
    this.versionQueue = asked.catch(() => {});
    return asked;
  }

  private async askVersion(kind: AgentKind, located: Located): Promise<Omit<Version, 'key' | 'at'>> {
    try {
      const { code, stdout, stderr } = await this.run(located.path, ['--version'], { env: { ...this.env, ...this.envFor(kind) }, timeoutMs: 20_000 });
      if (code === 0) {
        const text = stdout.split('\n').find((line) => line.trim())?.trim() ?? null;
        return { version: AGENT_FACTS[kind].parseVersion(stdout), text, error: null };
      }
      const said = (stderr || stdout).split('\n').find((line) => line.trim())?.trim() ?? `exited ${code}`;
      return { version: null, text: null, error: located.source === 'boss' ? 'damaged' : said };
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { killed?: boolean };
      if (failure.code === 'ENOENT') return { version: null, text: null, error: 'not_installed' };
      if (failure.killed || failure.code === 'ETIMEDOUT') return { version: null, text: null, error: 'timed_out' };
      return { version: null, text: null, error: located.source === 'boss' ? 'damaged' : failure.message?.split('\n')[0] ?? String(error) };
    }
  }

  private async latestRelease(kind: AgentKind, refresh: boolean, wait: boolean): Promise<AgentRelease | null> {
    const known = this.latest.get(kind);
    const ttl = known?.failed ? LATEST_FAILURE_TTL_MS : LATEST_TTL_MS;
    const stale = !known || this.now() - known.at >= (refresh ? 60_000 : ttl);
    if (stale && !this.latestReading.has(kind)) {
      const reading = (async () => {
        try {
          const release = await (this.options.lookup ?? ((which) => latestRelease(which, { fetch: this.options.fetch, env: this.env, platform: this.options.platform })))(kind);
          this.latest.set(kind, { at: this.now(), release, failed: false });
        } catch (error) {
          this.options.logger.debug('could not read the newest agent release', { agent: kind, error: describeError(error) });
          this.latest.set(kind, { at: this.now(), release: known?.release ?? null, failed: true });
        } finally {
          this.latestReading.delete(kind);
        }
      })();
      this.latestReading.set(kind, reading);
      // A refresh waits for the answer, a first look a little; anything else takes what is known.
      if (wait && (refresh || !known)) await within(reading, refresh ? 15_000 : 3_000);
    }
    return this.latest.get(kind)?.release ?? null;
  }

  /* ── signing in ───────────────────────────────────────────────────────── */

  private async signedOut(kind: AgentKind, path: string): Promise<boolean> {
    const env = { ...this.env, ...this.envFor(kind) };
    const key = `${path}\0${Object.keys(this.envFor(kind)).sort().join(',')}`;
    const known = this.signIns.get(kind);
    if (known && known.key === key && this.now() - known.at < (known.signedOut ? 10_000 : SIGN_IN_TTL_MS)) return known.signedOut;
    let signedOut = false;
    try {
      if (kind === 'claude') {
        // Exit 1 and `"loggedIn": false` is "not signed in"; anything else, including a
        // gateway's token in the environment, counts as signed in. It reads no network.
        const { code, stdout } = await this.run(path, ['auth', 'status', '--json'], { env, timeoutMs: 10_000 });
        signedOut = code === 1 && /"loggedIn"\s*:\s*false/.test(stdout);
      } else {
        // `login status` sees only stored credentials: a key in the environment or a
        // provider of the Boss's own in config.toml still signs Codex in.
        const credentialed = ['OPENAI_API_KEY', 'CODEX_API_KEY'].some((name) => env[name]?.trim()) || customCodexProvider(env);
        if (!credentialed) {
          const { code, stdout, stderr } = await this.run(path, ['login', 'status'], { env, timeoutMs: 10_000 });
          signedOut = code === 1 && /not logged in/i.test(stderr + stdout);
        }
      }
    } catch {
      signedOut = false;
    }
    this.signIns.set(kind, { at: this.now(), signedOut, key });
    return signedOut;
  }

  /* ── jobs ─────────────────────────────────────────────────────────────── */

  private jobFor(kind: AgentKind): AgentJob | null {
    const running = this.jobs.get(kind);
    if (running) return { ...running.job };
    const finished = this.finished.get(kind);
    if (!finished) return null;
    const age = this.now() - (finished.finished_at ?? 0);
    if (age > (finished.stage === 'succeeded' ? SUCCEEDED_JOB_MS : FINISHED_JOB_MS)) { this.finished.delete(kind); return null; }
    return { ...finished };
  }

  private startJob(kind: AgentKind, action: 'install' | 'reinstall' | 'update' | 'remove', automatic: boolean): void {
    const running = this.jobs.get(kind);
    if (running) {
      // The same request again, as a retried page or HQ makes: the job under way answers it.
      if (running.job.action === (action === 'reinstall' ? 'install' : action)) return;
      throw new AgentJobError('agentJob.busy', { agent: AGENT_NAMES[kind] }, `${kind} is being changed already`);
    }
    if (automatic && this.options.kindBusy?.(kind)) throw new AgentJobError('agentJob.inUse', { agent: AGENT_NAMES[kind] }, `an intern on ${kind} is at work`);
    const located = this.locate(kind);
    if (action === 'remove' && !bossCopy(kind, this.paths)) throw new AgentJobError('agentJob.notOwned', { agent: AGENT_NAMES[kind] }, `${kind} is not Boss Agent's copy`);
    if (action === 'install' && located && located.source !== 'boss') throw new AgentJobError('agentJob.present', { agent: AGENT_NAMES[kind] }, `${kind} is installed already`);
    const own = action === 'update' && located && located.source !== 'boss';
    if (own) {
      const blocked = updateBlocked(kind, located.path);
      if (blocked) throw new AgentJobError('agentJob.notWritable', { agent: AGENT_NAMES[kind], directory: blocked.directory, command: blocked.command }, `${kind} is installed where this account cannot write`);
    }
    const job: AgentJob = {
      id: randomUUID(), action: action === 'reinstall' ? 'install' : action, stage: 'preparing', done_bytes: null, total_bytes: null,
      version: null, error: null, started_at: this.now(), finished_at: null, automatic,
    };
    const controller = new AbortController();
    const entry: Running = { job, controller, done: Promise.resolve() };
    this.jobs.set(kind, entry);
    this.finished.delete(kind);
    const limit = setTimeout(() => controller.abort(new AgentJobError('agentJob.timeout', { agent: AGENT_NAMES[kind] }, 'took too long')), action === 'update' && own ? OWN_UPDATE_LIMIT_MS : JOB_LIMIT_MS);
    limit.unref();
    entry.done = (async () => {
      try {
        if (action === 'remove') await this.removeJob(kind, located);
        else if (own) await this.ownUpdate(kind, located, entry);
        else await this.copyJob(kind, entry, action === 'reinstall');
        job.stage = 'succeeded';
      } catch (error) {
        const reason = controller.signal.reason;
        if (controller.signal.aborted && !(reason instanceof AgentJobError)) {
          job.stage = 'cancelled';
        } else {
          job.stage = 'failed';
          const failure = reason instanceof AgentJobError ? reason : error;
          job.error = failure instanceof AgentJobError ? { key: failure.key, params: failure.params } : { key: 'agentJob.failed', params: { agent: AGENT_NAMES[kind], error: describeError(failure).slice(0, 300) } };
          this.options.logger.warn('agent job failed', { agent: kind, action, error: describeError(failure) });
        }
      } finally {
        clearTimeout(limit);
        job.finished_at = this.now();
        job.done_bytes = job.stage === 'succeeded' ? job.total_bytes : job.done_bytes;
        this.jobs.delete(kind);
        this.finished.set(kind, job);
        this.versions.delete(kind);
        this.signIns.delete(kind);
      }
    })();
  }

  private async copyJob(kind: AgentKind, entry: Running, force: boolean): Promise<void> {
    const { job, controller } = entry;
    const release = await (this.options.lookup ?? ((which) => latestRelease(which, { fetch: this.options.fetch, env: this.env, platform: this.options.platform, signal: controller.signal })))(kind)
      .catch((error: unknown) => {
        if (controller.signal.aborted) throw error;
        throw new AgentJobError('agentJob.download', { agent: AGENT_NAMES[kind], host: (error as { host?: string }).host ?? 'network' }, describeError(error));
      });
    if (!release) throw new AgentJobError('agentJob.unsupported', { agent: AGENT_NAMES[kind] }, `${kind} has no build for this machine`);
    this.latest.set(kind, { at: this.now(), release, failed: false });
    job.version = release.version;
    job.total_bytes = release.file.bytes;
    const current = this.versions.get(kind);
    if (!force && current?.version === release.version && bossCopy(kind, this.paths) && this.locate(kind)?.source === 'boss' && current.error === null) return;
    const installed = await installRelease({
      release, paths: this.paths, signal: controller.signal, fetch: this.options.fetch, env: this.env, platform: this.options.platform,
      onProgress: ({ stage, done, total }) => { job.stage = stage; job.done_bytes = done; if (total !== null) job.total_bytes = total; },
    });
    job.stage = 'finishing';
    await this.afterInstall(kind, installed.path);
  }

  private async ownUpdate(kind: AgentKind, located: Located, entry: Running): Promise<void> {
    const { job, controller } = entry;
    job.stage = 'downloading';
    job.version = this.latest.get(kind)?.release?.version ?? null;
    const child = spawn(located.path, [...AGENT_FACTS[kind].update], {
      env: { ...this.env, ...this.envFor(kind), CODEX_NON_INTERACTIVE: '1' }, stdio: ['ignore', 'pipe', 'pipe'], signal: controller.signal,
    });
    entry.child = child;
    let tail = '';
    const keep = (chunk: Buffer) => { tail = (tail + chunk.toString('utf8')).slice(-4000); };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const code = await new Promise<number | null>((resolveExit, reject) => {
      child.once('error', (error) => reject(error));
      child.once('close', (exit) => resolveExit(exit));
    });
    if (code !== 0) {
      const said = tail.split('\n').map((line) => line.trim()).filter(Boolean).pop() ?? `exited ${code}`;
      throw new AgentJobError('agentJob.failed', { agent: AGENT_NAMES[kind], error: said.slice(0, 300) }, `${kind} update exited ${code}`);
    }
    job.stage = 'finishing';
    await this.afterInstall(kind, this.locate(kind)?.path ?? located.path);
  }

  private async removeJob(kind: AgentKind, located: Located | null): Promise<void> {
    // The copy is what its interns run only when nothing of the Boss's own comes first.
    if (located?.source === 'boss') await this.options.stopInterns?.(kind);
    removeCopy(kind, this.paths);
  }

  private async afterInstall(kind: AgentKind, path: string): Promise<void> {
    this.versions.delete(kind);
    try {
      await this.options.integrate?.(kind, path);
    } catch (error) {
      // Installed and running; only its terminal sessions' reports are missing until the next update integrates.
      this.options.logger.warn('the installed agent could not be integrated', { agent: kind, error: describeError(error) });
    }
  }

  /* ── settings ─────────────────────────────────────────────────────────── */

  /** Changes the `agent` section of the Leader's configuration file, then the running one. */
  private save(change: (agent: Record<string, unknown>) => void): void {
    const configPath = this.options.config.configPath;
    if (!configPath) throw new AgentJobError('agentConfig.unavailable', {}, 'this Leader has no configuration file');
    const real = realpathSync(configPath);
    const original = readFileSync(real, 'utf8');
    const raw = JSON.parse(original) as Record<string, unknown>;
    const agent = (raw.agent && typeof raw.agent === 'object' && !Array.isArray(raw.agent) ? raw.agent : {}) as Record<string, unknown>;
    change(agent);
    raw.agent = agent;
    const saved = validateConfig(raw, { configPath, env: this.env });
    accessSync(real, constants.W_OK);
    const temporary = join(dirname(real), `.${basename(real)}.${randomBytes(9).toString('hex')}.tmp`);
    try {
      writeFileSync(temporary, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      if (readFileSync(real, 'utf8') !== original) throw new AgentJobError('agentConfig.changed', {}, 'the configuration changed meanwhile');
      renameSync(temporary, real);
    } finally {
      rmSync(temporary, { force: true });
    }
    // The running configuration is the Daemon's own object: it sees the change at once.
    const resolver = this.options.config.agent.resolveAuto;
    Object.assign(this.options.config.agent, saved.agent, { resolveAuto: resolver });
  }

  /**
   * Carries one earlier layout over, once (ADR-0050): a recorded executable the Leader
   * finds by itself anyway, Boss Agent's own copy included, is no longer the Boss's
   * command, a default of Claude that `boss init` wrote becomes `auto`, and the npm
   * copies the toolchain linked first on every path move to the end of it.
   */
  migrate(): void {
    const store = this.options.store;
    if (store?.get(MIGRATED) === '1') return;
    const { agent } = this.options.config;
    const recorded = new Map<AgentKind, string>();
    for (const kind of AGENT_KINDS) {
      const command = this.command(kind);
      if (!command) continue;
      try { recorded.set(kind, realpathSync(command.includes('/') ? command : this.locate(kind)?.path ?? command)); } catch { /* Not there: kept as it is. */ }
    }
    for (const kind of AGENT_KINDS) {
      const copy = legacyCopy(join(this.paths.toolsBin, AGENT_FACTS[kind].command), this.paths);
      if (!copy) continue;
      try { linkCopy(kind, copy, this.paths); } catch (error) {
        // Not where a copy's link can point: left where it is, still found as Boss Agent's copy.
        this.options.logger.debug('could not move an npm copy', { agent: kind, error: describeError(error) });
      }
    }
    if (this.options.config.configPath) {
      const kindBefore = agent.kind;
      this.save((section) => {
        for (const [kind, path] of recorded) {
          const found = locateAgent({ kind, command: null, paths: this.paths, platform: this.options.platform, pathDirs: (this.env.PATH ?? '').split(':').filter(Boolean) });
          // Its own copy as well as what it runs first: integration recorded either, and the copy's link has just moved.
          const same = [found?.path, bossCopy(kind, this.paths)].some((candidate) => {
            try { return !!candidate && realpathSync(candidate) === path; } catch { return false; }
          });
          const own = section[kind] && typeof section[kind] === 'object' ? section[kind] as Record<string, unknown> : null;
          if (same) {
            if (own) delete own.bin;
            if (kindBefore === kind) delete section.bin;
          } else if (kindBefore === kind && typeof section.bin === 'string' && !own?.bin) {
            // The default's executable, kept as that agent's own command.
            section[kind] = { ...(own ?? {}), bin: section.bin };
            delete section.bin;
          }
        }
        if (section.bin === AGENT_FACTS.claude.command || section.bin === AGENT_FACTS.codex.command) delete section.bin;
        if (section.kind === undefined || section.kind === 'claude') section.kind = AGENT_DEFAULT_AUTO;
        for (const kind of AGENT_KINDS) {
          const own = section[kind];
          if (own && typeof own === 'object' && !Array.isArray(own) && Object.keys(own).length === 0) delete section[kind];
        }
      });
    }
    store?.set(MIGRATED, '1');
  }

  /**
   * Puts right what names a copy of Boss Agent's that is not there: the first version of
   * {@link migrate} linked npm copies by a file name their packages do not have, and kept
   * a command to the link it had removed, so an agent on the Leader read as not installed.
   */
  repair(): void {
    for (const kind of AGENT_KINDS) relinkCopy(kind, this.paths);
    const gone = AGENT_KINDS.filter((kind) => {
      const bin = this.options.config.agent.perKind[kind]?.bin;
      return !!bin?.startsWith(this.paths.tools + '/') && !executable(bin);
    });
    if (!gone.length || !this.options.config.configPath) return;
    this.save((agent) => {
      for (const kind of gone) {
        const own = section(agent, kind);
        delete own.bin;
        if (Object.keys(own).length === 0) delete agent[kind];
      }
    });
    this.options.logger.info('a command to a copy that is gone was dropped', { agents: gone.join(', ') });
  }
}

function asKind(kind: string): AgentKind {
  if (!isAgentKind(kind)) throw new AgentJobError('agentConfig.invalid', {}, `not an agent: ${kind}`);
  return kind;
}

function section(agent: Record<string, unknown>, kind: string): Record<string, unknown> {
  asKind(kind);
  const own = agent[kind];
  if (own && typeof own === 'object' && !Array.isArray(own)) return own as Record<string, unknown>;
  const fresh: Record<string, unknown> = {};
  agent[kind] = fresh;
  return fresh;
}

/** Identifies an executable as it now is, so a replaced one is asked its version again. */
function identity(path: string): string {
  try {
    const real = realpathSync(path);
    const stats = statSync(real);
    return `${real}\0${stats.ino}\0${stats.size}\0${stats.mtimeMs}`;
  } catch {
    return path;
  }
}

/**
 * Where the Boss's own copy is installed when this account cannot write there, and the
 * command that updates it instead; null when the agent's own update can run here.
 */
export function updateBlocked(kind: AgentKind, path: string): { directory: string; command: string } | null {
  let real: string;
  try { real = realpathSync(path); } catch { return null; }
  const npm = new RegExp(`^(.*/node_modules/${AGENT_FACTS[kind].npmPackage.replace('/', '\\/')})/`).exec(real);
  const directory = npm?.[1] ?? dirname(real);
  try {
    accessSync(directory, constants.W_OK);
    return null;
  } catch {
    return { directory, command: npm ? `npm install -g ${AGENT_FACTS[kind].npmPackage}@latest` : `${AGENT_FACTS[kind].command} ${AGENT_FACTS[kind].update.join(' ')}` };
  }
}

/** Whether Codex's config names a model provider other than OpenAI's: a key or gateway of the Boss's own. */
function customCodexProvider(env: NodeJS.ProcessEnv): boolean {
  const home = env.CODEX_HOME || join(env.HOME || homedir(), '.codex');
  try {
    const text = readFileSync(join(home, 'config.toml'), 'utf8');
    // Only the top level, before any table header.
    const top = text.split(/^\s*\[/m)[0] ?? '';
    const provider = /^\s*model_provider\s*=\s*["']([^"']+)["']/m.exec(top)?.[1];
    return !!provider && provider !== 'openai';
  } catch {
    return false;
  }
}

/**
 * Waits for `promise`, at most `ms`. The timer is a real one, cleared as soon as the race
 * ends: an unreferenced one lets a process with nothing else to do exit mid-wait.
 */
async function within(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([promise.then(() => {}, () => {}), new Promise<void>((resolveWaited) => { timer = setTimeout(resolveWaited, ms); })]);
  clearTimeout(timer);
}

function runFile(file: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, reject) => {
    const child = execFile(file, [...args], { encoding: 'utf8', timeout: options.timeoutMs, env: options.env, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const failure = error as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
      if (failure && (typeof failure.code === 'string' || failure.killed)) { reject(failure); return; }
      resolveRun({ code: failure ? (typeof failure.code === 'number' ? failure.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
    child.stdin?.end();
  });
}
