---
status: accepted
---

# Tasks, not conversations: the chat box is a feed of the whole machine

> **Amended 2026-11-29 by [ADR-0032](./0032-the-assistant-runs-in-the-hub.md).** On a Hub that runs the Assistant, a Hub-hosted Feishu chat is the Assistant's window: typed text goes to it, its cards start tasks, and the chat starts none of its own. `/new`, `/task`, `/continue` and `/settings` are not offered there. Answering what agents ask, `/stop` and `/kill` stay as below, as does every other chat.

> **Amended 2026-10-30.** A terminal's Session no longer announces itself in the chat. With hooks installed machine-wide, every agent started on the box raised one, a `/clear` and the helper threads Codex Desktop starts by itself included: about thirty a day on the Operator's machine, of which one in ten ever asked for anything. `SessionStart` still registers the Session, so `/status` shows it from the start, and its first Approval names it. Coverage is unchanged; only the message is gone.

The MVP was built around **a conversation you steer**. One Session per Node was
"active", bare text became a Turn for it, `/say` sent another, and `/new` switched
which one was active. That is the shape of every IM-to-agent bridge in
[the landscape survey](../research/landscape.md), and it is the wrong shape for a
phone.

It has two failures, and they are the same failure seen from two sides:

1. **You cannot answer the other thing.** An Approval from a second Session arrived
   perfectly well, but replying to it meant making it active first. With work running
   in three terminals and one task of your own, there was one cursor between them.
2. **You had to be having a conversation to get anything.** Sessions were surfaced
   only where `boss observe --install-hooks` had been run, directory by directory. A
   Session started somewhere unenrolled was invisible — and invisibly so, because the
   symptom of missing coverage is silence, which is indistinguishable from calm.

## Decision

The Connector renders a **flat feed of everything happening on this machine**, and
every interaction happens on the card it arrives on.

- **Typing starts a task.** There is no current conversation to send a Turn to.
  `/say`, bare-text-as-a-Turn, and the active-Session concept are gone.
- **Coverage is machine-wide by default.** `boss observe --install-hooks` writes to
  `~/.claude/settings.json`; `--project` narrows it. Sessions announce themselves via
  `SessionStart` rather than being discovered on their first Approval.
- **A finished task says what it did.** Nobody is going to ask.
- **A finished task releases its agent.** The warm pool bought a fast follow-up Turn;
  there are no follow-ups.

## Vocabulary

[CONTEXT.md](../../CONTEXT.md) defines **Session** and lists *task* among the words to
avoid for it. That stays true of the code and the Control Protocol, which still say
`Session` everywhere and gain nothing from a rename.

But the Operator does not have Sessions; they have things they asked for. So
**Task** is added to the glossary as the Connector-facing rendering of a
Daemon-origin Session — one seam, one translation, in the component whose job is
already to translate. A Terminal-origin Session is still rendered as a session,
because it is one: somebody is sitting in front of it, and calling it a task would
imply Boss Agent started it.

## Consequences

- **`maxWarmSessions` stops being a bound on anything much.** A finished task releases
  its agent immediately, so the only resident Sessions are ones actually working or
  Parked — and neither may be evicted. It bounds *idle* residency, and idle residency
  is now rare. It is **not** a limit on how many tasks run at once; it never was, since
  a working Session was always exempt.
- **Nothing is steerable from the phone, including our own tasks.** Previously a
  Daemon-origin Session could be sent a second Turn. That capability is removed rather
  than left unreachable, because a half-supported path is worse than an absent one. The
  transcript survives and `--resume` still works, so restoring it later costs nothing
  that has been thrown away.
- **Boss Agent's hook now runs for every agent session on the machine**, not only enrolled
  ones. It is short-lived, abstains cleanly when no Daemon is listening, and
  `PermissionRequest` still only fires where a human was going to be asked anyway
  ([ADR-0004](./0004-approvals-park-indefinitely.md)) — so the blast radius of the
  wider install is a few milliseconds per tool call, not a new trust decision.
- **More concurrent tasks means more cards that can hit the agent's ~600 s park cap.**
  The cap is unchanged and unmitigable; what changes is how often it is reachable. The
  `agent_park_cap` reporting that ADR-0004 added matters more under this design, not
  less.
- Forum topics — one Thread per Session, the v2 plan — are **superseded**. They solved
  addressing, and there is nothing left to address.
