import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const HOOK = fileURLToPath(new URL('./main.js', import.meta.url));

/** Runs the installed hook on one event and reports what it did. */
async function run(event: Record<string, unknown>, env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'boss-hook-helper-'));
  const socketPath = join(dir, 'daemon.sock');
  const auditPath = join(dir, 'audit.log');
  let connections = 0;
  const server = createServer((socket) => { connections++; socket.destroy(); });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  try {
    const child = spawn(process.execPath, [HOOK, '--owner=boss', `--socket=${socketPath}`, `--audit=${auditPath}`], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stdin.end(JSON.stringify(event));
    const [code] = await once(child, 'close') as [number | null];
    return { code, stdout, connections, audit: readFileSync(auditPath, 'utf8') };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('a Boss Agent helper is never a Session', () => {
  it('says nothing, reaches no Node and hands any request back', async () => {
    for (const event of [
      { hook_event_name: 'SessionStart', session_id: 'helper', cwd: tmpdir(), source: 'startup' },
      { hook_event_name: 'UserPromptSubmit', session_id: 'helper', cwd: tmpdir(), prompt: 'title this' },
      { hook_event_name: 'PermissionRequest', session_id: 'helper', cwd: tmpdir(), tool_name: 'Bash', tool_input: { command: 'true' } },
    ]) {
      const result = await run(event, { BOSS_HELPER: 'title' });
      assert.equal(result.code, 0);
      assert.equal(result.stdout, '', 'no decision is printed, so the request goes back to the agent');
      assert.equal(result.connections, 0);
      assert.match(result.audit, /Boss Agent helper/);
    }
    const ordinary = await run({ hook_event_name: 'SessionStart', session_id: 'terminal', cwd: tmpdir(), source: 'startup' }, { BOSS_HELPER: '' });
    assert.ok(ordinary.connections > 0, 'without the marker the same event reaches the Node');
  });
});
