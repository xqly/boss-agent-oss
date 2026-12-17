import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { OWNER_SENTINEL } from '@boss/protocol';

/**
 * Builds the command line an agent runs when it needs a permission decision.
 *
 * Three details are load-bearing:
 *
 * - `process.execPath` rather than `node`, because under a systemd user unit or a
 *   launchd agent the `PATH` that reaches the agent is not the one you tested in.
 * - `--owner=boss` is the ownership sentinel. It is what lets the installer find
 *   and replace its own hooks later without matching on paths or exact commands.
 * - The socket path is baked in at install time, so it must be derivable without
 *   reading the Daemon's config — which is why it defaults to a fixed location
 *   under `BOSS_HOME`.
 */
export interface HookCommandSpec {
  socketPath: string;
  auditPath: string;
  nodePath?: string;
  hookPath?: string;
  /** What the hook should say about the agent that runs it: `--agent=claude`, `--turns`. */
  flags?: readonly string[];
  /** The owner the hook names, `boss` (OWNER_SENTINEL) without one. */
  owner?: string;
}

export function resolveHookEntry(): string {
  // In the workspace layout this file is packages/cli/dist/*.js, so the hook's
  // entry point is a fixed hop away.
  const sibling = fileURLToPath(new URL('../../hook/dist/main.js', import.meta.url));
  if (existsSync(sibling)) return sibling;
  try {
    return createRequire(import.meta.url).resolve('@boss/hook/main');
  } catch {
    throw new Error('cannot find the Boss Agent hook binary; run `pnpm build` first');
  }
}

export function buildHookCommand(spec: HookCommandSpec): string {
  const node = spec.nodePath ?? process.execPath;
  const hook = spec.hookPath ?? resolveHookEntry();
  return [
    shellQuote(node),
    shellQuote(hook),
    `--owner=${spec.owner ?? OWNER_SENTINEL}`,
    `--socket=${shellQuote(spec.socketPath)}`,
    `--audit=${shellQuote(spec.auditPath)}`,
    ...(spec.flags ?? []).map(shellQuote),
  ].join(' ');
}

/** Hooks run through a shell, so a path with a space in it must survive that. */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
