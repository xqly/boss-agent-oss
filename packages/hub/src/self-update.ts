import type { MessageKey } from '@boss/i18n';
import type { BuildInfo, UpdateStage } from '@boss/protocol';

/**
 * The Hub updating itself from origin/main. The Hub package only describes it: the
 * CLI composer supplies the implementation, which owns Git, the package manager and
 * the service manager, as it does for a Node's own updates.
 */

/** Why a check, a start or a job did not go through: `hubUpdate.<name>` in the catalog. */
export const HUB_UPDATE_ERRORS = [
  'unsupported', 'notService', 'running', 'nodeUpdating', 'dirty', 'detached', 'diverged', 'locked', 'wrongCheckout',
  'pnpmMissing', 'fetchFailed', 'targetMoved', 'installFailed', 'buildFailed', 'restartFailed', 'changed', 'wrongBuild',
  'interrupted', 'failed', 'nodeBusy', 'nodeUnavailable', 'nodeWrongBuild', 'nodeUnconfirmed',
] as const;
export type HubUpdateErrorKey = `hubUpdate.${typeof HUB_UPDATE_ERRORS[number]}`;

export function isHubUpdateErrorKey(value: unknown): value is HubUpdateErrorKey {
  return typeof value === 'string' && value.startsWith('hubUpdate.')
    && (HUB_UPDATE_ERRORS as readonly string[]).includes(value.slice('hubUpdate.'.length));
}

export interface HubUpdateCommit {
  commit: string;
  subject: string;
}

/** What one update would deploy, as of `checked_at`. */
export interface HubUpdateCheck {
  /** What this Hub process runs. */
  build: BuildInfo;
  /** The checkout's branch; an update switches it to main. Null when detached. */
  branch: string | null;
  /** origin/main, freshly fetched. */
  target: HubUpdateCommit;
  /** Commits, merges aside, between what runs and the target. */
  behind: number;
  /** The newest of them, at most 20. */
  commits: HubUpdateCommit[];
  /** The Hub and every participating local component run the clean target build. */
  current: boolean;
  /** A Node service on this machine runs from the same checkout and joins the update. */
  shared_node: boolean;
  local_node?: { build: BuildInfo; runtime_build: BuildInfo };
  checked_at: number;
}

/** The latest job. Stages are a Node update's; only `succeeded` and `failed` are final. */
export interface HubUpdateView {
  update_id: string;
  from_commit: string | null;
  target_commit: string;
  stage: UpdateStage;
  error_key: HubUpdateErrorKey | null;
  requested_by: string;
  shared_node: boolean;
  includes_node?: boolean;
  created_at: number;
  updated_at: number;
}

export interface HubUpdateStatus {
  build: BuildInfo;
  supported: boolean;
  /** Why `supported` is false. */
  reason_key: HubUpdateErrorKey | null;
  update: HubUpdateView | null;
}

export type HubUpdateStarted = { update: HubUpdateView } | { already_current: true };

export interface HubSelfUpdate {
  /** An update is starting or under way. Node updates wait for it, as it waits for them. */
  readonly active: boolean;
  status(): Promise<HubUpdateStatus>;
  check(): Promise<HubUpdateCheck>;
  /** `commit` must be the target of a recent check. */
  start(commit: string, requestedBy: string): Promise<HubUpdateStarted>;
  /**
   * The token hash of the Leader that runs from this Hub's own checkout and updates with
   * it, as the last check or job found it; null while none is known.
   */
  sharedLeaderToken?(): string | null;
}

/** Only catalog-backed refusals cross the API; never a command's output. */
export class HubUpdateError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly key: MessageKey,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(key);
    this.name = 'HubUpdateError';
  }
}
