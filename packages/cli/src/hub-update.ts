import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMIT_ID, NAMES, UPDATE_ID, UPDATE_STAGES, describeError, type BuildInfo, type Logger, type UpdateStage } from '@boss/protocol';
import {
  HubUpdateError, isHubUpdateErrorKey,
  type HubSelfUpdate, type HubUpdateCheck, type HubUpdateErrorKey, type HubUpdateStarted, type HubUpdateStatus, type HubUpdateView,
} from '@boss/hub';
import { buildInfo } from './build-info.js';
import { workerPlist } from './node-update.js';
import { servicePath } from './service.js';

/**
 * The Hub updating itself: fetch origin/main, fast-forward, install, build, then
 * restart the Hub and its local Node when they share the checkout.
 *
 * The work happens in `scripts/hub-update.mjs`, in a service-manager job of its own:
 * a child of the Hub would die with the Hub it restarts. While that worker lives it
 * alone writes the job's state. The restarted Hub answers it through started.json,
 * and settles a job whose worker is gone.
 */

const checkout = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
/** Stages after the restart was asked for, when only the restarted Hub can tell. */
const AFTER_RESTART: readonly UpdateStage[] = ['restarting', 'verifying', 'unconfirmed'];
/** How long a restarted Hub must have run before it counts. A crash loop never does. */
const SETTLE_MS = 5_000;
/** A worker reports every 10 s; one this quiet is checked with the service manager. */
const STALE_MS = 30_000;
/** One silent for this long no longer holds back Node updates and checks. */
const SILENT_MS = 60_000;
/** A confirmation is for the commit that was checked, not whatever main is by then. */
const CHECK_TTL_MS = 15 * 60_000;
/** All the worker inherits from the Hub: nothing that could hold a credential. */
const ENV_KEYS = [
  'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK', 'NODE_ENV',
  'BOSS_HOME', 'BOSS_HUB_CONFIG', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
];

interface Spec {
  version: 1 | 2;
  update_id: string;
  commit: string;
  from_commit: string | null;
  root: string;
  /** The Hub that asked; the restarted one has another pid. */
  hub_pid: number;
  requested_by: string;
  shared_node: boolean;
  local_node?: LocalNodeDeployment;
  created_at: number;
  env: NodeJS.ProcessEnv;
}

export interface LocalNodeDeployment {
  config_path: string;
  home: string;
  user_home?: string;
  socket_path: string;
  token_hash: string;
  source: string;
  interpreter: string;
  definition: string;
  pid: number;
  runtime_build: BuildInfo;
  busy: boolean;
}

export interface LocalNodeStatus {
  build: BuildInfo;
  runtime_build: BuildInfo | null;
  ready: boolean;
  connected_at: number;
}

interface WorkerState {
  version?: number;
  update_id: string;
  stage: UpdateStage;
  seq: number;
  error_key: string | null;
  pid?: number;
  heartbeat_at?: number;
  updated_at?: number;
}

export interface HubUpdaterOptions {
  /** Where jobs are kept: `updates/hub` beside the Hub's database. */
  stateDir: string;
  build?: BuildInfo;
  root?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  pid?: number;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  /** Whether a Node is updating, and so downloading from this Hub. */
  nodeUpdating?: () => boolean;
  localNode?: (tokenHash: string, source: string) => LocalNodeStatus | null;
  /** The service manager: systemctl, systemd-run and launchctl. Resolves to stdout. */
  run?: (command: string, args: string[]) => Promise<string>;
  /** Runs `scripts/hub-update.mjs --check` and resolves to its JSON answer. */
  check?: (build: string | null, env: NodeJS.ProcessEnv) => Promise<unknown>;
  now?: () => number;
  /** How long after starting to settle a job that no one asks about. */
  settleMs?: number;
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const refused = (key: HubUpdateErrorKey, extra: Record<string, unknown> = {}) => new HubUpdateError(409, 'hub_update_refused', key, extra);
/** The job's unit. */
const label = (spec: Spec) => `${NAMES.jobs.hqUpdate}${spec.update_id}`;

export class HubUpdater implements HubSelfUpdate {
  private readonly root: string;
  private readonly dir: string;
  private readonly build: BuildInfo;
  private readonly platform: NodeJS.Platform;
  private readonly uid: number;
  private readonly pid: number;
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly run: (command: string, args: string[]) => Promise<string>;
  private lastCheck: HubUpdateCheck | null = null;
  private lastNode: LocalNodeDeployment | null = null;
  private checking: Promise<HubUpdateCheck> | null = null;
  private starting = false;
  private isTheService = false;
  private bootedOut = '';

