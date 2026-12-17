import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, type TestContext } from 'node:test';
import { createLineDecoder, encodeLine } from '@boss/protocol';

const HOOK = fileURLToPath(new URL('./main.js', import.meta.url));
const PROMPT = 'Private prompt that must never appear in diagnostics';

async function peer(t: TestContext, respond: (socket: Socket) => void) {
  const root = mkdtempSync(join(tmpdir(), 'input-ack-'));
  const socketPath = join(root, 'hook.sock');
  const sockets = new Set<Socket>();
  let requests = 0;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    const decoder = createLineDecoder();
    socket.on('data', (chunk: Buffer) => {
      for (const line of decoder.push(chunk)) {
        assert.equal(JSON.parse(line).kind, 'hook.turn.started');
        requests++;
        respond(socket);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { root, socketPath, requests: () => requests };
}

async function run(root: string, socketPath: string, owned = true) {
  const auditPath = join(root, 'audit.log');
  const child = spawn(process.execPath, [HOOK, '--owner=boss', '--agent=claude', '--turns',
    `--socket=${socketPath}`, `--audit=${auditPath}`], {
    env: { ...process.env, BOSS_HELPER: '', BOSS_PTY_SESSION: owned ? 'native-input' : '', BOSS_PTY_SOCKET: owned ? socketPath : '' },
    stdio: ['pipe', 'pipe', 'pipe'], timeout: 12_000, killSignal: 'SIGKILL',
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const closed = once(child, 'close');
  child.stdin.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'native-input',
    turn_id: 'native-turn', cwd: root, prompt: PROMPT }));
  const [code, signal] = await closed;
  assert.equal(signal, null, stderr);
  const audit = readFileSync(auditPath, 'utf8');
  assert.equal(audit.includes(PROMPT), false);
  assert.equal(stderr.includes(PROMPT), false);
  assert.equal(stdout, '');
  const report = audit.split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .find((row) => row.pid === child.pid && row.phase === 'report_completed');
  assert.ok(report, 'every completed input exchange must explain its actual outcome');
  assert.equal(report.agent_session_id, 'native-input');
  assert.equal(report.agent_turn_id, 'native-turn');
  assert.equal(report.hook_path, HOOK);
  assert.equal(report.socket_path, socketPath);
  return { code, stderr, report };
}

describe('owned input confirmation', () => {
  it('accepts a delayed acknowledgement that previously blocked valid input at 500 ms', async (t) => {
    const r = await peer(t, (socket) => {
      const timer = setTimeout(() => socket.end(encodeLine({ v: 1, kind: 'daemon.ack', approval_id: null })), 750);
      socket.once('close', () => clearTimeout(timer));
    });
    const result = await run(r.root, r.socketPath);
    assert.equal(result.code, 0);
    assert.equal(result.stderr, '');
    assert.equal(result.report.outcome, 'ack');
    assert.ok(result.report.reply_ms >= 650);
    assert.equal(r.requests(), 1);
  });

  it('refuses an unacknowledged input, identifies the expired deadline and never replays it', async (t) => {
    const r = await peer(t, () => {});
    const result = await run(r.root, r.socketPath);
    assert.equal(result.code, 2);
    assert.equal(result.report.outcome, 'ack_timeout');
    assert.equal(result.report.exit_code, 2);
    assert.ok(result.report.elapsed_ms >= result.report.timeout_ms);
    const failure = JSON.parse(result.stderr);
    assert.equal(failure.outcome, 'ack_timeout');
    assert.equal(failure.hook_pid, result.report.pid);
    assert.equal(failure.agent_turn_id, 'native-turn');
    assert.equal(r.requests(), 1);
  });

  it('preserves an explicit refusal and distinguishes it from an acknowledgement timeout', async (t) => {
    const r = await peer(t, (socket) => socket.end(encodeLine({ v: 1, kind: 'daemon.error', reason: 'terminal input does not match the submitted message' })));
    const result = await run(r.root, r.socketPath);
    assert.equal(result.code, 2);
    assert.equal(result.report.outcome, 'daemon_error');
    assert.equal(JSON.parse(result.stderr).reason, result.report.reason);
    assert.equal(result.report.reply_kind, 'daemon.error');
  });

  it('distinguishes a missing socket from a connected peer closing without acknowledgement', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'input-missing-'));
    const missing = await run(root, join(root, 'missing.sock'));
    assert.equal(missing.code, 2);
    assert.equal(missing.report.outcome, 'connect_error');
    assert.equal(missing.report.error_code, 'ENOENT');
    assert.equal(missing.report.connect_ms, null);
    const r = await peer(t, (socket) => socket.end());
    const closed = await run(r.root, r.socketPath);
    assert.equal(closed.code, 2);
    assert.equal(closed.report.outcome, 'socket_closed');
    assert.equal(typeof closed.report.connect_ms, 'number');
  });

  it('never rejects ordinary terminal input merely because observation could not report it', async (t) => {
    const r = await peer(t, (socket) => socket.end());
    const result = await run(r.root, r.socketPath, false);
    assert.equal(result.code, 0);
    assert.equal(result.stderr, '');
    assert.equal(result.report.outcome, 'socket_closed');
    assert.equal(result.report.exit_code, 0);
  });
});
