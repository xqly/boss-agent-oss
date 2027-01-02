# Boss Agent

Central management of coding-agent sessions across multiple machines, driven from an instant-messaging client. This document is the project's glossary: it fixes the vocabulary and nothing else. Architecture lives in [ARCHITECTURE.md](./ARCHITECTURE.md); decisions live in [docs/adr/](./docs/adr/).

Since 2026-12-01 the words the Boss reads describe an office: the Boss gives instructions, HQ is where they see everything, each machine is a Leader and each running agent is an intern ([ADR-0034](./docs/adr/0034-the-boss-reads-an-office.md)). The code, the configuration, the Control Protocol, the Client API and the stores keep their earlier names; each renamed term says what the code calls it.

## Language

### Topology

**Boss**:
The human who owns a Leader and answers for it. On a Leader without HQ, and on its IM bot, there is exactly one. On HQ, each User is the Boss of their own Leaders (ADR-0012). The page and the cards speak to them as "you"; only the Secretary calls them Boss.
_Code_: `operator`. Called the Operator until 2026-12-01.
_Avoid_: Operator, admin, owner, account

**HQ**:
An optional central process that Leaders dial out to. It gives each User one place to see and steer all of their own Leaders, through its IM Connectors, Client API and web page. A bound Leader delegates all IM to it (ADR-0012, ADR-0015).
_Code_: `hub`. Called the Hub until 2026-12-01; the page itself is titled "Boss Agent".
_Avoid_: Hub, server, backend, cloud, control plane

**Leader**:
A machine that runs coding agents and hosts exactly one Daemon. To the Boss the machine and its Daemon are one Leader: messages never name the Daemon or its gateway.
_Code_: `node`. Called a Node until 2026-12-01.
_Avoid_: Node, server, host, machine, client

**Daemon**:
The long-lived process on a Leader that owns its interns, holds its upstream link (a local IM Connector when standalone, its HQ when bound), and mediates every interaction with the Boss. An engineering term: what the Boss reads calls it the Leader.
_Avoid_: service, agent, server, bridge

**Desk**:
The process on a Leader that runs its interns' agents, so that they keep working while the Daemon restarts or updates. A Desk switches to a new release when no intern is at work, or live, carrying interns that only have background work, whose agents its new code then takes over; until then it names the interns holding it.
_Code_: the execution Runtime, `runtime`. Called the Runtime until 2026-12-01.
_Avoid_: Runtime, execution service, worker

**Following HQ**:
A User's choice that HQ update their Leaders itself, once to each new build HQ runs, rather than from each Leader's Update (ADR-0042). The page calls it Update Leaders after HQ updates.
_Code_: `auto_update` (the setting), `LeaderFollow` (what carries it out).
_Avoid_: auto-deploy, sync

**User**:
An account on HQ, signed in with a username and a password. A User owns their Leaders, adds and removes them, and sees and steers those Leaders alone. Every Leader on HQ belongs to exactly one User (ADR-0012). The page names this role Boss.
_Avoid_: member, tenant, operator (for the account itself)

**Admin**:
The HQ account that keeps the other accounts: it creates Users, resets their passwords, and disables them. It sees which Leaders each User has and whether they are online, never what they are doing, and steers no Leader.
_Avoid_: root, superuser, operator

### Work

**Project**:
A named, persistent binding of a Leader, a working directory, and agent defaults, into which interns are launched. Leader-scoped: the same name on two Leaders is two Projects. What makes Projects on two Leaders the same work is their Repository, not their name ([ADR-0014](./docs/adr/0014-a-repository-groups-projects-across-nodes.md)).
_Avoid_: workspace, repo, folder, directory

**Repository**:
The git remote a working directory is a checkout of, normalised to `host/path` (`github.com/acme/boss-agent`) with no scheme, user, password, port or `.git`: `origin`, or the only remote, or what a Project's configuration names instead. Projects on different Leaders with the same Repository are one piece of work in two places, and HQ shows them together. An intern has the Repository of its working directory, so a terminal opened in a checkout nobody configured still belongs to one. A directory with no remote, or several and none of them `origin`, has none.
_Avoid_: repo, project (for the shared thing), remote, codebase

