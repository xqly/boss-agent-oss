import { randomBytes } from 'node:crypto';
import { NODE_STATUS_CATEGORY, NotificationGate, QUERY_RESULT_TYPES, event, isShellViewerEvent, type ControlEvent } from '@boss/protocol';
import type { HubStore } from './store.js';
import type { EventEnvelope, FeedFrame, NodeStatusFrame, SessionReadFrame } from './wire.js';

/**
 * The Hub's feed: every Node's events, merged, numbered, and kept in a bounded,
 * persistent buffer, whether or not a client is listening.
 *
 * Deliberately not a log. Each Node keeps the durable record of its own Sessions; the
 * feed restores recent activity when a page opens and bridges a client's reconnect.
 * A client asking for more than it holds — or from another Hub process, which the
 * epoch gives away — is told to `resync`: re-fetch the current state, then go live.
 * Restored frames use this process's epoch, so a restart still prompts that resync.
 *
 * Each frame is stamped with the User who owned its Node when it was published, and is
 * only ever handed to them (ADR-0012). Stamped then rather than looked up on replay,
 * so a name another User enrols later never inherits the old owner's history. The
 * sequence numbers are shared by everyone, so their gaps say how busy the Hub is —
 * and nothing more.
 *
 * Each frame also carries the category of the message it makes (ADR-0044), named here
 * because only the feed sees every event in order: who started a Turn, what a decided
 * request had asked, and what goes on once a Turn has ended (ADR-0052), come from events
 * a page may no longer hold.
 */

export interface FeedReplay {
  hub_epoch: string;
  frames: FeedFrame[];
  /** Pass this back as `since` to continue. */
  next: number;
  /** The client's picture may have holes. Re-fetch before trusting it. */
  resync: boolean;
}

/** Progress that is shown live and never kept: the whole of it arrives again on `turn.output`. */
const LIVE_ONLY = new Set<ControlEvent['type']>(['turn.delta', 'turn.activity']);


interface Kept {
  frame: FeedFrame;
  owner: string;
}

export type FeedSubscriber = (frame: FeedFrame, owner: string) => void;

export class EventFeed {
  readonly epoch = randomBytes(6).toString('base64url');
  private lastSeq = 0;
  private readonly buffer: Kept[] = [];
  private readonly subscribers = new Set<FeedSubscriber>();
  private readonly categories = new NotificationGate();

  constructor(
    private readonly capacity: number,
    private readonly onSubscriberError: (error: unknown) => void = () => {},
    private readonly store?: HubStore,
  ) {
    if (store) {
      const saved = store.loadFeed(capacity);
      this.lastSeq = saved.seq;
      for (const row of saved.frames) {
        const frame = this.categorise(JSON.parse(row.frame) as FeedFrame);
        this.buffer.push({ frame: { ...frame, seq: row.seq, hub_epoch: this.epoch }, owner: row.owner_id });
      }
    }
  }

  /** The newest sequence number handed out; 0 before the first. */
  get seq(): number {
    return this.lastSeq;
  }

  /** Publishes a Node's event. Returns what was sent, or null for a query reply. */
  publishEvent(node: string, owner: string, controlEvent: ControlEvent, receivedAt = Date.now(), historical = false): EventEnvelope | null {
    // Replies to a query the Hub itself made belong to whoever asked, not to the feed,
    // and so does what a Shell prints, which belongs to one viewer (ADR-0024).
    if (QUERY_RESULT_TYPES.has(controlEvent.type) || isShellViewerEvent(controlEvent.type)) return null;
    const live = LIVE_ONLY.has(controlEvent.type);
    this.categories.observe(controlEvent, node);
    const envelope: EventEnvelope = {
      t: 'event',
      ...(historical ? { historical: true } : {}),
      seq: live ? null : ++this.lastSeq,
      hub_epoch: this.epoch,
      node,
      received_at: receivedAt,
      event: controlEvent,
      ...this.stamp(controlEvent, node),
    };
    if (!live && !this.keep(envelope, owner)) { this.lastSeq--; return null; }
    this.fanOut(envelope, owner);
    return envelope;
  }

  publishStatus(node: string, owner: string, online: boolean, resynced: boolean, receivedAt = Date.now()): NodeStatusFrame {
    const frame: NodeStatusFrame = {
      t: 'node.status',
      seq: ++this.lastSeq,
      hub_epoch: this.epoch,
      node,
      received_at: receivedAt,
      online,
      resynced,
      category: NODE_STATUS_CATEGORY,
    };
    this.keep(frame, owner);
    this.fanOut(frame, owner);
    return frame;
  }

