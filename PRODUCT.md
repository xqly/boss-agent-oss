# Product

<!-- impeccable:product-schema 1 -->

Vocabulary follows [CONTEXT.md](./CONTEXT.md) exactly: Boss, HQ, Leader, Desk, intern, Project, Task, instruction, standing by, awaiting your call, Approval, Clarification, Elicitation. Since 2026-12-01 these describe an office ([ADR-0034](./docs/adr/0034-the-boss-reads-an-office.md)); the code keeps the earlier names (`node`, `session`, `turn`, `hub`). Architecture lives in [ARCHITECTURE.md](./ARCHITECTURE.md).

## Platform

web

HQ's page is the one visual surface today, and the Android app shows that same page on a phone ([ADR-0028](./docs/adr/0028-the-android-app-shows-the-hub-page.md)). The IM Connectors (Telegram, Feishu/Lark, DingTalk) render text cards inside each platform's own chat UI. Native screens on Android and iOS are possible further clients of the Client API ([docs/hub-api.md](./docs/hub-api.md)). None exist yet, and they are not part of this record's platform.

## Users

Claude Code users whom the vendor's own Remote Control excludes by policy: anyone behind a custom `ANTHROPIC_BASE_URL` or an LLM gateway, anyone authenticating with an API key rather than a claude.ai login, anyone running with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, and every Bedrock, Vertex and Foundry deployment. Codex users are served too. The author's own fleet is one instance of this group, not the design target.

Each Leader has exactly one **Boss**: a single technical person who owns it, installs Boss Agent from a git clone with a terminal, and is comfortable with tokens, systemd and config files. Their job is to keep agents moving while away from the keyboard. They answer what an intern is blocked on, start new work, halt work that has gone wrong, and learn what finished without going to look. Several Bosses may share one HQ, each signed in as their own User and seeing only their own Leaders; the Admin who keeps the accounts is often one of them, under a second account ([ADR-0012](./docs/adr/0012-users-own-nodes.md)).

## Product Purpose

Boss Agent puts every coding agent on the Boss's machines into one place they can reach from anywhere: a chat box on each Leader's IM bot and, with more than one machine, HQ's page. It forwards Approvals, the agent's own questions (Clarifications) and MCP forms (Elicitations), and it keeps the intern genuinely blocked until the Boss answers. It lets them start Tasks and halt instructions. It reports when work has come to rest and what that work produced.

Success means the Boss never loses time to an intern silently waiting on them, and never has to open a terminal to find out whether one is done.

## Positioning

- **For the excluded population.** No vendor path exists or is coming for gateway, API-key and enterprise-proxy users. Excluding them is deliberate vendor policy, and that policy is tightening.
- **Correct turn-state semantics.** Boss Agent tells standing by from awaiting your call using the agent's own turn boundary and hooks, not text heuristics. No comparable project has solved this ([docs/research/landscape.md](./docs/research/landscape.md)).
- **The whole machine, not just its own Tasks.** A single global hook install means interns started in a terminal also show in `/status`, forward their Approvals and report what they did.
- **Nothing sits in the middle.** No PTY, no terminal scraping, no reverse proxy in front of the model API, no cloud relay. Transcripts and tokens stay on the Boss's machines, and every Leader dials out, so only HQ needs to be reachable.

IM plumbing, multi-agent support and worktree orchestration are commodity, and Boss Agent does not compete on them.

## Operating Context