**Intern**:
One agent process with one transcript, on one Leader, launched into one Project: a Claude Code or a Codex doing one task. Where a message means the worker rather than the software, it says intern, not agent.
_Code_: `session`. Called a Session until 2026-12-01.
_Avoid_: Session, conversation, chat, run, worker

**Staff**:
Leaders and interns together. Rarely needed; a message names the one it means.
_Avoid_: employees, agents (for both)

**Task**:
An intern's work as the Boss sees it: something they asked for, which runs, may
ask them things, and reports what it did. Messages say intern for who does it and
task for what is done; the Control Protocol and code say `session` for both
([ADR-0018](./docs/adr/0018-session-policy-independent-of-origin.md)).
_Avoid_: job, request, ticket

**Todo**:
Something the Boss means to get done, kept on HQ for their User: a title,
notes, whether it is done, and the Steps they started from a Proposal. It belongs to no
Leader and no Project. It is not a Task, which is an intern's work
([ADR-0026](./docs/adr/0026-a-todo-belongs-to-its-user-on-the-hub.md)).
_Avoid_: task, ticket, issue, item

**Step**:
One line of a Proposal, and then of its Todo: a Leader, a Project there, an intern, an Approach
and the instruction that intern is given. Started, it is linked to the Task it started.
_Avoid_: subtask, job

