import { execFile } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export type RecoveryProbe = (bin: string, args: string[], cwd: string) => Promise<string | null>;
const probe: RecoveryProbe = async (bin, args, cwd) => {
  try { return (await execute(bin, args, { cwd, timeout: 5000, maxBuffer: 512 * 1024 })).stdout; }
  catch { return null; }
};

/** Parse only a single, literal command. Never evaluate recorded shell text. */
function words(command: unknown): string[] | null {
  if (typeof command !== 'string' || /[;&|<>`\n\r$()\\]/.test(command)) return null;
  const result: string[] = [];
  let word = '', quote = '', active = false;
  for (const char of command) {
    if (quote) { if (char === quote) quote = ''; else word += char; }
    else if (char === "'" || char === '"') { quote = char; active = true; }
    else if (/\s/.test(char)) { if (active) result.push(word); word = ''; active = false; }
    else { word += char; active = true; }
  }
  if (quote) return null;
  if (active) result.push(word);
  return result;
}

const shells = new Set(['Bash', 'exec_command', 'shell_command', 'functions.exec_command', 'commandExecution']);
export function readOnlyTool(name: string, input: Record<string, unknown>): boolean {
  if (['Read', 'Glob', 'Grep', 'LS', 'WebSearch', 'WebFetch'].includes(name)) return true;
  if (!shells.has(name)) return false;
  const args = words(input.command ?? input.cmd);
  if (!args?.length) return false;
  if (args[0] === 'pwd') return args.length === 1;
  if (['cat', 'ls'].includes(args[0]!)) return true;
  if (args[0] === 'rg') return args[1] === '--files' && args.slice(2).every((arg) => !arg.startsWith('-') || ['--hidden', '--no-ignore', '-uu', '-uuu'].includes(arg));
  if (args[0] !== 'git') return false;
  if (args[1] === 'status') return args.slice(2).every((arg) => /^(?:-s|-b|--short|--branch|--porcelain(?:=v[12])?|--untracked-files(?:=(?:no|normal|all))?)$/.test(arg));
  if (args[1] === 'worktree' && args[2] === 'list') return args.slice(3).every((arg) => ['--porcelain', '-z', '-v', '--verbose'].includes(arg));
  if (args[1] === 'rev-parse') return args.slice(2).every((arg) => ['HEAD', '--show-toplevel', '--show-prefix', '--is-inside-work-tree', '--abbrev-ref'].includes(arg));
  // git diff/show, sed, rg --pre and arbitrary CLI flags can execute helpers or
  // write files. An unfamiliar command is deliberately not classified by prefix.
  return false;
}

/** Proves a small set of observable write outcomes using fixed read-only APIs. */
export async function verifyInterruptedTool(cwd: string, createdAt: number, name: string, input: Record<string, unknown>, read: RecoveryProbe = probe): Promise<string | null> {
  if (!shells.has(name)) return null;
  const args = words(input.command ?? input.cmd);
  if (!args) return null;
  const workdir = input.workdir ?? input.cwd;
  if (typeof workdir === 'string') cwd = isAbsolute(workdir) ? workdir : resolve(cwd, workdir);
  if (args[0] === 'git' && args[1] === 'worktree' && args[2] === 'add') {
    let branch: string | undefined;
    const positional: string[] = [];
    for (let at = 3; at < args.length; at++) {
      const arg = args[at]!;
      if (arg === '-b') { branch = args[++at]; if (!branch || branch.startsWith('-')) return null; }
      else if (arg === '--no-track' || arg === '--track') continue;
      else if (arg.startsWith('-')) return null;
      else positional.push(arg);
    }
    if (!branch || positional.length < 1 || positional.length > 2) return null;
    const path = resolve(cwd, positional[0]!);
    const listing = await read('git', ['worktree', 'list', '--porcelain', '-z'], cwd);
    const match = listing?.split('\0\0').map((block) => block.split('\0')).find((block) => block.includes('worktree ' + path) && block.includes('branch refs/heads/' + branch));
    const head = match?.find((field) => field.startsWith('HEAD '))?.slice(5);
    if (!head || !/^[a-f0-9]{40,64}$/.test(head)) return null;
    if (positional[1]) {
      const base = (await read('git', ['rev-parse', '--verify', positional[1] + '^{commit}'], cwd))?.trim();
      if (!base || !/^[a-f0-9]{40,64}$/.test(base) || await read('git', ['merge-base', '--is-ancestor', base, head], cwd) === null) return null;
    }
    return `Verified existing worktree ${path}, branch ${branch}, HEAD ${head}. Do not create it again.`;
  }
  if (args[0] === 'gh' && args[1] === 'pr' && args[2] === 'create') {
    const flags = new Map<string, string>();
    let draft = false;
    for (let at = 3; at < args.length; at++) {
      const arg = args[at]!;
      if (arg === '--draft' || arg === '-d') { draft = true; continue; }
      const [flag, ...inline] = arg.split('=');
      const key = ({ '-t': '--title', '-b': '--body', '-H': '--head', '-B': '--base', '-R': '--repo' } as Record<string, string>)[flag!] ?? flag!;
      if (!['--title', '--body', '--head', '--base', '--repo'].includes(key) || flags.has(key)) return null;
      const value = inline.length ? inline.join('=') : args[++at];
      if (value === undefined || value.startsWith('-')) return null;
      flags.set(key, value);
    }
    if (!flags.has('--title') || !flags.has('--body')) return null;
    const repo = flags.get('--repo');
    if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) return null;
    const repositoryArgs = repo ? ['--repo', repo] : [];
    const head = flags.get('--head') ?? (await read('git', ['branch', '--show-current'], cwd))?.trim();
    let base = flags.get('--base');
    if (!base) {
      try { base = JSON.parse(await read('gh', ['repo', 'view', ...(repo ? [repo] : []), '--json', 'defaultBranchRef'], cwd) ?? '').defaultBranchRef?.name; }
      catch { return null; }
    }
    if (!head || !base || !/^[\w./:-]+$/.test(head) || !/^[\w./-]+$/.test(base) || head.startsWith('-') || base.startsWith('-')) return null;
    try {
      const matches = JSON.parse(await read('gh', ['pr', 'list', '--state', 'all', '--head', head, '--base', base, '--limit', '30', '--json', 'url,title,body,headRefName,baseRefName,isDraft,createdAt', ...repositoryArgs], cwd) ?? '');
      const pr = Array.isArray(matches) && matches.find((row) => row.title === flags.get('--title') && row.body === flags.get('--body')
        && row.headRefName === head!.split(':').at(-1) && row.baseRefName === base && row.isDraft === draft && Date.parse(row.createdAt) >= createdAt
        && typeof row.url === 'string' && /^https:\/\/[^\s]+\/pull\/\d+$/.test(row.url));
      return pr ? `Verified existing PR ${pr.url} for ${head} into ${base}, with the requested title, body and draft state. Do not create it again.` : null;
    } catch { return null; }
  }
  return null;
}
