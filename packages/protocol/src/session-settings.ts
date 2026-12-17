import type { AgentOptions } from './agent-options.js';
import type { SessionSummary } from './session.js';

/** Explicit, session-local choices. Omitted fields retain the saved choice. */
export interface SessionSettingsPatch {
  model?: string;
  reasoning_effort?: string;
  work_mode?: string;
  mode?: string;
}

export interface SettingsOperation {
  command_id: string;
  operation_id?: string;
  phase: 'validating' | 'interrupting' | 'stopping' | 'saved' | 'failed';
  error?: string;
}

export interface SessionSettingsSnapshot {
  session: SessionSummary;
  revision: number;
  active_turn_id: string | null;
  queued: number;
  operation: SettingsOperation | null;
  modes: string[];
  options: AgentOptions | null;
}

export const SETTINGS_FIELDS = ['model', 'reasoning_effort', 'work_mode', 'mode'] as const;

export function validSettingsPatch(value: unknown): value is SessionSettingsPatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([key, word]) => (SETTINGS_FIELDS as readonly string[]).includes(key)
    // eslint-disable-next-line no-control-regex -- Validation deliberately rejects control characters.
    && typeof word === 'string' && !!word.trim() && word.length <= 2000 && !/[\u0000-\u001f\u007f]/.test(word));
}

export function validSettingsOperationId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}
