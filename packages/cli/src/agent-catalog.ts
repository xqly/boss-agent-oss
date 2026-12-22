/**
 * What Boss Agent knows about each agent it runs, for finding, installing, updating and
 * signing in to it (ADR-0050). Below the Agent Adapter seam: the Daemon and HQ see only
 * the kinds.
 */

export type AgentKind = 'claude' | 'codex';
export const AGENT_KINDS: readonly AgentKind[] = ['claude', 'codex'];

export interface AgentFacts {
  kind: AgentKind;
  /** The command's name on a path. */
  command: string;
  /**
   * The oldest version Boss Agent runs; one older is offered an update, never started.
   * Integration installed at least these before ADR-0050.
   */
  minimum: string;
  /** Its maker's page, which the Agents page links to. */
  docs: string;
  /** Its own sign-in, as the Boss would type it on a remote machine. */
  login: readonly string[];
  /** Its own update command, for a copy the Boss installed themselves. */
  update: readonly string[];
  /** The npm package an install of the Boss's own may have come from. */
  npmPackage: string;
  /** Reads `x.y.z` out of what its `--version` printed. */
  parseVersion(output: string): string | null;
}

const version = /(\d+\.\d+\.\d+)/;

export const AGENT_FACTS: Readonly<Record<AgentKind, AgentFacts>> = {
  claude: {
    kind: 'claude',
    command: 'claude',
    minimum: '2.1.321',
    docs: 'https://code.claude.com/docs',
    login: ['auth', 'login'],
    update: ['update'],
    npmPackage: '@anthropic-ai/claude-code',
    // `2.1.321 (Claude Code)`
    parseVersion: (output) => version.exec(output.split('\n').find((line) => line.trim()) ?? '')?.[1] ?? null,
  },
  codex: {
    kind: 'codex',
    command: 'codex',
    minimum: '0.166.0',
    docs: 'https://github.com/openai/codex',
    // A browser sign-in returns to the machine's own localhost, which a phone cannot reach.
    login: ['login', '--device-auth'],
    update: ['update'],
    npmPackage: '@openai/codex',
    // `codex-cli 0.166.0`
    parseVersion: (output) => /codex(?:-cli)?\s+(\d+\.\d+\.\d+)/i.exec(output)?.[1] ?? version.exec(output)?.[1] ?? null,
  },
};

export function isAgentKind(value: unknown): value is AgentKind {
  return value === 'claude' || value === 'codex';
}

/** Whether version `a` is older than `b`, comparing `x.y.z` numerically. */
export function olderThan(a: string, b: string): boolean {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference < 0;
  }
  return false;
}
