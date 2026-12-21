/**
 * Inline settings for a Daemon-origin Session.
 *
 * Daemon-origin Sessions have **zero footprint on disk** (ARCHITECTURE §4.8): this JSON
 * is passed to `--settings` at spawn and nothing is written anywhere. Only
 * Terminal-origin observation touches a settings file, and that is a separate,
 * explicit opt-in.
 */

export interface InlineSettingsSpec {
  /** Full command line for the permission hook, including `--owner=boss`. */
  hookCommand: string;
}

/**
 * Claude Code's own permission modes, in its own order and under its own names
 * (`claude --help`, 2.1.283). A managed task started in one of these gets it verbatim
 * as `--permission-mode`. Manual is deliberately not offered: managed Claude work
 * follows Boss Agent's Auto policy (ADR-0022), while Terminal-origin Claude remains wholly
 * under its native invocation.
 *
 * The advertised list is not filtered for machine-wide restrictions such as
 * `bypassPermissions` being refused as root. Managed Auto is resolved separately
 * against the selected model's reported capability before process startup.
 */
export const CLAUDE_MODES: readonly string[] = ['acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'];

/** The permission policy for every managed Claude Session (ADR-0022). */
export const CLAUDE_MANAGED_DEFAULT_MODE = 'auto';

/**
 * Hooks, and nothing else.
 *
 * No `permissions` block: which requests stop for a human is Claude Code's decision —
 * its mode and the user's own settings — never Boss Agent's (ADR-0011). The hook still
 * fires wherever Claude Code would have asked: measured headless with no rules at all,
 * a manual-mode Write and Bash both reached it (ARCHITECTURE §4.1).
 */
export interface InlineSettings {
  hooks: {
    PermissionRequest: Array<{
      matcher: string;
      hooks: Array<{ type: 'command'; command: string }>;
    }>;
    Elicitation: Array<{
      hooks: Array<{ type: 'command'; command: string }>;
    }>;
  };
}

export function buildInlineSettings(spec: InlineSettingsSpec): InlineSettings {
  return {
    hooks: {
      PermissionRequest: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: spec.hookCommand,
              // No `timeout`. Hooks have no enforced default timeout, and an
              // Approval must be able to park for hours (ADR-0004). Note that a
              // timeout here would have to sit on *this* object to have any
              // effect — on the matcher it is silently ignored.
            },
          ],
        },
      ],
      // Forms from MCP servers. Headless there is no dialog to fill one in, so without
      // this every form is cancelled unseen; with it, the form comes to the phone
      // (docs/research §4b). No matcher: it fired without one, and forms are not tool
      // calls for a tool-name matcher to select.
      Elicitation: [{ hooks: [{ type: 'command', command: spec.hookCommand }] }],
    },
  };
}

export function serialiseInlineSettings(spec: InlineSettingsSpec): string {
  return JSON.stringify(buildInlineSettings(spec));
}

/**
 * How long, in seconds, an owned terminal's permission and form hooks wait for the
 * Operator: seven days.
 *
 * Without this Claude Code cancels them at its default of 600 s, and an owned terminal
 * then has a native dialog nobody can reach, so the adapter has to end the process. A
 * `timeout` on the hook object replaces that default (Claude Code 2.1.316 computes a
 * command hook's deadline as `timeout * 1000`, else 600 000 ms); an Approval answered
 * after eleven minutes was measured to run. Seven days outlasts the Operator's reminder
 * schedule and stays far below the 2^31 ms a JavaScript timer can hold.
 */
export const CLAUDE_PTY_REQUEST_TIMEOUT_S = 7 * 24 * 60 * 60;

/**
 * What an owned terminal turns off of Claude Code's own: `/auto-mode-setup`, and with it
 * the offer to run it. Once auto mode has blocked five actions on a machine, Claude Code
 * (2.1.246 to 2.1.322 at least) asks "Teach auto mode about your environment?" at the end
 * of each Turn. The question stands over the message box with Yes chosen, so the
 * next message's Enter answered it and started a setup wizard nobody at the phone can
 * see; the message itself was lost. User settings keep their own entries: Claude Code
 * merges this into them (docs/research/claude-code-control-surfaces.md §19).
 */
export const CLAUDE_PTY_SKILL_OVERRIDES: Readonly<Record<string, 'off'>> = { 'auto-mode-setup': 'off' };

/** Interactive Sessions report semantic progress; raw terminal output stays local. */
export function serialisePtySettings(spec: InlineSettingsSpec): string {
  const settings = buildInlineSettings(spec);
  const command = `${spec.hookCommand} --agent=claude --turns`;
  const hooks: Record<string, unknown> = {};
  for (const name of ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'MessageDisplay', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop', 'Stop', 'StopFailure', 'PermissionRequest', 'Elicitation']) {
    // Only the hooks that wait on a person get the long deadline; the rest report and go.
    const waits = name === 'PermissionRequest' || name === 'Elicitation';
    hooks[name] = [{ ...(name === 'PermissionRequest' || name === 'PreToolUse' ? { matcher: '*' } : {}), hooks: [{ type: 'command', command, ...(waits ? { timeout: CLAUDE_PTY_REQUEST_TIMEOUT_S } : {}) }] }];
  }
  return JSON.stringify({ ...settings, skillOverrides: CLAUDE_PTY_SKILL_OVERRIDES, hooks });
}