**Proposal**:
What the Secretary proposes for one requirement: its Steps, numbered per User (#3),
one follow-up, halt or dismissal of a Task, a few changes to HQ, Leaders, Projects,
channels, notifications, Todos or Tasks that run in order, a drafted answer to one
request waiting on the Boss, or one command to run on a Leader. Nothing runs until the Boss
presses Start or Confirm on it ([ADR-0032](./docs/adr/0032-the-assistant-runs-in-the-hub.md),
[ADR-0036](./docs/adr/0036-the-secretary-acts-through-its-accounts-api.md)). One that
shows or takes a secret is confirmed on the page only. A change the page makes in one
tap, when the Boss asks for it, is no Proposal but a Record
([ADR-0039](./docs/adr/0039-the-secretary-does-what-the-page-does-at-once.md)).
IM cards that carry Approvals, questions and plans are still cards.
_Code_: `card`. Called a Card until 2026-12-01.
_Avoid_: Card, plan (that is the agent's), ticket

**Record**:
What the Secretary did at once because the Boss asked for it in their own words: the
changes to HQ the page makes in one tap, the words it acted on, and what each change
did. Numbered with the Proposals (Done #5), never open, nothing to confirm
([ADR-0039](./docs/adr/0039-the-secretary-does-what-the-page-does-at-once.md)).
_Code_: a `card` of kind `actions` whose body says `direct`.
_Avoid_: log (that is the Secretary's log), history

**Project profile**:
What a Project is and which work belongs in it, as its own intern wrote it in one
read-only task and the Boss kept or edited it. One per Repository, or per Leader and
Project without one; the Secretary routes by it
([ADR-0033](./docs/adr/0033-a-projects-knowledge-is-written-by-its-own-agent.md)).
_Code_: `knowledge`. Called Project knowledge until 2026-12-01.
_Avoid_: knowledge, description (that is the Leader's config field), docs, README

**Approach**:
How a Step's intern works: `plan`, writing a plan the Boss reviews first, or
`direct`. Not a Mode, which is a permission level.
_Avoid_: mode

**Mode**:
One of a Task's agent's own permission modes, named as the agent names it:
- for managed Claude Code, `acceptEdits`, `plan`, `auto`, `dontAsk` or `bypassPermissions`;
- for Codex, one of its presets: `read-only`, `auto` or `full-access`.

The Boss chooses it when starting the Task. It is kept for the Task's life, including when the Task is picked up again ([ADR-0010](./docs/adr/0010-hub-continues-finished-tasks.md)).

With none chosen, managed Claude uses Auto, or `acceptEdits` when its selected
model explicitly reports Auto unsupported. Its selectors show that result and
offer neither Manual nor "Agent default". Codex uses its own default. A
Terminal-origin Claude intern can still report Manual because its native command
belongs to that terminal ([ADR-0011](./docs/adr/0011-boss-agent-makes-no-decisions.md),
[ADR-0022](./docs/adr/0022-managed-claude-defaults-to-auto.md)).

A Mode is separate from which agent a Task runs on, which the Boss may also choose, overriding the Project's.
_Avoid_: approval policy, autonomy level, auto-edit, full-auto

**Title**:
An intern's agent's own name for its task, such as "Fix the login bug": the one Claude Code
generates or the Boss gives with `/rename`, or a Codex thread's name, else Codex's
own preview of its first prompt. Surfaces label a titled intern `project · Title`,
and an untitled one by its Project and short id. For an intern Boss Agent starts, it asks
the agent's own titler after a prompt, as the agent's terminal does, and Codex keeps
the answer as the thread's name
([ADR-0021](./docs/adr/0021-tasks-are-titled-by-their-agents-own-titler.md)). Boss Agent
never composes or edits a Title's words
([ADR-0011](./docs/adr/0011-boss-agent-makes-no-decisions.md)); it only folds one onto a
single line and caps its length.
_Avoid_: name, summary, label

**Thread**:
The IM-side surface on which the Boss converses with an intern. Usually one per intern, but the mapping is a Connector concern and is not guaranteed.
_Avoid_: chat, channel, topic, room

**Instruction**:
One cycle of an intern's work, from the Boss's input to the agent coming to rest.
_Code_: `turn`. Called a Turn until 2026-12-01.
_Avoid_: Turn, exchange, round, message

**Side chat**:
An intern forked from a Task's conversation by the Task's own agent, so the Boss
can ask about the work without adding to it: what `/btw` and `/side` open on HQ's
page. It starts knowing what the Task knew, a running instruction included, runs with the
Task's settings while the Task goes on, and is listed only with its Task, never as one
of its own ([ADR-0027](./docs/adr/0027-btw-opens-a-side-chat-a-fork-of-the-task.md)).
_Avoid_: side question, branch, fork (for the intern itself), sub-task

**Terminal**:
An interactive login shell the Boss runs on a Leader from HQ's page. It keeps running with no page open until it is closed or exits. It is not an intern: it has no agent and no instructions, and nothing typed into it or printed by it is recorded ([ADR-0024](./docs/adr/0024-shells-on-the-hub-page.md)).
_Code_: `shell`. Called a Shell until 2026-12-01.
_Avoid_: Shell, console, web terminal, session

### Intern origin

An intern's origin records where it was created and remains unchanged. Available controls are advertised separately; application policy is shared across origins (ADR-0018).

**Daemon-origin intern**:
An intern the Daemon created and whose input and output streams it owns. Fully steerable.
_Avoid_: headless session, managed session

**Terminal-origin intern**:
An intern the Boss started directly in a terminal. Observable and approvable,
with explicit lifecycle controls where available. New prompts reach it only along
a path that keeps it to one writer: its agent's shared server, or a Takeover once
its own process has gone ([ADR-0025](./docs/adr/0025-terminal-sessions-continue-through-one-writer.md)).
While a Claude Code still runs it directly in a terminal, they belong to that terminal.
_Avoid_: attached session, local session, foreign session

**Takeover**:
The Desk resuming a Terminal-origin conversation with its own adapter, on an
explicit message from the Boss, once no other process has it open. The intern keeps
its origin; its `execution` becomes `runtime` until a terminal opens it again.
_Avoid_: adoption, migration

### Intern state

**Archived**:
An intern the Boss has marked as completed work. Its `archived_at` timestamp is
kept on the Leader alongside its runtime state: an intern standing by or off duty may be
Archived. Current lists omit it; the Interns list can show it and restore it. Archiving and
restoring retain the transcript and start or stop no agent. A new instruction or pending
request returns it to unfinished work ([ADR-0017](./docs/adr/0017-session-archiving.md)).
_Avoid_: exited, Cold, deleted

**Pinned**:
An intern its User keeps at hand: the page lists it apart, in the order they were pinned,
whatever state it is in and with its Leader offline too, until it is unpinned. HQ keeps it
for the User; the Leader knows nothing of it. An Archived one is out of sight until it is
restored ([ADR-0059](./docs/adr/0059-pinned-interns-stay-at-hand.md)).
_Avoid_: favourite, starred, bookmarked, on top

**Standing by**:
An intern whose agent has finished its instruction and awaits new input. This is the
Leader's runtime state as soon as work ends. On HQ, standing by means its result
has also been read, or there is no result yet.
_Code_: `settled`. Called Settled until 2026-12-01.
_Avoid_: Settled, idle, done, complete, finished

**Awaiting your call**:
An intern needing the Boss's attention. In the Leader's runtime state, it is
blocked mid-instruction awaiting a decision. HQ also displays a completed, unread
result this way, with a New report note and `runtime_state: settled`.
Opening its conversation and loading the result in a visible tab acknowledges
that result; opening an Approval never answers it. Read receipts belong to an
account and one completion, survive HQ restarts and synchronize between devices.
_Code_: `parked`. Called Parked until 2026-12-01; the code and this document still say an
intern is parked.
_Avoid_: Parked, waiting, blocked, pending, suspended, stalled

**Off duty**:
An intern whose agent process has ended. It keeps its transcript, and its detail says why.
_Code_: `exited`.
_Avoid_: exited, dead, gone

**Approval**:
A single pending permission decision that has parked an intern: the intern asking the Boss.
_Avoid_: permission request, prompt, confirmation

**Hand back**:
What Boss Agent does with a parked request it cannot relay: it returns the request to the agent unanswered, and the agent's own rules decide. For Claude Code the hook abstains. For Codex the request gets an error. Cases where this happens:
- the Boss dismisses a request without deciding;
- no surface can take the request;
- the decision can't be expressed to the agent.

It is never a deny: Boss Agent makes no decisions ([ADR-0011](./docs/adr/0011-boss-agent-makes-no-decisions.md)).
_Avoid_: fail closed, deny to be safe

**Clarification**:
An agent-initiated question that has parked an intern. Distinct from an Approval: it asks what the Boss wants, not whether an action is permitted. Reaches Boss Agent as a permission request for the agent's question tool, and is answered by the same parking machinery — only the buttons differ ([docs/research §4a](./docs/research/claude-code-control-surfaces.md#4a-clarifications--the-agents-own-questions-)).
_Avoid_: question, elicitation

**Elicitation**:
A form from an MCP server the agent is using — a message and some fields to fill in — that has parked an intern. Not the agent's own question (that is a Clarification) and not a permission decision (an Approval). Travels as one question per field, and the Boss's answer is typed back into the form by whoever delivers it. Forwarded by default only for Daemon-origin interns, which have no screen to show it on ([docs/research §4b](./docs/research/claude-code-control-surfaces.md#4b-elicitation--forms-from-mcp-servers-)).
_Avoid_: form request, MCP question

**Status**:
What an intern is doing (`describeSession`): its state — awaiting your call whenever an
Approval is pending or HQ reports an unread completed result — and, for one
whose runtime has stopped, its **detail**: `failed`, `interrupted` (halted) or `crashed` for
an intern standing by, which can still be continued when a prompt connection is
available; `killed` (let go), `ended` (internship over) or `vanished` (lost contact) for one
off duty. **Stale** means its Leader is offline, so all of it is what was last known. Local
Leader status reports runtime state; HQ-backed surfaces also include its account's unread attention.
_Avoid_: health, condition, phase

**Lost contact**:
A Terminal-origin intern whose agent process is gone without having said so: killed, or its terminal closed under it. Known by watching the agent's process, which only Claude Code's hooks make possible.
_Code_: `vanished`. Called Vanished until 2026-12-01.
_Avoid_: Vanished, dead, lost, crashed (a crash is a Task's agent dying, and leaves it continuable)

**Halt**:
Stopping the instruction in flight while keeping its intern, so the task can take another prompt. Distinct from letting the intern go (a kill), which ends it. Available through an owned Agent Adapter or a verified native control connection.
_Code_: `interrupt`; the IM command is still `/stop`. Called Interrupt until 2026-12-01.
_Avoid_: Interrupt, Stop, cancel, abort (both are used for Approvals)

**Let go**:
Ending an intern: its agent process is ended and it goes off duty. A Cold intern let go
can no longer be resumed.
_Code_: `kill`; the IM command is still `/kill`.
_Avoid_: Kill, fire, dismiss (that closes a card)

**Warm**:
An intern whose agent process is resident, so the next instruction starts immediately.
_Avoid_: live, active, hot, running

**Cold**:
An intern whose agent process has exited, leaving only its transcript. Resumable at the cost of a full start-up.
_Avoid_: dead, stopped, archived, closed

### Seams

**Control Protocol**:
The IM-agnostic vocabulary the Daemon speaks upstream. It carries Sessions, Turns, Approvals and Clarifications (interns and instructions, to the Boss), and knows nothing of any IM platform.
_Avoid_: API, bridge protocol, wire format

**Connector**:
The component that translates between the Control Protocol and one specific IM platform, and owns all rendering decisions.
_Avoid_: adapter, bridge, channel, integration

**Notification category**:
One of the kinds every message a Connector or a Device push sends unasked belongs to,
such as an intern's output or work an intern started itself. Each User chooses which
categories reach them; Approvals, questions and plans to confirm are always sent
([ADR-0029](./docs/adr/0029-a-user-chooses-which-notifications-reach-them.md)).
_Avoid_: tag, label, push type

**Progress**:
What an Intern says on its way in a sentence or two: under 300 characters, without a
heading, list, table or code block. Longer words on the way are its **Output**. The last
words of an Instruction are neither: they are its **Result**, and the message that says it
ended carries them
([ADR-0052](./docs/adr/0052-what-an-intern-says-on-its-way-is-not-its-result.md)).
_Avoid_: narration, commentary, chatter

**Agent Adapter**:
The component that translates one specific agent CLI's event stream into normalised Session events.
_Avoid_: driver, provider, backend, runner

**Client API**:
HQ's versioned REST and WebSocket interface (`/api/v1`). The web page uses it, and the phone apps will. It carries Control Protocol events and commands, each addressed to a Leader (a `node` in its paths and fields).
_Avoid_: backend API, REST API, gateway

**App**:
The Android app (`apps/android/`). It shows one HQ's own page full screen. That page reaches the Client API, as in a browser; the app's only screen of its own is for choosing the HQ ([ADR-0028](./docs/adr/0028-the-android-app-shows-the-hub-page.md)).
_Avoid_: client (every program on the Client API is one), wrapper, mobile site

**Secretary**:
A model the Boss talks to in their own words about the fleet, run by HQ for
each User on DeepSeek, on that account's own key
([ADR-0049](./docs/adr/0049-each-account-runs-its-secretary-on-its-own-key.md)). It runs HQ for them: it reads whatever that User's account
reaches on HQ, and what the page does in one tap it does at once when the Boss asks,
keeping a Record; it never hands HQ's work to an Intern. Work inside a Project goes to
Interns on Proposals, and what the page asks the Boss to confirm stays a Proposal; only
the Boss's Start or Confirm runs those, through the page's own routes as that User
([ADR-0036](./docs/adr/0036-the-secretary-acts-through-its-accounts-api.md),
[ADR-0039](./docs/adr/0039-the-secretary-does-what-the-page-does-at-once.md)). It decides nothing for an Intern: it may draft the answer to an Approval,
Clarification, Elicitation or plan, but only the Boss's Send gives it, and it never picks
Bypass permissions or Full Access
([ADR-0013](./docs/adr/0013-the-assistant-decides-nothing.md),
[ADR-0032](./docs/adr/0032-the-assistant-runs-in-the-hub.md),
[ADR-0037](./docs/adr/0037-the-secretary-drafts-answers-and-modes.md)). The Admin's
account has one too, for the accounts and HQ. It speaks the office
words of the Boss's language and calls them Boss. The code, the
configuration, `hub.db` and the API still call it `assistant`.
_Avoid_: Assistant (its name until 2026-12-01), agent (that is the coding agent),
manager, orchestrator, bot, copilot

**Secretary window**:
A User's one conversation with the Secretary, which never ends: the page's Secretary
view, and the plans and requests of the Tasks its Proposals started.
_Avoid_: chat history, session (that is the agent's)

### Credentials

**Sign-in token**:
The secret a page or an app receives when a User or the Admin signs in to HQ: `bau_…`. It lasts 30 days, and ends early on sign-out, a password change, a reset, or the User being disabled. It never authenticates a Leader. It replaced the single Operator token of ADR-0008.
_Avoid_: API key, session, cookie, Operator token

**Badge**:
The per-Leader secret with which a Leader's Daemon joins HQ: `bal_…`. HQ takes the Leader's name from the badge, never from anything the Leader says.
_Code_: the Node token. Called the Node token until 2026-12-01.
_Avoid_: Node token, agent key, client secret

**Device**:
A phone registered with HQ to receive push notifications. It is a place to notify, not a credential.
_Avoid_: client, endpoint, subscriber
