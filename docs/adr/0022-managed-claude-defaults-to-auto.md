---
status: accepted
---

# Managed Claude defaults to Auto and never uses Manual

> **Amended 2026-11-21 by [ADR-0025](./0025-terminal-sessions-continue-through-one-writer.md).** A terminal Claude conversation the Runtime takes over is the one exception. It resumes in the permission mode its terminal last reported, Manual and Bypass included, because the Operator chose that mode there. A mode never reported is left to Claude Code's own default.

The Operator selected this policy on 2026-11-07. It supersedes the parts of
ADR-0011 that left Daemon-origin Claude without a mode, offered every native
mode, or restored Manual after Plan. It does not change Terminal-origin Claude:
the command and permission mode chosen in that terminal remain authoritative.

## Decision

Every managed Claude Session has a permission default that Boss Agent owns:

- the default is `auto`;
- `manual` is not advertised by the Node or shown by any managed-task selector;
- an explicit managed `manual` request is rejected as an unknown Claude mode;
- leaving Plan returns to this same policy, from the web, a plan card or a phone;
- Codex and Terminal-origin Sessions keep their existing behavior.

The Node advertises this as `mode_defaults: {"claude":"auto"}` beside the
agent's `modes` in project and directory results. A client that receives the
field shows the managed result directly rather than an "Agent default" choice.
The field is optional so an old Node retains its previous inherited-default UI.
A fleet response publishes a default only when every contributing Node that can
run that agent reports the same value.

Before a managed Claude process starts, and before a managed Claude Plan is
approved for execution, the Node reads the cached native model metadata:

- `supports_auto_mode: false` for the selected model resolves to `acceptEdits`;
- `true`, missing capability data, an unknown custom model or failed discovery
  keeps `auto`.

The effective fallback is persisted with the Session. Unknown capability must
not silently reduce autonomy, and metadata failure must not prevent a Turn.

Claude Code may show an exact `Enable auto mode?` startup menu before
`SessionStart`. An owned PTY whose effective mode is `auto` recognizes only that
complete two-option menu, selects its affirmative option and confirms it after a
rendered selection. The same text in another mode, and every login, import,
sandbox, managed-settings or unfamiliar dialog, remains unanswered.

EventLog schema v13 rewrites every Daemon-origin Claude row whose mode is null or
`manual` to `auto`, including exited rows that can later be resumed. It does not
rewrite Terminal-origin rows, Codex rows or historical events.

## Consequences

- A managed Claude task cannot enter Manual through creation, follow-up, Plan
  execution, migration or a native inherited default.
- A model known not to support Auto still starts in Claude's native
  `acceptEdits` mode instead of failing at startup.
- Existing surfaces keep Manual translations so old Nodes, historical records
  and observed terminal Sessions can still be described accurately.
- This is a fixed Operator policy, not an approval Boss Agent makes during a Turn.
  Hooks continue to relay whatever the effective native mode asks a human.
