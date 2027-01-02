# Boss Agent — Architecture

Vocabulary is defined in [CONTEXT.md](./CONTEXT.md) and is used precisely throughout this document. Since 2026-12-01 it describes an office ([ADR-0034](./docs/adr/0034-the-boss-reads-an-office.md)): the Boss, HQ, Leaders, their Desks and interns. The classes, files, fields and frames it names keep their earlier words (`node`, `session`, `turn`, `hub`). Decisions are in [docs/adr/](./docs/adr/). Verified platform facts are in [docs/research/](./docs/research/). Delivery status is in [ROADMAP.md](./ROADMAP.md).

---

## 1. Why this exists

Claude Code ships a first-party **Remote Control** feature that attaches a phone to a running local session, forwards permission prompts, and pushes when action is required. For most users, that covers the obvious version of this project.

It is unavailable to us, three times over and by deliberate vendor policy:

| Disqualifier | Detail |
|---|---|
| `ANTHROPIC_BASE_URL` ≠ `api.anthropic.com` | Hard exclusion. Support for custom endpoints was **removed** in v2.1.196 — a boundary being tightened, not an oversight. |
| Auth token rather than claude.ai `/login` | "API keys are not supported." |
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` | Disables the feature-flag evaluation Remote Control depends on. |

Also excluded: Bedrock, Vertex, Foundry, and every LLM-gateway deployment. There is no public API, no webhook, and no self-hosted relay option.

**The wedge is therefore twofold**, and neither half is negotiable:

1. **The excluded population.** Gateway, API-key and enterprise-proxy users, for whom no vendor path exists or is coming.
2. **Correct turn-state semantics.** Telling **standing by** from **awaiting your call** (`settled` and `parked`) is the one thing no project in this category has solved. `lark-coding-agent-bridge` has no concept of it and ships `bypassPermissions` as a result. `ai-cli-complete-notify` built text heuristics and then *deliberately disabled them in source* after they misfired. `ekko-studio` is the only one that models it, and only by running a local reverse proxy that impersonates the Anthropic API.

Everything else in this space — IM plumbing, multi-agent support, worktree orchestration — is commodity, served by a dozen projects with a 15.6k-star leader. We do not compete there. See [docs/research/landscape.md](./docs/research/landscape.md).

---

## 2. Technology stack

| Layer | Choice | Rationale |
|---|---|---|
| Language | **TypeScript**, Node ≥ 20 | Shared event types, native process integration and the IM ecosystem. |
| Repo | pnpm workspace monorepo | `daemon`, `protocol`, `connector-telegram`, `agent-claude`, `cli`, `hook` as separate packages — the package boundary is what mechanically enforces [ADR-0001](./docs/adr/0001-control-protocol-connector-seam.md). |
| Agent transport | Interactive `claude` through `node-pty` + hooks; Codex through its native protocol | Semantic output and decisions cross the existing AgentAdapter seam ([ADR-0019](./docs/adr/0019-claude-tasks-via-pty-hooks.md)). |
| Transcript reads | Bounded readers in each Agent Adapter | Enrich titles, models and native interruption evidence; internal formats are parsed defensively. |
| Task titles | Short-lived helper processes in each Agent Adapter | For a task Boss Agent starts, ask the agent's own titler as its terminal would: Claude's `generate_session_title` through a headless helper, Codex's own naming in a hidden read-only helper thread saved with `thread/name/set` (ADR-0021). |
| Daemon ↔ hook IPC | Unix domain socket | Socket EOF is a free liveness signal for the orphan-cleanup path. |
| State | SQLite (`better-sqlite3`) | The Daemon's own event log, per [ADR-0002](./docs/adr/0002-dual-origin-session-ownership.md). |
| IM | Telegram (`getUpdates` long-poll), Feishu/Lark and DingTalk (outbound long connection) | One outbound consumer per credential: on a standalone Leader, or on HQ for a User's fleet ([ADR-0015](./docs/adr/0015-hub-owns-messaging-for-bound-nodes.md)). |
| Process supervision | systemd user unit / launchd | Must survive logout: Linux needs `loginctl enable-linger`. |
| Secretary | A loop in HQ (`packages/assistant`) over DeepSeek's Anthropic-compatible Messages API, with plain `fetch` and no SDK | The one surface the Boss talks to in words, in the page's window and HQ's Feishu chat. It answers with Proposals that only the Boss starts, and it decides nothing ([ADR-0032](./docs/adr/0032-the-assistant-runs-in-the-hub.md)). |

Claude's owned PTY uses a headless terminal emulator for terminal query responses.
Chat events come from hooks, not screen scraping. There is no model-API proxy or
cloud relay. The page exposes chat and approval cards for agents, and, apart from
them, Terminals: interactive login shells on a Leader, kept in its terminal host
and drawn by xterm.js ([ADR-0024](./docs/adr/0024-shells-on-the-hub-page.md)). No
agent's own screen is exposed; attaching to one is a separate capability.

---

## 3. Architecture

```
┌─ Leader ────────────────────────────────────────────────────────┐
│                                                                  │
│  ┌─ Daemon ─────────────────────────────────────────────┐        │
│  │                                                       │        │
│  │  SessionManager ──── warm pool, eviction, parking     │        │
│  │       │                                               │        │
│  │  AgentAdapter (claude) ── PTY + private hooks         │        │
│  │       │                                               │        │
│  │  EventLog (SQLite) ── source of truth                 │        │
│  │       │                                               │        │
│  │  ══ Control Protocol ══════════════════════            │        │
│  │       │            (no IM vocabulary above this line) │        │
│  │  Connector (telegram) ── rendering, buttons, chunking │        │
│  └───────┼───────────────────────────────┼───────────────┘        │
│          │ unix socket                   │ getUpdates / sendMessage
│     ┌────┴─────┐                         │                        │
│     │   hook   │ ← spawned by Claude Code│                        │
│     └────┬─────┘                         │                        │
│          │                               │                        │
│  ┌───────┴───────┐   ┌──────────────┐    │                        │
│  │ Daemon-origin │   │Terminal-origin│   │                        │
│  │   intern      │   │   intern      │   │                        │
│  └───────────────┘   └──────────────┘    │                        │
└──────────────────────────────────────────┼────────────────────────┘
                                           ▼
                                      Telegram  ──► Boss
