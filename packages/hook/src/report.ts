import { Socket } from 'node:net';
import { createLineDecoder, encodeLine, isDaemonFrame, parseLine, type DaemonFrame, type HookFrame } from '@boss/protocol';

/** Owned input gates execution; it must tolerate a busy Runtime, unlike telemetry. */
export const OWNED_INPUT_ACK_TIMEOUT_MS = 5_000;

export interface HookReport {
  outcome: 'ack' | 'connect_timeout' | 'connect_error' | 'ack_timeout' | 'socket_closed' | 'socket_error' | 'invalid_reply' | 'daemon_error' | 'unexpected_reply';
  timeout_ms: number;
  connect_timeout_ms: number;
  elapsed_ms: number;
  connect_ms: number | null;
  reply_ms: number | null;
  error_code?: string;
  reply_kind?: DaemonFrame['kind'];
  reason?: string;
}

/** One bounded exchange, with no retries: a missing receipt is not permission to replay. */
export function reportFrame(socketPath: string, frame: HookFrame, timeoutMs: number): Promise<HookReport> {
  return new Promise((resolve) => {
    const started = performance.now();
    const socket = new Socket();
    socket.setEncoding('utf8');
    const decoder = createLineDecoder();
    let connected: number | null = null;
    let finished = false;
    // Preserve the existing connection budget separately from the reply deadline.
    const connectTimeoutMs = 5_000;
    let timer = setTimeout(() => finish('connect_timeout'), connectTimeoutMs);
    function finish(outcome: HookReport['outcome'], detail: Pick<HookReport, 'error_code' | 'reply_kind' | 'reason'> = {}) {
      if (finished) return;
      finished = true;
      const ended = performance.now();
      clearTimeout(timer);
      socket.destroy();
      resolve({ outcome, timeout_ms: timeoutMs, connect_timeout_ms: connectTimeoutMs, elapsed_ms: Math.round(ended - started),
        connect_ms: connected === null ? null : Math.round(connected - started),
        reply_ms: connected === null ? null : Math.round(ended - connected), ...detail });
    }
    const failed = (error: NodeJS.ErrnoException) => finish(connected === null ? 'connect_error' : 'socket_error', { error_code: error.code ?? 'UNKNOWN' });
    socket.once('connect', () => {
      if (finished) return;
      connected = performance.now();
      clearTimeout(timer);
      timer = setTimeout(() => finish('ack_timeout'), timeoutMs);
      socket.write(encodeLine(frame));
    });
    socket.on('data', (chunk: string) => {
      try {
        for (const line of decoder.push(chunk)) {
          const reply = parseLine(line);
          if (!isDaemonFrame(reply)) { finish('invalid_reply'); break; }
          if (reply.kind === 'daemon.ack') finish('ack', { reply_kind: reply.kind });
          else if (reply.kind === 'daemon.error') finish('daemon_error', { reply_kind: reply.kind, reason: reply.reason.slice(0, 1000) });
          else finish('unexpected_reply', { reply_kind: reply.kind });
          break;
        }
      } catch { finish('invalid_reply'); }
    });
    socket.once('error', failed);
    socket.once('close', () => finish('socket_closed'));
    try { socket.connect(socketPath); }
    catch (error) { failed(error as NodeJS.ErrnoException); }
  });
}
