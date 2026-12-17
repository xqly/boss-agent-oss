import { AUTO_UPDATE_NOTICE, describeError, event, updateFinished } from '@boss/protocol';
import type { BuildInfo, Logger } from '@boss/protocol';
import { english } from '@boss/i18n';
import type { BossTranslator, MessageKey } from '@boss/i18n';
import type { EventFeed } from './feed.js';
import { isAncestor } from './node-source.js';
import { NodeUpdateRefused, startNodeUpdate } from './node-updates.js';
import { NodeOfflineError } from './registry.js';
import type { NodeRegistry } from './registry.js';
import type { HubSelfUpdate } from './self-update.js';
import type { HubStore, UserRow } from './store.js';

export interface LeaderFollowOptions {
  store: HubStore;
  registry: NodeRegistry;
  feed: EventFeed;
  logger: Logger;
  /** What this HQ runs: the build its followers are brought to. */
  build?: BuildInfo;
  selfUpdate?: HubSelfUpdate;
  /** The language a notice's reason is written in: hub.json's, as its chat channels use. */
  i18n?: BossTranslator;
  /** Whether a Leader on `ancestor` can fast-forward to `descendant`; HQ's Git history by default. */
  isAncestor?: (ancestor: string, descendant: string) => Promise<boolean>;
  intervalMs?: number;
  now?: () => number;
}

/** A job its worker left unconfirmed this long, with no Leader confirming it since, is a failure to report. */
const UNCONFIRMED_GRACE_MS = 60_000;

/**
 * Leaders that follow HQ's updates (ADR-0042).
 *
 * For each User who switched it on, once HQ runs a clean build other than the one they
 * switched it on at, each of their Leaders behind that build is updated to it, once, as the
 * Leaders view's Update would update it. That waits for the Leader that shares HQ's
 * checkout, which HQ's own update brings, to run the build first; while it does not, no
 * other Leader moves. A Leader that is offline is updated when it is back. A Leader ahead of
 * HQ, or on other history, is left alone. Nothing is retried: a failure, or a Leader that
 * cannot take an update, is sent to its owner as one notice with a category of its own.
 */
export class LeaderFollow {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  /** Leaders whose update is being asked for right now. */
  private readonly starting = new Set<string>();
  private readonly ancestry = new Map<string, boolean>();
  private readonly logger: Logger;
  private readonly now: () => number;

