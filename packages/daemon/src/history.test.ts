import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EventLog } from './eventlog.js';
import { ACTIVITY_INPUT_STRING_MAX, ACTIVITY_STEPS, HISTORY_BYTE_BUDGET, activityInput, readHistory, readTurnActivity } from './history.js';

const sid = 's_app000000';

function logWithSession(): EventLog {
  const log = new EventLog(':memory:');
  log.insertSession({ id: sid, project: 'app', origin: 'daemon', cwd: '/srv/app', agentSessionId: null, model: null, state: 'working' });
  return log;
}

describe('readHistory', () => {
  it('keeps the files a prompt carried, whether its Turn started or still waits (ADR-0035)', () => {
    const log = logWithSession();
    const picture = { id: 'a0000000000000001', name: 'shot.png', path: '/home/u/.boss/attachments/a0000000000000001/shot.png', size: 9, mime: 'image/png', image: true };
    const notes = { id: 'a0000000000000002', name: 'notes.pdf', path: '/home/u/.boss/attachments/a0000000000000002/notes.pdf', size: 9, mime: 'application/pdf', image: false };
    log.execution.acceptTurn('t_started', sid, 'c1', 'What failed?', { attachments: [picture] });
    log.append('turn.started', sid, { turn_id: 't_started', text: 'What failed?', attachments: [picture, { id: 'not-one' }] });
    log.execution.acceptTurn('t_waiting', sid, 'c2', '', { attachments: [notes] });
    const prompts = readHistory(log, sid).entries.filter((entry) => entry.kind === 'prompt');
    assert.deepEqual(prompts.map((entry) => entry.kind === 'prompt' && [entry.turn_id, entry.text, entry.attachments]), [
      ['t_started', 'What failed?', [picture]],
      ['t_waiting', '', [notes]],
    ]);
    log.close();
  });

  it('recognizes appended native aliases and retains identity when one representation leaves the read window', () => {
    const log = logWithSession();
    const original = { id: 'input-record', at: 1, turn_id: 'native', role: 'user' as const, text: 'continue' };
    const native = { ...original, id: 'native-item', at: 2, aliases: [original.id] };
    assert.equal(log.recordTranscriptMessages(sid, [original]), 1);
    assert.equal(log.recordTranscriptMessages(sid, [native]), 1);
    assert.equal(log.recordTranscriptMessages(sid, [{ ...native, aliases: [] }]), 0);
    assert.equal(log.recentEvents(sid, 100, ['session.message']).length, 1);
    assert.equal(readHistory(log, sid).entries.length, 1);
    log.close();
  });

  it('keeps a fallback reply for a different known Turn even when its text repeats', () => {
    const log = logWithSession();
    log.recordTranscriptMessages(sid, [{ id: 'a1', at: Date.now() - 1, turn_id: 'first', role: 'assistant', text: 'Done' }]);
    log.append('session.settled', sid, { agent_turn_id: 'second', summary: 'Done' });
    assert.equal(readHistory(log, sid).entries.filter((e) => e.kind === 'output').length, 2);
    log.close();
  });

  it('backfills original timestamps once and keeps terminal results, approvals and outcomes', () => {
    const log = new EventLog(':memory:');
    log.insertSession({ id: sid, project: 'app', origin: 'terminal', cwd: '/srv/app', agentSessionId: 'native', model: null, state: 'settled' });
    const at = Date.now() - 1_000;
    log.append('session.settled', sid, { agent_turn_id: 'native-turn', summary: 'Done', completion: true });
    log.append('approval.requested', sid, { approval_id: 'a1', kind: 'approval', tool_name: 'Shell', tool_input: {} });
    log.append('approval.decided', sid, { approval_id: 'a1', outcome: 'allowed', decided_by: 'operator' });
    const messages = [
      { id: 'p1', at, turn_id: 'native-turn', role: 'user' as const, text: 'fix this' },
      { id: 'a1', at: at + 1, turn_id: 'native-turn', role: 'assistant' as const, text: 'Checking' },
      { id: 'a2', at: at + 2, turn_id: 'native-turn', role: 'assistant' as const, text: 'Done' },
    ];
    assert.equal(log.recordTranscriptMessages(sid, messages), 3);
    assert.equal(log.recordTranscriptMessages(sid, messages), 0);
    const history = readHistory(log, sid);
    assert.deepEqual(history.entries.filter((e) => e.kind === 'prompt' || e.kind === 'output').map((e) => [e.kind, e.text, e.at]), [
      ['prompt', 'fix this', at], ['output', 'Checking', at + 1], ['output', 'Done', at + 2],
    ]);
    assert.equal(history.entries.filter((e) => e.kind === 'turn_end').length, 1);
    assert.equal(history.entries.find((e) => e.kind === 'approval')?.outcome, 'allowed');
    assert.equal(log.getSession(sid)?.state, 'settled', 'importing messages changes no runtime state');
    const newest = readHistory(log, sid, 3);
    assert.equal(newest.truncated, true);
    assert.equal(newest.entries.some((e) => e.kind === 'prompt'), false, 'the limit uses native time, not import order');
    log.close();
  });

  it('keeps repeated native replies and fallback results that have no imported equivalent', () => {
    const log = logWithSession();
    const at = Date.now() - 1_000;
    log.recordTranscriptMessages(sid, [
      { id: 'a1', at, turn_id: 'first', role: 'assistant', text: 'Done' },
      { id: 'a2', at: at + 1, turn_id: 'second', role: 'assistant', text: 'Done' },
    ]);
    log.append('session.settled', sid, { agent_turn_id: 'first', summary: 'Done' });
    log.append('session.settled', sid, { agent_turn_id: 'second', summary: 'Done' });
    log.append('session.settled', sid, { agent_turn_id: 'third', summary: 'Another result' });
    assert.deepEqual(readHistory(log, sid).entries.filter((e) => e.kind === 'output').map((e) => e.text), ['Done', 'Done', 'Another result']);
    assert.equal(log.recordTranscriptMessages(sid, [{ id: 'a2', at: at + 1, turn_id: 'second', role: 'assistant', text: 'Updated' }]), 1);
    assert.equal(log.recordTranscriptMessages(sid, [{ id: 'a2', at: at + 1, turn_id: 'second', role: 'assistant', text: 'Updated' }]), 0);
    log.close();
  });

  it('opens observed terminal replies and outcomes without inventing prompts, timing or cost', () => {
    const log = new EventLog(':memory:');
    log.insertSession({ id: sid, project: 'app', origin: 'terminal', cwd: '/srv/app', agentSessionId: 'native', model: null, state: 'working' });
    log.append('turn.observed', sid, { turn_id: 'observed' });
    log.append('session.settled', sid, { agent_turn_id: 'native-turn', summary: 'Plan from the terminal.' });
    log.append('session.settled', sid, { summary: null, is_error: true, interrupted: true });
    const entries = readHistory(log, sid).entries;
    assert.deepEqual(entries.map(({ at: _at, ...entry }) => entry), [
      { kind: 'output', turn_id: 'native-turn', text: 'Plan from the terminal.' },
      { kind: 'turn_end', turn_id: 'native-turn', outcome: 'completed', duration_ms: null, cost_usd: null },
      { kind: 'turn_end', turn_id: '', outcome: 'interrupted', duration_ms: null, cost_usd: null },
    ]);
  });

  it('tells a task as prompts, replies, endings and what was asked', () => {
    const log = logWithSession();
    log.append('turn.started', sid, { turn_id: 't1', text: 'fix the build' });
    log.append('turn.activity', sid, { turn_id: 't1', tool_name: 'Read' });
    log.append('approval.requested', sid, { approval_id: 'a1', kind: 'approval', tool_name: 'Bash', tool_input: { command: 'pnpm test' } });
    log.append('approval.decided', sid, { approval_id: 'a1', outcome: 'allowed', decided_by: 'surface:1' });
    log.append('turn.output', sid, { turn_id: 't1', text: 'Fixed.' });
    log.append('turn.completed', sid, { turn_id: 't1', is_error: false, interrupted: false, duration_ms: 1200, cost_usd: 0.02 });
    log.append('session.exited', sid, { reason: 'evicted', why: 'finished' });
    log.append('session.exited', sid, { reason: 'killed' });

    const { entries, truncated } = readHistory(log, sid);
    assert.equal(truncated, false);
    assert.deepEqual(
      entries.map((entry) => entry.kind),
      ['prompt', 'approval', 'output', 'turn_end', 'exited'],
      'tool activity and the routine release are left out',
    );
    const approval = entries[1]!;
    assert.ok(approval.kind === 'approval');
    assert.deepEqual(
      { outcome: approval.outcome, decided_by: approval.decided_by, tool_input: approval.tool_input },
      { outcome: 'allowed', decided_by: 'surface:1', tool_input: { command: 'pnpm test' } },
    );
    const end = entries[3]!;
    assert.ok(end.kind === 'turn_end');
    assert.equal(end.outcome, 'completed');
    assert.equal(end.cost_usd, 0.02);
    assert.ok(entries[4]!.kind === 'exited' && entries[4]!.reason === 'killed');
  });

  it('shows a result delivered only at completion once, just as an observed result is shown', () => {
    const log = logWithSession();
    log.append('turn.completed', sid, { turn_id: 't1', result: 'First answer', is_error: false, duration_ms: 20, cost_usd: null });
    log.append('session.settled', sid, { summary: null, completion: false });
    log.append('session.settled', sid, { agent_turn_id: 't2', summary: 'Second answer', completion: true, interrupted: true });
    const { entries } = readHistory(log, sid);
    assert.deepEqual(entries.map((entry) => entry.kind), ['output', 'turn_end', 'output', 'turn_end']);
    assert.deepEqual(entries.filter((entry) => entry.kind === 'output').map((entry) => entry.text), ['First answer', 'Second answer']);
    assert.equal(entries[3]?.kind === 'turn_end' && entries[3].outcome, 'interrupted');
    log.close();
  });

  it('keeps the newest events, and says when older ones were left out', () => {
    const log = logWithSession();
    for (let turn = 0; turn < 5; turn++) log.append('turn.started', sid, { turn_id: `t${turn}`, text: `prompt ${turn}` });
    // Activity does not count against the limit; only what history shows does.
    for (let i = 0; i < 20; i++) log.append('turn.activity', sid, { turn_id: 't4', tool_name: 'Read' });
    const { entries, truncated } = readHistory(log, sid, 3);
    assert.equal(truncated, true);
    assert.deepEqual(
      entries.map((entry) => entry.kind === 'prompt' && entry.text),
      ['prompt 2', 'prompt 3', 'prompt 4'],
    );
  });

  it('stays inside what the Hub socket carries', () => {
    const log = logWithSession();
    const reply = '回'.repeat(200_000); // 600 KB of UTF-8
    for (let turn = 0; turn < 6; turn++) log.append('turn.output', sid, { turn_id: `t${turn}`, text: reply });
    const { entries, truncated } = readHistory(log, sid);
    assert.equal(truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(entries)) <= HISTORY_BYTE_BUDGET);
    const newest = entries.at(-1)!;
    assert.equal(newest.kind === 'output' ? newest.turn_id : null, 't5', 'the newest reply survives');
  });
});

