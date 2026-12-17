import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readClaudeInputBlocked, readClaudeStopOutcome, readClaudeTranscriptInterrupted, readClaudeTranscriptModel, readClaudeTranscriptTail, readClaudeTranscriptTitle } from './transcript.js';

/**
 * The transcript format is documented as internal and unstable, so what is asserted
 * here is mostly what happens when it is *not* what we expect: every one of those
 * cases has to degrade to null, because a completion notification that never arrives
 * would be a worse bug than a terse one.
 */

function transcript(...entries: unknown[]): string {
  const path = join(mkdtempSync(join(tmpdir(), 'boss-transcript-')), 'session.jsonl');
  writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join('\n'));
  return path;
}

const assistant = (...content: unknown[]) => ({ type: 'assistant', message: { role: 'assistant', content } });
const text = (value: string) => ({ type: 'text', text: value });

describe('owned input rejection evidence', () => {
  const blocked = { type: 'system', subtype: 'informational', preventContinuation: true,
    promptSubmitEnding: { ending: { kind: 'blocked_by_hook' }, promptKept: false } };
  it('uses the native ending record and excludes rejections from an earlier submission', async () => {
    const path = transcript(blocked);
    assert.equal(await readClaudeInputBlocked(path, 0), true);
    const before = statSync(path).size;
    appendFileSync(path, `\n${JSON.stringify({ type: 'user', message: { content: 'next prompt' } })}\n`);
    assert.equal(await readClaudeInputBlocked(path, before), false);
    appendFileSync(path, `${JSON.stringify(blocked)}\n`);
    assert.equal(await readClaudeInputBlocked(path, before), true);
  });
  it('does not infer rejection from ordinary errors, subagents, or malformed metadata', async () => {
    const path = transcript({ ...blocked, isSidechain: true }, { ...blocked, preventContinuation: false },
      { type: 'system', content: 'an error', promptSubmitEnding: 'unknown' });
    assert.equal(await readClaudeInputBlocked(path, 0), false);
    assert.equal(await readClaudeInputBlocked('/missing/owned-session.jsonl', 0), false);
  });
});

describe('owned Stop hook outcome evidence', () => {
  const summary = { type: 'system', subtype: 'stop_hook_summary', hookCount: 1,
    hookErrors: [], hookAdditionalContext: [], preventedContinuation: false };
  it('waits for the current aggregate and distinguishes feedback from a completed Stop', async () => {
    const path = transcript(summary);
    const before = statSync(path).size;
    assert.equal(await readClaudeStopOutcome(path, before), null);
    appendFileSync(path, `\n${JSON.stringify({ ...summary, hookErrors: ['run the checks'] })}\n`);
    assert.equal(await readClaudeStopOutcome(path, before), 'continued');
    appendFileSync(path, `${JSON.stringify(summary)}\n`);
    assert.equal(await readClaudeStopOutcome(path, before), 'completed');
    assert.equal(await readClaudeStopOutcome(transcript({ ...summary, hookAdditionalContext: ['more work'] }), 0), 'continued');
    assert.equal(await readClaudeStopOutcome(transcript({ ...summary, hookErrors: ['feedback'], preventedContinuation: true }), 0), 'completed');
  });
  it('abstains on subagents, other hook summaries and incomplete or unfamiliar metadata', async () => {
    const path = transcript({ ...summary, isSidechain: true }, { ...summary, hookLabel: 'SessionStart' },
      { ...summary, hookErrors: 'unknown' }, { ...summary, hookCount: undefined });
    assert.equal(await readClaudeStopOutcome(path, 0), null);
    assert.equal(await readClaudeStopOutcome('/missing/owned-session.jsonl', 0), null);
  });
  it('never uses an earlier aggregate to finish newer foreground work', async () => {
    assert.equal(await readClaudeStopOutcome(transcript(summary, assistant(text('continuing'))), 0), null);
    assert.equal(await readClaudeStopOutcome(transcript(summary, { type: 'user', message: { content: 'new input' } }), 0), null);
    assert.equal(await readClaudeStopOutcome(transcript(summary, { ...assistant(text('child progress')), isSidechain: true }), 0), 'completed');
  });
  it('finishes a Stop followed by entries Claude only records, but not by a new message', async () => {
    // Claude 2.1.321 on hq-box, 2026-12-08: a subagent's report, already handed back,
    // is recorded as its task-notification right after the Stop hooks; no model call follows.
    const recorded = { queueTranscriptOnly: true, queueSkipAttachments: true };
    const companion = { type: 'user', isMeta: true, turnCompanion: true, ...recorded,
      message: { role: 'user', content: '<system-reminder>\n<tools-used-before-summary>SubagentHandback</tools-used-before-summary>\n</system-reminder>' } };
    const notification = { type: 'user', ...recorded, origin: { kind: 'task-notification' }, promptSource: 'system',
      message: { role: 'user', content: '<task-notification>\n<task-id>a70f470e4aabdf746</task-id>\n<status>completed</status>\n</task-notification>' } };
    const path = transcript(summary, { type: 'system', subtype: 'turn_duration', pendingBackgroundAgentCount: 1 }, companion, notification);
    assert.equal(await readClaudeStopOutcome(path, 0), 'completed');
    appendFileSync(path, `\n${JSON.stringify({ type: 'user', message: { content: 'new input' } })}\n`);
    assert.equal(await readClaudeStopOutcome(path, 0), null);
  });
});