- **HQ's page is used equally as a quick phone glance and as a desktop tab left open.** Neither context dominates. The page must work for answering one waiting Approval in seconds on a small screen, and for watching a whole fleet on a wide one.
- **Several surfaces race.** A Leader can keep its own IM bot beside HQ. Both surfaces show every card, and whichever answers first wins, so the page must show when something was answered elsewhere. A Terminal-origin Approval also races the local keyboard prompt.
- **Waiting is time-bounded by the agent, not by Boss Agent.** Claude Code cancels a parked permission hook at about 600 s unless the hook sets its own deadline; the tasks Boss Agent starts set seven days, while a terminal intern keeps the default. Cards carry an expiry countdown, corrected for clock skew, and reminder heartbeats.
- **Links drop.** Leaders go offline and reconnect, and HQ marks an offline Leader's Approvals stale. The page shows its own link status and reconnects.
- **Agent-chosen text is displayed.** Tool inputs, prompts and prose come from the agent and are untrusted.
- **Deployment.** HQ is self-hosted. It listens on loopback by default and is reached through an SSH tunnel, TLS, a TLS proxy, or a private network. Each person signs in with a username and a password and sees only their own Leaders; an Admin creates the accounts and steers no Leader ([ADR-0012](./docs/adr/0012-users-own-nodes.md)).

## Capabilities and Constraints

- **HQ's page shows:** Leaders, what awaits your call (Approvals, Clarifications and Elicitations, answered from cards with the same summaries the Connectors use), starting a new Task on a chosen Leader and Project, interns across the fleet with their state and origin, Halt and Let go, an activity feed, Todos: the User's own list of what they mean to get done, which belongs to no Leader or Project ([ADR-0026](./docs/adr/0026-a-todo-belongs-to-its-user-on-the-hub.md)), Notifications: which kinds of message the User's channels and phones send them unasked, with every request that stops an agent always sent ([ADR-0029](./docs/adr/0029-a-user-chooses-which-notifications-reach-them.md)), and Terminals: a login shell on any of your own Leaders, which keeps running with the page closed until you close it ([ADR-0024](./docs/adr/0024-shells-on-the-hub-page.md)).
- **The Secretary** ([ADR-0032](./docs/adr/0032-the-assistant-runs-in-the-hub.md)) is a model HQ runs for each User, on DeepSeek, in one window on HQ's page. The Boss tells it what they want done; it reads their Leaders, Projects, Tasks and Todos, may ask back, and answers with a Proposal for each requirement: coarse Steps, each with a Leader, a Project, an intern, plan or direct, and the instruction. Start files the Proposal as a Todo and starts its Steps; each plan Step's intern writes the detailed plan the Boss executes as usual. It calls them Boss, in the office words of their language. Nothing runs before Start. The Secretary may draft the answer to an Approval, a Clarification, an Elicitation or a plan, which only the Boss's Send gives, and may suggest a permission Mode, never Bypass permissions or Full Access ([ADR-0013](./docs/adr/0013-the-assistant-decides-nothing.md), [ADR-0037](./docs/adr/0037-the-secretary-drafts-answers-and-modes.md)). The Admin has one too, for the accounts and HQ. It may propose one command to run on a Leader, which runs once on Run, and hands files sent to it on the page to the intern a Proposal is for ([ADR-0038](./docs/adr/0038-the-secretary-runs-commands-and-hands-on-files.md)). It routes by each Project's profile, which the Project's own intern writes once, reading only, when the Boss initializes it ([ADR-0033](./docs/adr/0033-a-projects-knowledge-is-written-by-its-own-agent.md)). It also runs HQ for the Boss as far as their account reaches — Projects, Leaders, channels, notifications, Todos, tasks, Terminals, updates — each change on a Proposal they confirm, and reports what it did; secrets are typed and shown on the page only ([ADR-0036](./docs/adr/0036-the-secretary-acts-through-its-accounts-api.md)).
- **Tasks, not conversations** ([ADR-0005](./docs/adr/0005-tasks-not-conversations.md)). Typing starts a Task, and nothing continues a conversation. The exception is an HQ-hosted Feishu chat on an HQ that runs the Secretary: typing there talks to the Secretary, and tasks start only from its proposals ([ADR-0032](./docs/adr/0032-the-assistant-runs-in-the-hub.md)). A Terminal-origin intern is observed and answered; HQ's page and `/continue` reach it only through a single writer, never by typing into a terminal ([ADR-0025](./docs/adr/0025-terminal-sessions-continue-through-one-writer.md)).
- **Approvals have three answers:** approve once, reject, and approve for this intern. A binary choice trains the Boss to spam Approve.
- **Text fallbacks are mandatory on the IM surfaces** (`/approve`, `/deny`, `/answer`), because Telegram button presses have a 150 s TTL.
- **Codex gap.** A terminal Codex intern cannot report a finished instruction, because Codex has no event for it. This is documented and not faked.
- **Strict CSP on HQ's page:** `default-src 'none'`, with same-origin script, style, image and connect only. That means no inline script or style, no third-party origins, and no `font-src`, so web fonts will not load and the page uses system fonts. The page frames one document of its own, a Terminal's screen, whose policy alone allows the inline style xterm.js needs; it shows nothing but the terminal. Plain static HTML, CSS and ES modules served by HQ, with no framework or build step for the page.
- **Every word the Boss reads is in `packages/i18n`** ([ADR-0009](./docs/adr/0009-one-catalog-per-language.md)). Markup carries `data-i18n` keys, and new English strings go only in `en.json`.
- **The Client API is the contract** for the page and for future phone apps. The page is one client of it and gets no private endpoints.
- **Undecided:** the design of the native phone apps. Push registration exists, but nothing is sent until an app exists.

