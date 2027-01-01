# Claude Code control surfaces — verified findings

## 2026-11-04: plan approval and the hook deadline in an owned terminal

Two Hub-started Claude Sessions stalled: the Operator approved a
plan from the page, the hook delivered the allow, and nothing followed. The
native transcript had no result for the `ExitPlanMode` call and the processes
stayed alive for hours. Separately, an Approval left for ten minutes ended its
owned terminal with "native request ended without confirmed progress".

Both were reproduced with real Claude Code **2.1.316** driven by the production
`ClaudePtyAdapter` and hook binary, in an isolated configuration, against a
local Messages fixture. No paid model endpoint was used.

**A bare allow does not answer the plan dialog.** With the call parked on
PermissionRequest, the hook's `{"behavior":"allow"}` was parsed and validated
("returned permissionDecision: allow" in `--debug-file`), yet the terminal kept
showing *Exit plan mode?* and sent no further model request. Adding a
`setMode` update, with `manual`, `default` or `acceptEdits`, changed nothing.
The binary explains it: in the interactive path an allow is dropped for a tool
that requires user interaction unless it is `ExitPlanMode` or `AskUserQuestion`
**and** the hook supplies `updatedInput`. Restating the call's own input as
`updatedInput` made the same allow work: planning ended, the tool result read
"You have exited plan mode", a following write asked for approval as in manual
mode, and the Turn completed. This held with and without a plan file (the
"Ready to code?" variant), and a deny carrying revision feedback still worked
before a second, approved plan.

**The 600 s is a default.** The binary computes a command hook's deadline as
`timeout * 1000` when the hook object has a `timeout`, and otherwise as
`600000`. With `"timeout": 604800` on the PermissionRequest hook, a Bash
Approval in `manual` mode was parked at 10:05:17 and answered at 10:16:17: the
same hook process received the allow after 660.0 s, Claude logged it as
"finished with status 0 (660088ms)", the command ran, and the Turn completed.
No `hook_cancelled` or `timedOut` record appeared. Owned terminals now set that
timeout on PermissionRequest and Elicitation (ADR-0019); the seven days is not
itself measured beyond these eleven minutes, and a JavaScript timer bounds any
such value below 2^31 ms. Terminal-origin hooks keep the 600 s default of §2.1.

All probe processes, configuration directories and sockets were removed.

## 2026-11-02: native PTY progress and Stop aggregation without paid model calls

Real Claude Code **2.1.316** ran in an isolated configuration against a local
HTTP fixture implementing the Messages streaming endpoint. Only synthetic text
was returned; no paid model endpoint was used. A Stop hook exited 2 on its first
invocation, then accepted the continuation. Both native Stop invocations and two
`system` / `stop_hook_summary` transcript records were observed. The first had
nonempty `hookErrors`; the second had empty errors and context. Both reported
`preventedContinuation: false`: that field means `continue:false` stops further
work, not that an ordinary blocking Stop hook has finished the Turn.

The production `ClaudePtyAdapter`, using the real Boss Agent hook binary and that
local endpoint, then submitted two queued prompts in one native terminal.
Both confirmed their input, delivered one complete MessageDisplay text each,
and finished without an error. In explicitly selected `manual` mode, a synthetic
Bash tool call (`node -e` printing a fixture marker) then reached PermissionRequest;
the hook's allow executed it and its output reached the local model fixture.
A synthetic AskUserQuestion call reached the existing clarification conversion,
and its selected `Spaces` answer reached the next model request. Four Turns
finished in the same owned terminal.

With no selected mode, this installation used native auto mode: simple `printf`
ran without asking, while a Node command opened a gateway classifier-billing
notice **before** PermissionRequest. This is a native setup dialog, not an
approval hook. The probe did not accept it automatically. Production preserves
the native default; setup must cover these later dialogs too, and the current
chat cannot answer them.

This establishes native transport, hook conversion and the internal aggregate
shape, not a provider's model decisions, phone delivery or the long approval
deadline. Unknown aggregate shapes abstain and eventually
stop with a diagnostic. All probe processes and scratch files were removed.

## 2026-11-02: interactive input before a model call

An isolated real Claude Code **2.1.316** ran in `node-pty` with a headless
terminal answering terminal queries. A SessionStart hook confirmed that inline
hooks were active; a UserPromptSubmit hook recorded each prompt and exited 2,
blocking every submission before model execution. Three independent terminals
confirmed ordinary text, multiline Chinese with a tab, and literal dollar and
backtick characters. Bracketed paste followed by a separate Enter after 100 ms
delivered the expected text. The native paste handler expands each tab to four
spaces. A blocked submission retains its input draft; a later paste appends to
it, so the production adapter stops on failed confirmation instead of retrying.

The controlled probe disabled filesystem setting sources and copied only its
required provider environment into its own configuration. This avoided an
external-instruction import confirmation inherited from the repository above
the scratch folder. Production retains native settings and never accepts login,
workspace trust or external imports automatically. Each probe used the existing
`claudeSandbox` isolation pattern, and all processes and scratch files were
removed afterwards. This is input verification, not a real model Turn or a
phone/approval acceptance run. The default task transport is now recorded in
[ADR-0019](../adr/0019-claude-tasks-via-pty-hooks.md).

---

Claude Code **v2.1.266**, Agent SDK **v0.3.282**. Everything marked ✅ was **observed by running it**, not read in docs. Re-verify after any Claude Code upgrade; several of these are not public contracts.

---

## 1. Multi-Turn over one process ✅

```bash
claude -p --input-format stream-json --output-format stream-json --verbose --model haiku
```

Input envelope, one line, newline-terminated:

```json
{"type":"user","message":{"role":"user","content":[{"type":"text","text":"..."}]},"parent_tool_use_id":null,"session_id":"placeholder"}
```

`session_id` in the input is ignored; the CLI assigns its own and reports it back.

**Observed:** 3 Turns on one stdin pipe, **same `session_id` throughout, no `--resume` needed**, context carried across Turns. Each Turn re-emits its own `system/init` *and* its own `result`; `num_turns` resets to 1 per user message — it counts Turns *within* a request, not the session. The process idles indefinitely with stdin open and exits cleanly (code 0, ~0.3 s) only when stdin closes.

**First Turn ≈ 6 s. Turns 2 and 3 began responding in ≈ 80 ms.** That gap is the entire argument for a resident Daemon.

⚠️ In this mode `--permission-prompts` defaults to `host` with no host attached, so anything needing permission is auto-denied and `PermissionRequest` never fires. See §3.

## 1a. Streaming and interrupting a Turn ✅

Measured 2026-09-28 against **2.1.283**, over the same stream-json pipe as §1.

**Partial messages.** `--include-partial-messages` adds raw API streaming events as
`{"type":"stream_event","event":{...},"parent_tool_use_id":null,"session_id":...}` —
`message_start`, `content_block_start`, `content_block_delta`
(`delta: {"type":"text_delta","text":"…"}`), `content_block_stop`, `message_delta`,
`message_stop`. The whole `assistant` message is still emitted afterwards, so the
deltas are purely additive: a reader that ignores them sees exactly what it saw before.
A subagent's stream carries its parent's `parent_tool_use_id`, which is how its prose
is told apart from the Session's.

**Interrupt.** Written on stdin mid-Turn:

```json
{"type":"control_request","request_id":"r1","request":{"subtype":"interrupt"}}
```

| Interrupted while | What happened |
|---|---|
| streaming prose | `control_response` `{"subtype":"success","request_id":"r1","response":{"still_queued":[]}}` in ~50 ms; the partial `assistant` message; a `user` line `[Request interrupted by user]`; then `result` with `subtype: "error_during_execution"`, `is_error: true`, `terminal_reason: "aborted_streaming"` |
| a running Bash tool | the tool is stopped (`task_notification` `status: "stopped"`), its `tool_result` is a rejection, then the same `result`, `terminal_reason: "aborted_tools"` |
| a parked `PermissionRequest` hook | **the hook is sent SIGTERM** within ~2 s, `permission_denied` is reported, then the same `result` |
| nothing (idle) | `control_response` success, and **no `result` line** |

In every mid-Turn case **the process stays warm**: the next prompt on the same pipe ran
normally. So an interrupt ends a Turn exactly once, through the ordinary `result`, and
must only be sent while a Turn is in flight — an idle one produces no line to wait for.

For Boss Agent: the parked hook dies, so the Daemon retires the Approval itself, *before*
interrupting, with its own reason (`interrupted`) rather than letting it be inferred
from a bare EOF. Pinned by the second case in `BOSS_SMOKE=1`.

---

## 1b. Model and settings discovery without a Turn ✅

Measured 2026-11-01 against **2.1.316**, in an isolated `CLAUDE_CONFIG_DIR` built
with `packages/cli/src/claude-sandbox.ts`. No user message or title request was
sent, so these checks did not call a model.

