import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { COMMIT_ID } from '@boss/protocol';

const git = promisify(execFile);

/** HQ's own checkout, which its build came from. */
export function checkoutRoot(): string {
  return fileURLToPath(new URL('../../../', import.meta.url));
}

/**
 * Whether `ancestor` is `descendant` or in its history, in HQ's checkout: whether a Leader
 * on `ancestor` can fast-forward to `descendant`. False for a commit the checkout lacks.
 */
export async function isAncestor(ancestor: string, descendant: string, repository = checkoutRoot()): Promise<boolean> {
  if (!COMMIT_ID.test(ancestor) || !COMMIT_ID.test(descendant)) return false;
  try {
    await git('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd: repository, timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/** Only the deployed commit and its ancestors; never working files or Git config. */
export async function nodeSourceBundle(repository = checkoutRoot(), commit?: string): Promise<Buffer> {
  const { stdout: shallow } = await git('git', ['rev-parse', '--is-shallow-repository'], {
    cwd: repository, encoding: 'utf8', timeout: 10_000,
  });
  // Git can create a bundle from a shallow checkout, but a fresh fetch cannot use it.
  if (shallow.trim() === 'true') {
    throw new Error('Node installation requires complete Hub Git history; run git fetch --unshallow origin in the Hub checkout');
  }
  repository = resolve(repository);
  let scratch: string | undefined;
  try {
    if (commit !== undefined) {
      if (!COMMIT_ID.test(commit)) throw new Error('invalid source commit');
      await mkdir(join(repository, '.tmp'), { recursive: true });
      scratch = await mkdtemp(join(repository, '.tmp/source-export-'));
      const run = (args: string[]) => git('git', args, { cwd: scratch, timeout: 60_000 });
      await run(['init', '--bare', '--quiet']);
      await run(['fetch', '--quiet', '--no-tags', repository, `${commit}:refs/heads/main`]);
      await run(['symbolic-ref', 'HEAD', 'refs/heads/main']);
    }
    const { stdout } = await git('git', ['bundle', 'create', '--quiet', '-', 'HEAD'], {
    cwd: scratch ?? repository,
    encoding: 'buffer',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60_000,
  });
    return stdout;
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}
