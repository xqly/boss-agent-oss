import { randomUUID } from 'node:crypto';
import { command, updateFinished } from '@boss/protocol';
import type { BuildInfo, NodeUpdate } from '@boss/protocol';
import type { MessageKey } from '@boss/i18n';
import { NodeOfflineError } from './registry.js';
import type { NodeRegistry } from './registry.js';
import type { HubSelfUpdate } from './self-update.js';
import type { HubStore } from './store.js';

/** Why a Leader's update did not start: what the Client API answers, and the catalog key that says it. */
export class NodeUpdateRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly key?: MessageKey,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'NodeUpdateRefused';
  }
}

export interface NodeUpdateDeps {
  registry: NodeRegistry;
  store: HubStore;
  /** What this HQ runs: the build every Leader update targets. */
  build?: BuildInfo;
  selfUpdate?: HubSelfUpdate;
}

export type NodeUpdateStart = { update: NodeUpdate } | { already_current: true };

/** Silence means uncertainty, never permission to start a second updater. */
export function updateView(job: NodeUpdate): NodeUpdate {
  return !updateFinished(job.stage) && Date.now() - job.updated_at > 60_000 ? { ...job, stage: 'unconfirmed' } : job;
}

/**
 * Starts one Leader's update to the build HQ runs: what the Leaders view's Update does, and
 * what HQ does on its own for a User whose Leaders follow its updates (ADR-0042), so both
 * meet the same refusals. The caller has checked that the Leader is `ownerId`'s; that is
 * checked again after the one wait. An offline Leader throws NodeOfflineError, and one that
 * does not answer QueryTimeoutError.
 */
export async function startNodeUpdate(deps: NodeUpdateDeps, node: string, ownerId: string, options: { auto?: boolean } = {}): Promise<NodeUpdateStart> {
  const { registry, store, build } = deps;
  if (!registry.isOnline(node)) throw new NodeOfflineError(node);
  if (!registry.supports(node, 'node.update')) throw new NodeUpdateRefused(409, 'update_unsupported', '', 'nodeUpdate.unsupported');
  if (!build?.commit || build.dirty) throw new NodeUpdateRefused(409, 'unknown_build', '', 'web.updates.noBuild');
  const current = registry.node(node)!;
  if (current.build.commit === build.commit && !current.build.dirty) return { already_current: true };
  const previous = store.nodeUpdate(node);
  if (previous && !updateFinished(previous.stage)) throw new NodeUpdateRefused(409, 'update_running', '', 'nodeUpdate.maintenance', { update: updateView(previous) });
  const inventory = await registry.query(node, 'inventory');
  if (!registry.supports(node, 'runtime.pinned') && (inventory.approvals.length || inventory.sessions.some((session) => ['working', 'parked'].includes(session.state)))) {
    throw new NodeUpdateRefused(409, 'node_busy', '', 'nodeUpdate.busy');
  }
  if (store.node(node)?.owner_id !== ownerId) throw new NodeUpdateRefused(404, 'unknown_node', 'no such Node');
  // Its worker would download from a Hub about to restart. Checked after the await, next to the write.
  if (deps.selfUpdate?.active) throw new NodeUpdateRefused(409, 'hub_updating', '', 'web.updates.hubUpdating');
  const now = Date.now();
  const job: NodeUpdate = {
    node, update_id: randomUUID(), target_commit: build.commit, stage: 'preparing', seq: 0,
    error_key: null, created_at: now, updated_at: now, ...(options.auto ? { auto: true } : {}),
  };
  if (!store.beginNodeUpdate(job)) throw new NodeUpdateRefused(409, 'update_running', '', 'nodeUpdate.maintenance');
  try {
    registry.send(node, command({ type: 'node.update', update_id: job.update_id, commit: job.target_commit }));
  } catch (error) {
    store.progressNodeUpdate(node, { ...job, seq: 1, stage: 'failed', error_key: 'nodeUpdate.interrupted' });
    throw error;
  }
  return { update: job };
}
