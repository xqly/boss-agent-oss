import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import { createLineDecoder, isControlCommand, isControlEvent, isShellCommand, isShellViewerEvent, QUERY_RESULT_TYPES, event, logSessionLifecycle, SessionDebugIndex, withSessionDebugIds, type BuildInfo, type ControlCommand, type ControlEvent, type DaemonSideLink, type Logger, type UpstreamSideLink } from '@boss/protocol';
import Database from 'better-sqlite3';
import type { DeliveryCursor, ExecutionStore } from './execution-store.js';

export const RUNTIME_PROTOCOL = 1;
export function runtimeSocketPath(hookSocket: string): string {
  return join(dirname(hookSocket), `runtime-${createHash('sha256').update(hookSocket).digest('hex').slice(0, 12)}.sock`);
}
// Shell traffic belongs to the gateway (ADR-0024) and is never journaled should it reach here.
const transient = (e: ControlEvent) => QUERY_RESULT_TYPES.has(e.type) || e.type === 'turn.delta' || e.type === 'turn.activity' || isShellViewerEvent(e.type);
// A file's chunk is answered like a query, and asked again if lost: journaling it would keep its bytes forever.
// A command run for a Proposal belongs to the gateway (ADR-0038) and runs once, never replayed.
// A change to the agents is answered like a query too: a variable's value it carries is kept in the
// Leader's config alone, and an install asked for again is asked for afresh (ADR-0050).
export const durableCommand = (c: ControlCommand): boolean => !c.type.endsWith('.query') && !['inventory.query', 'node.update', 'attachment.put', 'exec.run', 'agents.change'].includes(c.type) && !isShellCommand(c.type);
const encode = (frame: unknown) => JSON.stringify(frame) + '\n';

/** The process, not a particular generation of its Runtime, owns the Node. */
export function acquireRuntimeLease(path: string): { path: string; close(): void } {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lease = new Database(path + '.lock.db');
  try {
    chmodSync(path + '.lock.db', 0o600);
    lease.pragma('busy_timeout=0'); lease.exec('BEGIN EXCLUSIVE');
  } catch { lease.close(); throw new Error('An execution Runtime already owns this Node'); }
  return { path, close: () => lease.close() };
}

/** Owns no agent: losing an attachment never shuts down the execution service. */
export class RuntimeServer implements DaemonSideLink {
  isDraining: () => boolean = () => false;
  maintenance?: (action: string, id?: string) => { ok: boolean; error?: string; busy: boolean };
  get executing(): boolean { return this.running.size > 0; }
  get features(): string[] { return this.options.features ?? []; }
  private lease: ReturnType<typeof acquireRuntimeLease> | null = null;
  private server: Server | null = null;
  private socket: Socket | null = null;
  private sockets = new Set<Socket>();
  private handlers = new Set<(command: ControlCommand) => unknown>();
  private closeHandlers = new Set<() => void>();
  private running = new Map<string, Promise<void>>();
  private rejected = new Map<string, NonNullable<Extract<ControlEvent, { type: 'command.ack' }>['error']>>();
  reject(command: ControlCommand, error: unknown): void {
    if (!command.command_id) return;
    const reason = error as { key?: string; params?: Record<string, string | number> };
    this.rejected.set(command.command_id, { key: reason?.key ?? 'recovery.commandRejected', text: error instanceof Error ? error.message : String(error), params: reason?.params ?? {} });
  }
  private cursor = 0;
  private streaming = false;
  private streamGeneration = 0;
  private pumping = false;
  private stopped = false;
  private ready = false;

  constructor(private readonly options: { path: string; store: ExecutionStore; logger: Logger; build?: BuildInfo; features?: string[]; processLease?: ReturnType<typeof acquireRuntimeLease> }) {}
  get closed(): boolean { return this.stopped; }
  onMessage(handler: (command: ControlCommand) => unknown): () => void { this.handlers.add(handler); return () => this.handlers.delete(handler); }
  onClose(handler: () => void): () => void { this.closeHandlers.add(handler); return () => this.closeHandlers.delete(handler); }