Start the same stream-json transport with `--no-session-persistence`,
`--strict-mcp-config --mcp-config '{"mcpServers":{}}'` and
`--settings '{"disableAllHooks":true}'`. The last two isolate discovery from
Startup hooks and MCP processes while retaining native model/settings resolution.

```json
{"type":"control_request","request_id":"models","request":{"subtype":"initialize"}}
{"type":"control_request","request_id":"settings","request":{"subtype":"get_settings"}}
```

Both answer with `control_response`, `response.subtype: "success"` and the
matching `response.request_id`. The response payload is nested under
`response.response`. Unrelated `system/ui_invalidate` messages can arrive too.

- `initialize` returns `models`. Each observed entry supplied `value` (a native
  alias), `displayName`, `resolvedModel`, `supportsEffort`,
  `supportedEffortLevels` and `supportsAutoMode`. The default entry has
  `value: "default"` and reports its current resolved model. These are native
  capabilities, not a catalog to copy into Boss Agent. Entries may omit capabilities
  on older binaries, so absence must remain incomplete metadata.
- The same payload includes `current_permission_mode`. With isolated settings
  specifying `permissions.defaultMode: "acceptEdits"`, it returned `acceptEdits`.
- `get_settings` returns `effective`, `sources` and `applied`. In a second
  isolated run with `model: "sonnet"` and `effortLevel: "medium"`,
  `effective` retained those settings and the permission default. It also
  contains the gateway `env` block, so the raw object must remain inside the
  adapter. Account fields in `initialize` likewise never cross that seam.
- A run through `readClaudeOptions` with isolated SessionStart and project MCP
  launch markers created neither marker and no `.jsonl` transcript. It returned
  the configured model, effort and native permission mode.
- Closing stdin ended the process without a prompt, assistant message or Turn
  result. The adapter bounds discovery and escalates shutdown for a stuck binary;
  fixture tests cover both hung discovery and a process that ignores termination.

This verifies metadata discovery on 2.1.316. It does not re-verify the real
token-spending interaction suites for that release.

---

## 2. Hook blocking ✅

**There is a default cap, and it is ~600 s.** A hook slept **400 s** and was not killed; its output was still honoured. That was originally recorded here as "no enforced default timeout" — wrong, because 400 s is *below* the cap. A parked `PermissionRequest` hook is cancelled at **≈599.8 s**, measured twice (see §2.1).

`timeout` is opt-in, **in seconds**, and must sit on the **hook object**:

```json
{"type":"command","command":"...","timeout":10}
```

On the **matcher** it is silently ignored (observed: a 30 s hook with `timeout:10` on the matcher ran the full 30 s and its output was honoured). On a real timeout the transcript records:

```json
{"type":"hook_cancelled","hookName":"Stop","durationMs":10137,"timedOut":true,"timeoutMs":10000}
```

**Consequence:** a hook can park on a remote human for **up to ~10 minutes**, not indefinitely. This is the mechanism the whole product rests on, and it has a ceiling we do not control.

### 2.1 The ~600 s hook cap

Measured 2026-09-27 and 2026-09-28 against Claude Code 2.1.266. Found in use, not
by experiment: an Approval left unanswered died on its own. Reproduced in isolation, and then in a terminal, afterwards.

| Run | Environment | Hook survived |
|---|---|---|
| Live | real bot, real Telegram, systemd Daemon | **599.4 s** |
| Isolated | temp socket and db, `connector: "none"`, no Telegram at all | **599.8 s** |
| Interactive | real TTY under `tmux`, Terminal-origin, TUI prompt on screen throughout | **598.7 s** |
| Interactive, again | same, repeated | **598.6 s** |

All four end identically, from the Daemon's side:

```
hook_audit: parked → abstain_socket_closed ("hook socket closed before a decision")
approvals:  outcome "abandoned", decided_by null
```

Nothing on the Boss Agent side can account for it. In the isolated run
`approvalHardCapMs` was `null`, `orphan-watch` carries no timer (it only polls
ancestor liveness every 2 s), and no `timeout` was set on the hook object — the
spawned command line confirms it. So the limit is the agent's.

The binary corroborates the mechanism: hooks are cancelled through an abort signal
and yield `hook_cancelled` with `durationMs` and `timedOut`, as
`{succeeded: false, blocked: false}`. Under `--permission-prompts none` a request
with no answer and `blocked: false` is a hard deny, which is what the agent then
reports — it told the Operator "Bash isn't permitted in this session, and there's no
approval surface here", having no way to know its hook had been cancelled beneath it.

**What this costs.** For a **daemon-origin** Session the Approval is simply lost at
ten minutes: the agent is denied a tool nobody refused, and the Operator's card is
still sitting unanswered on their phone. That part is observed.

For a **terminal-origin** Session the cap applies just the same — it is the agent's
timer, not a mode — **but the prompt survives it.** Measured twice in a real terminal,
with a real agent and nobody answering from either direction: the hook was cancelled at
598.7 s and 598.6 s, the TUI prompt was still on screen afterwards, nothing had run, and
pressing `1` then ran the command. So the surface was live rather than a stale render,
and ADR-0004's second branch holds under a cancellation the platform performs itself and
not only under a Daemon or hook somebody killed. That was previously an expectation, and
was worth not assuming: the same assumption is what made the 400 s figure wrong.

⚠️ **A cancelled hook cannot audit itself.** It is killed, not asked to stand down: its
own audit file stops at `parked`, and `abstain_socket_closed` exists only in the
Daemon's record. Anything that reads the hook's file log to decide whether a hook
abstained will conclude it never did — which is a second argument for the Daemon
keeping a record of its own (ARCHITECTURE §4.6).

Pinned by two suites, which fail with the measured death time rather than passing on a
moved cap: `packages/cli/src/hook-park.test.ts` (`BOSS_PARK=1`) headlessly, and
`packages/cli/src/tty.test.ts` (`BOSS_TTY=1 BOSS_TTY_PARK=1`) in a terminal, where
what is asserted is the fallback rather than the number — nothing may run unanswered,
and the prompt must still work afterwards. Not bisected below 400 s or above 600 s; the
four measurements agree closely enough that the constant is evidently 600 000 ms, but
that is inference, not observation.

---

## 3. `PermissionRequest` ✅

### Gating — two conditions, both required

1. `--permission-prompts none` on the bare CLI. At the default `host` with no SDK host attached, the CLI short-circuits to deny **without consulting `PermissionRequest` hooks at all** — only `PreToolUse` fires.
2. Ambient config must actually *ask*. The hook only fires when the request would otherwise need a human. With nothing asking, tools are auto-approved and the hook is never invoked. Force it with `"permissions": {"ask": ["Bash"]}`.
   **Superseded on 2.1.283.** With no permission rules at all, headless in `default` or `manual` mode, a Write and a Bash call both reached the hook. In `acceptEdits` only the Bash call did, and in `auto` neither did. The hook fires wherever the *mode* would have asked, so Boss Agent no longer injects an ask-list ([ADR-0011](../adr/0011-boss-agent-makes-no-decisions.md)).

Fires in: interactive TUI, Agent SDK `query()`, bare CLI with both conditions met.

### stdin payload (captured verbatim)

```json
{"session_id":"680b3559-…","transcript_path":"/root/.claude/projects/-tmp-hooktest2/680b3559-….jsonl",
 "cwd":"/tmp/hooktest2","prompt_id":"d36bea2a-…","permission_mode":"default",
 "hook_event_name":"PermissionRequest","tool_name":"Bash",
 "tool_input":{"command":"echo HELLO","description":"..."},
 "permission_suggestions":[{"type":"setMode","mode":"acceptEdits","destination":"session"}]}
```

**No `tool_use_id`.** `PreToolUse` gets one and fires ≈200 ms earlier; `PermissionRequest` does not. Correlate on `session_id` + `prompt_id` + tool input, or capture the id from the preceding `PreToolUse`.

### Response schema (authoritative — dumped by the CLI's own validator)

```json
{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}
{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"..."}}}
```

`allow` also accepts `updatedInput`, `updatedPermissions`. `deny` also accepts `interrupt`.

⚠️ **This is not `PreToolUse`'s shape.** `permissionDecision` / `permissionDecisionReason` fail validation here and silently degrade to deny.

⚠️ **`exit 2` is NOT a blocking deny for `PermissionRequest`**, and its stderr is **not** surfaced to the model — it is treated identically to exit 1. The familiar "exit 2 blocks, stderr becomes the reason" contract applies to `PreToolUse` only. Verified by running the same script on both events.

### It races the local human, and first responder wins ✅

