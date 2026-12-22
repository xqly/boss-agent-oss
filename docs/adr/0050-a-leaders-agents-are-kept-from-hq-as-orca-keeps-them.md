---
status: accepted
---

# A Leader's agents are kept from HQ, as Orca keeps them

> **Amended 2026-12-22.** The New task form no longer keeps agents. The Boss found its settings gear out of place: 「本来 agent 的管理，应该在 leader 管理页面里面，而不是在当前的这个页面中」. The gear is gone, and so are the form's Install Claude and Install Codex. The form still says when a Leader has no agent that can run, with a link to that Leader's Agents page in Leader management, and offers an agent once one can run. Each Leader's row in Leader management has Agents among its actions, because a phone shows the table's Agent column only after scrolling sideways.

On 2026-12-22 the Boss wrote: 「我希望当前能够支持 Claude 或者 Codex，如果服务器没有安装，它可以帮我们安装。前端怎么设计你可以帮我想想。我建议可以放到 leader 管理里面」. They turned down a first set of proposals, which pinned versions and left credentials alone, and asked that the design follow [Orca](https://github.com/stablyai/orca) as closely as it can: 「我希望你尽可能对标 orca」.

Until then, preparing every Leader installed Claude Code 2.1.321 and Codex 0.166.0 with npm, at each update, and integration stopped when either was missing. Nothing on HQ's page could install, update or sign in to an agent. The Leaders view listed each agent's version; the New task form offered both agents whether or not they ran.

## Decisions

The Boss's answers, 2026-12-22, to two rounds of questions, each of which said what Orca does. Every recommendation was taken.

- **Claude Code and Codex, either or both.** No other agent: Boss Agent adapts these two alone. A Leader with neither still joins HQ and runs Terminals; it starts no task until one is installed.
- **Each Leader has an Agents page, in Leader management.** Orca keeps agents on a host-scoped Settings page; here the Leaders table's Agent column summarises each Leader's and opens its page, which has a Leader switcher at its top. The page is Orca's grouped rows: New tasks (the default agent), Installed, Available to install. Each row shows the version and where it came from (Orca shows the command; a Leader is remote, so the version says more), the one action its state calls for, an Available switch, ⋯ (Docs, Sign in, Reinstall, Remove) and its details (Command and Environment). Server details no longer list agents.
- **Install is one tap and installs Boss Agent's own copy, as Orca installs its own.**
  - The official build: Claude Code's from its release folder, checked against its manifest's size and SHA-256; Codex's package from its releases, or GitHub's copy, checked against its SHA-256. No terminal, sudo, npm or apt.
  - The newest release, as Orca takes, not a version Boss Agent pins.
  - In `~/.local/share/boss-tools/agents/`, last on every path. A copy must answer its version before it is linked; one an intern runs stays until nothing runs it.
  - The page shows megabytes, Download · Unpack · Check and Cancel; a download is retried three times.
- **The Boss's own install comes first**, as Orca's "the user's install always wins": a Command they set, then one on the service's path, the login shell's path or a usual install folder, and only then Boss Agent's copy.
- **Nothing installs an agent unasked.** Preparation, Add Leader and updates no longer install either agent, and integration no longer requires one. An agent installed later gets its hooks and wrapper at once.
- **Boss Agent trusts its own Codex hooks.** Orca writes the trust for its hooks so Codex does not ask; this asks Codex's own server for each hook's hash and writes it with `config/batchWrite`, as Codex's `/hooks` "Trust all" does, and only for hooks Boss Agent wrote. Before this, the Boss trusted them by hand, and terminal Codex sessions did not report until they had. [AGENTS.md](../../AGENTS.md)'s installation rule still forbids trusting a hook by hand.
- **The default agent is `auto`:** the first agent that can run, Claude Code before Codex. Each agent has an Available switch for new tasks.
- **Updates follow one setting per User: Off, Reminder (the default) or Automatic**, as Orca's Agent CLI updates. Reminder offers each newer release on the Agents page and, for all Leaders at once, as Update agents (N) on Leader management. Automatic has HQ update each agent when no intern on it is at work. The Boss's own install runs its own update command, never with sudo; where its folder cannot be written, the page names the command to run. Unlike Orca, which updates its own copy silently, Boss Agent's copy follows the setting too, because Boss Agent reads Claude's screen and a new release can change it. Every Claude Boss Agent starts runs with `DISABLE_AUTOUPDATER=1`, as Orca's do, so the setting decides. Codex's shared server updates itself; that is Codex's, and the version shown is the CLI's.
- **An agent older than Boss Agent runs is marked Needs update** and starts no task, as Orca's "Update CLI for chat"; nothing upgrades it silently any more.
- **Only Boss Agent's copy can be reinstalled or removed.** Removing it stops the interns running on it, after a question.
- **Command and Environment, write-only.** A Command overrides where the agent is found. Variables, such as a gateway's address and token, are entered on the page, kept only in the Leader's config, never shown back and never journaled; HQ passes them through. No Arguments: Boss Agent sets Mode and model per task.
- **Sign-in stays the agent's own, as in Orca.** A task whose agent is missing, too old or signed out says so in its conversation, with Install, Update or Sign in beside it. Sign in opens a Terminal on the Leader running `claude auth login` or `codex login --device-auth` (a browser sign-in would return to the Leader's own localhost); pressing it again returns to that Terminal. The Agents page has Sign in too. The page shows no signed-in state and takes no API key.
- **The New task form offers only agents that can run.** Others are listed, disabled, with why. A Leader with none shows Install Claude and Install Codex in the form. Agent settings opens the Leader's Agents page.
- **The Secretary does what the page does** ([ADR-0039](./0039-the-secretary-does-what-the-page-does-at-once.md)): install, update, default agent, Available, Command and the update setting at once; removal on a card. It never sets variables, which carry secrets, nor signs in.
- **Messages.** Progress and results are shown on the page only, as a manual Leader update's are. An automatic update that fails sends one notice in the Automatic updates category; success sends nothing.
- **`boss agent list|install|update|remove`** does the same on a Leader, for one without HQ. `boss doctor` warns, and no longer fails, on a missing agent.
- **Carried over once:** an executable the installer recorded that the Leader finds by itself anyway is no longer taken for the Boss's command, and the `claude` default `boss init` wrote becomes `auto`. The npm copies move to the end of the path.
- **Left out of Orca's:** its accounts and usage, per-agent Arguments, per-host permission defaults, Chat or CLI, its other agents, and trusting folders, which Boss Agent already does for Claude's own prompt.

## Consequences

- A fresh Leader has no agent until its Boss installs one, from the page or the command line. Leaders that already have both keep them.
- `agent.kind`, `agent.<kind>.enabled` and `agent.<kind>.env` are Leader config, changed from HQ through `agents.change`, which neither HQ nor the Desk journals. A Leader without `agents.manage` shows "Update this Leader to manage its agents"; one without `shell.login` cannot open a sign-in Terminal.
- Claude Code installed from the page is the newest release. If it changes what Boss Agent reads on Claude's screen, that is fixed in Boss Agent; Reminder keeps existing Leaders where they are until the Boss updates them.
- Codex's trust is written by Codex. A hook anyone else wrote is still the Boss's to trust.
