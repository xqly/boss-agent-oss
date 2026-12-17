import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PullRequestRef } from '@boss/protocol';
import { createPullRequestLookup, PULL_REQUEST_REUSE_MS, type GhRunner } from './pull-request-state.js';

const ref = (repository: string, number: number): PullRequestRef => ({ repository, number });
/** What `gh api graphql` printed for each alias, keyed by the pull request it was asked about. */
function github(answers: Record<string, unknown>, failWith?: number) {
  const asked: string[][] = [];
  const run: GhRunner = async (args) => {
    const variables = new Map<string, string>();
    for (let index = 0; index < args.length - 1; index++) if (args[index] === '-f' || args[index] === '-F') {
      const [name, ...value] = args[index + 1]!.split('=');
      variables.set(name!, value.join('='));
    }
    const wanted = [...variables.keys()].filter((name) => /^n\d+$/.test(name)).map((name) => `${variables.get('o' + name.slice(1))}/${variables.get('r' + name.slice(1))}#${variables.get(name)}`);
    asked.push(wanted);
    const stdout = JSON.stringify({ data: Object.fromEntries(wanted.map((key, index) => [`p${index}`, answers[key] ?? null])) });
    if (failWith !== undefined) throw Object.assign(new Error('gh failed'), { code: failWith, stdout });
    return stdout;
  };
  return { run, asked };
}

describe('pull request states from the Node\'s gh login', () => {
  it('reads each state and GitHub\'s spelling, and marks what cannot be seen unavailable', async () => {
    // gh exits 1 when one of them cannot be found, still printing the rest.
    const { run } = github({
      'ACME/Boss-Agent#154': { nameWithOwner: 'acme/boss-agent', pullRequest: { title: 'Side chats', state: 'MERGED', isDraft: false } },
      'acme/app#1': { nameWithOwner: 'acme/app', pullRequest: { title: 'Draft', state: 'OPEN', isDraft: true } },
      'acme/app#2': { nameWithOwner: 'acme/app', pullRequest: { title: 'Open', state: 'OPEN', isDraft: false } },
      'acme/app#3': { nameWithOwner: 'acme/app', pullRequest: { title: 'Closed', state: 'CLOSED', isDraft: false } },
      'acme/app#4': { nameWithOwner: 'acme/app', pullRequest: null },
    }, 1);
    const lookup = createPullRequestLookup({ run });
    const answer = await lookup([ref('ACME/Boss-Agent', 154), ref('acme/app', 1), ref('acme/app', 2), ref('acme/app', 3), ref('acme/app', 4), ref('gone/repo', 5)], { refresh: true });
    assert.equal(answer.error, null);
    assert.deepEqual(answer.pull_requests, [
      { repository: 'acme/boss-agent', number: 154, title: 'Side chats', state: 'merged' },
      { repository: 'acme/app', number: 1, title: 'Draft', state: 'draft' },
      { repository: 'acme/app', number: 2, title: 'Open', state: 'open' },
      { repository: 'acme/app', number: 3, title: 'Closed', state: 'closed' },
      { repository: 'acme/app', number: 4, state: 'unavailable' },
      { repository: 'gone/repo', number: 5, state: 'unavailable' },
    ]);
  });

  it('still lists the links when gh is missing, not logged in or fails, and says which', async () => {
    const cases: Array<[unknown, string]> = [['ENOENT', 'gh_missing'], [4, 'gh_auth'], [1, 'gh_failed']];
    for (const [code, error] of cases) {
      const run: GhRunner = async () => { throw Object.assign(new Error('gh failed'), { code, stdout: '' }); };
      assert.deepEqual(await createPullRequestLookup({ run })([ref('acme/app', 1)], { refresh: true }),
        { pull_requests: [ref('acme/app', 1)], error }, String(code));
    }
  });

  it('reuses states for a minute when the task is opened again, and otherwise asks only for new ones', async () => {
    const clock = { now: 0 };
    const { run, asked } = github({ 'acme/app#1': { nameWithOwner: 'acme/app', pullRequest: { title: 'One', state: 'OPEN', isDraft: false } } });
    const lookup = createPullRequestLookup({ run, now: () => clock.now });
    await lookup([ref('acme/app', 1)], { refresh: true });
    clock.now = PULL_REQUEST_REUSE_MS - 1;
    await lookup([ref('acme/app', 1)], { refresh: true });
    clock.now = 10 * PULL_REQUEST_REUSE_MS;
    // While the task stays open, a pull request it names since is looked up alone.
    await lookup([ref('acme/app', 1), ref('acme/app', 2)], { refresh: false });
    // Opening it again reads only the states over a minute old.
    await lookup([ref('acme/app', 1), ref('acme/app', 2)], { refresh: true });
    assert.deepEqual(asked, [['acme/app#1'], ['acme/app#2'], ['acme/app#1']]);
  });
});
