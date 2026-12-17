---
status: accepted
---

# The Assistant is a Hub client on DeepSeek Harness, and decides nothing

> **Amended 2026-12-03 by [ADR-0037](./0037-the-secretary-drafts-answers-and-modes.md).** The Secretary may draft an answer to an Approval, a question, a form or a plan, as a Proposal the Operator sends or dismisses. It still decides nothing: only the Operator's Send answers, through the page's own route, and the seam check still keeps every decision word and endpoint out of its packages.

> **Superseded in part 2026-11-29 by [ADR-0032](./0032-the-assistant-runs-in-the-hub.md).** The Hub now runs the Assistant itself, calling DeepSeek directly, with no dsh process, no password and no page of its own; the model proposes cards that only the Operator starts. What stands is this ADR's rule: it decides nothing, and nothing can configure it to. Once the Hub's Assistant passed acceptance, the DeepSeek Harness page described below was retired, and its bundle (`packages/assistant-dsh`) and client (`packages/hub-client`) were removed with it.

> **Amended 2026-11-24.** The Assistant has Boss Agent's tools and nothing else. Put on dsh's `standard` preset, it had also been handed a shell, files, the web and subagents on the Hub's machine, and its page a terminal, a file browser, a folder picker and a plugin installer: on its first page the Operator picked a folder, and the Boss Agent checkout became its workspace. Now the page runs one preset whose only tools are the bundle's, with dsh's own presets and those panels off (`packages/assistant-dsh/web.patch.yml`, which setup writes into the profile it owns). The bundle turns off dsh-base's own tools in every profile, and a harness guard refuses any tool but its own, so one that another bundle or a later dsh release mounts is refused too. A smoke suite checks what the model is offered, with a local stand-in for the model.

Every surface Boss Agent has is a list to read and a card to answer: the IM bots, the Hub
page, the phone apps to come. The Operator wanted one more way in: to ask, in their own
words, "what is going on across my machines?" and "start this on that box", and have
something answer from the fleet's actual state. That is a model with tools, and the
question was where to put it without bending the rest of Boss Agent.

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`, MIT) is
an open-source agent runtime in which everything, the model adapter, the tool registry,
the session log and the agent loop, is a plugin on the Cordis framework. A plugin is a
module that exports `apply(ctx)`; a tool is one `ctx.tools.register(defineTool(…))`; a
**bundle** is an npm package with a `dsh.bundle` manifest that a **profile** installs
with `dsh plugin add`. It runs as a web page, as a one-shot headless command, as a
stdio SDK and as an ACP server. The Operator chose it as the runtime.

## Decision

**The Assistant is one more client of the Hub's Client API.** It runs inside DeepSeek
Harness as a bundle, and reaches Boss Agent only through `docs/hub-api.md`. The Daemon, the
Control Protocol, the Hub and the Connectors do not change.

Two packages:

- **`@boss/hub-client`** is a typed client of `/api/v1` for programs rather than pages:
  sign-in, Nodes, inventory, Projects, tasks, one Session's history, the event feed,
  and starting, continuing, stopping and ending a task. It depends on the protocol
  package for the payload types and on nothing from the Hub, so it carries no database
  and no server. It has no call that decides or withdraws an Approval, and none is to
  be added.
- **`@boss/assistant-dsh`** is the bundle. It registers ten tools over that client, six
  that read and four that write (start, prompt, interrupt and kill a task), and one
  `tools/pre-execute` policy that stops each of the four at the harness's own approval,
  so the Operator reads what is about to be sent and says yes or no. Under dsh's `never`
  approval policy such a call is refused, not waved through: the harness grants only an
  explicit `allowed-once`.

**The Assistant signs in as a User.** It holds that User's username and a password in
a mode-0600 file, signs in when it needs to and again after a 401, and sees exactly
that User's Nodes (ADR-0012). Everything it starts or stops is recorded as that User's.

**It decides nothing, and cannot be made to.** It never answers an Approval, a
Clarification or an Elicitation, and no setting enables it. `scripts/check-seam.sh` and
a test in the bundle refuse the decide and cancel endpoints and the decision words in
both packages, in code, comments and tool descriptions alike. ADR-0011 says a feature
that would answer on the Operator's behalf needs an Operator setting or does not ship.
This one does not get the setting either: a model that reads an agent's request and
guesses the Operator's yes is the exact thing ADR-0011 exists to keep out, and a flag
would only move the guess behind a config key.

**Push stays where it is; the Assistant pulls.** The bots and the page keep telling the
Operator what is waiting on them. The Assistant answers when asked, from the inventory
and the feed. dsh can start a Session from a webhook and write into one on a schedule,
but neither is an event the Hub could nudge it with, and the Operator already has a
phone that buzzes.

**Projects stay the Node's configuration.** The page can register an existing folder
through the Client API and the explicit `project.add` Control Protocol command. The
Assistant can only start a task in a Project that exists; it has no registration tool.

**Words.** The tool descriptions the model reads are English (ADR-0009). The one thing
the Operator reads from the bundle, the approval prompt, comes from the catalogs in
every language Boss Agent has, handed to dsh as a locale map.

## What is known, and how

dsh was read, not yet run against this code: its documentation at 0.2.1-rc.5 on
2026-10-30, which says that a `tools/pre-execute` listener may return `{kind: 'ask'}`
and that the call proceeds only on `allowed-once`; that the `never` policy answers
`rejected` without asking; that a webhook can only create a new Session; and that dsh
is a client of MCP servers but not one itself. The checks that only a running dsh and a
real model can make are manual acceptance checks, and the first of them is that a confirmed
call to start a task starts one and a refused one starts nothing.

## Considered and rejected

- **A Daemon upstream.** An "assistant link" beside the Connector and the `HubClient`
  would see one Node and would change the Daemon. The Hub already holds the fleet per
  User, and a new fleet-wide surface was always going to be a client of it (ADR-0008).
- **An MCP server first.** Harness-agnostic, and dsh can mount one, as can Claude Code
  and Codex. But the approval gate and the Operator-language prompt are dsh plugin
  code either way, so the native bundle comes first. The client package is the part
  an MCP server would share, and nothing here prevents adding one.
- **A User account of its own for the Assistant.** Every Node has one owner, so an
  account of its own would see none of the Operator's Nodes.
- **Deciding behind a flag.** Rejected above.
- **Its own notifications.** Deferred: the bots and the page already push, and dsh has
  no documented way to wake a Session on an outside event.

## Costs and constraints, accepted

- **dsh is a developer preview.** Its `SAFETY.md` says it is unaudited and must not be
  treated as production-ready, and it breaks compatibility between pre-releases. The
  bundle pins the releases it was built for in `engines.dsh`, and because it speaks
  only HTTP to the Hub, a dsh that breaks takes the Assistant down and nothing else.
  dsh needs Node 24.9 or newer; Boss Agent itself still runs on Node 20.
- **A password on disk.** It sits in `~/.boss/hub-password`, mode 0600, beside the IM
  secrets. A password changed on the page must be changed in the file too, or the
  Assistant's next sign-in fails and every tool says so.
- **The model reads attacker-influenced text.** Tool inputs and agent prose come from
  whatever the agents read, and could talk the model into proposing a task. The
  Operator's yes on each write is the defence, and the prompt names the Node and the
  Project or task about to be touched. What the Assistant shows the Operator from a
  `tool_input` is what the page shows too.
- **A task it starts looks like one the User started.** The Hub records `hub:<username>`
  either way. The Operator confirmed it, so that is true enough.
- **Model tokens cost money**, and are spent only when the Operator asks.
