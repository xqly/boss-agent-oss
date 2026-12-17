import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { silentLogger } from '@boss/protocol';
import { HookServer } from './ipc-server.js';

it('delivers an approval arriving during a handoff once, through the original connection', { timeout: 5_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hh-'));
  const socketPath = join(dir, 's');
  const calls: string[] = [];
  const server = (generation: string) => new HookServer({
    socketPath, logger: silentLogger,
    handlers: {
      onApprovalRequest(_frame, connection) {
        calls.push(generation);
        connection.respond({ v: 1, kind: 'daemon.hand_back', reason: generation });
      },
      onSettled() {}, onSessionStarted() {}, onTurnStarted() {}, onSessionEnded() {}, onAudit() {},
    },
  });
  const from = server('old');
  const to = server('new');
  t.after(async () => { await from.stop(); await to.stop(); rmSync(dir, { recursive: true, force: true }); });
  await from.start();
  assert.equal(from.pauseForHandoff(), true);
  const client = createConnection(socketPath);
  t.after(() => client.destroy());
  await once(client, 'connect');
  const reply = once(client, 'data');
  client.write(JSON.stringify({
    v: 1, kind: 'hook.approval.request', owner: 'boss', agent: 'claude', pid: process.pid, ppid: process.ppid,
    cwd: dir, agent_session_id: 'live', tool_name: 'Bash', tool_input: {}, suggestions: [], questions: null, correlation_id: null,
  }) + '\n');
  to.adoptListener(from);
  await from.stop();
  assert.deepEqual(JSON.parse(String((await reply)[0])), { v: 1, kind: 'daemon.hand_back', reason: 'new' });
  assert.deepEqual(calls, ['new']);
  assert.equal(to.pauseForHandoff(), false, 'an open hook return path prevents another handoff');
});