| Test | Result |
|---|---|
| hook `allow` instant vs `canUseTool` deny instant | hook **lost** |
| hook `allow` instant vs `canUseTool` deny at +6 s | hook **won** |
| hook `deny` instant vs `canUseTool` allow at +6 s | hook **won** |
| hook `deny` at +40 s vs `canUseTool` allow at +90 s | hook **won at +40 s** |

In a real interactive PTY, the TUI prompt `Do you want to create pty.txt? ❯1.Yes 2.… 3.No` appeared on screen and was **auto-dismissed** when the hook denied 8 s later. No keystroke was sent; the file was never created.

Re-verified through Boss Agent's own hook, Daemon and socket rather than a standalone script — see §4. The important structural detail: **in a terminal the local prompt is drawn while the hook is still parked**, so the two answerers genuinely coexist. A Terminal-origin Approval can therefore be answered from the phone *or* from the keyboard, and whoever is first wins. That is by design, not a leak: the local human is not locked out of their own terminal.

---

## 4. Hook death semantics ✅ — the security property

| Case | Tool outcome |
|---|---|
| exit 1, no stdout | DENIED |
| exit 2 + stderr | DENIED; stderr not shown to model |
| **SIGKILL while blocked** | **DENIED**, exit 137. Tool did not run. |
| exit 0, garbage stdout | DENIED ("treating as plain text") |
| exit 0, unknown `behavior` | DENIED, schema validation error, `outcome=error` despite exit 0 |
| exit 0, nothing written | DENIED, silent clean abstain |
| **crashed hook + sibling hook returning `allow`** | **tool RAN**, both orderings |

**A dead hook abstains. It does not fail closed and it does not veto a sibling's allow.** Every failure above showed `decision_reason_type: "asyncAgent"` ("no approval surface"), i.e. the deny came from `--permission-prompts none`, not from the hook.

Safety comes from a structural property instead: **`PermissionRequest` only fires when the request already requires a human.** So the post-crash fallback set is exactly `{hard deny (headless), prompt the human (interactive)}` — never silent execution.

Both halves of that fallback set are now observed. The headless half is the table above; the interactive half is next.

### The interactive half, observed ✅

The table above was measured headlessly, where `--permission-prompts none` means there is no approval surface to fall back *to* — so "prompt the human" remained an inference. It no longer is. A real interactive `claude` was run in a terminal allocated by `tmux`, with Boss Agent's own hooks installed in `.claude/settings.local.json`, `"permissions": {"ask": ["Bash"]}`, and a real Daemon holding the socket. The Session was Terminal-origin throughout; nothing was spawned by us.

| Experiment | Observed |
|---|---|
| hook parked, nobody answering | TUI prompt **and** parked hook coexist. Held **102 s** with the prompt on screen and the hook alive. |
| **the same, past the ~600 s cap** | The hook is cancelled at **598.6 s** — §2.1's cap is not a headless-only timer. **The prompt stays on screen**, nothing had run, and pressing `1` afterwards ran the command. The Daemon records `parked → abstain_socket_closed` and retires the Approval as `abandoned`; the hook's own file log stops at `parked`, because a cancelled hook is killed rather than asked to stand down. |
| remote `deny` at +8 s | prompt **auto-dismissed in ~3 s**, no keystroke. TUI records `⎿ Denied by PermissionRequest hook`. Command never ran. |
| remote `allow_once` at +6 s | prompt **auto-dismissed in ~2 s**, no keystroke. `⎿ Allowed by PermissionRequest hook`. Command ran. |
| **Daemon killed while the prompt is up** | hook logs `abstain_socket_closed` and exits 0 with empty stdout. **The prompt stays on screen.** Nothing ran. Pressing `1` then ran the command — so the surface was live, not a stale render. |
| **hook SIGKILLed while the prompt is up** | Daemon retires the Approval as `abandoned`. **The prompt stays on screen.** Nothing ran. Pressing `1` then ran the command. |
| `Stop` hook in a real terminal | fires per Turn; produced exactly one Settled report per Turn, including the Turn that ended in a deny. |

**The security property holds in the terminal:** when Boss Agent dies, the decision falls back to the human at the keyboard rather than to nobody, and never to silent execution. It holds under the agent's own ten-minute cancellation too, which matters more than the killed-Daemon case because it needs nobody to do anything at all — it is simply what happens when the Operator's phone is face-down for eleven minutes. The cost is the honest one — a remote decision and a local keystroke race, and either can win.

Pinned as a test, because none of this is a contract: `BOSS_TTY=1 node --test packages/cli/dist/tty.test.js` (`packages/cli/src/tty.test.ts`). Run it with the smoke test after every Claude Code upgrade. The cap case is gated again behind `BOSS_TTY_PARK=1`, because it takes eleven minutes of deliberately doing nothing.

⚠️ Two harness details that cost real time, recorded so nobody rediscovers them. **A prompt typed with `tmux send-keys` followed by `Enter` is read by the TUI as a paste and the `Enter` is swallowed** — the text sits in the input box, unsent, and the test simply times out with a screen that looks correct. Pass the Turn as a launch argument (`claude '<prompt>'`) instead; keystrokes are for single keys. And **a `tmux` server inherits the environment of whichever client starts it**, so a test that reuses the Operator's existing server may run the agent without credentials; use a dedicated `-L` socket.

### Process cleanup ✅

| Parent signal | Hook subprocess |
|---|---|
| `SIGTERM` to `claude` | whole tree **reaped**, including grandchildren |
| `SIGKILL` to `claude` | **ORPHANED** — reparented to PID 1, still running at t+25 s, ran its full sleep |

The hook must watch for its parent's disappearance and exit.

### Observability gap ✅

A dying `PermissionRequest` hook is **invisible in the persisted transcript**. Grepping the session JSONL across five failure cases found zero mentions of `PermissionRequest`, zero exit codes, zero stderr. The only record is an ephemeral `hook_response` stream event requiring `--output-format stream-json --include-hook-events`.

`--debug hooks` is barely better — an exit-1 crash and a successful-but-non-JSON response produce identical output:

```
[DEBUG] executePermissionRequestHooks called for tool: Bash
[DEBUG] Hook output does not start with {, treating as plain text
[DEBUG] Bash tool permission denied
```

**You cannot reconstruct hook health from Claude Code's own records.**

---

## 4a. Clarifications — the agent's own questions ✅

Measured 2026-09-28 against 2.1.266. ARCHITECTURE §6 deferred Clarification handling pending
a "`Notification` / `Elicitation` hook mapping". **Neither of those is the surface.**

### `Elicitation` is MCP-only

(Measured end to end on 2.1.283 in §4b, where it is forwarded.) It is a real hook event in 2.1.266, with a real answer channel —
`{hookSpecificOutput:{hookEventName:"Elicitation", action:"accept"|"decline"|"cancel",
content}}` — and its own description says what fires it: *"Fired when an MCP server
requests user input. Hooks can auto-respond (accept/decline) instead of showing the
dialog."* Input carries `mcp_server_name`, `message`, `mode`, `requested_schema`. There
is an `ElicitationResult` event too, for observing or overriding the answer on its way
back. Useful, and **unrelated to Claude asking a question itself.**

### Claude's own questions arrive as `PermissionRequest` for `AskUserQuestion`

| Environment | Observed |
|---|---|
| `claude -p` (headless) | **The tool does not exist.** The model replies that it has no `AskUserQuestion` tool and asks in prose instead. So a Daemon-origin Session cannot raise a Clarification at all. |
| interactive TUI | The tool exists, `PermissionRequest` fires with `tool_name: "AskUserQuestion"`, **and the dialog is drawn while the hook is parked** — the same coexistence as a permission prompt (§3). `Notification` also fires, with `notification_type: "permission_prompt"`. |

`tool_input` carries the whole question, which is what makes a remote card possible:

```json
{"questions":[{"question":"Do you prefer tabs or spaces for indentation?",
  "header":"Indentation","multiSelect":false,
  "options":[{"label":"Tabs","description":"Use tab characters for indentation"},
             {"label":"Spaces","description":"Use spaces for indentation"}]}]}
```

`permission_suggestions` is `null`, so there is no "always" to offer — correctly, since
an answer is not a permission.

### Answering it: `deny` carrying the answer ✅

The hook's only levers are `behavior: allow|deny` and `updatedInput`, and **neither
`allow` nor `updatedInput` can answer.** `allow` means *the tool may run*, and running
it draws the dialog and waits for the keyboard — observed, with the prompt still on
screen after the hook allowed. `updatedInput` rewrites the *question*, and the binary
validates that a rewrite "may relabel the questions but not change how many questions
there are / whether a question is multi-select / a question's options".

What does work is **`deny` with the answer in `decision.message`**, which reaches the
model as the tool result:

