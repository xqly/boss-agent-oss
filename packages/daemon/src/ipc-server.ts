import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import {
  HOOK_IPC_VERSION,
  OWNER_SENTINEL,
  createLineDecoder,
  encodeLine,
  isHookFrame,
  parseLine,
  type DaemonFrame,
  type HookApprovalRequestFrame,
  type HookAuditFrame,
  type HookFrame,
  type HookSessionEndedFrame,
  type HookSessionStartedFrame,
  type HookTurnStartedFrame,
  type HookSettledFrame,
  type Logger,
} from '@boss/protocol';

/**
 * One blocked hook process, seen from the Daemon's side.
 *
 * `onClose` is the important member. The hook holds this socket open for exactly
 * as long as it is blocked, so the socket closing *is* the signal that the hook
 * gave up — because its agent was killed, or because it was killed itself. There
 * is no timeout and no ping on either side; EOF carries the whole liveness
 * story (ARCHITECTURE §4.5).
 */
export interface HookConnection {
  readonly id: number;
  respond(frame: DaemonFrame): void;
  close(): void;
  onClose(handler: () => void): void;
}

export interface HookServerHandlers {
  onApprovalRequest(frame: HookApprovalRequestFrame, connection: HookConnection): void | Promise<void>;
  onSettled(frame: HookSettledFrame, connection: HookConnection): void;
  onSessionStarted(frame: HookSessionStartedFrame, connection: HookConnection): void;
  onTurnStarted(frame: HookTurnStartedFrame, connection: HookConnection): void;
  onSessionEnded(frame: HookSessionEndedFrame, connection: HookConnection): void;
  onAudit(frame: HookAuditFrame): void;
}

export interface HookServerOptions {
  socketPath: string;
  logger: Logger;
  handlers: HookServerHandlers;
}

export class DaemonAlreadyRunningError extends Error {
  constructor(socketPath: string) {
    super(`Another Daemon is already listening on ${socketPath}`);
    this.name = 'DaemonAlreadyRunningError';
  }
}

export class HookServer {
  private server: Server | null = null;
  private sockets = new Set<Socket>();
  private nextId = 1;
  private dispatches = 0;
  private waiting: Set<Socket> | null = null;

  private readonly onConnection = (socket: Socket): void => {
    const waiting = this.waiting;
    if (waiting) {
      waiting.add(socket);
      socket.on('error', this.onWaitingError);
      socket.once('close', () => waiting.delete(socket));
      return;
    }
    this.accept(socket);
    socket.resume();
  };
  private readonly onWaitingError = (): void => {};
  private readonly onServerError = (error: Error): void => {
    this.options.logger.error('hook socket error', { error: String(error) });
  };

  constructor(private readonly options: HookServerOptions) {}

  async start(): Promise<void> {
    const { socketPath, logger } = this.options;
    mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
    await this.clearStaleSocket();

    const server = createServer({ pauseOnConnect: true }, this.onConnection);
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    // The socket is a control channel for this Operator alone (ARCHITECTURE §5).
    chmodSync(socketPath, 0o600);
    server.on('error', this.onServerError);
    logger.info('listening for hooks', { socket: socketPath });
  }

  /** Keep the kernel listener open, but leave arriving frames unread for the next Daemon. */
  pauseForHandoff(): boolean {
    if (!this.server?.listening || this.sockets.size || this.dispatches || this.waiting) return false;
    this.waiting = new Set();
    return true;
  }

  validateHandoff(previous: HookServer): void {
    if (this.server || !previous.server?.listening || !previous.waiting || this.options.socketPath !== previous.options.socketPath) {
      throw new Error('No paused hook listener for this Node');
    }
  }

  adoptListener(previous: HookServer): void {
    this.validateHandoff(previous);
    const server = previous.server!;
    const waiting = previous.waiting!;
    server.off('connection', previous.onConnection).off('error', previous.onServerError);
    previous.server = null;
    previous.waiting = null;
    this.server = server;
    server.on('connection', this.onConnection).on('error', this.onServerError);
    for (const socket of waiting) {
      socket.off('error', previous.onWaitingError);
      if (!socket.destroyed) this.onConnection(socket);
    }
    waiting.clear();
  }

