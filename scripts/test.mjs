#!/usr/bin/env node
// Runs the test suites with their scratch files kept out of /tmp.
//
// Tests make temporary directories freely (fake homes, SQLite files, sockets) and
// do not clean up after themselves. Pointing TMPDIR at one directory per run, under
// the repo and on disk, and removing it when the run ends keeps every suite tidy
// without each test having to. Where /tmp is RAM, as it is on a small VPS, the
// leftovers would otherwise sit in memory until the OS sweeps them days later.
//
// A test process that passes 4 GiB is killed and named (memory-guard.mjs says why).
//
//   node scripts/test.mjs                                   every package
//   BOSS_SMOKE=1 node scripts/test.mjs packages/cli/dist/smoke.test.js
//   BOSS_KEEP_TMP=1 node scripts/test.mjs                  keep it to look at
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardMemory } from './memory-guard.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const scratchParent = join(root, '.tmp');
const PREFIX = 'test-';
// A run killed before it could clean up leaves its directory; the next run takes it.
const STALE_MS = 24 * 60 * 60 * 1000;
// Tests bind Unix sockets a couple of levels under TMPDIR, and a socket path may be
// at most 104 bytes on macOS (108 on Linux). A repo checked out deep falls back to
// the system's own temporary directory rather than fail to bind.
const MAX_SCRATCH_PATH = 56;

sweepStale();
const scratch = makeScratch();
const targets =
  process.argv.length > 2
    ? process.argv.slice(2).flatMap((arg) => (existsSync(join(root, arg)) && statSync(join(root, arg)).isDirectory() ? testFilesUnder(arg) : [arg]))
    : packageDists();
const keep = process.env.BOSS_KEEP_TMP === '1';

const child = spawn(process.execPath, ['--test', ...targets], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, TMPDIR: scratch, TMUX_TMPDIR: scratch },
});

const stopGuard = guardMemory(child.pid, {
  onKill: ({ rss, command }) => console.error(`\ntest.mjs: killed ${command.find((arg) => arg.endsWith('.test.js')) ?? command.join(' ')} at ${(rss / 1024 ** 3).toFixed(1)} GiB.`
    + ' A failing assert on a DOM element or another large object renders it whole: assert on something smaller.\n'),
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (child.exitCode === null) child.kill(signal);
  });
}

child.on('exit', (code, signal) => {
  stopGuard();
  if (keep) console.error(`scratch kept: ${scratch}`);
  else rmSync(scratch, { recursive: true, force: true });
  process.exit(code ?? (signal ? 1 : 0));
});

// The test files themselves, never a directory: Node 22 and later read a positional
// argument as a glob, and a bare directory then passes as one test that ran nothing.
function packageDists() {
  const packages = join(root, 'packages');
  return readdirSync(packages)
    .map((name) => join('packages', name, 'dist'))
    .filter((dist) => existsSync(join(root, dist)))
    .flatMap((dist) => testFilesUnder(dist));
}

function testFilesUnder(dir) {
  return readdirSync(join(root, dir), { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return testFilesUnder(path);
      return entry.name.endsWith('.test.js') && hasSource(path) ? [path] : [];
    })
    .sort();
}

// tsc never removes what it built from a file that has since been deleted, so an
// older dist/ keeps running a test that is gone from src/. Only the compiled tests
// whose source is still there run.
function hasSource(path) {
  const source = path.replace(/^(packages[\\/][^\\/]+)[\\/]dist[\\/](.+)\.js$/, '$1/src/$2.ts');
  return source === path || existsSync(join(root, source));
}

function makeScratch() {
  const parent = join(scratchParent, PREFIX).length + 6 <= MAX_SCRATCH_PATH ? scratchParent : tmpdir();
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, PREFIX));
}

function sweepStale() {
  if (!existsSync(scratchParent)) return;
  const cutoff = Date.now() - STALE_MS;
  for (const name of readdirSync(scratchParent)) {
    if (!name.startsWith(PREFIX)) continue;
    const path = join(scratchParent, name);
    try {
      if (statSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true });
    } catch {
      // Gone already, or another run's: either way, not ours to fuss over.
    }
  }
}
