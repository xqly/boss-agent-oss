---
status: accepted
---

# Dual-origin Sessions, and no PTY anywhere

> **Amended 2026-11-21 by [ADR-0025](./0025-terminal-sessions-continue-through-one-writer.md).** A Terminal-origin Session's new prompts no longer belong only to its terminal. They may reach it through a single verified writer: its agent's shared server, or the Runtime once no other process has the conversation open. The rule against resuming a Session live in a terminal stands, and is now checked before every resume.

The no-PTY transport decision below was superseded by
[ADR-0019](./0019-claude-tasks-via-pty-hooks.md) on 2026-11-02. Process ownership,
separate native observation and the single-writer constraint still apply.

Most projects in this space (omnara, agentapi, ccmanager, claude-squad) drive coding agents by owning a pseudo-terminal and scraping or emulating the TUI. We do not, because experiment established that everything we need is available through supported interfaces: a Daemon-origin Session is driven by a long-lived `claude -p --input-format stream-json --output-format stream-json` process whose stdin the Daemon owns, and a Terminal-origin Session is observed and approved entirely through hooks. Two origins, one normalised event model, zero terminal emulation.

## Why this is safe to rely on

Verified empirically against Claude Code v2.1.266 (see [docs/research/claude-code-control-surfaces.md](../research/claude-code-control-surfaces.md)):

- A single `claude -p` process in stream-json mode accepts **multiple Turns on one stdin pipe**, keeping the same `session_id` and its context, and idles indefinitely until stdin closes. First Turn ~6 s, subsequent Turns ~80 ms.
- `PermissionRequest` hooks fire in interactive TUI sessions, block with **no enforced timeout** (verified to 400 s), and **win a race against the local human** — a remote denial auto-dismissed an on-screen TUI prompt with no keystroke sent.

## Consequences

- **New prompts for a Terminal-origin Session belong to its terminal.** Free-text injection into a live terminal session is technically possible via a `Stop` hook, but it is triply compromised: the model may refuse the text as a prompt-injection attempt, the injected message renders in the user's TUI as `Stop hook error: <your text>`, and it is **silently invisible** to the SDK's `getSessionMessages()` because that helper drops `isMeta` messages. We rejected it. [ADR-0016](./0016-terminal-session-lifecycle-controls.md) permits explicit lifecycle controls through verified native connections or a dedicated agent process; it does not permit prompt injection.
- Because injected and Daemon-sent messages are not reliably reconstructable from the transcript, **the Daemon owns its own event log**. The transcript is an enrichment source, never the source of truth.
- Never `--resume` a Session that is live in a terminal: concurrent writes to one transcript have no locking.
