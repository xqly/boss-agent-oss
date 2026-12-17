import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createLineDecoder, encodeLine, parseLine } from '@boss/protocol';

/**
 * A short-lived headless Claude Code that only answers control requests. It sends no
 * prompt of its own: startup hooks and MCP servers are off, and no transcript is saved,
 * so it never appears as a Session and leaves nothing behind.
 */
export const CONTROL_PROCESS_ARGS: readonly string[] = [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--no-session-persistence',
  '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
  '--settings', '{"disableAllHooks":true}',
];

export interface ControlProcessOptions {
  bin: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Added after the shared flags, such as `--model`. */
  args?: readonly string[];
  /** Prefixes request ids, so a stray response is never mistaken for ours. */
  requestPrefix: string;
  /** What a refused request rejects with. Claude's own error text may hold private settings. */
  refused: string;
  /** What every request rejects with once the process has gone. */
  exited: string;
}

/** One control-request process. Every request settles; `close` always reaps the process. */
export class ControlProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly closed: Promise<void>;
  private readonly pending = new Map<string, { resolve(value: Record<string, unknown>): void; reject(error: Error): void }>();
  private sequence = 0;
  private failure: Error | null = null;

  constructor(private readonly options: ControlProcessOptions) {
    const child = spawn(options.bin, [...CONTROL_PROCESS_ARGS, ...(options.args ?? [])], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    this.child = child;
    this.closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    child.on('error', (error) => this.fail(error));
    child.once('close', () => this.fail(new Error(options.exited)));
    child.stdin.on('error', (error) => this.fail(error));
    child.stderr.resume();
    const decoder = createLineDecoder({ maxLineBytes: 4 * 1024 * 1024 });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      try { for (const line of decoder.push(chunk)) this.consume(line); }
      catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
    });
    child.stdout.on('end', () => {
      const last = decoder.flush();
      if (last) this.consume(last);
    });
  }

  request(subtype: string, fields: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (this.failure) return reject(this.failure);
      const requestId = `${this.options.requestPrefix}${++this.sequence}`;
      this.pending.set(requestId, { resolve, reject });
      this.child.stdin.write(encodeLine({ type: 'control_request', request_id: requestId, request: { ...fields, subtype } }));
    });
  }

  /** Rejects every outstanding and later request with `error`; the first failure is kept. */
  fail(error: Error): void {
    this.failure ??= error;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }

  /** Fails outstanding requests and asks the process to end now, without waiting. */
  terminate(error: Error): void {
    this.fail(error);
    this.child.kill('SIGTERM');
  }

  /** Ends the process: stdin closed, SIGTERM after 500 ms, SIGKILL after 1 s. Resolves once it has closed. */
  async close(): Promise<void> {
    this.fail(new Error(this.options.exited));
    this.child.stdin.end();
    const terminate = setTimeout(() => this.child.kill('SIGTERM'), 500);
    const force = setTimeout(() => this.child.kill('SIGKILL'), 1_000);
    try { await this.closed; }
    finally { clearTimeout(terminate); clearTimeout(force); }
  }

  private consume(line: string): void {
    const message = parseLine<Record<string, unknown>>(line);
    if (message?.type !== 'control_response' || !record(message.response)) return;
    const response = message.response;
    const id = typeof response.request_id === 'string' ? response.request_id : null;
    const waiting = id ? this.pending.get(id) : null;
    if (!id || !waiting) return;
    this.pending.delete(id);
    if (response.subtype === 'success' && record(response.response)) waiting.resolve(response.response);
    else waiting.reject(new Error(this.options.refused));
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
