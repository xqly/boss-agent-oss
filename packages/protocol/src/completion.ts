import type { ControlEvent } from './control.js';
import type { SessionOrigin } from './session.js';

/** A Turn result, independent of how the agent delivered it. Unknown metrics stay null. */
export interface TurnCompletion {
  result: string | null;
  is_error: boolean;
  interrupted: boolean;
  duration_ms: number | null;
  cost_usd: number | null;
}

/**
 * Every result consumer uses the same rule. A state-only settlement does not repeat
 * a separately delivered result. Only older Nodes need the origin compatibility
 * fallback; an explicit completion marker always takes precedence.
 */
export function turnCompletion(event: ControlEvent, legacyOrigin?: SessionOrigin | null): TurnCompletion | null {
  if (event.type === 'turn.completed') return {
    result: event.result, is_error: event.is_error, interrupted: event.interrupted,
    duration_ms: event.duration_ms, cost_usd: event.cost_usd,
  };
  if (event.type !== 'session.settled' || !(event.completion ?? legacyOrigin !== 'daemon')) return null;
  return {
    result: event.summary,
    is_error: event.outcome === 'failed' || event.outcome === 'interrupted',
    interrupted: event.outcome === 'interrupted',
    duration_ms: null, cost_usd: null,
  };
}