  async start(): Promise<void> {
    if (this.options.processLease) {
      if (this.options.processLease.path !== this.options.path) throw new Error('Runtime lease path changed');
    } else this.lease = acquireRuntimeLease(this.options.path);
    // A successful probe means a live owner. Never unlink its lease.
    const live = await new Promise<boolean>((resolve) => {
      const socket = createConnection(this.options.path);
      const done = (alive: boolean) => { socket.destroy(); resolve(alive); };
      socket.once('connect', () => done(true)); socket.once('error', (e: NodeJS.ErrnoException) => done(e.code !== 'ECONNREFUSED' && e.code !== 'ENOENT'));
      socket.setTimeout(1000, () => done(true));
    });
    if (live) throw new Error('An execution Runtime already owns this Node');
    try { unlinkSync(this.options.path); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    this.server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve, reject) => { this.server!.once('error', reject); this.server!.listen(this.options.path, resolve); });
    chmodSync(this.options.path, 0o600);
    if (this.handlers.size) this.activate();
  }

  activate(): void {
    this.ready = true;
    if (this.socket) this.welcome(this.socket);
  }
  private welcome(socket: Socket): void {
    socket.write(encode({ kind: 'welcome', v: RUNTIME_PROTOCOL, source: this.options.store.source, build: this.options.build ?? null, features: this.options.features ?? [] }));
    void this.pump();
  }

  send(e: ControlEvent): void {
    if (this.stopped) return;
    if (e.type === 'inventory.result') e = { ...e, snapshot_cursor: { source: this.options.store.source, seq: this.options.store.lastSequence } };
    if (transient(e)) { this.socket?.write(encode({ kind: 'event', event: e })); return; }
    this.options.store.publish(e);
    queueMicrotask(() => void this.pump());
  }

  async replayCommands(): Promise<void> {
    for (const command of this.options.store.pendingCommands()) await this.dispatch(command);
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    const decoder = createLineDecoder({ maxLineBytes: 8 * 1024 * 1024 });
    let attached = false;
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => { if (!attached) socket.destroy(); });
    socket.on('data', (data: string) => {
      try {
        for (const line of decoder.push(data)) {
          const frame = JSON.parse(line);
          if (!attached) {
            if (frame.kind === 'maintenance' && frame.v === RUNTIME_PROTOCOL && this.ready && this.maintenance) {
              const result = this.maintenance(frame.action, frame.update_id);
              socket.end(encode({ ...result, build: this.options.build ?? null, source: this.options.store.source, features: this.features }));
              return;
            }
            if (frame.kind !== 'attach' || frame.v !== RUNTIME_PROTOCOL) { socket.destroy(); return; }
            this.socket?.destroy(); this.socket = socket; this.cursor = 0; this.streaming = false; this.streamGeneration++; attached = true; socket.setTimeout(0);
            if (this.ready) this.welcome(socket);
          } else if (this.socket === socket) {
            if (frame.kind === 'command' && isControlCommand(frame.command)) {
              void this.dispatch(frame.command).catch((error) => {
                this.options.logger.warn('Runtime rejected a command', { session_id: frame.command.session_id, error: String(error) });
                socket.write(encode({ kind: 'event', event: event({ type: 'notice', session_id: frame.command.session_id ?? null, level: 'warn', text: String(error), key: 'recovery.commandRejected', request_id: frame.command.request_id ?? null }) }));
              });
            } else if (frame.kind === 'ack' && validCursor(frame.cursor)) {
              this.options.store.acknowledge(frame.cursor);
              void this.pump();
            }
            else if (frame.kind === 'replay' && validCursor(frame.cursor)) {
              this.cursor = frame.cursor.source === this.options.store.source ? Math.min(frame.cursor.seq, this.options.store.lastSequence) : 0;
              if (frame.cursor.source === this.options.store.source) this.options.store.acknowledge(frame.cursor);
              this.streaming = true; this.streamGeneration++;
              socket.write(encode({ kind: 'replay.begin' }));
              void this.pump();
            }
          }
        }
      } catch { socket.destroy(); }
    });
    socket.on('error', () => {});
    socket.on('close', () => { this.sockets.delete(socket); if (this.socket === socket) this.socket = null; });
  }

  private async dispatch(command: ControlCommand): Promise<void> {
    if (this.stopped) return;
    if (this.isDraining() && ['session.settings.update', 'session.create', 'prompt.submit', 'plan.respond', 'session.recover'].includes(command.type)) {
      if (command.command_id) {
        const done = this.options.store.acceptCommand(command) === 'done';
        const acknowledgement = done ? this.options.store.commandAcknowledgement(command.command_id)
          : event({ type: 'command.ack', command_id: command.command_id, error: { key: 'nodeUpdate.maintenance', text: 'The Node is updating.', params: {} } });
        if (acknowledgement) {
          if (!done) this.options.store.finishCommand(command.command_id, acknowledgement);
          this.send(acknowledgement);
        }
        if (done) return;
      }
      throw new Error('runtime_updating');
    }
    const durable = durableCommand(command) && !!command.command_id;
    if (durable && this.options.store.acceptCommand(command) === 'done') {
      this.send(this.options.store.commandAcknowledgement(command.command_id!) ?? event({ type: 'command.ack', command_id: command.command_id!, turn_id: this.options.store.turnForCommand(command.command_id!)?.id }));
      return;
    }
    if (command.command_id && this.running.has(command.command_id)) return this.running.get(command.command_id);
    const task = (async () => {
      // A Turn may have committed just before its command receipt was lost.
      // Its presence is acceptance evidence, including during cold recovery.
      if (!durable || !this.options.store.turnForCommand(command.command_id!)) {
        for (const handler of this.handlers) await handler(command);
      }
      if (durable) {
        const acknowledgement = event({ type: 'command.ack', command_id: command.command_id!, turn_id: this.options.store.turnForCommand(command.command_id!)?.id, error: this.rejected.get(command.command_id!) });
        this.options.store.finishCommand(command.command_id!, acknowledgement);
        this.rejected.delete(command.command_id!);
        this.send(acknowledgement);
      }
    })();
    if (command.command_id) this.running.set(command.command_id, task);
    try { await task; } finally { if (command.command_id) this.running.delete(command.command_id); }
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.stopped || !this.ready || !this.streaming) return;
    this.pumping = true;
    try {
      while (this.socket && !this.socket.destroyed && !this.stopped && this.streaming && this.ready) {
        const socket = this.socket;
        const generation = this.streamGeneration;
        // Keep an unresponsive Hub/Connector from moving a disk-backed backlog
        // into the gateway's memory. ACKs release the next small window.
        const room = 8 - Math.max(0, this.cursor - Number(this.options.store.get('ack') ?? 0));
        if (room <= 0) break;
        const batch = this.options.store.eventsAfter(this.cursor, room);
        if (!batch.length) break;
        for (const e of batch) {
          if (socket !== this.socket || socket.destroyed || generation !== this.streamGeneration) break;
          if (!socket.write(encode({ kind: 'event', event: e }))) await new Promise<void>((resolve) => { const done = () => { socket.off('drain', done); socket.off('close', done); resolve(); }; socket.once('drain', done); socket.once('close', done); });
          if (socket === this.socket && generation === this.streamGeneration) this.cursor = e.delivery!.seq;
        }
        await nextTick();
      }
    } finally { this.pumping = false; }
  }

  close(): void { void this.stop(); }
  async stop(): Promise<void> {
    this.stopped = true;
    for (const socket of this.sockets) socket.destroy();
    this.socket = null;
    if (this.server?.listening) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    if (this.server) { try { unlinkSync(this.options.path); } catch {} }
    this.lease?.close(); this.lease = null;
    for (const handler of this.closeHandlers) handler();
  }
}

