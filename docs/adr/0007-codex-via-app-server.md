---
status: accepted
---

# Codex tasks from the phone, through its app-server

Phase 9 made Codex *observable*: its hook file, payloads and response schema are Claude Code's, so a Codex session started in a terminal announces itself, forwards its Approvals, and ends, through the same hook and Daemon with no Codex-specific code in the path. What it did not do was let the Operator *start* a Codex task from the phone, and the reason was not effort. `codex exec`, the obvious headless mode, answers any escalation with *"Approval escalation is unavailable in this environment"* and never fires the permission hook — so a task started that way could never ask anybody for anything, which is the product. This ADR records the route that does work, and the one structural change it needed.

## Decision

A Daemon-origin Codex Session runs as a **`codex app-server`** process — the JSON-RPC protocol Codex's own rich clients (its IDE extension) speak — driven by a second Agent Adapter, `packages/agent-codex`, behind the same port as Claude's. A Project chooses its agent with `projects[].agent` (default `agent.kind`), and the Session records the choice (`sessions.agent_kind`, EventLog schema v3), because a resume id only means something to the agent that issued it.

Everything the Operator can do to a Claude task, they can do to a Codex one, from the same cards: Approvals, the agent's own questions, MCP forms, streaming, Stop, `/kill`, `boss logs`. No Connector learned that Codex exists.

## Approvals arrive in-band — the one structural change

Claude Code asks through a **hook process**, which the Daemon parks on a socket; the socket is the answer channel. The app-server asks **in-band**: a command it wants to run, a file change, a question (`item/tool/requestUserInput`) and an MCP form (`mcpServer/elicitation/request`) all arrive as JSON-RPC requests *to the adapter*, and only the adapter can reply.

So the Agent Adapter port grows an in-band request path:

- `agent.request` — the agent is blocked on the Operator, carrying the same kind/tool/questions a hook frame carries;
- `AgentAdapter.answer(requestId, answer)` — the way back;
- `agent.request_withdrawn` — the agent stopped waiting without an answer (its Turn was interrupted);
- `AgentAdapter.requestParkCapMs` — how long the agent keeps such a request open.

The Daemon parks an `agent.request` in the **same** Approval registry as a hook request — same ids, cards, reminders, `/pending`, abandonment reasons — with a `respond` that calls `answer` instead of writing to a socket. Upstream of the Daemon the two are indistinguishable, which is the point: a second origin for parked requests, not a second kind of Approval.

## What the app-server does better than a hook

- **A real answer channel for questions.** Claude Code gives a hook `allow` and `deny`, so an answer to the agent's own question has to travel as a deny whose message the model is asked to read as an answer (docs/research §4a). The app-server's `requestUserInput` takes the chosen labels, keyed by question id. No framing, no `Error:` in a transcript.
- **No park cap was found.** An unanswered command approval and an unanswered question were each held for **900 s** and then answered, and the Turn carried on normally — where Claude Code cancels a parked hook at ~600 s (ADR-0004's "living with the cap"). `requestParkCapMs` is therefore `null`: no expiry is predicted, and reminders run on the uncapped 1 h / 6 h / 24 h schedule. That is a measurement at 900 s, not a promise; ADR-0004's stance — the agent's patience is not ours to set — applies unchanged if a later version adds a cap.
- **Interrupt is a method** (`turn/interrupt`), and a Turn ends `status: "interrupted"`; a request the Turn was parked on is resolved by Codex itself and reported (`serverRequest/resolved`), which the adapter turns into `agent.request_withdrawn`.

## Costs and constraints, accepted

- **The app-server is marked experimental** in codex-cli 0.147.0, and the protocol is not a public contract any more than Claude Code's stream-json envelope is. Mitigated the same way: `BOSS_SMOKE_CODEX=1` runs a real task through question, Approval and completion, pinned at 0.147.0. Run it on every Codex upgrade. The generated schema (`codex app-server generate-ts --experimental`) is what the adapter's types were taken from.
- **The agent's own questions need a feature flag.** `request_user_input` exists only in plan mode, which plans rather than works, unless the app-server is started with `--enable default_mode_request_user_input` — a feature marked "under development". Measured working; if a later version drops the flag, questions stop arriving and nothing else changes.
- **"Allow for this Session" degrades to a one-shot allow for commands.** The command prompt measured offers `accept`, `acceptWithExecpolicyAmendment` and `cancel`. The amendment writes an exec-policy rule that outlives the Session, which is more than the Operator agreed to; `acceptForSession` is used only when offered. The same degrade Phase 9 made for Codex hooks, for the same reason: never widen what the Operator was shown.
- **Requests Boss Agent cannot put to the Operator faithfully are refused**, not guessed at: permission-profile grants, dynamic tool calls, auth refreshes, and any MCP form outside the spec's flat-primitive shape (cancelled). The agent carries on without.
- **Approval policy is `untrusted`, sandbox `workspace-write`.** The nearest thing to Claude Code's ask-set: ask before anything not on Codex's own safe list. Claude's `ask` rules are Claude syntax and do not apply to a Codex Project; `doctor` skips them there.
- **The seam holds downstream as it does upstream.** `scripts/check-seam.sh` now also refuses agent wire vocabulary — stream-json, `control_request`, `hookSpecificOutput`, `thread/start`, `requestApproval` and the rest — in the Daemon and the Protocol. Agent *names* appear there only as opaque config keys, handed to the composer (`boss start`), which is the only thing that knows which adapter a key means.

## Not changed

The original 0.147.0 measurements found no per-Turn terminal completion and no
machine-wide hooks firing for app-server threads. Later terminal observation and
lifecycle controls supersede that baseline (ADR-0018).

**2026-11-02 correction:** 0.166.0 can fire global permission hooks for managed
threads before its native reviewer. An adapter may declare
`approvalRequestSource: 'adapter'`; the Daemon then hands that Session's permission
hooks back unanswered and parks only subsequent adapter requests. This preserves
native automatic review and avoids competing return paths without introducing an
approval decision. Questions, forms and hook-based adapters keep their routes.
See the measured correction in [the research](../research/codex-app-server.md#7-hooks-).
