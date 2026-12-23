---
status: accepted
---

# Independent execution and durable recovery

> **Amended 2026-11-21 by [ADR-0025](./0025-terminal-sessions-continue-through-one-writer.md).** An observed terminal agent keeps its ownership while it runs. Once its process has gone, the Runtime may take its conversation over on an explicit Operator message, and then recovers it as it recovers its own tasks.

> **Amended 2026-12-08.** The Hub's combined update no longer waits for an idle Runtime, and a Runtime with a staged release names the Sessions holding it. A settled Claude agent is also taken over by the new generation's adapter code. See [Updates and adoption](#updates-and-adoption).

> **Amended 2026-12-10 by [ADR-0042](./0042-leaders-follow-hq-updates.md).** HQ can start a User's Node updates itself, once to each new build it runs, when that User asks it to.

Hub or Node gateway maintenance must not end a coding task. A machine reboot
cannot preserve a process, but must preserve the accepted work and its original
conversation, with uncertain external writes handed to the Operator.

## Decision

One independently supervised Runtime per Node owns the existing Daemon core:
agents, PTYs, hook sockets, native request channels, SessionManager, approvals,
plans and EventLog. `boss start` owns only the upstream connection and standalone
Connector. A local versioned ControlLink attachment replaces their in-process
link. Gateway shutdown closes the attachment, without stopping execution.
The gateway uses only its existing Connector KV namespaces, without migrating the
Runtime's execution schema. Observed terminal agents retain their ownership.

The existing local SQLite database holds durable commands, FIFO messages, logical
Turns, execution attempts, native delivery evidence, recovery state and an event
outbox. Critical commits use WAL with FULL synchronization. A Runtime owns an
exclusive SQLite-backed OS lease; service managers clean up its process group
before replacement. Socket permissions remain 0600. A newer attachment fences
the old socket, without becoming another native transcript writer.

The Hub persists accepted commands and event receipts in its existing database.
Stable command IDs deduplicate retransmission. Receipt cursors belong to a Node
owner and persistent database identity, independently of the bounded Activity
feed. Events and their receipt commit together before acknowledgement. Inventory
snapshots carry a watermark so older replay cannot regress current state.
New requests to offline Nodes are still refused immediately.

After Runtime or host loss, only journaled unfinished managed work is recovered.
Never revive completed, archived, explicitly stopped, historical failed or
terminal-origin work. Resume the original native ID and saved settings. A missing
native conversation blocks recovery instead of creating a replacement. A
native completion recovers its existing result; an unsent message is delivered
once. Delivery and incomplete write outcomes that cannot be verified require
explicit recovery confirmation. Read-only inspection does not run a model or
execute a saved command. Native approvals retain their actual deadlines and
return paths; dead request IDs and single-use decisions cannot authorize a new
request. This supersedes ADR-0019's normal Node-shutdown policy, not its native
PTY, input confirmation or Stop evidence rules.

Recovery is not an ordinary failed Turn. It retains the logical Turn identity,
records attempts/history, and is shown consistently as recovering, awaiting
confirmation or blocked. Genuine agent errors remain failures. Automatic startup
retries are bounded; manual recovery explicitly permits another attempt. Arbitrary
shell commands and external APIs do not acquire exactly-once side effects.
Known, literal worktree/PR creation can be reconciled with fixed read-only Git or
GitHub queries. Matching evidence is journaled and supplied to the resumed agent;
unknown scripts, commits without sufficient evidence and unavailable probes
remain subject to confirmation. Completion evidence belongs to the interrupted
input or native Turn, never an earlier Stop or a subagent's answer.

## Updates and adoption

Runtime releases contain built packages, catalogs and their own dependency
layout. Future hook spawns resolve inside the same pinned release. Staging an
update changes neither an active Runtime's code nor its children. Admission is
closed and idle checked again before switching an idle Runtime for supervisor
restart. The gateway advertises the connected Runtime's actual capabilities.

A managed agent can own a background service for the lifetime of its Session.
Waiting for that service to exit makes updates impractical; killing and resuming
the agent from its transcript cannot preserve a TCP connection. When background
work is confirmed and all foreground work is settled, compatible controller
generations can switch inside the same OS process. The old generation passes
the actual adapters, their native identities and queued events, the node lease
and the listening hook socket to the new one. It neither replays a prompt nor
relaunches the service. The new generation builds its own managers and reads
the durable state. Existing adapters still run their original release's code,
unless the new generation's adapter takes their agent over.
A change to the transfer contract or database schema requires a cold switch;
never reinterpret a live object using an incompatible contract. See
[SETUP.md](../../SETUP.md) for adoption, deferral and memory limits.

Since 2026-12-08 a settled Claude agent is also taken over by the new
generation's adapter code, so a fix in the adapter reaches it without a restart.
The old adapter lets go of the PTY, its emulator and its hook listener in the
same synchronous turn in which the new one takes them, under a versioned handover
contract that also names the emulator and hook frame versions, and only with
nothing in flight: no message on its way, no hook unanswered, no timer set. The
running agent keeps the hook command of the release that started it, which the
new code must keep reading. Any mismatch keeps the old adapter running the agent,
and a later sweep tries again once nothing is in flight. Only an adapter built
with this ability can hand over, so agents started before it keep their adapter.
An agent mid-Turn or parked is not taken over: carrying a hook connection that
waits on the Operator, a message being confirmed and its deadlines across code
versions risks a lost approval or a stopped agent. The Operator chose a stuck
Session over a stopped one, so until one whole Turn has gone through the new
code, a Turn it cannot confirm ends without stopping the agent, and an unknown
background reads as retained.

Since 2026-12-23 a Runtime its service manager has just started deletes old
releases. Until then every update left a whole copy of the program behind. Only at
that start is none of them in use: the agents of the process before it ended with
it, while after a live switch an agent still calls the hook of the release that
started it. The Runtime keeps the release it runs, one staged to follow and the one
it ran before, for the Operator to go back to by hand.

So nothing that outlives a Runtime may name its release. When a Runtime writes the
hooks in an agent's own settings or the Claude wrapper, as it does on installing an
agent for the Hub, their path goes through `current`, and so does the path a terminal
opened with that wrapper keeps. Before this they named the Runtime's own release.

First adoption does not wait for an idle window, although an existing PTY cannot
be transferred to a different owner. The turns the old Node is running stop with
it; the Runtime settles their Sessions and the retained native conversations
continue from the next message. Requiring idle made adoption depend on recorded
state, which a stale Session, or a terminal the Node never owned, could hold
forever, and left every later fix undeployed. Only a pending Approval, which a
restart would abandon, still refuses it. The local updater adopts a stock Linux
service itself, as one restart job. Later gateway/Hub updates can proceed with a pinned Runtime
busy. The Node report names the execution build and a pending Runtime update and,
while one is pending, each Session holding it and why: waiting on the Operator,
working, queued or recovering, background the agent has not confirmed, or
background a live switch cannot carry. A Session whose agent an earlier
generation's adapter still runs names that build in its summary until the
process ends, so the Operator can tell why a fix has not reached it.

The Hub page's combined update of a shared checkout stages the local Runtime as
any other update does. It first required an idle Runtime and held an admission
reservation through the update, refusing managed work, so that it could switch
the Runtime cold and verify it. That made the Operator stop Sessions' background
work by hand before every Hub update, which the live switch exists to avoid, so
it was dropped on 2026-12-08. Success requires fresh evidence from the Hub and
the gateway; a Runtime that has not switched shows as pending on its Node, with
the Sessions holding it. The Runtime still answers reservation requests, because
the first combined update after this change runs the previous worker from the
checkout. Independent Node and local command updates keep letting a busy pinned
Runtime finish its work.

## Verification

Ordinary tests use isolated process groups and local fake agent protocols with
no model calls. They verify preserved agent/command PIDs across gateway and Hub
restarts, cold recovery after the execution process group is killed, idempotent
commands, durable receipts, uncertain writes, stale controls and pinned releases.
Real native binaries, phone cards and deployed supervisors remain manual checks
in the manual acceptance checks under SETUP.md's existing authorization rules.
