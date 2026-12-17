---
status: accepted
---

# The Hub page can reopen a finished task and continue it

> **Amended 2026-11-21 by [ADR-0025](./0025-terminal-sessions-continue-through-one-writer.md).** Terminal Sessions can now receive follow-ups here: Codex ones through their shared server, and Claude Code ones once their terminal process has gone. A Claude Code still running directly in a terminal keeps its messages, and the page says so in the Origin field.

[ADR-0005](./0005-tasks-not-conversations.md) made every task one-shot: you type, the
agent works, it reports, and that is the end of it. Nothing could be sent to a task
after it started, from any surface.

That was the right call for a chat box, where there is no good way to say *which* task
a message is for. It is the wrong call for the Hub page. The page has room to list
past tasks, open one, show what was said, and put a message box under it. There the
question "which task?" answers itself: the one you have open.

## Decision

On the Hub page, the Operator can open any past task that Boss Agent started and send it
another message.

- **The page lists past tasks**, finished ones included, from each Node's own log.
- **Opening one shows its history**: the prompts, the agent's replies, how each Turn
  ended, and what it asked and how that was answered. Tool activity is left out.
- **A message sent to a finished task picks it up again.** The Daemon resumes the agent
  with what it already knows, in the same Project, on the same agent and Mode it was
  started with. It is the same task with the same id, not a new one.
- **A message sent to a running task waits** for the current Turn to finish.

What stays the same:

- **The IM bots do not change.** In a chat, typing still starts a new task, and there is
  still no way to continue one. The reasoning in ADR-0005 still holds there.
- **Terminal sessions cannot receive follow-ups here.** Someone started those at
  a keyboard, and new messages belong to that terminal
  ([ADR-0002](./0002-dual-origin-session-ownership.md)). Their recorded history is
  now readable, with explicit lifecycle controls where available
  ([ADR-0016](./0016-terminal-session-lifecycle-controls.md)).

## Consequences

- ADR-0005 said "nothing is steerable from the phone". That is now true of the bots
  only. It also said restoring follow-ups later would cost nothing, because transcripts
  are kept and the agent can resume them. That turned out to be right: this needed no
  new storage, only a way to ask for it.
- A finished task still releases its agent straight away. Picking it up again costs one
  agent start-up, which is a few seconds and only happens when the Operator asks.
- A Node that is offline cannot show its past tasks, because its log is the record. The
  Hub keeps no copy.
- The Hub API gains `GET …/history`, `GET …/sessions/:sid/history` and
  `POST …/sessions/:sid/prompt` ([hub-api.md](../hub-api.md)).
