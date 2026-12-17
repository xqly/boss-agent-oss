---
status: accepted
---

# Approvals park indefinitely

An Approval that expires while the Operator is asleep is exactly the failure this project exists to prevent, so a Parked Session waits forever rather than timing out. We considered auto-denying after ~30 minutes and rejected it: a Session that quietly gave up overnight is worse than one still waiting at breakfast.

> **Amended 2026-09-27, extended 2026-09-28.** *We* impose no timeout, and that part of
> this decision stands. But Claude Code cancels a parked `PermissionRequest` hook at
> **≈600 s**, so "indefinitely" is not ours to promise at all. Measured four times
> against 2.1.266 — 599.4 s live, 599.8 s in isolation, and 598.7 s / 598.6 s in a real
> terminal, which is where it was first assumed not to apply. See
> [§2.1 of the control-surfaces research](../research/claude-code-control-surfaces.md),
> `packages/cli/src/hook-park.test.ts` and `packages/cli/src/tty.test.ts`. The title
> overstates what the platform permits; the reasoning below is unchanged, and
> [Living with the cap](#living-with-the-cap) records what follows.
>
> **Amended 2026-11-04.** The 600 s is Claude Code's *default* hook deadline, and a
> `timeout` on the hook object replaces it. Tasks Boss Agent starts now give their
> permission and form hooks seven days (ADR-0019), so for them the window is a week
> and the reminder schedule fits inside it. Hooks installed for Terminal-origin
> Sessions are unchanged and keep the ten minutes described below.

## Why this is safe

The obvious objection is that a crashed Daemon might leave a tool auto-approved. Nine failure modes were tested empirically and it cannot happen — but the reason is subtler than "fail closed":

- A `PermissionRequest` hook that exits non-zero, is SIGKILLed, emits garbage, emits invalid JSON, or writes nothing at all **abstains**. It does not fail closed, and it will not even veto a sibling hook's `allow`.
- The safety comes instead from a structural property: **`PermissionRequest` only fires when the request already requires a human.** If ambient configuration would have permitted the tool, the hook is never invoked. So the fallback set after a hook dies is exactly `{hard deny (headless), prompt the human (interactive)}` — never silent execution.

Both halves of that fallback set have since been observed rather than inferred, the interactive one in a real terminal: killing the Daemon under a parked hook left the on-screen prompt up and answerable, and the tool ran only when a human pressed a key. See [the control-surfaces research](../research/claude-code-control-surfaces.md) and `packages/cli/src/tty.test.ts`.

## Consequences

- **Parked Sessions are exempt from warm-pool eviction and do not count against `maxWarmSessions`.** A Session mid-Turn cannot be resumed into a half-executed tool call, and overnight Approvals must not starve the Operator's ability to start work in the morning.
- **A `/approve <id>` text fallback is mandatory, not a nicety.** Telegram's `callback_query` updates carry a hard 150-second TTL, so a button press while the Daemon is restarting is lost forever and silently; plain messages survive 24 hours. With indefinite parking, the Daemon being briefly unavailable during a park is the normal case.
- Re-notification heartbeats at 1 h / 6 h / 24 h stop an Approval rotting unseen. A hard cap exists but defaults to off.
- The hook must self-terminate on two orphan paths: Daemon death (socket EOF → exit 0 with empty stdout → clean abstain) and agent death (a SIGKILLed parent **orphans** the hook tree to PID 1 — SIGTERM reaps it, SIGKILL does not — so the hook polls for its parent's disappearance).
- **The Daemon must audit its own hook invocations.** A dying `PermissionRequest` hook leaves no trace in Claude Code's transcript, and `--debug hooks` cannot distinguish a crash from a successful non-JSON response. This is the only reason the ~600 s cap was diagnosable at all: the transcript showed an agent claiming it had no approval surface, while `hook_audit` showed the hook parked and then cancelled.

## Living with the cap

The cap does not change the decision — auto-denying at 30 minutes would still be worse
than waiting — but it does change what can be promised, and three things follow.

- **The ten-minute window is the real one**, for either origin. Beyond it the Approval
  on the phone is lost: a daemon-origin Session is denied a tool nobody refused, a
  Terminal-origin one has its question handed back to a screen the Operator is not
  sitting at, and either way the card is still unanswered in their hand. Silence is the
  worst possible shape for this, so the Operator is told when it happens instead of being
  left to work it out.
- **`abandoned` carries a reason.** It used to cover "the hook's socket closed" whatever
  the cause — agent death, Daemon death, and now a platform timeout — and the three
  want telling apart, because only the last one means *nothing was wrong and you
  simply had ten minutes*. `approval.decided` now carries one of `agent_park_cap`,
  `agent_exited`, `session_killed`, `daemon_shutdown` or `hook_lost`; the EventLog keeps
  it next to the outcome, and the Connector **interrupts** for the first of them, because
  every other outcome is reported by editing a card and an edit notifies nobody.
  The cancellation itself arrives as a bare EOF with nothing attached, so
  `agent_park_cap` is inferred from the Approval's age landing near the agent's measured
  cap — which the Daemon is told by whoever composed it, the same way it is told the hook
  command. Anything further out stays honestly `hook_lost`.
- **The re-notification schedule is sized to the window.** Heartbeats at 1 h / 6 h / 24 h
  assume parking outlives all of them; against a ten-minute cap the first one fires six
  times later than the Approval can survive, so all three were worth less than a single
  heartbeat inside the window. When a cap is known the schedule is derived from it —
  halfway through, and at 0.85, which leaves a minute and a half to read a card and press
  a button without the message racing the cancellation. Configured steps that still fit
  inside the window are kept, because the Operator asked for those; the ones beyond it are
  dropped, because they would fire about an Approval that is already gone. The Approval
  also carries a predicted `expires_at` upstream, so a Connector can say how long is left
  instead of promising buttons that never expire.

Terminal-origin Sessions are capped too — it is the agent's timer, not a mode — but are
unaffected in substance: the cancelled hook hands the decision to the local prompt, which
is the second branch of the fallback set above. That is now observed for the cancellation
itself and not merely for a hook somebody killed: at 598.6 s the prompt was still on
screen, nothing had run, and a keypress then ran the command
(`packages/cli/src/tty.test.ts`, `BOSS_TTY_PARK=1`).
