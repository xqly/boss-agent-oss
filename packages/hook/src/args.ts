import { join } from 'node:path';
import { OWNER_SENTINEL, bossHome } from '@boss/protocol';
import { defaultAuditPath } from './audit.js';

export interface HookArgs {
  /**
   * The ownership sentinel from the installed command line. Path-independent on
   * purpose: matching on path substrings breaks when the package moves, and
   * matching the exact command breaks on any upgrade (ARCHITECTURE §4.8).
   */
  owner: string;
  socketPath: string;
  auditPath: string;
  stdinTimeoutMs: number;
  parentPollMs: number;
  /** Which agent installed this hook (`--agent=claude`), or null when it did not say. */
  agent: string | null;
  /** Whether this agent's install reports every Turn's start and rest (`--turns`). */
  turns: boolean;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): HookArgs {
  const flags = new Map<string, string>();
  for (const arg of argv) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (match) flags.set(match[1]!, match[2] ?? 'true');
  }
  return {
    owner: flags.get('owner') ?? OWNER_SENTINEL,
    socketPath: flags.get('socket') ?? env.BOSS_SOCKET?.trim() ?? join(bossHome(env), 'daemon.sock'),
    auditPath: flags.get('audit') ?? defaultAuditPath(env),
    stdinTimeoutMs: numberFlag(flags.get('stdin-timeout-ms'), 10_000),
    parentPollMs: numberFlag(flags.get('parent-poll-ms'), 2_000),
    agent: flags.get('agent')?.trim() || null,
    turns: flags.get('turns') === 'true',
  };
}

function numberFlag(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
