import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from '@boss/protocol';
import type { PushMessage } from './push.js';

/**
 * Push over a connection the phone app holds open to HQ itself (ADR-0046): no Google,
 * no phone maker, no account with either. `GET /api/v1/push` stays open as a
 * Server-Sent Events stream, and every push message for the signed-in User is written
 * to it as it is made.
 *
 * A phone's network blinks, so the stream keeps what it sent in the last hour, and a
 * phone that comes back with `Last-Event-ID` gets what it missed. Whatever it missed
 * or not, every connection then gets `pending`: what still waits on the User, so a
 * request made while it was away still rings and one answered elsewhere leaves it.
 */

/** One push as the stream carries it: when HQ made it, and the message. */
export interface PushItem {
  at: number;
  message: PushMessage;
}

interface Kept extends PushItem {
  seq: number;
}

interface PushClient {
  userId: string;
  /** The sign-in it came with, re-checked on every sweep. */
  tokenHash: string;
  res: ServerResponse;
}

/** A phone this far behind is cut off, and resumes with `Last-Event-ID` when it returns. */
const MAX_CLIENT_BACKLOG_BYTES = 1024 * 1024;

export class PushStreams {
  /** Changes with every HQ start, so a phone never resumes from another run's numbers. */
  readonly epoch = randomBytes(6).toString('hex');
  private seq = 0;
  private readonly kept = new Map<string, Kept[]>();
  private readonly clients = new Set<PushClient>();
  private heartbeat: NodeJS.Timeout | null = null;
  private readonly now: () => number;
  private readonly keepCount: number;
  private readonly keepMs: number;

  constructor(
    private readonly deps: {
      /** What still waits on the User now, as each request's own push. */
      pending: (userId: string) => PushItem[];
      logger: Logger;
      now?: () => number;
      /** How many pushes, and for how long, each User's phones can catch up on. */
      keepCount?: number;
      keepMs?: number;
      /**
       * A comment this often keeps the connection, and the carrier's NAT on the way,
       * from going idle, and lets the phone tell a dead connection from a quiet one.
       */
      heartbeatMs?: number;
    },
  ) {
    this.now = deps.now ?? Date.now;
    this.keepCount = deps.keepCount ?? 100;
    this.keepMs = deps.keepMs ?? 60 * 60_000;
    this.heartbeat = setInterval(() => this.beat(), deps.heartbeatMs ?? 45_000);
    this.heartbeat.unref();
  }

  /** The cursor a phone holds after `seq`: this run's epoch and the number. */
  private cursor(seq: number): string {
    return `${this.epoch}:${seq}`;
  }

  /** One push for `userId`'s phones, kept for those that are away. */
  publish(userId: string, message: PushMessage): void {
    const item: Kept = { seq: ++this.seq, at: this.now(), message };
    const kept = this.kept.get(userId) ?? [];
    kept.push(item);
    this.trim(kept);
    this.kept.set(userId, kept);
    for (const client of this.clients) {
      if (client.userId === userId) this.write(client, 'push', { at: item.at, message }, this.cursor(item.seq));
    }
  }

  /**
   * Opens the stream on `res` for a User already signed in. What the phone missed and
   * what still waits are written before the connection joins the live ones, in the
   * same tick, so nothing published in between is lost or doubled.
   */
  attach(req: IncomingMessage, res: ServerResponse, userId: string, tokenHash: string): void {
    const header = req.headers['last-event-id'];
    const since = Array.isArray(header) ? header[0] : header;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      // A proxy that compresses or holds the stream back would hold back the push.
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const client: PushClient = { userId, tokenHash, res };
    for (const item of this.missed(userId, since ?? null)) this.write(client, 'push', { at: item.at, message: item.message }, this.cursor(item.seq));
    const pending = this.deps.pending(userId);
    // It carries the cursor as of now, so the next reconnect resumes from here.
    this.write(client, 'pending', { items: pending }, this.cursor(this.seq));
    this.clients.add(client);
    const forget = () => this.clients.delete(client);
    res.on('close', forget);
    res.on('error', (error) => {
      forget();
      this.deps.logger.debug('push stream error', { error: error.message });
    });
  }

  /** Ends the streams whose sign-in has ended: signed out, a changed password, a disabled User, or expiry. */
  sweep(stillSignedIn: (tokenHash: string) => boolean, userId?: string): void {
    for (const client of [...this.clients]) {
      if (userId !== undefined && client.userId !== userId) continue;
      if (stillSignedIn(client.tokenHash)) continue;
      this.clients.delete(client);
      client.res.end();
    }
  }

  close(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const client of this.clients) client.res.end();
    this.clients.clear();
  }

  /**
   * What a phone holding `since` has not had: nothing when the cursor is another run's
   * or older than what is kept, since those gaps cannot be filled. Only the last push of
   * each `collapse_id` counts, as on the lock screen: a request that was answered since
   * arrives as its decision, which clears it, rather than ringing first.
   */
  private missed(userId: string, since: string | null): Kept[] {
    const match = since === null ? null : /^([0-9a-f]+):(\d+)$/.exec(since);
    if (!match || match[1] !== this.epoch) return [];
    const after = Number(match[2]);
    const kept = this.kept.get(userId) ?? [];
    this.trim(kept);
    const last = new Map<string, Kept>();
    for (const item of kept) {
      if (item.seq <= after) continue;
      last.delete(item.message.collapse_id);
      last.set(item.message.collapse_id, item);
    }
    return [...last.values()];
  }

  private trim(kept: Kept[]): void {
    const oldest = this.now() - this.keepMs;
    let drop = Math.max(0, kept.length - this.keepCount);
    while (drop < kept.length && kept[drop]!.at < oldest) drop++;
    if (drop > 0) kept.splice(0, drop);
  }

  private write(client: PushClient, event: string, data: unknown, id: string): void {
    const { res } = client;
    if (res.writableEnded || res.destroyed) return;
    if (res.writableLength > MAX_CLIENT_BACKLOG_BYTES) {
      this.deps.logger.warn('a push stream fell too far behind; dropping it');
      this.clients.delete(client);
      res.destroy();
      return;
    }
    // JSON on one line: a newline in the agent's words is escaped, so it cannot end the field.
    res.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  private beat(): void {
    for (const client of this.clients) {
      if (!client.res.writableEnded && !client.res.destroyed) client.res.write(': ping\n\n');
    }
  }
}
