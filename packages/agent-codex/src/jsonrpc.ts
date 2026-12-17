import { encodeLine, parseLine } from '@boss/protocol';
import type { JsonRpcMessage } from './app-server.js';

export class JsonRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | null,
    message: string,
  ) {
    super(`${method} failed${code === null ? '' : ` (${code})`}: ${message}`);
    this.name = 'JsonRpcError';
  }
}

export interface JsonRpcHandlers {
  onNotification(method: string, params: unknown): void;
  /** A request *from* the server. Must eventually be answered with respond() or fail(). */
  onRequest(id: number | string, method: string, params: unknown): void;
  /** A line that was not JSON, or not a message this peer can place. */
  onGarbage(line: string): void;
}

/**
 * JSON-RPC in both directions over one NDJSON pipe.
 *
 * Both sides make requests here — the client starts threads and turns, the server
 * asks for approvals — so this is a peer rather than a client: requests out are
 * matched to responses by id, requests in are handed up to be answered later, which
 * for an approval may be hours.
 */
export class JsonRpcPeer {
  private nextId = 1;
  private readonly waiting = new Map<number, { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private closed: Error | null = null;

  constructor(
    private readonly write: (line: string) => void,
    private readonly handlers: JsonRpcHandlers,
  ) {}

  request<T>(method: string, params: unknown): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { method, resolve: resolve as (value: unknown) => void, reject });
      this.write(encodeLine({ id, method, params }));
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.write(encodeLine(params === undefined ? { method } : { method, params }));
  }

  respond(id: number | string, result: unknown): void {
    if (this.closed) return;
    this.write(encodeLine({ id, result }));
  }

  fail(id: number | string, code: number, message: string): void {
    if (this.closed) return;
    this.write(encodeLine({ id, error: { code, message } }));
  }

  receive(line: string): void {
    const message = parseLine<JsonRpcMessage>(line);
    if (!message || typeof message !== 'object') return this.handlers.onGarbage(line);
    if (typeof message.method === 'string') {
      if (message.id !== undefined) this.handlers.onRequest(message.id, message.method, message.params);
      else this.handlers.onNotification(message.method, message.params);
      return;
    }
    if (typeof message.id === 'number') {
      const pending = this.waiting.get(message.id);
      if (!pending) return;
      this.waiting.delete(message.id);
      if (message.error) {
        pending.reject(new JsonRpcError(pending.method, message.error.code ?? null, message.error.message ?? 'no message'));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    this.handlers.onGarbage(line);
  }

  /** Rejects everything outstanding; the pipe is gone. */
  close(reason: Error): void {
    if (this.closed) return;
    this.closed = reason;
    for (const pending of this.waiting.values()) pending.reject(reason);
    this.waiting.clear();
  }
}
