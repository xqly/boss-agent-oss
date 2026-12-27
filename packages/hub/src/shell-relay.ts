import { randomBytes } from 'node:crypto';
import type { RawData, WebSocket } from 'ws';
import { SHELL_HISTORY_LINES, SHELL_INPUT_CHUNK, describeError, validShellId, validShellSize } from '@boss/protocol';
import type { Logger, ShellDetachReason } from '@boss/protocol';
import type { Accounts } from './accounts.js';
import { NodeOfflineError, rawText } from './registry.js';
import type { NodeRegistry, ShellViewerEvent } from './registry.js';
import type { HubStore } from './store.js';
import {
  AUTH_LATE,
  CLOSE_FORBIDDEN,
  CLOSE_SHELL_BUSY,
  CLOSE_SHELL_ENDED,
  CLOSE_SHELL_INVALID,
  CLOSE_SHELL_OFFLINE,
  CLOSE_SHELL_TIMEOUT,
  CLOSE_SHELL_UNAVAILABLE,
  CLOSE_SHELL_UNKNOWN,
  CLOSE_UNAUTHORISED,
  isNodeName,
} from './wire.js';

/**
 * Page connections to Shells (ADR-0024): one socket, one viewer, one Shell.
 *
 * The socket authenticates in its first frame, as the stream does, and names the Node
 * and the Shell. After that, binary frames carry what the Operator types and what the
 * Shell prints, and text frames carry the viewer's size and how much it has drawn. None
 * of it is kept, logged, put in Activity or seen by any other client: the registry
 * routes a viewer's events here by its attach id, and nowhere else.
 */

export interface ShellRelayOptions {
  registry: NodeRegistry;
  accounts: Accounts;
  store: HubStore;
  logger: Logger;
  /** How long a new socket has to send its first frame. */
  authTimeoutMs?: number;
  /** How long the Node has to attach a viewer. */
  attachTimeoutMs?: number;
  /** A viewer this far behind is dropped; it reconnects and is drawn afresh. */
  backlogBytes?: number;
  /** Most Shell connections one User may hold at once. */
  perUser?: number;
}

interface Viewer {
  socket: WebSocket;
  userId: string;
  tokenHash: string;
  node: string;
  shellId: string;
  attachId: string;
  attached: boolean;
  alive: boolean;
  attachTimer: NodeJS.Timeout | null;
}

interface ShellAuthFrame {
  token: string;
  node: unknown;
  shell: unknown;
  cols: unknown;
  rows: unknown;
  history: unknown;
}

export class ShellRelay {
  private readonly viewers = new Set<Viewer>();
  private readonly logger: Logger;

  constructor(private readonly options: ShellRelayOptions) {
    this.logger = options.logger.child({ component: 'shells' });
  }

