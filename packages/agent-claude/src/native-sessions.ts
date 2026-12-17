import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { NativeHolding, NativeHoldingCandidate, NativeSessionHolders } from '@boss/protocol';
import { terminalProcessStart } from './terminal-host.js';

/**
 * Claude Code's own register of the interactive sessions it runs: one
 * `<config>/sessions/<pid>.json` per process, naming the conversation that process has
 * open and the process's start time. It is internal to Claude Code, so Boss Agent only
 * reads it, fails closed on anything it does not recognise, and records the version
 * it was measured against (docs/research/claude-code-control-surfaces.md §10). The
 * messaging socket and key file each entry names are never opened.
 */
export const VERIFIED_AGAINST_CLAUDE_SESSIONS = '2.1.321';

export interface ClaudeSessionEntry {
  pid: number;
  /** The conversation this process has open, or null when the entry does not say. */
  sessionId: string | null;
  /** The process's start time as Claude recorded it: `/proc/<pid>/stat` field 22. */
  procStart: string | null;
  /** `linux:<machine-id>:pid:[<namespace>]`, or null when absent. */
  pidDomain: string | null;
}

export interface ClaudeSessionRegistryRead {
  /** False when there is no register at all: a Claude Code that keeps none. */
  present: boolean;
  entries: ClaudeSessionEntry[];
  /** Pids whose entry could not be read; one that is still running makes the register unreadable. */
  unreadable: number[];
}

/** Reads one register directory. A missing directory is an absent register, not an error. */
export function readClaudeSessionRegistry(dir: string): ClaudeSessionRegistryRead {
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return { present: false, entries: [], unreadable: [] };
  }
  const entries: ClaudeSessionEntry[] = [];
  const unreadable: number[] = [];
  for (const file of files) {
    const match = /^(\d+)\.json$/.exec(file);
    if (!match) continue;
    const named = Number(match[1]);
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    } catch {
      unreadable.push(named);
      continue;
    }
    const entry = entryOf(value);
    if (!entry || entry.pid !== named) unreadable.push(named);
    else entries.push(entry);
  }
  return { present: true, entries, unreadable };
}

function entryOf(value: unknown): ClaudeSessionEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid <= 0) return null;
  const procStart = typeof record.procStart === 'string' || typeof record.procStart === 'number' ? String(record.procStart) : null;
  return {
    pid: record.pid,
    sessionId: typeof record.sessionId === 'string' && record.sessionId ? record.sessionId : null,
    procStart: procStart && procStart.length ? procStart : null,
    pidDomain: typeof record.pidDomain === 'string' && record.pidDomain ? record.pidDomain : null,
  };
}

/**
 * The configuration directory a transcript belongs to, read from its path:
 * `<config>/projects/<project>/<session id>.jsonl`. Null for any other shape, because
 * then Boss Agent cannot know which register or settings the conversation lives under.
 */
export function claudeConfigDirOf(transcriptPath: string | null, agentSessionId: string): string | null {
  if (!transcriptPath || basename(transcriptPath) !== `${agentSessionId}.jsonl`) return null;
  const projects = dirname(dirname(transcriptPath));
  if (basename(projects) !== 'projects') return null;
  return dirname(projects);
}

/** This machine's and pid namespace's name in Claude's own terms, or null when it cannot be read. */
export function localPidDomain(): string | null {
  try {
    const machine = readFileSync('/etc/machine-id', 'utf8').trim();
    const namespace = readlinkSync('/proc/self/ns/pid');
    return machine && namespace ? `linux:${machine}:${namespace}` : null;
  } catch {
    return null;
  }
}

export interface ClaudeSessionRegistryOptions {
  /** The configuration the Runtime's own Claude runs with; another one is passed to the resumed agent. */
  configDir?: string;
  /** A process's start time, or null once it has gone. Defaults to `/proc`, so Linux only. */
  processStart?: (pid: number) => string | null;
  pidDomain?: () => string | null;
  cacheMs?: number;
  now?: () => number;
}

/**
 * Whether a Claude conversation is open in any process besides the Runtime's own
 * (ADR-0025). Every doubt is `unverified`, which no caller treats as free:
 * an unreadable entry for a live process, a matching entry from another pid
 * namespace, a transcript Boss Agent cannot place, or no register and no proof of exit.
 */
export class ClaudeSessionRegistry implements NativeSessionHolders {
  readonly agentKind = 'claude';
  private readonly cache = new Map<string, { at: number; read: ClaudeSessionRegistryRead }>();
  private readonly processStart: (pid: number) => string | null;
  private readonly cacheMs: number;
  private readonly now: () => number;
  private readonly configDir: string;
  private readonly pidDomain: () => string | null;
  private domain: string | null | undefined;

  constructor(private readonly options: ClaudeSessionRegistryOptions = {}) {
    this.processStart = options.processStart ?? terminalProcessStart;
    this.cacheMs = options.cacheMs ?? 1_000;
    this.now = options.now ?? Date.now;
    this.configDir = resolve(options.configDir ?? (process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude')));
    this.pidDomain = options.pidDomain ?? localPidDomain;
  }

  check(candidate: NativeHoldingCandidate, options: { fresh?: boolean } = {}): NativeHolding {
    if (!this.options.processStart && process.platform !== 'linux') return { status: 'unverified', reason: 'platform' };
    const config = claudeConfigDirOf(candidate.transcriptPath, candidate.agentSessionId);
    if (!config) return { status: 'unverified', reason: 'transcript' };
    const read = this.read(join(config, 'sessions'), options.fresh === true);
    const own = new Set(candidate.own);
    const domain = this.localDomain();
    for (const pid of read.unreadable) {
      if (!own.has(pid) && this.processStart(pid) !== null) return { status: 'unverified', reason: 'register' };
    }
    const observed = candidate.observed && !own.has(candidate.observed.pid) ? candidate.observed : null;
    // The process Boss Agent saw running this conversation, now registered on another one:
    // `/clear` or an in-terminal `/resume` moved it on, so it no longer writes this one.
    let observedMoved = false;
    for (const entry of read.entries) {
      if (own.has(entry.pid)) continue;
      if (entry.pidDomain !== null && domain !== null && entry.pidDomain !== domain) {
        if (entry.sessionId === candidate.agentSessionId) return { status: 'unverified', reason: 'pid_domain' };
        continue;
      }
      const start = this.processStart(entry.pid);
      if (start === null || entry.procStart === null || start !== entry.procStart) continue;
      if (entry.sessionId === null) return { status: 'unverified', reason: 'register' };
      if (entry.sessionId === candidate.agentSessionId) return { status: 'held', pid: entry.pid };
      if (observed?.pid === entry.pid) observedMoved = true;
    }
    if (observed && !observedMoved && this.processStart(observed.pid) === observed.start) return { status: 'held', pid: observed.pid };
    if (!read.present && !observed) return { status: 'unverified', reason: 'no_register' };
    if (!existsSync(candidate.transcriptPath!)) return { status: 'unverified', reason: 'transcript' };
    return resolve(config) === this.configDir ? { status: 'free' } : { status: 'free', env: { CLAUDE_CONFIG_DIR: config } };
  }

  private read(dir: string, fresh: boolean): ClaudeSessionRegistryRead {
    const cached = this.cache.get(dir);
    if (!fresh && cached && this.now() - cached.at < this.cacheMs) return cached.read;
    const read = readClaudeSessionRegistry(dir);
    this.cache.set(dir, { at: this.now(), read });
    return read;
  }

  private localDomain(): string | null {
    if (this.domain === undefined) this.domain = this.pidDomain();
    return this.domain;
  }
}
