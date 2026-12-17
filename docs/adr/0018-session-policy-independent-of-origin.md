---
status: accepted
---

# Session policy is independent of the creation entry point

> **Amended 2026-11-24 by [ADR-0029](./0029-a-user-chooses-which-notifications-reach-them.md).** What the channel hears below is now the default. Each User chooses which notification categories reach them; requests that stop an agent are always sent, and a Turn the agent started itself is a category of its own.

> **Amended 2026-11-21 by [ADR-0025](./0025-terminal-sessions-continue-through-one-writer.md).** The native Codex input gap is filled through the shared server, and a Claude conversation whose terminal has gone is continued by the Runtime. `execution` now says who runs the next Turn, and `controls.prompt_reason` says why a prompt cannot be taken. Native Claude input while its terminal runs stays unavailable.

> **Amended 2026-11-17.** A Turn starting is no longer announced on the IM channel, whether it is a Session's first or a later one. Every prompt typed into a terminal `claude` or `codex` raised a message, and so did every follow-up from the Hub page. None of them asked anything of the Operator or said anything the Operator had not just done. The channel still hears of a Session when it asks for something, when its agent says something, when a Turn ends, and when it crashes or is killed. The rule is the same for every origin, so the rest of this decision stands; only the message is gone.

The Operator uses native `claude` and `codex` commands in a terminal and uses
Boss Agent through the Hub page and IM. A different terminal launcher or interface
is not part of this decision. Missing native control capabilities can remain
unavailable while the application's Session rules are unified.

## Decision

- `origin` describes where a Session started. New Nodes advertise available
  input and lifecycle controls explicitly. Page controls, follow-up input and
  IM pickers use those capabilities and the same state/archive rules. Origin
  fallbacks exist only for older Nodes that did not advertise a capability.
- Registering a Session is quiet, regardless of its origin. A real Turn starts
  work and is announced on the configured IM channel. A later Turn is announced
  as picking up the same task. Inventory recovery and metadata updates announce
  no work. This extends ADR-0005's quiet registration to every Session.
- Every result consumer normalizes `turn.completed` and `session.settled`
  through the same completion rule. Success, failure and interruption use the
  same outcome, wording and severity. An interruption in a terminal is not
  silently discarded. A state-only settlement does not repeat a Turn result.
- Unknown metrics stay unknown. History recovers closing result text when no
  output event already carried it. A queued Turn and an unanswered request keep
  their Session working or Parked after an earlier result.
- The task's status uses the same state labels on every surface. Warm-pool
  residency remains operational metadata and does not change the state label.
- Approval guidance describes an explicitly observed native answer surface,
  rather than guessing one from the Session's origin. Older requests without
  that information receive guidance that does not invent the agent's fallback.

## Transport boundaries

Agent Adapters still own and release processes they started. Hook observation
does not acquire ownership of a native process. Native interruption, input and
exit controls still require a verified available connection or dedicated
process, as ADR-0016 requires. No live native transcript is concurrently resumed.
The existing native Claude input and Turn-interruption gaps are not filled by
this decision; their advertised capabilities remain unavailable.

Upgraded Nodes mark whether a settlement carries a result, so Hub, IM and page
consumers do not need origin to choose a completion policy. Older unmarked
settlements retain compatibility behavior below the shared policy. This
distinction is transport compatibility, not a second set of task rules.
