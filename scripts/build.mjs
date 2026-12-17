import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = new URL('../packages/cli/dist/build-info.json', import.meta.url);
function identity() {
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return { commit: git('rev-parse', 'HEAD'), dirty: !!git('status', '--porcelain=v1', '--untracked-files=all') };
  } catch { return { commit: null, dirty: true }; }
}
const before = identity();
rmSync(output, { force: true });
execFileSync('pnpm', ['exec', 'tsc', '--build', ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' });
if (!process.argv.includes('--clean')) {
  const after = identity();
  mkdirSync(new URL('../packages/cli/dist/', import.meta.url), { recursive: true });
  const temporary = new URL(`./build-info.${process.pid}.json`, output);
  writeFileSync(temporary, JSON.stringify({ commit: before.commit, dirty: before.dirty || after.dirty || before.commit !== after.commit }) + '\n');
  renameSync(temporary, output);
  // Only the installed deployment is integrated; feature worktrees are untouched.
  // This also covers the first upgrade started by an older update worker.
  execFileSync(process.execPath, [fileURLToPath(new URL('./prepare.mjs', import.meta.url)), '--integrate'], { cwd: root, stdio: 'inherit' });
}