  publishRead(node: string, owner: string, sessionId: string, resultId: string): SessionReadFrame {
    const frame: SessionReadFrame = {
      t: 'session.read', seq: ++this.lastSeq, hub_epoch: this.epoch, node,
      session_id: sessionId, result_id: resultId, received_at: Date.now(),
    };
    this.keep(frame, owner);
    this.fanOut(frame, owner);
    return frame;
  }

  /** The newest retained frames of one User, oldest first, with a cursor for going live. */
  recent(owner: string, limit = this.capacity): FeedReplay {
    const frames = this.buffer.filter((kept) => kept.owner === owner).map((kept) => kept.frame);
    return {
      hub_epoch: this.epoch,
      frames: frames.slice(Math.max(0, frames.length - limit)),
      next: this.lastSeq,
      resync: false,
    };
  }

  /**
   * What of `owner`'s followed `since`. `epoch`, when the client supplies it, is the one
   * its `since` came from; a mismatch means a different Hub process numbered it.
   */
  since(since: number, owner: string, options: { epoch?: string | null; limit?: number } = {}): FeedReplay {
    const limit = options.limit ?? Number.POSITIVE_INFINITY;
    const oldest = this.buffer[0]?.frame.seq ?? this.lastSeq + 1;
    const foreignEpoch = options.epoch != null && options.epoch !== this.epoch;
    // Everything after `since` must still be here: the first one we would send is since+1.
    const tooOld = since + 1 < oldest;
    const fromTheFuture = since > this.lastSeq;
    if (foreignEpoch || tooOld || fromTheFuture || !Number.isInteger(since) || since < 0) {
      return { hub_epoch: this.epoch, frames: [], next: this.lastSeq, resync: true };
    }
    const frames: FeedFrame[] = [];
    // `next` moves past other Users' frames too, so a client never re-reads them.
    let next = since;
    for (const kept of this.buffer) {
      if ((kept.frame.seq as number) <= since) continue;
      if (frames.length >= limit) break;
      next = kept.frame.seq as number;
      if (kept.owner === owner) frames.push(kept.frame);
    }
    return { hub_epoch: this.epoch, frames, next, resync: false };
  }

  /** Returns an unsubscribe function. */
  subscribe(handler: FeedSubscriber): () => void {
    this.subscribers.add(handler);
    return () => {
      this.subscribers.delete(handler);
    };
  }

  /** What only HQ can say of an event, having seen every one before it. */
  private stamp(controlEvent: ControlEvent, node: string): Pick<EventEnvelope, 'category' | 'running'> {
    const running = this.categories.running(controlEvent, node);
    return { category: this.categories.category(controlEvent, node), ...(running > 0 ? { running } : {}) };
  }

  /**
   * A kept frame read back; it also teaches the gate what came before. An older HQ gave no
   * category, or called every word an agent said output (ADR-0052), so those are named
   * again. Any other stamp stands: what it was made from may no longer be kept.
   */
  private categorise(frame: FeedFrame): FeedFrame {
    if (frame.t === 'node.status') return { ...frame, category: NODE_STATUS_CATEGORY };
    if (frame.t !== 'event') return frame;
    const { event: kept, node } = frame;
    this.categories.observe(kept, node);
    if (frame.category !== undefined && frame.category !== 'output' && frame.category !== 'agent_turn') return frame;
    // The stamp still says who started the Turn, when its start is no longer kept.
    if (frame.category === 'agent_turn' && (kept.type === 'turn.output' || kept.type === 'turn.completed')) {
      this.categories.observe(event({ type: 'turn.started', session_id: kept.session_id, turn_id: kept.turn_id, trigger: 'native' }), node);
    }
    return { ...frame, ...this.stamp(kept, node) };
  }

  private keep(frame: FeedFrame, owner: string): boolean {
    const row = { seq: frame.seq as number, owner_id: owner, frame: JSON.stringify(frame) };
    if (frame.t === 'event' && frame.event.delivery && this.store) {
      if (!this.store.saveExecutionFrame(row, this.capacity, frame.node, frame.event.delivery)) return false;
    } else this.store?.saveFeedFrame(row, this.capacity);
    this.buffer.push({ frame, owner });
    if (this.buffer.length > this.capacity) this.buffer.splice(0, this.buffer.length - this.capacity);
    return true;
  }

  private fanOut(frame: FeedFrame, owner: string): void {
    for (const handler of [...this.subscribers]) {
      try {
        handler(frame, owner);
      } catch (error) {
        this.onSubscriberError(error);
      }
    }
  }
}
