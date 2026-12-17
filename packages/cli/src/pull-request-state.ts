import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  PULL_REQUEST_REPOSITORY, PULL_REQUEST_TITLE_MAX, pullRequestKey,
  type PullRequestLookup, type PullRequestLookupError, type PullRequestRef, type PullRequestState,
} from '@boss/protocol';

/** Runs `gh` with these arguments and resolves with what it printed; rejects as `execFile` does. */
export type GhRunner = (args: readonly string[]) => Promise<string>;

/** A task opened again within this long shows the states already read (ADR-0030). */
export const PULL_REQUEST_REUSE_MS = 60_000;
/** After a failure, requests in quick succession share its answer instead of waiting on `gh` again. */
const FAILURE_REUSE_MS = 10_000;
/** Shorter than the Hub's query deadline, so a slow GitHub still gets the links an answer. */
const GH_TIMEOUT_MS = 5_000;
const KEPT = 500;

const execute = promisify(execFile);
const runGh: GhRunner = async (args) => (await execute('gh', [...args], {
  timeout: GH_TIMEOUT_MS, maxBuffer: 1024 * 1024,
  env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' },
})).stdout;

interface Known { repository: string; title?: string; state?: PullRequestState; at: number }

/**
 * Asks GitHub through the Node's own `gh` login, one fixed read-only query for all the
 * pull requests not yet known (ADR-0021's rule for GitHub queries). Looked-up states are
 * kept: `refresh` reads again those older than a minute; otherwise only new ones are read.
 */
export function createPullRequestLookup(options: { run?: GhRunner; now?: () => number } = {}): PullRequestLookup {
  const run = options.run ?? runGh;
  const now = options.now ?? Date.now;
  const known = new Map<string, Known>();
  let failure: { error: PullRequestLookupError; at: number } | null = null;
  // One `gh` at a time: a second request for the same pull requests then finds them known.
  let queue: Promise<unknown> = Promise.resolve();
  const answer = async (refs: readonly PullRequestRef[], refresh: boolean) => {
    const at = now();
    const due = refs.filter((ref) => {
      const saved = known.get(pullRequestKey(ref));
      return !saved || (refresh && at - saved.at >= PULL_REQUEST_REUSE_MS);
    });
    let error: PullRequestLookupError | null = null;
    if (due.length > 0) {
      if (failure && at - failure.at < FAILURE_REUSE_MS) error = failure.error;
      else {
        try {
          for (const [key, value] of await lookUp(run, due)) {
            known.delete(key);
            known.set(key, { ...value, at });
          }
          while (known.size > KEPT) known.delete(known.keys().next().value!);
          failure = null;
        } catch (failed) {
          error = failed instanceof GhFailure ? failed.reason : 'gh_failed';
          failure = { error, at };
        }
      }
    }
    const pull_requests = refs.map((ref): PullRequestRef => {
      const saved = known.get(pullRequestKey(ref));
      if (!saved) return { repository: ref.repository, number: ref.number };
      return { repository: saved.repository, number: ref.number, ...(saved.title !== undefined ? { title: saved.title } : {}), ...(saved.state ? { state: saved.state } : {}) };
    });
    return { pull_requests, error };
  };
  return (refs, { refresh }) => {
    const result = queue.then(() => answer(refs, refresh));
    queue = result.catch(() => {});
    return result;
  };
}

class GhFailure extends Error {
  constructor(readonly reason: PullRequestLookupError) { super(reason); }
}

/** Owner, name and number travel as GraphQL variables, never as query text. */
async function lookUp(run: GhRunner, due: readonly PullRequestRef[]): Promise<Map<string, Omit<Known, 'at'>>> {
  const declarations: string[] = [];
  const fields: string[] = [];
  const variables: string[] = [];
  due.forEach((ref, index) => {
    const [owner, name] = ref.repository.split('/');
    declarations.push(`$o${index}: String!, $r${index}: String!, $n${index}: Int!`);
    fields.push(`p${index}: repository(owner: $o${index}, name: $r${index}) { nameWithOwner pullRequest(number: $n${index}) { title state isDraft } }`);
    variables.push('-f', `o${index}=${owner}`, '-f', `r${index}=${name}`, '-F', `n${index}=${ref.number}`);
  });
  const query = `query(${declarations.join(', ')}) { ${fields.join(' ')} }`;
  let stdout: string;
  try {
    stdout = await run(['api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`, ...variables]);
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: unknown };
    if (failed.code === 'ENOENT') throw new GhFailure('gh_missing');
    // gh's exit status when it has no login for the host.
    if (failed.code === 4) throw new GhFailure('gh_auth');
    // A pull request or repository that cannot be found fails the whole command, yet
    // gh still prints the answer for the others.
    if (typeof failed.stdout === 'string' && failed.stdout.trim()) stdout = failed.stdout;
    else throw new GhFailure('gh_failed');
  }
  let data: unknown;
  try { data = (JSON.parse(stdout) as { data?: unknown }).data; } catch { throw new GhFailure('gh_failed'); }
  if (!isRecord(data)) throw new GhFailure('gh_failed');
  const found = new Map<string, Omit<Known, 'at'>>();
  due.forEach((ref, index) => {
    const repository = data[`p${index}`];
    const pull = isRecord(repository) ? repository.pullRequest : null;
    const spelled = isRecord(repository) && typeof repository.nameWithOwner === 'string' && PULL_REQUEST_REPOSITORY.test(repository.nameWithOwner)
      ? repository.nameWithOwner : ref.repository;
    if (!isRecord(pull)) {
      found.set(pullRequestKey(ref), { repository: spelled, state: 'unavailable' });
      return;
    }
    const state = pull.state === 'MERGED' ? 'merged' : pull.state === 'CLOSED' ? 'closed'
      : pull.state === 'OPEN' ? (pull.isDraft === true ? 'draft' : 'open') : undefined;
    found.set(pullRequestKey(ref), { repository: spelled, ...(typeof pull.title === 'string' ? { title: pull.title.slice(0, PULL_REQUEST_TITLE_MAX) } : {}), ...(state ? { state } : {}) });
  });
  return found;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
