import { OWNER_SENTINEL } from '@boss/protocol';
import { defaultAuditLogPath, defaultSocketPath, loadConfig } from '@boss/daemon';
import { buildHookCommand, resolveHookEntry } from './hook-command.js';
import { throughCurrent } from './runtime-release.js';
import { checkCodexReadiness, codexReportsTurns, readCodexVersion, resolveCodexHooksPath } from './codex-hooks.js';
import {
  findOwnedHooks,
  installHooks,
  readSettings,
  resolveSettingsTarget,
  uninstallHooks,
  type WriteResult,
} from './hook-settings.js';

export interface ObserveOptions {
  install?: boolean;
  uninstall?: boolean;
  status?: boolean;
  /** Narrow the install to one directory. Without it, the whole machine. */
  project?: boolean;
  dir?: string;
  configPath?: string;
  /** Which agent's hooks to touch. Codex is skipped when it is not installed. */
  agent?: 'claude' | 'codex' | 'all';
  /**
   * Also forward forms from MCP servers (Claude Code's `Elicitation`). Off unless
   * asked for, because in a terminal the hook does not race the local form the way a
   * permission prompt does — the form is not drawn at all until the hook answers or
   * gives up, so forwarding moves every form off the screen you are sitting at
   * (docs/research §4b). Daemon-origin Sessions get it regardless: they have no screen.
   */
  forms?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Reads the installed Codex's version. Its own `--version` by default. */
  codexVersion?: () => [number, number, number] | null;
}

export interface ObserveTargetResult {
  agent: 'claude' | 'codex';
  target: string;
  result: WriteResult | null;
  installed: Array<{ event: string; command: string }>;
  /** Steps only the Operator can take. Empty for Claude Code. */
  todo: string[];
}

/**
 * Terminal-origin observation.
 *
 * Deliberately a separate, explicit opt-in rather than something `boss start`
 * does for you. Daemon-origin Sessions have zero footprint on disk — their hooks
 * are passed inline at spawn — so the only reason to touch a settings file at all
 * is that the Operator asked to have Sessions they start themselves watched
 * (ARCHITECTURE §4.8).
 *
 * **Machine-wide by default.** A per-directory opt-in silently misses every Session
 * started somewhere you forgot to enrol, which is precisely the silence this project
 * exists to remove — the failure is invisible, so you find out by not being told
 * about something. `--project` narrows it when that is genuinely what is wanted.
 *
 * What this buys: the Session announced when it starts, a Settled notification when
 * it comes to rest, and Approvals forwarded to the phone and decidable remotely. What
 * it does not buy is steering. That is deliberate (ADR-0002).
 */
export function runObserve(options: ObserveOptions): ObserveTargetResult[] {
  const env = options.env ?? process.env;
  const want = options.agent ?? 'all';
  const results: ObserveTargetResult[] = [];

  if (want === 'claude' || want === 'all') results.push(observeClaude(options, env));
  if (want === 'codex' || want === 'all') {
    const codex = observeCodex(options, env);
    // `all` means "everything on this machine", so a machine without Codex is not a
    // failure and must not report one. Asking for it by name and not having it is.
    if (codex || want === 'codex') {
      results.push(codex ?? { agent: 'codex', target: resolveCodexHooksPath(env), result: null, installed: [], todo: ['Codex is not installed on this machine'] });
    }
  }
  return results;
}

