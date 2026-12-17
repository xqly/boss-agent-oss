---
status: accepted
---

# Explicit lifecycle controls for terminal Sessions

> **Amended 2026-11-21 by [ADR-0025](./0025-terminal-sessions-continue-through-one-writer.md).** "New messages still belong to the original terminal" now holds only while a terminal process itself has the conversation open and no single-writer path reaches it. Codex threads take messages through their shared server, and a Claude conversation whose process has gone is resumed by the Runtime.

The Operator wants to open, stop and end tasks started in a terminal. ADR-0002
previously excluded lifecycle controls along with prompt injection. Those are
different capabilities: ending an explicitly selected task does not require
injecting a prompt, owning a PTY or resuming a live transcript.

## Decision

- **Open works for both origins.** History includes the replies, Turn outcomes
  and Approvals already recorded by this Node. Terminal prompt text is not
  collected, and opening history never resumes the agent.
- **Terminal Sessions advertise verified controls.** `controls.interrupt` and
  `controls.kill` describe available paths, independently of the Session's state.
  `session.controls` updates that availability as native connections change.
  Missing fields on an older Node mean unavailable.
- **Stop must preserve the native Session.** A connected native Codex thread
  accepts its own Turn interrupt. Claude terminal Sessions have no such control
  path in Boss Agent, so Stop is disabled with an explanation. A process signal that
  exits the application is not a substitute for stopping one Turn.
- **Kill really ends the selected work.** Codex closes and archives that thread
  through its existing native connection, preserving history. Claude receives
  `SIGTERM` only after its dedicated agent's pid, start time and executable or
  main script are verified;
  escalation to `SIGKILL` rechecks the identity. Generic Node hosts, hook wrappers,
  shared servers, and the Daemon itself or any process it runs under are never
  signal targets.
- **Failure does not invent success.** An unavailable or rejected control leaves
  the Session and pending Approvals intact while their return path is available.
  A connection loss independently retires undeliverable cards as before.
  A native completion reports a Stop;
  a native acknowledgement or verified process exit permits a killed outcome.

New messages still belong to the original terminal. No live terminal transcript
is resumed by the Daemon, and no terminal input is emulated. Observing, restarting
or shutting down Boss Agent does not request these lifecycle actions.

## Consequences

The Hub shows Open on every Session row. Active terminal rows also show Stop and
Kill, with unavailable actions disabled and explained in the task view. Native
Codex Kill has its own confirmation explaining archiving. History lists finished
terminal Sessions too.

The existing `turn.interrupt` and `session.kill` commands carry explicit Operator
actions for both origins; unsupported controls return a notice. No configuration
key, hook permission, model call or process takeover is added. Real native behavior
and phone checks remain manual acceptance checks.
