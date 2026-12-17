# Landscape

Star counts verified against the live GitHub API, September 2026. Recorded so we know what we are *not* competing on.

---

## The category is saturated

| Project | Stars | Lang | Approach |
|---|---:|---|---|
| [vibe-kanban](https://github.com/BloopAI/vibe-kanban) | 28,190 | Rust | Kanban orchestrating 10+ agent CLIs in worktrees. Bloop shut down 2026-04; community-maintained. |
| [happy](https://github.com/slopus/happy) | 23,910 | TS | Expo mobile/web client + CLI wrapper, central relay, claims E2E. |
| [opcode](https://github.com/winfunc/opcode) | 22,404 | TS/Rust | Tauri desktop GUI over local `claude`. Strictly local, no remote mode. |
| **[cc-connect](https://github.com/chenhg5/cc-connect)** | **15,663** | **Go** | **Local daemon, no cloud relay, 13+ IM platforms via outbound WS/long-poll. Essentially this project's original brief, already built.** |
| [cc-haha](https://github.com/NanmiCoder/cc-haha) | 14,714 | TS | Electron + git worktrees + 8 IM platforms + H5 QR phone handoff. |
| [claudecodeui](https://github.com/siteboon/claudecodeui) | 13,809 | TS | Self-hosted web UI; auto-discovers `~/.claude` sessions. |
| [ekko-studio](https://github.com/EKKOLearnAI/ekko-studio) | 11,190 | TS/Vue | See below. |
| [claude-squad](https://github.com/smtg-ai/claude-squad) | 8,530 | Go | TUI; tmux session + git worktree per session. |
| [Claude-to-IM-skill](https://github.com/op7418/Claude-to-IM-skill) | 2,879 | TS | Installs as a Claude Code *skill*; calls Agent SDK `query()` directly. Inline-button `canUseTool` approvals. |
| [omnara](https://github.com/omnara-ai/omnara) | 2,870 | Go/Py | PTY wrapper + JSONL tail → cloud. Mid-migration to the Agent SDK. |
| [lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge) | 2,576 | TS | See below. |
| [ccmanager](https://github.com/kbwo/ccmanager) | 1,250 | TS | TUI, one PTY per agent, explicitly no tmux. |
| [agentapi](https://github.com/coder/agentapi) | 1,500 | Go | In-memory terminal emulator, diffs snapshots into messages, REST + SSE. **Archived.** |
| [ai-cli-complete-notify](https://github.com/ZekerTop/ai-cli-complete-notify) | 418 | Node/Tauri | See below. Clear leader of the notifier category. |
| [CodeIsland](https://github.com/digitsisyph/CodeIsland) | — | Swift | Every agent on the machine in the MacBook notch: status, approvals, answers, 13 CLIs, iPhone/Watch companions. Observes only — cannot start work. See below. |

---

## The three reference projects

### `lark-coding-agent-bridge` — 2,576★

TypeScript, Node ≥20. No central server: outbound WebSocket long-connection to Lark's cloud via `@larksuite/channel` (an official ByteDance package). Per-machine daemon with launchd / systemd / Task Scheduler units and profile isolation. Sessions keyed by Lark `chat_id`, stored in `~/.lark-channel/profiles/<p>/sessions.json`, and `resumeFor()` returns the id **only if the stored cwd matches** — a nice touch worth copying.

Drives agents with **one-shot headless subprocesses**, no PTY:

```
claude -p --output-format stream-json --verbose --permission-mode <mode> \
  --append-system-prompt-file <tmp> [--resume <id>]
```

⚠️ **`CLAUDE_DEFAULT_PERMISSION_MODE = 'bypassPermissions'`** (`src/agent/types.ts:29`), Codex runs `approval_policy="never"`, and grepping its card/bot layers for approval flows returns nothing. **No per-tool approval is ever surfaced into Lark.** New profiles default to the `full` tier. Anyone who compromises that Feishu account gets unattended root-equivalent execution.

This is **structural, not sloppy**: one-shot `claude -p` cannot represent an interactive approval, so bypassing was the only way to ship. It is the wall any project copying this architecture hits — and the reason Boss Agent runs a resident Daemon instead.

Also: heavily fork-farmed (dozens of identical 0-star copies), so ignore the fork count.

### `ekko-studio` — 11,190★

⚠️ **Not open source.** Business Source License 1.1, non-commercial use only, Change Date 2029-05-10. Reading for ideas is fine; copying code into anything commercial is not. Every sampled fork had zero commits — fork count is meaningless.

Genuinely local-first: Koa on :8648, Vue 3 SPA, SQLite, Electron wrapper, plus a Python agent-bridge daemon over a Unix socket. Four agent-driving mechanisms, the most sophisticated in the category: `node-pty`, headless stream-json, ACP, **and a local reverse proxy** presenting Anthropic-Messages-compatible endpoints so the real CLI thinks it's talking to the provider while Studio tees the stream.

**It is the only project that models turn state properly** — separate `approval.requested`/`approval.resolved` (choices `once | session | always | deny`, backed by a dangerous-command rule engine) and `clarify.requested`/`clarify.resolved` event families. It can only do this *because* of the reverse proxy. Boss Agent gets the same distinction from hooks, without impersonating the API.

### `ai-cli-complete-notify` — 418★

Node CLI + Tauri v2 GUI. **Strictly one-way**: outbound push only (webhook, Telegram `sendMessage`, SMTP, Gotify, toast, TTS). `src/notifiers/telegram.js` contains no `getUpdates` and no inbound handling. There is no code path that reads a reply and feeds it back. Not a bridge — it can only tell you the agent stopped.

Hooks: Claude → `~/.claude/settings.json` **`Stop` only**; Gemini → `AfterAgent`; OpenCode → a generated plugin file; ZCode → `UserPromptSubmit` + `Stop`; Codex → watch-only.

**The most instructive finding in the whole survey.** It *built* text-based "needs input" heuristics and then **deliberately disabled them**, leaving this in source:

> *"Intentionally disable text-based heuristics (question marks / keywords): ... caused premature confirm alerts, and then suppressed the real `task_complete` completion alert. We only send confirm alerts for explicit interactive prompts (Codex `request_user_input`)."*

`createConfirmDetector` now always returns `() => ''`. **For Claude there is no confirm path at all.** This is the exact problem Boss Agent exists to solve, and the exact reason heuristics are the wrong tool for it.

⚠️ **It will destroy `~/.claude/settings.json` if that file is ever malformed** — its reader swallows the parse error, returns `{}`, then writes. No backup, ever. The repo knows: its ZCode reader carries the comment *"Unlike the Claude/Gemini installers, a failed parse must never clobber the user's entire configuration."* The fix exists in the same file and was never back-ported.

### `CodeIsland` — the shape this project's chat box was asked to copy

Swift, macOS 14+. Lives in the MacBook notch and shows every AI coding agent on the
machine in one panel: live status, permission approvals, answers to the agent's
questions, one-click jump to the originating terminal tab. iPhone and Watch companions
mirror it over the local network and Bluetooth — no account, no server.

It is the clearest statement of the model Boss Agent adopted in
[ADR-0005](../adr/0005-tasks-not-conversations.md): **a feed of the machine, answered
in place**, rather than a conversation you have to select before you can reply to it.
What it cannot do is start work — it observes agents somebody else launched. That gap
is the "New Conversation" half of this project's brief.

Its hook installer is worth reading: one Python script, normalising thirteen CLIs'
event names into Claude Code's vocabulary (`beforeShellExecution` → `PreToolUse`,
`AfterAgent` → `SubagentStop`, `request_user_input` → …), a 300-second socket timeout,
and a walk up the process tree with `ps` to recover the owning TTY. It also reads the
session JSONL directly to recover a title and the last message — the thing
[§6](./claude-code-control-surfaces.md#6-transcript-read-path-) warns about, done
anyway, and for the same reason Boss Agent ends up doing it too.

⚠️ Its Codex install registers a `Stop` hook. **Codex has no `Stop` event** (see below),
so that entry cannot ever be firing.

---

## Codex has grown a hook system

⚠️ **The `Codex → watch-only` note above is out of date, and it matters.** Checked
2026-09-28 against Codex CLI **0.147.0**, which ships hooks of its own:
`~/.codex/hooks.json`, gated by `hooks = true` in `config.toml`, with events
`PreToolUse, PermissionRequest, PostToolUse, PreCompact, PostCompact, SessionStart,
SessionEnd, SubagentStart, SubagentStop` and an embedded JSON Schema for each.

**`PermissionRequest` is real.** It takes the same
`{hookSpecificOutput:{hookEventName, decision:{behavior, message}}}` shape Boss Agent already
emits, and its input carries a `turn_id` that Claude Code's equivalent lacks — so the
tool-call correlation ARCHITECTURE §4.3 exists to work around is simply unnecessary there.

Two caveats, both load-bearing for an adapter:

- `behavior` is **`allow` | `deny` only**, and `updatedPermissions`, `updatedInput` and
  `interrupt` are documented as *reserved* with the hook **failing closed if they are
  present**. "Allow for this Session" must therefore degrade to a one-shot allow rather
  than be sent.
- **There is no `Stop` event.** Per-Turn completion is not available through hooks at
  all; only whole-session `SessionEnd`. The richer surface is the app-server JSON-RPC
  protocol (`turn/completed`, `item/tool/requestUserInput`,
  `item/commandExecution/requestApproval`), which is a different integration.

---

## The three integration strategies, and where the ecosystem is going

| Strategy | Projects | Trade-off |
|---|---|---|
| **PTY / terminal emulation** | omnara, agentapi, ccmanager, claude-squad | Full interactivity including permission prompts, but brittle to TUI changes. |
| **Headless stream-json one-shot** | lark-coding-agent-bridge, ekko-studio print agents | Robust and parseable, but **structurally cannot represent an interactive approval** — hence `bypassPermissions`. |
| **Agent SDK / ACP** | Claude-to-IM-skill, ekko-studio's DSH path | Proper `canUseTool` callbacks; cleanest; **visibly where the ecosystem is migrating** (omnara is mid-migration). |

Boss Agent takes a fourth path: **long-lived stream-json process + hooks**. It gets the SDK's structured approvals without the SDK's inability to attach to terminal sessions, and the one-shot approach's simplicity without its inability to represent an approval.

---

## Hook installation safety — survey

| | ai-cli-complete-notify | CCR `setup.js` | CCR `installer.js` | ccnotify | cc-notify-hooks | claude-ntfy-hook | claudecodeui |
|---|---|---|---|---|---|---|---|
| Merge vs overwrite | merge | merge | **overwrite** | merge | **overwrite** | merge | never writes |
| Destroys user's hooks | no | no | **yes** | no | **yes** (4 events) | no | — |
| Ownership marker | path substring | exact command | n/a | sentinel in `matcher` | n/a | command prefix | — |
| Backup | **none** | on parse failure | **none** | yes + rollback | **yes, always** | none (diff+y/N) | — |
| Uninstall | yes, surgical | none | none | none | hand-edit | yes, surgical | — |
| Malformed JSON | **clobbers** | backup then reset | **clobbers** | bails | aborts, intact | bails | — |
| Atomic write | no | no | no | no | **yes** | no | — |

**Nobody locks the file** — and Claude Code writes it too. **Nobody preserves comments or original indentation.** Best individual ideas: `claude-ntfy-hook`'s path-independent command-prefix ownership and diff-then-confirm; `cc-notify-hooks`' unconditional backup and atomic rename; `ccnotify`'s rollback-on-write-failure; `claudecodeui`'s zero-footprint philosophy (in-process hooks passed to `query()`, never serialised). The synthesis is in [ARCHITECTURE.md §4.8](../../ARCHITECTURE.md).
