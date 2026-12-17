import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createTranscriptHistoryReader, TRANSCRIPT_MESSAGE_LIMIT, TRANSCRIPT_READ_BYTES, type TranscriptMessage } from './transcript.js';

const message = (id: string, text = id): TranscriptMessage => ({ id, at: Number(id) || 1, turn_id: 'turn', role: 'assistant', text });
function fixture() {
  const transcriptPath = join(mkdtempSync(join(tmpdir(), 'history-reader-')), 'session.jsonl');
  return { agent: 'fixture', agentSessionId: 'native', transcriptPath };
}
const reader = () => createTranscriptHistoryReader((records) => records.map(({ value }) => value as unknown as TranscriptMessage));

describe('bounded transcript file reads', () => {
  it('shares concurrent reads, caches unchanged files and recovers from partial appends', async () => {
    const source = fixture();
    const read = reader();
    writeFileSync(source.transcriptPath, JSON.stringify(message('1')) + '\n{"id":');
    const [first, same] = await Promise.all([read(source), read(source)]);
    assert.equal(first, same);
    assert.equal(await read(source), first);
    assert.deepEqual(first?.messages, [message('1')]);
    appendFileSync(source.transcriptPath, JSON.stringify(message('2')).slice(6) + '\n');
    assert.deepEqual((await read(source))?.messages, [message('1'), message('2')]);
    writeFileSync(source.transcriptPath, JSON.stringify(message('3')));
    assert.deepEqual((await read(source))?.messages, [message('3')], 'a replacement/truncation invalidates the cached snapshot');
  });

  it('drops the partial first line of a bounded tail and reports omitted history', async () => {
    const source = fixture();
    writeFileSync(source.transcriptPath, JSON.stringify({ ignored: 'x'.repeat(TRANSCRIPT_READ_BYTES) }) + '\n' + JSON.stringify(message('1', '完整文本')) + '\n');
    const history = await reader()(source);
    assert.equal(history?.truncated, true);
    assert.deepEqual(history?.messages, [message('1', '完整文本')]);
  });

  it('keeps the newest messages within both display limits and deduplicates native ids', async () => {
    const source = fixture();
    const read = reader();
    writeFileSync(source.transcriptPath, Array.from({ length: TRANSCRIPT_MESSAGE_LIMIT + 2 }, (_, n) => JSON.stringify(message(String(n + 1)))).join('\n'));
    const history = await read(source);
    assert.equal(history?.truncated, true);
    assert.equal(history?.messages.length, TRANSCRIPT_MESSAGE_LIMIT);
    assert.equal(history?.messages[0]?.id, '3');
    const big = '文'.repeat(300_000);
    writeFileSync(source.transcriptPath, [message('1', big), message('2', big), message('2', big), message('3', big)].map((m) => JSON.stringify(m)).join('\n'));
    const bounded = await read(source);
    assert.equal(bounded?.truncated, true);
    assert.deepEqual(bounded?.messages.map((m) => m.id), ['2', '3']);
  });

  it('returns no evidence for missing paths, non-files and unreadable formats', async () => {
    const source = fixture();
    const read = reader();
    assert.deepEqual(await read(source), { messages: [], truncated: false, status: 'missing' });
    assert.equal(await read({ ...source, transcriptPath: null }), null);
    assert.equal(await read({ ...source, transcriptPath: tmpdir() }), null);
    writeFileSync(source.transcriptPath, '{"partial":\nnull\n[]\n');
    assert.deepEqual(await read(source), { messages: [], truncated: false, status: 'unavailable' });
  });
});
