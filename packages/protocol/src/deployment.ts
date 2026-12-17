/** Identity of the files that were built, captured once when a process starts. */
export interface BuildInfo {
  commit: string | null;
  dirty: boolean;
}

export const UNKNOWN_BUILD: BuildInfo = { commit: null, dirty: true };
export const COMMIT_ID = /^[a-f0-9]{40}$/;
export const UPDATE_ID = /^[a-f0-9-]{36}$/;
export const UPDATE_STAGES = ['preparing', 'downloading', 'installing', 'checking', 'restarting', 'verifying', 'unconfirmed', 'succeeded', 'failed'] as const;
export type UpdateStage = typeof UPDATE_STAGES[number];
export const UPDATE_ERRORS = ['busy', 'maintenance', 'unsupported', 'sharedCheckout', 'dirty', 'diverged', 'locked', 'wrongCheckout', 'source', 'failed', 'interrupted', 'otherBuild'] as const;
export type UpdateErrorKey = `nodeUpdate.${typeof UPDATE_ERRORS[number]}`;

export interface UpdateProgress {
  update_id: string;
  stage: UpdateStage;
  seq: number;
  error_key: UpdateErrorKey | null;
}

export interface NodeUpdate extends UpdateProgress {
  node: string;
  target_commit: string;
  created_at: number;
  updated_at: number;
  /** HQ started it on its own, after updating itself (ADR-0042), rather than its owner. */
  auto?: boolean;
  /** Its failure has been sent to the owner; once is enough. */
  reported?: boolean;
}

export function validBuild(value: unknown): value is BuildInfo {
  const b = value as BuildInfo | null;
  return !!b && typeof b.dirty === 'boolean' && (b.commit === null || typeof b.commit === 'string' && COMMIT_ID.test(b.commit));
}

export function validUpdateProgress(value: unknown): value is UpdateProgress {
  const p = value as UpdateProgress | null;
  return !!p && typeof p.update_id === 'string' && UPDATE_ID.test(p.update_id)
    && UPDATE_STAGES.includes(p.stage) && Number.isSafeInteger(p.seq) && p.seq >= 0
    && (p.error_key === null || UPDATE_ERRORS.some((key) => p.error_key === `nodeUpdate.${key}`));
}

export function updateFinished(stage: UpdateStage): boolean {
  return stage === 'succeeded' || stage === 'failed';
}
