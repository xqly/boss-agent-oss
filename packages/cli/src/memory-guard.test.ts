import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { it } from 'node:test';

interface Killed { pid: number; rss: number; command: string[] }
const { guardMemory } = await import(new URL('../../../scripts/memory-guard.mjs', import.meta.url).href) as {
  guardMemory(root: number, options: { limit?: number; intervalMs?: number; onKill?: (found: Killed) => void }): () => void;
};

/**
 * A test that runs away with the memory is killed by scripts/test.mjs and named, rather
 * than left to the kernel's OOM killer, which took every intern on the Leader with it.
 */
it('kills a process under the run that passes the limit, and says which test file it ran', { skip: process.platform !== 'linux', timeout: 20_000 }, async (t) => {
  // A test file's process under `node --test`, allocating as a failing assert's diff does.
  // It stops by itself at 1 GiB, so a guard that never fires cannot take the machine.
  const hog = 'const kept = []; setInterval(() => { kept.push(Buffer.alloc(32 << 20, 1)); if (kept.length >= 32) process.exit(1); }, 10);';
  const runner = spawn(process.execPath, ['-e', `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(hog)}, 'web-page.test.js'], { stdio: 'ignore' }); setInterval(() => {}, 1000);`], { stdio: 'ignore' });
  t.after(() => runner.kill('SIGKILL'));
  const killed = await new Promise<Killed>((resolve) => {
    const stop = guardMemory(runner.pid!, { limit: 256 << 20, intervalMs: 50, onKill: (found) => { stop(); resolve(found); } });
  });
  assert.ok(killed.rss > 256 << 20, String(killed.rss));
  assert.ok(killed.command.includes('web-page.test.js'), killed.command.join(' '));
  assert.notEqual(killed.pid, runner.pid, 'the runner itself stayed within the limit');
});
