import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Codex, as a second agent to watch.
 *
 * Almost all of this is reuse rather than new code, and that is the finding: Codex
 * **0.147.0** ships a hook system whose file shape, event payloads and response schema
 * are the same as Claude Code's, field for field. `~/.codex/hooks.json` is
 * `{"hooks": {"<Event>": [{"hooks": [{"type": "command", "command": "…"}]}]}}`, its
 * `PermissionRequest` input carries `session_id`, `cwd`, `tool_name`, `tool_input` and
 * `transcript_path` under exactly those names, and it accepts
 * `{hookSpecificOutput:{hookEventName:"PermissionRequest", decision:{behavior, message}}}`.
 * So Boss Agent's hook binary, socket, Daemon and cards all work against Codex unchanged —
 * only the file to write and the events to write differ.
 *
 * Verified by running it, not by reading the schema
 * ([landscape.md](../../../docs/research/landscape.md#codex-has-grown-a-hook-system)):
 * in a real terminal Codex raised a `PermissionRequest` for a shell command and
 * honoured a deny with its message, rendering `PermissionRequest hook (blocked)`.
 *
 * Three differences from Claude Code matter, and all three are honest limitations
 * rather than things to work around:
 *
 * 1. **No `Stop` event before 0.166.0.** Until then Codex had no per-Turn signal in
 *    hooks at all — only whole-session `SessionEnd`. From 0.166.0 it fires
 *    `UserPromptSubmit` and `Stop`, each with a `turn_id`, so a Codex session reports
 *    its Turns too; an older one reports when it starts and when it ends, and its
 *    Approvals in between ([research §9](../../../docs/research/claude-code-control-surfaces.md)).
 *    Its hooks run in a shared app server that outlives the session, so unlike Claude
 *    Code's, a Codex session's end cannot be read from its process.
 * 2. **No approval surface when headless.** `codex exec` answers an escalation with
 *    *"Approval escalation is unavailable in this environment"* and never fires the
 *    hook — the same shape as Claude Code's headless mode. Observation is therefore
 *    for terminal sessions, which is all it was ever for.
 * 3. **Hooks must be enabled and trusted.** `features.hooks = true` in `config.toml`,
 *    and Codex persists a trust decision per hook. Neither is written here: one is
 *    TOML that holds the Operator's model configuration, and the other is a consent
 *    decision that is not Boss Agent's to make.
 */

export const CODEX_HOOK_EVENTS = ['PermissionRequest', 'SessionStart', 'SessionEnd'] as const;

/** The first Codex seen to report each Turn through `UserPromptSubmit` and `Stop`. */
export const CODEX_TURNS_SINCE: readonly [number, number, number] = [0, 166, 0];

/**
 * The installed Codex's version, from its own `--version` (`codex-cli 0.166.0`), or null
 * when it does not answer. Only the observe command asks, once per install.
 */
export function readCodexVersion(bin = 'codex'): [number, number, number] | null {
  try {
    const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 10_000 });
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(out);
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
  } catch {
    return null;
  }
}

/**
 * Whether a Codex of `version` reports its Turns through hooks. An unknown version is
 * taken not to: an event an older Codex does not know could stop it loading the file
 * that also holds its permission hook.
 */
export function codexReportsTurns(version: readonly [number, number, number] | null): boolean {
  if (!version) return false;
  for (let index = 0; index < 3; index++) {
    if (version[index]! !== CODEX_TURNS_SINCE[index]!) return version[index]! > CODEX_TURNS_SINCE[index]!;
  }
  return true;
}

export function resolveCodexHooksPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(codexHome(env), 'hooks.json');
}

export function resolveCodexConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(codexHome(env), 'config.toml');
}

function codexHome(env: NodeJS.ProcessEnv): string {
  return env.CODEX_HOME?.trim() || join(homedir(), '.codex');
}

export interface CodexReadiness {
  /** Whether a Codex installation appears to be present at all. */
  present: boolean;
  /** The native effective feature state, or the explicit config when unavailable. */
  hooksEnabled: boolean;
  configPath: string;
  /** What the Operator has to do by hand, if anything. */
  todo: string[];
}

/**
 * What still has to be true before an installed Codex hook does anything.
 *
 * Read-only on purpose. Enabling the feature means editing TOML that holds the
 * Operator's model and project configuration, and this project's rule for other
 * people's config files is to refuse rather than reformat (ARCHITECTURE §4.8) — a rule it
 * has because a surveyed project clobbers exactly this kind of file. Trust is even
 * less ours to grant: it is the consent step that stops a hook somebody else wrote
 * from running.
 */
export function checkCodexReadiness(env: NodeJS.ProcessEnv = process.env): CodexReadiness {
  const configPath = resolveCodexConfigPath(env);
  const present = existsSync(codexHome(env));
  if (!present) {
    return { present: false, hooksEnabled: false, configPath, todo: [] };
  }

  let hooksEnabled = readsAsHooksEnabled(configPath);
  // Recent Codex enables hooks by default. An absent TOML assignment does not
  // mean disabled; ask the installed CLI without starting an app server or Turn.
  if (env.PATH) {
    try {
      const features = execFileSync('codex', ['features', 'list'], { env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
      const effective = /^hooks\s+\S+\s+(true|false)\s*$/m.exec(features);
      if (effective) hooksEnabled = effective[1] === 'true';
    } catch { /* Older CLIs and unavailable binaries retain the explicit check. */ }
  }
  const todo: string[] = [];
  if (!hooksEnabled) {
    todo.push(`add "[features]\\nhooks = true" to ${configPath} — without it Codex loads no hooks at all`);
  }
  // Not detectable from here: trust is persisted inside Codex's own state, not in a
  // file with a documented shape. Saying so every time is better than a check that
  // silently means nothing.
  todo.push('approve the Boss Agent hook when Codex next asks you to trust it, or it will not run');
  return { present, hooksEnabled, configPath, todo };
}

/**
 * Whether `features.hooks` is on.
 *
 * A deliberately shallow read rather than a TOML parse: the only question is whether
 * one key is true, a wrong answer costs a warning rather than a broken file, and a
 * TOML parser is a dependency this project does not otherwise need.
 */
function readsAsHooksEnabled(configPath: string): boolean {
  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf8');
  } catch {
    return false;
  }
  const features = raw.split(/^\s*\[/m).find((section) => section.startsWith('features]'));
  if (features === undefined) return false;
  return /^\s*hooks\s*=\s*true\s*$/m.test(features);
}
