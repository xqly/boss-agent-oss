import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createCodexPullRequestReader, createCodexSessionHistoryReader } from './history.js';

const at = (n: number) => new Date(1_000 + n).toISOString();
const row = (type: string, payload: unknown, n = 0) => ({ type, timestamp: at(n), payload });
const text = (value: string) => ({ type: 'input_text', text: value });
const response = (id: string, role: string, value: string, n = 0, extra = {}) => row('response_item', { type: 'message', id, role, content: [text(value)], ...extra }, n);
const native = (id: string, type: string, value: string, n = 0) => row('event_msg', { type: 'item_completed', turn_id: 'turn-1', item: { id, type, content: [{ type: 'Text', text: value }] } }, n);
function fixture(...rows: unknown[]) {
  const transcriptPath = join(mkdtempSync(join(tmpdir(), 'native-history-')), 'rollout.jsonl');
  writeFileSync(transcriptPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return { agent: 'codex', agentSessionId: 'thread-1', transcriptPath };
}

describe('native message history', () => {
  it('recovers prompts, steering and all assistant prose once across both record representations', async () => {
    const source = fixture(
      row('session_meta', { id: 'thread-1' }), row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      response('context', 'user', 'private harness instructions', 0, { internal_chat_message_metadata_passthrough: { turn_id: 'turn-1', content_item_kinds: ['agents_md.instructions'] } }),
      response('prompt', 'user', '修复这个问题', 1), native('native-prompt', 'UserMessage', '修复这个问题', 2),
      response('aside', 'assistant', '我先检查实现', 3), native('aside', 'AgentMessage', '我先检查实现', 4),
      row('response_item', { type: 'reasoning', summary: [{ text: 'internal reasoning' }] }, 5),
      row('response_item', { type: 'function_call_output', output: 'private tool output' }, 6),
      response('steer', 'user', '再检查一次', 7), native('native-steer', 'UserMessage', '再检查一次', 8),
      response('answer', 'assistant', '修好了', 9, { phase: 'final_answer' }), native('answer', 'AgentMessage', '修好了', 10),
    );
    const history = await createCodexSessionHistoryReader()(source);
    assert.equal(history?.truncated, false);
    assert.deepEqual(history?.messages.map((m) => [m.role, m.text, m.turn_id]), [
      ['user', '修复这个问题', 'turn-1'], ['assistant', '我先检查实现', 'turn-1'],
      ['user', '再检查一次', 'turn-1'], ['assistant', '修好了', 'turn-1'],
    ]);
  });

  it('reads older response records and keeps equal messages in distinct Turns', async () => {
    const source = fixture(row('turn_context', { turn_id: 'first' }), response('p1', 'user', 'again', 1), response('a1', 'assistant', 'Done', 2),
      row('turn_context', { turn_id: 'second' }, 3), response('p2', 'user', 'again', 4), response('a2', 'assistant', 'Done', 5),
      response('system', 'developer', 'never display', 6));
    const history = await createCodexSessionHistoryReader()(source);
    assert.deepEqual(history?.messages.map((m) => [m.role, m.text, m.turn_id]), [
      ['user', 'again', 'first'], ['assistant', 'Done', 'first'], ['user', 'again', 'second'], ['assistant', 'Done', 'second'],
    ]);
  });

  it('retains a prompt identity when its native completion record is appended later', async () => {
    const source = fixture(row('turn_context', { turn_id: 'turn-1' }), response('p1', 'user', 'hello', 1));
    const read = createCodexSessionHistoryReader();
    const before = await read(source);
    appendFileSync(source.transcriptPath, JSON.stringify(native('native-p1', 'UserMessage', 'hello', 2)) + '\n');
    const after = await read(source);
    assert.ok(after?.messages[0]?.aliases?.includes(before!.messages[0]!.id));
    assert.equal(after?.messages.length, 1);
    const foreign = fixture(row('session_meta', { id: 'other-thread' }), response('a1', 'assistant', 'not this conversation', 1));
    assert.deepEqual((await read(foreign))?.messages, []);
  });
});

describe('the pull requests a Codex conversation names', () => {
  const link = (number: number) => `https://github.com/acme/boss-agent/pull/${number}`;
  it('reads what the Operator and the agent said, never harness instructions or tool output', async () => {
    const source = fixture(
      row('session_meta', { id: 'thread-1' }),
      response('context', 'user', `instructions ${link(1)}`, 0, { internal_chat_message_metadata_passthrough: { turn_id: 'turn-1', content_item_kinds: ['agents_md.instructions'] } }),
      response('prompt', 'user', `review ${link(2)}`, 1), native('native-prompt', 'UserMessage', `review ${link(2)}`, 2),
      row('response_item', { type: 'function_call', name: 'exec', arguments: JSON.stringify({ cmd: `gh pr view ${link(3)}` }) }, 3),
      row('response_item', { type: 'function_call_output', output: `${link(4)} from gh pr list` }, 4),
      native('answer', 'AgentMessage', `opened ${link(5)}`, 5), response('answer', 'assistant', `opened ${link(5)}`, 6),
      response('system', 'developer', `never ${link(6)}`, 7),
    );
    assert.deepEqual((await createCodexPullRequestReader()(source))?.map((ref) => ref.number), [2, 5]);
  });

  it('names nothing from another thread\'s rollout', async () => {
    const source = fixture(row('session_meta', { id: 'thread-2' }), response('prompt', 'user', `review ${link(2)}`, 1));
    assert.deepEqual(await createCodexPullRequestReader()(source), []);
  });
});