describe('activityInput', () => {
  it('keeps what a call acts on and never a file it writes', () => {
    const content = 'x'.repeat(50_000);
    const input = activityInput({ file_path: '/srv/app/a.ts', content, replace_all: true, limit: 20, edits: [{ old: 'a', new: 'b' }], meta: { deep: true } });
    assert.equal(input!.file_path, '/srv/app/a.ts');
    assert.equal(input!.replace_all, true);
    assert.equal(input!.limit, 20);
    assert.equal((input!.content as string).length, ACTIVITY_INPUT_STRING_MAX);
    assert.ok((input!.content as string).endsWith('…'));
    assert.equal('edits' in input!, false, 'nested values are dropped');
    assert.equal('meta' in input!, false);
    assert.ok(Buffer.byteLength(JSON.stringify(input)) < 1_024);
  });
});

describe('readTurnActivity', () => {
  it('says what the Turn in progress has done, newest last, and how much', () => {
    const log = logWithSession();
    log.append('turn.started', sid, { turn_id: 't1', text: 'first' });
    log.append('turn.activity', sid, { turn_id: 't1', tool_name: 'Read', tool_input: { file_path: 'a' } });
    log.append('turn.completed', sid, { turn_id: 't1', is_error: false, interrupted: false, duration_ms: 1, result: 'ok', cost_usd: null });
    log.append('turn.started', sid, { turn_id: 't2', text: 'second' });
    for (let i = 0; i < ACTIVITY_STEPS + 5; i++) log.append('turn.activity', sid, { turn_id: 't2', tool_name: 'Bash', tool_input: { command: `step ${i}` } });
    const activity = readTurnActivity(log, sid)!;
    assert.equal(activity.turn_id, 't2');
    assert.equal(activity.count, ACTIVITY_STEPS + 5);
    assert.equal(activity.steps.length, ACTIVITY_STEPS);
    assert.deepEqual(activity.steps.at(-1)!.tool_input, { command: `step ${ACTIVITY_STEPS + 4}` });
    assert.equal(activity.steps.at(-1)!.tool_name, 'Bash');
    log.close();
  });

  it('says nothing once the Turn has ended, or before any tool was called', () => {
    const log = logWithSession();
    assert.equal(readTurnActivity(log, sid), null);
    log.append('turn.activity', sid, { turn_id: 't1', tool_name: 'Read' });
    assert.deepEqual(readTurnActivity(log, sid)!.steps.map((step) => [step.tool_name, 'tool_input' in step]), [['Read', false]]);
    log.append('turn.completed', sid, { turn_id: 't1', is_error: false, interrupted: false, duration_ms: 1, result: 'ok', cost_usd: null });
    assert.equal(readTurnActivity(log, sid), null);
    log.append('turn.activity', sid, { turn_id: 't2', tool_name: 'Grep' });
    log.append('session.exited', sid, { reason: 'crashed' });
    assert.equal(readTurnActivity(log, sid), null);
    log.close();
  });
});