export class RuntimeClient implements UpstreamSideLink {
  private socket: Socket | null = null;
  private handlers = new Set<(e: ControlEvent) => unknown>();
  private closeHandlers = new Set<() => void>();
  private backlog: ControlEvent[] = [];
  private pending = new Map<string, ControlCommand>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private ready = false;
  private replayReady: (() => void) | null = null;
  private delivery = Promise.resolve();
  features: string[] = [];
  source: string | null = null;
  build: BuildInfo | null = null;
  private readonly debugIds: SessionDebugIndex;
  private readonly logger: Logger;

  constructor(private readonly options: { path: string; logger: Logger; debugIds?: SessionDebugIndex; onConnection?: (connected: boolean) => void; manualReplay?: boolean; localAcknowledgements?: boolean }) {
    this.debugIds = options.debugIds ?? new SessionDebugIndex();
    this.logger = withSessionDebugIds(options.logger, (id) => this.debugIds.get(id));
  }
  get closed(): boolean { return this.stopped; }
  get connected(): boolean { return this.ready; }
  onMessage(handler: (e: ControlEvent) => unknown): () => void { this.handlers.add(handler); const backlog = this.backlog; this.backlog = []; for (const e of backlog) this.deliver(e); return () => this.handlers.delete(handler); }
  onClose(handler: () => void): () => void { this.closeHandlers.add(handler); return () => this.closeHandlers.delete(handler); }