| Run | Deny message | Model's next words |
|---|---|---|
| one question | `The user says: use spaces.` | *"You picked spaces."* |
| two questions | `The Operator answered from their phone. Indentation: Spaces. Scope: Only new files. Treat this as their answer to the question you asked and carry on; do not ask again.` | *"You've chosen: Indentation: Spaces, Scope: Only new files. Done."* |

⚠️ **This is a deny wearing an answer's clothes, and it shows.** The TUI renders
`⎿ Error: <your message>` followed by `⎿ Denied by PermissionRequest hook`, and the
transcript records a denied tool call. It also shares ADR-0002's fragility: the model
is being *asked to interpret* text, not handed a structured answer, so the framing is
load-bearing — the explicit "treat this as their answer… do not ask again" wording is
what was tested and is what ships.

**Where this lives:** entirely inside `packages/hook/src/claude-schema.ts`. The Control
Protocol says `decision: "answer"` with the chosen labels, because that is what
happened; expressing it as a deny is a fact about Claude Code's hook schema and belongs
in the one component allowed to know that schema. If Anthropic adds a real answer
channel, one function changes.

---

## 4b. Elicitation — forms from MCP servers ✅

Measured 2026-09-28 against **2.1.283**, with a zero-dependency stdio MCP server whose one
tool sends `elicitation/create` (`packages/cli/src/eliciting-mcp.ts`). Claude Code
advertises `capabilities: {elicitation: {}}` at `initialize`, protocol `2025-11-25`.

**The payload**, verbatim apart from paths:

```json
{"session_id":"…","transcript_path":"…","cwd":"/tmp/spike","prompt_id":"…",
 "hook_event_name":"Elicitation","mcp_server_name":"eliciter",
 "message":"Which table do you want?","mode":"form",
 "requested_schema":{"type":"object","properties":{
   "size":{"type":"integer","title":"Party size","minimum":1,"maximum":12},
   "seating":{"type":"string","title":"Seating","enum":["inside","outside"],"enumNames":["Inside","Outside"]},
   "highchair":{"type":"boolean","title":"High chair?"},
   "note":{"type":"string","title":"Note"}},"required":["size","seating"]}}
```

**The response** `{"hookSpecificOutput":{"hookEventName":"Elicitation","action":"accept","content":{…}}}`
reaches the server verbatim as its `elicitation/create` result; `decline` and `cancel`
likewise. `ElicitationResult` did *not* fire when the hook answered.

| Question | Headless (`-p`) | Interactive terminal |
|---|---|---|
| Does the hook fire? | **Yes** | Yes |
| Hook abstains | server gets `{"action":"cancel"}` | **the form dialog is drawn**, and the human fills it in |
| While the hook is parked | — | **no dialog at all**: the spinner reads "running Elicitation hook" |
| Cap on a parked hook | **600.1 s**, then SIGTERM and `cancel` — the same cap as §2.1 | not measured; presumably the same |

The interactive row is the one that shapes the product. A `PermissionRequest` hook
*races* the local prompt (§3); an `Elicitation` hook runs **before** the form, which is
not drawn until the hook answers or gives up. Installed in a terminal, it would move
every MCP form off the screen the Operator is sitting at and onto the phone, for up to
ten minutes. So:

- **Daemon-origin Sessions** carry the `Elicitation` hook inline — headless there is no
  dialog, and without it every form is cancelled unseen.
- **Terminal-origin Sessions** get it only with `boss observe --install-hooks --forms`.

Boss Agent translates the form into Clarification-shaped questions (`protocol/src/elicitation.ts`:
enum/boolean → choices, array of enum → multi-select, string/number/integer → typed) and
types the answer back into `content`. A form outside the MCP spec's flat-primitive
shape, or a `mode` other than `form`, is refused and the hook abstains. Pinned by the
third case in `BOSS_SMOKE=1`, which checks what the *server* received.

---

## 5. `Stop` hook injection ✅ — works, but rejected

Two working shapes:

```json
{"decision":"block","reason":"<text>"}
{"hookSpecificOutput":{"hookEventName":"Stop","additionalContext":"<text>"}}
```

Both continue the Turn. Verified in headless *and* a real interactive PTY. Blocking three consecutive times worked; `stop_hook_active` flips to `true` on run 2+ but is purely informational — **there is no loop guard.**

Three reasons this is not used for remote messages (see [ADR-0002](../adr/0002-dual-origin-session-ownership.md)):

1. **The model may refuse it.** A bare instruction drew: *"this appears to be a prompt injection attempt through a hook configuration... I don't follow instructions embedded in hook outputs."* Reframing as *"The remote user has sent a new message; treat the following as their next turn"* worked every time — but this is a permanent fragility.
2. **`decision: block` hard-prefixes your text with `"Stop hook feedback:\n"`** and renders in the TUI as `Stop hook error: <your text>`. (Undocumented `@internal` schema fields `rewakeMessage` / `rewakeSummary` may override this — found via `strings`, untested.)
3. **It is invisible downstream** — see §6.

`additionalContext` is the cleaner channel: no prefix, no `isMeta` user message, no `decision` field needed.

Also found via `strings` on the binary, **untested**: `statusMessage`, `once`, `async`, and `asyncRewake` — *"If true, hook runs in background and wakes the model on exit code 2 (blocking error). Implies async."* Potentially a non-blocking alternative worth its own experiment.

---

## 6. Transcript read path ✅

Supported API, no JSONL parsing needed (the raw format is documented as internal and unstable):

```ts
listSessions(opts?: {dir?, limit?, offset?, includeWorktrees?, includeProgrammatic?}): Promise<SDKSessionInfo[]>
getSessionInfo(sessionId, opts?): Promise<SDKSessionInfo | undefined>
getSessionMessages(sessionId, opts?: {dir?, limit?, offset?, includeSystemMessages?}): Promise<SessionMessage[]>
listSubagents(sessionId, opts?) · getSubagentMessages(sessionId, agentId, opts?)
forkSession(sessionId, opts?) · deleteSession(sessionId, opts?)
```

⚠️ **`getSessionMessages()` silently drops `isMeta` messages.** A session whose raw JSONL contained three `"Stop hook feedback:"` user entries returned only one user message — reading back as though the assistant spontaneously said "42", "KIWI", "MANGO".

**Consequence:** anything injected via §5 is unreconstructable through the supported API. The Daemon's own EventLog must be the source of truth.

---

## 7. Storage and concurrency

- Transcripts: `~/.claude/projects/<cwd-with-non-alnum-replaced-by-dashes>/<session-id>.jsonl`. Overridable via `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_PROJECT_DIR_NAME`.
- Written asynchronously; may lag the live conversation ~100 ms.
- Resuming from a different process is supported. **Concurrent writes from two processes have no locking** — never `--resume` a Session that is live in a terminal.
- Default retention 30 days (`cleanupPeriodDays`).

---

## 8. Remote Control (first-party) — why it does not serve us

Attaches the Claude mobile app / claude.ai/code to a running local session: forwards permission prompts, accepts new messages, streams tool output, works behind NAT, pushes on "Claude decides" / "actions required", suppresses pushes via `CLAUDE_CLIENT_PRESENCE_FILE`. Server mode (`claude remote-control`) supports `--spawn same-dir|worktree|session` and `--capacity N`.

Hard exclusions, all three of which apply to this project's own environment:

