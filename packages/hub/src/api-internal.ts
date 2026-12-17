import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * The Client API, called from inside HQ as one account (ADR-0036). The Secretary reads
 * through it, and a card the Operator confirms runs through it, so both do exactly
 * what the page does: the same checks, the same answers, and no more power than the
 * account they act for. Another User's Node answers as one that does not exist; an
 * Admin-only route refuses a User.
 *
 * A request made here carries no token: the account rides on the request object under
 * a symbol, which nothing arriving over the network can set, and every check that
 * re-reads the caller re-reads that account from the store.
 */

export const INTERNAL_ACCOUNT = Symbol('boss.internalAccount');

export type InternalMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface InternalCall {
  method: InternalMethod;
  /** The path and query, as `/api/v1/…`. */
  path: string;
  body?: unknown;
  /** Sent as `Idempotency-Key`, so a retried confirmation repeats nothing. */
  idempotencyKey?: string;
}

export interface InternalAnswer {
  status: number;
  /** The JSON answer, or null for one without a body. */
  body: Record<string, unknown> | null;
}

/** A read, as the Secretary's model-reachable code is given it: GET and nothing else. */
export type ApiGet = (path: string) => Promise<InternalAnswer>;

export type ApiHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;

/** The account a request made here acts for, or undefined for one from the network. */
export function internalAccount(req: IncomingMessage): string | undefined {
  const value = (req as IncomingMessage & { [INTERNAL_ACCOUNT]?: unknown })[INTERNAL_ACCOUNT];
  return typeof value === 'string' ? value : undefined;
}

export async function callApi(handle: ApiHandler, accountId: string, call: InternalCall): Promise<InternalAnswer> {
  if (!call.path.startsWith('/api/v1/')) throw new Error(`not a Client API path: ${call.path}`);
  const payload = call.body === undefined ? '' : JSON.stringify(call.body);
  const req = Readable.from(payload ? [Buffer.from(payload)] : []) as unknown as IncomingMessage & { [INTERNAL_ACCOUNT]?: string };
  Object.assign(req, {
    method: call.method,
    url: call.path,
    headers: {
      host: 'hq.internal',
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(payload)),
      ...(call.idempotencyKey ? { 'idempotency-key': call.idempotencyKey } : {}),
    },
    socket: { remoteAddress: '127.0.0.1' },
  });
  req[INTERNAL_ACCOUNT] = accountId;
  const res = new CapturedResponse();
  const handled = await handle(req, res as unknown as ServerResponse);
  if (!handled) return { status: 404, body: { error: { code: 'not_found', message: 'no such endpoint' } } };
  await res.done;
  const text = Buffer.concat(res.chunks).toString('utf8');
  let body: Record<string, unknown> | null = null;
  if (text) {
    try {
      const parsed = JSON.parse(text) as unknown;
      body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : { value: parsed };
    } catch {
      body = { text };
    }
  }
  return { status: res.statusCode, body };
}

/** The error a refused call answered with, as the page would show it. */
export function answerError(answer: InternalAnswer): { code: string; text: string; key?: string; params?: Record<string, string | number> } | null {
  if (answer.status < 400) return null;
  const error = (answer.body?.error ?? {}) as { code?: unknown; message?: unknown; key?: unknown; params?: unknown };
  const params = error.params && typeof error.params === 'object' ? error.params as Record<string, string | number> : undefined;
  return {
    code: typeof error.code === 'string' ? error.code : `http_${answer.status}`,
    text: typeof error.message === 'string' ? error.message : `HQ answered ${answer.status}`,
    ...(typeof error.key === 'string' ? { key: error.key } : {}),
    ...(params ? { params } : {}),
  };
}

/** Just enough of a ServerResponse for the routes' JSON answers. */
class CapturedResponse {
  statusCode = 200;
  headersSent = false;
  writableEnded = false;
  readonly chunks: Buffer[] = [];
  private readonly headers = new Map<string, unknown>();
  private finish!: () => void;
  readonly done = new Promise<void>((resolve) => { this.finish = resolve; });

  setHeader(name: string, value: unknown): this {
    this.headers.set(name.toLowerCase(), value);
    return this;
  }

  getHeader(name: string): unknown {
    return this.headers.get(name.toLowerCase());
  }

  removeHeader(name: string): void {
    this.headers.delete(name.toLowerCase());
  }

  writeHead(status: number, headers?: Record<string, unknown>): this {
    this.statusCode = status;
    this.headersSent = true;
    for (const [name, value] of Object.entries(headers ?? {})) this.setHeader(name, value);
    return this;
  }

  write(chunk: unknown): boolean {
    if (chunk !== undefined && chunk !== null) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return true;
  }

  end(chunk?: unknown): this {
    if (typeof chunk !== 'function') this.write(chunk);
    this.headersSent = true;
    this.writableEnded = true;
    this.finish();
    return this;
  }

  /** A route that gives up on a response mid-way: what was written stands. */
  destroy(): this {
    return this.end();
  }

  on(): this { return this; }
  once(): this { return this; }
  off(): this { return this; }
  removeListener(): this { return this; }
}