  async start(timeoutMs = 30_000): Promise<void> {
    this.connect();
    const until = Date.now() + timeoutMs;
    while (!this.ready && !this.stopped && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
    if (!this.ready) { this.close(); throw new Error('Execution Runtime unavailable; install/start the Runtime service before this Node'); }
  }
  private connect(): void {
    if (this.stopped) return;
    const socket = createConnection(this.options.path); this.socket = socket;
    const decoder = createLineDecoder({ maxLineBytes: 8 * 1024 * 1024 });
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(encode({ kind: 'attach', v: RUNTIME_PROTOCOL })));
    socket.on('data', (data: string) => {
      try {
        for (const line of decoder.push(data)) {
          const frame = JSON.parse(line);
          if (frame.kind === 'welcome' && frame.v === RUNTIME_PROTOCOL && typeof frame.source === 'string') {
            if (this.source !== frame.source) this.debugIds.clear();
            this.source = frame.source; this.build = frame.build; this.features = Array.isArray(frame.features) ? frame.features : []; this.ready = true;
            for (const command of this.pending.values()) socket.write(encode({ kind: 'command', command }));
            this.options.onConnection?.(true);
            if (!this.options.manualReplay) this.replay(null);
          } else if (this.ready && frame.kind === 'replay.begin') {
            this.replayReady?.(); this.replayReady = null;
          } else if (this.ready && frame.kind === 'event' && isControlEvent(frame.event)) {
            const e = frame.event;
            if (e.type === 'command.ack') this.pending.delete(e.command_id);
            this.deliver(e);
          }
        }
      } catch { socket.destroy(); }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      if (this.socket !== socket) return;
      const ready = this.ready; this.ready = false; this.socket = null;
      if (ready) this.options.onConnection?.(false);
      if (!this.stopped) this.timer = setTimeout(() => this.connect(), 500);
    });
  }
  send(command: ControlCommand): void {
    if (this.stopped) return;
    if (durableCommand(command)) {
      if (!command.command_id) command = { ...command, command_id: createHash('sha256').update(JSON.stringify(command)).digest('hex') };
      this.pending.set(command.command_id!, command);
    }
    if (this.ready) this.socket?.write(encode({ kind: 'command', command }));
  }
  deliver(e: ControlEvent): void {
    this.debugIds.observe(e);
    if (!this.handlers.size) { this.backlog.push(e); return; }
    logSessionLifecycle(this.logger, e);
    if (this.options.localAcknowledgements) {
      const socket = this.socket;
      socket?.pause();
      this.delivery = this.delivery.then(async () => {
        if (!socket || socket !== this.socket || socket.destroyed) return;
        for (const handler of this.handlers) await handler(e);
        if (e.delivery && socket === this.socket && !socket.destroyed) this.acknowledge(e.delivery);
      }).catch((error) => { this.logger.warn('upstream delivery failed', { ...('session_id' in e ? { session_id: e.session_id, debug_id: e.debug_id } : {}), error: String(error) }); socket?.destroy(); }).finally(() => { this.socket?.resume(); });
    } else for (const handler of this.handlers) handler(e);
  }
  acknowledge(cursor: DeliveryCursor): void { if (this.ready) this.socket?.write(encode({ kind: 'ack', cursor })); }
  replay(cursor: DeliveryCursor | null, ready?: () => void): void { this.replayReady = ready ?? null; if (this.ready) this.socket?.write(encode({ kind: 'replay', cursor: cursor ?? { source: '', seq: 0 } })); }
  close(): void {
    this.stopped = true; this.ready = false;
    if (this.timer) clearTimeout(this.timer);
    this.socket?.destroy(); this.socket = null;
    for (const handler of this.closeHandlers) handler();
  }
}

function validCursor(value: unknown): value is DeliveryCursor {
  const c = value as DeliveryCursor;
  return !!c && typeof c.source === 'string' && Number.isSafeInteger(c.seq) && c.seq >= 0;
}
