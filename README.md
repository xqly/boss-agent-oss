<div align="center">

**English** · [简体中文](./README.zh-CN.md)

<img src="./packages/hub/web/favicon.svg" alt="Boss Agent" width="128" height="128" />

# Boss Agent

**Every coding agent on your machines, in one chat box**

[![CI](https://github.com/xqly/boss-agent-oss/actions/workflows/ci.yml/badge.svg)](https://github.com/xqly/boss-agent-oss/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-22c55e)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-5fa04e?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-9-f69220?logo=pnpm&logoColor=white)](https://pnpm.io)
[![Agents](https://img.shields.io/badge/agents-Claude%20Code%20%C2%B7%20Codex-d97757)](#introduction)
[![Chat](https://img.shields.io/badge/chat-Telegram%20%C2%B7%20Feishu%2FLark%20%C2%B7%20DingTalk-0ea5e9)](#introduction)

[Quick start](#quick-start) · [Guide](./docs/guide.md) · [Setup](./SETUP.md) · [Architecture](./ARCHITECTURE.md) · [Decisions](./docs/adr/) · [Roadmap](./ROADMAP.md)

</div>

---

## Introduction

Boss Agent connects the Claude Code and Codex agents on your machines to a chat bot on Telegram, Feishu/Lark or DingTalk, and to a web page. Start tasks from your phone, answer the approvals and questions they raise, and get told what they did, including the agents you started yourself in a terminal and walked away from.

It solves the part everything else gets wrong: **knowing whether an agent has finished, or is waiting for you.** Boss Agent reads that from the agent's own hooks and turn boundaries, not from its text, and the agent stays blocked until you answer.

```text
⏸️ Approval needed · app/7f3a91
Bash
┌──────────────────────────┐
│ rm -rf build             │
└──────────────────────────┘
[✅ Approve once] [⛔ Reject]
[🔓 Approve for this intern]
[🔍 Expand]

❓ Asking you · app/7f3a91
▶️ Indentation
Do you prefer tabs or spaces?
[Tabs] [Spaces]
[🚫 Skip]

✅ Done · app/7f3a91 · 1m12s · $0.14
Added the retry wrapper to client.ts
and updated 3 tests.
```

- **Every agent on the machine** — One global hook install, and any Claude Code or Codex you start, in any directory, announces itself, forwards its Approvals and reports what it did. Tasks Boss Agent starts carry their hooks inline and write nothing to disk.
- **Approvals that wait for you** — Three answers: approve once, reject, or approve for this intern, because a yes/no choice trains you to spam Approve. The intern is blocked until you tap and carries on the moment you do. Boss Agent never answers for you ([ADR-0011](./docs/adr/0011-boss-agent-makes-no-decisions.md)).
- **Questions and forms** — The agent's own questions arrive with its options as buttons, and forms from MCP servers arrive a field at a time, typed back into the server's own schema.
- **Start, follow and halt tasks** — Type a message and it runs, on Claude Code or Codex, in the Project and Mode you pick. Watch its tool calls as it works, halt it with `/stop` or send it more. On HQ's page, `/btw` asks about a task in a side chat without derailing it ([ADR-0027](./docs/adr/0027-btw-opens-a-side-chat-a-fork-of-the-task.md)).
- **States you can trust** — Each intern is working, standing by, awaiting your call or off duty, and says why it stopped: failed, crashed, halted, internship over or lost contact. When work comes to rest, the message carries its answer.
- **All your machines on one bot and one page** — HQ gives each user one bot and one web page for all their Leaders. Each Leader dials out to HQ, so only HQ needs to be reachable, and each user sees only their own Leaders ([ADR-0012](./docs/adr/0012-users-own-nodes.md), [ADR-0015](./docs/adr/0015-hub-owns-messaging-for-bound-nodes.md)).
- **A Secretary that proposes** — Tell HQ what you want done. The Secretary, on DeepSeek's API, splits it into steps across your Leaders and Projects and puts them in a Proposal; nothing starts until you press Start ([ADR-0032](./docs/adr/0032-the-assistant-runs-in-the-hub.md)).
- **More on the page** — Todos, a label and a switch for each kind of message, server details, Terminals on each Linux Leader that keep running with the page closed, and an Android app, downloaded from HQ or the repository's Releases and updated from inside it, that shows the same page and notifies you without Google's push service.
- **Five languages** — English, Simplified Chinese, Traditional Chinese, Japanese and Korean, on the bots, the page and push notifications.

> [!IMPORTANT]
> **Your bot and your HQ sign-in can approve anything your agents ask.** An HQ sign-in also opens a shell on each of that user's Leaders, unless a Leader sets `"shells": false`. Pin your own id on every bot: until you do, the first person to message it within 15 minutes of start-up claims it. Read the [security model](./ARCHITECTURE.md#5-security-model) before deploying.

> [!NOTE]
> Two limits come from the agents, not from Boss Agent. Claude Code cancels a parked permission hook after about ten minutes: tasks Boss Agent starts give their hooks seven days, but an intern you started in a terminal keeps the ten minutes, after which the prompt on its screen still works ([measured](./docs/research/claude-code-control-surfaces.md#21-the-600-s-hook-cap)). Codex has no event for a finished instruction, so a Codex intern started in a terminal reports when it starts, what it wants approved and when it ends, but not when each instruction is done.

### Who is who

Boss Agent's words describe an office ([ADR-0034](./docs/adr/0034-the-boss-reads-an-office.md)):

| Word | What it is |
| --- | --- |
| **Boss** | You. |
| **Leader** | A machine running Boss Agent, with its agents. |
| **intern** | One running agent: a Claude Code or Codex session. |
| **Project** | A folder on a Leader that tasks start in. |
| **Desk** | The service on a Leader that owns the running agents, so restarting the Leader or HQ leaves them running. |
| **HQ** | Optional: one server with one bot and one web page for all your Leaders. |
| **Secretary** | A model on HQ that plans work across your Leaders and proposes it. |

Commands and config keep the earlier names (`node`, `session`, `hub`). [CONTEXT.md](./CONTEXT.md) is the full glossary.

## Why it exists

Claude Code ships a first-party **Remote Control** feature that does the obvious version of this. It is unavailable to a whole class of users, by deliberate vendor policy: a custom `ANTHROPIC_BASE_URL` is a hard exclusion (support was *removed* in v2.1.196), API-key auth is unsupported, and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` disables the feature flags it needs. Bedrock, Vertex, Foundry and every LLM-gateway deployment are out too. There is no public API, no webhook and no self-hosted relay.

So Boss Agent is for gateway, API-key and enterprise-proxy users, and for Codex users too. It is built on the distinction between **standing by** and **awaiting your call**, which no comparable project has solved. It is self-hosted: your transcripts and tokens stay on your machines, and it never sits between an agent and its model. [ARCHITECTURE.md §1](./ARCHITECTURE.md#1-why-this-exists) has the full argument, and [landscape.md](./docs/research/landscape.md) what else is out there.

## Quick start

### Requirements

- Linux or macOS. The installer supports Ubuntu and Debian on x64 or ARM64, including WSL2 with systemd, and macOS with Homebrew and the Command Line Tools.
- Node.js 20 or newer and pnpm 9, with native build tools for `node-pty` where it has no prebuilt binary. The installer brings its own Node.js and pnpm when the system's are missing or too old.
- Claude Code, Codex or both. Each Leader's Agents page on HQ installs them; signing them in is yours.
- A bot for your chat app: a Telegram bot token, a Feishu/Lark self-built app or a DingTalk enterprise-internal robot. With HQ, the bot belongs to HQ.

### Several machines, with HQ

On the machine that will run HQ:

```bash
git clone https://github.com/xqly/boss-agent-oss.git boss-agent && cd boss-agent
bash scripts/install.sh --role hub --public-url https://hub.example.com
```

Give it an HTTPS address that already reaches this machine, or use the installer's own TLS options. The installer prepares the toolchain and the services and shows the Admin's password once. Then, on HQ's page:

1. Sign in as `admin` and create an account for yourself. The Admin keeps the accounts and steers no Leader.
2. Signed in as yourself, **Leader management → Add Leader** gives a badge and one short command. Run the command on the other machine and paste the badge when it asks.
3. **Message channels** connects your bot: pick Feishu, Telegram or DingTalk and follow the guide on the page.
4. On each Leader's **Agents** page, install Claude Code or Codex and sign in. Then run `boss doctor` on the Leader: it reports what is left for you.

[SETUP.md](./SETUP.md#automatic-installation-and-updates) has the supported platforms, the TLS options and the checks that prove an installation works.

### One machine, from source

1. **Build** it, and give the CLI a short name:

   ```bash
   git clone https://github.com/xqly/boss-agent-oss.git boss-agent && cd boss-agent
   pnpm install && pnpm build
   alias boss="node $PWD/packages/cli/dist/main.js"   # the installer puts `boss` on your PATH instead
   ```

2. **Write a config** for your first Project. For Feishu or DingTalk, add `--connector feishu` or `--connector dingtalk` and follow the steps it prints in place of 3 and 5.

   ```bash
   boss init --cwd ~/code/app
   ```

3. **Create a bot** with [@BotFather](https://t.me/BotFather) (`/newbot`) and save its token:

   ```bash
   install -m 600 /dev/stdin ~/.boss/telegram.token <<< 'PASTE_TOKEN_HERE'
   ```

4. **Start it** as a service and run the systemd or launchd commands it prints. On Linux, `loginctl enable-linger $USER` keeps it running after you log out.

   ```bash
   boss service --install
   ```

5. **Pin yourself.** Send `/start` to the bot in a private chat. It replies with your numeric Telegram id: put that in `~/.boss/config.json` as `connector.operatorId`, then restart the Leader with `pnpm run restart leader`.

6. **Forward the agents you start yourself**, then check everything:

   ```bash
   boss observe --install-hooks
   boss doctor
   ```

[The guide](./docs/guide.md#install) explains each step, and [SETUP.md](./SETUP.md) has the checks with a real phone, the cards and a real task.

### Use it

**Just type.** A plain message starts a new task: in the default Project when one is set, at once when there is only one Project, and otherwise from a one-tap Project card. Everything after that happens on the cards it sends back.

| Command | What it does |
| --- | --- |
| `/new [project] [message]` | Start a task in a specific Project; `--codex`, `--plan` or `--mode <mode>` before the message picks the agent and its Mode |
| `/status` | Which interns are working, here and in your terminals |
| `/pending` | Approvals, questions and plans awaiting your call |
| `/approve <id>` · `/deny <id> [reason]` | Decide without the buttons |
| `/answer <id> [words]` | Answer a question in your own words |
| `/stop [intern]` · `/kill [intern]` | Halt what an intern is doing · let it go |
| `/continue <intern> <message>` | Send a task another message |
| `/help` | Every command, in chat |

[The guide](./docs/guide.md#using-it) lists every command. On HQ, the page's **Help** covers the same in each language.

## How it works

```text
┌─ your machine ──────────────────────────────────────────────┐
│  Daemon                                                     │
│    SessionManager ── warm pool, eviction, parking           │
│    AgentAdapter   ── claude PTY + hooks · codex app-server  │
│    EventLog       ── SQLite, the source of truth            │
│  ══ Control Protocol ═══ (no IM vocabulary above this line) │
│    Connector      ── rendering, buttons, chunking           │
│       │ unix socket            │ getUpdates / sendMessage   │
│    hook ◄── spawned by the agent when it needs permission   │
└───────────────────────────────┼─────────────────────────────┘
                                ▼  Telegram
```

The hook and the Daemon are separate processes on purpose: **sending the message and blocking the agent happen in different places.** That separation is the entire design. A project that spawns one `claude -p` per message has nobody left alive to park the request with, which is why such projects ship `bypassPermissions` instead.

Claude tasks run in an interactive PTY and report through hooks ([ADR-0019](./docs/adr/0019-claude-tasks-via-pty-hooks.md)); Codex tasks run through its app-server ([ADR-0007](./docs/adr/0007-codex-via-app-server.md)). With HQ, each Leader keeps this shape and links out to HQ, which hosts the bots and the page ([ADR-0015](./docs/adr/0015-hub-owns-messaging-for-bound-nodes.md)). The Daemon contains no IM vocabulary and no agent's wire format, and `scripts/check-seam.sh` fails the build if either appears ([ADR-0001](./docs/adr/0001-control-protocol-connector-seam.md)).

| Package | What it is |
| --- | --- |
| `protocol` | The Control Protocol: the vocabulary the Daemon speaks, with no IM words in it |
| `daemon` | Sessions, parking, the EventLog and the hook socket |
| `agent-claude` · `agent-codex` | The agent adapters: Claude Code through a PTY and hooks, Codex through its app-server |
| `hook` | The process an agent spawns for a permission decision; it blocks on the Daemon's socket |
| `connector-common` · `connector-telegram` · `connector-feishu` · `connector-dingtalk` | Rendering for each chat platform |
| `hub` | HQ: the Client API, the Leader link and the web page |
| `assistant` | The Secretary's model loop |
| `i18n` | Every word the Boss reads, one catalog per language |
| `cli` | The `boss` command |

The packages live in `packages/`; the Android app lives in `apps/android/`.

## Documentation

| Document | Contents |
| --- | --- |
| [Guide](./docs/guide.md) | Each feature in detail, installing by hand, HQ and the Secretary, chat commands, configuration, languages, security and the test suites |
| [Setup](./SETUP.md) | The step-by-step procedure: toolchain, build and test, a Leader, HQ, the Secretary and updates, with every config key, `BOSS_*` variable and file under `~/.boss` |
| [Architecture](./ARCHITECTURE.md) | Why it exists, the technology, how an Approval travels, the security model and deferred work |
| [Glossary](./CONTEXT.md) | The words Boss Agent uses, and the ones it avoids |
| [Decisions](./docs/adr/) | Architecture decision records, one per decision |
| [Research](./docs/research/) | Measured behaviour of Claude Code, Codex and the chat platforms, and the landscape of similar projects |
| [HQ API](./docs/hub-api.md) | The Client API the page uses, and the contract for phone apps |
| [Product](./PRODUCT.md) · [Design](./DESIGN.md) | Who it is for and its principles; the page's design system |
| [Roadmap](./ROADMAP.md) | What was built, phase by phase, and the open risks |
| [References](./docs/references.md) | Outside projects Boss Agent learned from, and what it took or avoided |

## Development

```bash
pnpm install
pnpm build          # tsc project references
pnpm test           # build, then the tests (node:test)
pnpm lint           # ESLint, with the repo's own rules in scripts/
pnpm check          # the seam checks, lint, then the tests
pnpm i18n:check     # every translation against en.json
```

The gated suites drive the real agent binaries and spend real tokens, so they run only when asked for. Run them after every Claude Code or Codex upgrade: [SETUP.md](./SETUP.md#the-gated-suites) lists them, and [the guide](./docs/guide.md#development) says what each one proves.

## Contributing

[AGENTS.md](./AGENTS.md) has the rules every change follows: what gets a test, every language in the same change, and keeping [SETUP.md](./SETUP.md) true.

**Adding a language is one file.** Copy `packages/i18n/locales/en.json` to `<tag>.json` (say `fr-FR.json`), translate the values and run `pnpm build && pnpm i18n:check` until it passes. [The guide](./docs/guide.md#languages) has the details.

## Acknowledgements

Boss Agent learned from many projects, by example and by counter-example. [docs/references.md](./docs/references.md) lists each one and what Boss Agent took or avoided. The page's look follows [Paperclip](https://github.com/paperclipai/paperclip), and its icons are [Lucide](https://lucide.dev)'s, under the ISC License.

## License

[MIT](./LICENSE)
