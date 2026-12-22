# Boss Agent — Roadmap

Living status document. Update the checkboxes as work lands; keep the "Open risks" table honest.

**Legend:** `[ ]` not started · `[~]` in progress · `[x]` done · `[!]` blocked

**Where v2 stands:** built and verified against the real binaries — [Phase 11](#phase-11--v2) below — with one check left that only the Operator can do: pressing the new buttons on a real phone. Everything the Post-MVP v2 line named has shipped or been superseded, each measured against the real binary before it was built: `boss logs`, streaming with a Stop button, MCP forms, and Codex tasks started from the phone. The two Managed Bots items remain blocked on a human with a Telegram account, and a terminal Codex session still cannot report a finished Turn, because Codex has no event for it.

**Where the MVP stands:** Phases 1–8 are implemented and tested, including the approval round-trip end to end against the real Claude Code binary and, now, in a real interactive terminal. **Phase 8 reshaped the product**: the chat box is a feed of every agent session on the machine, typing starts a task, and the agent's own questions are forwarded and answerable ([ADR-0005](./docs/adr/0005-tasks-not-conversations.md)). **The security property is observed** — killing the Daemon under a parked hook leaves the on-screen prompt with the human rather than answering for them, and so does the agent's own cancellation at ten minutes. **Two Phase 0 items remain open, both Managed Bots provisioning**, and neither can be closed from this machine: they need a real Telegram account, a real `@BotFather`, and a human tapping a `t.me` link. Neither blocks the MVP, which creates its one bot by hand. They are listed first because that is where they belong, not at the end where they would look decorative.

---

## Phase 0 — De-risk before writing code

- [!] **Measure the Managed Bots cap.** Create bots via the Managed Bots flow and determine whether they count against the 20-per-account / 40-with-Premium BotFather limit. The cap is community-reported, not official, and the interaction is still undocumented as of Bot API 10.0 — the reference documents `managed_bot`, `can_manage_bots` and the managed-bot access-settings methods, and says nothing about limits. **If managed bots are capped, the fleet ceiling is ~20 machines and the Hub becomes urgent rather than eventual.** ~1 hour. *Blocked on the Operator: needs a real Telegram account and `@BotFather`; there is no API path to it. Does not block the MVP — one bot per Node is created by hand today, and Managed Bots is a provisioning convenience for a fleet.*
- [!] Verify the Managed Bots provisioning round-trip end to end: `t.me/newbot/...` link → `managed_bot` update → `getManagedBotToken`. Confirm what must be polling to catch the update, and for how long. *Blocked on the same thing, plus a human to tap the link.*
- [x] **Confirmed `PermissionRequest` hook behaviour in a real interactive TTY** with a genuine approval surface, through Boss Agent's own hook and Daemon. The local prompt is drawn *while* the hook is parked, so the phone and the keyboard race and the first answer wins: a remote decision dismissed the prompt in ~2–3 s with no keystroke, in both directions. **And the security property holds — with the Daemon killed under a parked hook, or the hook itself SIGKILLed, the prompt stayed on screen and the human's keypress decided it. Nothing ran unattended.** **The agent's own ten-minute cancellation behaves the same way** — measured at 598.6 s in a terminal, with the prompt still on screen afterwards and a keypress still deciding it, which is the case that needs nobody to do anything at all. Pinned by `packages/cli/src/tty.test.ts` (`BOSS_TTY=1`, and `BOSS_TTY_PARK=1` for the eleven-minute one), because none of it is a public contract. Findings in [docs/research/](./docs/research/claude-code-control-surfaces.md#4-hook-death-semantics---the-security-property).
- [x] `git init`, license choice (MIT), and confirm the project name.

## Phase 1 — Skeleton and seams

- [x] pnpm workspace: `protocol`, `daemon`, `connector-telegram`, `connector-feishu`, `connector-dingtalk`, `agent-claude`, `hook`, `cli`.
- [x] **`protocol`** — Control Protocol types. `session.created`, `turn.started`, `turn.completed`, `session.settled`, `approval.requested`, `approval.decided`, `prompt.submit`, `session.create`, plus `turn.output`, `turn.activity`, `session.exited`, `approval.reminder`, `approval.cancel`, `inventory.query`/`.result`, `projects.query`/`.result`, `notice`. Every session-scoped message carries a `session_id` — including `session.create`, whose id the *caller* allocates.
- [x] CI check enforcing the [ADR-0001](./docs/adr/0001-control-protocol-connector-seam.md) invariant: `scripts/check-seam.sh`, run before the build. It caught a real leak in test fixtures, which were changed rather than the check being relaxed.
- [x] **`daemon`** — process skeleton, config loading, SQLite EventLog, Unix socket server. The socket probes for a live peer before clearing a stale file, so two Daemons cannot share a Node.
- [x] Config file schema: `maxWarmSessions` (default 3), idle timeout (default 30 min), reminder schedule, hard cap (default off), Projects. The upstream section is passed through **uninspected** — the Daemon cannot read it, which is what stops the config loader breaking ADR-0001.
- [x] systemd user unit + launchd plist, generated by `boss service`. `loginctl enable-linger` is in the printed instructions and the README.

## Phase 2 — Agent Adapter

- [x] Spawn and hold a warm `claude -p --input-format stream-json --output-format stream-json` child; multi-Turn on one pipe.
- [x] Parse the stream envelope: `system/init` → session id, `assistant` → text and tool calls, `result` → Turn boundary. Unknown event types are ignored by design.
- [x] Normalise into Session events. No Claude-isms above this layer; the port lives in `protocol/agent.ts`.
- [x] Warm pool: cap, LRU eviction at idle timeout, `--resume` on cold restart.
- [x] **Parked Sessions exempt from the cap and from eviction** ([ADR-0004](./docs/adr/0004-approvals-park-indefinitely.md)).
- [x] Inline `--settings` generation, including `"permissions": {"ask": [...]}` — without it `PermissionRequest` never fires (ARCHITECTURE §4.1). `boss doctor` fails on an empty ask-list. *Superseded by [ADR-0011](./docs/adr/0011-boss-agent-makes-no-decisions.md): measured on 2.1.283, the hook fires with no rules at all, and the ask-list is gone.*
- [x] Daemon restart: kill children, lazily resume. Turns are serialised so a queued prompt cannot overtake one in flight, and a Turn whose process dies under it is closed out rather than left `working` forever.

## Phase 3 — The approval round-trip

**Proven end to end.** `packages/cli/src/roundtrip.test.ts` drives a real hook process against a real Daemon; `smoke.test.ts` drives the real Claude Code binary through the whole loop; `tty.test.ts` does it in a real terminal, where the local human is a second answerer; `hook-park.test.ts` holds an Approval nobody answers, to measure how long the platform allows. And on 2026-09-27 the whole path ran against a real bot and a real phone: card delivered, button pressed, `decided_by` checked against the pinned Operator id, command executed.

That last run is also the argument for not trusting a green suite too far. Every automated test above passed while **no Approval card could be delivered at all** — the card's HTML left a `<code>` unclosed, Telegram rejected it with a 400, and the test asserted the broken output verbatim.

- [x] **`hook`** binary: read JSON stdin → connect Unix socket → block → emit decision → exit 0. Resolves stdin as soon as the payload parses, so a caller that holds the pipe open cannot stall a decision.
- [x] Correct response schema — `decision.behavior`, **not** `PreToolUse`'s `permissionDecision` (ARCHITECTURE §4.2). Asserted byte-for-byte in a test.
- [x] Orphan self-termination: socket EOF → clean abstain; ancestor watch → exit (ARCHITECTURE §4.5). The watch captures a two-deep chain, because a hook run through a shell has a parent that outlives the agent.
- [x] Self-audit record written from inside the hook, to a local file *and* to the Daemon — nothing about it reaches the transcript (ARCHITECTURE §4.6).
- [x] Daemon: park the request, hold the hook's socket, resolve on decision. A closed socket retires the Approval as `abandoned` rather than leaving a dead button.
- [x] Correlate Approvals without `tool_use_id` (ARCHITECTURE §4.3): the adapter remembers recent tool calls, keyed order-independently.
- [x] Indefinite park + re-notification heartbeat, one per step, not repeating: 1 h / 6 h / 24 h when nothing caps the park, and derived from the agent's own cap when something does, because three heartbeats that all fire after the Approval has died are worth none ([ADR-0004](./docs/adr/0004-approvals-park-indefinitely.md)).
- [x] `/pending` inventory and explicit cancel.

## Phase 4 — Telegram Connector

- [x] `getUpdates` long-poll loop, 409 handling (loud — it means a second consumer), `retry_after` backoff, offset persistence, acknowledge-after-handling. Reconnect backoff is capped at 5 s because of the 150 s cliff.
- [x] Operator allowlist on numeric `from.id`; `callback_query.from.id` checked on presses (ARCHITECTURE §5). A stranger gets no reply at all.
- [x] Approval card: per-tool summarisers + Expand → `sendDocument`.
- [x] Three buttons: Allow once / Allow for session / Deny. `allow_session` passes the agent's own suggestions back. *Since [ADR-0011](./docs/adr/0011-boss-agent-makes-no-decisions.md) it is offered only where the agent offered a session scope, rather than degrading to a one-shot allow.*
- [x] `answerCallbackQuery` **first**, then work. Then `editMessageText` to record the outcome and strip the buttons. Cards left over from a previous run are retired at start-up.
- [x] **`/approve <id>` and `/deny <id>` text fallbacks** — mandatory, not optional (ARCHITECTURE §4.4).
- [x] Settled notification — once per Turn for Daemon-origin Sessions, via the `Stop` hook for Terminal-origin ones, never twice.
- [x] `sendChatAction("typing")` for liveness, refreshed for the length of a Turn.
- [x] 4096-char chunking on *rendered* length, never splitting inside a `<pre>` block; `sendDocument` for anything long. Per-chat send pacing at 1 msg/sec, ordered.
- [x] Control Protocol events are rendered **serially**. Found during testing: concurrent rendering let an instantly-abandoned Approval be retired before its own card had finished sending.

## Phase 5 — Session and Project management from Telegram

- [x] `/projects`, `/new <project>`, `/say <text>`, `/status`, `/kill`, plus `/pending`, `/cancel`, `/whoami`, and bare text as a Turn.
- [x] Project registry: Node + working directory + agent defaults. Terminal-origin Sessions are attributed to a Project by longest-matching cwd.
- [x] ~~One *active* Session per Node for un-addressed input (the MVP constraint).~~ **Superseded by Phase 8.** There is no active Session and no un-addressed input: typing starts a task, and every task is answered on its own cards ([ADR-0005](./docs/adr/0005-tasks-not-conversations.md)).

## Phase 6 — Terminal-origin observation

- [x] `boss observe --install-hooks` with the full safe-install algorithm (ARCHITECTURE §4.8). **Tested against a malformed settings file and against an existing `Stop` hook**, plus a non-object root, unrecognised shapes, backup pruning, mode preservation, and the no-op short-circuit.
- [x] Clean uninstall: filter-only, prunes upward, every type guard defaults to keeping unrecognised data.
- [x] `Stop` hook → Settled notification; `PermissionRequest` hook → remote Approval.
- [x] **Verified the remote decision still wins the race against the local TUI prompt in a real terminal** — same experiment as the third Phase 0 item, and the same test. A deny at +8 s and an allow at +6 s each dismissed the on-screen prompt within ~3 s with no keystroke sent, and the tool ran or did not run accordingly. The `Stop` hook fired once per Turn in the same terminal, including the Turn that ended in a deny.

## Phase 7 — MVP hardening

- [x] Reconnect speed (directly determines how often the 150 s cliff bites).
- [x] Structured logging, `boss status` (works with the Daemon stopped), `boss doctor`.
- [x] Secret handling: token read from a file, mode checked and warned on, never logged, scrubbed from error paths.
- [x] Install docs — five commands, in the README.

## Phase 8 — The machine-wide task feed

Driven by the Operator's actual brief: *"port Code Island into the chat box, and add a New Conversation function."* [ADR-0005](./docs/adr/0005-tasks-not-conversations.md) records what that changed and why.

- [x] **`SessionStart` / `SessionEnd` hooks**, so a terminal Session is known from when it starts rather than from its first Approval (it announced itself in the chat until [ADR-0005](./docs/adr/0005-tasks-not-conversations.md) was amended), and stops appearing in `/status` once its terminal is closed. Verified against the real binary: all three lifecycle events fire in order, `source: "startup"` and `reason: "other"`, same agent session id throughout.
- [x] **Machine-wide install by default.** `observe --install-hooks` writes to `~/.claude/settings.json`; `--project` narrows it. A Session in an unregistered directory is attributed by folder name rather than dropped. `doctor` warns when nothing is installed anywhere, because the symptom of missing coverage is silence.
- [x] **Typing starts a task.** `/say`, bare-text-as-a-Turn and `activeSessionId` removed. A bare message goes to `connector.defaultProject`, or raises a one-tap Project keyboard. The prompt is stashed under a short key because `callback_data` holds 64 bytes and not a sentence.
- [x] **Completions carry the answer.** Daemon-origin from `turn.completed.result`; Terminal-origin by reading the transcript tail in `agent-claude`, degrading to a bare notice on anything unexpected.
- [x] **A finished task releases its agent.** The warm pool existed for fast follow-up Turns and there are no follow-ups. Parked Sessions keep their ADR-0004 exemption.
- [x] **Clarifications — forwarded and answerable.** `Elicitation` turned out to be MCP-only; Claude's own questions arrive as a `PermissionRequest` for `AskUserQuestion` carrying the questions and options, and the only channel back to the model is a deny whose message it reads as the answer. Measured in a real terminal, both single- and multi-question. The ugliness is confined to `claude-schema.ts`; the Control Protocol says `decision: "answer"`.
- [x] `/answer <id> <words>` text fallback, for the same reason `/approve` has one — and because the agent's own dialog offers "Type something", so none of the options being right is expected rather than exceptional.
- [x] **MCP `Elicitation` forwarding.** Done in [Phase 11](#phase-11--v2), once there was an MCP server here that elicits — Boss Agent ships its own fixture.

## Phase 9 — Codex

**Far less code than expected, and the reason is the finding.** Codex CLI 0.147.0's hook file shape, event payloads and response schema are Claude Code's, field for field — so the hook binary, the socket, the Daemon, the parking machinery and the cards all work against Codex *unchanged*. What was needed was a target to write to and the right list of events.

- [x] Safe installer for `~/.codex/hooks.json`. **No second installer**: the file shape is identical, so `applyHooks` and the whole lock/backup/atomic-write/sentinel algorithm are reused. Tested against a file CodeIsland already owns entries in — which is not hypothetical, since it owns three on the machine this was written on.
- [x] `PermissionRequest`, `SessionStart`, `SessionEnd` installed; **no `Stop`**, because Codex has no such event. CodeIsland registers one anyway, and it cannot ever be firing.
- [x] `allow_session` degrades to a one-shot. *Since [ADR-0011](./docs/adr/0011-boss-agent-makes-no-decisions.md) it is not offered at all where the agent offered no session scope.* It needed **no Codex-specific code**: Codex sends no `permission_suggestions`, so `selectSessionPermission([])` already returns null. Worth stating out loud because Codex documents `updatedPermissions` as failing *closed* — inventing one would turn the Operator's allow into a silent deny.
- [x] `--agent claude|codex|all`, defaulting to everything installed on the machine. A machine without Codex reports nothing rather than an absence.
- [x] `doctor` reports the two things that leave a correct install doing nothing: `features.hooks = true` in `config.toml`, and Codex's persisted per-hook trust. Neither is written by Boss Agent — one is TOML holding the Operator's model configuration, the other is a consent decision.
- [x] Verified against real Codex: `SessionStart` reached Boss Agent's own hook and produced a correct frame over a real socket, and an interactive `PermissionRequest` was raised and its deny honoured (`PermissionRequest hook (blocked)`). The captured payload is pinned as a fixture in `roundtrip.test.ts` rather than re-run, because re-running it costs OpenAI credit and proves nothing a value does not.
- [x] **Daemon-origin Codex — starting a Codex task from the phone.** Done in [Phase 11](#phase-11--v2) through the app-server, as predicted here, with its own ADR ([ADR-0007](./docs/adr/0007-codex-via-app-server.md)). `codex exec` stays unused: it still cannot ask.
- [!] **Per-Turn completion for terminal-origin Codex.** Not available: Codex ships no `Stop` event — re-checked against 0.147.0 during Phase 11, and the app-server cannot see a session it did not start. A Codex session reports starting, its Approvals, and ending. Documented rather than faked from `PostToolUse`. *Blocked on Codex.*

## Phase 10 — Feishu and DingTalk Connectors

**Shipped ahead of the Hub, because the reason to wait was fleet-only.** Both platforms load-balance events across the clients on one credential, which breaks a *fleet* but not a single Node's single connection — the same one-consumer rule Telegram already lives under ([ADR-0003](./docs/adr/0003-one-bot-token-per-node.md), [ADR-0006](./docs/adr/0006-feishu-and-dingtalk-on-a-single-node.md)). Both are full Connectors below the same seam as Telegram, not cut-down ones.

- [x] **Feishu / Lark Connector.** Long connection (`lark.WSClient`), editable interactive cards — a decided Approval loses its buttons in place, as Telegram's `editMessageText` does. Identity on the per-app `open_id` (`ou_…`); `connector.domain` (`feishu`/`lark`) picks open.feishu.cn vs open.larksuite.com, and is deliberately not a second `connector.kind`. Approval round-trip, Clarifications (single- and multi-select), task feed, every command, and `diagnose()`. 31 tests.
- [x] **DingTalk Connector.** Stream mode. No callback a NAT'd robot can receive, so buttons are `dtmd://` command links whose taps arrive as ordinary inbound text — **one inbound path**, and the buttons *are* the mandated text fallbacks (ARCHITECTURE §4.4). No message editing, so outcomes are follow-up messages. No robot file upload, so Expand head-truncates over `documentThresholdChars` and says how much it dropped. Identity on the immutable `senderStaffId`. Same parity as Feishu. 30 tests.
- [x] **One composer, one switch.** `buildConnector` in `start.ts` picks the Connector from `connector.kind` and hands it its own store namespace; the Daemon still learns nothing of any platform (ADR-0001). `init --connector telegram|feishu|dingtalk` writes a platform-specific config template with per-platform next steps, and `doctor` grows per-platform checks: secret-file mode, a pinned Operator, and API reachability via each Connector's `diagnose()`.
- [x] **Seam check extended.** `scripts/check-seam.sh` gains `feishu`, `lark`, `larksuite`, `open_id`, `dingtalk`, `dingtalkclient`, `staffid` and `dtmd`, and stays green — none of it leaked above the Control Protocol.

## Phase 11 — v2

Every item on the v2 line, and the order they were built in, which was smallest first. Each started with a measurement against the real binary — Claude Code **2.1.283**, codex-cli **0.147.0** — written into `docs/research/` before any code, and each has a real-binary test that fails if the platform moves.

- [x] **Re-baselined on Claude Code 2.1.283.** `BOSS_SMOKE=1` and `BOSS_TTY=1` green against it before anything else changed.
- [x] **`boss logs [session-or-project] [-f] [-n N] [--json]`.** Reads the EventLog read-only, so it works with the Daemon stopped and never migrates a file the running Daemon owns; `-f` polls on `seq`, which WAL makes safe. A target is any prefix of a Session id, its short form, the agent's id, or a Project name. To make the log the whole story it now records `approval.requested`, `turn.activity`, and a Turn's result and cost; text deltas are never logged.
- [x] **Stop a Turn, keep the task.** Measured first ([research §1a](./docs/research/claude-code-control-surfaces.md#1a-streaming-and-interrupting-a-turn-)): a stream-json `control_request {subtype: "interrupt"}` ends the Turn through an ordinary `result` and leaves the process warm — mid-prose, mid-tool, and **parked on a hook, which the agent SIGTERMs**; idle, it produces no `result` at all, so it is only sent mid-Turn. `turn.interrupt` in the Control Protocol; the Daemon retires the Turn's Approvals as `interrupted` *before* interrupting, rather than leaving the reason to be guessed from an EOF; an interrupt not honoured in 15 s stops the agent instead. `/stop [session]` on all three Connectors.
- [x] **Streaming.** `--include-partial-messages` text deltas become `turn.delta` (a preview, never recorded). On Telegram each Turn is a `sendMessageDraft` with `can_stop` from its first second — an empty draft is Telegram's "Thinking…" — refreshed inside its 30 s life, persisted by the real message, and its Stop button (`stopped_message_generation`, Bot API 10.3) is a `turn.interrupt`. Drafts exist only in private chats; a group, or a server that refuses one, falls back to typing for good.
- [x] **MCP `Elicitation` forwarding.** Measured with `packages/cli/src/eliciting-mcp.ts`, a zero-dependency MCP server that elicits ([research §4b](./docs/research/claude-code-control-surfaces.md#4b-elicitation--forms-from-mcp-servers-)): the hook fires headless, its answer reaches the server verbatim, a parked one is cancelled at 600.1 s. A form travels as one question per field (`protocol/src/elicitation.ts`, shared with Codex) and is filled in a field at a time, with Skip for optional fields and Decline for the form. **In a terminal the hook runs before the form is drawn instead of racing it**, so Terminal-origin forwarding is opt-in (`observe --install-hooks --forms`); Daemon-origin Sessions always forward, having no screen.
- [x] **Codex tasks from the phone** ([ADR-0007](./docs/adr/0007-codex-via-app-server.md), [research](./docs/research/codex-app-server.md)). `packages/agent-codex` drives `codex app-server`, whose approvals, questions and forms arrive in-band; the Agent Adapter port grows `agent.request` / `answer()` / `agent.request_withdrawn`, and the Daemon parks them in the same registry as hook requests. `request_user_input` is a real answer channel — no deny-as-answer. **No park cap was found at 900 s**, so no expiry is predicted. `projects[].agent` picks the agent; the Session records it (EventLog schema v3).
- [x] **The downstream seam, enforced.** `scripts/check-seam.sh` now also refuses agent wire vocabulary in the Daemon and the Protocol.
- [x] Real-binary coverage: `BOSS_SMOKE=1` gains the parked-interrupt-then-stream case and the form case (checking what the *server* received); `BOSS_SMOKE_CODEX=1` runs a question, an Approval and the work on real Codex. 351 unit and integration tests.
- [ ] **Operator check on a real phone**: a draft streaming and its Stop button; `/stop` from the picker; a form filled in from the cards; a Codex task's Approval and question. Everything above it was run against the real binaries, but not against a real Telegram chat.

---

## Phase 12 — v3: the Hub

One place to see and steer every Node ([ADR-0008](./docs/adr/0008-hub-is-an-upstream.md)). The original parallel local-IM topology is now superseded by [ADR-0015](./docs/adr/0015-hub-owns-messaging-for-bound-nodes.md): a bound Node delegates IM exclusively to its Hub. The versioned Client API ([docs/hub-api.md](./docs/hub-api.md)) remains the contract for the page and phone apps.

- [x] **`splitUpstream`.** The tested general link utility remains available; the Node composer now chooses its Hub when bound or its local Connector when standalone.
- [x] **Hub-hosted IM.** The existing Connectors run over a User-scoped fleet link, with qualified Projects and ids, persistent state in `hub.db`, pending-request recovery and immediate offline refusals. A bound Node starts no local IM connection. SETUP.md §5 describes migration; real-phone checks are made by hand.
- [x] **`@boss/hub`.**
  - **Frames.** Envelopes carry `seq` and `hub_epoch`.
  - **Tokens.** The Operator's and the Nodes' (`bal_`) carry different prefixes, are compared in constant time, and are never accepted in each other's place. *The Operator token gave way to accounts: [Phase 16](#phase-16--users-own-nodes).*
  - **Store.** Nodes and push Devices live in SQLite (WAL), so enrolment works while the Hub runs.
  - **`EventFeed`.** A ring buffer with resume and resync.
  - **`HubState`.** Keyed by `(node, id)`. It is replaced from each Node's inventory on connect, and marks an offline Node's Approvals `stale`.
  - **`NodeRegistry`.**
    - The Node's name comes from its token.
    - A new connection supersedes the old one with 4001.
    - It pings every 30 s and re-checks tokens in the same pass.
    - Queries are correlated on `request_id`.
    - Commands for an offline Node are **refused, never queued**.
- [x] **The Client API.**
  - **Endpoints.** REST for Nodes, inventory, Approvals, Sessions, Projects, starting a task, Stop and Kill, decide and cancel, events, and Devices.
  - **Decide results.** `200` means this request won and `409` means another surface answered first, and both say who decided.
  - **Stream.** `WS /api/v1/stream` authenticates in its first frame, checks `Origin`, and resumes with `since` and `epoch`.
  - **Headers.** A strict CSP and security headers on everything.
- [x] **`HubClient`** carries a Node's link to the Hub over one outbound WebSocket.
  - It reconnects with backoff.
  - A bounded outbox holds events while the Hub is down: streaming progress is never queued and notices are never dropped. A drop is reported as `gap` on the next `hello`.
  - It refuses `ws://` to a non-loopback host.
  - It never stops the Daemon from starting.
- [x] **The web page.**
  - Sign in with the Operator token, then see every Node with its online state. *Since Phase 16, with a username and a password, and only your own Nodes.*
  - **Waiting on you.** Approvals, questions and MCP forms, answered from cards with the same summaries the Connectors use. Each card has an expiry countdown corrected for clock skew and a reminder highlight, and shows "answered elsewhere" when another surface won.
  - **Sessions and tasks.** The Sessions table with Stop and Kill, and a new-task form.
  - **Live feed.** Drafts appear while the agent writes.
  - **How it is built.** Vanilla JS with no inline script and `textContent` only.
- [x] **Push-Device registry.** APNs and FCM tokens are stored, and payloads are built without `tool_input`, collapsing per Approval. The sender is a no-op until an app exists.
- [x] **CLI.**
  - `boss hq init | start | add-leader [--rotate] | remove-leader | leaders`.
  - `boss init --hq <url>` for a Hub-only Node.
  - `boss doctor` checks the Hub token's mode, the transport, reachability and authentication.
  - `boss service --hq` installs `boss-hq.service` or `dev.boss.hq`.
- [x] **Seam.** `scripts/check-seam.sh` now covers `packages/hub/src` and `packages/hub/web`.
- [x] Unit tests for every Hub module and the page logic. An end-to-end test (`hub-roundtrip.test.ts`) runs a real Hub, a real Daemon and a local consumer behind `splitUpstream`, and checks:
  - start, approve and first-answer-wins;
  - 503 while the Node is offline;
  - the re-inventory after a reconnect.
  In all, 546 unit and integration tests, up from 351.
- [ ] **Operator check in a browser**:
  - start a task;
  - answer an Approval, a question and a form from the page, and see the Telegram card retire;
  - Stop;
  - sign out;
  - reconnect after a Hub restart.

---

## Phase 13 — Languages

Every word the Operator reads, in their language ([ADR-0009](./docs/adr/0009-one-catalog-per-language.md)). English is the source, and a language is one JSON file.

- [x] **`@boss/i18n`.**
  - **Catalogs.** One catalog per language, found on disk.
  - **Messages.** Keys are dotted, with `{placeholders}` and `Intl.PluralRules` plurals.
  - **Fallback.** A missing key falls back to English, and a tag negotiates to the nearest catalog by script.
  - **Types.** Keys are typed from `en.json`.
  - **Escaping.** `markup(escape)` escapes everything except what is wrapped in `raw()`.
  - **The check.** `pnpm i18n:check` reports what is untranslated and what is broken.
- [x] **Keyed notices.** A `notice` carries `key` and `params` beside its English `text`. The Daemon names keys and speaks no language, and the Client API's `rejected` error carries them too.
- [x] **The bots.**
  - Telegram, Feishu and DingTalk take a translator, chosen by the Node's `language`.
  - The tool summaries, durations and outcome words shared by all three come from `common.*`.
  - Words the agent reads stay English, and so do commands.
- [x] **The Hub.**
  - `hub.json`'s `language` sets push titles and bodies.
  - The page loads `/i18n.js` and `/locales/*.json`, follows the browser, and has a remembered picker.
  - API errors and notices are translated by key.
- [x] **Translations.** Simplified Chinese (`zh-CN`), Traditional Chinese (`zh-TW`), Japanese (`ja-JP`) and Korean (`ko-KR`), all complete.
- [x] **Tests.**
  - Every shipped catalog is validated against the English.
  - The Daemon's and the page's keys are checked against `en.json`.
  - Each Connector renders a made-up language, and the checks cover escaping, English fallback, and keyed and unkeyed notices.
  - The English output is unchanged.
- [ ] **Operator check.** Read a real card on a phone in each language, looking for anything too long for a button.

---

## Phase 14 — Choosing how a task runs, and continuing it

- [x] **Mode.** A task is started in one of four Modes: manual (the default), auto-edit, plan or full-auto. Claude gets `acceptEdits` or `plan`, or an empty ask-list for full-auto; Codex gets its approval policy and sandbox to match. The Mode is kept with the Session. *Replaced by the agents' own modes: [Phase 15](#phase-15--boss-agent-makes-no-decisions).*
- [x] **Agent.** A task can run on Claude or Codex, overriding the Project's own agent. The Node lists the agents it can run.
- [x] **On the page.** Agent and Mode pickers on the new-task form, with a hint for each Mode, and the last Mode remembered.
- [x] **On the bots.** Flags at the front of `/new` or of bare text: `--codex`, `--plan`, `--mode auto-edit`, `--`. An unknown flag is refused rather than sent to the agent. *Since Phase 15 an unknown flag is a Mode word, and the Node refuses it if the agent has no such Mode.* Telegram and Feishu add agent and Mode buttons to the Project picker; DingTalk takes flags only, because its card has no room left.
- [x] **Continuing a task on the Hub** ([ADR-0010](./docs/adr/0010-hub-continues-finished-tasks.md)). A History list of past Boss Agent tasks per Node; a task view with the transcript, streaming drafts, Stop, and a message box; a message to a finished task resumes it on the same agent and Mode. The bots announced a task picked up again until [ADR-0018](./docs/adr/0018-session-policy-independent-of-origin.md) was amended.
- [x] **Continuing terminal sessions** from the Hub ([ADR-0025](./docs/adr/0025-terminal-sessions-continue-through-one-writer.md)). Codex through its shared server; Claude once its terminal process has gone, resumed by the Runtime in its terminal's mode. A Claude Code still running directly in a terminal is marked in the Origin field.
- [ ] **Operator check in a browser**: start a task in each Mode on each agent, open a finished one from Interns, continue it, and Stop it.

---

## Phase 15 — Boss Agent makes no decisions

[ADR-0011](./docs/adr/0011-boss-agent-makes-no-decisions.md): only the agent or the Operator decides; Boss Agent relays, and hands back what it cannot relay.

- [x] **Measured first.** Claude Code 2.1.283, headless, with no permission rules and an abstaining hook: `manual` sends a Write and a Bash to the hook, `acceptEdits` sends only the Bash, and `auto` sends neither. The ask-list was never needed.
- [x] **The agents' own Modes.** Claude Code's six permission modes, passed verbatim as `--permission-mode`, and Codex's three `/approvals` presets. Each Adapter lists its own; the Node publishes them per agent, and every surface shows the chosen agent's list. No Mode picked means none sent: "Agent default".
- [x] **No injected rules.** Inline settings carry hooks only. The `ask` config keys are ignored with a warning, and `doctor` says so.
- [x] **Hand back instead of answering.** An undeliverable decision, an unfillable form, an unmappable Codex request, a request no surface can take and a dismissed Approval all go back to the agent unanswered, where each used to be a deny or a cancel.
- [x] **Allow for session only where offered.** `session_scope` on each Approval; the button is hidden on every surface, the Node refuses the decision, and the Hub API answers 422.
- [x] **Migration.** EventLog v5 maps old Modes to the one native mode each used to send, and everything else to Agent default.
- [x] **Flags.** `--plan`, `--accept-edits`, `--read-only`, `--mode <mode>`: any flag is a Mode word, read loosely by the Node.
- [ ] **Operator check**: a task with no Mode behaves as your own Claude Code settings say; `acceptEdits` edits unasked and asks for Bash; Codex `read-only` asks before an edit; "Allow for session" appears only where offered.

---

## Phase 16 — Users own Nodes

[ADR-0012](./docs/adr/0012-users-own-nodes.md): one Hub for several people. Each User owns their Nodes and sees nothing of anyone else's; an Admin keeps the accounts and steers nothing.

- [x] **Accounts.** Users and one or more Admins in `hub.db` (schema v2). Passwords hashed with scrypt, salted. `boss hq init` creates `admin` and prints its password once; `hq add-user [--admin]`, `reset-password` and `users` do the rest from the shell.
- [x] **Sign-in.** `POST /signin` returns a `bau_` token that lasts 30 days, stored only as its hash. It ends on sign-out, on a password change (every other sign-in), on a reset and on a disable, and the stream closes with 4401. Five failures per username or twenty per address in 15 minutes answer 429. The Operator token is retired.
- [x] **Isolation.** Every Node has one owner. Routes, the inventory, the stream, the event feed and push carry only the signed-in User's own Nodes; another User's Node answers `404 unknown_node`. The Admin is refused every Node route (`403 users_only`) and the stream (4403). `decided_by` names the User: `hub:<username>`, or `hub:<username>@<device>`.
- [x] **Self-service Nodes.** A User adds a Node from the page or `POST /nodes`, gets its token once with the commands to install it, and can replace the token or remove the Node; either cuts it off at once. Names stay unique across the Hub. `hq add-leader` now takes `--user`.
- [x] **The Admin page.** Every account with its Nodes' names and online state, never their Sessions; create an account with a generated password shown once; reset a password; disable and enable.
- [x] **The page.** Username-and-password sign-in, *Your Nodes* (`#nodes`), *Your account* (`#account`) with a password change, and "from your app" for an answer given from one of your own devices.
- [x] **Clean slate.** Upgrading drops the ownerless Nodes and Devices; each User adds theirs again. The old `hub-operator.token` opens nothing, and `hq start` says so.

---

## Phase 17 — The Assistant

Talk to the fleet in your own words ([ADR-0013](./docs/adr/0013-the-assistant-decides-nothing.md)): a model on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) with tools over the Hub's Client API. It reads Nodes, Projects and Sessions, and starts, continues, stops and ends tasks once the Operator has confirmed each in the harness. It decides nothing, and the Daemon, the Control Protocol and the Hub did not change.

*Superseded by [Phase 21](#phase-21--the-assistant-in-the-hub) ([ADR-0032](./docs/adr/0032-the-assistant-runs-in-the-hub.md)): the Hub runs the Assistant itself, and once that passed acceptance the DeepSeek Harness page, `packages/hub-client` and `packages/assistant-dsh` were removed.*

- [x] **`@boss/hub-client`.** A typed client of `/api/v1` for programs: sign-in by username and a mode-0600 password file, one fresh sign-in and one retry on a 401, every read and every task action, and the feed in batches. No call decides or withdraws an Approval. Tested against a real Hub with a fake Node.
- [x] **`@boss/assistant-dsh`.** A dsh bundle (`dsh.bundle`, `engines.dsh`) that registers ten Boss Agent tools: six read, four write. Each write stops at the harness's own approval through `tools/pre-execute`, with the prompt in every language Boss Agent speaks. The row's config is the Hub, the username and the password file. Tested without the harness: the tools against a fake client, the gate, and the bundle manifest.
- [x] **Decides nothing, mechanically.** `scripts/check-seam.sh` and `bundle.test.ts` refuse the decide and cancel endpoints and the decision words in both packages, and both packages now sit inside the ADR-0001 and ADR-0007 seam checks too.
- [x] **Catalogs.** `assistant.ask.*` in all five languages, handed to dsh as a locale map.
- [x] **Boss Agent only.** The page runs one preset, with no shell, files, web or plugins, written into the profile by setup; the bundle turns dsh-base's own tools off everywhere, and a harness guard refuses any other tool. A gated smoke suite checks what the model is offered against real dsh, with a local stand-in for the model.
- [x] ~~**Operator check with a real dsh and a real model**: Installing dsh, loading the bundle, a question answered from the inventory, a confirmed call to start a task that starts one and a refused one that starts nothing, and the Assistant declining to answer an Approval.~~ **Superseded by Phase 21.** The same checks, made in the Hub's Assistant window, are in `verify/2026-10-30-feat-assistant-dsh.md`.

---

## Phase 18 — Every Session's status, Projects across Nodes, and each Node's report

See at a glance what every Session, Project and machine is doing ([ADR-0014](./docs/adr/0014-a-repository-groups-projects-across-nodes.md)). A Project stays a Node's own; Projects on several Nodes are grouped by their Repository, the git remote they are checkouts of. Each Session has one status, read the same everywhere.

- [x] **Measured first.** Claude Code runs hooks through `sh -c`, fires `SessionStart` before any prompt and `UserPromptSubmit` on each one, and sends nothing when killed. Codex 0.166.0 now fires `UserPromptSubmit` and `Stop`, but from an app server that outlives the Session ([research §9](./docs/research/claude-code-control-surfaces.md#9-a-terminal-sessions-turns-and-its-end-)).
- [x] **Status.** `describeSession()` in the protocol package: state, Parked whenever an Approval is pending; `detail` (`failed`, `interrupted`, `crashed`, `killed`, `ended`, `vanished`); `waiting_on`; `stale`. A crashed task stays Settled and continuable; a spawn failure no longer leaves a Session `starting`, nor a queued prompt hide a Park.
- [x] **Terminal Sessions told truly.** At rest from launch until a prompt, working until they rest; a Claude Code terminal whose agent is gone is retired as `vanished`. `observe --install-hooks` adds `UserPromptSubmit`, and the Turn events for Codex 0.166.0 or newer; `doctor` says when the hooks predate it.
- [x] **Repository.** Read from git's own files, credentials dropped, `origin` or the only remote; `projects[].repository` overrides it.
- [x] **Node report.** `node.query`: host, uptime, Daemon, agents and their versions, load, memory and disk. Asked by the Hub on connect and every minute, only of Nodes that name the feature, and kept for when the Node is offline.
- [x] **Hub.** Ended Sessions kept a day; `GET /api/v1/projects`, `GET /api/v1/nodes/:node/status`, and Sessions narrowed by state and Repository.
- [x] **Surfaces.** The page's Projects view, Node report and Session status; `/status` and `/projects` on every bot; the Assistant's Projects tool across the fleet and status on every Session; all of it in every language.

## Phase 19 — Todos

What the Operator means to get done, kept on the Hub beside the fleet rather than on any Node ([ADR-0026](./docs/adr/0026-a-todo-belongs-to-its-user-on-the-hub.md)).

- [x] **Todos.** A User's own list in `hub.db`: a title, notes, open or done. `/api/v1/todos` reads and changes it, an add with an `Idempotency-Key` is made once, and `todo.changed` tells the User's other pages live.
- [x] **Page.** A Todos view first under Workspace, with its open count: add, tick, edit and delete, done ones folded under Done, in every language.
- [x] **Sessions attributed to a Todo.** A Hub-side link from a Todo's step to a Session's `(node, session_id)`, made by the Operator's Start on an Assistant card (Phase 21). Choosing a Todo for an existing Session is still open.

## Phase 20 — Notification categories

A busy fleet made the channel unreadable: most of what it sent was narration between tool calls and Turns the agent started itself, and almost none of it asked anything ([ADR-0029](./docs/adr/0029-a-user-chooses-which-notifications-reach-them.md)).

- [x] **Categories.** Every message a Connector or Device push sends unasked belongs to one of thirteen, in `@boss/protocol`; a Turn the agent started itself is a category of its own, and requests that stop an agent are always sent.
- [x] **The User's choice.** Kept in `hub.db` as what is off, so everything starts on; `/api/v1/notifications` reads it and changes one category at a time, and every Hub-hosted Connector reads it for each message.
- [x] **Page.** A Notifications view (推送) under Management, one switch per category, and a Help topic, in every language.

## Phase 21 — The Assistant in the Hub

The Operator plans with the Assistant where they already are: the Hub page now, Feishu next ([ADR-0032](./docs/adr/0032-the-assistant-runs-in-the-hub.md)).

- [x] **The loop in the Hub.** `packages/assistant` calls DeepSeek directly; one window per User, one turn at a time, every reply stored as it happens; reads limited to the User's own Nodes; `check-seam.sh` refuses commands where the model reaches.
- [x] **Cards and Start.** One card per requirement; Start files a Todo with its steps and starts each, plan steps in the agent's plan mode, with a Session id fixed by the card; Retry for a step whose Node was offline.
- [x] **Page.** An Assistant view first under Workspace, its cards editable, the waiting items of its tasks answered in it; Todo steps with their tasks' states; a Help topic, in every language.
- [x] **Project knowledge.** A read-only initialization of each Project by its own agent, kept on the Hub, editable on the Projects view, read by the Assistant to route ([ADR-0033](./docs/adr/0033-a-projects-knowledge-is-written-by-its-own-agent.md)).
- [x] **Operator check (knowledge)**: accepted on a phone, 2026-11-30.
- [x] **Feishu.** Bare text to the Assistant, cards with Start, Dismiss and `/confirm`, no task started otherwise; answering what agents ask unchanged.
- [x] **Operator check (Feishu)**: accepted on a phone, 2026-11-30.
- [x] **DeepSeek Harness retired** once the above passed acceptance: no dsh, page, bundle or client, and a Hub's dependency check asks for Node 22.13, as a Node's does, not dsh's 24.9.
- [x] **Operator check**: accepted on a phone, 2026-11-30.
- [x] **The Secretary's log.** Each message shows its turn's debug ID; `boss hq secretary-log <id>` prints that turn in full on HQ's machine — words, thinking, tool calls and results, times, tokens, outcomes and Proposals — from the window's own rows.

## Phase 22 — An office: the Boss, HQ, Leaders and interns

The Boss found the engineering words opaque and asked for a boss theme with levels ([ADR-0034](./docs/adr/0034-the-boss-reads-an-office.md)).

- [x] **Vocabulary.** Every catalog, the Secretary's words and the docs say Boss, HQ, Leader, Desk, intern, instruction, Proposal and Terminal; Halt and Let go replace Stop and Kill; Help opens with who is who. Code, configuration, API and commands keep their names.

## Phase 23 — The Secretary reaches what its account reaches

The Boss asked for everything the Secretary could not reach, each change on a Proposal they confirm ([ADR-0036](./docs/adr/0036-the-secretary-acts-through-its-accounts-api.md)).

- [x] **Reads and changes through the Client API.** Reads of Leaders, files, channels, notifications, HQ and Activity as the User; Proposals of changes for Projects, Leaders, channels, notifications, Todos, tasks, Terminals and updates, run through the page's routes on Confirm; secrets only on the page, secret files withheld and token-shaped text masked; the Secretary answers on its own after a confirmation.
- [x] **Answers and Modes.** It drafts answers to Approvals, questions, forms and plans for the Boss to send, and puts permission Modes on its Proposals, never Bypass or Full access; the Admin gets a Secretary for accounts and HQ ([ADR-0037](./docs/adr/0037-the-secretary-drafts-answers-and-modes.md)).
- [x] **Commands and files.** A Proposal that runs one command on a Leader and shows its output; files sent to the Secretary on the page go to the intern they are meant for ([ADR-0038](./docs/adr/0038-the-secretary-runs-commands-and-hands-on-files.md)).
- [x] **The Secretary runs HQ itself.** What the page does in one tap it does at once when the Boss asks, kept as a Record; what the page confirms, and what it suggests itself, stays a Proposal; interns get only the work inside a Project; it reads the Interns list as the page shows it, and is sent the last day of the conversation ([ADR-0039](./docs/adr/0039-the-secretary-does-what-the-page-does-at-once.md)).
- [x] **The rest of the page's reach.** Mark read, add a Todo, check HQ's update and update to the commit seen, stop a scan; a model, effort or skill on a message or a step; withdraw a request as a draft; reads as full as the page's: waiting requests, new reports, history, Projects, skills, metrics, channels, Activity, Todos and Help in the Boss's language ([ADR-0039](./docs/adr/0039-the-secretary-does-what-the-page-does-at-once.md)).
- [x] **Each account's own key.** Every account, the Admin's too, adds its own DeepSeek key in Settings, checked before it is kept and never shown again; picks its model from those its key may use; and sees its balance and what its Secretary used and cost, priced from DeepSeek's own price page ([ADR-0049](./docs/adr/0049-each-account-runs-its-secretary-on-its-own-key.md)).

---

## Post-MVP

**v2:** done — [Phase 11](#phase-11--v2). ~~forum topics~~ (superseded by ADR-0005) · ~~`sendMessageDraft` streaming + `can_stop` interrupt~~ · ~~Clarification handling~~ (Phase 8) · ~~MCP `Elicitation` forwarding~~ · ~~`boss logs`~~ · ~~Codex Agent Adapter~~ ([ADR-0007](./docs/adr/0007-codex-via-app-server.md)).

**Next:** streaming on Feishu (card patching) · ~~a Codex approval policy and sandbox beyond `untrusted` / `workspace-write`~~ (per task, as one of Codex's own presets: [Phase 15](#phase-15--boss-agent-makes-no-decisions)) · resuming terminal sessions from the Hub.

**v3:** done — [Phase 12](#phase-12--v3-the-hub). ~~Hub~~ · ~~cross-Node Session inventory~~ · ~~one place to answer every Node~~ (bot and page: [ADR-0015](./docs/adr/0015-hub-owns-messaging-for-bound-nodes.md)).

**Languages:** done — [Phase 13](#phase-13--languages). Next: the CLI and `doctor`, which stay English for now.

**Next for the fleet:** ~~an Android app~~ (the Hub's page in an app: [ADR-0028](./docs/adr/0028-the-android-app-shows-the-hub-page.md)) · push to it, with a real `PushSender` and the app registering as a Device · an iOS app · ~~IM fan-out on the Hub~~ ([ADR-0015](./docs/adr/0015-hub-owns-messaging-for-bound-nodes.md)) · ~~per-device tokens, if more than one person ever needs a say~~ (accounts: [Phase 16](#phase-16--users-own-nodes)) · a Hub audit log · Windows Nodes.

---

## Open risks

| Risk | Impact | Status |
|---|---|---|
| Managed Bots may count against the 20/40 bot cap | Fleet ceiling ~20 machines; Hub becomes urgent | **Unmeasured — Phase 0, blocked on a real Telegram account.** Still undocumented at Bot API 10.0. Does not block the MVP: bots are created by hand. |
| **Global hooks now run for every agent session on the box** | A slow or broken hook would tax every tool call everywhere, not just enrolled projects | Accepted and deliberate ([ADR-0005](./docs/adr/0005-tasks-not-conversations.md)) — it is what makes coverage complete rather than whatever the Operator remembered to enrol. The hook is short-lived, abstains cleanly when no Daemon is listening, and `PermissionRequest` only fires where a human was going to be asked anyway. |
| **Claude Code cancels a parked `PermissionRequest` hook at ~600 s** | An Approval on the phone is lost after ten minutes: a daemon-origin Session is denied a tool nobody refused, a Terminal-origin one falls back to the screen the Operator is not at, and the card sits unanswered either way | **Measured, not mitigated.** Four runs against 2.1.266: 599.4 s live, 599.8 s isolated, 598.7 s and 598.6 s interactive. The cap is the agent's, not ours, and **it applies in a terminal too** — where it was first assumed not to. README, ARCHITECTURE §3.3 and [ADR-0004](./docs/adr/0004-approvals-park-indefinitely.md) corrected — the old "no timeout" came from a 400 s experiment that stopped below the cap. Pinned by `BOSS_PARK=1` and `BOSS_TTY_PARK=1`. The cap itself cannot be mitigated — the agent's patience is not ours to extend — but both of its consequences now are: the loss is recorded and reported as `agent_park_cap` rather than as a bare `abandoned`, with the Operator interrupted rather than having a card quietly edited, and the heartbeats are sized to the window (halfway, then 0.85) instead of to 1 h/6 h/24 h. |
| The TUI approval surface is not a public contract either | A Claude Code upgrade could break the local-prompt race, or the fallback after hook death | Mitigated: `BOSS_TTY=1` runs the whole thing in a real terminal and asserts both, including that a dead hook leaves the prompt live for the human, and `BOSS_TTY_PARK=1` asserts the same after the agent's own ten-minute cancellation. Run them with the smoke test on every upgrade. The fallback itself is **now observed, not inferred** — for a killed Daemon, a killed hook, and a cancelled one. |
| Claude Code stream-json envelope is not a stable public contract | Agent Adapter breaks on upgrade | Mitigated: `BOSS_SMOKE=1` runs the whole loop against the real binary, pinned at **2.1.283** — now including the partial-message deltas and the interrupt control request, neither of which is documented. Run it on every upgrade. |
| **Codex's app-server is marked experimental** | A Codex upgrade breaks tasks started from the phone; terminal Codex is unaffected | Mitigated: `BOSS_SMOKE_CODEX=1` runs question, Approval and completion against the real binary, pinned at 0.147.0. The agent's own questions also depend on a feature flag marked "under development" (`default_mode_request_user_input`); losing it stops questions arriving and nothing else ([ADR-0007](./docs/adr/0007-codex-via-app-server.md)). |
| **An Elicitation hook in a terminal hides the form** | A form waits for the phone, up to ten minutes, instead of appearing on screen | Accepted and opt-in: measured, not assumed ([research §4b](./docs/research/claude-code-control-surfaces.md#4b-elicitation--forms-from-mcp-servers-)). `observe` installs it only with `--forms`; an abstaining hook — no Daemon, an unrenderable form — draws the dialog at once. |
| The real-binary suites run with the Operator's real settings | With machine-wide hooks installed, a smoke test's Approvals also reach the Operator's own Daemon and phone, and its transcripts land in their `~/.claude` | **Mitigated for Claude.** The smoke, park and TTY suites run Claude Code in a config directory of their own (`cli/src/claude-sandbox.ts`), carrying only the real settings' `env` and `model` and the login, which is where the credentials were. The Codex smoke test still uses the real `~/.codex`; its app-server threads were measured not to fire Codex's hooks. |
| `PermissionRequest` payload and response schema are not public contracts | Approvals silently degrade to denies | Mitigated by the same smoke test, which fails if the response shape stops being accepted. |
| **An answer to a question travels as a deny, and the model has to interpret it** | A Clarification answered from the phone is misread as a refusal, and the agent stops or asks again | **Accepted, and the framing is tested.** Claude Code gives a hook only `allow` and `deny`, and neither can answer a question — `allow` runs the tool and draws the dialog, `updatedInput` rewrites the question ([research §4a](./docs/research/claude-code-control-surfaces.md#4a-clarifications--the-agents-own-questions-)). A deny's `message` is the only channel to the model. Measured working for one and two questions; the explicit "treat this as their answer… do not ask again" wording is load-bearing and is what ships. Shares ADR-0002's fragility exactly, and is confined to `claude-schema.ts` so that a real answer channel would be a one-function change. The cosmetic cost is real: the TUI shows `Error:` and the transcript records a denied tool call. |
| **JSONL transcript format documented as internal and unstable** | A Terminal-origin task's completion message loses its answer | **Now reached**, because a completion has to say what happened and the `Stop` hook carries no result text. Read in `agent-claude` — the component whose job is knowing Claude's formats — tail-only, timeout-bounded, and degrading to a bare "Done" on anything unexpected. The supported Agent SDK read path was measured and rejected: 99 packages and 500 MB, including Express and the whole MCP server stack, to recover one string. The EventLog remains the source of truth ([ADR-0002](./docs/adr/0002-dual-origin-session-ownership.md)). |
| `getSessionMessages()` silently drops `isMeta` messages | Reconstructed history is misleading | Mitigated by the same decision, and by not depending on the SDK at all yet. |
| 150 s `callback_query` TTL loses presses during Daemon downtime | Silent lost approvals on the core path | Mitigated: text fallback on every card, backoff capped at 5 s, stale cards retired at start-up. **Re-check after any change to restart behaviour.** |
| A Daemon restart abandons every parked Approval | Work needs asking again after a restart | Accepted and made visible: the hooks have already abstained, so the Operator is told and the dead buttons are stripped rather than left tappable. |
| ~~**DeepSeek Harness is a developer preview**~~ | A dsh release breaks the Assistant's bundle: tools stop loading, or the approval gate stops asking | **Retired with dsh.** The Hub's Assistant calls DeepSeek's Messages API directly ([ADR-0032](./docs/adr/0032-the-assistant-runs-in-the-hub.md)); its risk is that API changing, which the stream parser's tests and `docs/research/deepseek-anthropic-api.md` pin. |
| Anthropic could open Remote Control to gateway users | Erases wedge half #1 | Watch. Direction of travel is the opposite — `ANTHROPIC_BASE_URL` support was *removed* in v2.1.196. Wedge half #2 is unaffected. |
| Category is saturated (12+ projects, 15.6k-star leader) | Adoption, not correctness | Accepted. Do not compete on IM breadth or agent count. |
