import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createClaudePullRequestReader, createClaudeSessionHistoryReader } from './history.js';

const text = (value: string) => ({ type: 'text', text: value });
const row = (uuid: string, type: string, content: unknown, extra = {}) => ({ uuid, sessionId: 'native', timestamp: '2026-11-03T01:00:00.000Z', type, message: { role: type, content }, ...extra });
function fixture(...rows: unknown[]) {
  const transcriptPath = join(mkdtempSync(join(tmpdir(), 'native-history-')), 'session.jsonl');
  writeFileSync(transcriptPath, rows.map((r) => JSON.stringify(r)).join('\n'));
  return { agent: 'claude', agentSessionId: 'native', transcriptPath };
}

describe('native message history', () => {
  it('reads user input and assistant text while excluding tools, context and subagents', async () => {
    const source = fixture(
      row('p1', 'user', '修复构建'), row('a1', 'assistant', [text('开始检查'), { type: 'thinking', thinking: 'internal' }, text('正在运行测试')]),
      row('tool', 'assistant', [{ type: 'tool_use', id: 'call', name: 'Bash', input: { command: 'pwd' } }]),
      row('result', 'user', [{ type: 'tool_result', content: 'private tool result' }]),
      row('side', 'assistant', [text('a subagent')], { isSidechain: true }),
      row('meta', 'user', 'hook context', { isMeta: true }), row('compact', 'user', 'generated context', { isCompactSummary: true }),
      row('foreign', 'assistant', [text('other session')], { sessionId: 'other' }),
      row('a2', 'assistant', [text('完成')]), row('interrupt', 'user', '[Request interrupted by user]'),
      row('p2', 'user', [text('继续')]), row('a3', 'assistant', [text('下一轮')]),
    );
    const history = await createClaudeSessionHistoryReader()(source);
    assert.equal(history?.truncated, false);
    assert.deepEqual(history?.messages.map((m) => [m.role, m.text, m.turn_id]), [
      ['user', '修复构建', ''], ['assistant', '开始检查\n正在运行测试', ''], ['assistant', '完成', ''],
      ['user', '继续', ''], ['assistant', '下一轮', ''],
    ]);
  });

  it('finds neither words nor work in what was only run in Claude Code, but a skill is a prompt', async () => {
    // As Claude Code 2.1.321 writes /mcp and a ! command.
    const ranInClaudeCode = [
      row('caveat', 'user', '<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request…</local-command-caveat>', { isMeta: true }),
      row('mcp', 'user', '<command-name>/mcp</command-name>\n            <command-message>mcp</command-message>\n            <command-args></command-args>'),
      row('mcp-output', 'user', '<local-command-stdout>Authentication successful. Connected to cloudflare.</local-command-stdout>'),
      row('shell', 'user', '<bash-input>git status</bash-input>'),
      row('shell-output', 'user', '<bash-stdout>On branch main</bash-stdout><bash-stderr></bash-stderr>'),
    ];
    const idle = await createClaudeSessionHistoryReader()(fixture(...ranInClaudeCode));
    assert.deepEqual([idle?.messages, idle?.has_work], [[], false]);

    const skill = '<command-message>grill-me</command-message>\n<command-name>/grill-me</command-name>\n<command-args>the plan</command-args>';
    const asked = await createClaudeSessionHistoryReader()(fixture(...ranInClaudeCode, row('skill', 'user', skill)));
    assert.deepEqual([asked?.messages.map((m) => m.text), asked?.has_work], [[skill], true]);
  });
});

describe('the pull requests a Claude conversation names', () => {
  const link = (number: number) => `https://github.com/acme/boss-agent/pull/${number}`;
  it('reads what was said and the pull requests Claude links the session to, never tool input or output', async () => {
    const source = fixture(
      row('p1', 'user', `看看 ${link(1)}`),
      row('tool', 'assistant', [{ type: 'tool_use', id: 'call', name: 'Bash', input: { command: `gh pr view ${link(2)}` } }]),
      row('result', 'user', [{ type: 'tool_result', content: `${link(3)} from gh pr list` }]),
      { type: 'pr-link', sessionId: 'native', prNumber: 4, prUrl: link(4), prRepository: 'acme/boss-agent', timestamp: '2026-11-03T01:00:00.000Z' },
      { type: 'pr-link', sessionId: 'other', prNumber: 5, prUrl: link(5), prRepository: 'acme/boss-agent', timestamp: '2026-11-03T01:00:00.000Z' },
      row('meta', 'user', `injected ${link(6)}`, { isMeta: true }), row('compact', 'user', `summary ${link(7)}`, { isCompactSummary: true }),
      row('side', 'assistant', [text(`subagent ${link(8)}`)], { isSidechain: true }),
      row('foreign', 'assistant', [text(`other session ${link(9)}`)], { sessionId: 'other' }),
      row('a1', 'assistant', [text(`PR #4 已开：${link(4)}，另见 ${link(10)}`)]),
    );
    assert.deepEqual((await createClaudePullRequestReader()(source))?.map((ref) => ref.number), [1, 4, 10]);
  });
});
