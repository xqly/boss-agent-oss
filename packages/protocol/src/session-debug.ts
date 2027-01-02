import type { ControlEvent } from './control.js';
import type { Logger, LogLevel } from './logging.js';
import type { SessionSummary } from './session.js';

/** Resolve after child fields have been bound, before either stderr or the sink sees them. */
export function withSessionDebugIds(logger: Logger, resolve: (sessionId: string, node?: string) => string | undefined): Logger {
  const build = (bound: Record<string, unknown>): Logger => {
    const write = (level: LogLevel, message: string, fields?: Record<string, unknown>) => {
      const merged = { ...bound, ...fields };
      if (typeof merged.session_id === 'string') {
        try {
          const id = resolve(merged.session_id, typeof merged.node === 'string' ? merged.node : undefined);
          if (id) merged.debug_id = id;
        } catch {
          // Diagnostics must still work when their database or cache is unavailable.
        }
      }
      logger[level](message, merged);
    };
    return {
      debug: (message, fields) => write('debug', message, fields),
      info: (message, fields) => write('info', message, fields),
      warn: (message, fields) => write('warn', message, fields),
      error: (message, fields) => write('error', message, fields),
      child: (fields) => build({ ...bound, ...fields }),
    };
  };
  return build({});
}

/** The small set of milestones useful in each service's log; never copy event payloads. */
export function logSessionLifecycle(logger: Logger, event: ControlEvent, node?: string): void {
  if (!['session.created', 'turn.started', 'turn.completed', 'session.settled', 'session.exited'].includes(event.type)) return;
  if (!('session_id' in event) || !event.session_id) return;
  logger.info('Session lifecycle', {
    event: event.type, session_id: event.session_id,
    ...(event.debug_id ? { debug_id: event.debug_id } : {}),
    ...(node ? { node } : {}),
    ...('turn_id' in event ? { turn_id: event.turn_id } : {}),
  });
}

/** A gateway learns identities from its Runtime, including historical sessions queried later. */
export class SessionDebugIndex {
  private readonly ids = new Map<string, string>();
  get(sessionId: string): string | undefined { return this.ids.get(sessionId); }
  clear(): void { this.ids.clear(); }

  observe(event: ControlEvent): void {
    if ('session_id' in event && event.session_id && event.debug_id) this.ids.set(event.session_id, event.debug_id);
    if (event.type === 'inventory.result' || event.type === 'sessions.result') {
      for (const session of event.sessions) this.remember(session);
    } else if (event.type === 'search.result') {
      for (const hit of event.hits) this.remember(hit.session);
    } else if ('session' in event && event.session) this.remember(event.session);
  }

  private remember(session: SessionSummary): void {
    if (session.debug_id) this.ids.set(session.session_id, session.debug_id);
  }
}
