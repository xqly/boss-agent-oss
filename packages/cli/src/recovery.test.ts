import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { EventLog, type ExecutionTurn } from '@boss/daemon';
import { inspectExecution } from './recovery.js';

function fixture(t: { after(fn: () => void): void }) {
  const home = mkdtempSync(join(tmpdir(), 'recovery-inspect-'));
  const old = process.env.CLAUDE_CONFIG_DIR; process.env.CLAUDE_CONFIG_DIR = home;
  const log = new EventLog(':memory:');
  t.after(() => { if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = old; log.close(); });
  const session = log.insertSession({ id: 's1', origin: 'daemon', project: 'app', cwd: home, agentKind: 'claude', agentSessionId: 'native-original', model: null, state: 'settled' });
  const directory = join(home, 'projects', home.replace(/[^a-zA-Z0-9]/g, '-')); mkdirSync(directory, { recursive: true });
  const path = join(directory, 'native-original.jsonl');
  const at = Date.now() - 1000;
  const turn: ExecutionTurn = { id: 't1', session_id: 's1', command_id: 'c1', text: 'work', options: {}, phase: 'accepted', attempts: 1, native_turn_id: 'native-turn', recovery_id: null, reason: null, created_at: at };
  const write = (...rows: unknown[]) => writeFileSync(path, rows.map((row) => JSON.stringify({ sessionId: 'native-original', timestamp: new Date(at + 1).toISOString(), ...(row as object) })).join('\n'));
  return { session, turn, write };
}

it('recovers a native completion whose result had not reached Boss Agent', async (t) => {
  const f = fixture(t);
  f.write({ type: 'user', message: { content: 'work' } }, { type: 'assistant', message: { content: [{ type: 'text', text: 'Done once' }] } },
    { type: 'system', subtype: 'stop_hook_summary', hookCount: 1, hookErrors: [], preventedContinuation: false });
  assert.deepEqual(await inspectExecution(f.session, f.turn, []), { status: 'completed', result: 'Done once' });
});

it('continues a conversation longer than it reads when the input is in the part it read, and asks when it is not', async (t) => {
  const f = fixture(t);
  const turn = { ...f.turn, native_turn_id: null };
  const filler = (at: number) => ({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { content: [{ type: 'text', text: 'x'.repeat(9 * 1024 * 1024) }] } });
  // Weeks of earlier work make the transcript long; the interrupted input is near its end.
  f.write(filler(turn.created_at - 5000), { type: 'user', message: { content: 'work' } }, { type: 'assistant', message: { content: [{ type: 'text', text: 'Halfway' }] } });
  assert.deepEqual(await inspectExecution(f.session, turn, []), { status: 'continue', reason: 'verified_progress' });
  // The input itself is older than the newest 8 MiB: what followed it cannot all be seen.
  f.write({ type: 'user', message: { content: 'work' } }, filler(turn.created_at + 1), { type: 'assistant', message: { content: [{ type: 'text', text: 'Still going' }] } });
  assert.deepEqual(await inspectExecution(f.session, turn, []), { status: 'confirmation', reason: 'history_incomplete' });
});

it('does not use an earlier Stop or a background reply as completion of the current input', async (t) => {
  const f = fixture(t);
  const stop = { type: 'system', subtype: 'stop_hook_summary', hookCount: 1, hookErrors: [], preventedContinuation: false };
  f.write({ type: 'assistant', message: { content: [{ type: 'text', text: 'Earlier result' }] } }, stop,
    { type: 'user', message: { content: 'work' } }, { type: 'assistant', message: { content: [{ type: 'text', text: 'Still working' }] } });
  assert.equal((await inspectExecution(f.session, f.turn, [])).status, 'continue');
  f.write({ type: 'user', message: { content: 'work' } },
    { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'Subagent finished' }] } }, { ...stop, isSidechain: true });
  assert.equal((await inspectExecution(f.session, f.turn, [])).status, 'continue');
  f.write({ type: 'user', message: { content: 'work' } }, stop);
  assert.equal((await inspectExecution(f.session, f.turn, [{ id: 'background:x', name: 'background_agent', input: {}, completed: false }])).status, 'completed');
});

it('does not resume across a later unrelated user input in the same transcript', async (t) => {
  const f = fixture(t);
  f.write({ type: 'user', message: { content: 'work' } }, { type: 'user', message: { content: 'another task' } });
  assert.equal((await inspectExecution(f.session, f.turn, [])).status, 'confirmation');
});

it('recovers a completed foreground input before a later native wakeup without replaying either', async (t) => {
  const f = fixture(t);
  const stop = { type: 'system', subtype: 'stop_hook_summary', hookCount: 1, hookErrors: [], preventedContinuation: false };
  const original = { type: 'user', turnId: 'native-turn', message: { content: 'work' } };
  const wakeup = { type: 'user', turnId: 'native-wakeup', message: { content: 'Background task finished' } };
  f.write(original, { type: 'assistant', message: { content: [{ type: 'text', text: 'Foreground done' }] } }, stop, wakeup);
  assert.deepEqual(await inspectExecution(f.session, f.turn, [{ id: 'bg', name: 'background_agent', input: {}, completed: false }]), { status: 'completed', result: 'Foreground done' });
  const native: ExecutionTurn = { ...f.turn, source: 'native', text: '', native_turn_id: 'native-wakeup' };
  assert.deepEqual(await inspectExecution(f.session, native, []), { status: 'confirmation', reason: 'native_turn_interrupted' });
  f.write(original, stop, wakeup, { type: 'assistant', message: { content: [{ type: 'text', text: 'Background report' }] } }, stop);
  assert.deepEqual(await inspectExecution(f.session, native, []), { status: 'completed', result: 'Background report' });
});

it('does not infer success from a reply or a changed workspace when a write is still uncertain', async (t) => {
  const f = fixture(t);
  f.write({ type: 'assistant', message: { content: [{ type: 'text', text: 'Deploying' }] } });
  assert.equal((await inspectExecution(f.session, f.turn, [{ id: 'x', name: 'Bash', input: { command: 'deploy-production' }, completed: false }])).status, 'confirmation');
  assert.equal((await inspectExecution(f.session, f.turn, [{ id: 'x', name: 'Read', input: { file_path: 'README.md' }, completed: false }])).status, 'continue');
});

it('requires native records and unambiguous delivery before automatic continuation', async (t) => {
  const f = fixture(t);
  assert.equal((await inspectExecution(f.session, f.turn, [])).status, 'missing');
  f.write({ type: 'assistant', message: { content: [{ type: 'text', text: 'Earlier unrelated answer' }] } });
  assert.equal((await inspectExecution(f.session, { ...f.turn, phase: 'dispatching', native_turn_id: null }, [])).status, 'confirmation');
});
