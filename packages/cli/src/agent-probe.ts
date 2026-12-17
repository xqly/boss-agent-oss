import { execFile } from 'node:child_process';
import { KNOWN_AGENT_KINDS, agentBinFor, type DaemonConfig } from '@boss/daemon';
import type { AgentReport } from '@boss/protocol';

/**
 * Asks each agent this Node could run what version it is, for the Node report.
 *
 * Asking means starting the agent, which is not free on a small machine, so an answer
 * is kept for `ttlMs`, a second caller waits on the first rather than asking again,
 * and the agents are asked one at a time rather than all started at once.
 * Once an answer is old, the next caller gets it all the same while a fresh one is
 * asked for: a report should not wait on `--version`, and versions change rarely.
 * Never blocks the Daemon: the agents are run asynchronously and each is given
 * `timeoutMs` to answer.
 */
export function createAgentProbe(
  config: DaemonConfig,
  options: { ttlMs?: number; timeoutMs?: number; now?: () => number; run?: VersionRunner } = {},
): () => Promise<AgentReport[]> {
  const ttlMs = options.ttlMs ?? 10 * 60 * 1000;
  const now = options.now ?? Date.now;
  const run = options.run ?? runVersion(options.timeoutMs ?? 20_000);
  let cached: { at: number; reports: Promise<AgentReport[]> } | null = null;
  let refreshing: Promise<AgentReport[]> | null = null;

  const ask = async (): Promise<AgentReport[]> => {
    const at = now();
    const answer: AgentReport[] = [];
    for (const kind of KNOWN_AGENT_KINDS) answer.push(await describe(kind, agentBinFor(config, kind), run, at));
    cached = { at, reports: Promise.resolve(answer) };
    return answer;
  };

  return () => {
    if (cached && now() - cached.at < ttlMs) return cached.reports;
    refreshing ??= ask().finally(() => (refreshing = null));
    // Nothing to show yet: the first caller waits, and so does any that comes meanwhile.
    return cached ? cached.reports : refreshing;
  };
}

export type VersionRunner = (bin: string) => Promise<string>;

async function describe(kind: string, bin: string, run: VersionRunner, at: number): Promise<AgentReport> {
  try {
    const out = await run(bin);
    const version = out.split('\n').find((line) => line.trim() !== '')?.trim() ?? null;
    return { kind, bin, available: true, version, error: null, checked_at: at };
  } catch (error) {
    return { kind, bin, available: false, version: null, error: reasonOf(error), checked_at: at };
  }
}

/**
 * `not_installed` and `timed_out` are words for a surface to translate; anything else
 * is the agent's own first line of complaint, passed on as it is.
 */
function reasonOf(error: unknown): string {
  const failure = error as NodeJS.ErrnoException & { killed?: boolean };
  if (failure.code === 'ENOENT') return 'not_installed';
  if (failure.killed) return 'timed_out';
  return failure.message?.split('\n')[0] ?? String(error);
}

function runVersion(timeoutMs: number): VersionRunner {
  return (bin) =>
    new Promise((resolve, reject) => {
      execFile(bin, ['--version'], { encoding: 'utf8', timeout: timeoutMs }, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      });
    });
}
