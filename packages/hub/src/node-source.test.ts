import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { nodeSourceBundle } from './node-source.js';
import { call, enrol, startHub } from './test-harness.js';
import { generateToken, hashToken } from './tokens.js';

describe('Node installation source', () => {
  it('rejects shallow Hub checkouts before returning a bundle that a fresh Node cannot fetch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'node-shallow-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '--quiet');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(root, 'source.txt'), 'first');
    git('add', 'source.txt');
    git('commit', '--quiet', '-m', 'first');
    writeFileSync(join(root, 'source.txt'), 'second');
    git('commit', '--quiet', '-am', 'second');
    const shallow = join(root, 'shallow');
    git('clone', '--quiet', '--depth=1', pathToFileURL(root).href, shallow);
    await assert.rejects(nodeSourceBundle(shallow), /git fetch --unshallow origin/);
  });

  it('transfers the deployed commit and history without working files, other branches or credentials', async () => {
    const root = mkdtempSync(join(tmpdir(), 'node-source-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '--quiet');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(root, 'source.txt'), 'first');
    git('add', 'source.txt');
    git('commit', '--quiet', '-m', 'first');
    writeFileSync(join(root, 'source.txt'), 'deployed');
    git('commit', '--quiet', '-am', 'deployed');
    const deployed = git('rev-parse', 'HEAD').trim();
    git('checkout', '--quiet', '-b', 'other-task');
    writeFileSync(join(root, 'other.txt'), 'not deployed');
    git('add', 'other.txt');
    git('commit', '--quiet', '-m', 'another task');
    git('checkout', '--quiet', '--detach', deployed);
    writeFileSync(join(root, 'source.txt'), 'uncommitted');
    writeFileSync(join(root, 'secret.token'), 'private credential');
    git('config', 'http.extraHeader', 'Authorization: private credential');
    const file = join(root, 'source.bundle');
    writeFileSync(file, await nodeSourceBundle(root));
    const target = join(root, 'installed');
    execFileSync('git', ['init', '--quiet', target]);
    execFileSync('git', ['-C', target, 'fetch', '--quiet', file, 'HEAD']);
    execFileSync('git', ['-C', target, 'checkout', '--quiet', '-b', 'main', 'FETCH_HEAD']);
    assert.equal(readFileSync(join(target, 'source.txt'), 'utf8'), 'deployed');
    assert.equal(execFileSync('git', ['-C', target, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim(), '2');
    assert.equal(execFileSync('git', ['-C', target, 'ls-tree', '-r', '--name-only', 'HEAD'], { encoding: 'utf8' }).trim(), 'source.txt');
    assert.doesNotMatch(readFileSync(join(target, '.git/config'), 'utf8'), /private credential/);
  });

  it('requires a current Node token and never caches the download', async () => {
    const hub = await startHub();
    try {
      const token = enrol(hub.store, 'install');
      for (const [credential, status] of [[null, 401], [generateToken('node'), 401], [hub.token, 403]] as const) {
        const result = await call(hub, 'GET', '/node/v1/install.bundle', { token: credential });
        assert.equal(result.status, status);
        assert.equal(result.headers.get('cache-control'), 'no-store');
      }
      const result = await fetch(`${hub.base}/node/v1/install.bundle`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(result.status, 200);
      assert.equal(result.headers.get('content-type'), 'application/octet-stream');
      assert.equal(result.headers.get('cache-control'), 'no-store');
      const body = Buffer.from(await result.arrayBuffer());
      assert.match(body.subarray(0, 32).toString(), /^# v[23] git bundle\n/);
      hub.store.rotateNodeToken('install', hashToken(generateToken('node')));
      assert.equal((await call(hub, 'GET', '/node/v1/install.bundle', { token })).status, 401);
    } finally {
      await hub.stop();
    }
  });
});
