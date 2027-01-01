# Codex app-server — verified findings

codex-cli **0.147.0**, 2026-09-28. Everything here was **observed by driving the real binary** over stdio from a throwaway script, not read in docs. `codex app-server --help` marks the command `[experimental]`: re-verify after any Codex upgrade, which is what `BOSS_SMOKE_CODEX=1` is for. Read alongside [ADR-0007](../adr/0007-codex-via-app-server.md).

---

## 1. Transport and handshake ✅

`codex app-server` (default `--listen stdio://`) speaks JSON-RPC 2.0 as NDJSON, **without the `jsonrpc` member**. Requests flow both ways: the client starts threads and turns; the server asks the client for approvals.

```
→ {"id":1,"method":"initialize","params":{"clientInfo":{"name":"boss-agent","title":"Boss Agent","version":"0.1.0"},
     "capabilities":{"experimentalApi":true,"requestAttestation":false}}}
← {"id":1,"result":{"userAgent":"boss-agent/0.147.0 (…)","codexHome":"/root/.codex","platformFamily":"unix","platformOs":"linux"}}
→ {"method":"initialized"}
→ {"id":2,"method":"thread/start","params":{"cwd":"…","approvalPolicy":"untrusted","sandbox":"workspace-write"}}
← {"id":2,"result":{"thread":{"id":"01a0e923-64f0-…","path":"/root/.codex/sessions/…/rollout-….json",…},"model":"gpt-5.6-sol",…}}
```

Thread ids are UUIDv7 and are what `thread/resume {threadId}` takes back. The schema for every method and type comes from `codex app-server generate-ts --experimental --out <dir>` (without `--experimental`, experimental fields such as `collaborationMode` are omitted).

## 2. A Turn ✅

```
→ {"id":3,"method":"turn/start","params":{"threadId":"…","input":[{"type":"text","text":"…","text_elements":[]}]}}
← {"id":3,"result":{"turn":{"id":"01a0e923-679a-…","status":"inProgress",…}}}
← turn/started · item/started · item/agentMessage/delta {itemId, delta} · item/completed · turn/completed
```

- `agentMessage` items carry `phase`: `commentary` for asides (sometimes empty text) and `final_answer` for the answer. The whole text arrives on `item/completed`; the deltas are a preview of it.
- `turn/completed {turn:{status:"completed"|"interrupted"|"failed", error, durationMs, items:[final answer]}}` closes the Turn. No cost is reported, only tokens (`thread/tokenUsage/updated`).
- `thread/status/changed` carries `activeFlags: ["waitingOnApproval"]` / `["waitingOnUserInput"]` while a request is parked.

## 3. Approvals, in-band ✅

With `approvalPolicy: "untrusted"`, `touch` and `sleep` were both asked about:

```
← {"id":0,"method":"item/commandExecution/requestApproval","params":{"threadId":"…","turnId":"…","itemId":"exec-…",
     "command":"/bin/bash -lc 'touch …'","cwd":"…","commandActions":[{"type":"unknown","command":"touch …"}],
     "proposedExecpolicyAmendment":["touch","…"],
     "availableDecisions":["accept",{"acceptWithExecpolicyAmendment":{…}},"cancel"]}}
→ {"id":0,"result":{"decision":"accept"}}
← serverRequest/resolved {requestId:0}
```

- `{"decision":"decline"}` is **honoured although not listed** in `availableDecisions`: the item completes `status: "declined"` and the model is told the command was not run.
- `commandActions[].command` is the command as the model wrote it; `command` is the shell wrapper around it.
- `item/fileChange/requestApproval` takes `accept | acceptForSession | decline | cancel`.

## 4. The agent's own questions ✅

`request_user_input` is **"unavailable in the current mode"** by default. Two ways on:

| How | `isBlocking` | Notes |
|---|---|---|
| `turn/start` with `collaborationMode: {mode: "plan", …}` | `true` | Plan mode plans rather than works — wrong for a task |
| `codex app-server --enable default_mode_request_user_input` | `false` | Feature marked "under development"; works in the default mode. **What Boss Agent uses.** |

