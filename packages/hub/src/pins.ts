import { describeError, isSessionArchived } from '@boss/protocol';
import type { Logger, SessionSummary } from '@boss/protocol';
import type { NodeRegistry } from './registry.js';
import type { HubSession, HubState } from './state.js';
import type { HubStore } from './store.js';
import type { FeedFrame } from './wire.js';

/**
 * The Sessions a User keeps at hand (ADR-0059): which they are, in the order they were pinned,
 * and what each was when the Hub last knew. Its own picture forgets what a pin must still show:
 * the Sessions of a Node that is away once the Hub restarts, and one that ended a day ago.
 */

export interface PinnedSession {
  node: string;
  session_id: string;
  pinned_at: number;
  session: HubSession;
}

/** A User's pinned Sessions in their order, archived ones among them: each as it is now, else as it was last known. */
export function pinnedSessions(store: HubStore, state: HubState, userId: string): PinnedSession[] {
  return store.pins(userId).map(({ node, session_id, pinned_at, session }) => ({
    node, session_id, pinned_at,
    session: state.session(node, session_id) ?? state.describeSummary(node, JSON.parse(session) as SessionSummary),
  }));
}

export interface PinKeeperDeps {
  store: HubStore;
  state: HubState;
  registry: NodeRegistry;
  logger: Logger;
  /** Tells the User's open pages. */
  changed: (userId: string) => void;
}

/** Keeps what the Hub last knew of each pinned Session, from the events as they pass and from a Node that is back. */
export class PinKeeper {
  constructor(private readonly deps: PinKeeperDeps) {}

  /** A frame of the feed: the Hub's picture has already taken it in. */
  onFeed(frame: FeedFrame, owner: string): void {
    if (frame.t === 'node.status') {
      if (frame.online && frame.resynced) void this.readAgain(frame.node, owner);
    } else if (frame.t === 'event' && frame.seq !== null && 'session_id' in frame.event && frame.event.session_id) {
      const { node, event: { session_id: sessionId } } = frame;
      if (this.deps.store.pin(node, sessionId)) this.remember(node, sessionId);
    }
  }

  /** False when the Hub's picture does not have it. */
  private remember(node: string, sessionId: string): boolean {
    const session = this.deps.state.summary(node, sessionId);
    if (session) this.deps.store.rememberPin(node, sessionId, JSON.stringify(session));
    return session !== null;
  }

  /**
   * A Node is back with its inventory, which leaves out what was archived or ended long ago. A
   * pinned Session that was neither when it was last known, and is not there, is asked for.
   */
  private async readAgain(node: string, owner: string): Promise<void> {
    const { store, registry, logger, changed } = this.deps;
    for (const pin of store.pins(owner).filter((row) => row.node === node)) {
      if (this.remember(node, pin.session_id)) continue;
      const last = JSON.parse(pin.session) as SessionSummary;
      if (last.state === 'exited' || isSessionArchived(last)) continue;
      try {
        const { session } = await registry.query(node, { kind: 'history', sessionId: pin.session_id });
        if (store.node(node)?.owner_id !== owner) return;
        // A Node that started over has none of its old Sessions, and nothing there can be opened.
        if (session ? store.rememberPin(node, pin.session_id, JSON.stringify(session)) : store.removePin(node, pin.session_id)) changed(owner);
      } catch (error) {
        logger.debug('a pinned Session could not be read again', { node, session_id: pin.session_id, error: describeError(error) });
        return;
      }
    }
  }
}