- `ANTHROPIC_BASE_URL` ≠ `api.anthropic.com` — **support removed in v2.1.196** (it worked before).
- API keys not supported; requires claude.ai `/login`.
- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` disables the feature flags it needs.

Also excluded: Bedrock, Vertex, Foundry, any LLM gateway. No public API, no webhook for third parties, no self-hosted relay. Transcript is stored on Anthropic servers while connected.

**Undocumented:** whether a remote device can trigger new-Session creation in server mode, and whether claude.ai/code presents a unified multi-machine session list.

---

## 9. A terminal Session's turns and its end ✅

Measured on 2026-10-30 against Claude Code **2.1.283**, in a private `tmux -L` server with a
`CLAUDE_CONFIG_DIR` of its own whose only hooks recorded their ancestor chain with `ps`.
The `UserPromptSubmit` hook exited 2, so the prompt was refused and no model was called.

| Question | Observed |
|---|---|
| Who runs a hook | `claude` → `/bin/sh -c <command>` → the hook, for `SessionStart` and `UserPromptSubmit` alike. The agent is the hook's **grandparent**; its parent is a shell that exits with the hook. The agent's `comm` is `claude`. |
| `SessionStart` on launch | Fires with `source: "startup"` the moment the TUI is up, **before any prompt**. The Session is at rest, not working. |
| `UserPromptSubmit` | Fires on every prompt, before the model is called, with `session_id`, `cwd`, `prompt_id`, `permission_mode` and the prompt text. Exit 2 refuses the prompt and shows the hook's stderr; exit 0 with nothing on stdout adds nothing to the context. |
| `SIGKILL` to `claude` | **No `SessionEnd` fires.** Nothing tells the Daemon the Session is gone; only the process's absence does. |
| The agent's identity over time | `/proc/<pid>/stat` field 22 (start time in clock ticks) and `ps -o lstart=` both read it, so a reused pid is told apart from the agent. |

Read from the 2.1.283 binary rather than run, because each would cost a real Turn: it names a `StopFailure` hook event, which the hooks reference says fires instead of `Stop` when a Turn ends in an API error, and no hook at all for a Turn the user stops with Esc; it writes `[Request interrupted by user]`, or `[Request interrupted by user for tool use]`, into the transcript as a user entry when that happens. `CLAUDE_CODE_SHELL_PREFIX` can put a wrapper between the agent and every hook, so the agent is the nearest ancestor named `claude` (or `node`, for an install that runs as a script), not simply the hook's grandparent.

**Consequence.** A terminal Claude Session is at rest from `SessionStart` until a `UserPromptSubmit`, working until its `Stop`, and gone when its agent process is: the hook's grandparent, read while the hook waits for the Daemon's answer, and checked by pid and start time from then on. Observation uses only `kill(pid, 0)`. Explicit Operator Kill now verifies that same dedicated process before signalling it ([ADR-0016](../adr/0016-terminal-session-lifecycle-controls.md)); observation and Daemon shutdown do not request that action.

### Codex 0.166.0 is different ✅

The same recording hooks, in a `CODEX_HOME` of its own (hooks trusted in that sandbox only), with one real one-word Turn:

| Question | Observed |
|---|---|
| Who runs a hook | The TUI (`codex`) drives a shared **`codex app-server --managed-daemon`**, and that process runs the hooks directly. The hook's parent is the app-server, not the TUI. |
| `SIGKILL` to the TUI | **No `SessionEnd`.** The app-server lives on, reparented to PID 1, and would run the next TUI's hooks too. |
| `SessionStart` | Fires with the first prompt (`source: "startup"`), immediately before that prompt's `UserPromptSubmit`. |
| `UserPromptSubmit` and `Stop` | **Both fire**, each carrying `turn_id`; exit 2 on `UserPromptSubmit` refuses the prompt (`Blocked by hook`). The binary also names `last_assistant_message` and `stop_hook_active` for `Stop`. This supersedes "Codex has no `Stop`" ([codex-app-server.md §7](./codex-app-server.md#7-hooks-)) for 0.166.0. |

**Consequence.** A terminal Codex Session's turns can be followed from 0.166.0, but its end cannot be read from a process: the hook's ancestors outlive it. Its end is still only its `SessionEnd`.

---

## 10. The session register (2.1.321) ✅ — who else has a conversation open

Measured on 2026-11-21 against Claude Code **2.1.321**. Each run used a sandbox
`CLAUDE_CONFIG_DIR` built like `claudeSandbox()`, a local Messages stub, prompts
held by recording hooks, and a private `tmux -L` server. No model call left the
machine. Used by [ADR-0025](../adr/0025-terminal-sessions-continue-through-one-writer.md)
to decide when the Runtime may resume a conversation a terminal started.

**Where it lives.** Every interactive process, and every `claude -p`, writes
`<CLAUDE_CONFIG_DIR>/sessions/<pid>.json` with a sibling `<pid>.<hash>.key`. With
the default directory that is `~/.claude/sessions/`.

**The record.** Its fields are `pid, sessionId, cwd, startedAt, procStart,
version, peerProtocol, peerFeatures, kind, entrypoint, pidDomain,
messagingSocketPath, name, status`.
- `procStart` is a string equal to `/proc/<pid>/stat` field 22.
- `pidDomain` is `linux:<machine-id>:pid:[<namespace inode>]`.
- `entrypoint` is `cli` for a terminal and `sdk-cli` for `-p`.
- `messagingSocketPath` is under `$XDG_RUNTIME_DIR/cc-socks/`. Boss Agent never opens
  it or the key file.

**Lifecycle.**

| Event | Register |
|---|---|
| `/exit` | The record, the key and the socket are removed. SessionEnd `reason: prompt_input_exit`. |
| `kill -9` | The record and the key stay, still `status: idle`. No SessionEnd. The next start in that directory sweeps them. |
| `/clear` | The same file's `sessionId` is rewritten to the new conversation. pid, `procStart` and name stay. |
| `claude --resume <id>` | Keeps the same id. No dialog before SessionStart once the folder is trusted. |
| Two `--resume <id>` at once | Both start and both record that id. **Claude Code does not prevent a second writer.** |
| `claude agents --json` | Lists the records of its own directory only. |

**Permission modes in hooks.** `permission_mode` appears in UserPromptSubmit,
Stop and PermissionRequest, and never in SessionStart or SessionEnd. So a
conversation that never had a prompt reports none.

| Launch | Hook value |
|---|---|
| No flag | `auto`, now Claude Code's own default |
| `--permission-mode default` | `default`. Not listed in help, but accepted. |
| `--permission-mode manual` | `default` |
| `acceptEdits`, `plan`, `dontAsk`, `bypassPermissions` | Each its own name |

Bypass shows a blocking warning before SessionStart until it has been accepted
once. Accepting it writes `skipDangerousModePermissionPrompt: true` to that
configuration's settings, so a conversation already run in Bypass resumes
without it.

**Models.** SessionStart names the model only when `source` is `startup`. A
resumed, cleared or `-p` session names none.
- The value is the resolved id. `--model sonnet` reports `claude-sonnet-5-5`.
- A suffix such as `opus[1m]` is not echoed.
- Passing the reported id back with `--model` was accepted.

**Consequence.** The register can say whether any process still has a
conversation open, provided `procStart` is verified, because it outlives a killed
process. Boss Agent's check fails closed: a live record it cannot read, a matching
record from another pid namespace, or no register and no proof that the terminal
process exited. Claude itself allows two writers, so the check is the protection.

---

## 11. The background registry in SubagentStop (2.1.321) ✅

Read from the Claude Code **2.1.321** binary on 2026-11-22. It was checked against
the order of real hooks, from a hook audit log and from Hub events of a Node running
2.1.322. No model call was made for it. Used by [ADR-0019](../adr/0019-claude-tasks-via-pty-hooks.md) to
take a finished child out of the background count.

**One builder for Stop and SubagentStop.** Both hooks get `background_tasks` and
`session_crons` from the same function, at the end of a query loop. SubagentStop
adds `agent_id`, `agent_type`, `agent_transcript_path`, `last_assistant_message`
and `stop_hook_active`. SubagentStart carries only `agent_id` and `agent_type`,
and no registry.

**The entries.** `background_tasks` lists only work in flight.
- Its status is `running` or `pending`.
- A task whose `isBackgrounded` is false is left out, so a foreground subagent is
  never listed.
- Each entry is `{id, type, status, description}`. By type it adds `command`
  (shell), `agent_type` (subagent), `server` and `tool` (monitor, MCP task) or
  `name` (workflow).
- A subagent task's `id` is its agent id, the value SubagentStart and
  SubagentStop send as `agent_id`.

**The order.** A child's SubagentStop runs in the child's own loop, before the
task is marked finished, so the child's own entry still reads `running`. The
parent's wake-up came next. In three observed wake-ups, UserPromptSubmit
followed SubagentStop by 115–264 ms. One Node received the two
hooks' frames the other way round, 29 ms apart.

| Moment, one Session on 2026-11-21 | Registry count |
|---|---|
| The parent's Stop, three background children running | 3 |
| The first child's SubagentStop | 3, the child itself included |
| The parent's Stop after that child's report | 2 |

**Consequence.** The count leaves out the entry whose `id` is the hook's
`agent_id`. The process stays, through `report_pending`, until the parent's next
complete Stop registry, because the child's exit does not show that its report
has reached the parent.

**What each entry says** (read from the same binary on 2026-11-26, for
[ADR-0031](../adr/0031-properties-list-a-tasks-background-work.md)):
- `type` is a label, not Claude's internal kind: `shell` (`local_bash`),
  `subagent` (`local_agent`), `workflow`, `monitor` (MCP and WebSocket monitors),
  `MCP task`, `teammate`, `cloud session` (`remote_agent`), and the housekeeping
  `dream`, `auto-mode scan` and `memory import`. An unknown kind passes through as
  it is. The built-in Monitor tool's work is a `local_bash` task, so it reads as
  `shell`, with the monitor's script as `command`.
- `description`, `command` and a cron's `prompt` are cut at 1,000 characters,
  ending `… [+N chars]`. `agent_type` defaults to `general-purpose`.
- No entry has a start or end time, an output path, an exit code or a
  `tool_use_id`. A task leaves the list as soon as its status changes, whether or
  not the parent has read its notification. Paused tasks are left out too.
- `session_crons` entries are `{id, schedule, recurring, prompt}`, all always
  present, read from the in-memory store. A ScheduleWakeup (`/loop` with no
  interval) is a one-off entry whose schedule names the minute and hour it fires.
  Durable CronCreate jobs live in `<project>/.claude/scheduled_tasks.json` instead
  and are never listed.
- PostToolUse's `tool_response` is the tool's result: a background Bash's has
  `backgroundTaskId`, an async Agent's has `status: "async_launched"` and
  `agentId`, a Monitor's has `taskId`. Each is the id the registry lists.

## 12. Side chats: forking a live conversation in a PTY (2.1.321) ✅

Measured on 2026-11-26 against Claude Code **2.1.321**:
- **Setup:** a sandbox `CLAUDE_CONFIG_DIR`, a fenced environment, and a local Messages stub. No model call left the machine.
- **Process:** interactive Claude in a PTY, as Boss Agent runs tasks ([ADR-0019](../adr/0019-claude-tasks-via-pty-hooks.md)). It ran once on its own, then through Boss Agent's Daemon and PTY adapter.
- **Used by:** [ADR-0027](../adr/0027-btw-opens-a-side-chat-a-fork-of-the-task.md).

**The flags.**
- `claude --resume <source> --fork-session --session-id <new>` copies the source under an id the caller picks.
- Claude refuses `--session-id` together with `--resume` or `--continue` unless `--fork-session` is given too ("--session-id can only be used with --continue or --resume if --fork-session is also specified").
- `--resume-session-at`, which would copy only up to a message, works only in print mode. An interactive fork copies everything the transcript holds.

| Check | Result |
|---|---|
| The fork's hooks | `SessionStart` carried the chosen `--session-id`, with `source: "fork"`. So the PTY adapter's routing by `BOSS_PTY_SESSION` holds. |
| Dialogs | None, with the source running in another PTY. |
| Forked mid-Turn: the source ran a 20 s Bash call, and its transcript ended on the `tool_use` | The fork's first request held the whole conversation, then a synthetic `tool_result`, "No response requested.", then the new message. |
| With `CLAUDE_CODE_RESUME_SOURCE_ALIVE="\|<ISO time>\|<source id>"`, the variable Claude sets when it copies a live session itself | The synthetic result read "[Tool call result not in this copy: this session was copied from another session before that session recorded this call's result. The call may have finished there…]" rather than "[Tool call interrupted…]". A headless fork had shown the same on 2026-11-24, for side questions that were never merged (PR #142). |
| The source | Its transcript kept every earlier byte, never held the fork's words, and its Turn finished normally. |
| The fork's transcript | It does not exist until the fork's first message is written. Its entries carry the fork's id only. |
| Titles | The source had two `custom-title` entries. The fork copied neither. |
| The register | The fork registered its own id only. |
| A later message, after the fork's process had gone | `--resume <fork>` picked up the fork's own conversation, with the source's history and the side chat's earlier messages. |

**Consequence.** A side chat can copy any Claude conversation Boss Agent can read, whether it is running in Boss Agent's PTY or in a terminal, mid-Turn or at rest:
- **Not a writer.** The source is only read. The rule "never `--resume` a Session live in a terminal" (§7) is about a second writer, and a fork is not one.
- **It sees the running Turn.** It has everything the transcript holds, about 100 ms behind. It does not see a reply still being written.
- **Its first message has to be its own.** Resuming a fork whose first message never landed fails, because there is no file to resume. So Boss Agent forks again until the fork has taken a message.

---

## 13. What a terminal runs without asking the agent (2.1.321) ✅

Read on 2026-11-30 from a set of local transcripts and from Claude Code **2.1.321**'s own code. No model call was made. Used by [ADR-0017](../adr/0017-session-archiving.md): none of these rows is a message, and none is work.

- **A local command** (`/mcp`, `/model`, `/clear`) writes `user` rows:
  - an `isMeta` caveat, `<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request…`;
  - the command, not `isMeta`: `<command-name>/mcp</command-name>`, then `<command-message>` and `<command-args>`;
  - its output, not `isMeta`: `<local-command-stdout>…` or `<local-command-stderr>…`. `/clear` writes a `system` row with subtype `local_command` instead, in the new conversation's transcript.
- **A prompt command**, such as the skill `/grill-me`, leads with `<command-message>`, then `<command-name>` and `<command-args>`. An `isMeta` row with the expanded prompt follows, then the agent's reply.
- **`!` shell input** is written as `<bash-input>…</bash-input>`, and its output as `<bash-stdout>`/`<bash-stderr>`.
- **No hook fired for `/mcp`.** The hook audit holds only the session's SessionStart. The rows reach Boss Agent only when it next reads the transcript.
- **Claude Code groups these rows by the same leading tags.** One of its checks matches a text starting with `<local-command-stdout>`, `<local-command-stderr>`, `<command-message>`, `<command-name>`, `<bash-input>`, `<bash-stdout>`, `<bash-stderr>` or `<task-notification>`. Another calls a row starting with `<command-name>` a local command's `record`, `<local-command-stdout>` and `<local-command-stderr>` its `output`, and `<local-command-caveat>` its `caveat`.

**Consequence.** Boss Agent's reader had taken the command and output rows for the Operator's words. A terminal Claude used only for `/mcp` was published as an empty 未命名 task when the Runtime next restarted and read its transcript, and its exit could not be archived as empty. The reader now leaves out user rows leading with a local command's or a shell's tags, and keeps prompt commands.

---

## 14. A message sent while Claude is busy (2.1.321) ✅

Measured on 2026-11-30 against Claude Code **2.1.321**, with the sandbox and local
Messages stub of §12. Claude ran in a raw PTY with logging hooks, then through Boss Agent's
PTY adapter. A background `sleep` kept the process retained. Used by
[ADR-0019](../adr/0019-claude-tasks-via-pty-hooks.md) for queued input.

**Idle compaction** (read from the binary). The `idleCompaction` setting is on by
default. With a one-hour prompt cache, a timer fires once 90% of the cache's life has
passed since the last main-thread request: after 54 minutes. It compacts only when:
- the conversation holds at least `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` tokens
  (default 200,000, never below 100,000);
- no turn or question is active, no other process holds the conversation, the
  transcript has not moved on, and nobody has just typed into the terminal.
  Background tasks are not checked.

The cache lasts one hour for a subscriber, or when `CLAUDE_CODE_PROMPT_CACHE_TTL`, the
`promptCacheTtl` setting or `ENABLE_PROMPT_CACHING_1H` asks for it. Otherwise it lasts
five minutes and the timer is never armed. Compaction takes the same lock as a turn.

| Check | Result |
|---|---|
| A message pasted while `/compact` ran | Shown above the spinner with "ctrl+x ctrl+s to send now". The box read "Press up to edit queued messages". The transcript gained `{"type":"queue-operation","operation":"enqueue"}` at once, naming no content. No input hook ran, and `history.jsonl` did not change. |
| Compaction ending, 23 s later | SubagentStop (the compaction's own), SessionStart with `source: "compact"`, a `dequeue` entry, then UserPromptSubmit for the message. Its `prompt` had lost the message's leading space; `history.jsonl` kept it. |
| A message pasted during a running turn's tool call | The `enqueue` entry named the content and UserPromptSubmit ran at once. The message reached the model in the same turn, after the tool's result, as "The user sent a new message while you were working". A `remove` entry followed, and one Stop ended the turn. |
| Esc while a message waited behind compaction | A `local_command` entry, "Compaction canceled.", then UserPromptSubmit for the queued message within 0.2 s. The model answered it. |
| Esc again right after that hook, before any output | Claude dropped the request and put the message back in its box. There was no interrupt mark, no Stop and no assistant entry. |
| The hook refusing the message taken from the queue (exit 2) | A `blocked_by_hook` entry with `promptKept: false`, yet the text was back in the box. The next paste joined it, and Claude answered both as one message. |
| The adapter before this change | At the input deadline: "terminal input not confirmed" with `message_box: other_text`, a stop for `input_unconfirmed`, "Send it again", and the background `sleep` killed. |
| The adapter after it | The Turn waited, was confirmed when compaction ended, and was answered. With a Stop while it waited, the message ran as an ordinary Turn, past a 3 s interrupt grace. The process and its `sleep` survived both. |

**In use.** A message pasted into a conversation idle for about an hour, with a
background subagent keeping the process, had no input hook within 10 s. The adapter
stopped the process, and the subagent with it. Idle compaction is the only busy state
found that queues a message without a hook.

**Corrected 2026-12-21.** That case was not compaction but the question of §19: Claude's
`history.jsonl` recorded `/auto-mode-setup` at the moment of the paste.

**The same Esc case in use.** A Stop 14 s after a prompt, before any output, left a
transcript holding the prompt and its request and nothing after them. The adapter's
unconfirmed-interrupt stop ended the agent 15 s later. §15 covers that case.

---

## 15. A Stop before the first reply (2.1.321) ✅

Measured on 2026-11-30 against Claude Code **2.1.321**, with the sandbox and local
Messages stub of §12. Claude ran in a raw PTY with logging hooks, then through Boss Agent's
PTY adapter. The stub held its answer back for 8 s at a chosen point, and Esc came 3 s
into that wait. Used by [ADR-0019](../adr/0019-claude-tasks-via-pty-hooks.md) to confirm
a Stop that gets no interrupt mark.

| Where the Esc came | Result |
|---|---|
| Before the response's first byte | No hook ran, and no interrupt mark was written. The prompt left the conversation on screen and stood in the box again. The transcript kept the prompt and its request, then only bookkeeping (`last-prompt`, `mode`). |
| After `message_start`, before any content | The same. |
| While a thinking block streamed | The same. A Stop 14 s into thinking had no mark either. |
| After a finished thinking block, before any text | The same. The thinking was not written to the transcript. |
| After the first text delta | The partial reply was kept as an `assistant` entry, followed by `[Request interrupted by user]`. The box stayed empty. |

**The message leaves the conversation.** After a Stop that put the prompt back, a
message sent from an empty box reached the model as the conversation's only new user
turn, without the cancelled prompt. A message pasted into the box as it stood was joined
to the old text and sent as one prompt.

**Emptying the box.**

| Key | Result |
|---|---|
| Ctrl+L, bound to `chat:clearInput` | The text stayed. |
| Ctrl+U | Deletes only the line the cursor is on. On a three-line message, two lines stayed. |
| Ctrl+C | Cleared one line, three lines and a 40-line paste. The next message reached the model alone. A background `sleep` kept running, and the next Stop registry still listed it. On an empty box, Ctrl+C asks to press it again to exit. |
| Esc Esc | Cleared a box that held text. On an empty box, Esc Esc opens the rewind menu instead. |

**Through the adapter.** A Turn was stopped 3 s into thinking, with a background
`sleep` running. On main, the interrupt grace ran out, and the stop for
`interrupt_unconfirmed` ended the agent and the `sleep`. After this change, the box was
emptied with Ctrl+C 1.2 s after the Stop, the Turn ended as stopped, and the agent and
its `sleep` went on. The next message was answered on its own.

## 16. A pasted picture path (2.1.321) ✅

Measured on 2026-12-03 against Claude Code **2.1.321** in a raw PTY with a sandboxed
`CLAUDE_CONFIG_DIR`, a `UserPromptSubmit` hook that saved its input, and the local
Messages stub of §12, then read from the binary. Used by
[ADR-0035](../adr/0035-files-go-to-the-leader-that-runs-the-agent.md) to hand pictures
to a terminal Claude.

| What one bracketed paste held | Box | The hook's `prompt` | The model got |
|---|---|---|---|
| A PNG's absolute path alone, then another (`second one.png`, with a space) alone, then words, as three pastes | `[Image #1] [Image #2]Describe these two` | the same | Two `image` blocks, the words, and a `[Image: source: <path>]` text block for each picture |
| `Look at this\n<path>` in one paste | `[Image #1]Look at this` | the same | One `image` block and the words |
| `Look at <path>` on one line | the paste as it was | the same | Words only |
| `Read this\n<path to a PDF>` | the paste as it was | the same | Words only |

- **Which lines.** The paste handler splits a paste into lines, and a line at each
  space before a `/` (or `X:\`). A line whose parts are all paths ending
  `.png`, `.jpg`, `.jpeg`, `.gif` or `.webp` is read; a line mixing words and a path
  stays words. The path may be quoted, and a space inside a file name is kept.
- **The read.** Each file is read asynchronously, its bytes must be a picture
  (else "Pasted path has image extension but content is not a supported image"),
  and it may be resized or re-encoded. Its mark goes in at the cursor, the marks of one
  gesture joined by a space, and then the paste's other lines, with no space after the
  last mark. Those lines are rebuilt one by one: **blank lines are dropped**, and a
  line holding only paths becomes one line per path. A path whose file is missing or
  unreadable is left in the words where it was; when no file could be read, the paste
  goes in unchanged. A paste with no picture path in it always goes in unchanged.
- **Permission.** The read goes through the permission context: a deny rule, or
  `blockReadsOutsideWorkingDirectories` when that is on, refuses it ("Pasted path is
  not read: the read is refused") and the path stays words. A path outside the
  working directory was read with the default settings.
- **An Enter during the read.** The paste stays "in progress" until every read
  ends, and its end clears the Enter it deferred, so an Enter that arrives meanwhile
  is very likely lost. The marks appeared 40–60 ms after the paste for 64 px
  pictures.
- **Large pictures**, measured on 2027-01-01 with 2.1.355 through Boss Agent's adapter. A
  24.3 MiB PNG (3400×2500, noise) and a 19.4 MiB JPEG (8160×6120) reached the model as
  JPEGs of 0.62 and 0.32 MiB in base64. Ten such pictures in one message, 218 MiB, were
  read and submitted 7.6 s after Send, on four Arm cores.
- **The records.** The transcript's user entry holds the words with the marks, the
  `image` blocks, and `imagePasteIds`; a following entry holds the
  `[Image: source: <path>]` blocks. `history.jsonl` keeps the words with the marks and
  an empty `pastedContents`.

**Through the adapter.** Boss Agent's PTY adapter first pasted the words and the
picture path together. Claude dropped the blank line before `Attached file: …`, so
input confirmation refused the message twice and the agent was stopped. Pasting the
path alone, then the words once the mark showed, gave the hook
`[Image #1]What is in this picture?\n\nAttached file: <pdf>`. The model got the words,
one `image/png` block for a 1200×900 PNG and its source line, and the Turn ended
1.2 s after the submission.

## 17. What Claude does to a pasted message (2.1.321) ✅

Measured on 2026-12-08 against Claude Code **2.1.321** in a raw PTY with a sandboxed
`CLAUDE_CONFIG_DIR` and a `UserPromptSubmit` hook that saved its input and blocked the
prompt, so no model was called; then read from the binary. Each message went in as one
bracketed paste, then Enter. Used by
[ADR-0019](../adr/0019-claude-tasks-via-pty-hooks.md) to compare a message with what the
hook reports.

| What the paste held | The hook's `prompt` |
|---|---|
| `U+200B` zero-width space, `U+200C`, `U+200D` between letters, `U+2060`, `U+FEFF`, `U+00AD` soft hyphen, a tag character, `U+034F`, `U+3164`, `U+FE00`, `U+FE0F` after a space, BEL | Dropped, with no word on screen. The first Enter submitted. |
| `U+202E`, `U+200E`, `U+061C` (bidi controls) | Dropped. The screen read `Removed 1 invisible character · review and press Enter to send`, and the first Enter was held; the second submitted. |
| A tab | Four spaces |
| CRLF, CR, `U+2028`, `U+2029`, `U+0085` | `\n` |
| `e` + `U+0301` | `é` (NFC) |
| `U+00A0`, `U+202F`, `U+3000`, `U+E000`, `U+2800`, `U+0378`, full-width punctuation, emoji joined by `U+200D`, `U+FE0F` after an emoji, a skin tone | Unchanged; no NFKC |

- **The rule.** The paste goes through a cleaner that drops controls and invisible
  characters by class (`tags`, `bidi`, `zeroWidth`, `selectors`, `other`) and keeps a
  joiner or selector where a script or an emoji needs it. Only the `bidi` class asks for a
  review. The messages for the other cases ("from the pasted text", "from your prompt")
  are in the binary too.
- **Slack.** Text copied from Slack carries a zero-width space after formatting: a
  message copied from it ended an italic line with one. The
  model got the message without it.
- **After a block.** A prompt refused by the hook went back into the box without its
  invisible characters.

**Through the adapter.** Before this change, the input hook's text was compared with
the message as written, and a message holding any of these characters was refused at
the hook, then ended the agent 10 s later as unconfirmed. Comparing what can be seen,
the same 2002-character message was confirmed by real Claude through the built adapter,
against the local stub of §12. The model got it as one 2001-character block, without the
zero-width space.

## 18. Entries Claude only records (2.1.321) ✅

Read on 2026-12-08 from a session's transcript, its Desk log and hook audit, and
the 2.1.321 binary. Used by
[ADR-0019](../adr/0019-claude-tasks-via-pty-hooks.md) to read a Stop outcome and an
interrupt mark.

- **A subagent's report comes twice.** A background subagent ends by calling
  `SubagentHandback`. Its report reaches the main conversation at once, as a meta `user`
  entry: "Another Claude session sent a message: `<agent-message from="<agent id>">`
  [Subagent hand-back] …". In an idle conversation it starts a Turn, and
  UserPromptSubmit runs for it. The subagent's `<task-notification>` is queued too.
- **The notification is recorded after the Stop hooks.** When that Turn ends, Claude
  writes `stop_hook_summary`, `turn_duration` (with `pendingBackgroundAgentCount`), a
  meta `user` entry with `turnCompanion: true`, and then the notification. It is a
  `user` entry that is not meta: `origin.kind: "task-notification"`,
  `promptSource: "system"`, and a `<result>` saying the report was delivered as the
  agent's message. The last two entries carry `queueTranscriptOnly: true` and
  `queueSkipAttachments: true`. No model request follows. The notification
  came 31 ms after the summary.
- **Claude does not count them as a Turn.** In the binary, the check for a
  conversation's last real Turn start skips `queueTranscriptOnly` entries, and the check
  for an interrupted Turn skips the meta ones. The next message's model request does
  carry a recorded notification. When one was followed by a typed message, the
  request held both.
- **Interrupt marks do not carry the flag.** None of the three
  `[Request interrupted by user]` entries in the transcripts read did.

**Through the adapter.** Before this change, the Stop outcome reader took the
recorded notification for work after the Stop, so it never confirmed the aggregate.
At the native hook cap plus five seconds, 605 s, the adapter stopped the agent as
`settlement_unconfirmed`. The other background subagent was still researching and
ended without a report. Replayed against that transcript, cut where the agent was
stopped, the old reader found no outcome, and a reader that skips `queueTranscriptOnly`
entries returns `completed`. The interrupt mark reader skips them too: a Stop waits
for that mark the same way, and would end the agent after its grace.

## 19. A question at the end of a Turn (2.1.321) ✅

Read on 2026-12-21 from the 2.1.321 binary, then measured against Claude Code
**2.1.321** through Boss Agent's PTY adapter, with the sandbox and local Messages stub
of §12. A background `sleep` kept the process. Used by
[ADR-0019](../adr/0019-claude-tasks-via-pty-hooks.md) for a message's Enter and for a
message never taken.

**When Claude asks.** "Teach auto mode about your environment?" comes up at the end of
each Turn while all of these hold:
- The session is in auto mode, and was when the terminal started: whether a process
  may ask is settled then.
- The `auto-mode-setup` command is available. It needs a classifier model and the
  auto-mode config's `envOnboarding`, which is on by default, and
  `skillOverrides["auto-mode-setup"]` must not be `"off"`.
- The settings name no auto-mode `environment`.
- `~/.claude.json` has a `numStartups` of at least 5 and an `autoModeEnvSetup.denials`
  of at least 5. Each action auto mode blocks adds one, up to 5, in that one file for
  the whole machine.
- The auto-mode entry warning has been seen (`hasSeenAutoModeEntryWarning`), and the
  question was never turned down, nor put off in the last 7 days.

**The question.** It is drawn over the message box, which stays on screen, empty:

```
────────────────────────────────────────
  Teach auto mode about your environment?
  Auto mode works better when it knows your environment. Takes about a minute.
  ❯ 1. Yes
    2. Not now
    3. Don't show again
  Enter to confirm · Esc to cancel
────────────────────────────────────────
❯
────────────────────────────────────────
```

| Input | Result |
|---|---|
| A bracketed paste of two lines, with no Enter | Nothing. The question stayed, the box stayed empty, and `history.jsonl` did not change. |
| Enter | Yes. `history.jsonl` recorded `/auto-mode-setup` as a submission, and its wizard took the screen, with no message box. No input hook ran. `autoModeEnvSetup` was deleted from `~/.claude.json`, so the count starts again. |
| Not now, or Esc (read from the binary) | `autoModeEnvSetup.dismissedAt`: not asked again for 7 days. |
| Don't show again (read from the binary) | `autoModeEnvSetup.dismissed: true`, until a Yes deletes it. |

**Turning it off.** With `"skillOverrides": {"auto-mode-setup": "off"}` in the
`--settings` JSON, the same conditions asked nothing. The next message, two lines of
Chinese, was confirmed 315 ms after it was sent. The check reads the merged settings,
and Claude Code merges each source's objects, so a user's own `skillOverrides` keep
their other entries. The same check is in the 2.1.246, 2.1.263, 2.1.266, 2.1.283,
2.1.285 and 2.1.322 binaries.

**When it is stopped.** On SIGTERM with a background shell running, Claude queued a
`<task-notification>` with `<status>killed</status>` for the shell, as a
`queue-operation` `enqueue` in the transcript, about 20 ms after the signal. A later
`--resume` records another, "didn't finish before the previous session ended", as an
entry Claude only records (§18).

**In use.** On one machine, `history.jsonl` held five `/auto-mode-setup` entries in six
weeks that nobody typed. Each came at the moment Boss Agent pasted a message into a
process kept for its background work; the case in §14 was one. Each time the Enter
answered the question, the adapter stopped the agent 10 s later, and the history entry
or the killed task's notification kept the message from being delivered again.

**Through the adapter.** On main, the run reproduced it: `message_box: absent` at the
deadline, a stop for `input_unconfirmed`, "Send it again", and the `sleep` killed. With
the question forced on after this change, the box never showed the paste, so no Enter
went (`terminal input not taken`, `message_box: empty`, `enter_sent: false`). The agent
was stopped as `input_not_taken`. Claude queued the killed `sleep`'s notification as
before, and the message was handed over again. A persistent terminal pasted and sent
Enter the same way, 100 ms apart, and its check for an empty box before the paste took
the box under the question for one.

## 20. The folder-trust question (2.1.316 to 2.1.355) ✅

Measured on 2026-12-29 against Claude Code **2.1.316**, **2.1.321** and **2.1.355**, each
in a real PTY with its own `CLAUDE_CONFIG_DIR` and a local Messages stub, so no request
reached a model. 62 layouts of folder, repository, project settings and earlier trust were
opened with 2.1.355. Used by [ADR-0019](../adr/0019-claude-tasks-via-pty-hooks.md).

**Two wordings.** Until 2.1.321 the question was the same for every folder:

```
 Accessing workspace:
 <folder>
 Quick safety check: Is this a project you created or one you trust? (…)
 Claude Code'll be able to read, edit, and execute files here.
 Security guide
 ❯ No, exit
   Yes, I trust this folder
 Enter to confirm · Esc to cancel
```

2.1.355 says what the Yes covers, and shares no line with it but the answers:

```
────────────────────────────────────────
 Trust this repository?
 <main checkout>
 Opened from <folder>
 Files here can run code without asking. Learn more: https://code.claude.com/docs/en/permissions
 ❯ No, exit
   Yes, I trust this repository
 enter to confirm · esc to cancel
```

| Opened | 2.1.355 asks | A Yes is saved for |
|---|---|---|
| A new folder; a repository's root; a bare repository; a submodule; a repository inside a trusted folder or a trusted repository | `Trust this folder?` | the folder |
| A subfolder of a repository; a linked worktree | `Trust this repository?` | the main checkout |
| The home folder | `Trust this folder?`, "so Yes lasts for this session only" | nothing; it asks at every start |
| A folder under a home folder that is itself a repository | `Trust this repository and your home folder?` | the home folder |
| A worktree of a repository made with `--separate-git-dir` | `Trust every worktree listed in this folder, now or later?` | that list of worktrees |

**An earlier Yes** still counts for the folder itself, also after a `git init` in it or
above it, for a trusted repository's subfolders and worktrees, and for plain folders under
a trusted one. It stops short of permission rules. A folder with `permissions.allow` in its
`.claude/settings.json`, trusted only through its parent, is asked about again, and so is a
worktree trusted by its own path when its repository has such rules. That menu says "An
earlier Yes doesn't cover it", and its first answer is `No, continue without its
permissions`.

**Not seen on a screen**, only in the binary: `Yes, I trust this folder and its repository`,
`No, continue without this folder's plugins and agent hooks` and `No, continue without
trusting the repository`.

**Answering it.** After a Yes, SessionStart came about 2 s from the launch, with no further
question; a start that asked nothing took 0.2 s. No flag, variable or setting gives the
answer in advance; `-p` skips the question.

**Through the adapter.** On main, a new folder, a subfolder, a worktree, the home folder
and a folder under a repository at home all started with 2.1.321. None did with 2.1.355:
no key was sent, and each start ended at its deadline as "did not report SessionStart".
After this change every row of the table starts with all three versions, except the last
two with 2.1.355, which stay the Operator's to answer. The older versions ask those two in
the words of any folder, and save the home folder all the same.