describe('readClaudeTranscriptTail', () => {
  it('returns the last thing the assistant said', async () => {
    const path = transcript(
      assistant(text('starting')),
      { type: 'user', message: { role: 'user', content: 'and now?' } },
      assistant(text('Added the retry wrapper.')),
    );
    assert.equal(await readClaudeTranscriptTail(path), 'Added the retry wrapper.');
  });

  it('walks back past a closing tool call to find the prose', async () => {
    // The last assistant entry is very often a tool_use with no text in it — the
    // agent ran something and stopped. Giving up there would report almost every
    // finished Session as having said nothing.
    const path = transcript(
      assistant(text('Running the tests now.')),
      assistant({ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'pnpm test' } }),
    );
    assert.equal(await readClaudeTranscriptTail(path), 'Running the tests now.');
  });

  it('joins several text blocks from one message', async () => {
    const path = transcript(assistant(text('First.'), { type: 'tool_use', id: 'x' }, text('Second.')));
    assert.equal(await readClaudeTranscriptTail(path), 'First.\nSecond.');
  });

  it('ignores a subagent talking to itself', async () => {
    const path = transcript(
      assistant(text('the real answer')),
      { ...assistant(text('a subagent thinking out loud')), isSidechain: true },
    );
    assert.equal(await readClaudeTranscriptTail(path), 'the real answer');
  });

  it('reads only the tail of a very long transcript', async () => {
    // A transcript runs to tens of megabytes and the interesting entry is the last
    // one, so this must not cost the Operator a slow notification.
    const filler = Array.from({ length: 4_000 }, (_, index) => assistant(text(`turn ${index} ${'x'.repeat(200)}`)));
    const path = transcript(...filler, assistant(text('the very last word')));
    assert.equal(await readClaudeTranscriptTail(path), 'the very last word');
  });

  it('degrades to null rather than throwing on anything unexpected', async () => {
    assert.equal(await readClaudeTranscriptTail('/nonexistent/session.jsonl'), null);
    assert.equal(await readClaudeTranscriptTail(transcript()), null);
    // A shape we do not recognise is not an error; it is a future version.
    assert.equal(await readClaudeTranscriptTail(transcript({ type: 'assistant', message: 'a plain string' })), null);
    assert.equal(await readClaudeTranscriptTail(transcript({ type: 'something-new' })), null);
    assert.equal(await readClaudeTranscriptTail(transcript(assistant())), null);

    const truncated = join(mkdtempSync(join(tmpdir(), 'boss-transcript-')), 'session.jsonl');
    writeFileSync(truncated, '{"type":"assistant","mess');
    assert.equal(await readClaudeTranscriptTail(truncated), null);
  });
});

describe('readClaudeTranscriptTitle', () => {
  const aiTitle = (value: string) => ({ type: 'ai-title', aiTitle: value, sessionId: 'x' });
  const customTitle = (value: string) => ({ type: 'custom-title', customTitle: value, sessionId: 'x' });

  it("returns Claude Code's latest generated title", async () => {
    const path = transcript(aiTitle('First go'), assistant(text('hi')), aiTitle('Hub page session labels'), assistant(text('done')));
    assert.equal(await readClaudeTranscriptTitle(path), 'Hub page session labels');
  });

  it('prefers the title the Operator gave it, until they clear it', async () => {
    assert.equal(await readClaudeTranscriptTitle(transcript(customTitle('Login fix'), aiTitle('Fix login database error'))), 'Login fix');
    assert.equal(await readClaudeTranscriptTitle(transcript(customTitle('Login fix'), customTitle(''), aiTitle('Fix login database error'))), 'Fix login database error');
  });

  it('finds a title near the top when the tail has none', async () => {
    const long = 'x'.repeat(600 * 1024);
    const path = transcript({ type: 'user', message: { role: 'user', content: 'go' } }, aiTitle('Early title'), assistant(text(long)), assistant(text('end')));
    assert.equal(await readClaudeTranscriptTitle(path), 'Early title');
  });

  it('degrades to null for no title, a broken line, or no file', async () => {
    assert.equal(await readClaudeTranscriptTitle(transcript(assistant(text('hi')))), null);
    const broken = join(mkdtempSync(join(tmpdir(), 'boss-transcript-')), 'session.jsonl');
    writeFileSync(broken, '{"type":"ai-title","aiTitle":\n');
    assert.equal(await readClaudeTranscriptTitle(broken), null);
    assert.equal(await readClaudeTranscriptTitle('/nonexistent/session.jsonl'), null);
  });
});