  async stop(): Promise<void> {
    if (this.waiting) for (const socket of this.waiting) socket.destroy();
    this.waiting = null;
    for (const socket of [...this.sockets]) socket.destroy();
    this.sockets.clear();
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      unlinkSync(this.options.socketPath);
    } catch {
      // Already gone; nothing to do.
    }
  }

  /**
   * A socket file left by a Daemon that died is indistinguishable from a live one
   * by inspection, so probe it: a refused connection means stale, an accepted one
   * means somebody else owns this Node.
   */
  private async clearStaleSocket(): Promise<void> {
    const { socketPath } = this.options;
    if (!existsSync(socketPath)) return;
    const alive = await new Promise<boolean>((resolve) => {
      const probe = createConnection(socketPath);
      const settle = (result: boolean) => {
        probe.destroy();
        resolve(result);
      };
      probe.once('connect', () => settle(true));
      probe.once('error', () => settle(false));
      probe.setTimeout(1_000, () => settle(false));
    });
    if (alive) throw new DaemonAlreadyRunningError(socketPath);
    this.options.logger.warn('removing a socket left behind by a previous Daemon', { socket: socketPath });
    unlinkSync(socketPath);
  }

  private accept(socket: Socket): void {
    const { logger, handlers } = this.options;
    const id = this.nextId++;
    this.sockets.add(socket);

    const closeHandlers = new Set<() => void>();
    let closed = false;

    const connection: HookConnection = {
      id,
      respond: (frame) => {
        if (closed) return;
        socket.write(encodeLine(frame));
      },
      close: () => socket.end(),
      onClose: (handler) => {
        if (closed) handler();
        else closeHandlers.add(handler);
      },
    };

    const decoder = createLineDecoder({ maxLineBytes: 8 * 1024 * 1024 });
    socket.setEncoding('utf8');

    socket.on('data', (chunk: string) => {
      let lines: string[];
      try {
        lines = decoder.push(chunk);
      } catch (error) {
        logger.warn('hook sent an oversized frame; dropping the connection', { hook: id, error: String(error) });
        socket.destroy();
        return;
      }
      for (const line of lines) {
        const parsed = parseLine(line);
        if (!isHookFrame(parsed)) {
          logger.warn('unrecognised hook frame', { hook: id, line: line.slice(0, 200) });
          connection.respond({ v: HOOK_IPC_VERSION, kind: 'daemon.error', reason: 'unrecognised frame' });
          continue;
        }
        if (parsed.owner !== OWNER_SENTINEL) {
          // Somebody else's hook, or a stale installation from a different tool.
          logger.warn('rejecting a hook frame with an unknown owner', { hook: id, owner: parsed.owner });
          connection.respond({ v: HOOK_IPC_VERSION, kind: 'daemon.error', reason: 'unknown owner' });
          continue;
        }
        this.dispatches++;
        void this.dispatch(parsed, connection, handlers, logger).finally(() => { this.dispatches--; });
      }
    });

    socket.on('error', (error) => {
      logger.debug('hook socket error', { hook: id, error: String(error) });
    });

    socket.on('close', () => {
      closed = true;
      this.sockets.delete(socket);
      for (const handler of closeHandlers) {
        try {
          handler();
        } catch (error) {
          logger.error('hook close handler threw', { hook: id, error: String(error) });
        }
      }
      closeHandlers.clear();
    });
  }

  private async dispatch(frame: HookFrame, connection: HookConnection, handlers: HookServerHandlers, logger: Logger): Promise<void> {
    try {
      switch (frame.kind) {
        case 'hook.progress':
          // Owned terminal progress is consumed by its PTY adapter, not this observer.
          break;
        case 'hook.approval.request':
          await handlers.onApprovalRequest(frame, connection);
          break;
        case 'hook.session.settled':
          handlers.onSettled(frame, connection);
          break;
        case 'hook.session.started':
          handlers.onSessionStarted(frame, connection);
          break;
        case 'hook.turn.started':
          handlers.onTurnStarted(frame, connection);
          break;
        case 'hook.session.ended':
          handlers.onSessionEnded(frame, connection);
          break;
        case 'hook.audit':
          handlers.onAudit(frame);
          break;
      }
    } catch (error) {
      logger.error('failed to handle a hook frame', { kind: frame.kind, error: String(error) });
      connection.respond({ v: HOOK_IPC_VERSION, kind: 'daemon.error', reason: 'internal error' });
    }
  }
}
