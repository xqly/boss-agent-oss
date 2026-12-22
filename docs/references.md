# References

Every outside project Boss Agent has studied, borrowed from, or measured
itself against, and what it took or deliberately avoided. This is the index;
the analysis lives in the linked research notes and ADRs, chiefly
[landscape.md](./research/landscape.md). Libraries Boss Agent merely depends
on are in each package's `package.json`, not here.

Keep it current: a change that draws on a project not listed here, or changes
what Boss Agent takes from one, updates this file in the same commit (see
`AGENTS.md`).

---

## Reference projects

The projects whose design shaped Boss Agent, by example or by counter-example.

| Project | What Boss Agent took or avoided | Where |
|---|---|---|
| [163 Mail](https://mail.163.com/) | **Took:** the Operator's example of closable tabs for moving between open items. HQ applies this to Interns only, not Leaders, Projects or management pages. | [ADR-0041](./adr/0041-every-conversation-opens-at-its-newest.md#returning-to-an-open-intern-tab-2026-12-09) |
| [GitHub](https://github.com) | **Took for files:** how it shows a Markdown file: a single newline continues the paragraph, headings get ids made by lower-casing, dropping punctuation and joining words with hyphens (its `github-slugger`), numbered when repeated, and `#heading` links reach them; HTML comments stay out of sight, and front matter is set apart from the text. **Avoided:** rendering a file's HTML, which HQ shows as text, front matter as a table, which would need YAML parsed on the page, and loading a file's pictures. | [ADR-0043](./adr/0043-a-file-opens-over-its-page-and-markdown-reads-formatted.md) |
| [Claude Code hooks](https://code.claude.com/docs/en/hooks) | **Took:** Stop's foreground boundary, separate background task/schedule registries (SubagentStop's too, less the child that is stopping), and native input hooks for autonomous wakeups. **Avoided:** treating background residency or terminal `done` text as the foreground completion signal. | [ADR-0019](./adr/0019-claude-tasks-via-pty-hooks.md) |
| [lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge) | **Noted as worth copying:** resume a stored session only when its cwd matches. **Avoided:** one-shot `claude -p` per message, which cannot represent an interactive Approval and so ships `bypassPermissions`. This is why Boss Agent runs a resident Daemon. | [landscape](./research/landscape.md#lark-coding-agent-bridge--2576), [ARCHITECTURE §1, §5](../ARCHITECTURE.md#1-why-this-exists) |
| [ekko-studio](https://github.com/EKKOLearnAI/ekko-studio) | **Took the idea:** separate event families for approvals and for clarifications. Boss Agent gets the same distinction from hooks rather than from a reverse proxy that impersonates the Anthropic API. ⚠️ Business Source License 1.1, non-commercial: ideas only, never code. | [landscape](./research/landscape.md#ekko-studio--11190), [ARCHITECTURE §1](../ARCHITECTURE.md#1-why-this-exists) |
| [ai-cli-complete-notify](https://github.com/ZekerTop/ai-cli-complete-notify) | **Avoided:** text heuristics for "needs input", which it disabled in its own source after they misfired; and overwriting `~/.claude/settings.json` when it fails to parse. | [landscape](./research/landscape.md#ai-cli-complete-notify--418), [ARCHITECTURE §4.8](../ARCHITECTURE.md#48-hook-installation) |
| [CodeIsland](https://github.com/digitsisyph/CodeIsland) | **Took:** the shape of the chat box, a feed of the whole machine answered in place, not a conversation picked first. Its hook installer (event normalisation across CLIs, TTY recovery via `ps`, reading the session JSONL for a title) was studied. **Avoided:** registering a Codex `Stop` hook, which Codex does not have. | [landscape](./research/landscape.md#codeisland--the-shape-this-projects-chat-box-was-asked-to-copy), [ADR-0005](./adr/0005-tasks-not-conversations.md), [ROADMAP](../ROADMAP.md) |
| [Paperclip](https://github.com/paperclipai/paperclip) | **Took:** the Hub page's look: its neutral light and dark palette, the full-height sidebar with small capitalised section labels, the breadcrumb bar over the work, the Properties panel beside it, its radius scale, button and field styles, its status-chip tint, and its icon set, [Lucide](https://lucide.dev) (ISC), whose paths are copied into `packages/hub/web/icons.js`. From its task chat (`TaskChatThread`): a conversation that runs oldest first in its own scroller, follows its end only while you are there and offers Jump to latest; your words in a blue bubble and the agent's as prose under its name; the tool calls of a running Turn as a compact list; a session's pending requests docked above the composer; and a composer card whose round Send becomes Stop while the agent works. **Kept Boss Agent's own:** hue only for a state, with violet for what waits on the Operator; system fonts, since the CSP loads none; and the page's content and logic. **Avoided for attachments:** links the agent must download through an API. | [DESIGN.md](../DESIGN.md), [ADR-0035](./adr/0035-files-go-to-the-leader-that-runs-the-agent.md) |
| [sub2api](https://github.com/Wei-Shaw/sub2api) | **Studied for updates:** an in-place update that swaps a checksum-verified release binary by rename, keeping a `.backup`, restarts only when the admin asks, then polls `/health`. **Took:** readiness as a bounded poll, which Boss Agent's updater now also applies when the Runtime switches itself to the release it staged. **Avoided:** carrying on whether or not the service came back. LGPL-3.0: ideas only. | [sub2api-updates](./research/sub2api-updates.md), [SETUP.md §8](../SETUP.md#update-from-main) |
| [pyterm](https://github.com/Lillecarl/pyterm) | **Studied:** its measured comparison of xterm.js with drawing a server-side screen in the browser ([#465](https://github.com/Lillecarl/pyterm/issues/465)), including xterm.js's inline `<style>` under a strict CSP. **Avoided:** its choice, drawing the host's own screen in the page: Boss Agent keeps xterm.js, in a frame document with its own CSP, for input methods, mouse and selection. | [ADR-0024](./adr/0024-shells-on-the-hub-page.md) |
| [T3 Code](https://github.com/pingdotgg/t3code) | **Took:** "btw" as a side chat, a hidden fork of the conversation opened beside it with its own composer (PR #26901): `/btw` and `/side` as the whole message, the question as its first message, side chats kept out of every list but their own thread's, their approvals answered beside them, and entry points only where the server says it can fork. **Avoided:** its digest of a running Turn (both agents' forks copy it), its forced approval-required first Turn (Boss Agent picks no Mode), and Bring back as a merged context handoff (Boss Agent puts the answer in the composer instead). **Studied for attachments:** files uploaded as they are attached, each card retried or removed. **Avoided:** Codex pictures as data URLs. **Took for Workspace's interns:** a sidebar row's state as a word at its end, where its time was, and a finished report that leaves once read. **Avoided:** its inbox across projects and rows that jump to the top when their work ends. | [ADR-0027](./adr/0027-btw-opens-a-side-chat-a-fork-of-the-task.md), [ADR-0035](./adr/0035-files-go-to-the-leader-that-runs-the-agent.md), [t3-sidebar-status](./research/t3-sidebar-status.md) |
| [Orca](https://github.com/stablyai/orca) | **Took:** the side chat as a fork whose first message is the question, opened beside its source; `/btw` and `/side` rows ahead of the agent's own commands, and left to the agent where no fork is possible (`native-chat-side-chat-command.ts`). **Studied:** its Claude forks through the Agent SDK's `resumeSessionAt`/`forkSession` and its Codex forks through `thread/fork` with `lastTurnId`. **Avoided:** forking only through the newest finished reply, which hides the running Turn. **Took for attachments:** a picture handed to a terminal Claude as its path pasted alone, then the words in a paste of their own once Claude has taken it, then Enter (`native-chat-runtime-image-send.ts`); Codex pictures as `localImage`. **Studied for Workspace's interns:** one status mark for each worktree card, summing its agents. | [ADR-0027](./adr/0027-btw-opens-a-side-chat-a-fork-of-the-task.md), [ADR-0035](./adr/0035-files-go-to-the-leader-that-runs-the-agent.md), [t3-sidebar-status](./research/t3-sidebar-status.md) |
| [grok.com](https://grok.com) | **Took:** its sidebar's folding and sizing for HQ's Workspace sidebar, mirrored for Activity and Properties: a toggle that stays put while its panel folds (Workspace's pinned at the window's top left), a click or drag on the folded edge to restore the last width, a drag below a threshold to fold, a focusable separator moved 16px a key, browser-local preferences and a 0.2s slide. **Avoided:** the older icon rail, Cmd/Ctrl+B, and the right pane's share of the row, whole-row expansion and floating over the work. | [grok-side-panels](./research/grok-side-panels.md), [DESIGN.md](../DESIGN.md) |
| [Douyin](https://www.douyin.com) | **Took:** for Boss Agent's mark, at the Operator's request: its logo's cyan and red copies offset either side of a white shape on black. **Avoided:** its note and the rest of its logo; the shape is Boss Agent's own necktie. | [DESIGN.md](../DESIGN.md#mark) |
| [cc-connect](https://github.com/chenhg5/cc-connect) | The project's original brief, already built: a local daemon reaching many IM platforms over outbound connections. Boss Agent does not compete on IM breadth; its wedge is the users no vendor path serves and correct turn-state semantics. **Took for attachments:** files stored on the agent's machine, every non-picture named by path in the words. **Avoided:** keeping them in the project folder, and its terminal agent, which drops pictures. Its Feishu download and batching are the model for IM attachments, not yet built. | [landscape](./research/landscape.md#the-category-is-saturated), [ARCHITECTURE §1](../ARCHITECTURE.md#1-why-this-exists), [ADR-0035](./adr/0035-files-go-to-the-leader-that-runs-the-agent.md) |
| [Dubias](https://github.com/Ikaleio/dubias) | **Took:** its README's layout: a centred header with a language switcher, the logo, a one-line tagline, badges and links; an introduction with bold-led feature bullets and a callout for what to know first; a quick start; a table of the documentation; acknowledgements and the license; and a Simplified Chinese README beside the English one. | [README.md](../README.md) |
| [ntfy](https://github.com/binwiederhier/ntfy) | **Took:** push without Google for its Android app's instant delivery: a foreground service holding a stream to a self-hosted server, resumed after a gap, and a prompt to exempt the app from battery optimisation. **Avoided:** a separate push server and topic subscriptions; HQ sends to the app itself, per signed-in User. | [ADR-0046](./adr/0046-the-android-app-holds-its-own-connection-for-push.md) |

## Hook installer survey

How each project writes into the agent's settings file. The synthesis is
[ARCHITECTURE §4.8](../ARCHITECTURE.md#48-hook-installation).

| Project | What Boss Agent took or avoided |
|---|---|
| claude-ntfy-hook | **Took:** path-independent command-prefix ownership; showing the diff and asking before writing. |
| cc-notify-hooks | **Took:** an unconditional backup and an atomic rename. **Avoided:** overwriting the user's hooks. |
| ccnotify | **Took:** rollback when a write fails. |
| [claudecodeui](https://github.com/siteboon/claudecodeui) | **Took:** zero footprint, as with Boss Agent's own tasks, whose hooks are passed inline and never written to a settings file. |
| Claude-Code-Remote (CCR) | **Avoided:** its `installer.js` overwrites existing hooks and clobbers a malformed settings file. |
| ai-cli-complete-notify | See above. |

## Surveyed for positioning

Recorded so we know what we are not competing on: IM plumbing, multi-agent
support and worktree orchestration are commodity.

| Project | Approach |
|---|---|
| [vibe-kanban](https://github.com/BloopAI/vibe-kanban) | Kanban orchestrating many agent CLIs in worktrees. |
| [happy](https://github.com/slopus/happy) | Mobile/web client and CLI wrapper over a central relay. |
| [opcode](https://github.com/winfunc/opcode) | Desktop GUI over a local `claude`; no remote mode. |
| [cc-haha](https://github.com/NanmiCoder/cc-haha) | Electron, git worktrees, several IM platforms, phone handoff by QR. |
| [claudecodeui](https://github.com/siteboon/claudecodeui) | Self-hosted web UI that discovers `~/.claude` sessions. |
| [Claude-to-IM-skill](https://github.com/op7418/Claude-to-IM-skill) | A Claude Code skill driving the Agent SDK, with `canUseTool` approvals as inline buttons. |
| [claude-squad](https://github.com/smtg-ai/claude-squad) | TUI; a tmux session and git worktree per session. |
| [ccmanager](https://github.com/kbwo/ccmanager) | TUI; one PTY per agent. |
| [omnara](https://github.com/omnara-ai/omnara) | PTY wrapper and JSONL tail to a cloud; migrating to the Agent SDK. |
| [agentapi](https://github.com/coder/agentapi) | Terminal emulation diffed into messages over REST and SSE. Archived. |

[ADR-0002](./adr/0002-dual-origin-session-ownership.md) records why Boss Agent
does not scrape or emulate a TUI as the PTY-driven projects above do.

## Upstream interfaces studied

The agents, platforms and tools whose behaviour Boss Agent measured rather than
assumed.

| Project | Where |
|---|---|
| [Claude Code](https://github.com/anthropics/claude-code) | [skill-picker](./research/skill-picker.md) (native skill discovery and invocation), [claude-code-control-surfaces](./research/claude-code-control-surfaces.md) (§10: its session register, read to tell whether a conversation is still open before the Runtime resumes it; §11: the background registry Stop and SubagentStop carry, and the launch ids in tool results; §12: `--fork-session` of a live conversation, for side chats; §13: the rows it writes for local commands and `!` shell input, which never reach the model, so a terminal used only for them stays off the Hub; §14: a message sent while it is busy, which it queues while it compacts and confirms only once it takes it; §15: a Stop before its first reply, which puts the message back in its box without an interrupt mark; §16: a pasted picture path, which it reads as the picture, for attachments), [claude-pty-vs-agent-sdk](./research/claude-pty-vs-agent-sdk.md), [ADR-0025](./adr/0025-terminal-sessions-continue-through-one-writer.md), [ADR-0030](./adr/0030-properties-list-the-github-prs-a-task-names.md) (the `pr-link` rows it writes when a session's command links it to a pull request), [ADR-0031](./adr/0031-properties-list-a-tasks-background-work.md) (each background task and scheduled wakeup the registry lists, for a task's Properties) |
| [Claude Agent SDK (TypeScript)](https://github.com/anthropics/claude-agent-sdk-typescript) | [claude-pty-vs-agent-sdk](./research/claude-pty-vs-agent-sdk.md) |
| [Codex CLI](https://github.com/openai/codex) and its app-server | [skill-picker](./research/skill-picker.md) (native skill discovery and explicit inputs), [codex-app-server](./research/codex-app-server.md) (§10: follow-up Turns on the shared server a terminal uses; §11: `thread/fork` from another process, and its own `/side` boundary, which Boss Agent's side chat boundary follows; §12: the picture inputs of `turn/start`), [ADR-0007](./adr/0007-codex-via-app-server.md), [ADR-0025](./adr/0025-terminal-sessions-continue-through-one-writer.md) |
| [Telegram Bot API server](https://github.com/tdlib/telegram-bot-api) | [telegram-constraints](./research/telegram-constraints.md) |
| [Feishu/Lark Node SDK](https://github.com/larksuite/node-sdk) | [SETUP.md](../SETUP.md) |
| [node-pty](https://github.com/microsoft/node-pty) | [claude-pty-vs-agent-sdk](./research/claude-pty-vs-agent-sdk.md), [ADR-0019](./adr/0019-claude-tasks-via-pty-hooks.md) |
| [tmux](https://github.com/tmux/tmux) | [claude-pty-vs-agent-sdk](./research/claude-pty-vs-agent-sdk.md), [ADR-0023](./adr/0023-persistent-claude-terminals.md), [node-shells](./research/node-shells.md) (targets, option scopes, terminal types, leaving), [ADR-0024](./adr/0024-shells-on-the-hub-page.md) |
| [xterm.js](https://github.com/xtermjs/xterm.js) | [node-shells](./research/node-shells.md) (inline `<style>` under CSP, [#4445](https://github.com/xtermjs/xterm.js/issues/4445); scrollback; its own words), [ADR-0024](./adr/0024-shells-on-the-hub-page.md) |
| [launchd](https://github.com/apple-oss-distributions/launchd) | [SETUP.md](../SETUP.md) |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | The earlier Assistant ran on it, as a preset of its own with dsh's tools and page panels turned off: [ADR-0013](./adr/0013-the-assistant-decides-nothing.md). Superseded by the Hub's own loop, which takes nothing from it, and retired: [ADR-0032](./adr/0032-the-assistant-runs-in-the-hub.md) |
| [DeepSeek API](https://api-docs.deepseek.com/guides/anthropic_api) | The Secretary's model, through its Anthropic-compatible Messages API: [deepseek-anthropic-api](./research/deepseek-anthropic-api.md), [ADR-0032](./adr/0032-the-assistant-runs-in-the-hub.md). Each account's key is checked and its balance and models read through the free `/user/balance` and `/models`, and each request is priced from the Markdown copy of its price page: [ADR-0049](./adr/0049-each-account-runs-its-secretary-on-its-own-key.md) |