describe('readClaudeTranscriptModel', () => {
  const answered = (model: string, extra: Record<string, unknown> = {}) => ({
    type: 'assistant',
    message: { role: 'assistant', model, content: [text('hi')] },
    ...extra,
  });

  it('returns the model the last answer came from, so a /model switch shows', async () => {
    assert.equal(await readClaudeTranscriptModel(transcript(answered('claude-sonnet-5'), answered('claude-opus-5-5'))), 'claude-opus-5-5');
  });

  it("passes over a subagent's model and Claude Code's own synthetic entries", async () => {
    const path = transcript(
      answered('claude-opus-5-5'),
      answered('claude-haiku-4-5-20251001', { isSidechain: true }),
      answered('<synthetic>'),
    );
    assert.equal(await readClaudeTranscriptModel(path), 'claude-opus-5-5');
  });

  it('degrades to null for no model, a broken line, or no file', async () => {
    assert.equal(await readClaudeTranscriptModel(transcript(assistant(text('hi')))), null);
    const broken = join(mkdtempSync(join(tmpdir(), 'boss-transcript-')), 'session.jsonl');
    writeFileSync(broken, '{"type":"assistant","message":{"model":\n');
    assert.equal(await readClaudeTranscriptModel(broken), null);
    assert.equal(await readClaudeTranscriptModel('/nonexistent/session.jsonl'), null);
  });
});

describe('readClaudeTranscriptInterrupted', () => {
  const user = (content: unknown) => ({ type: 'user', message: { role: 'user', content } });

  it('ignores a previous interruption when only metadata has arrived after the next input boundary', async () => {
    const path = transcript(user('[Request interrupted by user]'));
    const boundary = statSync(path).size;
    appendFileSync(path, '\n' + JSON.stringify({ type: 'ai-title', aiTitle: 'A new title' }) + '\n');
    assert.equal(await readClaudeTranscriptInterrupted(path, boundary), false);
    appendFileSync(path, JSON.stringify(user('[Request interrupted by user]')) + '\n');
    assert.equal(await readClaudeTranscriptInterrupted(path, boundary), true);
  });

  it('sees a Turn the Operator stopped, with or without a tool running', async () => {
    assert.equal(await readClaudeTranscriptInterrupted(transcript(user('fix it'), assistant(text('On it')), user([text('[Request interrupted by user]')]))), true);
    assert.equal(
      await readClaudeTranscriptInterrupted(
        transcript(user('fix it'), assistant({ type: 'tool_use', id: 't1', name: 'Bash', input: {} }), user([{ type: 'tool_result', tool_use_id: 't1', content: '[Request interrupted by user for tool use]' }])),
      ),
      true,
    );
    assert.equal(await readClaudeTranscriptInterrupted(transcript(user('fix it'), { type: 'system', subtype: 'x' }, user('[Request interrupted by user]'))), true);
    const recorded = { ...user('<task-notification>\n<task-id>a70f470e4aabdf746</task-id>\n</task-notification>'), queueTranscriptOnly: true, origin: { kind: 'task-notification' } };
    assert.equal(await readClaudeTranscriptInterrupted(transcript(user('fix it'), assistant(text('On it')), user([text('[Request interrupted by user]')]), recorded)), true);
  });

  it('sees nothing in a Turn still going, or one that ended on its own', async () => {
    assert.equal(await readClaudeTranscriptInterrupted(transcript(user('fix it'), assistant(text('Done.')))), false);
    assert.equal(
      await readClaudeTranscriptInterrupted(transcript(user('fix it'), assistant({ type: 'tool_use', id: 't1', name: 'Bash', input: {} }), user([{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]))),
      false,
    );
    // The Operator quoting the mark in a new prompt is a new prompt, not an interrupt.
    assert.equal(await readClaudeTranscriptInterrupted(transcript(user('why did it say [Request interrupted by user]?'))), false);
    assert.equal(await readClaudeTranscriptInterrupted('/nonexistent/session.jsonl'), false);
  });
});
