import { AGENT_AUTO_UPDATE_NOTICE, describeError, event } from '@boss/protocol';
import type { AgentJob, AgentReport, Logger, NodeReport } from '@boss/protocol';
import { english } from '@boss/i18n';
import type { BossTranslator, MessageKey } from '@boss/i18n';
import type { EventFeed } from './feed.js';
import type { NodeRegistry } from './registry.js';
import type { HubStore } from './store.js';

export type AgentUpdateMode = 'off' | 'remind' | 'auto';
export const AGENT_UPDATE_MODES: readonly AgentUpdateMode[] = ['off', 'remind', 'auto'];
export const DEFAULT_AGENT_UPDATE_MODE: AgentUpdateMode = 'remind';

export interface AgentFollowOptions {
  store: HubStore;
  registry: NodeRegistry;
  feed: EventFeed;
  logger: Logger;
  /** The language a notice's reason is written in: hub.json's, as its chat channels use. */
  i18n?: BossTranslator;
  intervalMs?: number;
  /** How often a running update is read, and for how long. */
  watchEveryMs?: number;
  watchForMs?: number;
  now?: () => number;
}

const NAMES: Readonly<Record<string, string>> = { claude: 'Claude Code', codex: 'Codex' };

/**
 * Agents kept updated by HQ (ADR-0050), for each User whose agent updates are set to
 * Automatic, as Orca's Auto-update keeps its CLIs: an agent with a newer release is
 * updated on its Leader when no intern on it is at work, the way the Agents page's
 * Update does it. Each release is tried once per agent; one that fails is sent to the
 * owner as one notice of the Automatic updates category. Reminder and Off update nothing.
 */
export class AgentFollow {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  /** `node\0kind\0version` tried already, so one release is asked for once. */
  private readonly tried = new Set<string>();
  private readonly watching = new Set<string>();
  private readonly logger: Logger;
  private readonly now: () => number;

  constructor(private readonly options: AgentFollowOptions) {
    this.logger = options.logger.child({ component: 'agent-follow' });
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs ?? 10 * 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass over every User who keeps their agents updated. Resolves once its requests are made. */
  tick(): Promise<void> {
    this.running ??= this.pass().catch((error: unknown) => {
      this.logger.warn('could not update agents', { error: describeError(error) });
    }).finally(() => { this.running = null; });
    return this.running;
  }

  private async pass(): Promise<void> {
    const { store, registry } = this.options;
    for (const user of store.usersUpdatingAgents()) {
      for (const node of store.listNodes(user.id)) {
        if (!registry.isOnline(node.name) || !registry.supports(node.name, 'agents.manage')) continue;
        const report = parseReport(store.nodeStatus(node.name)?.report ?? null);
        for (const agent of report?.agents ?? []) {
          if (!wantsUpdate(agent)) continue;
          const key = `${node.name}\0${agent.kind}\0${agent.latest}`;
          if (this.tried.has(key) || this.watching.has(`${node.name}\0${agent.kind}`)) continue;
          this.tried.add(key);
          await this.update(user.id, node.name, agent);
        }
      }
    }
  }

  private async update(owner: string, node: string, agent: AgentReport): Promise<void> {
    const { registry } = this.options;
    let reply;
    try {
      reply = await registry.query(node, { kind: 'agents', change: { action: 'update', kind: agent.kind }, automatic: true }, 30_000);
    } catch (error) {
      // Offline or slow: asked again at the next pass.
      this.tried.delete(`${node}\0${agent.kind}\0${agent.latest}`);
      this.logger.debug('could not ask for an agent update', { node, agent: agent.kind, error: describeError(error) });
      return;
    }
    if (reply.error) {
      // An intern on it is at work: the next pass asks again, when it may not be.
      if (reply.error.key === 'agentJob.inUse' || reply.error.key === 'agentJob.busy') {
        this.tried.delete(`${node}\0${agent.kind}\0${agent.latest}`);
        return;
      }
      this.notify(owner, node, agent, reply.error.key as MessageKey, reply.error.params);
      return;
    }
    const job = reply.state?.agents.find((entry) => entry.kind === agent.kind)?.job ?? null;
    if (job) void this.watch(owner, node, agent, job.id);
  }

  /** Reads the update until it finishes; a failure is sent once. */
  private async watch(owner: string, node: string, agent: AgentReport, jobId: string): Promise<void> {
    const slot = `${node}\0${agent.kind}`;
    this.watching.add(slot);
    const until = this.now() + (this.options.watchForMs ?? 50 * 60_000);
    try {
      while (this.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, this.options.watchEveryMs ?? 15_000).unref());
        let job: AgentJob | null = null;
        try {
          const reply = await this.options.registry.query(node, { kind: 'agents' }, 30_000);
          job = reply.state?.agents.find((entry) => entry.kind === agent.kind)?.job ?? null;
        } catch {
          continue;
        }
        if (!job || job.id !== jobId || job.stage === 'succeeded' || job.stage === 'cancelled') return;
        if (job.stage === 'failed') {
          this.notify(owner, node, agent, (job.error?.key ?? 'agentJob.failed') as MessageKey, job.error?.params ?? {});
          return;
        }
      }
    } finally {
      this.watching.delete(slot);
    }
  }

  /** The notice, in the feed of the Leader's owner under the Leader's name. */
  private notify(owner: string, node: string, agent: AgentReport, reason: MessageKey, params: Record<string, string>): void {
    const i18n = this.options.i18n ?? english;
    const base = { agent: NAMES[agent.kind] ?? agent.kind, version: agent.latest ?? '' };
    const values = { agent: base.agent, error: '', host: '', directory: '', command: '', size: '', ...params };
    this.options.feed.publishEvent(node, owner, event({
      type: 'notice', session_id: null, level: 'error', request_id: null,
      text: english.t(AGENT_AUTO_UPDATE_NOTICE, { ...base, reason: english.t(reason, values) }),
      key: AGENT_AUTO_UPDATE_NOTICE, params: { ...base, reason: i18n.t(reason, values) },
    }), this.now());
    this.logger.warn('an agent did not update itself', { node, agent: agent.kind, version: agent.latest, reason });
  }
}

/** A newer release is known, nothing is under way, and the Leader runs the agent. */
export function wantsUpdate(agent: AgentReport): boolean {
  if (!agent.available || !agent.version || !agent.latest || agent.job) return false;
  const version = /(\d+\.\d+\.\d+)/.exec(agent.version)?.[1];
  return !!version && newer(agent.latest, version);
}

/** Whether `a` is a later `x.y.z` than `b`. */
export function newer(a: string, b: string): boolean {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference > 0;
  }
  return false;
}

function parseReport(text: string | null): NodeReport | null {
  if (!text) return null;
  try { return JSON.parse(text) as NodeReport; } catch { return null; }
}
