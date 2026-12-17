import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readOnlyTool, verifyInterruptedTool, type RecoveryProbe } from './recovery-probes.js';

it('does not classify commands that can run helpers or write output as read-only', () => {
  for (const command of ['git diff --output=changed', 'git show --output=changed', 'rg --pre=deploy pattern', "sed -n '1e deploy' file", 'git status; deploy', 'pwd && deploy']) {
    assert.equal(readOnlyTool('Bash', { command }), false, command);
  }
  for (const command of ['pwd', 'git status --short --branch', 'git worktree list --porcelain', 'rg --files --hidden', 'cat README.md']) assert.equal(readOnlyTool('Bash', { command }), true, command);
  assert.equal(readOnlyTool('unknown_external_api', { command: 'pwd' }), false);
});

it('verifies an existing worktree and branch without rerunning worktree add', async () => {
  const sha = 'a'.repeat(40);
  const calls: string[][] = [];
  const read: RecoveryProbe = async (bin, args, cwd) => {
    calls.push([bin, ...args]); assert.equal(cwd, '/source');
    if (args[0] === 'worktree') return `worktree /source/.tmp/task\0HEAD ${sha}\0branch refs/heads/feat/task\0\0`;
    if (args[0] === 'rev-parse') return sha;
    if (args[0] === 'merge-base') return '';
    assert.fail('unexpected write probe');
  };
  const result = await verifyInterruptedTool('/source', 1, 'Bash', { command: 'git worktree add --no-track -b feat/task .tmp/task origin/main' }, read);
  assert.match(result!, /Verified existing worktree/);
  assert.ok(calls.every((call) => !call.includes('add')));
  assert.equal(await verifyInterruptedTool('/source', 1, 'Bash', { command: 'git worktree add -b other .tmp/task' }, read), null);
});

it('verifies the intended PR through read-only GitHub queries and refuses a different or old PR', async () => {
  let title = 'Resume tasks';
  let createdAt = 2000;
  const read: RecoveryProbe = async (bin, args) => {
    if (bin === 'git') { assert.deepEqual(args, ['branch', '--show-current']); return 'feat/runtime\n'; }
    assert.equal(bin, 'gh');
    if (args[0] === 'repo') return JSON.stringify({ defaultBranchRef: { name: 'main' } });
    assert.deepEqual(args.slice(0, 3), ['pr', 'list', '--state']);
    return JSON.stringify([{ title, body: 'Keeps execution alive', headRefName: 'feat/runtime', baseRefName: 'main', isDraft: false, createdAt: new Date(createdAt).toISOString(), url: 'https://github.com/example/app/pull/42' }]);
  };
  const input = { command: 'gh pr create --title "Resume tasks" --body "Keeps execution alive"' };
  assert.match((await verifyInterruptedTool('/source', 1000, 'Bash', input, read))!, /pull\/42/);
  title = 'Unrelated';
  assert.equal(await verifyInterruptedTool('/source', 1000, 'Bash', input, read), null);
  title = 'Resume tasks'; createdAt = 500;
  assert.equal(await verifyInterruptedTool('/source', 1000, 'Bash', input, read), null);
});

it('never runs an arbitrary saved command to inspect its outcome', async () => {
  const read: RecoveryProbe = async () => assert.fail('unknown commands must not be executed');
  for (const command of ['deploy-production', 'git commit -m work', 'gh pr create --fill', 'git worktree add -b feat/task .tmp/task; deploy']) {
    assert.equal(await verifyInterruptedTool('/source', 1, 'Bash', { command }, read), null);
  }
});