```
← {"id":0,"method":"item/tool/requestUserInput","params":{…,"questions":[{"id":"color_preference","header":"Color",
     "question":"Which color do you prefer?","isOther":true,"isSecret":false,
     "options":[{"label":"Blue (Recommended)","description":"…"},{"label":"Red","description":"…"}]}],"isBlocking":false}}
→ {"id":0,"result":{"answers":{"color_preference":{"answers":["Red"]}}}}
```

The model replied "You prefer red." — a **real answer channel**, unlike Claude Code's deny-carrying-the-answer.

## 5. Parking has no cap that was found ✅

An unanswered `requestUserInput` and an unanswered `commandExecution/requestApproval` were each held **900 s** before answering. Nothing was cancelled or resolved in the meantime; once answered, the Turn carried on and the approved command ran. Compare Claude Code's ~600 s (claude-code-control-surfaces §2.1).

## 6. Interrupt ✅

`turn/interrupt {threadId, turnId}` → `{}`, and `turn/completed` with `status: "interrupted"` follows at once; a running `sleep 60` was stopped. A request the Turn was parked on is resolved by Codex itself (`serverRequest/resolved`). The next `turn/start` on the same thread works: the process stays warm.

## 7. Hooks ✅

On the original **0.147.0** runs, no machine-wide Codex hook (Boss Agent's or
CodeIsland's) was seen to fire for an app-server thread. No `Stop` hook event was
available for terminal completion then either. These observations are version-specific.

**Correction on 0.166.0 (2026-11-02):** deployed managed threads do fire trusted
global `PermissionRequest` hooks, before native automatic review. Two Hub-created
threads both recorded `approvals_reviewer: "auto_review"`, yet produced 9 and 10
human permission cards. Their `hook_audit` entries had real hook PIDs: the hook
parked and the Operator answered before Codex's reviewer could run. Null
`correlation_id` does not identify an in-band request, since Codex's hook payload
can omit `prompt_id` too.

The Codex adapter now declares ownership of permission requests. For its managed
Sessions the Daemon hands a permission hook back unanswered, so the native policy
runs first; any later native human request still uses the ordinary in-band path.
Questions, forms and hook-based adapters retain their return paths. A real-hook
round-trip regression checks empty hook output and no premature card. The gated
smoke task explicitly disables hooks to avoid reaching the live Node, and selects
the native user reviewer and `untrusted` policy independently of local defaults.
Actual deployed automatic-review behavior remains a permission-gated acceptance
manual acceptance check.

**Re-measured on 0.166.0 (2026-10-30):** a terminal Codex now fires `UserPromptSubmit` and `Stop`, each with a `turn_id`, so per-Turn completion *is* available from that version. Its TUI runs on a shared `codex app-server --managed-daemon`, which runs the hooks, so a hook's ancestors outlive the Session. See [claude-code-control-surfaces.md §9](./claude-code-control-surfaces.md#9-a-terminal-sessions-turns-and-its-end-).

## 8. Configuration discovery and native work modes

Checked on **0.166.0, 2026-11-01**, using the real metadata methods and the CLI's
generated experimental TypeScript schema. No model Turn was run for this check.

- `model/list` returned a paginated catalog with each model's own
  `supportedReasoningEfforts` and `defaultReasoningEffort`. The available levels
  varied by model, including `max` and `ultra`; a fixed list would be wrong.
- `config/read {cwd, includeLayers: false}` returned effective `model` and
  `model_reasoning_effort`. Only these whitelisted defaults are exposed upstream.
- `collaborationMode/list` returned `plan` and `default`. These are work modes,
  independent of the permission presets above.
- The generated schema puts a selected effort in `turn/start.effort` and allows
  `config.model_reasoning_effort` on thread start/resume. A selected
  `collaborationMode` takes precedence over the top-level model/effort; its
  `settings` therefore carry the resolved model and selected/native effort too.
  `developer_instructions: null` requests the mode's built-in instructions.

Fixture tests check the complete settings path through fresh/resumed threads
and multiple Turns. Real model behavior and phone acceptance remain the separate,
permission-gated manual acceptance checks.

## 9. Explicit controls for an observed terminal Session

Implementation on **2026-11-01**, with signatures checked against the TypeScript
schema generated by **0.166.0**:

- `thread/turns/list {threadId, limit: 1, sortDirection: "desc"}` obtains the
  newest Turn without hydrating the entire transcript.
- `turn/interrupt {threadId, turnId}` stops that in-progress Turn.
- `thread/archive {threadId}` closes and archives the selected conversation
  while retaining its history. It does not signal the shared server.

These are explicit Operator actions through a connection already joined to a
trusted, loaded native thread. Observation and reconnection do not invoke them.
The proxy fixtures check scoping, interrupted outcomes, queued controls,
rejected operations and connection loss before acknowledgement. They do not
establish real TUI behavior; those checks remain manual acceptance checks.


## 10. Follow-up Turns on the shared server ✅

Measured on 2026-11-21 against the **0.171.0** managed server; the CLI on the
Operator's machine was 0.166.0, and the two upgrade separately (`codex app-server
daemon version`). A private stdio `app-server` ran with a scratch `CODEX_HOME`
and a local Responses stub; nothing reached a real model. The full protocol,
including experimental methods, comes from
`~/.codex/packages/app-server-daemon/current/bin/codex app-server generate-ts --experimental`.
Used by [ADR-0025](../adr/0025-terminal-sessions-continue-through-one-writer.md).

**What `turn/start` does.**
- Its answer comes before `turn/started`, 4–51 ms earlier in every run. The
  answer already names the new Turn's id.
- `clientUserMessageId` comes back as `clientId` on the `userMessage` item.
  - Live, it is on that item in `item/started` and `item/completed`.
  - Stored, it is in `thread/turns/list` with `itemsView: "full"` and in
    `thread/read`, including after a restart.
  - It is not in the answer itself or in `turn/started`.
- While a Turn is in progress, `turn/start` steers it. The answer names the same
  Turn, no `turn/started` follows, the input appears as a `userMessage` under that
  Turn, and the model request is restarted with it appended. Nothing in
  `turn/start` asks for "only if idle", so a writer must check the latest Turn
  itself.
- `turn/steer` requires `expectedTurnId`. A mismatch fails with
  `expected active turn id … but found …`, and an idle thread with
  `no active turn to steer`. Boss Agent does not use it.
- `thread/queue/add|list|start|update|delete|reorder` exist only as experimental
  methods. Their draining was not measured, and Boss Agent does not use them.

**Loading and unloading threads.**

| Situation | What the server does |
|---|---|
| `thread/resume {threadId, excludeTurns: true}` on a thread that is not loaded | Loads it from disk, sends `thread/status/changed`, and lists it in `thread/loaded/list`. Its answer includes `model`, `reasoningEffort`, `approvalPolicy`, `sandbox` and `collaborationMode`; anything the thread does not keep comes from the server's configuration. |
| `thread/turns/list` on a thread that is not loaded | Works. |
| `thread/archive` on a loaded thread | Unloads it, sends `thread/archived` and `thread/status/changed`, and no `thread/closed`. |
| `thread/unarchive` and then `thread/resume` | Both work. |
| `thread/unsubscribe` | Answers `unsubscribed`. The thread stays loaded for `thread_unload_delay_secs` (60 s by default), then unloads with `thread/closed`. |

**Consequence.** A terminal thread's messages can go through the server that
writes it. Its terminal may be open, closed or killed, because the server loads
the thread on request. Boss Agent sends only while the thread is at rest, and reads
its latest Turn immediately before writing. It journals each message before
writing it, and a message whose write it cannot confirm waits for the Operator.

## 11. Side chats: `thread/fork` from another process ✅

Measured on 2026-11-26 against **0.166.0** (Boss Agent's own here) and **0.172.0** (the managed server's), each a private stdio `app-server` with a scratch `CODEX_HOME` and a local Responses stub. Nothing reached a real model. Used by [ADR-0027](../adr/0027-btw-opens-a-side-chat-a-fork-of-the-task.md).

**The request.** `thread/fork {threadId, cwd, approvalPolicy, sandbox, model?, config?}` copies a thread into a new one and answers like `thread/start`. Other params:
- `lastTurnId`: forks only through a Turn, which may not be in progress.
- `ephemeral`: forks a thread that is never saved.
- `attachToSource`: hides the fork from ordinary lists.
- `developerInstructions`.

`thread/inject_items {threadId, items}` appends raw items to a thread's model-visible history. Codex's own `/side` and `/btw` use both calls: an ephemeral or attached fork, its side-conversation policy as developer instructions, then injected boundary items (`codex-rs/context-fragments/src/side_conversation.rs`).

| Check | 0.166.0 | 0.172.0 |
|---|---|---|
| Process A ran a Turn in its thread; process B sent `thread/fork` for it | Forked. B held the writer lock of the new thread only. | Same |
| The Turn A was running | Copied as `interrupted`, followed by Codex's own `<turn_aborted>` note ("The user interrupted the previous turn on purpose…"). | Same |
| A's Turn, and its next one | Completed normally. Neither request held the fork's words. | Same |
| A restarted and resumed its thread while B held the fork | Resumed. | Same |
| B restarted and resumed the fork | Resumed, with the copied history and the fork's own Turns. | Same |
| `attachToSource: true` from B while A held the thread | Refused: `thread … already has an active writer`. Attaching writes to the source. | — |
| B sent `thread/resume` instead, to a thread whose own process had exited (2026-11-24, PR #142) | B took `thread-writer-locks/<id>.lock`, and A's next resume failed with `already has an active writer` until B let go. | Same |
| The fork's name and preview | Its source's name; an empty preview. Once the fork has a Turn, its preview is that Turn's first user message. | Its source's name and preview |
| A 0.166.0 B forking a thread written by a 0.172.0 A | Forked and ran. | — |

**Consequence.**
- **Fork from the Session's own adapter.** A side chat's own adapter can fork in its own `app-server`. Unlike `thread/resume`, a fork takes no lock on its source. So the task's server keeps the thread, mid-Turn or not.
- **`attachToSource` is never sent.**
- **Titles.** A fork's inherited name and preview are not its Title.
- **The boundary.** Mid-Turn, Codex's own note says the user interrupted the copied Turn. Boss Agent's boundary, in the side chat's first message, says the task goes on elsewhere.

## 12. Pictures as input (0.166) ✅

Read on 2026-12-03 from the TypeScript bindings `codex app-server generate-ts`
writes for **0.166.0**, with no model call. `turn/start` and `turn/steer` take
`input: UserInput[]`, where `UserInput` is `text` (`text`, `text_elements`),
`image` (`url` or `fileId`, optional `detail`), `localImage` (`path`, optional
`detail`), `audio` (`url`), `localAudio` (`path`), `skill` (`name`, `path`) or
`mention` (`name`, `path`). Boss Agent sends a picture the Leader keeps as
`localImage` ([ADR-0035](../adr/0035-files-go-to-the-leader-that-runs-the-agent.md)),
after the text item, and leaves the text item out when there are no words.

Through Boss Agent's Codex adapter, with an isolated `CODEX_HOME` and a local
Responses stub, a `localImage` reached the model as an `input_image` data URL with
`detail: "high"`, between `<image name=[Image #1] path="…">` and `</image>` text
items. A file that is not a valid PNG became the text "image content omitted because
it could not be processed", and the Turn still ended normally. On 2027-01-01 a 24.3 MiB
PNG (3400×2500, noise) reached the model as a PNG of 11 MiB in base64, and a 19.4 MiB JPEG
(8160×6120) as 0.28 MiB.
