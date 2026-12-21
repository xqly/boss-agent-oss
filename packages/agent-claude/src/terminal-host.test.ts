import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { retainsBackground } from '@boss/protocol';
import { ClaudeTerminalHost, type TerminalBinding } from './terminal-host.js';

/** A persistent terminal's saved row, as its hooks find it; no tmux server is involved. */
function host() {
  const terminals = new ClaudeTerminalHost(mkdtempSync(join(tmpdir(), 'boss-terminal-host-')));
  const row: TerminalBinding = {
    id: randomUUID(), nativeId: null, pane: null, server: null, cwd: terminals.root, bin: 'claude', args: [], node: process.execPath,
    entry: 'cli', hook: [], env: {}, input: { owner: 'terminal', generation: 0, pending: false, attention: false },
    state: 'settled', exit: null, transcript: null, deliveries: [], createdAt: Date.now(),
  };
  terminals.store.write(row);
  const nativeId = randomUUID();
  const hook = (hook_event_name: string, extra: Record<string, unknown> = {}) => terminals.recordHook(row.id, { hook_event_name, session_id: nativeId, ...extra });
  /** The counts alone, as of no particular time. */
  const counts = () => { const { details, ...rest } = terminals.background(nativeId)!; return { ...rest, observed_at: 0 }; };
  return { terminals, row, nativeId, hook, counts };
}

describe('persistent terminal background snapshots', () => {
  it('stops counting a child at its SubagentStop and keeps the process until the parent\'s Stop', async () => {
    const { terminals, nativeId, hook, counts } = host();
    const registry = (...ids: string[]) => ({ background_tasks: ids.map((id) => ({ id, type: 'subagent', status: 'running' })), session_crons: [] });
    await hook('UserPromptSubmit', { prompt: 'research', turn_id: 'turn-1' });
    await hook('SubagentStart', { agent_id: 'a1' });
    await hook('SubagentStart', { agent_id: 'a2' });
    await hook('Stop', { turn_id: 'turn-1', last_assistant_message: 'still researching', ...registry('a1', 'a2') });
    assert.deepEqual(counts(), { tasks: 2, scheduled: 0, known: true, observed_at: 0 });
    // Claude sends SubagentStop while the child's own entry still reads running.
    await hook('SubagentStop', { agent_id: 'a1', ...registry('a1', 'a2') });
    assert.deepEqual(counts(), { tasks: 1, scheduled: 0, known: true, report_pending: true, observed_at: 0 });
    assert.deepEqual(terminals.background(nativeId)!.details?.tasks.map((task) => task.id), ['a2']);
    await hook('SubagentStop', { agent_id: 'a2', ...registry('a2') });
    assert.deepEqual({ ...terminals.background(nativeId), observed_at: 0 }, { tasks: 0, scheduled: 0, known: true, report_pending: true, observed_at: 0 });
    assert.equal(retainsBackground(terminals.background(nativeId)), true, 'the report may not have woken the parent yet');
    await hook('UserPromptSubmit', { prompt: 'task notification', turn_id: 'turn-2' });
    await hook('Stop', { turn_id: 'turn-2', last_assistant_message: 'final report', ...registry() });
    assert.deepEqual({ ...terminals.background(nativeId), observed_at: 0 }, { tasks: 0, scheduled: 0, known: true, observed_at: 0 });
    assert.equal(retainsBackground(terminals.background(nativeId)), false);
  });

  it('lists each task with its launch, and keeps the last list read when a hook carries none', async () => {
    const { terminals, nativeId, hook } = host();
    await hook('UserPromptSubmit', { prompt: 'watch CI', turn_id: 'turn-1' });
    const before = Date.now();
    await hook('PostToolUse', { tool_name: 'Monitor', tool_use_id: 'toolu_1', tool_response: { taskId: 'bmon1', timeoutMs: 1 } });
    await hook('PostToolUse', { tool_name: 'Bash', tool_use_id: 'toolu_2', tool_response: { stdout: 'ok' } });
    await hook('Stop', { turn_id: 'turn-1', background_tasks: [
      { id: 'bmon1', type: 'shell', status: 'running', description: 'CI', command: 'gh run watch' },
      { id: 'a1', type: 'subagent', status: 'running', description: 'Research', agent_type: 'Explore' },
    ], session_crons: [] });
    const listed = terminals.background(nativeId)!.details!;
    assert.equal(listed.tasks[0]!.kind, 'monitor', 'the registry calls a Monitor a shell');
    assert.ok(listed.tasks[0]!.started_at! >= before);
    assert.equal(listed.tasks[1]!.started_at, undefined, 'no launch was seen for it');
    // SubagentStart carries no registry: the count is a guess, and the list is the last one read.
    await hook('UserPromptSubmit', { prompt: 'more', turn_id: 'turn-2' });
    await hook('SubagentStart', { agent_id: 'a2' });
    const guessed = terminals.background(nativeId)!;
    assert.equal(guessed.known, false);
    assert.deepEqual(guessed.details, listed);
    await hook('Stop', { turn_id: 'turn-2', background_tasks: [], session_crons: [] });
    assert.equal(terminals.background(nativeId)!.details, undefined, 'a registry that lists nothing clears the list');
  });
});

describe('persistent terminal input', () => {
  // Claude drops the invisible characters of a paste before its hook sees the message.
  // Compared exactly, a message sent from the phone was refused for lack of a zero-width
  // space, and the terminal was left waiting for attention.
  it('takes a remote message its hook reports without the invisible characters Claude dropped', async () => {
    const { terminals, row, hook } = host();
    const text = '_a person confirms the cause_\u200b\nwhat is this?';
    terminals.store.write({ ...row, input: { ...row.input, owner: 'remote' }, deliveries: [{ id: 'c1', text, phase: 'dispatching', at: Date.now() }] });
    assert.equal(await hook('UserPromptSubmit', { prompt: '_a person confirms the cause_\nwhat is this?', turn_id: 'turn-1' }), true);
    const stored = terminals.store.read(row.id)!;
    assert.equal(stored.deliveries[0]!.phase, 'accepted');
    assert.equal(stored.input.attention, false);
  });

  // Claude Code stands a question over its box at the end of a Turn, with Yes chosen, and
  // the question takes no paste. The Enter of a message sent from the phone answered it.
  it('presses no Enter for a remote message the box does not show', async (t) => {
    const { terminals, row, nativeId } = host();
    terminals.store.write({ ...row, nativeId, pane: '%1', server: 'fixture', input: { ...row.input, owner: 'remote' } });
    t.mock.method(terminals, 'live', () => true);
    const rule = '─'.repeat(40);
    const question = `${rule}\n  Teach auto mode about your environment?\n  ❯ 1. Yes\n    2. Not now\n  Enter to confirm · Esc to cancel\n${rule}\n❯ \n${rule}\n`;
    const keys: string[][] = [];
    t.mock.method(terminals, 'command', (args: string[]) => {
      if (args[0] === 'send-keys') keys.push(args);
      return args[0] === 'capture-pane' ? question : '';
    });
    assert.equal(await terminals.submit(nativeId, 'how is it going?', 'c1'), true);
    assert.deepEqual(keys, []);
    assert.equal(terminals.delivery(nativeId, 'c1'), 'dispatching');
  });
});
