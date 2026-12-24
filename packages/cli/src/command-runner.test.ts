import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import { createLogger } from '@boss/protocol';
import { CommandRunner } from './command-runner.js';

/**
 * Commands a confirmed Proposal runs on a Leader (ADR-0038). What is guarded: a run id
 * runs once however often it is asked, a command and everything it started stop at the
 * time limit, what it prints is capped, and a Leader that turned commands off runs none.
 */

const silent = createLogger({ write: () => {} });
const runner = (enabled = true) => new CommandRunner({ enabled, logger: silent, shell: '/bin/sh' });

describe('CommandRunner', () => {
  it('runs a run id once, however often it is asked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-run-'));
    writeFileSync(join(dir, 'count'), '');
    const commands = runner();
    const run = { run_id: 'run-once-1', cwd: dir, command: 'echo x >> count; echo ran', timeout_ms: 5_000 };
    const [first, second] = await Promise.all([commands.run(run), commands.run(run)]);
    const third = await commands.run(run);
    assert.equal(first.status, 'finished');
    assert.deepEqual(second, first);
    assert.deepEqual(third, first);
    assert.equal(readFileSync(join(dir, 'count'), 'utf8'), 'x\n');
    assert.ok(first.status === 'finished' && first.exit_code === 0 && first.output.trim() === 'ran');
  });

  it('stops a command and what it started at the time limit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-run-'));
    const result = await runner().run({ run_id: 'run-timeout-1', cwd: dir, command: 'sleep 60 & echo $! > child; wait', timeout_ms: 1_000 });
    assert.equal(result.status, 'finished');
    // Left running, the child would hold the run for its whole minute.
    assert.ok(result.status === 'finished' && result.timed_out && result.duration_ms < 30_000);
    const child = Number(readFileSync(join(dir, 'child'), 'utf8'));
    const gone = () => { try { process.kill(child, 0); return false; } catch { return true; } };
    // Killed, it is still listed until the process that adopted it has collected it.
    for (let tries = 0; !gone() && tries < 100; tries++) await delay(20);
    assert.ok(gone(), 'the background child is gone too');
  });

  it('keeps the start and the end of a long output, without escape codes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-run-'));
    const result = await runner().run({ run_id: 'run-long-1', cwd: dir, command: "printf '\\033[31mred\\033[0m\\n'; yes 0123456789 | head -c 300000; echo; echo the-end", timeout_ms: 10_000 });
    assert.ok(result.status === 'finished');
    if (result.status !== 'finished') return;
    assert.equal(result.truncated, true);
    assert.ok(result.output_bytes > 300_000);
    assert.ok(result.output.length <= 66 * 1024, `kept ${result.output.length}`);
    assert.match(result.output, /^red\n/);
    assert.match(result.output, /the-end\n$/);
  });

  it('refuses every run on a Leader that turned commands off, and a folder that is not there', async () => {
    assert.deepEqual(await runner(false).run({ run_id: 'run-off-1', cwd: '/', command: 'true', timeout_ms: 1_000 }), { status: 'refused', error: 'disabled' });
    assert.deepEqual(await runner().run({ run_id: 'run-gone-1', cwd: '/nonexistent/boss', command: 'true', timeout_ms: 1_000 }), { status: 'refused', error: 'cwd_unavailable' });
  });
});
