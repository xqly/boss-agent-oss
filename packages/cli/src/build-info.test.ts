import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

it('stamps a clean built revision, records local changes and removes identity on clean', () => {
  const parent = mkdtempSync(join(tmpdir(), 'build-identity-'));
  const root = join(parent, 'source');
  const bin = join(parent, 'bin');
  mkdirSync(join(root, 'scripts'), { recursive: true }); mkdirSync(bin);
  for (const name of ['build.mjs', 'prepare.mjs', 'dependencies.mjs', 'setup-common.mjs']) {
    copyFileSync(new URL('../../../scripts/' + name, import.meta.url), join(root, 'scripts', name));
  }
  writeFileSync(join(root, '.gitignore'), 'packages/*/dist/\n');
  writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--quiet'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  git('add', '.'); git('commit', '--quiet', '-m', 'build inputs');
  const commit = git('rev-parse', 'HEAD');
  const build = (...args: string[]) => execFileSync(process.execPath, ['scripts/build.mjs', ...args], { cwd: root, env: { ...process.env, PATH: bin + ':' + process.env.PATH } });
  const output = join(root, 'packages/cli/dist/build-info.json');
  build();
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), { commit, dirty: false });
  writeFileSync(join(root, 'local.txt'), 'unbuilt change');
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), { commit, dirty: false }, 'moving the worktree does not change the built identity');
  build();
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), { commit, dirty: true });
  build('--clean');
  assert.equal(existsSync(output), false);
});
