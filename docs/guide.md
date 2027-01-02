# Boss Agent guide

What Boss Agent does, how to install and run it by hand, and how to use it.
[README.md](../README.md) is the overview and shows how the parts fit together.
[SETUP.md](../SETUP.md) is the step-by-step procedure, with every config key,
`BOSS_*` variable and file under `~/.boss`. [ARCHITECTURE.md](../ARCHITECTURE.md)
explains the design.

The words Boss Agent shows you describe an office: you are the Boss, HQ is where you see everything, each machine is a Leader and each running agent is an intern; chat commands and config keep the earlier names ([CONTEXT.md](../CONTEXT.md), [ADR-0034](./adr/0034-the-boss-reads-an-office.md)).

## What it does

- **Watches every intern on the machine**, not just the ones you remembered to enrol. One global hook install and anything you start in any directory announces itself, forwards its Approvals, and reports what it did.
- **Forwards permission prompts and blocks until you answer.** Boss Agent imposes no timeout of its own. Tasks Boss Agent starts wait up to seven days; a terminal intern's hook gets Claude Code's default ~10 minutes, [measured](./research/claude-code-control-surfaces.md#21-the-600-s-hook-cap). Three buttons, because binary approval trains you to spam Approve.
- **Forwards the agent's own questions too**, with its options as buttons — not just "may I", but "which of these did you want". [Measured, not assumed](./research/claude-code-control-surfaces.md#4a-clarifications--the-agents-own-questions-): the surface for this is not the one the docs imply.
- **Forwards forms from MCP servers**, a field at a time, and types your answers back into the server's own schema ([§4b](./research/claude-code-control-surfaces.md#4b-elicitation--forms-from-mcp-servers-)).
- **Starts tasks, on Claude Code or Codex.** Type a message; it runs. You never have to pick a conversation to talk to, because you never talk to one ([ADR-0005](./adr/0005-tasks-not-conversations.md)). A Codex task asks for its Approvals and questions just like a Claude one ([ADR-0007](./adr/0007-codex-via-app-server.md)).
- **Shows a task working, and lets you halt it.** On Telegram the intern's prose streams into a live draft with Telegram's own stop button, once **Progress** is switched on for your channels; on HQ's page a running task also shows, in one line, how many tool calls it has made and the newest — the command, the file, the search — so a long stretch without a reply still shows what it is doing; everywhere, `/stop` halts what an intern is doing without letting it go.
- **Asks about a task without derailing it.** `/btw <question>` (or `/side`) in a task's box on HQ's page opens a side chat beside it: a copy of the task's conversation, made by its own agent, that answers about the work while the task keeps going and never adds to it. Follow up there, answer its Approvals there, and take an answer back into the task when you want it ([ADR-0027](./adr/0027-btw-opens-a-side-chat-a-fork-of-the-task.md)).
- **Archives completed work.** Mark a resting task complete from HQ's page to keep current lists focused on unfinished work. The Interns list keeps it under Archived, with Restore. New activity returns it to current work.
- **Keeps the interns you come back to at hand.** Pin one on HQ's page and it has a place of its own there, on every device you use, whatever it is doing and with its Leader offline too, until you unpin it. What awaits your call still comes first ([ADR-0059](./adr/0059-pinned-interns-stay-at-hand.md)).
- **Finds an intern by what was said in it.** Search on HQ's page looks through Titles, Projects, your words and the agents' answers, in the list you have open: all Leaders, or one Leader, Project or Repository, and the archive when you ask for it. An intern found by its conversation opens at the sentence, with the other places a tap away; on a phone, a conversation can be searched from its ⋯ page too ([ADR-0061](./adr/0061-interns-are-found-by-what-was-said.md)).
- **Says what every intern, Project and Leader is doing.** Each intern is working, standing by, awaiting your call, or off duty, and says why it stopped where it did: failed, crashed, halted, internship over, or lost contact. A Project checked out on several machines is one piece of work on HQ, grouped by its git remote. Server details show OS/kernel, CPU readings, memory/swap, disk, network addresses, service runtime and agents ([ADR-0014](./adr/0014-a-repository-groups-projects-across-nodes.md)).
- **Tells you when work has come to rest, and what it produced** — not a text heuristic, but the agent's own turn boundary, carrying the answer so you do not have to go and look.
- **Labels every message, and lets you choose what reaches you.** Every message in the chat and every line in Activity says which kind it is: a word on the way, a result, a background task waking itself, a warning. Each kind has two switches on HQ's page, one for Activity and one for your phone, and tapping a label in Activity opens its switches. The sentence or two an intern says between steps stays off your phone until you switch **Progress** on; when an instruction ends, one message carries the whole answer. Approvals, questions and plans always come through ([ADR-0029](./adr/0029-a-user-chooses-which-notifications-reach-them.md), [ADR-0044](./adr/0044-every-message-names-its-category.md), [ADR-0052](./adr/0052-what-an-intern-says-on-its-way-is-not-its-result.md)).
- **Keeps your todos beside your machines.** A Todo on HQ's page is yours alone and sits on no particular Leader or Project. Tick it off from your phone and every page you have open follows ([ADR-0026](./adr/0026-a-todo-belongs-to-its-user-on-the-hub.md)).
- **Opens a real terminal on any of your machines from HQ's page.** A Terminal keeps running with the page closed, through restarts and updates, until you close it; open it again from anywhere and its scrollback comes back. Nothing typed or printed is recorded ([ADR-0024](./adr/0024-shells-on-the-hub-page.md)).

The intern is genuinely blocked while an Approval or a question sits on your phone, and carries on the moment you tap. A task Boss Agent started waits up to **seven days**: Claude Code cancels a parked permission hook at ~600 s by default, and Boss Agent gives the hooks of its own tasks a longer deadline ([ADR-0004](./adr/0004-approvals-park-indefinitely.md)). An intern you started in a terminal keeps that default ten minutes, but nothing is lost when they run out: the prompt on your screen survives the cancellation and still works, which is [measured, not assumed](./research/claude-code-control-surfaces.md#21-the-600-s-hook-cap).

Claude tasks run in an interactive PTY and report text, tool activity, questions
and completion through hooks ([ADR-0019](./adr/0019-claude-tasks-via-pty-hooks.md)).
The page and IM use the existing chat and approval interfaces; the page's Terminals
are separate terminals and never an agent's own screen. Your transcripts and
tokens stay on your machine; interns you started yourself in a terminal still
require an available control connection for remote
input ([ADR-0018](./adr/0018-session-policy-independent-of-origin.md)).

## Requirements

- Node 20 or newer, and pnpm
- Claude Code or Codex, which HQ's Agents page can install, with the hooks described in [SETUP.md](../SETUP.md); native build tools for `node-pty` on platforms without a prebuilt binary. See [Upgrades](#upgrades) for the real-agent acceptance checks.
- A chat credential for **Telegram** (a bot token), **Feishu/Lark** (a self-built app), or **DingTalk** (an enterprise-internal robot). A standalone Leader has its own credential; Leaders bound to HQ use their User's HQ-hosted bot ([ADR-0015](./adr/0015-hub-owns-messaging-for-bound-nodes.md)).

## Install

For a deployment with dependencies, PATH, background services and terminal tools
prepared automatically, use the shared installer:

```bash
bash scripts/install.sh --role hub --public-url https://hub.example.com
```

Supply an already reachable HTTPS address, or use the installer's TLS options.
For new Leaders, **Add Leader** on HQ's page gives a badge and one line to run on the
new computer; the line asks for the badge and installs everything
([ADR-0055](./adr/0055-one-line-makes-a-computer-a-leader.md)). Installation and later
updates share dependency checks, including tmux >=3.4 on older distributions, flock,
tic and native build tools.
A Leader gets Claude Code or Codex when you install it from that Leader's **Agents**
page on HQ, or with `boss agent install`; you sign in to it yourself. See
[automatic installation](../SETUP.md#automatic-installation-and-updates) for the
supported platforms, Leader installation, exclusions and acceptance checks.

For manual setup or development:

```bash
git clone <this repo> boss-agent && cd boss-agent
pnpm install && pnpm build
```

The steps below run the CLI from the checkout, as `node packages/cli/dist/main.js`; the installer puts the same CLI on your PATH as `boss`.

**1. Write a starting config.** Run this in the directory you want the first Project to point at:

```bash
node packages/cli/dist/main.js init
```

The walkthrough below is for Telegram. For Feishu or DingTalk, add `--connector feishu` or `--connector dingtalk`: `init` then writes that platform's config template and prints its own setup steps in place of steps 2–4 here, after which `start` and `doctor` are the same.

**2. Create a bot.** Message [@BotFather](https://t.me/BotFather) → `/newbot`, then save the token with tight permissions:

```bash
install -m 600 /dev/stdin ~/.boss/telegram.token <<< 'PASTE_TOKEN_HERE'
```

Talk to the bot in a **private chat**: that is where Telegram shows a task's live draft and its stop button. In a group, or on HQ while **Progress** is off for your channels, Boss Agent falls back to a "typing…" indicator.

**3. Start it.**

```bash
node packages/cli/dist/main.js service --install
```

Run the printed systemd or launchd commands to start both the independent
Desk and the Leader. For foreground development, run
`node packages/cli/dist/main.js desk start` in one terminal, then
`node packages/cli/dist/main.js start` in another. The Desk owns agents and
running commands, so restarting the Leader or HQ leaves them running.

**4. Send `/start` to your bot.** It replies with your numeric Telegram id. Put that in `~/.boss/config.json` as `connector.operatorId` and restart — until you do, the first person to message the bot claims it.

**5. Check your work.**

```bash
node packages/cli/dist/main.js doctor
```

Complete the phone, card and real-session acceptance checks in [SETUP.md](../SETUP.md).

### Run it as a service

```bash
node packages/cli/dist/main.js service --install
```

Prints the follow-up commands for systemd or launchd. On Linux, **`loginctl enable-linger $USER` is not optional** — without it the Leader goes down when you log out and your phone goes quiet.

### Watch the interns you start yourself

```bash
node packages/cli/dist/main.js observe --install-hooks
```

**This is not optional in spirit.** It is what makes the chat box a feed of the machine rather than of the tasks you happened to start from it. It installs four hooks — the intern announcing itself, its Approvals, its questions, and it coming to rest — into `~/.claude/settings.json`, so any Claude Code you start, in any directory, reaches your phone. `--project` (or `--dir`) narrows it to one directory's `.claude/settings.local.json` if you would rather it did not.

`--forms` adds a fifth: forms from MCP servers go to your phone too. Off by default, because in a terminal that hook runs *before* the form is drawn rather than racing it the way a permission prompt does — so with it on, a form waits for your phone (up to ten minutes) instead of appearing on the screen in front of you. Tasks started from the phone forward forms regardless; they have no screen.

An intern in a directory that is not a registered Project still shows up, attributed by its folder name in brackets.

**Codex too**, if it is installed: the same command writes to `~/.codex/hooks.json`, because Codex 0.147.0's hooks are Claude Code's shape field for field. `--agent claude|codex|all` narrows it. Two things Codex needs that Boss Agent will not do for you, both reported by `doctor`: `[features] hooks = true` in `~/.codex/config.toml`, and approving Boss Agent's hook when Codex asks you to trust it. And one honest gap — **Codex has no per-instruction completion event**, so a Codex intern tells you when it starts, what it wants approved, and when it ends, but not "that instruction is done". It backs the file up first, keeps the last three backups, takes a lock, writes atomically, and **refuses outright if the file is not valid JSON** rather than replacing it — that file holds your auth token and MCP configuration, and hooks belonging to other tools, all of which survive untouched. `--uninstall-hooks` removes exactly what it added and nothing else.

Daemon-origin interns need none of this: their hooks are passed inline at spawn and nothing is written to disk.

### Run HQ: every machine on one bot and page

**HQ** gives each User one bot and a page for all their Leaders. Each Leader
dials out to HQ, so only HQ needs to be reachable. Once `hub` is
configured on a Leader, all IM runs on HQ; the Leader's local `connector` is
inactive. The bot and page see the same Approvals, and the first answer wins
([ADR-0015](./adr/0015-hub-owns-messaging-for-bound-nodes.md)).

**On HQ's machine:**

```bash
node packages/cli/dist/main.js hq init             # writes ~/.boss/hub.json, creates "admin" and prints its password, once
node packages/cli/dist/main.js service --hq --install    # or: hq start
```

`hq init` listens on `127.0.0.1:7878`. The simplest way to open the page from elsewhere is a tunnel: `ssh -L 7878:127.0.0.1:7878 hub-machine`, then browse to `http://127.0.0.1:7878/`. To serve it on a network, choose one of these:
- give `hub.json` a `tls: {cert, key}`;
- put it behind a TLS proxy;
- on a private network such as Tailscale, set `"insecure": true`.

Without one of these, a non-loopback `--listen` is refused.

**Accounts** ([ADR-0012](./adr/0012-users-own-nodes.md)). Sign in as `admin` and create an account for each person; each gets a generated password, shown once, which they can change after signing in. The Admin can reset a password and disable an account, and sees each User's Leaders and whether they are online, but never what they are doing, and steers no Leader. The same jobs from a shell on HQ's machine: `hq add-user <name> [--admin]`, `hq reset-password <name>`, `hq users`.

**Adding a Leader.** Sign in as yourself, open *Leader management* and press **Add Leader**. Name the Leader, and the page shows its badge, this once, and one line. Run the line in a terminal on that computer, which needs Ubuntu or Debian with systemd, and paste the badge when it asks:

```bash
curl -fsSL https://hub.example.com/en/install.sh | bash
```

If Boss Agent is there already, it lists the files it found and asks whether to overwrite them. Tasks, Projects and other settings stay, and the old configuration and badge are kept in `~/.boss/backup/`. [SETUP.md](../SETUP.md#add-an-ubuntudebian-leader-from-the-page) says what it does step by step.

On macOS, or by hand from a checkout, save the badge and name HQ yourself:

```bash
mkdir -p ~/.boss && (umask 077 && printf '%s\n' 'bal_…' > ~/.boss/hub-node.token)
boss init --hq wss://hub.example.com       # on a fresh machine; otherwise set "hub" in ~/.boss/config.json
```

Then restart the Leader safely. `doctor` checks the badge, transport and connection,
and skips the inactive local IM credential. If HQ is down, the Leader carries on and
reconnects without starting a local bot.

**IM on HQ, from the page.** Open *Message channels*, choose Feishu,
Telegram or DingTalk, and follow its bot/app preparation guide. Enter the
credentials, test them, and **Save and apply**. HQ saves secrets privately
without returning them to the page, and reconnects only that channel. Complete
the listed publication/subscription steps, send `/start` and `/status` from the
phone, refresh the page and **Pin this user**. No server file edit or service
restart is needed. A credential check alone does not verify phone delivery or
card buttons; the guide lists the remaining checks.

One User can have one bot per platform, with a separate credential for every
entry. Existing `hub.json` entries appear on the page too. Safely release the old
Leader's IM connection before starting that credential on HQ. Send `/start`
to HQ's bot; `/projects` lists the Projects on your online Leaders by folder,
`/new laptop/app <message>` starts a task in Project `app` on Leader `laptop`, and
`/status` shows the fleet, including offline state.
Only that User's Leaders appear. An HQ restart restores requests still pending on
the Leaders without starting an instruction. [SETUP.md](../SETUP.md) §5 gives the
configuration, migration and phone acceptance steps.

**Server information.** In *Leader management*, select a Leader's name.
Refresh its report without starting a task. CPU use is averaged between reports;
unavailable fields remain unavailable, and offline Leaders' reports are marked
stale. The page shows only the signed-in User's Leaders.

**Workspace and status.** Under each Leader, the navigation lists the Interns that are
working, waiting on you, holding a report you have not read or still running background
work, each under its Project with its state in colour; an Intern's tab shows the same
state as a dot. Expand a Leader to select any of its Projects;
Awaiting your call, Interns and Activity follow that scope, and New conversation selects
the same Project. **Project management** keeps the view across Leaders.
**System status** leads with an overview
and items needing attention, followed by compact resource/channel cards and
resource history. Diagnostic fields expand on demand. Select **Awaiting your call**
in the top bar to see cards from all Leaders. **Help**, last in the
navigation, is the guide to daily use from chat: who is who, starting tasks, answering cards,
following and halting work, continuing a task, the commands, and what differs in
each app.

The same page replaces a Leader's badge and removes a Leader; either cuts off a connected Leader at once. From a shell on HQ's machine: `hq add-leader <name> --user <username>`, `add-leader <name> --rotate`, `remove-leader <name>`, `hq leaders`; these cut a connected Leader off within 30 s.

The page is one client of HQ's API. The Android app in `apps/android/` shows that same page on a phone ([ADR-0028](./adr/0028-the-android-app-shows-the-hub-page.md)). To install it, open HQ's page in the phone's browser, open **Settings** and tap **Download** beside *Android app*; the same package is on the repository's GitHub Releases. After that it updates from HQ: when HQ offers a newer release, the app's bar shows **Update app**, and one tap installs it over the app, which keeps its sign-in ([ADR-0048](./adr/0048-the-android-app-updates-itself-from-hq.md)). [SETUP.md](../SETUP.md#the-android-app) says how to build it and how its releases are made. It is always HQ's current page: after an update, the app, like a browser tab left open, switches to the new page the next time you come back to it ([ADR-0047](./adr/0047-an-open-page-follows-the-files-hq-serves.md)). Once you sign in there, it also shows HQ's pushes as the phone's own notifications, even with the app closed: what waits on you, which pops up and sounds, and how each task went. It holds its own connection to HQ for them, so no Google or phone-maker service is involved, and it keeps a quiet *Connected to HQ* line in the notification shade while it does ([ADR-0046](./adr/0046-the-android-app-holds-its-own-connection-for-push.md)). Which kinds arrive is the Channels column of HQ's Notifications view; tapping one opens its task. An iOS app or native screens, when they come, will be further clients, and [docs/hub-api.md](./hub-api.md) is their contract.

### Plan with the Secretary

With HQ running you can also just say what you want done. The **Secretary** runs on HQ: in the page's Secretary view and, on an HQ that hosts a Feishu chat, in that chat, as one conversation ([ADR-0032](./adr/0032-the-assistant-runs-in-the-hub.md)). It reads your Leaders, Projects, tasks and Todos, splits a requirement into steps, each on a Leader, Project and intern, and puts them in a Proposal. Nothing starts until you press Start; the Proposal then becomes a Todo whose steps are linked to their tasks. A step it plans starts in the agent's plan mode, so the intern in that Project writes the detailed plan and you confirm it before anything runs. Asked to answer an Approval, a question, a form or a plan, it drafts the answer as a Proposal, and nothing is answered until you press Send; it may suggest a permission Mode for a step, but never Bypass permissions or Full Access, which only you pick ([ADR-0037](./adr/0037-the-secretary-drafts-answers-and-modes.md)). It can propose one command to run on a Leader, such as a disk check, which runs once when you press Run, and files you send it on the page go to the intern a Proposal is for ([ADR-0038](./adr/0038-the-secretary-runs-commands-and-hands-on-files.md)).

It can also manage HQ for you, as far as your account reaches: ask it to add a folder as a Project, give a Leader a new badge, switch a notification, archive tasks or update a Leader, and it puts the changes in a Proposal that runs, through the page's own routes, only when you press Confirm ([ADR-0036](./adr/0036-the-secretary-acts-through-its-accounts-api.md)). It then tells you what each change did. A Proposal that shows or takes a secret, such as a new badge, is confirmed on the page.

In that Feishu chat, typing goes to the Secretary, and tasks start only from its Proposals: Start, or `/confirm <proposal>`. `/new`, `/continue` and `/settings` are off there; the cards awaiting your call, `/stop` and `/kill` work as before.

It runs on DeepSeek's API, on a key of your own: paste it in **Settings**, group **Secretary**, where you also pick its model and see the key's balance and what your Secretary used and cost today, this month and in all ([ADR-0049](./adr/0049-each-account-runs-its-secretary-on-its-own-key.md)). Every account adds its own, the Admin's too, and nobody spends another's.

[SETUP.md](../SETUP.md#6-configure-the-secretary) §6 has the rest, including what is sent to DeepSeek. In **Project management**, **Initialize** has a Project's own intern write its profile, reading only, for the Secretary to route by ([ADR-0033](./adr/0033-a-projects-knowledge-is-written-by-its-own-agent.md)).

## Using it

**Just type.** A plain message always starts a new task: in the default Project when one is set (`connector.defaultProject` on a Leader, **Default Project** under a channel's Optional settings on HQ), at once when there is only one Project, and otherwise from a one-tap Project card. Everything after that happens on the cards it sends back.

| | |
|---|---|
| `/new [project] [message]` | Start a task somewhere specific. On HQ's bot the Project is written `leader/project` |
| `--codex` · `--plan` · `--accept-edits` · `--read-only` · `--mode <mode>` | Before the message: the agent, and which of its own modes it runs in |
| `/projects` | The Projects a task can start in |
| `/status` | Which interns are working, here and in your terminals |
| `/pending` | Approvals, questions and plans awaiting your call |
| `/approve <id>` · `/deny <id> [reason]` | Decide without the buttons; `/approve` also executes a plan |
| `/answer <id> [words]` | Answer a question in your own words, or revise a plan; with no words, continue planning |
| `/cancel <id>` | Dismiss a request without deciding: it goes back to the agent, unanswered |
| `/stop [intern]` | Halt what an intern is doing, and keep the intern |
| `/kill [intern]` | Let an intern go |
| `/continue <intern> <message>` | Send another message to a task Boss Agent started |
| `/settings <intern> [--model ID] [--effort LEVEL] [--work-mode MODE] [--mode MODE] [--interrupt]` | Show a task's model, reasoning effort and modes, or change them for its next instruction |
| `/files [--node name] [absolute path]` · `/preview [--node name \| --session id] path` | Browse a Leader's folders; preview a file and receive it |
| `/whoami` | Your id on this platform |
| `/help` | These commands, in chat |

Typing never continues anything: a plain message is always a new task, and so is a
reply to a card. To send a task another message, use `/continue` with its intern's id,
or open the task on HQ's page and write there. Chat names an intern by its
Project and Title, not by its id: `boss status` on the Leader prints the ids, and on
HQ the task's address ends in `#task=<leader>/<intern>`, typed in chat as
`<intern>~<leader>`. DingTalk adds `/allow <id>`, which approves for the whole internship.
On HQ, the page's **Help** is this guide in every language, with what differs on
Feishu, Telegram and DingTalk.

**On a phone**, HQ's page and the app have a layout of their own ([ADR-0053](./adr/0053-a-phone-has-a-layout-of-its-own.md)):

- **Interns** opens first: what awaits your call at the top, then the ones you pinned, new reports, interns at work, those standing by, and those quiet for three days, one line each. Tap one to open its conversation, where you answer what it asks. The button at a row's end archives it at once, and **Restore** takes that back.
- **The bar at the foot** leads to Interns, Activity, a new conversation (**＋**), the Secretary and Todos. **Menu**, at the top left, has your Leaders and Projects, management and your account.
- **＋** opens a page to type in, with the Project you were looking at, or the last one you used, already chosen.
- **In a conversation**, **⋯** or the title opens its Properties, with Side chats, Browse files, **Pin**, and Archive or Halt at the top and **Let go** at the end. Tap the box to see the model, effort and permissions of your next message. The number at the top opens your open conversations.
- **In Activity**, tap a line to open its conversation, or its category to choose whether that kind shows and sends.
- **Leaders and Projects** are a row each: tap one to open it, or **⋮** for what you can do with it. A file has **⋮** too: download, copy, refresh, the folder above, and the way to another file ([ADR-0057](./adr/0057-a-phone-shows-its-tables-as-rows.md)).
- **A Terminal** has the whole screen ([ADR-0058](./adr/0058-a-terminal-fits-a-phone.md)). Drag to scroll, hold a word to select it, tap to type, and tap a web address to open it; two fingers size the text. The row under it has the keys a phone's keyboard has not, and **⋮** has **Wrap lines**, which you turn off for a wide table.
- **Back** closes what lies over the page, then goes to the page before.
- **While you scroll**, the top bar folds into a strip that names the page; a tap on it brings the bar back, and so does reaching the newest message or the list's top.

**The connection** says what it is doing ([ADR-0054](./adr/0054-the-boss-sees-what-the-connection-is-doing.md)). Opening the page or the app shows that it is connecting, that this is slow, or what is wrong: no network, HQ out of reach, or HQ not running, as during an update. It tries again by itself, and **Retry now** does so at once. When the connection drops while you read, what you are reading stays, and a line at the top says that it is reconnecting and how old what you see is.

Added to the home screen (in the browser's menu, *Add to Home screen* or *Install app*), the page opens on its own, with none of the browser's bars ([ADR-0045](./adr/0045-the-work-takes-the-room.md)).

**From the terminal**, `boss logs [intern-or-project] [-f]` shows what tasks did — prompts, output, tools, and every Approval with how it was decided — straight from the EventLog, with the Leader running or not.

**When Boss Agent itself misbehaves**, `boss service-logs` shows what the Leader, the Desk and HQ logged — the debug tier included, which is always recorded — on the machine or, with `--hq`, for any of your Leaders without a shell on it. See [SETUP.md](../SETUP.md#service-logs).

**The text fallbacks are not a nicety.** Telegram's button presses carry a hard 150-second TTL: press one while the Leader happens to be restarting and it is lost forever, silently, leaving you looking at a spinner. A typed `/approve` survives 24 hours. Every Approval card shows both.

## Configuration

`~/.boss/config.json` (override the directory with `BOSS_HOME`, the file with `BOSS_CONFIG`):

```jsonc
{
  "maxWarmSessions": 3,              // resident agents. Parked interns are exempt.
  "idleTimeoutMs": 1800000,          // evict a resident, idle intern after 30 min
  // heartbeats for a park with no horizon. Inside the agent's ~10 minutes they are
  // derived from that window instead, keeping whichever of these still fit in it.
  "reminderScheduleMs": [3600000, 21600000, 86400000],
  "approvalHardCapMs": null,         // auto-deny age. null = wait forever (the default)
  "logLevel": "info",
  "language": null,                  // what the bot speaks: "zh-CN", "zh-TW", "ja-JP", "ko-KR". null = English
  "agent": {
    "kind": "claude",                  // the agent a Project gets unless it names one
    "model": null,
    "codex": { "model": null }         // only if some Project uses Codex
  },
  "projects": [
    { "name": "app", "cwd": "/home/me/code/app", "model": null },
    { "name": "tools", "cwd": "/home/me/code/tools", "agent": "codex" }
  ],
  "connector": {
    "kind": "telegram",
    "tokenPath": "/home/me/.boss/telegram.token",
    "operatorId": 123456789,
    "defaultProject": "app"        // where a bare message goes. Unset = ask, every time.
  }
}
```

There is no permission setting here, and that is deliberate: Boss Agent makes no decisions ([ADR-0011](./adr/0011-boss-agent-makes-no-decisions.md)).
- **What asks is up to the agent.** A task runs in the Mode you pick for it, from the agent's own list: Claude Code's `--permission-mode`, or a Codex `/approvals` preset.
- **With no Mode picked**, the agent runs in its own default, meaning your `~/.claude/settings.json` or `~/.codex/config.toml`. If those say `bypassPermissions` or full access, that is what an unpicked task gets.
- **Before a message:** `--plan`, `--accept-edits` or `--read-only` picks a Mode, and so does `--mode <mode>`.
- **An older config's `ask` lists are ignored.** `boss start` and `boss doctor` say so.

`maxWarmSessions` bounds *idle* residency, and does not limit how many tasks run at once — a task releases its agent the moment it finishes, and one that is working or awaiting your call may not be stopped at all. Going cold is not losing anything: the transcript survives and `--resume` still works.

Only the `connector` block differs by platform. `init --connector` writes the right one; the shape for Feishu/Lark and DingTalk is:

```jsonc
  "connector": {
    "kind": "feishu",
    "appId": "cli_xxxxxxxx",
    "appSecretPath": "/home/me/.boss/feishu.secret",
    "domain": "feishu",             // "lark" for open.larksuite.com
    "operatorOpenId": "ou_...",     // /whoami prints it; unset = first message claims the bot
    "defaultProject": "app"
  }
```

```jsonc
  "connector": {
    "kind": "dingtalk",
    "clientId": "dingxxxxxxxx",      // the app AppKey
    "clientSecretPath": "/home/me/.boss/dingtalk.secret",
    "operatorStaffId": "...",        // /whoami prints it; unset = first message claims the bot
    "defaultProject": "app"
  }
```

The secret goes in a mode-`0600` file (or `BOSS_FEISHU_APP_SECRET` / `BOSS_DINGTALK_CLIENT_SECRET`), never inline — `doctor` warns otherwise. On DingTalk there are no callback buttons behind NAT, so every button on a card is a pre-filled command the tap sends back as a message; the buttons and the `/approve`-style text fallbacks are the same thing ([ADR-0006](./adr/0006-feishu-and-dingtalk-on-a-single-node.md)).

## Languages

Boss Agent speaks English, Simplified and Traditional Chinese, Japanese and Korean, on the bots, HQ's page and push notifications.

- **The bot** speaks its host's `language`: the Leader's when standalone, HQ's when bound.
- **HQ's page** follows your browser, and has a picker in **Settings** that it remembers.
- **Push notifications** use `"language"` in `hub.json`, which is also the page's default when the browser asks for nothing HQ has.

A tag with no catalog of its own finds the closest one: `zh-HK` gets Traditional Chinese and `ja` gets `ja-JP`. Anything else gets English.

**Adding a language is one file.** Copy `packages/i18n/locales/en.json` to `<tag>.json` (say `fr-FR.json`), translate the values, and check it:

```bash
pnpm build && pnpm i18n:check
```

- **Placeholders.** Keep every `{placeholder}`. You can move it anywhere in the sentence.
- **Plurals.** Where the English has `one` and `other` forms, give the forms your language uses. For Chinese, Japanese and Korean that is `other` alone.
- **Complete translations.** Translate every key. One left out would show in English, so the check fails until none is.
- **The check.** It lists what is still in English and anything that would show up broken, and fails on either.
- **Removing a language.** Delete its file.

No other file names the languages. A new or reworded English string in `en.json` lands with its translation in every other catalog, in the same change: `pnpm test` fails on a missing one, and on words HQ's page writes without a key. [ADR-0009](./adr/0009-one-catalog-per-language.md) has the design.

## Security

One Boss per Leader. On HQ, each User sees and steers only their own Leaders. Read [ARCHITECTURE.md §5](../ARCHITECTURE.md#5-security-model) before deploying.

- Authorisation is pinned to a stable id, including on button presses, which are checked against the *presser* rather than the chat: your numeric Telegram id, or Feishu's per-app `open_id`, or DingTalk's organisation staff id. Usernames, nicknames and mobile numbers are never authorised on — they are reassignable.
- **Pin your id for your platform** (`connector.operatorId` / `operatorOpenId` / `operatorStaffId`). Bootstrap-on-first-message is a convenience with a trust-on-first-use hole, and only works within 15 minutes of start-up.
- Boss Agent makes no decisions. What needs asking is the agent's mode and settings, and the answer is yours; Boss Agent relays, and where it cannot, hands the request back to the agent unanswered ([ADR-0011](./adr/0011-boss-agent-makes-no-decisions.md)).
- Each platform's credential (Telegram bot token, Feishu app secret, DingTalk client secret) lives in a file at mode `0600` and is never logged. `doctor` checks the mode.
- **An HQ sign-in approves anything on that User's Leaders, and opens a Terminal on each of them** unless that Leader's config sets `"shells": false`; the Admin's can reset anyone's password. Passwords are hashed with scrypt; a sign-in lasts 30 days, ends on sign-out or a password change, and the page keeps it for the browser session unless you tick Remember. Repeated wrong passwords are throttled. Each User sees only their own Leaders ([ADR-0012](./adr/0012-users-own-nodes.md)). A non-loopback HQ without TLS is refused unless you say `insecure`. The page runs under a strict CSP and never renders agent text as HTML. See [ARCHITECTURE.md §5](../ARCHITECTURE.md#5-security-model).
- A crashed Daemon cannot cause unattended tool execution — and not because it "fails closed", which it does not. See [ADR-0004](./adr/0004-approvals-park-indefinitely.md). In a terminal the decision is simply left with you: the prompt stays on screen and waits. Observed in a real terminal, not inferred.

## Development

```bash
pnpm build          # tsc project references
pnpm test           # build, then the tests (node:test)
pnpm lint           # ESLint, with the repo's own rules in scripts/
pnpm check          # the ADR-0001/0007 seam checks, lint, then the tests
pnpm i18n:check     # every translation against en.json
```

Four suites are skipped by default because they drive the **real** agent binaries and spend real tokens:

```bash
BOSS_SMOKE=1       node scripts/test.mjs packages/cli/dist/smoke.test.js
BOSS_TTY=1         node scripts/test.mjs packages/cli/dist/tty.test.js        # also needs tmux
BOSS_PARK=1        node scripts/test.mjs packages/cli/dist/hook-park.test.js  # deliberately slow: ~10 min
BOSS_SMOKE_CODEX=1 node scripts/test.mjs packages/cli/dist/smoke-codex.test.js
```

`scripts/test.mjs` is what `pnpm test` runs too. It points `TMPDIR` at one directory per run under `.tmp/`, and removes it when the run ends, so the tests' fake homes, databases and sockets never pile up in `/tmp`. `BOSS_KEEP_TMP=1` keeps it, and prints where.

The Claude smoke test uses the default PTY adapter: it asks for a shell command,
waits for the Approval through a real hook and socket, approves it, and checks the
command actually ran. It also halts a parked instruction, continues the task,
and checks an MCP form. The Codex smoke test does the same through its native
protocol. Nongated PTY fixtures use real terminals and hook processes without
calling a model; they do not replace these real-agent checks.

The Claude suites run the agent in a config directory of their own, carrying only the `env`, `model` and login from yours. Their transcripts stay out of your `~/.claude`, and the hooks `observe --install-hooks` put there do not see them, so nothing reaches your own Leader or your phone. The Codex smoke test runs with your real `~/.codex`; its app-server threads were measured not to fire Codex's hooks.

`roundtrip.test.ts` runs the same loop with a faked agent but a **real hook process**, for both an Approval and a question. It is the test that caught an answer being assembled correctly by every unit test and then never passed to the hook at all.

The TTY test runs it in a **real terminal**, where the request has a second possible answerer — the human sitting in front of it. It checks that a remote decision dismisses the on-screen prompt without a keystroke, in both directions, and then the property the whole design rests on: **with the Daemon killed under a parked hook, the local prompt stays up and the human decides.** Boss Agent going away hands the decision back to you; it does not answer for you, and nothing runs unattended.

The park test holds an Approval and never answers it, to find out how long the platform actually allows — the question that turned "no timeout" into "~10 minutes". It fails with the measured death time, so if Anthropic moves the cap you get the new number rather than a green tick.

### Upgrades

The native input driver, hook payloads and decisions, MessageDisplay delivery,
aggregate Stop records, interruption markers and parked-hook lifetime need
verification after Claude Code upgrades. Historical provider checks used 2.1.266
and 2.1.283. The PTY input and Stop aggregate were checked on 2.1.316 using a
local fake model, including two queued instructions through the actual adapter; real
provider, phone and long-park acceptance are still separate checks
([research](./research/claude-code-control-surfaces.md)). Codex's app-server
is experimental too ([research](./research/codex-app-server.md)). **Run the
suites above after every Claude Code or Codex upgrade.**

That last one is a caution about this list, not just an entry on it. The hook lifetime was recorded here as unlimited on the strength of a 400-second experiment, and stayed wrong until an Approval died in real use at 599 s. An experiment that stops short of a limit cannot see it, so prefer a bound you have actually crossed to one you have only reached.

## Status

v3. An HQ to see and answer every machine from a bot and web page, with an API ready for phone apps ([ADR-0015](./adr/0015-hub-owns-messaging-for-bound-nodes.md), [docs/hub-api.md](./hub-api.md)). One IM credential per standalone Leader, or per User and platform on HQ: Telegram, Feishu/Lark and DingTalk. Claude Code and Codex are both startable from the phone and observed in the terminal ([ADR-0007](./adr/0007-codex-via-app-server.md)). Any number of tasks can run at once. Deferred work is in [ARCHITECTURE.md §6](../ARCHITECTURE.md#6-deferred-with-reasons); progress is in [ROADMAP.md](../ROADMAP.md).