```

### 3.0 HQ

HQ carries each bound Leader's Control Protocol link and hosts the User's IM
Connectors ([ADR-0015](./docs/adr/0015-hub-owns-messaging-for-bound-nodes.md)).
A standalone Leader retains its local Connector. Binding to HQ makes that link
exclusive, including while disconnected. The CLI composes the same Connector
classes in either process; no platform vocabulary enters `packages/hub`.

```
 Standalone: Daemon ─link─ Connector ── IM
 Leader A: Daemon ─link─ HubClient ───wss /node/v1────┐
 Leader B: Daemon ─link─ HubClient ───wss /node/v1────┤
                                                     ▼
                         HQ: HubServer (http/https + ws)
                          ├─ NodeRegistry · HubState · EventFeed · PushDispatcher
                          ├─ User's HubControlLink ─ Connector ── IM
                          ├─ REST /api/v1/*  and  WS /api/v1/stream  ◄── web page, future apps
                          ├─ WS /api/v1/shell ── ShellRelay  ◄── one page connection per Terminal
                          └─ static page (allowlisted files)
```

- **`HubControlLink`** (`packages/hub/src/control-link.ts`) exposes one User's fleet to a Connector through the existing Control link interface. It qualifies Projects as `leader/project` and ids as `local-id~leader`, checks ownership and account enablement, aggregates queries, and returns commands to the originating Leader. The page and bots still race through the Daemon's first-answer-wins rule.
- **Snapshots** seed interns' names without announcing old tasks, restore pending requests after an HQ restart, and retire requests resolved during a disconnect. Repeated snapshots preserve existing cards and partial answers. `/status` includes each Leader's last report and connection state.
- **`splitUpstream`** remains a tested general link utility; the Leader's composer selects one upstream.
- **`HubClient`** (`packages/hub/src/node-client.ts`) carries the link over one outbound WebSocket, so it works from behind NAT, like every other Boss Agent connection.
  - It reconnects with backoff from 1 s to 30 s.
  - While HQ is unreachable it holds events in a bounded outbox. Streaming progress is never queued, and notices are never dropped.
  - If it had to drop anything, it flags `gap` on the next `hello`.
  - An unreachable HQ never stops a Leader from starting, and never enables a local IM fallback.
- **`NodeRegistry`** takes each Leader's name from its badge.
  - When a Leader reconnects, the new connection replaces the old one, which is closed with 4001.
  - The registry pings every 30 s, and the same pass re-checks each badge, so `hq remove-leader` cuts off a live Leader.
  - On every connect it queries the Leader's inventory and **replaces** HQ's picture of that Leader.
  - It also asks for the Leader's Projects on connect, and for its report on connect and every minute after, and keeps the last of each in `node_status` ([ADR-0014](./docs/adr/0014-a-repository-groups-projects-across-nodes.md)). It asks only what the Leader's `hello` names in `features`, so an older Leader is never sent a command it would log as unknown.
  - Commands for an offline Leader fail with 503. They are never queued, because a late "allow" is the dangerous case.
- **`HubState`** holds the fleet's pending Approvals and interns, keyed by `(node, id)`, because ids are unique only per Leader.
  - An offline Leader's Approvals and interns are kept, marked `stale`, since its Daemon still holds them.
  - Each intern is read through `describeSession()` (`packages/protocol/src/status.ts`), the same function the Connectors call, so its `state`, `detail` and `waiting_on` read the same on every surface.
  - An intern that is off duty (`killed`, `ended`, `vanished`) is kept for a day, at most 100 per Leader, so the Boss can see what ended and how. A crashed or finished task stays `settled` and Cold.
  - The Boss can mark an intern standing by or off duty **Archived**, recorded as `archived_at` on the Leader independently of the agent state. Current lists and counts omit it; the page's Interns list shows it under Archived and offers Restore. New work or a pending request clears the marker ([ADR-0017](./docs/adr/0017-session-archiving.md)).
  - Recent resolutions are remembered, so a late click is told it lost (409) rather than sent.
- **`EventFeed`** is a bounded buffer backed by `hub.db`. It saves numbered frames before publishing, including when no page is open, and restores recent Activity on refresh, sign-in and HQ restart. `eventBufferSize` bounds retained frames across HQ. Each run of HQ still has a random `hub_epoch`; restored frames carry that epoch, so an old cursor prompts a fresh inventory and a replay of recent activity. Replay and live subscription happen in one tick. `turn.delta` and `turn.activity` go out live but are never saved.
- **The Client API** is the contract for the page and for future Android and iOS apps. It is specified endpoint by endpoint in [docs/hub-api.md](./docs/hub-api.md).
- **The page** (`packages/hub/web`) is vanilla JS with no browser build step. Its pure logic (`logic.js`) mirrors the Connectors' rendering decisions and is unit-tested. Agent replies in the transcript and Activity, including live drafts, and pending-card explanations use the locally served, locked `marked` lexer. `markdown.js` builds an allowlist of DOM elements from its tokens, retaining raw HTML as text and allowing only absolute HTTP, HTTPS and mail links. Image references become links. The Boss's prompts, commands and raw parameter readouts remain literal.
  - **New conversations** choose an online Leader, browse that Leader's actual
    folders, choose an agent and create an intern. `directories.query` reads one
    level on the Leader, starting at its account's home directory; HQ never reads
    its own filesystem for another Leader. `session.create` can carry `cwd` instead
    of a configured Project, and keeps that path in the intern's existing record.
    An exact configured folder keeps its defaults; other folders use the Leader's.
    Folder listings are query replies, never Activity or cached machine scans.
- **Users own Leaders** ([ADR-0012](./docs/adr/0012-users-own-nodes.md)). Every Leader belongs to one User, and every Client API route, the stream, the event feed and push are filtered to the signed-in User's own Leaders. Another User's Leader answers `404 unknown_node`, as a name nobody has would. The Admin keeps the accounts and is refused every Leader route and the stream.
- **Storage.** HQ keeps Users, sign-ins, Leaders, push Devices, each User's Todos, pinned interns and the notification categories they switched off, what each Leader last reported about itself and its Projects, the bounded Activity feed stamped with each frame's original owner, and Connector bookkeeping private to a User and kind, in SQLite (`~/.boss/hub.db`, WAL). This lets `boss hq add-user` and `add-leader` run as separate processes while HQ is serving. IM secrets remain in private credential files.
- **Terminals** ([ADR-0024](./docs/adr/0024-shells-on-the-hub-page.md)). The Boss can run interactive login shells on their own Leaders from the page. Each lives in the Leader's `boss-terminal` tmux host, so it outlives the page, HQ, and the Leader's gateway and Desk, until it is closed or exits. The gateway installs and starts that host when it is missing, and never restarts a running one. The Leader's gateway answers commands about Terminals itself, like `logs.query`, and attaches each page connection through its own tmux client. `ShellRelay` (`packages/hub/src/shell-relay.ts`) authenticates a `WS /api/v1/shell` connection in its first frame and routes that viewer's bytes by attach id. Nothing on the path is journaled, queued for an absent Leader, saved, put in Activity, pushed, sent to IM or offered to the Secretary, which may only read which Terminals a Leader has and propose opening or closing one ([ADR-0036](./docs/adr/0036-the-secretary-acts-through-its-accounts-api.md)).
- **Side chats** ([ADR-0027](./docs/adr/0027-btw-opens-a-side-chat-a-fork-of-the-task.md)). `/btw` or `/side` in a task's composer opens a panel beside the task. Its first question starts a new intern on the task's Leader: `session.create` with `side_of`, for a Leader that advertises `session.side`.
  - The side chat's agent forks the task's conversation: Claude Code with `--resume --fork-session --session-id`, Codex with `thread/fork`. The task is only read, so it may be working.
  - Its first message carries an English boundary, saying the copied work is not the side chat's to continue. The record keeps the Boss's words.
  - The side chat runs with the task's settings. It is listed only with its task (`side_of`), is left out of task lists, counts and Activity, and is archived with the task. Its requests are ordinary ones, on every surface.
- **Todos** ([ADR-0026](./docs/adr/0026-a-todo-belongs-to-its-user-on-the-hub.md)). Each User keeps a list of Todos in `hub.db`, belonging to no Leader or Project; no Leader is told or asked about one. A Todo started from a Proposal holds its steps, each linked to its intern in `todo_links`, which goes with the Leader. `/api/v1/todos` reads and changes them. `todo.changed` tells the owner's streams live and is never put in the feed, so Activity, replay and the Connectors never see it.
- **Pinned interns** ([ADR-0059](./docs/adr/0059-pinned-interns-stay-at-hand.md)). `hub.db` keeps which interns a User pinned, in order, each with the last summary HQ had of it, since HQ's own picture loses an absent Leader's interns when HQ restarts and an ended one after a day. `PinKeeper` (`packages/hub/src/pins.ts`) keeps those summaries up to date from the feed and asks a Leader that is back for what its inventory leaves out. No Leader is told of a pin. `pins.changed` goes to the owner's streams alone, as `todo.changed` does.
- **Searching the interns** ([ADR-0061](./docs/adr/0061-interns-are-found-by-what-was-said.md)). Conversations are on the Leaders alone, so each Leader looks through its own log (`packages/daemon/src/search.ts`), without an index and a few milliseconds at a time, and HQ passes one `search.query` on for `GET /api/v1/nodes/:node/search`. The page asks every online Leader by itself and puts the answers together (`search.js`). What counts as found is one file, `packages/protocol/src/search.ts`, which the page loads too, so the places a Leader counted are those the page marks in the open conversation (`find.js`).
- **Notification categories** ([ADR-0029](./docs/adr/0029-a-user-chooses-which-notifications-reach-them.md), [ADR-0044](./docs/adr/0044-every-message-names-its-category.md)). Every message a Connector or Device push sends, and every line of Activity, belongs to one category (`packages/protocol/src/notifications.ts`), and each User chooses which they see and which reach them. `hub.db` keeps the ones switched off; `/api/v1/notifications` reads them and changes one at a time. Each HQ-hosted Connector and `PushDispatcher` get a `NotificationGate` over a filter that reads the store for every message, so a change applies to the next one without a reconnect. A Leader's own Connector gets no filter and sends everything. Approvals, questions and plans to confirm pass whatever the filter says.
- **An agent's words** ([ADR-0052](./docs/adr/0052-what-an-intern-says-on-its-way-is-not-its-result.md)). A `turn.output` does not say whether it is the Turn's last, so each Connector holds a Session's newest words (`TurnWords` in `@boss/connector-common`) until the next event tells what they were: said on the way, which is `progress` when short and `output` otherwise; the Turn's result, which its completion's message carries; or a line for the top of the request that follows. The page shows them at once and folds them when the Turn ends (`reduceFeed`).
- **Projects across Leaders.** A Project stays a Leader's own binding. What makes Projects on two Leaders the same work is their **Repository**: the normalised git remote the Daemon reads from git's files (`packages/daemon/src/repository.ts`). `GET /api/v1/projects` groups a User's Projects by Repository and counts the interns in each ([ADR-0014](./docs/adr/0014-a-repository-groups-projects-across-nodes.md)).

#### The Secretary

HQ runs it for each User ([ADR-0032](./docs/adr/0032-the-assistant-runs-in-the-hub.md)). It was called the Assistant until 2026-12-01, and its code, configuration, tables, frames and routes still say `assistant`.

- **`@boss/assistant`** (`packages/assistant`) is the loop: a streaming client of DeepSeek's Anthropic-compatible Messages API, the builder that turns the stored window into a request (whole turns within a budget, every tool call answered, messages sent mid-turn left for the next turn), the read and propose tools and the persona. It imports nothing of HQ's and reaches it only through ports.
- **The host** (`packages/hub/src/assistant-host.ts`) runs one turn at a time per User, stores every model reply and tool result in `hub.db` as it happens, and sends `assistant.*` frames to the owner's streams only, never into the feed. `fleet-view.ts` answers the reads from the registry and HubState, for that User's Leaders alone, and reads further through the Client API as that User, with a GET and nothing else.
- **It acts as its account** ([ADR-0036](./docs/adr/0036-the-secretary-acts-through-its-accounts-api.md)). `api-internal.ts` calls the Client API's router inside HQ for one account, which rides on the request object under a symbol no network request can set, so a read or a change is checked and answered exactly as the page's own. `secret-paths.ts` keeps key and credential files from its file reads, and `redact.ts` masks token-shaped text in everything it reads before DeepSeek or `hub.db` sees it.
- **Proposals**, called cards in the code, are what the model's propose calls become. `assistant-cards.ts` holds the Boss's Start, Confirm, Dismiss and Retry, the only paths from a Proposal to a Leader: Start files a Todo with its steps in one transaction, then starts each step through `session-start.ts`, the same code the task routes use, with an intern id fixed by the Proposal. A Proposal of changes is checked against the account when proposed (`assistant-proposals.ts`) and, on Confirm, runs each change through its own route as the Boss (`assistant-actions.ts`), stopping at the first that fails; `assistant-watch.ts` settles one whose last change finishes later. A confirmed Proposal's result wakes the Secretary, which answers on its own.
- **It decides nothing.** It may draft an answer (`propose_answer`) and a permission Mode, never an unattended one ([ADR-0037](./docs/adr/0037-the-secretary-drafts-answers-and-modes.md)); only the Boss's Send gives an answer, in `assistant-answers.ts`. `scripts/check-seam.sh` refuses decision words in its code and refuses every command, every write through the Client API, and any attaching to, typing into or reading of a Terminal where the model reaches.
- **The Admin's Secretary** reads the accounts and HQ (`fleet-admin.ts`) and proposes account changes and HQ's update, as the Admin, with its own tools and persona.
- **Each account's own key** ([ADR-0049](./docs/adr/0049-each-account-runs-its-secretary-on-its-own-key.md)). `assistant-keys.ts` keeps one key file per account beside `hub.db`, never a row; the host builds each account's DeepSeek client on that account's key and model. `assistant-account.ts` checks a key against DeepSeek's balance endpoint before keeping it, reads the models it may use and records each request's tokens; `assistant-prices.ts` reads DeepSeek's price pages daily and prices each request at its hour. The key's own routes sit under `/assistant`, which the in-process calls cannot reach.
- **Commands and files** ([ADR-0038](./docs/adr/0038-the-secretary-runs-commands-and-hands-on-files.md)). A command Proposal runs once through `POST /nodes/:node/commands` (`assistant-commands.ts`); the Leader's gateway answers `exec.run` itself with `CommandRunner` (`packages/cli/src/command-runner.ts`), as it answers `logs.query`, never journaled. Files sent to the Secretary are kept on HQ (`assistant-files.ts`) until a step's Start or a follow-up's Send hands them to that task's Leader.
- **Project profiles** (`knowledge.ts`, [ADR-0033](./docs/adr/0033-a-projects-knowledge-is-written-by-its-own-agent.md)) are what it routes by. Initialize starts a task in the agent's read-only Mode (Claude `dontAsk`, Codex `read-only`) with a fixed prompt. A feed subscriber reads the completed instruction's output back from history into `project_knowledge` and marks the result read. A running entry is checked again when its Leader reconnects.
- **It pulls.** The bots and the page keep pushing what waits on the Boss; the Secretary answers when asked, from what its tools read.

### 3.1 The approval round-trip

This is the core loop and the reason the Daemon exists.

```
Claude Code            hook              Daemon                Telegram
    │                   │                   │                     │
 needs permission       │                   │                     │
    ├─ spawn ──────────►│                   │                     │
    │  (JSON on stdin)  ├─ unix socket ────►│                     │
    │  ...and WAITS     │                   ├─ sendMessage ──────►│
    │                   │◄── blocked ───────┤   + inline keyboard │
    │                   │                   │                     │
    ░░░ hours pass — intern is parked ░░░   │◄─ getUpdates ───────┤
    │                   │                   │    callback_query   │
    │                   │◄── decision ──────┤                     │
    │◄─ stdout, exit 0 ─┤                   │                     │
  tool runs             │                   │                     │
```

Three properties make it work, all verified:

1. **Hooks are plain subprocesses with no enforced timeout.** A hook slept 400 s and was never killed.
2. **The hook never talks to Telegram.** Only one process may `getUpdates` per token, so one Connector owns the poll loop: on the standalone Leader, or on HQ for bound Leaders. Hooks stay thin Daemon IPC clients.
3. **Sending and blocking happen in different processes.** That separation is the whole design.

This is precisely why `lark-coding-agent-bridge` cannot do it: it spawns one-shot `claude -p` per message with no resident Daemon, so there is nobody to park the request with — hence `bypassPermissions`.

### 3.2 Intern transports and shared policy

The Boss keeps using native `claude` and `codex` commands. Above the
transport seam, application rules use advertised controls and normalized
completion results ([ADR-0018](./docs/adr/0018-session-policy-independent-of-origin.md)).
Registration is quiet for both origins and so is an instruction starting, and
Done, Failed and Halted have the same meaning on HQ, in IM and in recorded
history. A state-only settlement does not repeat the result. Unknown metrics
remain null; queued instructions and pending Approvals keep an intern working
or awaiting your call.

The matrix describes current transport capabilities, not different product
policies. Who runs an intern's next instruction is reported separately from where
it started (`execution`, [ADR-0025](./docs/adr/0025-terminal-sessions-continue-through-one-writer.md)).
Input to a Claude Code still running in a terminal, and halting one, remain
unavailable.

| | Daemon-origin | Terminal-origin |
|---|---|---|
| Notify when **standing by** | ✅ | ✅ `Stop` hook |
| Know it is **working** again | ✅ | ✅ `UserPromptSubmit` hook (Claude Code; Codex from 0.166.0) |
| Know it is **gone** without saying so | ✅ the process is ours | ✅ Claude Code: its agent's pid and start time; ❌ Codex, whose hooks run in an app server that outlives it ([research §9](./docs/research/claude-code-control-surfaces.md#9-a-terminal-sessions-turns-and-its-end-)) |
| Forward **Approval**, decide remotely | ✅ | ✅ `PermissionRequest` hook |
| Send a new instruction from HQ | ✅ advertised prompt control | Codex through its shared server, terminal open or not; Claude once its terminal process has gone, resumed by the Desk after a register check; ❌ a Claude Code still running directly in a terminal ([ADR-0025](./docs/adr/0025-terminal-sessions-continue-through-one-writer.md)) |
| Create the intern remotely | ✅ (Claude Code or Codex) | n/a |
| Open recorded history | ✅ | ✅ recorded replies, outcomes and Approvals; no prompt injection |
| Halt the instruction, keep the intern | ✅ `/stop`, a draft's Stop | Codex through its native connection; unavailable for Claude terminal interns |
| Let the selected intern go | ✅ | Codex closes and archives its native thread; Claude's dedicated process is verified before signalling ([ADR-0016](./docs/adr/0016-terminal-session-lifecycle-controls.md)) |
| Stream the instruction's prose | ✅ `turn.delta` | ❌ no stream of ours |
| Forward an MCP **form** | ✅ always | opt-in: `observe --forms` ([§4b](./docs/research/claude-code-control-surfaces.md#4b-elicitation--forms-from-mcp-servers-)) |

A remote decision **wins a race against the local human**: in a real terminal the local prompt is drawn *while* the hook is parked, and answering from the phone dismissed it within ~3 s with no keystroke sent. Whoever answers first wins, in either direction — and if Boss Agent dies, the prompt is simply left with the human. Observed, not inferred; pinned by `packages/cli/src/tty.test.ts`.

### 3.3 Intern lifecycle

Two counters, not one:

- **Warm** — resident, idle, evictable. Capped by `maxWarmSessions` (default **3**), LRU eviction at 30 min idle. Evicted interns go Cold and resume at ~6 s. An intern still starting for an instruction is not idle, and is never evicted.
- **Awaiting your call** (parked) — blocked on the Boss. **Uncapped, never evicted.** An intern mid-instruction cannot be resumed into a half-executed tool call, and overnight Approvals must not starve the morning. "Uncapped" is about `maxWarmSessions`, not time: Boss Agent sets no deadline, but Claude Code cancels a parked hook at **~600 s** — in a terminal as well as headlessly — so no Approval survives the night ([ADR-0004](./docs/adr/0004-approvals-park-indefinitely.md)). A native prompt may survive that cancellation. The Boss's own terminal exposes it; an owned PTY's current chat surface does not expose its screen, so it must not promise that the dialog is remotely answerable.

What an intern is doing is one derived **status** (`describeSession()`): its
`state`, `parked` (awaiting your call) whenever an Approval is pending or HQ
reports an unread completed result; a `detail` saying why an intern standing by
or off duty stopped (`failed`, `interrupted`, `crashed`, `killed`, `ended`,
`vanished`); what it is `waiting_on`; and `stale` while its Leader is away. HQ
keeps `runtime_state` separate from attention: a completed unread result does not
keep an agent busy or prevent idle release. Its `unread_result` identifies the
Leader's event-log record, shared by live completion events and inventory. A
foreground conversation view acknowledges only the result it loaded, through an
explicit API call. Receipts persist in HQ's database per owner, Leader, intern and
result and broadcast to the owner's other pages. Approvals still need an explicit
answer. Local Leader status remains runtime-only. A crash leaves a task standing
by and continuable; only letting it go, a terminal's own end, or a terminal agent
losing contact makes it `exited`, off duty.

A Daemon-origin task reads `working` or `parked` only while something is in flight for it. `working` includes preparing a prompt and starting its agent; delivery and acceptance are tracked separately in the execution journal. A Halt that lands before its agent has been given the prompt ends that instruction as interrupted, and the agent being started for it is stopped. A task created without a prompt is `settled` from the start. A conversation is resumed only once an instruction reached it. Each tick, the sweep settles a quiet task that still reads as busy with nothing in flight, and starts a saved prompt nothing is starting. It logs a warning when it does, because each case means another path missed it.

A terminal intern's state comes from its hooks: at rest from `SessionStart` until a `UserPromptSubmit`, working until its `Stop`, or its `StopFailure` when the instruction ended in an error. An instruction the Boss stops with Esc runs no hook at all, so a Claude Code terminal that has been working and quiet for 20 s has its transcript read for Claude Code's interrupt mark, and is settled as interrupted when it ends in one. For a Claude Code terminal, the Daemon also learns the agent's process from the first hook that speaks for it (the hook's grandparent, past the `sh -c` Claude Code runs it through) and checks it on every sweep and at start-up, by pid and start time, with nothing but `kill(pid, 0)`. An intern whose agent is gone is retired as `vanished`, unless it is parked: its hook's socket says when that one is gone (ADR-0004).

When a Leader's gateway restarts, its Desk, the independent execution Runtime,
retains owned children, PTYs, hooks and requests. The gateway reattaches over a
local ControlLink. Losing the Desk or the host recovers only journaled unfinished
managed work, using the original native conversation and saved settings.
Uncertain delivery/writes pause for confirmation.
[ADR-0021](./docs/adr/0021-independent-execution-runtime.md) supersedes ADR-0019's
normal Leader-shutdown policy.

---

## 4. Critical implementation details

These are non-obvious, verified, and each one is a bug if forgotten.

### 4.1 Making `PermissionRequest` fire at all

The default Claude task now runs interactively, without permission-prompt
suppression. A private hook connection for each intern feeds the adapter's normal
request/answer port. Existing global Boss Agent hooks for the same intern use that
connection too and are deduplicated. Input and output use lifecycle,
MessageDisplay and tool hooks; see ADR-0019.

An owned PTY does not treat its Stop callback as final: a hook of the Boss's own
can request more work. It reads the native aggregate Stop outcome from bounded
new transcript bytes before completing the instruction. Feedback retains the
same instruction; unfamiliar outcomes stop the process with a diagnostic after a
bounded wait. The aggregate and the input driver were checked against 2.1.316
with a local fake model. Actual provider, phone and long-park acceptance remain
gated.

The following historical measurement applies to the older bare structured
transport, where `--permission-prompts none` enabled permission hooks. Measured
on Claude Code 2.1.283 with no permission rules at all:
- with no mode, or in `manual`, both a Write and a Bash call reached the hook;
- in `acceptEdits` only the Bash call did;
- in `auto` neither did.

So Daemon-spawned interns carry hooks and no permission rules. Which requests
stop for the Boss is up to the effective native mode. Managed Claude uses the
Auto policy the Boss chose, with `acceptEdits` only for a model explicitly
reported incompatible; other interns retain their existing mode/default rules
([ADR-0011](./docs/adr/0011-boss-agent-makes-no-decisions.md),
[ADR-0022](./docs/adr/0022-managed-claude-defaults-to-auto.md)).

An earlier version of this section said the hook stayed silent unless something *asked*. Boss Agent used to inject its own ask-list because of that. The measurement above no longer shows it.

### 4.2 The response schema is not `PreToolUse`'s

```json
{"hookSpecificOutput":{"hookEventName":"PermissionRequest",
  "decision":{"behavior":"allow"}}}

{"hookSpecificOutput":{"hookEventName":"PermissionRequest",
  "decision":{"behavior":"deny","message":"..."}}}
```

`allow` also accepts `updatedInput` and `updatedPermissions`; `deny` also accepts `interrupt`. Using `PreToolUse`'s `permissionDecision` shape fails schema validation and silently degrades to deny.

**`exit 2` is not a blocking deny here**, unlike `PreToolUse`, and stderr is discarded rather than shown to the model. Reasons must travel in `decision.message`.

### 4.3 No `tool_use_id` on `PermissionRequest`

`PreToolUse` carries one and fires ~200 ms earlier; `PermissionRequest` does not. Correlate on `session_id` + `prompt_id` + tool input, or capture the id from the preceding `PreToolUse`.

### 4.4 The 150-second cliff

Telegram buttons never expire — a press two weeks later still fires. But the resulting `callback_query` carries a hard **150-second TTL** in Telegram's queue (plain messages get 86400). If the Daemon is not polling at the moment of the press, **the press is lost forever and silently**: the Boss sees a spinner, then nothing.

Mitigations, all mandatory:
- `/approve <id>` and `/deny <id>` text fallbacks on every Approval.
- Call `answerCallbackQuery` **first**, before any real work — the window to answer is ~10 s.
- Fast Daemon reconnect.

### 4.5 Orphan cleanup

- **Daemon dies** → hook's socket read returns EOF → exit 0 with empty stdout → clean abstain. What the abstain then costs depends on where the intern came from, and both halves are observed: **headless, a hard deny** (there is no approval surface to fall back to); **in a terminal, the local prompt is still on screen and the human answers it.** Never silent execution.
- **Agent SIGKILLed** → verified: the hook tree is **orphaned to PID 1 and runs to completion**. SIGTERM reaps it; SIGKILL does not. The hook must poll for its parent's disappearance and exit.

### 4.6 Self-audit

A dying `PermissionRequest` hook leaves **no trace** in Claude Code's transcript — no exit code, no stderr, no record it ran. `--debug hooks` cannot distinguish a crash from a successful non-JSON response. The Daemon must write its own audit record from inside the hook.

### 4.7 Approval card rendering

`tool_input` does not fit on a phone. Per-tool summarisers, with an **Expand** button that sends the full payload via `sendDocument`:

| Tool | Summary |
|---|---|
| `Bash` | the command line |
| `Write` / `Edit` | path + line delta + first N diff lines |
| `Read` | path |
| MCP | `server::tool` + key args |

The summaries' words come from the Boss's catalog ([ADR-0009](./docs/adr/0009-one-catalog-per-language.md)), but what they show does not change with it. Paths, commands and arguments appear as the agent wrote them, escaped for the platform, in every language.

No LLM-generated summaries: they add latency and a second API dependency to the most latency-sensitive path, and a security surface that can lie about what you are approving is worse than none.

Three buttons, not two — **Approve once / Approve for this intern / Reject**. `PermissionRequest` supplies `permission_suggestions` and accepts `updatedPermissions`, so this is free. Binary approval trains people to spam Approve.

### 4.8 Hook installation

**Daemon-origin interns: inline settings and private runtime sockets.** Hooks
are passed via `--settings '<json>'`; no user or project settings file is changed.
Each owned Claude PTY has a private socket directory beside the Leader's socket,
removed on normal shutdown. Matching Boss Agent hooks take its intern id and
socket from the child's environment. Permission decisions still pass through the
shared registry, and a hand-back supplies no allow or deny.

**Terminal observation is a separate, explicit opt-in command** (`boss observe --install-hooks`):

1. Target project `.claude/settings.local.json`; `~/.claude/settings.json` only on `--global`. Honour `CLAUDE_CONFIG_DIR`. Never probe-and-guess a directory.
2. **Parse failure or non-object root → abort, write nothing.** This is the single highest-impact bug in this category: `ai-cli-complete-notify` swallows the parse error, returns `{}`, and overwrites the user's entire settings file — auth token, plugins, MCP config, everything. `Claude-Code-Remote`'s `installer.js` does the same.
3. **Unconditional timestamped backup** before any write; keep the last 3.
4. Ownership via a literal path-independent sentinel: `--owner=boss`. Not path substrings (breaks on repackaging), not exact-command match (breaks on any path change), not a fake `matcher` value (collides with real matcher semantics).
5. **Remove-then-append across all event keys**, preserving siblings, pruning empty blocks. Idempotent for free; self-heals stale paths.
6. No-op short-circuit: if the result deep-equals the original, do not rewrite — preserves the user's formatting.
7. Atomic: write tmp in the same directory → fsync → rename. Preserve file mode.
8. Advisory lock for the read-modify-write window. **No surveyed project does this, and Claude Code writes this file too.**
9. Uninstall uses the same machinery, filter-only, pruning upward. Every type guard defaults to *keeping* unrecognised data.

---

### 4.9 Agent prose rendering

The agent answers in Markdown, and the Boss reads it as formatted text, not as asterisks and pipes. That covers `turn.output`, a `turn.completed` result, a `session.settled` summary, and the prose in pending plan, question, form and approval cards. `@boss/connector-common` parses the Markdown agents write into blocks (headings, paragraphs, lists, quotes, fenced code, tables, rules) and inline runs (emphasis, strikethrough, code, links). An explicit `markdown` rendering block marks tool descriptions, independently of literal `text` readouts and `code`. Each Connector writes that model in its platform's markup:

| Platform | Written as | What it lacks, and what stands in |
|---|---|---|
| Feishu | a card in JSON 2.0, whose `markdown` element has headings, tables and quotes (Feishu 7.20+) | at most four tables per element, so a fifth starts a new element |
| Telegram | HTML parse mode; a streamed draft is drawn the same way | headings become bold lines, a table is read row by row, code and links stay out of other entities |
| DingTalk | its markdown | a table is read row by row |

Feishu pending cards combine JSON 2.0 Markdown with callback buttons in column rows. Callback values retain the original request or plan version and choice. Stored cards retain their schema for redraws and outcome PATCHes; old JSON 1.0 records and plan message ids remain readable. An initial format refusal falls back to a JSON 1.0 card with the same controls. Notices and pickers keep their existing format.

The model is written out, never passed through, so only what the Connector chose reaches the platform. Text is escaped like any other outside value, so an agent cannot write a Feishu `<at id=all>` or a raw HTML tag. Only a web address becomes a link; a file path shows as its label. Should the platform refuse the formatted message, the same words go again in the escaped form, so a rendering mistake costs the formatting and never the answer.

Only an Approval's explanatory prose (Bash and Task descriptions) is read as Markdown. Its command, paths, patterns, diffs, contents and full parameter payload remain literal (§4.7). Question and form bodies and option descriptions are prose; option labels and submitted values stay unchanged. The web page uses its existing DOM renderer for these same fields, with option descriptions outside clickable selection labels. Plan cards still use the 500-character preview and existing full-plan delivery.

## 5. Security model

One Boss per Leader, no ACLs, no multi-tenancy. The schema leaves room for a `user_id` column; no authorisation logic ships.

- **Boss Agent makes no decisions.** Every allow, deny, answer, and choice of what needs asking belongs to the agent (its mode and its own settings) or to the Boss (a live answer, a Mode picked for a task, or a limit they configured). Boss Agent relays. Where it cannot relay, it hands the request back to the agent unanswered: the hook abstains, and Codex gets an error. It never denies "to be safe", never turns an allow-for-session the agent did not offer into an allow-once, and injects no permission rules ([ADR-0011](./docs/adr/0011-boss-agent-makes-no-decisions.md)).
- **Identity is pinned on a stable, non-reassignable id, per platform.** Telegram's numeric `from.id` (int64), Feishu's per-app `open_id` (`ou_…`), DingTalk's organisation `senderStaffId`. Usernames, nicknames and mobile numbers are optional and freely reassignable — never authorise on them. Check the *presser's* id on a button, not the chat or the original message author (on DingTalk a button press is itself an inbound message, so the same check covers it). Bootstrap by having the Boss message the bot once inside a short window, capture the id, persist it, refuse everything else.
- **A task's Mode is native; managed Claude has a default the Boss chose.**
  `lark-coding-agent-bridge` ships `bypassPermissions` because one-shot
  `claude -p` structurally cannot surface an Approval. Boss Agent can surface one.
  - A task runs in the Mode the Boss picked from the agent's own list: Claude Code's `--permission-mode`, or one of Codex's `/approvals` presets.
  - Managed Claude omits Manual and defaults to Auto; a selected model explicitly
    lacking Auto support uses `acceptEdits`. Leaving Plan applies the same rule.
  - Codex and Terminal-origin Claude keep their native/default behavior.
  - Whatever the Mode, the hook stays installed. Anything the agent would ask a human, including its own questions, still reaches the Boss.
- **A crashed Daemon cannot cause unattended tool execution.** See [ADR-0004](./docs/adr/0004-approvals-park-indefinitely.md) for why, and why the reason is not "fail closed".
- **HQ is as trusted as an IM credential, and more.** A User's sign-in can approve anything on that User's Leaders, and the Admin's can reset any User's password ([ADR-0012](./docs/adr/0012-users-own-nodes.md)). It also opens a Terminal on each of them, as the Leader's own account, unless that Leader's config sets `shells: false` ([ADR-0024](./docs/adr/0024-shells-on-the-hub-page.md)). That widens nothing: a Task in `bypassPermissions` or Codex's `full-access` already runs whatever it is asked to.
  - **Terminals.** Only a User reaches them, on their own Leaders; the Admin and the IM bots never do, and the Secretary only lists them and, on a Proposal the User confirms, opens or closes one. Keystrokes and output are never queued for an absent Leader, replayed, saved or logged, so a keystroke cannot arrive late, as an "allow" must not. A Terminal connection is closed when its sign-in ends, the Leader is no longer the User's, or the Leader goes away.
  - **Accounts.** Passwords are hashed with scrypt, salted, and never logged or returned. A wrong password, an unknown username and a disabled User answer alike. Five failures per username or twenty per address in 15 minutes are refused with 429; behind a proxy, `X-Forwarded-For` is believed only from loopback.
  - **Isolation.** Each User sees and steers only their own Leaders. A route naming another User's Leader answers exactly as for one that does not exist, and the stream, the event feed and push carry only the User's own Leaders' frames. The Admin sees Leader names and online state, never interns, prompts or Approvals.
  - **Tokens.** Badges live in mode-`0600` files on their Leaders. Badges and sign-in tokens are stored only as SHA-256 hashes. A sign-in lasts 30 days and ends early on sign-out, a password change, a reset or the User being disabled. An open stream or Terminal connection is closed at once on a sign-out, a password change, a reset or a disable, and within 30 s on an expiry. Sign-in tokens (`bau_`) and badges (`bal_`) carry distinct prefixes. The two kinds are never accepted in each other's place, and they are compared in constant time.
  - **TLS.** A non-loopback `listen` without TLS is refused unless the config sets `insecure: true`, for a TLS proxy or a private network such as Tailscale. In the same way, `HubClient` refuses `ws://` to a non-loopback host unless `allowInsecure` is set.
  - **Stream authentication.** The stream authenticates in its first frame, so the token never appears in a URL or a proxy log. It also rejects a foreign `Origin`, because browsers apply no CORS to WebSockets.
  - **The page renders attacker-influenced text.** Tool inputs and agent prose come from whatever the agent read. The page therefore has no inline script or style, and HQ sends a strict CSP (`default-src 'none'; script-src 'self'; …`), `nosniff`, `frame-ancestors 'none'` and `no-referrer`. Markdown creates only allowed DOM elements and safe link attributes; raw HTML and commands stay text. Tests forbid HTML string parsing and exercise hostile Markdown. HQ serves only explicitly allowlisted files, including the Markdown lexer from its installed dependency.
  - **Push.** Push payloads never carry `tool_input`, because an APNs or FCM sender would put them on Apple's or Google's servers. The Android app's own connection (`GET /api/v1/push`) takes a sign-in token in its `Authorization` header, never in its URL, and ends with the sign-in like the stream does.
  - **Deployment.** Only the Admin can update HQ from its page, since the restart interrupts every User. The request names nothing but a commit, which must be the target of a fresh check and still on `origin/main`: no repository, branch or command crosses the API. HQ runs fixed steps in a service-manager job of its own, passing it only an allowlist of its environment, and answers with catalog keys, never command output.
- Every IM credential — Telegram bot token, Feishu app secret, DingTalk client secret — lives in a mode-`0600` file (or in `BOSS_FEISHU_APP_SECRET` / `BOSS_DINGTALK_CLIENT_SECRET`), is never logged, and is scrubbed from error paths. `doctor` checks the file mode for all three.

---

## 6. Deferred, with reasons

| Deferred | Until | Why not now |
|---|---|---|
| ~~HQ~~ | **done (v3)** | One process manages every Leader, through a Client API and a web page ([ADR-0008](./docs/adr/0008-hub-is-an-upstream.md), [docs/hub-api.md](./docs/hub-api.md)). The Daemon did not change. |
| ~~IM fan-out on HQ~~ | **done** | The same Connectors run over a User-scoped fleet Control link; bound Leaders use only their HQ ([ADR-0015](./docs/adr/0015-hub-owns-messaging-for-bound-nodes.md)). |
| ~~Multiple interns per Leader~~ | **done** | Any number of tasks run at once, each answered on its own cards ([ADR-0005](./docs/adr/0005-tasks-not-conversations.md)). |
| ~~Telegram forum topics~~ | **superseded** | They solved an addressing problem ADR-0005 removed: nothing is ever typed *to* an intern. |
| ~~`sendMessageDraft` streaming + `can_stop` interrupt~~ | **done** | An instruction is a live draft with a Stop button in a private chat. The owned Claude PTY sends Esc and requires interruption evidence before settling; Codex uses its app-server control. Feishu and DingTalk get `/stop` but no streaming yet. |
| ~~Codex~~ | **done** | Daemon-origin through `codex app-server`, whose approvals arrive in-band ([ADR-0007](./docs/adr/0007-codex-via-app-server.md)); Terminal-origin through the same hook as Claude Code. |
| Streaming on Feishu and DingTalk | later | Feishu can patch a card in place and could stream into one; DingTalk cannot edit a message at all. Neither blocks anything: `/stop` works on both. |
| ~~Feishu / DingTalk Connectors~~ | **done** | One connection per credential, on a standalone Leader or on HQ for its User's fleet ([ADR-0006](./docs/adr/0006-feishu-and-dingtalk-on-a-single-node.md), [ADR-0015](./docs/adr/0015-hub-owns-messaging-for-bound-nodes.md)). |
| ~~Asking the fleet in words~~ | **done** | The Secretary: a loop in HQ that reads the User's fleet and makes Proposals, whose tasks start only on the Boss's Start, and decides nothing ([ADR-0032](./docs/adr/0032-the-assistant-runs-in-the-hub.md)). |
| Phone apps | Android and its push **done**; iOS next | The Android app shows HQ's own page for one HQ address ([ADR-0028](./docs/adr/0028-the-android-app-shows-the-hub-page.md)), and gets its pushes over a connection it holds to HQ ([ADR-0046](./docs/adr/0046-the-android-app-holds-its-own-connection-for-push.md)). Its page, like any left open, moves to the one HQ serves now by itself ([ADR-0047](./docs/adr/0047-an-open-page-follows-the-files-hq-serves.md)). The push-Device registry ships, but no app registers with it and there is no real APNs/FCM `PushSender`. [docs/hub-api.md](./docs/hub-api.md) is the contract for any native screens. |
| Local or web terminal attach to a Daemon-origin intern | `boss logs` **done**; full attach deferred | ADR-0019 introduces an owned PTY, but its screen and keyboard are not exposed. Full attach still needs input coordination with the chat, which Terminals do not have to solve: a Terminal has no other writer ([ADR-0024](./docs/adr/0024-shells-on-the-hub-page.md)). `boss logs -f` reads the EventLog. |
| ~~A web terminal on each Leader~~ | **done** | Terminals: a login shell per Terminal in the Leader's terminal host, relayed by HQ without being recorded, and drawn by xterm.js in a frame document of its own ([ADR-0024](./docs/adr/0024-shells-on-the-hub-page.md)). |
| ~~Clarification handling (distinct from Approval)~~ | **done** | Claude's own questions arrive as a `PermissionRequest` for `AskUserQuestion`, carrying questions and options, and are answered by a deny whose message reaches the model ([research §4a](./docs/research/claude-code-control-surfaces.md#4a-clarifications--the-agents-own-questions-)). Native terminals and owned PTY tasks can expose this hook; `Elicitation` is MCP-only. |
| ~~MCP `Elicitation` forwarding~~ | **done** | Measured with a fixture MCP server that elicits (`packages/cli/src/eliciting-mcp.ts`): the hook fires headless and its answer reaches the server verbatim. In a terminal it blocks the form rather than racing it, so it is forwarded there only on request ([research §4b](./docs/research/claude-code-control-surfaces.md#4b-elicitation--forms-from-mcp-servers-)). |


## The Desk

A Leader's service is a gateway; its Desk, an independent execution Runtime
(`runtime` in the code), owns the Daemon core and its agent processes. Local
ControlLink attachments carry existing commands and events over a private socket.
Interns, approvals and plans remain the Desk's; standalone Connector KV state
keeps its existing namespace. See ADR-0021 for the process contract, durable
command/message journal, event receipts, recovery boundaries and release pinning.
SETUP.md documents adoption and maintenance.

## Service logs

The EventLog records what interns did. What the services themselves did — the
Leader's gateway, the Desk and HQ — goes through one `Logger`
(`packages/protocol/src/logging.ts`), which writes to stderr for the service
manager at the configured `logLevel` and hands every line, `debug` included, to
the service log (`packages/protocol/src/service-log.ts`).

- **Two tiers, two budgets.** `info`, `warn` and `error` go to one bounded file
  per service and `debug` to another, so debug is always on disk without ever
  rotating the info history away. A problem is diagnosed from what was already
  recorded, not by restarting a service at a higher level and waiting for it to
  happen again.
- **Appended synchronously.** The line a process wrote just before it died is
  the one that explains the death; an uncaught exception is recorded on its way
  out.
- **Read where the files are.** `boss service-logs` reads them directly, with
  every service stopped. HQ reads a Leader's over the existing Leader link
  (`logs.query`), and the gateway answers from disk itself instead of passing
  the question to the Desk, so the Desk's log stays readable while the Desk is
  what is broken. A Leader's log is its owner's and HQ's own is the Admin's, the
  same split as their metrics. Answers are ephemeral, as file reads are.
- **Not a secret store.** Nothing may log a credential (§5). The log redacts the
  token shapes Boss Agent mints anyway, because these files can be read remotely.
