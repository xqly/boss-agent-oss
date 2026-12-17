---
status: accepted
---

# Persistent native Claude terminals

> **Amended 2026-11-21 by [ADR-0025](./0025-terminal-sessions-continue-through-one-writer.md).** Native input now reaches Codex terminals through their shared server, and Claude conversations whose process has gone through a Runtime takeover; this host is no longer the only exception to ADR-0002. A hosted terminal that has ended is taken over like any other, and the wrapper refuses to resume a conversation the Runtime is running.

The Operator wants new terminal Claude conversations to survive closing the
terminal, and to continue the same process from the Hub or another terminal.
They selected an opt-in wrapper retaining the `claude` command, chat and approval
controls on Web, one writable input surface, and no migration of existing agents.

A dedicated supervised tmux server owns these terminals. It is independent of
the execution Runtime and gateway and uses a private socket/configuration. The
wrapper preserves the native executable and startup environment; noninteractive
and management invocations pass through. A new process is never concurrently
resumed on a hosted live native identity. Old native processes remain observed.

Origin remains descriptive. Explicit persistent bindings give terminal-created
conversations available prompt and lifecycle controls without claiming their
processes belong to Runtime-owned adapters. Observation, controller shutdown,
archive and ordinary upgrades do not stop the terminal host. Persistent native
executions are not subject to warm-pool eviction.

Only one ordinary-message writer holds input control. Transfers first fence the
previous clients. Remote text requires a recognized empty main input and native
hook confirmation; drafts, dialogs and unknown screens block it. An unconfirmed
delivery remains uncertain rather than being resent or killing the conversation.
Launch and delivery evidence are atomic private host records, with accepted work
and runtime bindings also retained in the existing execution database.

This extends ADR-0002 and ADR-0016's native input boundary only for explicitly
hosted terminals, and ADR-0021's process survival to Runtime restarts for this
host. It does not move an already-running PTY between owners. Losing the host or
machine requires cold recovery with the original native ID and existing uncertain
write confirmation. Explicit exit remains an exit. Linux is the first supported
supervisor; a full Web terminal is outside this change.