  constructor(private readonly options: HubUpdaterOptions) {
    this.root = options.root ?? checkout;
    this.dir = options.stateDir;
    this.build = options.build ?? buildInfo;
    this.platform = options.platform ?? process.platform;
    this.uid = options.uid ?? process.getuid?.() ?? 0;
    this.pid = options.pid ?? process.pid;
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
    this.run = options.run ?? ((command, args) => new Promise((resolve, reject) => {
      execFile(command, args, { encoding: 'utf8', timeout: 10_000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    }));
  }

  get active(): boolean {
    return this.starting || this.jobActive();
  }

  async status(): Promise<HubUpdateStatus> {
    const update = await this.reconcile();
    const reason = await this.refusal();
    return { build: this.build, supported: reason === null, reason_key: reason, update };
  }

  /** One at a time: a second caller shares the first one's answer. */
  check(): Promise<HubUpdateCheck> {
    this.checking ??= this.runCheck().finally(() => { this.checking = null; });
    return this.checking;
  }

  async start(commit: string, requestedBy: string): Promise<HubUpdateStarted> {
    if (this.starting) throw new HubUpdateError(409, 'update_running', 'hubUpdate.running');
    // Before any await, so a second start, a check and the Node updates all see it.
    this.starting = true;
    try {
      await this.checking?.catch(() => {});
      await this.reconcile();
      const reason = await this.refusal();
      if (reason) throw refused(reason);
      // From here to the launch nothing awaits, so no Node update can begin between
      // the check below and the job being written.
      const previous = this.job();
      if (previous && this.jobActive()) throw new HubUpdateError(409, 'update_running', 'hubUpdate.running', { update: this.view(previous.spec, previous.state) });
      const check = this.lastCheck;
      if (!check || check.target.commit !== commit || this.now() - check.checked_at > CHECK_TTL_MS) throw refused('hubUpdate.targetMoved');
      if (check.current) return { already_current: true };
      if (this.options.nodeUpdating?.()) throw refused('hubUpdate.nodeUpdating');
      const now = this.now();
      const spec: Spec = {
        version: 2, update_id: randomUUID(), commit, from_commit: this.build.commit, root: this.root, hub_pid: this.pid,
        requested_by: requestedBy, shared_node: check.shared_node, created_at: now, env: this.jobEnv(),
        ...(this.lastNode ? { local_node: this.lastNode } : {}),
      };
      let state: WorkerState = { version: 1, update_id: spec.update_id, stage: 'preparing', seq: 1, error_key: null, heartbeat_at: now, updated_at: now };
      if (previous) rmSync(this.jobDir(previous.spec), { recursive: true, force: true });
      writeJson(join(this.jobDir(spec), 'job.json'), spec);
      writeJson(join(this.jobDir(spec), 'state.json'), state);
      writeJson(join(this.dir, 'active.json'), spec);
      // One check, one update: another needs a fresh look at main.
      this.lastCheck = null;
      try {
        await this.launch(spec);
      } catch (error) {
        state = { ...state, stage: 'failed', seq: 2, error_key: 'hubUpdate.failed', updated_at: this.now() };
        writeJson(join(this.jobDir(spec), 'state.json'), state);
        this.options.logger?.error('the Hub update worker did not start', { update_id: spec.update_id, error: describeError(error) });
        throw refused('hubUpdate.failed', { update: this.view(spec, state) });
      }
      this.options.logger?.info('Hub update started', { update_id: spec.update_id, from: spec.from_commit, target: commit, by: requestedBy, shared_node: spec.shared_node });
      return { update: this.view(spec, state) };
    } finally {
      this.starting = false;
    }
  }

  sharedLeaderToken(): string | null {
    return this.lastNode?.token_hash ?? this.job()?.spec.local_node?.token_hash ?? null;
  }

  /**
   * After the Hub listens. A restarted Hub tells the worker it is up, with its pid
   * and build, then settles the job if its worker is already gone.
   */
  async startup(): Promise<void> {
    const job = this.job();
    if (job && AFTER_RESTART.includes(job.state.stage) && this.pid !== job.spec.hub_pid) {
      writeJson(join(this.jobDir(job.spec), 'started.json'), { version: 1, update_id: job.spec.update_id, pid: this.pid, build: this.build, started_at: this.startedAt });
      const target = this.build.commit === job.spec.commit && !this.build.dirty;
      this.options.logger?.[target ? 'info' : 'warn'](target ? 'Hub update reached its target' : 'the Hub restarted on another build than its update made', {
        update_id: job.spec.update_id, target: job.spec.commit, commit: this.build.commit, dirty: this.build.dirty,
      });
    }
    await this.reconcile();
    this.watchStartup(120);
  }

  private watchStartup(remaining: number): void {
    const timer = setTimeout(() => {
      void this.reconcile().then((update) => {
        if (remaining > 0 && update && !['succeeded', 'failed'].includes(update.stage)) this.watchStartup(remaining - 1);
      }).catch(() => {});
    }, this.options.settleMs ?? 1_000);
    timer.unref();
  }

  private async runCheck(): Promise<HubUpdateCheck> {
    const update = await this.reconcile();
    // Starting counts too: its worker is about to fetch in the same checkout.
    if (this.active) throw new HubUpdateError(409, 'update_running', 'hubUpdate.running', { update });
    const reason = await this.refusal();
    if (reason) throw refused(reason);
    const answer = await (this.options.check ?? ((build, env) => this.childCheck(build, env)))(this.build.commit, this.jobEnv());
    if (!isRecord(answer) || answer.ok !== true) {
      const key = isRecord(answer) && isHubUpdateErrorKey(answer.error_key) ? answer.error_key : 'hubUpdate.failed';
      this.options.logger?.info('Hub update check refused', { error_key: key });
      throw refused(key);
    }
    const target = isRecord(answer.target) ? answer.target : {};
    const commits = Array.isArray(answer.commits) ? answer.commits : [];
    if (typeof target.commit !== 'string' || !COMMIT_ID.test(target.commit) || !Number.isSafeInteger(answer.behind) || (answer.behind as number) < 0) {
      throw refused('hubUpdate.failed');
    }
    const descriptor = answer.local_node;
    let node: LocalNodeDeployment | null = null;
    let local: LocalNodeStatus | null = null;
    if (answer.shared_node === true) {
      if (!isRecord(descriptor) || !['config_path', 'home', 'socket_path', 'token_hash', 'source', 'interpreter', 'definition'].every((key) => typeof descriptor[key] === 'string' && descriptor[key])
        || !Number.isSafeInteger(descriptor.pid) || !isRecord(descriptor.runtime_build) || typeof descriptor.runtime_build.commit !== 'string' || !COMMIT_ID.test(descriptor.runtime_build.commit) || descriptor.runtime_build.dirty !== false) throw refused('hubUpdate.nodeUnavailable');
      node = descriptor as unknown as LocalNodeDeployment;
      local = this.options.localNode?.(node.token_hash, node.source) ?? null;
      if (!local?.ready) throw refused('hubUpdate.nodeUnavailable');
    }
    const check: HubUpdateCheck = {
      build: this.build,
      branch: typeof answer.branch === 'string' ? answer.branch : null,
      target: { commit: target.commit, subject: typeof target.subject === 'string' ? target.subject : '' },
      behind: answer.behind as number,
      commits: commits.filter(isRecord)
        .filter((entry) => typeof entry.commit === 'string' && COMMIT_ID.test(entry.commit))
        .slice(0, 20)
        .map((entry) => ({ commit: entry.commit as string, subject: typeof entry.subject === 'string' ? entry.subject : '' })),
      current: this.build.commit === target.commit && !this.build.dirty && (!node || local?.build.commit === target.commit && !local.build.dirty),
      shared_node: answer.shared_node === true,
      ...(node && local ? { local_node: { build: local.build, runtime_build: node.runtime_build } } : {}),
      checked_at: this.now(),
    };
    this.lastCheck = check;
    this.lastNode = node;
    return check;
  }

  /** Out of the Hub's process, so its event loop never waits on Git or the service manager. */
  private childCheck(build: string | null, env: NodeJS.ProcessEnv): Promise<unknown> {
    return new Promise((resolve) => {
      execFile(process.execPath, [join(this.root, 'scripts/hub-update.mjs'), '--check', build ?? '-'], {
        cwd: this.root, env, encoding: 'utf8', timeout: 180_000, maxBuffer: 1024 * 1024,
      }, (_error, stdout, stderr) => {
        // The last check's own words, for whoever reads the machine: never sent to the page.
        try {
          mkdirSync(this.dir, { recursive: true, mode: 0o700 });
          writeFileSync(join(this.dir, 'check.log'), String(stderr).slice(-64 * 1024), { mode: 0o600 });
        } catch { /* The answer matters more than its log. */ }
        try {
          resolve(JSON.parse(String(stdout).trim().split('\n').pop() ?? ''));
        } catch {
          resolve({ ok: false, error_key: 'hubUpdate.failed' });
        }
      });
    });
  }

  private async refusal(): Promise<HubUpdateErrorKey | null> {
    if (this.platform !== 'linux' && this.platform !== 'darwin') return 'hubUpdate.unsupported';
    if (!(await this.isService())) return 'hubUpdate.notService';
    return null;
  }

  /** Only the installed service's own process may restart it. */
  private async isService(): Promise<boolean> {
    if (this.isTheService) return true;
    try {
      const pid = this.platform === 'linux'
        ? Number((await this.run('systemctl', ['--user', 'show', '--property=MainPID', '--value', NAMES.units.hq])).trim())
        : Number(/\bpid = (\d+)/.exec(await this.run('launchctl', ['print', `gui/${this.uid}/${NAMES.labels.hq}`]))?.[1]);
      this.isTheService = pid === this.pid;
    } catch {
      return false;
    }
    return this.isTheService;
  }

  private jobDir(spec: Spec): string {
    return join(this.dir, spec.update_id);
  }

  private job(): { spec: Spec; state: WorkerState } | null {
    const spec = readJson<Spec>(join(this.dir, 'active.json'));
    if (!isRecord(spec) || typeof spec.update_id !== 'string' || !UPDATE_ID.test(spec.update_id) || typeof spec.commit !== 'string' || !COMMIT_ID.test(spec.commit)) return null;
    if (spec.version !== 2) delete spec.local_node;
    const state = readJson<WorkerState>(join(this.jobDir(spec), 'state.json'));
    if (!isRecord(state) || state.update_id !== spec.update_id || !UPDATE_STAGES.includes(state.stage) || !Number.isSafeInteger(state.seq)) {
      return { spec, state: { update_id: spec.update_id, stage: 'failed', seq: 1, error_key: 'hubUpdate.interrupted', updated_at: spec.created_at } };
    }
    return { spec, state };
  }

  private jobActive(): boolean {
    const job = this.job();
    if (!job) return false;
    const { stage } = this.derive(job.spec, job.state);
    if (stage === 'succeeded' || stage === 'failed' || stage === 'unconfirmed') return false;
    return this.now() - (job.state.heartbeat_at ?? job.spec.created_at) <= SILENT_MS;
  }

  /** This process is the clean target build, restarted for this job, and has stayed up. */
  private reached(spec: Spec): boolean {
    return this.hubReached(spec) && this.nodeReached(spec);
  }

  private hubReached(spec: Spec): boolean {
    return this.pid !== spec.hub_pid && this.startedAt > spec.created_at && this.build.commit === spec.commit && !this.build.dirty
      && this.now() - this.startedAt >= SETTLE_MS;
  }

  private nodeReached(spec: Spec): boolean {
    if (!spec.local_node) return true;
    const node = this.options.localNode?.(spec.local_node.token_hash, spec.local_node.source);
    // The Desk is not waited for: it switches once its interns allow, which HQ shows on the Leader.
    return !!node?.ready && node.connected_at > spec.created_at && node.build.commit === spec.commit && !node.build.dirty;
  }

  private derive(spec: Spec, state: WorkerState): { stage: UpdateStage; error_key: HubUpdateErrorKey | null } {
    const restartVerdict = state.stage === 'failed' && (state.error_key === 'hubUpdate.restartFailed' || state.error_key === 'hubUpdate.wrongBuild');
    if ((AFTER_RESTART.includes(state.stage) || restartVerdict) && this.reached(spec)) return { stage: 'succeeded', error_key: null };
    return { stage: state.stage, error_key: isHubUpdateErrorKey(state.error_key) ? state.error_key : state.stage === 'failed' ? 'hubUpdate.failed' : null };
  }

  private view(spec: Spec, state: WorkerState): HubUpdateView {
    const { stage, error_key } = this.derive(spec, state);
    return {
      update_id: spec.update_id, from_commit: spec.from_commit, target_commit: spec.commit, stage, error_key,
      requested_by: spec.requested_by, shared_node: spec.shared_node === true, created_at: spec.created_at,
      includes_node: !!spec.local_node,
      updated_at: state.updated_at ?? state.heartbeat_at ?? spec.created_at,
    };
  }

  /** Settles a job whose worker is provably gone. Never while it may still be writing. */
  private async reconcile(): Promise<HubUpdateView | null> {
    const job = this.job();
    if (!job) return null;
    const { spec } = job;
    let { state } = job;
    if (spec.local_node && AFTER_RESTART.includes(state.stage) && this.reached(spec)) {
      writeJson(join(this.jobDir(spec), 'started.json'), { version: 2, update_id: spec.update_id, pid: this.pid, build: this.build, started_at: this.startedAt, node_verified: true });
    }
    const final = state.stage === 'succeeded' || state.stage === 'failed';
    const quiet = this.now() - (state.heartbeat_at ?? spec.created_at) > STALE_MS;
    if (!final && (quiet || state.stage === 'unconfirmed') && await this.alive(spec) === false) {
      const latest = this.job();
      if (latest?.spec.update_id === spec.update_id && latest.state.seq === state.seq) {
        let verdict: { stage: UpdateStage; error_key: HubUpdateErrorKey | null } | null = null;
        if (this.reached(spec)) verdict = { stage: 'succeeded', error_key: null };
        else if (!AFTER_RESTART.includes(state.stage)) verdict = { stage: 'failed', error_key: 'hubUpdate.interrupted' };
        else if (this.pid === spec.hub_pid) verdict = { stage: 'failed', error_key: 'hubUpdate.restartFailed' };
        else if (this.build.commit !== spec.commit || this.build.dirty) verdict = { stage: 'failed', error_key: 'hubUpdate.wrongBuild' };
        else if (spec.local_node && this.hubReached(spec)) verdict = { stage: 'unconfirmed', error_key: 'hubUpdate.nodeUnconfirmed' };
        // Otherwise this is the target build, not yet settled: decide on a later read.
        if (verdict) {
          state = { ...state, ...verdict, seq: state.seq + 1, updated_at: this.now() };
          writeJson(join(this.jobDir(spec), 'state.json'), state);
          this.releaseLock(spec, state);
          this.options.logger?.info('Hub update settled after its worker ended', { update_id: spec.update_id, stage: state.stage, error_key: state.error_key });
        }
      }
    }
    if ((state.stage === 'succeeded' || state.stage === 'failed') && this.platform === 'darwin' && this.bootedOut !== spec.update_id && await this.alive(spec) === false) {
      this.bootedOut = spec.update_id;
      await this.run('launchctl', ['bootout', `gui/${this.uid}/${label(spec)}`]).catch(() => {});
    }
    return this.view(spec, state);
  }

  /** Only that worker's own lock: never another updater's. */
  private releaseLock(spec: Spec, state: WorkerState): void {
    const lock = join(spec.root, '.tmp/update-services.lock');
    if (state.pid && Number(readText(join(lock, 'pid'))) === state.pid && readText(join(lock, 'update_id')) === spec.update_id) {
      rmSync(lock, { recursive: true, force: true });
    }
  }

  private async alive(spec: Spec): Promise<boolean | null> {
    try {
      if (this.platform === 'linux') {
        return /^(active|activating|deactivating|reloading)$/.test((await this.run('systemctl', ['--user', 'show', '--property=ActiveState', '--value', label(spec)])).trim());
      }
      return /\bstate = running\b/.test(await this.run('launchctl', ['print', `gui/${this.uid}/${label(spec)}`]));
    } catch (error) {
      if (this.platform === 'darwin' && (error as { code?: number }).code === 113) return false;
      return null;
    }
  }

  private async launch(spec: Spec): Promise<void> {
    const worker = join(this.root, 'scripts/hub-update.mjs');
    const job = join(this.jobDir(spec), 'job.json');
    if (this.platform === 'linux') {
      await this.run('systemd-run', ['--user', '--collect', `--unit=${label(spec)}`, '--service-type=exec', '--property=RuntimeMaxSec=1800', '--', process.execPath, worker, job]);
    } else {
      const plist = join(this.jobDir(spec), 'worker.plist');
      writeFileSync(plist, workerPlist(label(spec), [process.execPath, worker, job]), { mode: 0o600 });
      await this.run('launchctl', ['bootstrap', `gui/${this.uid}`, plist]);
    }
  }

  /** The Hub runs without the Daemon's PATH; the package manager usually lives in ~/.local/bin. */
  private jobEnv(): NodeJS.ProcessEnv {
    const env = this.options.env ?? process.env;
    const kept = Object.fromEntries(ENV_KEYS.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
    const entries = [...servicePath(env.HOME ?? homedir(), this.platform === 'darwin').split(':'), ...(env.PATH ?? '').split(':')];
    return { ...kept, PATH: [...new Set(entries.filter(Boolean))].join(':') };
  }
}
