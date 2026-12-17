import type { ControlCommand, ControlEvent } from './control.js';

/**
 * A bidirectional Control Protocol channel. `TOut` is what this end sends,
 * `TIn` what it receives.
 *
 * In the MVP both ends live in one process and are joined by
 * `createLinkPair()`. When the Connector moves to a Hub, the same interface is
 * implemented over a socket and neither end's code changes — that is the whole
 * point of ADR-0001.
 */
export interface ControlLink<TOut, TIn> {
  send(message: TOut): void;
  /** Handlers may return asynchronous delivery work. Returns an unsubscribe function. */
  onMessage(handler: (message: TIn) => unknown): () => void;
  onClose(handler: () => void): () => void;
  close(): void;
  readonly closed: boolean;
}

/** The Daemon sends events and receives commands. */
export type DaemonSideLink = ControlLink<ControlEvent, ControlCommand>;

/** The Connector sends commands and receives events. */
export type UpstreamSideLink = ControlLink<ControlCommand, ControlEvent>;

export interface LinkPairOptions {
  /**
   * Called when a message handler throws. A buggy Connector must not be able to
   * take the Daemon down, so the exception is contained here rather than
   * escaping into whichever side happened to call `send()`.
   */
  onHandlerError?: (error: unknown) => void;
}

class Endpoint<TOut, TIn> implements ControlLink<TOut, TIn> {
  peer!: Endpoint<TIn, TOut>;
  private handlers = new Set<(message: TIn) => unknown>();
  private closeHandlers = new Set<() => void>();
  /** Messages that arrived before anyone subscribed. Delivered on subscribe. */
  private backlog: TIn[] = [];
  private isClosed = false;

  constructor(private readonly onHandlerError: (error: unknown) => void) {}

  get closed(): boolean {
    return this.isClosed;
  }

  send(message: TOut): void {
    if (this.isClosed) return;
    this.peer.deliver(message);
  }

  deliver(message: TIn): void {
    if (this.isClosed) return;
    if (this.handlers.size === 0) {
      this.backlog.push(message);
      return;
    }
    for (const handler of [...this.handlers]) {
      try {
        const result = handler(message);
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') void Promise.resolve(result).catch(this.onHandlerError);
      } catch (error) {
        this.onHandlerError(error);
      }
    }
  }

  onMessage(handler: (message: TIn) => unknown): () => void {
    this.handlers.add(handler);
    if (this.backlog.length > 0) {
      const pending = this.backlog;
      this.backlog = [];
      for (const message of pending) this.deliver(message);
    }
    return () => {
      this.handlers.delete(handler);
    };
  }

  onClose(handler: () => void): () => void {
    if (this.isClosed) {
      handler();
      return () => {};
    }
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.backlog = [];
    for (const handler of [...this.closeHandlers]) {
      try {
        handler();
      } catch (error) {
        this.onHandlerError(error);
      }
    }
    this.closeHandlers.clear();
    this.handlers.clear();
    if (!this.peer.closed) this.peer.close();
  }
}

/**
 * Shares one Daemon between several upstreams — an IM Connector on the Node and a
 * link to the Hub, say.
 *
 * Every event reaches every branch; a command from any branch reaches the Daemon. The
 * Daemon cannot tell there is more than one, which is the point: which upstream
 * answers an Approval first is a race the Daemon already settles, reporting the
 * second answer as no longer pending.
 *
 * Each branch is the upstream end of its own `createLinkPair()`, so each keeps its own
 * backlog: a branch that subscribes late — after a network handshake, or an IM
 * platform's identity check — still receives what the Daemon said before it was
 * listening, such as the start-up notice about Approvals lost to a restart.
 *
 * Closing a branch detaches that branch only. Closing the root closes every branch.
 */
export function splitUpstream(root: UpstreamSideLink, count: number, options: LinkPairOptions = {}): UpstreamSideLink[] {
  const branches = Array.from({ length: count }, () => createLinkPair(options));
  const live = new Set(branches.map((pair) => pair.daemon));

  for (const pair of branches) {
    pair.daemon.onMessage((message) => root.send(message));
    // The branch's own backlog grows until its upstream subscribes, and forever if it
    // never does; a closed branch must stop being fed.
    pair.daemon.onClose(() => {
      live.delete(pair.daemon);
    });
  }

  const unsubscribe = root.onMessage((message) => {
    for (const daemon of [...live]) daemon.send(message);
  });
  root.onClose(() => {
    unsubscribe();
    for (const pair of branches) pair.upstream.close();
  });

  return branches.map((pair) => pair.upstream);
}

/** Joins a Daemon and an upstream that share a process. */
export function createLinkPair(options: LinkPairOptions = {}): {
  daemon: DaemonSideLink;
  upstream: UpstreamSideLink;
} {
  const onHandlerError = options.onHandlerError ?? (() => {});
  const daemon = new Endpoint<ControlEvent, ControlCommand>(onHandlerError);
  const upstream = new Endpoint<ControlCommand, ControlEvent>(onHandlerError);
  daemon.peer = upstream;
  upstream.peer = daemon;
  return { daemon, upstream };
}