## Brand Commitments

- **Name:** "Boss Agent", two capitalised words; its command is `boss`, lowercase. The web surface is "Boss Agent".
- **Voice:** plain, precise and first-principles, as in the README and ADRs. Claims are measured rather than assumed, limits are stated honestly (for example "ten minutes, not overnight"), and there is no marketing inflation.
- **Terminology:** the CONTEXT.md vocabulary is binding in UI copy, and each term's listed _Avoid_ words stay out. Examples: "Boss" for whoever answers for a Leader, though the page speaks to them as "you"; "User" for their HQ account, whose role the page names Boss, and "Admin" for the account that keeps the others, never "member" or "root"; "intern", not "session" or "conversation"; "Leader", not "Node", "server" or "machine".
- **License:** MIT.

## Evidence on Hand

- Measured platform behaviour in [docs/research/](./docs/research/), including the 600 s hook cap, which was measured at 598.6 s in a real terminal.
- The design decisions in [docs/adr/](./docs/adr/), ADR-0001 through ADR-0009.
- The card examples in the README (Approval, question, Done) and the live card renderers in the Connector packages.
- A live deployment on the author's own fleet.
- **Absent, and must not be invented:** user counts, stars, testimonials, customer logos, benchmarks, pricing, hosted or SaaS offerings, and app-store presence.

## Product Principles

1. **Waiting on the Boss comes first.** Something blocked on a human is the most urgent thing on any surface. It must never be missed, never be ambiguous, and never outlive its window unnoticed.
2. **State is truth, not a guess.** Standing by, awaiting your call, stale, expired and answered elsewhere are distinct states that are shown distinctly. Nothing is inferred from heuristics or presented as more certain than it is.
3. **Safe by default.** Denying and doing nothing are always available, and nothing runs unattended because a surface failed. Approving for the whole internship is a deliberate, separate choice.
4. **One Boss, many machines.** Every surface is built for one person who knows the system. On a shared HQ each User sees only their own Leaders, so the page is still one person's. Density and precision beat hand-holding, but every action says which Leader and which Project it touches.
5. **Honest limits.** When the platform imposes a limit, such as the 10-minute cap or the Codex gap, the product says so plainly rather than hiding it.

## Accessibility & Inclusion

- Five languages ship: English, Simplified Chinese, Traditional Chinese, Japanese and Korean. Layouts must survive CJK text and longer translations.
- The page respects `prefers-color-scheme` (light and dark) and `prefers-reduced-motion`.
- The page must work at phone widths and on wide desktops alike.