  constructor(private readonly options: LeaderFollowOptions) {
    this.logger = options.logger.child({ component: 'leader-follow' });
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs ?? 5_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look at every following User's Leaders. A call while one runs shares it. */
  tick(): Promise<void> {
    this.running ??= this.run()
      .catch((error: unknown) => this.logger.warn('could not bring Leaders along after HQ\'s update', { error: describeError(error) }))
      .finally(() => { this.running = null; });
    return this.running;
  }

  /**
   * The Leaders an update of HQ to `target` would bring along afterwards: every following
   * User's, or only `userId`'s, behind `target` and not sharing HQ's checkout.
   */
  async followers(target: string, userId?: string): Promise<string[]> {
    const shared = this.sharedLeader();
    const names: string[] = [];
    for (const user of this.options.store.usersFollowingHub()) {
      if (user.auto_update_since === target || userId !== undefined && user.id !== userId) continue;
      for (const row of this.options.store.listNodes(user.id)) {
        const build = this.options.registry.node(row.name)?.build;
        if (row.name === shared || !build?.commit || build.commit === target) continue;
        if (await this.behind(build.commit, target)) names.push(row.name);
      }
    }
    return names;
  }

  private async run(): Promise<void> {
    this.reportFailures();
    const { build, store } = this.options;
    if (!build?.commit || build.dirty || this.options.selfUpdate?.active) return;
    const target = build.commit;
    // Switched on at this very build: they asked for the next one.
    const users = store.usersFollowingHub().filter((user) => user.auto_update_since !== target);
    if (users.length === 0) return;
    const shared = this.sharedLeader();
    if (shared !== null && !this.runs(shared, target)) return;
    const work: Array<Promise<void>> = [];
    for (const user of users) {
      for (const row of store.listNodes(user.id)) {
        if (row.name === shared || row.auto_update_build === target || this.starting.has(row.name)) continue;
        work.push(this.consider(user, row.name, target));
      }
    }
    await Promise.all(work);
  }

  /** Brings one Leader to `target` if it is behind and has not been tried, or says why it cannot. */
  private async consider(user: UserRow, node: string, target: string): Promise<void> {
    const { registry, store } = this.options;
    // Offline, or still telling HQ what it has: decided once it is back.
    if (!registry.updateReady(node)) return;
    const info = registry.node(node);
    if (!info) return;
    if (info.build.commit === target && !info.build.dirty) return store.setAutoUpdateBuild(node, target);
    // An update under way, or waiting to be confirmed, is decided once it ends.
    if (info.update && !updateFinished(info.update.stage)) return;
    // Any update to this build counts, the Operator's own included: never a second try.
    if (info.update?.target_commit === target) return store.setAutoUpdateBuild(node, target);
    if (!registry.supports(node, 'node.update')) {
      store.setAutoUpdateBuild(node, target);
      return this.notify(user.id, node, target, 'nodeUpdate.unsupported');
    }
    // Ahead of HQ, on other history, or of no known build: an update could only fail.
    if (!info.build.commit || !(await this.behind(info.build.commit, target))) return store.setAutoUpdateBuild(node, target);
    if (this.starting.has(node)) return;
    this.starting.add(node);
    store.setAutoUpdateBuild(node, target);
    try {
      const started = await startNodeUpdate(this.options, node, user.id, { auto: true });
      if ('update' in started) this.logger.info('started a Leader update after HQ\'s', { node, target, update_id: started.update.update_id });
    } catch (error) {
      // It went away, or HQ began updating itself: nothing reached it, so it is tried again.
      if (error instanceof NodeOfflineError || error instanceof NodeUpdateRefused && error.code === 'hub_updating') {
        store.setAutoUpdateBuild(node, null);
        return;
      }
      // Someone else's update got there first, or the Leader is no longer this User's.
      if (error instanceof NodeUpdateRefused && ['update_running', 'unknown_node', 'unknown_build'].includes(error.code)) return;
      this.logger.warn('a Leader update after HQ\'s did not start', { node, target, error: describeError(error) });
      this.notify(user.id, node, target, error instanceof NodeUpdateRefused && error.key ? error.key : 'nodeUpdate.failed');
    } finally {
      this.starting.delete(node);
    }
  }

  /** Each automatic update that failed, or that its Leader never confirmed, is sent to its owner once. */
  private reportFailures(): void {
    const { store } = this.options;
    const now = this.now();
    for (const job of store.nodeUpdates()) {
      if (!job.auto || job.reported) continue;
      const unconfirmed = job.stage === 'unconfirmed' && now - job.updated_at >= UNCONFIRMED_GRACE_MS;
      if (job.stage !== 'failed' && !unconfirmed) continue;
      const owner = store.node(job.node)?.owner_id;
      if (!owner || !store.markNodeUpdateReported(job.node, job.update_id)) continue;
      this.notify(owner, job.node, job.target_commit, job.stage === 'failed' ? job.error_key ?? 'nodeUpdate.failed' : 'web.updates.stages.unconfirmed');
    }
  }

  /**
   * The notice, in the feed of the Leader's owner under the Leader's name, which their page's
   * activity and their chat channels show beside it.
   */
  private notify(owner: string, node: string, target: string, reason: MessageKey): void {
    const i18n = this.options.i18n ?? english;
    const params = { commit: target.slice(0, 12) };
    this.options.feed.publishEvent(node, owner, event({
      type: 'notice', session_id: null, level: 'error', request_id: null,
      text: english.t(AUTO_UPDATE_NOTICE, { ...params, reason: english.t(reason) }),
      key: AUTO_UPDATE_NOTICE, params: { ...params, reason: i18n.t(reason) },
    }), this.now());
    this.logger.warn('a Leader did not follow HQ\'s update', { node, target, reason });
  }

  /** The Leader that runs from HQ's own checkout, which HQ's update brings with it. */
  private sharedLeader(): string | null {
    const token = this.options.selfUpdate?.sharedLeaderToken?.() ?? null;
    return token ? this.options.store.nodeByTokenHash(token)?.name ?? null : null;
  }

  /** Connected, its inventory read, and running the clean build. */
  private runs(node: string, commit: string): boolean {
    const build = this.options.registry.node(node)?.build;
    return this.options.registry.updateReady(node) && build?.commit === commit && !build.dirty;
  }

  private async behind(commit: string, target: string): Promise<boolean> {
    const key = `${commit}..${target}`;
    const known = this.ancestry.get(key);
    if (known !== undefined) return known;
    const answer = await (this.options.isAncestor ?? isAncestor)(commit, target);
    this.ancestry.set(key, answer);
    return answer;
  }
}