function observeClaude(options: ObserveOptions, env: NodeJS.ProcessEnv): ObserveTargetResult {
  // A directory was named, so the Operator means that directory.
  const scopedToProject = options.project === true || options.dir !== undefined;
  const target = resolveSettingsTarget({
    global: !scopedToProject,
    ...(options.dir === undefined ? {} : { dir: options.dir }),
    env,
  });

  if (options.status || (!options.install && !options.uninstall)) {
    const { parsed } = readSettings(target.path);
    return { agent: 'claude', target: target.path, result: null, installed: findOwnedHooks(parsed), todo: [] };
  }
  if (options.uninstall) {
    return { agent: 'claude', target: target.path, result: uninstallHooks({ path: target.path }), installed: [], todo: [] };
  }

  // Which agent this is, so the Daemon can watch its process; and that every Turn is
  // reported, so a Session that has just started is known to be at rest.
  const command = hookCommandFor(options, env, ['--agent=claude', '--turns']);
  const result = installHooks({
    path: target.path,
    plan: {
      commands: {
        // Forwards the Approval — or the agent's own question — and blocks until the
        // Operator answers.
        PermissionRequest: command,
        // Reports that the Session came to rest, which is the only way to learn
        // that about a Session whose streams we do not own.
        Stop: command,
        // A Turn that ended in an error comes to rest without a `Stop`.
        StopFailure: command,
        // And that it is working again: the Operator typed a prompt. Nothing of the
        // prompt is passed on, and the hook prints nothing.
        UserPromptSubmit: command,
        // Announces the Session the moment it exists. Without this one, a Session
        // is invisible until it first needs permission or first finishes — so a
        // long opening Turn shows up as silence and then, abruptly, as a request.
        SessionStart: command,
        // And retires it, so a terminal the Operator closed stops appearing in
        // /status as though it were still watchable.
        SessionEnd: command,
        // Forms from MCP servers, only when asked: see ObserveOptions.forms.
        ...(options.forms ? { Elicitation: command } : {}),
      },
      sentinel: `--owner=${hookPaths(options.configPath, env).owner}`,
    },
  });
  const { parsed } = readSettings(target.path);
  return { agent: 'claude', target: target.path, result, installed: findOwnedHooks(parsed), todo: [] };
}

/**
 * Null when Codex is not installed, so that watching "everything" on a machine
 * without Codex reports nothing rather than an absence.
 */
function observeCodex(options: ObserveOptions, env: NodeJS.ProcessEnv): ObserveTargetResult | null {
  const readiness = checkCodexReadiness(env);
  if (!readiness.present) return null;
  const path = resolveCodexHooksPath(env);

  if (options.status || (!options.install && !options.uninstall)) {
    const { parsed } = readSettings(path);
    return { agent: 'codex', target: path, result: null, installed: findOwnedHooks(parsed), todo: [] };
  }
  if (options.uninstall) {
    return { agent: 'codex', target: path, result: uninstallHooks({ path }), installed: [], todo: [] };
  }

  // From 0.166.0 a Codex session reports its Turns as Claude Code's does. An older or
  // unknown one gets only the events it was seen to accept.
  const turns = codexReportsTurns((options.codexVersion ?? (() => readCodexVersion()))());
  const command = hookCommandFor(options, env, turns ? ['--agent=codex', '--turns'] : ['--agent=codex']);
  const result = installHooks({
    path,
    plan: {
      commands: {
        PermissionRequest: command,
        SessionStart: command,
        ...(turns ? { UserPromptSubmit: command, Stop: command } : {}),
        SessionEnd: command,
      },
      sentinel: `--owner=${hookPaths(options.configPath, env).owner}`,
      // The group shape that was observed working. Codex's schema has matchers, but
      // an untested one on the file that gates every tool call is not worth a guess.
      useMatcher: false,
    },
  });
  const { parsed } = readSettings(path);
  return { agent: 'codex', target: path, result, installed: findOwnedHooks(parsed), todo: readiness.todo };
}

function hookCommandFor(options: ObserveOptions, env: NodeJS.ProcessEnv, flags: string[]): string {
  const { socketPath, auditPath, owner } = hookPaths(options.configPath, env);
  // The Desk writes these too, when an agent is installed from HQ, and its own release does not stay.
  return buildHookCommand({ socketPath, auditPath, flags, owner, hookPath: throughCurrent(resolveHookEntry()) });
}

/**
 * The socket path must be the one the running Daemon uses. Prefer the config file;
 * fall back to the fixed default, which is exactly why the default does not depend
 * on the config.
 */
function hookPaths(configPath: string | undefined, env: NodeJS.ProcessEnv): { socketPath: string; auditPath: string; owner: string } {
  try {
    const config = loadConfig(configPath, env);
    return { socketPath: config.socketPath, auditPath: config.auditLogPath, owner: OWNER_SENTINEL };
  } catch {
    return { socketPath: defaultSocketPath(env), auditPath: defaultAuditLogPath(env), owner: OWNER_SENTINEL };
  }
}
