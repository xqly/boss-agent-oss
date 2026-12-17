import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createTranscriptPullRequestReader, pullRequestsIn } from './pull-requests.js';
import { TRANSCRIPT_READ_BYTES } from './transcript.js';

const named = (text: string) => pullRequestsIn(text).map(({ repository, number }) => `${repository}#${number}`);

describe('pull request links in what was said', () => {
  it('reads full github.com links whatever their suffix, once each, and nothing that only looks like one', () => {
    assert.deepEqual(named([
      'Opened https://github.com/acme/boss-agent/pull/154 — see [the diff](https://github.com/acme/boss-agent/pull/154/files).',
      'Also HTTP://WWW.GitHub.com/ACME/Boss-Agent/pull/154#discussion_r1, github.com/acme/app.js/pull/7/commits/abc1234,',
      'and https://github.com/acme/app/pull/12).',
    ].join('\n')), ['acme/boss-agent#154', 'acme/app.js#7', 'acme/app#12']);
    // A branch's "new pull request" page, a bare number, the API host and lists of them are not pull requests.
    assert.deepEqual(named('https://github.com/acme/boss-agent/pull/new/feat/x PR #124 #83 https://api.github.com/repos/x/y/pulls/1 '
      + 'https://github.com/acme/boss-agent/pulls https://github.com/acme/boss-agent/pull/0 https://github.com/acme/boss-agent/issues/9 '
      + 'https://notgithub.com/a/b/pull/2 https://github.com/a/b/pull/12abc'), []);
  });
});

describe('the pull requests a native record names', () => {
  const fixture = () => ({ agent: 'fixture', agentSessionId: 'mine', transcriptPath: join(mkdtempSync(join(tmpdir(), 'pull-requests-')), 'session.jsonl') });
  /** One record per line: `{owner, text}`; a record of another conversation makes the file another's. */
  const reader = () => createTranscriptPullRequestReader({
    extract: (row, session) => row.owner !== undefined && row.owner !== session.agentSessionId ? null : typeof row.text === 'string' ? [row.text] : [],
    inspect: (text) => text.includes('"owner"'),
  });
  const line = (text: string, extra: Record<string, unknown> = {}) => JSON.stringify({ text, ...extra }) + '\n';
  const link = (number: number) => `https://github.com/acme/boss-agent/pull/${number}`;

  it('keeps every one a growing record ever named, reading only what was appended', async () => {
    const source = fixture();
    const read = reader();
    writeFileSync(source.transcriptPath, line(`opened ${link(1)}`) + line('no link here') + line(`and ${link(2)}`));
    assert.deepEqual((await read(source))?.map((ref) => ref.number), [1, 2]);
    // The last line is still being written: what it names shows now, and once.
    appendFileSync(source.transcriptPath, line(`again ${link(1)}`) + JSON.stringify({ text: `then ${link(3)}` }).slice(0, -1));
    assert.deepEqual((await read(source))?.map((ref) => ref.number), [1, 2]);
    appendFileSync(source.transcriptPath, '}\n' + line(`last ${link(4)}`));
    assert.deepEqual((await read(source))?.map((ref) => ref.number), [1, 2, 3, 4]);
    // A record replaced by another file is read again from its start.
    const replacement = source.transcriptPath + '.new';
    writeFileSync(replacement, line(`only ${link(9)}`));
    renameSync(replacement, source.transcriptPath);
    assert.deepEqual((await read(source))?.map((ref) => ref.number), [9]);
  });

  it('passes over a line longer than one read without losing what follows it', async () => {
    const source = fixture();
    writeFileSync(source.transcriptPath, line(`first ${link(1)}`) + line(`${link(2)} ${'x'.repeat(TRANSCRIPT_READ_BYTES + 10)}`) + line(`after ${link(3)}`));
    assert.deepEqual((await reader()(source))?.map((ref) => ref.number), [1, 3]);
  });

  it('names nothing from a file that turns out to be another conversation\'s, or one that is not there', async () => {
    const source = fixture();
    writeFileSync(source.transcriptPath, line(`mine ${link(1)}`) + line('', { owner: 'someone-else' }) + line(`theirs ${link(2)}`));
    assert.deepEqual(await reader()(source), []);
    assert.deepEqual(await reader()({ ...source, transcriptPath: source.transcriptPath + '.missing' }), []);
    assert.equal(await reader()({ ...source, transcriptPath: null }), null);
  });
});
