import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { normaliseRemote, readCheckout } from './repository.js';

describe('normaliseRemote', () => {
  it('makes every way of cloning the same repository read the same', () => {
    for (const url of [
      'git@github.com:acme/boss-agent.git',
      'https://github.com/acme/boss-agent',
      'https://github.com/acme/boss-agent.git/',
      'ssh://git@github.com:22/acme/boss-agent.git',
      'git+ssh://git@GitHub.com/acme/boss-agent',
      'https://github.com/ACME/Boss-Agent.git',
    ]) {
      assert.equal(normaliseRemote(url), 'github.com/acme/boss-agent', url);
    }
  });

  it('never keeps a user or a password', () => {
    assert.equal(normaliseRemote('https://acme:ghp_secret@github.com/acme/boss-agent.git'), 'github.com/acme/boss-agent');
    assert.equal(normaliseRemote('https://oauth2:glpat-secret@gitlab.example.com:8443/team/app.git'), 'gitlab.example.com/team/app');
    assert.equal(normaliseRemote('deploy@git.example.com:team/app.git'), 'git.example.com/team/app');
  });

  it('gives nothing for a remote that is a path on this machine', () => {
    for (const url of ['/srv/git/app.git', '../app', 'file:///srv/git/app.git', '', '   ']) {
      assert.equal(normaliseRemote(url), null, url);
    }
  });
});

describe('readCheckout', () => {
  function checkout(config: string, head = 'ref: refs/heads/main\n'): string {
    const root = mkdtempSync(join(tmpdir(), 'boss-repo-'));
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git', 'config'), config);
    writeFileSync(join(root, '.git', 'HEAD'), head);
    return root;
  }

  it('reads origin and the branch, from the checkout or anywhere inside it', () => {
    const root = checkout(
      '[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://github.com/other/boss-agent\n[remote "origin"]\n\turl = git@github.com:acme/boss-agent.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
    );
    mkdirSync(join(root, 'packages', 'daemon'), { recursive: true });
    assert.deepEqual(readCheckout(root), { repository: 'github.com/acme/boss-agent', branch: 'main' });
    assert.deepEqual(readCheckout(join(root, 'packages', 'daemon')), { repository: 'github.com/acme/boss-agent', branch: 'main' });
  });

  it('takes the only remote when it is not called origin, and none when it would have to choose', () => {
    assert.equal(readCheckout(checkout('[remote "github"]\n\turl = https://github.com/acme/boss-agent\n'))?.repository, 'github.com/acme/boss-agent');
    const two = checkout('[remote "a"]\n\turl = https://github.com/a/x\n[remote "b"]\n\turl = https://github.com/b/x\n');
    assert.equal(readCheckout(two)?.repository, null);
  });

  it('says no branch when HEAD is detached, and no Repository without a remote', () => {
    assert.deepEqual(readCheckout(checkout('[core]\n\tbare = false\n', '0123456789abcdef0123456789abcdef01234567\n')), {
      repository: null,
      branch: null,
    });
  });

  it('follows a worktree to its main checkout config, keeping the worktree branch', () => {
    const main = checkout('[remote "origin"]\n\turl = https://github.com/acme/boss-agent\n');
    const worktreeGit = join(main, '.git', 'worktrees', 'feature');
    mkdirSync(worktreeGit, { recursive: true });
    writeFileSync(join(worktreeGit, 'commondir'), '../..\n');
    writeFileSync(join(worktreeGit, 'HEAD'), 'ref: refs/heads/feat/fleet-status\n');
    const worktree = mkdtempSync(join(tmpdir(), 'boss-worktree-'));
    writeFileSync(join(worktree, '.git'), `gitdir: ${worktreeGit}\n`);
    assert.deepEqual(readCheckout(worktree), { repository: 'github.com/acme/boss-agent', branch: 'feat/fleet-status' });
  });

  it('gives nothing outside a checkout', () => {
    // The scratch directory may itself sit inside a checkout, so the search stops at it.
    const plain = mkdtempSync(join(tmpdir(), 'boss-plain-'));
    mkdirSync(join(plain, 'src'));
    assert.equal(readCheckout(join(plain, 'src'), { ceiling: plain }), null);
  });
});
