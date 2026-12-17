import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createCodexSessionTitleReader } from './session-title.js';

describe('Codex native Session names', () => {
  it('takes the last native name for the exact id and notices late writes and renames', async () => {
    const home = mkdtempSync(join(tmpdir(), 'codex-titles-'));
    const path = join(home, 'session_index.jsonl');
    const read = createCodexSessionTitleReader(home);
    assert.equal(await read('a'), null);
    writeFileSync(path, JSON.stringify({ id: 'a', thread_name: 'First', updated_at: '2026-10-30T00:00:00Z' }) + '\n');
    assert.equal(await read('a'), 'First');
    assert.equal(await read('ab'), null);
    appendFileSync(path, '{broken\n' + JSON.stringify({ id: 'b', thread_name: 'Other' }) + '\n' + JSON.stringify({ id: 'a', thread_name: 'Renamed' }) + '\n');
    assert.deepEqual(await Promise.all([read('a'), read('b')]), ['Renamed', 'Other']);
    appendFileSync(path, JSON.stringify({ id: 'a', thread_name: '  ' }) + '\n');
    assert.equal(await read('a'), 'Renamed');
  });

  it('recovers from a partial appended line and a replaced index', async () => {
    const home = mkdtempSync(join(tmpdir(), 'codex-titles-'));
    const path = join(home, 'session_index.jsonl');
    const read = createCodexSessionTitleReader(home);
    writeFileSync(path, '{"id":"a","thread_name":');
    assert.equal(await read('a'), null);
    appendFileSync(path, '"Late"}\n');
    assert.equal(await read('a'), 'Late');
    writeFileSync(path, JSON.stringify({ id: 'a', thread_name: 'After replacement' }) + '\n');
    assert.equal(await read('a'), 'After replacement');
  });
});