  /** Takes over a socket whose upgrade passed the Origin check. */
  accept(socket: WebSocket): void {
    let viewer: Viewer | null = null;
    let authenticated = false;
    const authTimer = setTimeout(() => socket.close(CLOSE_UNAUTHORISED, AUTH_LATE), this.options.authTimeoutMs ?? 5_000);
    authTimer.unref();

    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (!authenticated) {
        authenticated = true;
        clearTimeout(authTimer);
        viewer = isBinary ? null : this.open(socket, rawText(data));
        return;
      }
      if (viewer) this.onViewerFrame(viewer, data, isBinary);
    });
    socket.on('pong', () => {
      if (viewer) viewer.alive = true;
    });
    socket.on('close', () => {
      clearTimeout(authTimer);
      if (!viewer) return;
      if (viewer.attachTimer) clearTimeout(viewer.attachTimer);
      this.viewers.delete(viewer);
      this.options.registry.releaseShell(viewer.attachId);
      this.logger.info('Shell viewer left', { node: viewer.node, shell: viewer.shellId, attach: viewer.attachId });
    });
    socket.on('error', (error) => this.logger.debug('Shell socket error', { error: describeError(error) }));
  }

  /** Closes the connections of a User whose sign-in has just ended, at once. */
  revoke(userId: string): void {
    for (const viewer of [...this.viewers]) {
      if (viewer.userId === userId && !this.options.accounts.stillSignedIn(viewer.tokenHash)) viewer.socket.close(CLOSE_UNAUTHORISED, 'signed out');
    }
  }

  /** Every ping: an ended sign-in, a Node no longer theirs, or a silent peer is dropped. */
  sweep(): void {
    for (const viewer of [...this.viewers]) {
      if (!this.options.accounts.stillSignedIn(viewer.tokenHash)) {
        viewer.socket.close(CLOSE_UNAUTHORISED, 'signed out');
        continue;
      }
      if (!this.owns(viewer.userId, viewer.node)) {
        viewer.socket.close(CLOSE_SHELL_UNKNOWN, 'unknown node');
        continue;
      }
      if (!viewer.alive) {
        viewer.socket.terminate();
        continue;
      }
      viewer.alive = false;
      try {
        viewer.socket.ping();
      } catch {
        // Closing already.
      }
    }
  }

  /** Closes every Shell connection, for a Hub that is stopping. */
  close(): void {
    for (const viewer of [...this.viewers]) viewer.socket.close(1001, 'hub shutting down');
  }

  /** Viewers connected now, for tests. */
  get size(): number {
    return this.viewers.size;
  }

  /* ── internals ───────────────────────────────────────────────────────── */

  private open(socket: WebSocket, raw: string): Viewer | null {
    const frame = parseShellAuthFrame(raw);
    const signedIn = frame ? this.options.accounts.authenticate(frame.token) : null;
    if (!frame || !signedIn) {
      socket.close(CLOSE_UNAUTHORISED, 'unauthorised');
      return null;
    }
    if (signedIn.user.role !== 'user') {
      socket.close(CLOSE_FORBIDDEN, 'the Admin has no Nodes');
      return null;
    }
    const userId = signedIn.user.id;
    // Another User's Node is answered as one that does not exist (ADR-0012).
    if (!isNodeName(frame.node) || !this.owns(userId, frame.node)) {
      socket.close(CLOSE_SHELL_UNKNOWN, 'unknown node');
      return null;
    }
    const history = frame.history === undefined ? SHELL_HISTORY_LINES : frame.history;
    if (!validShellId(frame.shell) || !validShellSize(frame.cols, frame.rows)
      || !Number.isSafeInteger(history) || (history as number) < 0 || (history as number) > SHELL_HISTORY_LINES) {
      socket.close(CLOSE_SHELL_INVALID, 'invalid request');
      return null;
    }
    const node = frame.node;
    if (!this.options.registry.isOnline(node)) {
      socket.close(CLOSE_SHELL_OFFLINE, 'node offline');
      return null;
    }
    if (!this.options.registry.supports(node, 'shell')) {
      socket.close(CLOSE_SHELL_UNAVAILABLE, 'update');
      return null;
    }
    if ([...this.viewers].filter((viewer) => viewer.userId === userId).length >= (this.options.perUser ?? 16)) {
      socket.close(CLOSE_SHELL_BUSY, 'busy');
      return null;
    }
    const viewer: Viewer = {
      socket, userId, tokenHash: signedIn.tokenHash, node, shellId: frame.shell,
      attachId: randomBytes(16).toString('hex'), attached: false, alive: true, attachTimer: null,
    };
    this.viewers.add(viewer);
    try {
      this.options.registry.attachShell(node, userId, {
        attach_id: viewer.attachId, shell_id: viewer.shellId, cols: frame.cols as number, rows: frame.rows as number, history: history as number,
      }, {
        deliver: (e) => this.onNodeEvent(viewer, e),
        gone: () => viewer.socket.close(CLOSE_SHELL_OFFLINE, 'node offline'),
      });
    } catch (error) {
      this.viewers.delete(viewer);
      socket.close(CLOSE_SHELL_OFFLINE, error instanceof NodeOfflineError ? 'node offline' : 'failed');
      return null;
    }
    viewer.attachTimer = setTimeout(() => {
      if (!viewer.attached) viewer.socket.close(CLOSE_SHELL_TIMEOUT, 'node timeout');
    }, this.options.attachTimeoutMs ?? 10_000);
    viewer.attachTimer.unref();
    this.logger.info('Shell viewer attaching', { user: userId, node, shell: viewer.shellId, attach: viewer.attachId });
    return viewer;
  }

  private onNodeEvent(viewer: Viewer, e: ShellViewerEvent): void {
    const { socket } = viewer;
    if (socket.readyState !== socket.OPEN) return;
    switch (e.type) {
      case 'shell.attached':
        viewer.attached = true;
        if (viewer.attachTimer) clearTimeout(viewer.attachTimer);
        viewer.attachTimer = null;
        socket.send(JSON.stringify({ t: 'attached', shell: e.shell_id }));
        return;
      case 'shell.output':
        if (socket.bufferedAmount > (this.options.backlogBytes ?? 4 * 1024 * 1024)) {
          this.logger.warn('a Shell viewer fell too far behind; dropping it', { node: viewer.node, attach: viewer.attachId });
          socket.terminate();
          return;
        }
        socket.send(Buffer.from(e.data, 'base64'), { binary: true });
        return;
      case 'shell.detached': {
        const [code, reason] = closeFor(e.reason, e.status);
        socket.close(code, reason);
        return;
      }
    }
  }

  private onViewerFrame(viewer: Viewer, data: RawData, isBinary: boolean): void {
    if (!viewer.attached) return;
    if (!this.owns(viewer.userId, viewer.node)) {
      viewer.socket.close(CLOSE_SHELL_UNKNOWN, 'unknown node');
      return;
    }
    if (isBinary) {
      const bytes = toBuffer(data);
      for (let offset = 0; offset < bytes.length; offset += SHELL_INPUT_CHUNK) {
        const chunk = bytes.subarray(offset, offset + SHELL_INPUT_CHUNK);
        if (!this.options.registry.sendShell(viewer.attachId, { type: 'shell.input', data: chunk.toString('base64') })) {
          viewer.socket.close(CLOSE_SHELL_OFFLINE, 'node offline');
          return;
        }
      }
      return;
    }
    const frame = safeJson(rawText(data));
    if (frame?.t === 'resize' && validShellSize(frame.cols, frame.rows)) {
      this.options.registry.sendShell(viewer.attachId, { type: 'shell.resize', cols: frame.cols as number, rows: frame.rows as number });
    } else if (frame?.t === 'ack' && Number.isSafeInteger(frame.bytes) && (frame.bytes as number) >= 0) {
      this.options.registry.sendShell(viewer.attachId, { type: 'shell.ack', bytes: frame.bytes as number });
    }
  }

  private owns(userId: string, node: string): boolean {
    return this.options.store.node(node)?.owner_id === userId;
  }
}

/** How a viewer's socket closes, for why its Node let it go. */
export function closeFor(reason: ShellDetachReason, status?: string): [number, string] {
  switch (reason) {
    case 'ended':
    case 'closed':
    case 'missing':
    case 'host_stopped':
      return [CLOSE_SHELL_ENDED, reason];
    case 'unavailable':
      return [CLOSE_SHELL_UNAVAILABLE, status ?? reason];
    case 'busy':
      return [CLOSE_SHELL_BUSY, reason];
    case 'stopping':
      return [CLOSE_SHELL_OFFLINE, reason];
    case 'failed':
      return [1011, reason];
    case 'detached':
      return [1000, reason];
  }
}

function parseShellAuthFrame(raw: string): ShellAuthFrame | null {
  const value = safeJson(raw);
  if (!value || value.t !== 'auth' || typeof value.token !== 'string') return null;
  return { token: value.token, node: value.node, shell: value.shell, cols: value.cols, rows: value.rows, history: value.history };
}

function safeJson(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}
