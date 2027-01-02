# Setting up Boss Agent

This is how an agent installs, builds, tests and configures Boss Agent, step by step.
Each step says how to tell that it worked. [README.md](./README.md) and
[ARCHITECTURE.md](./ARCHITECTURE.md) explain why things are as they are. This
file is the procedure.

## Scope and completion

Agree on the channel and any exclusions at the start, in one short exchange.
A normal installation covers phone access and terminal forwarding for installed
agents. Honour an explicit CLI-only request or a decision to exclude an agent.
Carry forward earlier answers; do not repeatedly request a fixed Project or model
when the Boss has deferred that choice. An agent already authorized to do a
step should finish it instead of asking for the same permission again.
Collect any required consent to write observation hooks with that initial scope
discussion, so forwarding does not first appear as an unfinished extra at the end.

Report progress as **files built**, **waiting for credentials**, **waiting for
app publication**, **waiting for phone binding**, or **waiting for hook trust**.
Only report **installation complete** when every applicable completion gate in
§4 has evidence. Build success, an API response and a zero exit from `doctor`
are intermediate checks. An unknown or skipped check remains unverified.

If an external step is needed, finish the independent local work, then give one
consolidated list of the missing inputs or actions. Do not expand installation
work into product code changes; improve these instructions when a step is wrong.

**This file is checked against the repo.** `packages/cli/src/setup-doc.test.ts` fails
`pnpm test` when this file names a script, CLI command, `BOSS_*`
variable, config key or path that no longer exists. It also fails when the repo gains one
that this file leaves out. It cannot check prose or defaults.
[AGENTS.md](./AGENTS.md) says when to update this file.

## Ground rules

- **Ask the Boss first** before you run a gated suite (it spends real
  tokens), restart a Leader or HQ that someone relies on, write
  `~/.claude/settings.json` or `~/.codex/hooks.json`, or create a bot, an app or
  an account.
- **Secrets stay in files.** A bot token, app secret or badge goes in a file
  at mode `0600`, named by one of the `…Path` keys below. Never put one inline in
  a config file, on a logged command line, or in your output.
- **Scratch goes in `.tmp/<name>/`** in the repo, never in `/tmp`. Run tests
  through `scripts/test.mjs`, never bare `node --test`.
- **A real `claude` run** outside the suites gets its own `CLAUDE_CONFIG_DIR`,
  built the way `packages/cli/src/claude-sandbox.ts` builds one. Otherwise the
  machine-wide hooks send it to the Boss's phone.
- **Leave nothing running.** Stop every Leader, HQ, tmux server and agent you
  started. A Leader or HQ meant to stay up runs under the service manager
  (`boss service --install`), never as a background shell job.

## Names on a machine

| What | Name |
|---|---|
| The home | `~/.boss` |
| The Leader's database | `boss.db` |
| systemd user units | `boss-leader`, `boss-desk`, `boss-terminal`, `boss-hq` |
| launchd labels | `dev.boss.leader`, `dev.boss.desk`, `dev.boss.hq` |
| Update jobs | `boss-update-<id>`, `boss-hq-update-<id>` |
| The private toolchain | `~/.local/share/boss-tools` |
| The checkout the installer makes | `~/.local/share/boss-agent`; an older install keeps its checkout where it was |
| The Node an older page install brought | `~/.local/share/boss-node` |
| The hooks' `--owner=` | `boss` |
| The Terminals' terminal type | `xterm-boss` |

Code takes these names from `packages/protocol/src/names.ts`, and the scripts from
`SERVICES` in `scripts/setup-common.mjs`.

## 1. Toolchain

### Automatic installation and updates

Use the shared installer for normal deployments. On Ubuntu/Debian x64 or ARM64
(including WSL2 with systemd), it requests system package permission once and
prepares the build toolchain and Node 24. From a checkout:

```bash
# New HQ behind an already configured HTTPS proxy:
bash scripts/install.sh --role hub --public-url https://hub.example.com
# New Leader, after saving its badge privately:
bash scripts/install.sh --role node --hub-url https://hub.example.com --token-path /absolute/private/node.token
```

Prefer **Add Leader** on HQ's page for a Leader: its one line asks for the badge,
fetches HQ's version of the program and runs this installer
([§4](#add-an-ubuntudebian-leader-from-the-page)). The standalone bootstrap can also
be downloaded from this repository's `scripts/install.sh`; without a checkout beside
it, it clones full history into `~/.local/share/boss-agent`. macOS needs Homebrew and
Apple's Command Line Tools; its existing Linux-only feature exclusions remain.
Unsupported systems are refused.

Run the HQ and Leader commands separately to put both roles on one machine;
enrol the Leader from HQ's page after HQ starts. `--config` selects the
role's configuration; `--cwd` selects the initial Project, default
`~/projects`. Existing standalone Leader configurations are supported. For HQ TLS
without a proxy, supply `--listen 0.0.0.0:7878 --tls-cert <file> --tls-key <file>`
and a matching `--public-url`. DNS, certificates, firewall authorization and
credentials are external inputs. `--insecure` is an explicit private-network
choice. Without addressing options HQ remains on loopback. Existing accounts
are retained; a newly created Admin's password is shown once.

With Node already available, `pnpm run setup:services --role hub` (or `--role node`)
runs `scripts/install.mjs`. `scripts/dependencies.mjs --node` or `--hub` prepares
only dependencies. `scripts/setup-common.mjs` supplies the bootstrap translator
and private tool paths; `scripts/prepare.mjs` identifies installed deployments.

Preparation checks executable versions and installs a missing/older pnpm 9.15.9.
Where the system's `node` is older than 22.13, it adds a private latest Node 24.
It installs no agent: a Leader runs Claude Code, Codex, both or neither, and gets one
when its Boss installs it from the Leader's Agents page on HQ or with
`boss agent install` ([Agents on a Leader](#agents-on-a-leader)). It checks Python,
Make and C++ for native modules. Linux
Leaders explicitly get util-linux `flock`, ncurses `tic`, and tmux >=3.4. An older
distribution tmux is supplemented by a private build of SHA-256-pinned tmux 3.5a,
which needs bison and the libevent/ncurses headers.

Managed executables live in `~/.local/share/boss-tools/bin/`, with immutable
`releases/` directories. Node downloads are checked against the official SHA-256
manifest; packages are installed and verified under this checkout's `.tmp/`
before promotion. Native npm install scripts use an explicit allowlist. Previous
releases remain available to running agents. `manifest.json` records the tools;
`install.lock/pid` identifies an active installation. The next run takes over a
lock whose process is gone. Inspect that PID before removing one yourself.

Native modules load only in the Node they were built for. Installing over a checkout
therefore stays on the Node its `boss-leader` or `boss-hq` unit names. If the modules
still do not load, as in a checkout copied from another computer, the installer
deletes the checkout's `node_modules/` and installs them again. It does neither while
one of those units runs the checkout on another Node.

The installer maintains the `~/.local/bin/boss` launcher and an owned
`~/.local/share/boss-tools/environment.sh`, sourced from Bash/Zsh startup files
without replacing existing initialization. Services find managed tools too.
Leader integration installs hooks and the Linux Claude wrapper for each agent the Leader
has, and a missing terminal host. Integration, after an update's build too, runs on the interpreter each
service runs, read from the running service, so the hooks, the wrapper, the
terminal host and the launchers all name that Node rather
than the one the build ran on; the checkout's native modules load only in it. A
link to the checkout's CLI at either path, as earlier installs made,
becomes such a launcher. `--no-observe` and `--no-terminal` save exclusions in
`<leader-config>.setup.json`, normally `~/.boss/config.json.setup.json`; updates
retain them. `--forms` opts into ordinary terminal MCP form forwarding.
Running terminal hosts are never restarted and disabled/masked hosts are respected.
Codex's native feature command enables hooks; when its shared socket is absent,
native `codex app-server daemon bootstrap` prepares durable local management.
It does not enable native remote control or restart an existing shared server.
Boss Agent trusts the hooks it wrote itself, and only those, through Codex's own
`hooks/list` and `config/batchWrite`, as Codex's `/hooks` "Trust all" writes trust
([ADR-0050](./docs/adr/0050-a-leaders-agents-are-kept-from-hq-as-orca-keeps-them.md)).
A hook anyone else wrote is left to the Boss; setup says so when Codex did not keep
the trust.

`pnpm run preinstall` runs the deployment dependency check automatically during
pnpm installation. `pnpm build` integrates a matching deployment after compilation.
Both detect the installed service's exact checkout; CI and feature worktrees do
not install system tools or change user configuration. Each matching service is
checked in its own running environment, which its integration then uses. An HQ
unit written before managed tools has no `~/.local/bin` on its `PATH`, so it
gets a private pnpm for its updates, even when the Leader service finds the
user's pnpm there. These lifecycle hooks also
work on the first update launched by an older worker. Local, HQ and remote Leader
updates therefore share the policy. An unattended update never waits for a sudo
password: missing privileged prerequisites stop preparation before a service
switch. Normal new installations already have those prerequisites; a complete
toolchain can be rechecked offline.

The installer verifies enabled services, responding Leader and pinned Desk,
usable Terminals on bound Linux Leaders, and HQ's authenticated online report.
An HQ must answer health over its configured address. Software readiness is an
intermediate result: agent login, platform authorization, hook trust and the
phone/card/real-session gates below still require evidence.
Rerunning the installer for an active deployment stages its Desk through the
usual idle handoff and restarts its Leader or HQ to apply the build. A Desk that is
stopped starts on the new build. The terminal host is left running. A legacy active
Leader without a pinned Desk must first use the normal update procedure (§8), which
handles migration safely.
Local connector/HQ credentials are validated before enabling a fresh Leader.

| Tool | Version | Needed for |
|---|---|---|
| Node | Node 20 or newer (`engines` in `package.json`); see the development minimum below | runtime, build and development |
| pnpm | pnpm 9, as CI uses | installing and building |
| Git | 2.23 or newer (`git switch`) | updating a deployment from `origin/main` (§8) |
| `claude` | Claude Code, verified against 2.1.283 | Claude tasks and the Claude suites |
| `codex` | Codex CLI, base adapter verified against 0.147.0; Approve for me protocol checked against 0.166.0 | Codex tasks and the Codex smoke suite |
| `flock` | util-linux | process-safe input and native-identity locks for Linux persistent terminals |
| `tmux` | any for the TTY suite; 3.4 or newer for persistent terminals and Terminals | the TTY suite, optional persistent Claude terminals, and Terminals on HQ's page |
| `tic` | ncurses (`ncurses-bin` on Debian and Ubuntu) | compiling the terminal type Terminals are drawn with; without it a Terminal keeps no scrollback while it is shown |
| Python 3, Make and a C++ compiler | system toolchain | building `node-pty` when its package has no prebuilt binary for this platform, including Linux ARM64 |
| JDK and the Android SDK | JDK 17 or newer, SDK platform 37; Android Studio bundles both, on macOS, Windows or x86_64 Linux only | building the Android app (§2), and nothing else |

**Check:** `node --version` prints `v20` or higher, and `pnpm --version` prints `9.x`.
For development and CI, use Node `^20.19.0 || ^22.13.0 || >=24.0.0`, as required
by ESLint 10. The runtime requirement in `package.json` is unchanged.

Node's presence does not imply pnpm is installed. If pnpm is absent, install the
required major into the user's directory:

```bash
npm install --global --prefix "$HOME/.local" pnpm@9
export PATH="$HOME/.local/bin:$PATH"
pnpm --version
```

Ensure the user's login-shell configuration also includes `~/.local/bin` in
`PATH`, preserving existing entries, and check a fresh login shell. If Node is
missing or too old, resolve that prerequisite first. Resolve network or sandbox
restrictions before proceeding; a blocked dependency download is not an install.

## 2. Build and test

Claude tasks use `node-pty` 1.1.0 and `@xterm/headless` 6.0.0. When no compatible
prebuilt PTY binary is available, install the native build prerequisites before
installing the workspace. On Ubuntu/Debian:

```bash
sudo apt-get update
sudo apt-get install --no-install-recommends python3 build-essential
```

On macOS, install the Xcode command-line tools with `xcode-select --install`.
The terminal emulator answers terminal queries and keeps a bounded screen;
it is separate from HQ's chat rendering. For Terminals, HQ serves
`@xterm/xterm` 6.0.0 to the page from its own installed dependencies; nothing
is fetched from elsewhere.

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm build
pnpm test
```

Building needs the development dependencies too. If the shell exports
`NODE_ENV=production`, install with `pnpm install --frozen-lockfile --prod=false`
before building. If a production install already ran there, also pass
`--config.confirmModulesPurge=false`: pnpm otherwise asks before reinstalling
the modules, and in a non-interactive shell the install does not complete.

If SQLite fails to load with a `NODE_MODULE_VERSION` mismatch after changing
Node versions in a development worktree, rebuild its cached native module with
`pnpm -r rebuild better-sqlite3`, then rerun the checks. Never rebuild it in a
deployed checkout: its services load it on their own interpreter, and a rebuild
for another Node stops them at their next restart. There, a `claude` or `boss`
that fails this way runs on another Node; `pnpm build` in the checkout integrates
again on the services' interpreter.

**Check:** `pnpm test` ends with `# fail 0`. The gated suites below do not run
unless asked for.

This machine's shell may use `umask 077`. If permission tests expect `0644` but
find `0600`, rerun in a subshell with the standard test mask:
`(umask 022 && pnpm test)`. Use `(umask 022 && pnpm check)` for the full checks.
This leaves the login shell's mask unchanged. For a deeply nested development
worktree, set `TMPDIR` to a short, task-specific directory under the primary
checkout's ignored `.tmp/` before running the runner; it uses this as its fallback
when its normal scratch path would exceed Unix socket length limits. Remove that
directory afterwards, with any `node-compile-cache` Node left in it. Diagnose socket/port failures in
the execution environment too; do not change tests to hide environment failures.

| Script | What it does |
|---|---|
| `pnpm run preinstall` | Automatically prepares tools for the matching installed deployment; ordinary worktrees and CI are skipped. |
| `pnpm run setup:services` | Prepares and installs the selected Leader/HQ role through the shared installer above. |
| `pnpm build` | `scripts/build.mjs` runs `tsc --build` over every package, into `packages/*/dist/`, then records the build commit and dirty state. |
| `pnpm clean` | Removes the TypeScript build output and its build identity. |
| `pnpm test` | Builds, then runs every package's tests through `scripts/test.mjs`. A compiled test whose source has been deleted is skipped, since the build never removes it from `dist/`. |
| `pnpm lint` | Checks source, tests, browser scripts and development scripts with ESLint, the English catalog against the page's wording rule, and the page's text boxes against its one send rule; any error or warning fails. Needs development dependencies, but no build. |
| `pnpm lint:fix` | Runs the same lint rules with automatic fixes. Review the diff afterwards; remaining errors or warnings still fail. |
| `pnpm check:seam` | Runs `scripts/check-seam.sh`: no IM or agent wire vocabulary above the seams ([ADR-0001](./docs/adr/0001-control-protocol-connector-seam.md), [ADR-0007](./docs/adr/0007-codex-via-app-server.md)). |
| `pnpm check` | `pnpm check:seam`, then `pnpm lint`, then `pnpm test`. Passing it locally means passing CI's `check` job; the Android app has its own job (below). |
| `pnpm i18n:check` | Checks every catalog in `packages/i18n/locales/` against `en.json`. Needs a build first. |
| `pnpm boss` | The CLI, run from the repo root. §3 explains why `init` should not go through it. |
| `pnpm run restart <leader\|hq\|all>` | Runs `scripts/restart.mjs` to restart this user's installed services on this machine; see §8. Build first. |
| `pnpm run restart:hq` | Builds the current checkout, including uncommitted changes, then restarts the installed HQ; run from HQ's checkout as explained in §8. |
| `pnpm update:services` | Runs `scripts/update.mjs` to fetch `origin/main`, fast-forward this checkout, install locked dependencies, build and restart all installed local Boss Agent services, without rerunning the tests; see §8. |

### Lint during development

Run `pnpm lint` while editing and `pnpm check` before submitting a change. The root
`eslint.config.mjs` applies ESLint's and typescript-eslint's recommended rules,
plus checks for floating Promises, misused Promise callbacks and incomplete
union/enum switches. TypeScript uses each package's existing project through
`projectService`; browser scripts, the highlighting Worker and Node scripts have
separate globals. Lint works before the first build and does not use a cache.

Lint also reads `packages/i18n/locales/en.json`, where every word on HQ's page
comes from, with the rule in `scripts/eslint-catalog.mjs` (AGENTS.md, "Words on
the page"). A `web.*` or `common.*` key named as a hint, intro or note fails, and
so does a message longer than 100 characters. The Help view (`web.help.*`) and the
steps followed in each platform's console or on the phone are exempt. A failure is
fixed by shortening the message or changing the control, not by adding an exemption.

The page's boxes have two rules, in `scripts/eslint-page.mjs` ([ADR-0040](./docs/adr/0040-every-box-sends-with-one-key.md)).
Only `packages/hub/web/boxes.js` may read Enter, a key code or `isComposing`; every
other page script asks it, so every box sends, acts and composes alike. And every
textarea, in `index.html` or built with `el()`, says what Enter does in it:
`data-enter="send"` for a box that sends a message, `data-enter="newline"` for one
where words are edited and then saved. Lint reads `packages/hub/web/*.html` for the
second rule, as text.

The page's conversations have one rule there too ([ADR-0041](./docs/adr/0041-every-conversation-opens-at-its-newest.md)).
Only `packages/hub/web/threads.js` may measure where a conversation ends or scroll to
it: `boss/thread-scroll` fails a statement that reads `scrollHeight` and sets
`scrollTop` or calls `scrollTo`, and a `scrollIntoView` to `block: 'end'`. A task's
conversation, a side chat and both Secretaries go through `createThread`, so each
opens at its newest end and follows, keeps its place and jumps back alike.

Every other view stays where the Boss has it ([ADR-0051](./docs/adr/0051-a-page-stays-where-the-boss-has-it.md)),
and only `packages/hub/web/threads.js` scrolls one. `boss/page-place` fails, in any other
page script but a Terminal's own frame (`shell-bridge.js`), a `focus()` without
`preventScroll: true`, a call to `scrollIntoView`, `scrollTo`, `scrollBy` or `scroll`, and an
assignment to `scrollTop`. To bring something into view, call `reveal(node)` from
`threads.js`. A row that is redrawn carries an `id` or a `data-key`, by which its view finds
its place again; one that stands under another row has that row's key and a `data-part`.

One more page rule there, `boss/no-null-append`, fails a call to `append`, `prepend`,
`replaceChildren`, `before`, `after` or `replaceWith` handed `null`, `undefined` or
`false`, or a `?:`, `&&`, `||` or `??` that can give one. Those methods write such a
value as text, and a Secretary card once showed the word "null". Each page script's
`el()` skips them; a native call leaves one out with `...(test ? [node] : [])` or an `if`.

The page's stylesheets have one rule there too ([ADR-0056](./docs/adr/0056-a-page-uses-one-set-of-sizes.md)).
`boss/text-sizes` fails a `font-size` or `font` in `packages/hub/web/*.css` that is not 12, 13,
14, 15, 17 or 20px, `inherit` or `var(--field-font-size)`. Inside a `max-width: 760px` media
query, 10, 11 and 16px are allowed too. A failure is fixed by giving the text the size of what
it stands beside.

Every message a channel sends names its category, in `scripts/eslint-messages.mjs`
([ADR-0044](./docs/adr/0044-every-message-names-its-category.md)). Only a Connector's
`src/outbox.ts` may call a platform's sending methods, such as Feishu's `sendCard` or
`updateCard`, DingTalk's `sendMarkdown` or Telegram's `sendMessage`. Only HQ's `push.ts`
may call a Device push sender. `boss/message-sends` fails such a call anywhere else in
`packages/*/src`, tests aside. Each outbox method requires the message's category and
labels the message with it, so a new kind of message cannot be sent without one.

Tests have one rule of their own, in `scripts/eslint-tests.mjs`: no
`assert.equal`, `deepEqual` or their kin is handed a DOM element or a list of
them. When such an assert fails, it prints and diffs both values, and an element
prints as its whole tree. In December 2026 one such failure grew to 22 GB and
stopped the Desk with every intern in it. The rule recognizes an element from
the source: a DOM query, a DOM property that holds one, an item or array taken
from those, or a local name or helper that returns one. Compare a boolean or a
string instead, as `assert.ok(row === other)`, `assert.ok(!row)` or
`row.textContent`.

TypeScript already checks unused declarations and undefined names. Explicit
`any` remains allowed for dynamic data and fixtures, and empty catch blocks are
allowed for cleanup and probes. Test registration calls imported as `it` and
`describe` from `node:test` are exempt from the floating-Promise rule; ordinary
async work inside tests is checked. Existing intentional `void` calls are allowed,
but `void` does not handle a rejection: new background work must already handle
failure internally or attach an appropriate error handler. A switch that
intentionally handles only some events can use a local rule exception explaining
why. Unused lint-disable comments fail the check.

Dependencies, generated output, coverage and `.tmp/` (including other worktrees)
are ignored. Automatic fixes from `pnpm lint:fix` need diff review; lint is not a
formatter. ESLint 10, typescript-eslint 8, `@eslint/json` 2 and the globals catalog
are development dependencies installed from the lockfile above.

Tests run from `dist/`, so build after changing a `.ts` file. To run one file:
`node scripts/test.mjs packages/hub/dist/server.test.js`.

The Markdown renderer on HQ's page uses the locked `marked` and `marked-cjk-friendly`
dependencies installed above. HQ serves them at `/marked.js` and
`/marked-cjk.js` alongside `/markdown.js`; no CDN or separate browser build is
required. After updating, rebuild and safely restart HQ, then refresh the
page to load the new modules. The Awaiting your call cards also render plan previews,
questions, form and option explanations, and tool descriptions as Markdown. Commands,
paths and raw parameters stay literal. Plan previews remain the first 500 characters;
View conversation and the channels' existing long-text delivery provide the full plan.
For channel-card rendering changes, also rebuild and safely restart the process
hosting each Connector: HQ for bound Leaders, or the Leader for a standalone
Connector. No hook change or new configuration key is needed. `linkedom` is a development
dependency used to test the generated DOM without starting a browser or an agent.

### Skills in conversation inputs

Update and rebuild both the Leader and HQ, apply the safe restart procedure in
§8, and refresh the page. The Leader advertises `agent.skills`; an older Leader
shows an upgrade hint when the menu is opened. No new configuration, hook
installation, dependency or skill installation is required.

In Create conversation or an existing conversation, type `/` at the beginning
of the message to list the selected Leader, agent and working directory's native
skills. Type a name or description to filter, use Up/Down and Enter/Tab to
select, or tap a skill. Escape closes the list. Selecting inserts one skill;
add arguments or a requirement and send normally. Claude inserts its slash
invocation; Codex inserts its dollar-prefixed invocation and receives the exact
selected instruction path. Selecting a skill does not send a message. Enter
chooses from an open menu; Shift+Enter and input-method composition retain their
usual behavior. The list's own words are translated into every available
language; native skill names and descriptions remain as their authors supplied
them.

Discovery uses the Leader service account's installed agent and native settings.
It reads metadata only, creates no conversation or instruction, and stops its
helper process. Results are cached for up to a minute; Refresh skills bypasses
that cache. Skills only the Boss may start, such as Claude's
`disable-model-invocation` skills, are offered. Disabled or non-user-invocable
skills and terminal-only commands are not. Discovery errors offer a retry and
do not block ordinary chat. Same-named Codex skills show their instruction
paths to distinguish them.

The skill reference travels with creation, follow-ups and plan revisions, and
is checked on the Leader against the actual working directory before delivery.
Editing away the invocation removes the selection. Switching Leader, project or
agent removes the selected marker but preserves the requirement. Conversation
drafts and failed sends retain their selection; queued work and recovery retain
the reference too. A skill removed while queued blocks that work for review,
rather than silently submitting a different workflow. At a live plan approval,
feedback includes an explicit request to use the validated skill; the agent
continues the current instruction through its normal feedback path. Finished plans
receive an ordinary new message with the selected native skill input.

### Message attachments

Install the updated dependencies with `pnpm install --frozen-lockfile --prod=false`
and rebuild the updated Leader and HQ with `pnpm build`, then apply the safe restart
procedure in §8 to the services hosting them. Refresh the page; the Android app
shows the same page. No agent run or hook change is needed. The Leader advertises
`prompt.attachments`, and `session.attachments` for a new intern's or side chat's
first message. An older Leader's tasks show no paperclip, and HQ refuses
attachments sent to it with an update message. `attachments.25mib` says that it takes
files up to 25 MiB; a Leader without it takes 10 MiB until it is updated, and the page
says so before it sends a larger one.

In a task's box, a side chat's box or the New conversation form, attach files with
the paperclip, by pasting, or by dropping them on the box: at most 10 files per
message, 25 MiB each, of any kind. Each file goes to the Leader as soon as it is
chosen, and Send or Create waits until all of them have arrived; a failed upload is
retried or removed on its card. Choosing another Leader in the form uploads the
files to it again. A message may carry files alone, except a new side chat's first,
which is a question; `/btw` with a question takes the files in the task's box with
it. The conversation shows the files under the message: pictures as themselves and
other files as cards, both opening in the file viewer.

The Leader keeps each file in `~/.boss/attachments/<id>/<name>`, beside
`daemon.sock` when `socketPath` is custom. It removes a file 7 days after it
arrived, checking at most every 6 hours and at every start; the conversation then
marks the file expired. The agent gets the file where the Leader keeps it:

- **Pictures** (PNG, JPEG, GIF, WebP, read from the bytes): Claude gets their paths
  pasted alone, which Claude Code reads as the pictures and shows as `[Image #N]`;
  the words follow in a paste of their own once it has. Codex gets each as a
  `localImage` input.
- **Every other file** is named after the words as `Attached file: <path>`, for the
  agent to read with its own tools.

Interns started in a terminal and continued from HQ take no attachments, and
neither do IM messages.

### Leader file previews

Install the updated dependencies with `pnpm install --frozen-lockfile --prod=false`
and rebuild the updated Leader and HQ with `pnpm build`, then apply the safe restart
procedure in §8 to the services hosting them. A standalone Connector needs its
Leader restarted; an HQ-hosted Connector needs HQ restarted. Refresh the page.
No agent run or hook change is needed. The Leader advertises `files.preview`;
older Leaders give an upgrade hint instead of receiving unknown queries.

On the page choose **Browse files** from a Leader, Project or conversation. It starts
at the Leader account home, Project folder or conversation directory respectively.
Use the path input, Home, Up or Refresh (behind ⋮ on a phone); hidden files and
readable symbolic links are included. Each listing shows at most 500 entries and
reports truncation; enter an absolute path to access other files. Every read uses
the Leader service account's filesystem permissions. Code and UTF-8 text preview
the first 1 MiB with a truncation notice. Images, audio and original downloads
support at most 25 MiB. HTML and SVG display as source; binary files offer
downloading. Browser codec support determines which original audio formats play.

Code highlighting uses locked, locally served `prismjs` assets and
`packages/hub/web/file-highlight-worker.js`, with a budget of three seconds, or a
second per 100,000 characters for a longer file, and a plain-text fallback. The page
lays out and colours only the lines near the screen. No CDN is loaded. `music-metadata` reads audio duration for
native delivery; no FFmpeg or other system tool is needed. Source remains text,
and media is fetched with the existing sign-in into private browser Blob URLs.
Closing the preview stops playback and releases its resources.

In each IM use `/files [--node name] [absolute path]` or
`/preview [--node name | --session id] path`. Paths containing spaces are accepted
as the remainder of the command. Relative paths require a known intern.
An HQ bot asks which Leader when there is more than one; a standalone bot defaults
to its Leader. Directory cards paginate and offer file buttons. Completed replies
also offer buttons for local Markdown links and inline-code file references.
Only tapping a file button or requesting `/preview` reads and sends the file.
The same commands appear in `/help`.

The page and IM only infer files from inline code that reads as a path or a file
name: a path starting with `~/`, `./`, `../` or `file:///`; an absolute path with
a directory, such as `/etc/hosts`; a relative path whose last name has an
extension starting with an ASCII letter, such as `src/a.ts`; or a name alone with
a common file extension (the list in `packages/protocol/src/file-reference.ts`,
for example `README.md` or `hub.db`), `Dockerfile`, `Makefile` or a dotfile such
as `.env`, `.npmrc` or `.gitignore`. Line suffixes such as `:42`, `:10-20`,
`:15-36,42` and `#L42` open at their first line. Everything else stays code:
branch names like `fix/session-name-width` and `origin/main`, versions like
`release/v1.2.3`, packages like `@scope/pkg`, addresses like `name@example.com`,
hosts like `mail.example.com`, dotted names like `turn.started` and
`process.env`, commands like `/btw` or anything containing a space, and patterns
with braces or `…`. For an extensionless relative path such as `tools/run`, or a
name with an unlisted extension, use `./tools/run` or an explicit Markdown file
link such as `[script](tools/run)`; a path containing spaces needs such a link,
for example `[notes](<my notes.md>)`.
This is a text heuristic: a branch named `src/a.ts` is still indistinguishable
from a file reference without more context. Explicit links use their destination;
code formatting inside their labels never adds another file action. These rules
make no filesystem requests while displaying a reply. After updating the services
above, refresh the page to apply them to recorded replies too; IM buttons already
sent retain their existing actions until they expire or the Connector restarts.

For **Preview on Web** links, an omitted `publicUrl` uses the single configured
HTTPS `allowedOrigins` entry. Multiple origins need an explicit `publicUrl`,
for example `"https://hub.example.com"`; the installer accepts `--public-url`.
Explicit null disables inference. Safely restart after a manual file edit.
The value has no path, credentials, query or fragment; remote plain HTTP requires
`insecure`. This only supplies a page address: links require normal HQ sign-in
and current ownership of the Leader. Without this setting, or on a standalone Leader,
IM browsing and attachments still work and Web fallback explains the missing HQ
address. Preview buttons expire after 24 hours or a Connector restart; use the
commands again to recreate them.

Feishu uses image messages and Opus audio when supported, otherwise original file
attachments; its existing `im:resource` permission covers media uploads. Telegram
uses photo/animation and audio/voice messages where supported, otherwise documents.
DingTalk uses the OAPI media upload and robot file/audio templates: files up to
20 MB; native MP3 audio additionally requires a measured duration of at most
60 seconds and at most 2 MB. Other content uses an original file and a Web link.
Private image files in DingTalk are sent as attachments with a Web preview button.
Platform restrictions can be lower than the product's 25 MiB limit. Update the
app's media-upload and robot-message permissions if its API rejects the operation;
check successful delivery and playback on the actual phone, not only authentication.

`scripts/test.mjs` points `TMPDIR` and `TMUX_TMPDIR` at a fresh directory under
`.tmp/` and removes it when the run ends. `BOSS_KEEP_TMP=1` keeps it and prints
where it is. On Linux, `scripts/memory-guard.mjs` kills a process under the run
whose resident memory passes 4 GiB and names its test file. A failing `assert`
on a DOM element or another large object can grow without limit, because Node
renders and diffs both values in full outside the heap.

CI (`.github/workflows/ci.yml`) checks out the full Git history so the Leader
installation bundle test can export a self-contained commit. It runs
`pnpm install --frozen-lockfile`, installs tmux and util-linux for the isolated
persistent-terminal fixtures, then runs the seam check, `pnpm lint`, `pnpm build` and
`node scripts/test.mjs`, on Node 20 with pnpm 9.

### Development worktrees

Keep the primary checkout on `main` and give each development task a separate
branch and worktree, following `AGENTS.md`. From the primary checkout:

```bash
git fetch origin
git worktree add --no-track -b fix/example .tmp/example origin/main
cd .tmp/example
pnpm install --frozen-lockfile --prod=false
(umask 022 && pnpm check)
```

Edit, commit and push from that task directory. Its dependencies and build output
are separate from the primary checkout. Once its commits are pushed and its PR
is published, return to the primary checkout and remove the clean task directory
with `git worktree remove .tmp/example`; keep the branch for the PR. Preserve and
report unfinished work instead of removing it. Synchronize `main` only when its
working tree is clean. Existing local edits need to be handled separately; a
new worktree does not migrate them.

Worktrees share installed services and runtime configuration. Building a task
worktree and invoking a restart does not change the installed service's startup
path. Use the deployment's own checkout and §8 when applying merged changes.

### The gated suites

These are skipped unless their variable is set. They drive the real agent
binaries and spend real tokens, so ask first. Run all of them after a Claude
Code or Codex upgrade: they are what pins the agents' behaviour.

| Suite | Command | Needs |
|---|---|---|
| Claude smoke | `BOSS_SMOKE=1 node scripts/test.mjs packages/cli/dist/smoke.test.js` | a signed-in `claude` |
| Codex smoke | `BOSS_SMOKE_CODEX=1 node scripts/test.mjs packages/cli/dist/smoke-codex.test.js` | a signed-in `codex` |
| TTY | `BOSS_TTY=1 node scripts/test.mjs packages/cli/dist/tty.test.js` | `claude` and `tmux` |
| TTY, park | `BOSS_TTY=1 BOSS_TTY_PARK=1 node scripts/test.mjs packages/cli/dist/tty.test.js` | the same, and about 11 more minutes |
| Park | `BOSS_PARK=1 node scripts/test.mjs packages/cli/dist/hook-park.test.js` | `claude`, and 15 minutes or more by design |

The Claude suites run the agent in a config directory of their own, so nothing
reaches the Boss's phone. The Claude approval/interrupt smoke and Park cases
select native `acceptEdits` mode and request a harmless Node command, so the
edit-only approval policy still reaches the test's waiting point.
The Codex smoke suite uses the real `~/.codex` for authentication, but disables
hooks for its synthetic task and explicitly selects native `untrusted` approvals
with the user reviewer. This keeps the test's requests on its isolated Leader,
independently of the Boss's native reviewer defaults. Current Codex can fire
global permission hooks for managed tasks; the regular round-trip regression
checks that these hooks abstain, and real hook coexistence remains an acceptance
check in the manual acceptance checks. The variables that tune each suite are listed in
[Environment variables](#environment-variables).

### Claude tasks through PTY and hooks

Tasks created from HQ or IM start interactive `claude` in a real PTY,
without print mode or permission-prompt suppression. Model and effort still come
from the selected options and the agent's own configuration. Managed permission
mode follows the Auto policy below.
Empty conversations still start no agent until their first message. On first
launch or cold resume, Boss Agent recognizes Claude's native folder-trust menu by
its two answers and selects `Yes, I trust this folder` or
`Yes, I trust this repository` automatically. It waits
750 ms after terminal output for startup negotiation and the selected option to
settle before sending a key, confirms only once per process, and still requires
SessionStart before submitting any message. Claude
saves the trust using its own rules, including repository/worktree scope; Boss Agent
does not edit its trust store. For a managed intern whose effective mode is
`auto`, Boss Agent also recognizes Claude's complete, exact `Enable auto mode?`
two-option menu, selects its affirmative option and confirms it once. A model
that explicitly reports Auto unsupported is resolved to `acceptEdits` before
startup and this menu is not answered. Already trusted folders need no terminal
input. An unfamiliar or partial menu remains unanswered, and so does a trust
question that reaches further than the repository:
`Yes, I trust this repository and my home folder`, for a folder under a home folder
that is itself a git repository, and `Yes, trust every listed worktree`. Open
`claude` in that folder and answer it yourself; Claude saves the answer.
Complete sign-in and any external-instruction import confirmations in native
`claude` yourself. A missing SessionStart hook ends startup after 30 seconds and
shows a translated readiness notice, and the Desk logs
`terminal agent did not become ready` with the heading of the screen Claude was on;
stop, failure and timeout reap the process and remove its private socket.
Isolated startup probes with real Claude Code 2.1.316, 2.1.321 and 2.1.355 verified
automatic trust, its saved record and a second launch in the same project without
trust input; a local stand-in took their messages, so none reached a model.
Exercise a representative tool in the native CLI too: gateway, sandbox and
unfamiliar auto-mode onboarding dialogs can appear after startup and have no
corresponding approval hook. The current chat cannot answer those dialogs.
Complete them in the native CLI. The exact managed Auto menu above is the only
additional dialog Boss Agent confirms.

The existing chat and approval surfaces receive structured text, tool activity,
questions and completion through hooks. Chat accepts ordinary text, including
multiple lines; CRLF is normalized and pasted tabs become four spaces, as in the
native CLI. A skill selected from the chat picker can use its native `/` invocation.
Text whose first word is a path, such as `/mnt/data/`, is ordinary text, as in the
native CLI. Other native commands, `!` shell input and control characters require
a terminal connection and are rejected with a notice.
The Leader confirms the submitted text through the input hook before execution.
An owned `UserPromptSubmit` hook waits up to 5 seconds for the Desk's
acknowledgement after connecting, instead of using the 500 ms telemetry deadline.
The existing local socket connection deadline remains 5 seconds. A missing or
invalid acknowledgement still refuses the input with exit 2; it never retries
the message. Ordinary terminal observation remains best effort and cannot refuse
input merely because the Leader is unavailable.
While it waits, the Leader reads Claude's screen. If the message is still in
Claude's message box at least 2 seconds after Enter, and the screen has not
changed for a second, it presses Enter once more; it never pastes into the same
process twice. If confirmation still does not arrive within 10 seconds, it stops
the agent and reports the exit as `evicted` with the reason (`input_unconfirmed`)
in its detail, not as a crash. Once the process has exited, the Leader checks
Claude's own records: when the transcript written since the paste and Claude's
`history.jsonl` both show that no message reached the conversation, and no input
hook spoke for it, the Leader delivers the same message once more to a new process
in the same conversation. A second miss, or any sign that the message arrived,
fails the instruction with a notice to send it again. A rejection by another input hook
also stops the retained draft. Normal completion waits for
the native aggregate of all Stop hooks, so a
hook asking Claude to continue keeps the instruction working and queued messages waiting.
Background tasks and scheduled wakeups are separate from the foreground instruction.
A verified Stop completes that instruction and releases the next chat message, even
when a background login is waiting for the Boss's reply. HQ shows
background task and schedule counts beside the foreground status. The Leader keeps
the same process while background resources exist; idle and capacity eviction wait
for them. Compatible pinned Desk releases can take over an intern standing by
without restarting that process (see **Updating with a resident background task** below). An incomplete or unfamiliar
registry shows an unconfirmed background status and conservatively keeps the process.
Inline SubagentStart/SubagentStop hooks supply partial knowledge; a complete Stop
registry replaces it. A child leaves the count when it stops, but its exit alone does
not close the window for its report to wake the parent: the Leader keeps the process
until the parent's next complete Stop registry. Letting the intern go still ends the
process and its resources.

Background reports and scheduled wakeups may run UserPromptSubmit after the
foreground instruction ends. Each starts a separate native instruction; it cannot consume a
queued user's delivery receipt. If a native wakeup races a pasted message, the
adapter waits for native confirmation of that message without pasting it again.
Native input while a Stop hook is continuing work remains part of the unfinished
instruction. StopFailure ends the foreground even if resources remain. A missed Stop
notification can be repaired from the current input's verified native aggregate;
an earlier instruction's aggregate cannot complete newer work. Background knowledge
remains unconfirmed until another authoritative snapshot arrives.
An absent or unfamiliar aggregate following a Stop proposal stops an owned
terminal after 605 seconds and reports that completion could not be confirmed.
Persistent terminals use the same foreground rule, retain the local process, and
mark input as needing attention if that deadline expires. This bounded transcript reader, and the
input driver, were checked against Claude Code 2.1.316 using a local fake model;
real provider and phone acceptance remain separate gated checks.

For this change, rebuild the Leader and HQ, stage the Desk following
§8, and refresh HQ's page. Persistent terminal hook proxies must also use the
updated build; no new config key or global hook installation is required. The
existing database stores background snapshots and a user/native source for durable
instructions. After Desk loss, old background snapshots become unconfirmed. Recovery
accepts a verified foreground completion even if its background tools were still
recorded as running. An unfinished native wakeup requires review and cancellation
of its recovery queue; it is never replayed as an invented user prompt. Inspect the
saved conversation and send a new message when appropriate. Deploying new code
does not patch an already-running old adapter; check its saved state before an
explicitly authorized Desk restart.
No instruction is sent by metadata discovery, which
continues to use a separate bounded structured query process. A task's title
helper is another such process; it makes one title request and nothing else.

Each owned terminal has a mode-0700 directory under `~/.boss/pty/`, containing
a mode-0600 `hook.sock`. A custom `socketPath` places this `pty/` directory beside
that socket instead. `BOSS_PTY_SESSION` and `BOSS_PTY_SOCKET` route matching
Boss Agent hooks to the owned intern, including an already-installed global copy;
nested agents with a different id keep their normal route. These variables are
set internally, not credentials or a Boss-selected mode. Normal stop,
failure and eviction remove the per-intern directory and terminate the PTY
process group. Stopping the Desk ends its owned terminals; automatic recovery resumes
saved transcripts rather than reconnecting to a surviving terminal process.

HQ's chat does not expose the raw terminal screen. Cancelling a card hands
its decision back to Claude without choosing allow or deny. If a managed request
disappears unanswered or is handed back, the Leader allows five seconds for native
input, text, tool activity or completion to confirm that Claude continued. Other
pending requests remain answerable. Without continuation evidence it ends the
process, reports the instruction as failed and shows a translated recovery notice; a new
message resumes the saved intern. Queued messages are not silently replayed.
Halt or Let go remains available. The historical approximately 600-second hook cap
still applies until a newer real-agent acceptance run establishes otherwise;
a hook closing near that deadline is labelled as the agent's time limit rather
than an unexplained lost connection. Native sessions started directly by the
Boss continue through their existing observation hooks and keep their local
answer UI when a card is handed back.

### The Android app

`apps/android/` is the Android app
([ADR-0028](./docs/adr/0028-the-android-app-shows-the-hub-page.md)). It shows one
HQ's own page. It is a Gradle project outside the pnpm workspace:
`pnpm build`, `pnpm test`, the installer and HQ's and Leaders' updates neither
build it nor need its toolchain.

**Install it** from HQ: open HQ's page in the phone's browser, sign in, open
**Settings** and tap **Download** beside *Android app*, then open the downloaded
package and allow the browser to install it. The same package is on the
repository's GitHub Releases as `android-0.<n>`. An app installed before
[ADR-0048](./docs/adr/0048-the-android-app-updates-itself-from-hq.md) was signed
with another key: uninstall it first, which drops its HQ address and sign-in.

**Updates** come from HQ. When HQ offers a newer release of the app than the one
installed, the app's bar shows **Update app**; it opens Settings, downloads the
package from HQ, checks it and installs it over the app. The first time, Android
asks to let the app install apps: allow it, then come back. Where the phone allows
it, the app installs without asking again; otherwise the phone asks once more.
The app closes when it is replaced; open it again. Its HQ address, sign-in and
notifications stay.

The release CI publishes is signed with the project's release key, so each
installs over the last. Debug builds install beside it as a separate app,
*Boss Agent Debug*, with the package name `dev.bossagent.android.debug`. Build
one on macOS, Windows or x86_64 Linux with JDK 17 or newer and the Android SDK.
Android Studio bundles both: open `apps/android/` in it and run the `app`
configuration on a phone or an emulator. Google publishes no Android build tools
for ARM64 Linux, so an ARM64 Linux HQ cannot build it. From a shell:

```bash
cd apps/android
./gradlew assembleDebug testDebugUnitTest lintDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

`adb` needs USB debugging on the phone. Each computer signs debug builds with its
own key, so before installing a debug build made elsewhere, uninstall the debug
app; the release app is not touched.

A signed release build needs the release key, a PKCS12 file whose key is named
`boss`, and its password, in `ANDROID_RELEASE_KEYSTORE_FILE` and
`ANDROID_RELEASE_PASSWORD`. Without them `assembleRelease` leaves the package
unsigned. The app's version comes from `-Pboss.versionCode=<n>`, the number of
commits on main, which CI passes; its name is `0.<n>`. A build without it is
version 1, older than any release.

Signed in on the page, the app also shows HQ's pushes as the phone's own
notifications, over a connection it holds to HQ's `GET /api/v1/push`
([ADR-0046](./docs/adr/0046-the-android-app-holds-its-own-connection-for-push.md)).
Update HQ first: an older HQ answers `404`, and the app then shows none. HQ
writes to that connection every 45 seconds, so a proxy that closes idle
answers after a minute keeps it. On the phone:

- Allow notifications when the app asks (Android 13 and later).
- Allow it to ignore battery optimisation when it asks, once; otherwise, in the
  phone's battery settings for the app.
- Where the phone's maker adds its own background limits (ColorOS, for one),
  allow the app to start on its own and to run in the background, in that
  maker's settings for the app.

The app's versions are in `apps/android/gradle/libs.versions.toml`,
`apps/android/app/build.gradle.kts` and the Gradle wrapper: Android Gradle Plugin
9.5.2, Gradle 9.9.2, compileSdk 37, targetSdk 36 and minSdk 26. Its own words are
the `app` group of `packages/i18n/locales/`. The build turns each catalog's group
into Android string resources, so add or change them there, in every catalog.

CI builds it in `.github/workflows/android.yml`, with Temurin JDK 17, whenever
`apps/android/`, the catalogs, that workflow or `.github/scripts/android-release.sh`
change. It runs the same Gradle tasks, builds the release package too, and keeps
the debug APK as the run's `boss-android-debug` artifact, and the lint and
unit-test reports as `boss-android-reports`. The release key is two of the
repository's Actions secrets: `ANDROID_RELEASE_KEYSTORE`, the PKCS12 file in
base64, and `ANDROID_RELEASE_PASSWORD`. With them, CI checks the release package's
signature on every run. On main, `.github/scripts/android-release.sh` then
publishes it as the Release `android-0.<n>`, holding `boss-0.<n>.apk` and
`boss-android.json`, unless the newest Release has the same app: the same
`apps/android/` and the same `app` groups in the catalogs. A change elsewhere,
the page's words included, makes no new release. A fork without the secrets
builds unsigned and publishes nothing. Keep a copy of the key: without it, the
next release cannot install over the app, and every phone has to uninstall once.

To make a key for a fork, without a JDK:

```bash
openssl rand -base64 33 | tr -d '\n' > android-release.password
openssl req -x509 -newkey rsa:4096 -sha256 -days 10950 -nodes -subj "/CN=Boss Agent" -keyout key.pem -out cert.pem
openssl pkcs12 -export -name boss -inkey key.pem -in cert.pem -out android-release.p12 -passout file:android-release.password
rm key.pem
base64 -w0 android-release.p12 | gh secret set ANDROID_RELEASE_KEYSTORE
gh secret set ANDROID_RELEASE_PASSWORD < android-release.password
```

HQ fetches the app from the GitHub repository its checkout's `origin` names: at
start, then every 10 minutes. It offers the newest Release built from a commit in
its own history, so the app follows HQ's updates and never runs ahead of the HQ it
talks to. It keeps that package in `android/` beside its `databasePath`, reports
it as `android` in `GET /api/v1/health`, and serves it, with no sign-in, at
`GET /api/v1/android/app.apk` ([docs/hub-api.md](./docs/hub-api.md)). HQ needs to
reach `api.github.com` and `github.com` for this; the phone needs only HQ. A
failure is written to HQ's log, and HQ goes on offering what it has. An HQ whose
checkout is not from GitHub, or that runs no known commit, offers no app.

**Check:** the Gradle run ends with `BUILD SUCCESSFUL`. Opened on the phone, the
app asks for HQ's address, then shows HQ's sign-in page. Once a User signs in,
the notification shade shows *Connected to HQ*. With the app closed, an Approval
on one of their Leaders pops up as a notification, and tapping it opens its task.
Settings in the app shows *App* with the app's version. After an app change is
merged, its Release published and HQ updated, the bar shows **Update app**, and
tapping it installs the new version.

## 3. The CLI

In this file, `boss` means `node <repo>/packages/cli/dist/main.js`, where
`<repo>` is the absolute path of this checkout. It is not on `PATH` unless
someone put it there. An alias does not last from one of an agent's shell
commands to the next, so write the command out in full. `pnpm boss <command>`
also works, but it runs in the repo root, so `boss init` would point the first
Project at this repo.

Install a persistent command as part of the local stage. If there is no existing
`boss` command, run the following from the built checkout, with the Node the
services run (the one that built the checkout's native modules):

```bash
mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\nexec %s %s "$@"\n' "$(command -v node)" "$PWD/packages/cli/dist/main.js" > "$HOME/.local/bin/boss"
chmod 755 "$HOME/.local/bin/boss"
```

Do not overwrite an existing command or link without inspecting it. A link to
`main.js` runs whichever Node the shell finds first, which loads the checkout's
native modules only if it is the same one. Ensure `~/.local/bin`
is on the login shell's `PATH`. Verify `boss version` both outside the checkout
and in a fresh login shell. Keep the checkout at that path: its build output is
what the launcher and service run. An alias alone does not complete this stage.

`boss help` prints every command with its flags. It is the authority on flags.

| Command | Use it to |
|---|---|
| `boss init` | Write a Leader's `~/.boss/config.json`. |
| `boss desk start` | Run the Desk in the foreground, before the Leader. |
| `boss desk stage` | Stage a built update for a supervised, pinned Desk; wait for its switch if idle or eligible for a live handoff. |
| `boss start` | Run the Leader and its upstream connection in the foreground. Requires its Desk. Run by the `boss-leader` service of an HQ-bound Linux Leader, it also installs or starts the terminal host its Terminals live in ([Terminals on HQ's page](#terminals-on-hqs-page-linux)). |
| `boss terminal install` | Install the optional Linux `claude` wrapper. It runs the Claude the Leader's tasks run ([Agents on a Leader](#agents-on-a-leader)). |
| `boss terminal uninstall` | Remove only Boss Agent's wrapper; running persistent terminals are retained. |
| `boss terminal start` | Run the independent persistent terminal host, normally under its service. |
| `boss attach <intern-id>` | Reconnect to a persistent terminal and request keyboard control. |
| `boss agent list` | Show this Leader's agents: which executable each runs, from where, its version, the oldest Boss Agent runs and the newest release. `--refresh` looks again; `--json` prints what HQ's Agents page reads. |
| `boss agent install <claude\|codex>` | Install Boss Agent's own copy of an agent from its maker's newest release, then its hooks; again, to reinstall it. |
| `boss agent update <claude\|codex>` | Update the agent the Leader runs: Boss Agent's copy to the newest release, or one the Boss installed with its own update command. |
| `boss agent remove <claude\|codex>` | Remove Boss Agent's copy of an agent. One the Boss installed is never removed. |
| `boss status` | See unarchived interns, pending Approvals and the hook audit tail. Works with the Leader stopped. |
| `boss logs` | See what interns did, from the EventLog. Works with the Leader stopped. |
| `boss service-logs` | See what the Leader, the Desk and HQ themselves logged, from this machine's files or through an HQ. See [Service logs](#service-logs). |
| `boss doctor` | Diagnose local setup and upstream reachability. Exits non-zero on a failure, but warnings still exit 0. An agent missing is no failure; none at all, or one older than Boss Agent runs, is a warning. Phone delivery, card taps and hook trust require separate acceptance. |
| `boss observe` | Install or remove the hooks that watch terminal interns. |
| `boss service` | Print or write the systemd user unit (launchd agent on macOS). |
| `boss hook-command` | Print the hook command line that gets installed. |
| `boss version` | Print the version. |
| `boss hq init` | Write `~/.boss/hub.json` and create the Admin account. |
| `boss hq start` | Run HQ in the foreground. |
| `boss hq add-user` | Create an account and print its password, once. |
| `boss hq reset-password` | Give an account a new password and sign it out everywhere. |
| `boss hq users` | List the accounts. |
| `boss hq add-leader` | Enrol a User's Leader, or give it a new badge with `--rotate`, and print the badge, once. |
| `boss hq remove-leader` | Remove a Leader. A connected one is cut off within a minute. |
| `boss hq leaders` | List the enrolled Leaders. |
| `boss hq secretary-log` | Print one Secretary turn in full by the debug ID under the Boss's message, or list the newest turns. Run it on HQ's machine. See [Configure the Secretary](#6-configure-the-secretary). |

### Service logs

`boss logs` says what interns did. `boss service-logs` says what the services
did: connections, refusals, failed reads, restarts and crashes. Use it before
asking for a shell on another machine.

Each service appends JSON lines to its own files under `logs/` in the Leader's
`home` (HQ keeps `logs/` beside its `databasePath`), in two tiers that
rotate separately at 1 MiB with one older generation each:

| Tier | Files | Holds |
|---|---|---|
| info | `<service>.info.log`, `<service>.info.log.1` | `info`, `warn` and `error`. |
| debug | `<service>.debug.log`, `<service>.debug.log.1` | `debug` alone. |

`<service>` is `node` for the Leader (`boss start`), `runtime` for the
Desk and `hub` for HQ. The debug tier is always recorded.
`logLevel` and `--log-level` only choose what reaches the service manager's
journal, so there is no need to restart a service at `debug` to see why
something happened; the tiers are separate so that a noisy debug hour never
rotates the info history away. A string field is cut at 4000 characters, and
anything shaped like a badge or sign-in token is redacted before it is written.
Each service logs `Node starting`, `Runtime starting` or `Hub starting` with its
pid and build commit, and an uncaught exception is recorded as `… is crashing`
with its stack before the process ends.

On the machine itself, with or without the services running:

```bash
boss service-logs                                  # newest 200 info, warn and error entries
boss service-logs --level debug --since 15m        # both tiers, last 15 minutes
boss service-logs --source runtime --grep <intern-id> --lines 500
boss service-logs --level warn --json              # one JSON entry per line
```

`--since` takes a span (`30s`, `15m`, `2h`, `1d`), a date, or milliseconds since
the epoch. `--grep` matches the message and fields, ignoring case. The newest
matching entries are printed oldest first; `--lines` accepts 1 to 1000.

From anywhere that reaches HQ, without a shell on the Leader:

```bash
boss service-logs --hq https://hub.example --user <username> --leader <leader> --level debug --since 15m
boss service-logs --hq https://hub.example --user admin    # HQ's own log
```

The password is read from the file `--password-path` names, default
`$BOSS_HOME/hub-password`, mode `0600`; never put it on the command line. The
command signs in, reads once and signs out. A Leader's log is its owner's: use the
User who owns `<leader>`. HQ's own log is the Admin's. Plain `http` is
accepted only to loopback unless `--insecure` is passed on a private network.
The same queries are `GET /api/v1/nodes/:node/logs` and `GET /api/v1/hub/logs`
in [docs/hub-api.md](./docs/hub-api.md).

The Leader answers for itself and its Desk from the files on disk, so the Desk's
log stays readable through HQ while the Desk is stopped or restarting.
A Leader that is itself down, or cannot reach HQ, is offline to
HQ: that case still needs the machine, where `boss service-logs` reads the
same files. A Leader older than this feature answers `409 logs_unsupported` until
it is updated. The service manager's journal is unchanged and still holds
whatever a process wrote to stderr outside the logger.

For an input-confirmation failure, search the Desk log by the intern's debug
ID. `input hook reply` records the hook PID, native turn ID, queue and handling
times, response kind and whether the socket was already closed. `stopping terminal
agent`, `signalling terminal agent` and `terminal agent exited` preserve the reason,
signal and exit result; the stop record names the transcript and input byte offset.
`terminal input not confirmed` records what Claude's screen showed at the deadline:
whether the message box was absent, empty, held the message or held other text,
and whether Enter was sent and sent again. `terminal input not taken` records the
same when a paste never showed in a box the screen had shown before, as when a
dialog held the keys: no Enter was sent, and the stop reason is `input_not_taken`.
`pressing Enter again` marks the second Enter, `terminal input never arrived` the
evidence for delivering again, and `delivering an unconfirmed message again` the
new attempt. Diagnostics stay out of the conversation and contain no prompt text.

The hook's local `hook-audit.log` records `report_completed` for each lifecycle
exchange, with its actual `outcome`, native session/turn IDs, hook executable path,
PID, effective socket, connection/reply durations, deadlines and exit code. It
distinguishes acknowledgement, connection errors/timeouts, reply timeouts, socket
closure/errors, malformed replies and explicit refusal. `reported` from an older
hook is not evidence of acknowledgement. An owned input refusal also writes the
same bounded diagnostic to stderr, so Claude's native rejection record retains it
even when the Desk is unreachable. Match its hook PID and native session/turn
IDs with the Desk log; the audit file keeps its existing size and rotation limits.

**Check:** `boss service-logs --level debug --lines 5` prints entries from the
running services, and through HQ the same command with `--leader` prints that
Leader's.

### Intern debug IDs

Open a conversation's **Properties** to see and copy its **Debug ID**, for example
`7d3k9m2a-5q8c2h6r-9b4f7n3x`. The three eight-character parts identify the Leader,
the working directory and the intern. Different worktrees have different directory
parts; interns in the same directory share that part. These are short diagnostic
labels with a small accepted collision probability, not routing or authorization keys.
The original **Intern ID** is shown alongside it for older logs and existing commands.
On plain HTTP or when clipboard access is denied, select and copy the displayed text.

Update and rebuild the Desk, Leader and HQ using the safe update procedure
in §8, then refresh the page. A Leader still running an older Desk shows an upgrade
hint instead of a Debug ID. No new configuration or hook installation is required.
On the first writable database open, Boss Agent fills in IDs for all existing interns,
including archived and terminal interns, in the database's existing `kv` table under
`session_debug_ids`. New interns save their ID in the same transaction as creation.
Read-only database readers never generate or save an ID.

The machine part uses the existing persistent Desk database identity. Moving the
database retains that identity; a fresh database gets a new one. The directory part
uses the lexically normalized absolute working directory, without requiring the
directory to exist. Once saved, the complete ID survives restarts, archiving and
resumption, including a terminal resuming from another directory. The ID's directory
part then still describes its original location; Properties shows the current one.

Intern lifecycle records and intern-related diagnostic logs in the Desk,
Leader and HQ carry the same `debug_id`, alongside `session_id`. Lifecycle records
contain event names and identifiers, without copying prompts or replies. To search:

```bash
boss service-logs --level debug --grep <debug-id> --lines 500
boss service-logs --hq https://hub.example --user <username> --leader <leader> --grep <debug-id>
```

Existing log files are not rewritten. For records made before the upgrade, search
with the original intern ID instead. Logs still have their normal retention limits.

**Check:** copy a conversation's Debug ID, continue the conversation, and find the
same ID in its Desk and Leader logs and in HQ's log as an Admin. Refreshing
Properties or resuming that intern must show the same ID.

### GitHub pull requests in Properties

A task's **Properties** list the GitHub pull requests its conversation names, each
with its title and state ([ADR-0030](./docs/adr/0030-properties-list-the-github-prs-a-task-names.md)).
The Leader finds them in the agent's own transcript and asks GitHub through its own
GitHub CLI login. On each Leader that should show their states:

1. Install `gh` where the Desk's `PATH` finds it. The services' units search
   `~/.local/bin`, `/usr/bin` and `/usr/local/bin`. Debian and Ubuntu package it as `gh`.
2. As the user the services run as, run `gh auth login` for github.com.
3. Check with `gh auth status` as that user.

Nothing needs a restart: each lookup runs `gh` afresh. Without `gh`, or without its
login, the row still lists the links, with a line saying what failed and what to do.
A Leader whose Desk is older shows no GitHub row until it is updated as in §8. No
configuration key or hook is involved.

## 4. Configure a Leader

### Add an Ubuntu/Debian Leader from the page

Open **Leader management → Add Leader** at an HTTPS address of HQ that the
computer can reach, and name the Leader. The page shows its badge, this once, and one
line to run in a terminal on that computer
([ADR-0055](./docs/adr/0055-one-line-makes-a-computer-a-leader.md)):

```bash
curl -fsSL https://hub.example.com/en/install.sh | bash
```

It asks for the badge, which is not shown as it is pasted and is never part of a
command. The computer needs x64 or ARM64 Ubuntu/Debian running systemd, and root or
sudo access for system dependencies and Linux linger. Windows hosts need a WSL2 Ubuntu
environment with systemd enabled; this does not install WSL itself. macOS still uses
the manual procedure below.

HQ sends `scripts/install-leader.sh` from its own checkout, with its address and the
words of the page's language filled in; `/install.sh` alone uses HQ's language. The
same file from GitHub works too. It asks for HQ's address first, or takes it as an
argument:

```bash
curl -fsSL https://raw.githubusercontent.com/xqly/boss-agent-oss/main/scripts/install-leader.sh | bash -s -- https://hub.example.com
```

In this order, it:

1. **Looks for Boss Agent on the computer:** the checkout, which is the one
   `boss-leader` runs or else `~/.local/share/boss-agent`, `~/.boss/config.json`, the
   badge and the service. It lists what it finds and asks whether to overwrite it.
   Any answer but `y` changes nothing.
2. **Checks the badge with HQ.** It asks again for one that HQ does not know, and for one
   whose Leader is online on another computer. A badge already saved here is kept with
   Enter.
3. **Downloads HQ's version of the program,** before it changes anything, as a Git
   bundle from `GET /node/v1/install.bundle`, authenticated by the badge.
4. **Keeps what it replaces.** `config.json`, the badge and any service unit that
   cannot start this program go to `~/.boss/backup/<time>/`. Files changed in the
   checkout go to a Git stash, and commits HQ does not have to a branch, both named
   `before-install-<time>`. `boss.db`, the Projects and every other setting stay in
   place.
5. **Runs the checkout's `scripts/install.sh --role node`,** the installer of §1, which
   ends once the services run and HQ reports this Leader online.

An error leaves what is done in place, and the same line run again goes on from there.

No GitHub sign-in is needed for the bundle, including when the upstream repo is private.
It contains the committed `HEAD` of HQ's checkout and its history, never
uncommitted files, other branches, Git configuration or untracked credentials.
Commit and deploy source changes before distributing them to new Leaders.
HQ's checkout must have complete history: `git rev-parse --is-shallow-repository`
must print `false`. For a shallow HQ clone, run `git fetch --unshallow origin`
there first. The download refuses shallow checkouts because their bundles omit
ancestors that a fresh Leader needs; it does not fetch or modify HQ's repo itself.
The checkout is on `main`, and its `origin` is the upstream GitHub repository unless it
had one already; later updates through §8 still need GitHub access if that repository
is private.

**Acceptance:** the Leader turns green on the page and remains online after logout
and reboot. Agent sign-in, hook trust and the phone/card/real-session gates below
remain required for completion. The command installs software and hooks, and runs no
instruction.

### Agents on a Leader

A Leader runs Claude Code, Codex, both or neither
([ADR-0050](./docs/adr/0050-a-leaders-agents-are-kept-from-hq-as-orca-keeps-them.md)).
HQ's Leader management opens each Leader's Agents page, from its row's Agents action
or its Agents column; `boss agent` does the same on the Leader itself.

- **Which executable.** For each agent, in this order: the Command the Boss set
  (`agent.claude.bin`, `agent.codex.bin`); else one the Boss installed themselves,
  on the service's `PATH`, the login shell's (read with `$SHELL -ilc` and
  `BOSS_SHELL_PATH_PROBE=1` at start, every ten minutes and on Refresh), then the
  usual install folders (`~/.local/bin`, npm's, nvm's, Volta, asdf, fnm, mise, pnpm,
  Yarn and Bun global folders, `/usr/local/bin`, Homebrew, Snap and Nix); else Boss
  Agent's own copy. The Claude wrapper and the private toolchain's links are never
  taken for the Boss's own.
- **Boss Agent's copy** lives in `~/.local/share/boss-tools/agents/<kind>/<version>/`,
  linked from `~/.local/share/boss-tools/agents/bin/`, which integration puts last on
  the login shell's `PATH`. An install downloads the maker's newest release: Claude
  Code from `downloads.claude.ai/claude-code-releases`, on the channel Claude's own
  `autoUpdatesChannel` names (`latest` by default), checked against its manifest's
  size and SHA-256; Codex's package from `releases.openai.com/codex`, or GitHub's copy
  of the release when that fails, checked against its SHA-256. The copy must answer
  `--version` as that release before it is linked. A download is retried three times
  and an install has 45 minutes. A copy an intern runs stays until nothing runs it.
  An npm copy integration installed before ADR-0050 counts as Boss Agent's copy and
  moves to that folder once.
- **After an install** the Leader installs that agent's hooks, as
  `boss observe --install-hooks` does, trusts Boss Agent's own Codex hooks, prepares
  Codex's shared server, and installs the Claude wrapper, as the setup policy in
  `<leader-config>.setup.json` allows.
- **Updates.** Boss Agent's copy is updated to the newest release; one the Boss
  installed runs its own `claude update` or `codex update`, never with sudo. Where
  this account cannot write that install's folder, the Agents page shows the command
  to run instead. Every Claude Boss Agent starts runs with `DISABLE_AUTOUPDATER=1`, so
  its updates follow the User's Agent updates setting on HQ: Off, Reminder (the
  default: each newer release is offered) or Automatic (HQ updates each agent when no
  intern on it is at work; a failure reaches the Boss as an Automatic updates
  notice). Codex's shared server updates itself; that is Codex's own, and the version
  shown is the CLI's.
- **Oldest version.** Claude Code 2.1.321 and Codex 0.166.0. An older one is offered
  an update and starts no task.
- **Default agent.** `agent.kind` `auto` gives a task the first agent that can run,
  Claude Code before Codex. One switched off (`agent.<kind>.enabled: false`) is not
  offered for new tasks.
- **Sign-in** stays the agent's own. A task whose agent is not signed in says so with
  Sign in, which opens a Terminal on the Leader running `claude auth login` or
  `codex login --device-auth`; each agent on the Agents page has Sign in too. Before
  starting an agent the Leader asks `claude auth status` (a token in the environment
  counts) or `codex login status` (a key in the environment, or a provider of the
  Boss's own in `config.toml`, counts); neither reads the network. Codex's device
  sign-in must be allowed in the ChatGPT account's security settings first.
- **Once, on the first start after updating**, a Leader carries an earlier
  configuration over: an executable recorded in `agent.<kind>.bin` or `agent.bin`
  that it finds by itself anyway, or that is Boss Agent's own copy, is removed, and
  `agent.kind` `claude`, which `boss init` wrote, becomes `auto`; `codex` stays. Every
  start removes a Command into `~/.local/share/boss-tools` whose file is gone.

**Check:** `boss agent list` names each agent's executable, where it came from and
its version, as HQ's Agents page does.

### Manual Leader configuration

A Leader is a machine whose agents Boss Agent watches and runs. It answers to an IM
bot when unbound, or exclusively to its HQ when `hub` is configured
([ADR-0015](./docs/adr/0015-hub-owns-messaging-for-bound-nodes.md)).
For a bound Leader, configure and accept IM on HQ in §5; the Leader needs only
its badge. Steps 6–7 below apply to a standalone Leader's bot. Only the Boss
can create a bot, an app or an HQ account, so ask them for the credential, or ask
them to save it themselves.

1. **Write the config.** Run this in the directory the first Project should
   point at, or pass `--cwd <dir>`:

   ```bash
   boss init --connector telegram                        # or feishu, or dingtalk
   boss init --hq https://hub.example:7878               # all IM runs on HQ
   ```

   It writes `~/.boss/config.json` at mode `0600` and prints the remaining steps
   for the platform. It will not overwrite an existing config without `--force`.
   Given `--hq` and an existing config, it prints the `hub` section to add
   instead. Given both `--hq` and `--connector`, it writes only the HQ binding
   and asks only for the badge. An existing `connector` block is inactive
   while `hub` is set: neither `start` nor `doctor` reads its IM credential.
   Removing `hub` restores that Leader's local Connector on its next start.

2. **Save the credential** that the printed steps name, at mode `0600`:

   Have the Boss save it with an editor or a non-echoing terminal prompt.
   Do not put the real value in chat, shell history or a logged tool argument.
   Check its presence, nonempty contents and mode without printing the contents.

   The file is `telegram.token` for Telegram, `feishu.secret` for Feishu,
   `dingtalk.secret` for DingTalk, and `hub-node.token` for the `bal_…` badge
   HQ issues. Feishu also needs
   `connector.appId` filled in, and DingTalk `connector.clientId`.
   Those IM credentials and identifiers belong on HQ instead for a bound
   Leader (§5), not on every Leader.
   Check the ID and the secret file separately. Saving the App Secret does not
   supply the App ID; report both missing inputs together when necessary.

   For Feishu, use a dedicated enterprise self-built app, add its **Bot**
   capability, then open **Permissions (权限管理) → Batch import/export
   (批量导入/导出权限)** in its developer console. Paste the contents of
   [docs/feishu-permissions.json](./docs/feishu-permissions.json), review the
   proposed permissions and confirm the import. This avoids searching for each
   permission separately. The file requests these three application (tenant)
   permissions for Boss Agent's direct conversation with the Boss:

   | Permission | Used for |
   |---|---|
   | `im:message.p2p_msg:readonly` | Receiving the Boss's messages, including `/start` and commands. |
   | `im:message:send_as_bot` | Sending messages and cards, and updating the app's sent cards. |
   | `im:resource` | Uploading long output, file previews, images and audio attachments. |

   No user-identity permissions are needed. Importing permissions does not add
   event subscriptions or publish the app; finish step 6 too. If the enterprise
   requires approval, its administrator or designated reviewer must approve the
   application. An App ID and App Secret do not grant that reviewer's authority.
   Valid app credentials without Bot capability are not a functioning bot. The
   app identity check must name the bot, not merely accept the credentials.

3. **List the Projects.** Each entry in `projects` is a directory that tasks may
   run in ([keys](#bossconfigjson)).
   Register only directories agreed with the Boss. Do not silently make the
   Boss Agent checkout the intended work directory just because installation ran there,
   and do not require a fixed default if the Boss deferred it.

4. **Check the config:** `boss doctor --offline` checks the files without going
   to the network. Fix every `✗` it reports.

5. **Run it as a service:**

   ```bash
   boss service --install
   systemctl --user daemon-reload
   systemctl --user enable --now boss-desk boss-leader
   loginctl enable-linger "$USER"
   ```

   On Linux, linger is required: without it the Leader dies at logout. On
   macOS, run the `launchctl` commands that `boss service --install` prints
   instead.

   Wait for `boss status` to report a responding Daemon socket. Service start
   returns before the socket is necessarily ready. On Linux also check:

   ```bash
   systemctl --user show boss-leader -p ActiveState -p SubState -p UnitFileState -p NRestarts
   loginctl show-user "$USER" -p Linger
   ```

   Expect `active`, `running`, `enabled`, no repeated restarts, and `Linger=yes`.
   An active process alone does not prove persistence after logout or reboot.

6. **Finish the Feishu app** (Feishu only; the Boss does this in the app's
   developer console). The console saves a long-connection mode only while one
   is connected, so the Leader has to be running first.

   - Under 事件与回调 (Events & Callbacks) → 事件配置, choose 使用长连接接收事件
     and add the event `im.message.receive_v1`.
   - Under 事件与回调 → 回调配置, choose 使用长连接接收回调 and add the callback
     `card.action.trigger` (卡片回传交互). Without it Feishu shows every card
     with its buttons hidden, and only `/approve`, `/deny` and `/answer` work.
   - Create a version and publish it, with the Boss included in the app's
     available members. Wait for administrator approval if required. Nothing
     above takes effect before that. After changing permissions or subscriptions,
     publish the changed version too.

   Each tap that reaches the Leader logs `card tap received`.

   The agent's answers and actionable requests arrive as JSON 2.0 cards, which need Feishu 7.20 or
   newer on the Boss's phone and desktop. An older client shows such a card's
   header above an upgrade notice instead of the answer.
   Request buttons use the same published `card.action.trigger` callback. If the
   service refuses the new card format, requests fall back to JSON 1.0 with their
   buttons retained. Saved JSON 1.0 cards continue updating in their original
   format. Oversized request bodies arrive as an attachment alongside a compact
   actionable card; a formatting fallback never answers a request.
   An individual Markdown line too large for a text element falls back to literal
   source before splitting, so a split cannot expose HTML from a code span or cut
   a character reference in half.

7. **Pin the Boss.** The Boss sends `/start` to the bot, then `/whoami`
   on Feishu or DingTalk to read their id (Telegram prints it with `/start`).
   Feishu ignores every other message until `/start` claims the bot. Put the id in
   `connector.operatorId`, `connector.operatorOpenId` or
   `connector.operatorStaffId`, then restart the Leader. Until then, the first
   person to message the bot within 15 minutes of start-up claims it.
   If app publication took longer than that, check for pending Approvals before
   safely restarting to open a fresh binding window. After pinning, restart when
   safe so the running process uses the pinned config; confirm it still responds
   to the same Boss. Do not reset credentials or overwrite config to reopen
   a binding window.

8. **Watch terminal interns** (ask first, because this writes the Boss's
   `~/.claude/settings.json` and, if Codex is installed, `~/.codex/hooks.json`):

   ```bash
   boss observe --install-hooks
   ```

   For Codex, check the effective feature state with `codex features list`.
   Codex 0.166.0 can enable hooks by default without an explicit setting.
   `doctor` checks the native effective feature state, falling back to explicit
   configuration when the CLI cannot report it. Automatic setup enables hooks
   using Codex's own command. Boss Agent then trusts its own hooks, and only those,
   through Codex's `hooks/list` and `config/batchWrite`, as `/hooks` "Trust all" does
   ([ADR-0050](./docs/adr/0050-a-leaders-agents-are-kept-from-hq-as-orca-keeps-them.md));
   `hooks/list` reports each hook's enabled and trust status afterwards. Should Codex
   not keep it, open `/hooks` and trust them there. An enabled but untrusted hook
   still does not run. Reopen the agent after installation so it loads the added
   hooks. `boss observe --uninstall-hooks` removes exactly what was added.

   Claude Code gets six events: `PermissionRequest`, `Stop`, `StopFailure`,
   `UserPromptSubmit`, `SessionStart` and `SessionEnd`, each with
   `--agent=claude --turns`. Codex
   0.166.0 or newer gets the same five with `--agent=codex --turns`; an older
   Codex, or one whose `codex --version` does not answer, gets only
   `PermissionRequest`, `SessionStart` and `SessionEnd`. **A machine whose hooks
   were installed before these flags existed must run this command again**:
   `doctor` warns `observe (…) is out of date` until it does. Without it,
   terminal interns read as working until they first rest, and one whose
   terminal is closed under it stays listed. Rerunning it changes the Codex
   hook command, which Boss Agent then trusts again.

   Project display names are the last component of each intern's saved working
   directory, regardless of whether it came from a terminal, a configured Project
   or the folder browser. `/home/op/boss-agent` displays as `boss-agent`; the filesystem
   root displays as its root path. This also applies to history when a folder no
   longer exists. Full paths and intern ids distinguish equally named folders.
   The configured Project names remain the targets for `/new` and defaults;
   picking a displayed folder still sends its original Project id. Pickers qualify
   duplicate names with their path, or their Project id for the same folder.

   Intern titles come from the agents. Before a title or preview is available,
   the bot and HQ show `folder · Unnamed-<short-id>` (translated into the selected
   language). For a task Boss Agent starts, with `agent.titleTasks` on (the default),
   Boss Agent asks the agent's own titler after the first prompt, the way the agent's
   terminal does ([ADR-0021](./docs/adr/0021-tasks-are-titled-by-their-agents-own-titler.md)).
   Each untitled task costs one small model request on the agent's own account:

   - **Claude:** a short-lived headless `claude -p` helper sends Claude Code's
     `generate_session_title` request for the first prompt of at least ten
     characters, once per agent process. The helper sends no prompt, runs no
     hook or MCP server and saves no transcript. When Claude's own terminal titler
     is on (neither `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` nor
     `CLAUDE_CODE_DISABLE_TERMINAL_TITLE` set), the helper makes no request and
     Boss Agent waits up to 30 seconds for the `ai-title` Claude writes. The title
     appears on Boss Agent surfaces; Claude's own `claude --resume` list keeps the first
     prompt. The request runs on whichever model Claude Code picks for its
     titler, which can be the task's main model.
   - **Codex:** a separate short-lived `codex app-server` runs Codex's own naming
     in a hidden, ephemeral, read-only helper thread with hooks, tools, web search
     and MCP servers off: `gpt-5.6-luna` at low effort on an OpenAI ChatGPT
     account that lists it, otherwise the task's own model. The name is saved with
     `thread/name/set`, so Codex keeps it, including in `codex resume`. A name the
     thread already has, or is given meanwhile, is never replaced; a failed attempt
     is retried on the task's next prompt.

   At most two helpers per agent run at once. A finished task's agent stays up to
   60 seconds while its title is coming. A failure leaves the existing label and is
   logged at debug level. Set `"agent": { "titleTasks": false }` to make no title
   requests; interns started in a terminal are never affected. Old untitled tasks
   are named on their next prompt; nothing is backfilled.

   Terminal Claude interns are titled only by Claude's own terminal. With
   `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` set (in the environment or in
   `~/.claude/settings.json` `env`), Claude Code 2.1.316 titles nothing in the
   terminal. Replacing it with `DISABLE_TELEMETRY=1`, `DISABLE_ERROR_REPORTING=1`
   and `DISABLE_AUTOUPDATER=1` turns Claude's own titler back on, but also the
   other nonessential traffic that variable stops, such as plugin and marketplace
   updates, the MCP registry, feedback surveys and usage checks. That choice is the
   Boss's; Boss Agent does not make it.

   Terminal Claude names are read from its transcript; Codex names for both
   terminal and managed interns are read from
   `~/.codex/session_index.jsonl` (`CODEX_HOME` moves that directory).
   The Leader must be able to read those files. At startup and on its regular
   sweep it picks up late Codex names and renames, including after a managed
   agent process is released or its intern ends, without reviving the task.
   Missing or unreadable metadata preserves the known title and is retried;
   failures appear at debug log level.
   It remembers terminal transcript paths in the existing `boss.db`, so a
   restart does not lose the location needed to read a delayed Claude name.
   Reading names needs no additional hook installation, trust decision or model call.

   Terminal conversation history includes local user input and the agent's
   intermediate and final text. The Leader reads the transcript path registered
   by the intern's trusted hooks, imports messages into `boss.db` with their
   original timestamps and identities, and keeps existing approvals and instruction
   outcomes. Opening an old conversation backfills available messages without
   starting an agent or replaying completion notifications. Imported messages
   remain available if the original file later disappears.
   Active interns are checked once a second, including 30 seconds after an instruction
   ends so a delayed final write is picked up. Each source read covers at most
   the newest 8 MiB; each snapshot keeps at most 2,000 messages and 2 MiB of text
   and metadata. The existing history response limits still apply, and the page
   reports omitted history. Tool results, internal reasoning, harness context
   and subagent transcripts are excluded. Missing files preserve the recorded
   history; native formats without readable messages cannot recover missing text.
   Rebuild and safely restart the Leader and HQ, then refresh the page. No hook
   rewrite, new configuration or additional model call is required.

   Native Codex planning questions use a separate channel: the Daemon joins the
   already-running shared server through `codex app-server proxy --sock`, then
   relays `request_user_input` as ordinary question cards. The default socket is
   `~/.codex/app-server-control/app-server-control.sock`; `CODEX_HOME` moves it.
   Run the Leader under the same user and with the same `CODEX_HOME` as the native
   Codex client, and ensure the Codex the Leader runs ([Agents on a Leader](#agents-on-a-leader))
   has this proxy command (verified with 0.166.0). The proxy carries raw bytes; Boss Agent
   performs a WebSocket handshake over it before sending native protocol messages.
   JSON lines written directly to the control socket do not initialize a client.
   Setup uses native `codex app-server daemon bootstrap` when its shared socket
   is absent. Observation never restarts it or starts an instruction.
   Only loaded interns previously registered by trusted Boss Agent hooks are joined;
   standalone clients on other servers remain answerable in their own UI. An
   explicit Boss message is the one thing that starts an instruction on that server,
   and may load a registered thread whose terminal has closed (see *Continuing
   terminal interns* below).
   If no shared socket is present, ordinary hooks and their completion forwarding
   still work, but native planning questions and plans that produce no Stop hook
   cannot reach the phone through this channel.

   Terminal tasks also open from their title on HQ's page, and have **Halt**
   and **Let go**. Rebuild and safely restart both the Leader and HQ to apply this
   support. Opening one reads the Leader's recorded results, instruction outcomes and Approvals, including
   finished terminal tasks; it does not collect terminal prompts or resume the
   agent. Halt and Let go are enabled only when the Leader reports a verified control
   path. Older Leaders and disconnected native clients leave them disabled; opening
   the task explains which controls are unavailable.

   The same verified controls determine the phone's `/stop` and `/kill` pickers.
   An intern is not excluded because it started in a terminal. Rebuild and safely
   restart the process hosting the Connector as well: HQ for bound Leaders, or
   the Leader for a standalone Connector. Updated Leaders advertise controls
   for both origins, and the page honours explicit unavailability for either one.
   A failed control preserves any request whose answer connection still works;
   retry after restoring that connection.

   Shared intern policy also requires rebuilding and safely restarting both
   the Leader and HQ (or the standalone Leader's Connector), then refreshing the
   page. New Leaders advertise whether remote prompt input is available and mark
   state-only moves to standing by separately from instruction results. HQ and IM use the
   same success, failure and interruption rules, including native interruptions;
   unknown metrics remain absent and one result is not announced twice.
   Registration is quiet for every origin, and so is an instruction starting: the
   channel announces neither a first instruction nor a later one. That part lives in
   the Connector alone, so rebuilding and safely restarting the process hosting
   it applies it. State labels no longer depend on warm-pool residency.
   No new configuration, credential or hook installation is needed. Remote input
   to a Claude Code still running directly in a terminal, and halting just its
   instruction, remain unavailable; keep using the original native commands there. Older
   Leaders retain compatibility behavior until upgraded. Complete the new checks in
   the manual acceptance checks for real agent and phone acceptance.

   **Continuing terminal interns** ([ADR-0025](docs/adr/0025-terminal-sessions-continue-through-one-writer.md)).
   An upgraded Desk, Leader and HQ let the page and IM `/continue` send
   messages to interns started in a terminal, along a path that keeps each
   conversation to one writer:

   - **Codex**, whether its terminal is open, closed or was killed. Messages go
     through the shared server described above. A message waits while an instruction
     runs, and is written only once the thread is at rest; the latest instruction is
     read again just before. It carries no settings of its own, so the thread
     keeps its model, permissions and work mode. A closed terminal's thread is
     loaded on that server for the message, and a thread archived by letting its
     intern go is unarchived first. Each message is journaled in `boss.db` before it is
     written. One whose write a restart left uncertain waits for **Continue
     task**, and is never resent on its own. If the shared socket is missing, the
     Origin field says *Codex server not running*. Automatic setup prepares
     native durable management; for a manually managed installation open Codex
     once, then send again.
   - **Claude Code**, once the terminal process has gone (`/exit`, closed
     terminal, `/clear` onto another conversation, or a host that has ended). The
     Desk resumes the conversation with `claude --resume <id>`. It uses the
     permission mode the terminal last reported (Manual and Bypass included), and
     the model its SessionStart named; one never reported is left to Claude Code's
     own default. Before offering this, and again just before starting, the
     Desk checks Claude Code's own register `<CLAUDE_CONFIG_DIR>/sessions/`
     with process start times. If any other process has the conversation open, it
     refuses, and the Origin field says *can't continue here*. The register is
     read-only to Boss Agent and was verified with Claude Code 2.1.321; a format it
     cannot read refuses rather than guesses. The resumed Claude runs under the
     Desk's environment and the conversation's own `CLAUDE_CONFIG_DIR`. Bypass
     resumes only if that configuration has already accepted Bypass once.
   - **A Claude Code still running directly in a terminal** cannot be reached:
     the page marks its Origin and says in the composer to continue there. Exit it, and a
     message then picks the conversation up again. New launches through the
     persistent wrapper below can be continued while they run.

   If a terminal reopens a conversation the Desk is running (`claude --resume`
   in a terminal), the Desk stops its own run at once. Messages still waiting
   are held for confirmation, and the conversation is the terminal's again. The
   same register check guards every Claude cold resume, a task Boss Agent started
   included. No configuration key, hook reinstallation or trust change is needed.
   Apply it with the safe service update (Desk staged, Leader and HQ
   restarted with the required permission), then refresh the page.

   For Codex, these controls use the same already-running shared connection
   described above (schema checked with 0.166.0). Halt interrupts the current native
   instruction and preserves the intern. Let go closes and archives that conversation,
   retaining its history; the confirmation says so. Other native conversations and
   the shared server are not killed. No instruction is started by either control.
   A rejected control leaves the intern and its pending Approvals intact. Losing
   the native connection still retires its undeliverable cards; reconnecting
   replays any request the native agent is still waiting on.

   Claude terminal interns have no available remote way to halt just the instruction, so
   Halt is disabled. Let go requires a trusted hook to have identified Claude's
   dedicated agent process by pid, start time and executable or main script.
   Generic Node hosts and hook wrappers are not signal targets. The Daemon sends `SIGTERM`,
   waits for the process to exit and, if necessary, rechecks its identity before
   sending `SIGKILL`. If that identity is missing, let the original terminal send
   a fresh hook, or end it there. No hook reinstallation, new trust decision,
   credential or config key is required. Verify real native Halt/Let go behavior
   using the new checks in the manual acceptance checks; fixture tests do not establish it.

   The same connection forwards a Plan-mode instruction's completed plan to HQ and
   the bot, even when Codex emits no Stop hook. It uses the final plan text, waits for
   the instruction to complete, and ignores planning progress and unfinished drafts.
   Observation alone never accepts the native client's offer to implement the plan.
   With plan-action support enabled by an upgraded Leader and HQ, only the Boss's
   explicit Execute plan action starts implementation on the connected native thread. If a Stop
   hook also reports that instruction, it is announced once; completion identities are
   retained in the existing `boss.db` across a Leader restart. Rebuild and safely
   restart the Leader to apply this fix. No HQ change, hook reinstallation, new
   trust decision or credential is needed.

   Answering on Feishu, another configured upstream or the native UI resolves the
   same request. Once the native server reports resolution, stale phone controls
   are retired. A disconnect retires those controls and reconnecting replays any
   question still waiting; a Leader restart likewise creates a fresh card. Use the
   latest card. `/cancel <approval-id>` dismisses the phone copy without answering
   or cancelling the native prompt. Secret prompts and unknown request types stay
   in the native UI.

   For a native Codex command or file-change approval, the permission hook first
   checks whether this observer is connected to that intern. If it is, the hook
   returns without deciding, letting Codex show its terminal prompt; the observer
   forwards the same native approval to the bot and HQ. Either surface can answer,
   and the first answer retires the other controls. If the shared socket is absent,
   joining fails, or the tool is unsupported, the hook keeps the existing remote
   approval path. In that case HQ does not claim that a terminal prompt is
   visible. Cancelling that remote hook
   request hands it back to the agent without a decision. No hook reinstallation
   or new trust decision is needed for this change; rebuild and safely restart the
   Leader and HQ as §8 describes.
   After deploying, ask for a harmless planning choice in a real native intern,
   check that its options appear on the phone and that tapping one continues the
   original intern. Repeat with a local answer and a safe Leader restart. Existing
   historical questions that were already answered are not sent again.

   A completed managed task reports its result immediately, then keeps an
   outstanding naming request alive for up to 60 seconds before releasing its
   agent. A follow-up, explicit stop or shutdown cancels that wait. If no valid
   name arrives, the placeholder remains and the next resume may obtain one.
   Feishu and Telegram update the most recent completion message when a name
   arrives; DingTalk uses it in subsequent messages. The editable completion
   record lives in the existing Connector state in `boss.db`, survives restarts,
   and is limited to 24 hours and 200 interns. A bound Leader's Connector state
   lives in HQ's `hub.db` instead, separately for each User and platform.
   Older messages are not rewritten.

   Check every agent in scope separately. File presence proves installation,
   not enablement or trust. `doctor` does not establish Codex trust. If the
   installed Codex exposes the read-only `hooks/list` API, use its native enabled
   and trust status; otherwise have the Boss review `/hooks`. Never write Codex's
   trust by hand or use a trust-bypass flag as an installation shortcut: integration
   trusts Boss Agent's own hooks through Codex itself, and nothing else.
   If the agent version differs from the one verified here, establish its actual
   behavior rather than assuming all events work identically.

   Open or resume a real intern after the hooks have loaded and been trusted.
   Match its intern ID, directory and time in local `boss status` and the phone's
   `/status`. Terminal interns are registered quietly: an unsolicited startup
   notification is not expected. Existing history, another agent's intern or a
   manually submitted hook payload is not evidence that this agent is forwarding.

9. **Accept the installation.** Run `boss doctor`, inspect every `!` warning,
   and complete the evidence checks below. Its exit code is nonzero on failures,
   but remains 0 with warnings, stopped services or offline checks. It does not
   verify actual phone delivery, card interaction or Codex hook trust. Do not use
   its exit code alone as a completion signal.

### Completion gates

Every gate in the agreed scope needs an observed result. Record what was checked,
what was seen, and what remains unverified; never turn a skipped check into a pass.

| Gate | Required evidence |
|---|---|
| Local installation | Required tool versions, frozen dependency install, successful build and standard checks. `boss version` works outside the checkout and in a fresh login shell. |
| Persistent service | Socket responds; service is active and enabled; Linux linger is enabled; no restart loop. |
| Phone binding | Boss sends `/start` then `/status` and receives the expected reply. Identity is pinned, and the connection still works after a safe restart. |
| Card callback | A real card button works and its result is visible. On Feishu, correlate the tap with `card tap received` in the service log; receiving the card or seeing its buttons is insufficient. |
| Terminal forwarding | For each agent in scope, hooks are installed, enabled and trusted where required. A newly opened/resumed real intern appears in local status and the phone's `/status`. |
| Remote approval | A controlled real Approval reaches the phone, its answer reaches the waiting terminal, and the agent resumes or reports the chosen denial. This verifies the advertised approval path, beyond the intern list. |
| Native Codex questions (shared-server clients) | A real planning choice reaches the phone, the phone's chosen label reaches the original waiting intern, and a local answer retires the phone card. Reconnecting or safely restarting the Leader recovers a still-pending question as a new card. |

For a low-cost card-callback check, an existing project picker can be used: change
an agent or mode and observe the redraw without selecting a Project. Do not assume
`/new` always opens a picker: with a default Project or only one Project it creates
an intern directly. Use an appropriate existing card, or a controlled Approval
with the required permission. Do not add dummy Projects or fabricate events to
force a passing check.

Real model runs and gated suites still require permission. If approval-path
verification needs tokens or the Boss's action, ask once after finishing the
independent setup. Until it is verified, report the specific remaining gate;
do not report installation complete. Tests and API authentication cannot replace
the phone and terminal observations.

For an HQ-bound Leader with IM configured on HQ, perform the phone checks
through that HQ bot and verify the originating Leader in every card. If IM was
explicitly excluded, use HQ's authenticated page for the corresponding
round-trip, inventory and approval checks. For an explicitly narrower scope,
report that exact outcome, such as **CLI installation complete**, with its
exclusions. A normal installation is complete only after all applicable gates
above are met; there must not be a later surprise that a bot, subscription,
identity pin, persistent service or forwarding hook was never configured.

After editing `config.json`, restart the Leader: `systemctl --user restart boss-leader`.
Before that, run `boss status`. If it shows pending Approvals, ask the
Boss first.

The Desk reads the file when it starts as well, and a Leader restart leaves it
running. `agent`, `projects` and the other settings of its interns need
`systemctl --user restart boss-desk` too. That stops the interns at work: do it
when none is, or ask the Boss first.

## 5. Configure HQ

HQ shows every Leader a User owns and runs their IM Connectors. Leaders dial out
to it, so only HQ needs to be reachable. A bound Leader never starts a local
IM connection, including while HQ is down. Its existing bounded outbox
holds events until reconnection; live progress is omitted and a long outage can
drop older events. Commands to an offline Leader are refused and never queued.

HQ saves recent Activity in its existing `~/.boss/hub.db`, including while
the page is closed or nobody is signed in. Refreshing or signing in restores it,
and it survives an HQ restart. `eventBufferSize` bounds the saved feed across the
whole HQ (1000 numbered frames by default); older frames are removed. Live
drafts are not saved. Each User sees only the frames originally received for
them. Full task history remains on the Leader.

1. **Write the config and the Admin:**

   ```bash
   boss hq init
   ```

   This writes `~/.boss/hub.json`, listening on `127.0.0.1:7878`, and prints
   the `admin` password once. Give the password to the Boss and do not keep
   a copy anywhere.

2. **Make it reachable.** Choose one of these. A non-loopback `listen` without
   one of them is refused.
   - Set `tls` in `hub.json`.
   - Put a TLS reverse proxy in front of `127.0.0.1:7878`. It must pass
     WebSocket upgrades, and stream `text/event-stream` answers without
     buffering them, for the Android app's pushes. Add the public origin to
     `allowedOrigins`.
   - On a private network such as Tailscale, set `"insecure": true`.

   For a public domain, point its DNS record at this server and allow inbound
   TCP ports 80 and 443 in both the host firewall and the cloud network rules.
   Automatic certificate issuance needs working public DNS and reachable
   challenge ports; a configured proxy alone does not establish HTTPS.

   To serve only the domain with Caddy, keep HQ listening on loopback and
   use the following `/etc/caddy/Caddyfile`, replacing `hub.example.com` with
   the chosen domain. Caddy passes WebSocket upgrades, streams event streams and
manages certificates.
   Add `https://hub.example.com` to HQ's `allowedOrigins`, then restart
   HQ when safe so it reads that change.

   ```caddyfile
   {
       servers {
           strict_sni_host on
       }
   }

   https://hub.example.com {
       reverse_proxy 127.0.0.1:7878
   }

   http://hub.example.com {
       redir https://hub.example.com{uri} permanent
   }

   http:// {
       respond 404
   }
   ```

   Run Caddy under its enabled system service. Check the public domain's HTTPS
   page and health endpoint with certificate verification enabled, then sign in
   and check that the page's live stream connects. A request to the bare public
   IP must not show HQ: HTTP returns 404 and HTTPS has no matching certificate.
   Do not expose port 7878 publicly. Keep the proxy's certificate storage so
   renewals and restarts reuse its account and certificates.

3. **Run it as a service:**

   ```bash
   boss service --hq --install
   systemctl --user daemon-reload
   systemctl --user enable --now boss-hq
   loginctl enable-linger "$USER"
   ```

   **Check:** `curl -s http://127.0.0.1:7878/api/v1/health` answers `{"ok":true,…}`.
   As for the Leader service in §4, check that `boss-hq` is active, running and
   enabled, has no repeated restarts, and that `loginctl show-user "$USER" -p Linger`
   prints `Linger=yes`. HQ also needs linger to keep running after logout.

4. **Accounts.** The Boss signs in as `admin` and creates one account per
   person, or you run `boss hq add-user <name>`. The Admin manages accounts
   and steers no Leader ([ADR-0012](./docs/adr/0012-users-own-nodes.md)).
   Each ordinary account defaults to **Allow HQ updates** off. The Admin can
   turn it on or off for any number of accounts in the accounts list, including
   disabled accounts. This grants only HQ self-update, not account management,
   HQ logs, HQ host resources or access to other Users' Leaders. Permissions are
   saved in HQ's database and survive restarts; no CLI flag or config key is
   needed. The Admin always retains update permission.

5. **Leaders.** A User adds their Leader from the page, or you run
   `boss hq add-leader <name> --user <username>`. The badge is shown once. On
   the Leader, save it to `~/.boss/hub-node.token` (§4 step 2), add the `hub`
   section, restart the Leader, and run `boss doctor` there.

   **Projects on the page.** Sign in as that User and open **Project management →
   Add project**. Choose an online Leader: its folders are listed at once, under
   the path box. Browsing starts at the home directory of the account running
   that Leader; use **Parent folder** or enter an absolute path (`~` and `~/…`
   also work) and **Open** it. Only folders are listed,
   including hidden folders and links to folders. **Refresh** rereads the folder.
   A missing or inaccessible folder shows an error and can be retried.

   **New folder** makes one folder inside the folder being browsed, as the account
   running that Leader and with its default permissions, then opens it. The
   name must be a single folder name, without `/`; `.` and `..` are refused. A
   folder already there under that name is simply opened, so retrying after a
   timeout is safe. A parent the account cannot write, or a file with that name,
   shows an error and keeps the name for another try. Creating a folder adds no
   Project. Both HQ and the Leader need the update; an older Leader keeps browsing
   and explains that creating folders needs an update.

   **Add project** adds the folder the path box names, once it is open: a path
   typed but not yet opened greys the button out. The folder must exist, either
   already or through **New folder**.
   The Leader saves its resolved path in its active config file's `projects` list
   atomically, at mode `0600`, and makes it available immediately without restarting.
   Other configuration fields are preserved. Re-adding the same real folder,
   including through a link, returns its existing Project. A Project's displayed
   name is its folder name; same-named folders show their paths in the selector.
   New Project identifiers are generated from the folder name, with numeric
   suffixes for collisions, including identifiers retained in intern history;
   new Projects inherit the Leader's agent/model defaults.
   A failed save leaves both the original file and the running Project list intact.
   If Projects were edited outside the page, safely restart the Leader to reload
   them before changing Projects. A read-only or unavailable config must be
   made writable before saving. A timed-out add may have saved: refresh the list or
   retry the same folder to recover it without duplication.

   **Delete a Project.** In Project management, use **Delete project** in the
   Project's row (behind its ⋯ when the table scrolls sideways, and behind ⋮ on a
   phone; a Repository on several Leaders offers **Delete from** each Leader), then
   confirm its Leader, name and full folder path.
   **Keep** cancels. Only that registration is removed from the Leader's active
   configuration; the folder, running interns, pending requests and history
   remain. The save is atomic and available immediately, without restarting.
   A Project whose folder is already gone can still be removed. Removing the last
   Project saves `projects: []`, which the Leader can load on restart; add a folder
   again before creating a new conversation through the page. Previously saved
   interns can still be opened and continued using their recorded directory.
   The sidebar and New conversation selector refresh, a deleted Project scope
   returns to its Leader, and typed prompts are retained. A Repository with interns
   keeps its row, marked **Not a Project**, after its last Project is removed;
   interns in no Project or Repository appear in their Leader's **Elsewhere** row.

   Both HQ and the Leader need the update. Older Leaders show an upgrade hint;
   offline Leaders must reconnect before deleting, and no deletion is queued.
   Configuration conflicts or failed writes leave the file and running list
   unchanged. If a deletion times out, its outcome is unknown: refresh Projects
   before retrying. Repeating a confirmed deletion succeeds without further changes.

   **Conversations on the page.** Under **New conversation**, choose an online
   Leader and then one of its Projects. Existing configured Projects are listed
   automatically; one Project is selected automatically, and an empty list explains
   that a Project must be added first. Add Projects from **Project management**;
   saving there updates the selected Project for the same Leader in New conversation
   and retains the typed prompt. Use the back arrow beside its title to return. Switching
   Leaders clears the old Project selection. Choose Claude Code or Codex and its settings,
   then **Create conversation**. A first prompt is optional. A confirmed create
   opens the conversation immediately; without a prompt it starts no agent and
   spends no model tokens until the first message. Each Project retains its
   configured defaults. Creating a conversation rechecks that the Project's
   folder remains accessible. The direct-folder Client API remains available to
   existing clients; the page uses saved Projects.

   **Workspace navigation.** Expand a Leader to see its saved Projects, then select
   one to scope Awaiting your call, Interns and Activity to that Leader and Project. New
   conversation selects it too, keeping any typed prompt. A Project address can
   be bookmarked or reloaded; returning from a conversation restores that scope.
   Selecting a Leader or **All Leaders** clears the Project/Repository scope.
   **Project management** groups the same Repository across Leaders, as before.
   Offline or failed Project queries keep the last reported list, marked as such.
   On a phone, the bar at the foot leads to Interns, Activity, a new conversation (**＋**),
   the Secretary and Todos, and **Menu** opens the rest in a drawer: Leaders and their
   Projects, management and the account. Select a destination, use **Close menu**, tap
   outside, or press Back or Escape to close it.

   Opening an Intern adds a tab beneath the top bar; opening it again selects the
   same tab. Leaders, Projects and management pages add none. Tabs survive refresh
   in that browser tab, not across devices. Closing the current tab returns to the
   last one used or, when none remain, to the list last shown, as the
   conversation's Back does. On a phone the tabs are a number in the top bar, which
   opens the list of them. Closing an Intern tab does not stop the Intern or
   discard its text draft. Returning to an open conversation restores the message
   you were reading, or follows the latest reply if you left at the end.

   Management and status pages show their own content without the task cards or
   Activity column. The overview's **Awaiting your call** cards and counts follow the
   selected Leader, Project or Repository. The top-bar shortcut counts requests and
   unread results across all Leaders; select it to open **All Leaders** and see them.

   **Web sound.** Sounds are off on first use. Tick **Sound** in **Settings** to
   hear a short preview and enable notifications for all of this account's
   Leaders and interns, including ones outside the current filter.
   A completed instruction plays one soft note when no further instructions are queued;
   failures and each new Approval, question or form play two short notes.
   Halts the Boss makes and repeated reminders stay silent. The browser saves
   the preference separately for each account on this HQ. Clearing the box stops
   playback and saves that, including while playback is blocked. After a refresh
   or an audio interruption, **Restore sound** in the top bar means the browser
   needs another click; clicking it previews the sound again, and an ordinary page
   interaction can also restore playback. Historical Activity, inventory, reconnect
   replay and events missed while muted or blocked are never replayed as sound. Each page
   handles its own playback and deduplication. Desktop foreground and background
   pages attempt playback; mobile backgrounding, screen lock, a muted tab or
   device settings can prevent it. This is page audio, not system push.
   HQ serves the local `/sound.js` module without new dependencies,
   configuration keys or changes on the Leader. To apply it, update and safely
   restart only HQ from its deployment checkout (§8), then refresh the page.

   **Intern states.** Interns have four states: working, awaiting your call,
   standing by and off duty. A task created with its first prompt is working while
   its agent starts; an empty conversation starts standing by. Halt remains
   available during that startup, and a failed start leaves the intern standing by
   with its error or recovery status.
   Update HQ, the Leader and its pinned Desk using §8, then refresh the page to
   apply this vocabulary across the page, phone and local status. Older Leaders'
   `starting` summaries are read as `working`; older database records and persistent
   terminal execution summaries are normalized on read without rewriting a running
   service's files. No configuration change is required.

   **Unread results.** On HQ and its connected phone status, a completed
   instruction shows **Awaiting your call · New report** until its conversation is opened
   and the result loads in a visible browser tab. If the conversation is already
   visible when it finishes, loading that result marks it read. Refreshing the
   list, fetching history elsewhere or keeping a background tab open does not.
   Read results show **standing by**; each subsequent completion needs its own read.
   Real approvals and questions still require an answer even after opening them.
   Unread results also appear as cards in **Awaiting your call**, after answerable
   requests, and count toward the top bar, the counts beside Leaders, tab title and lit icon.
   **View conversation** opens the result's intern. A successful read receipt
   clears the card, including a receipt from another page or device.
   A pending plan uses its existing confirmation card instead of an extra unread
   card. Offline results remain visible as unavailable until the Leader reconnects.
   HQ saves read receipts in its existing database (schema v10) and syncs
   them between pages and devices for the same account. The Leader still marks the intern standing by
   and releases idle resources immediately; local Leader status shows this runtime
   state. Update HQ, the Leader and its pinned Desk using §8 for result identities
   to agree between live events and history. Older Leaders without result identities
   keep their previous completion display until updated. No new setting is needed.

   **Completed work.** Once an intern is at rest or has exited, choose **Archive**
   from its row or opened task to mark the work complete. Interns shows
   **Unarchived** work by default; Leader/Project counts, `boss status` and phone
   `/status` omit archived work too. Its **Show** picker also offers **Archived**
   and **All tasks**. Open an archived task to read its retained history, or
   choose **Restore** to return it to unfinished work. Archiving and restoring
   start or stop no agent and spend no model tokens. A new managed prompt or
   terminal instruction, or a pending request, clears the marker automatically. Work
   that is running or waiting for an answer cannot be archived.

   **Pinned interns.** Press the pin after an intern's title, in the Interns list or
   over its open conversation, or at the end of its row in the sidebar; on a phone,
   **Pin** is on the conversation's **⋯** page. Pinned interns have a section of their
   own in the sidebar, and come right after what awaits your call in the Interns
   list, in the order they were pinned, until they are unpinned. HQ keeps up to 100 for
   each account, so every device shows the same ones, and the Leader may be offline.
   An archived intern leaves them and is back once restored. Pinning starts or stops
   no agent and changes no notification
   ([ADR-0059](./docs/adr/0059-pinned-interns-stay-at-hand.md)).

   **Searching.** The field over the Interns list finds interns by title, Project and
   what was said in them; on a phone, the magnifier in the list's bar opens it. It
   looks among the interns of the list that is open and of its **Show** choice, and
   offers to widen either. Every word typed has to be there. An intern found by its
   conversation opens at the sentence, and **Back** returns to the results. In a
   conversation, a phone has **Find** on the **⋯** page, and a browser on a wide screen its
   own Ctrl+F. Each Leader searches its own conversations, so one that is offline, or
   older than this, is named under the results as not searched
   ([ADR-0061](./docs/adr/0061-interns-are-found-by-what-was-said.md)).

   Terminal registrations whose hooks report instructions enter the current lists only
   after real input, output, tool work or a request. Starting a terminal or opening
   its resume picker alone creates no task card or count. Explicitly created managed
   tasks and legacy hooks without instruction signals retain their existing visibility.
   When an empty terminal registration ends, Boss Agent waits two seconds for native
   history to flush, then performs a final read with a two-second deadline. Only a
   complete empty read or a confirmed missing file, together with no durable work
   or pending request, permits automatic archiving. Failed, truncated and unknown
   reads remain available for review. Archived history says that nothing was
   recorded and offers Restore. Late imported work reverses only an automatic empty
   archive; it never reverses a manual archive or replays an instruction notification.
   Restoring an empty record keeps it visible through restarts until a new ending.

   **Model, reasoning and modes.** The Model menu lists the models the agent
   reports, and **Other model ID…** accepts a model ID directly. Both agents
   supply that list and the reasoning efforts supported by each model, read from
   the selected Leader's own binary and account.
   **Refresh options** rereads the metadata; the Leader caches successful discovery
   for up to one minute, separately for each agent and folder. Discovery runs a
   temporary metadata process and closes it, without starting an instruction.
   A failure is visible and still permits manual model entry.

   Claude Code supplies its native aliases, their resolved model IDs, supported
   effort levels and Auto-mode support. The Model menu shows which ID an alias
   resolves to on this Leader; entering that ID uses the same reported capabilities.
   Custom provider IDs remain accepted. Effective model and effort defaults come
   from Claude Code's settings and environment, subject to the existing Project
   and Leader model overrides. The selected effort is passed through `--effort`;
   a model reporting no effort support has no explicit effort choices. An older
   binary that cannot report all metadata shows incomplete discovery instead of
   an invented model or effort list, and keeps an explicit saved effort until
   the native model's capabilities are known. Claude discovery disables hooks and
   MCP servers and does not persist a transcript; real conversations retain their
   normal hooks, settings and MCP configuration.

   For Codex, **Mode** offers **Agent default** (no override), **Default** and
   **Plan**. When a Leader reports only the Plan preset, the page keeps its native
   Default counterpart available too; selecting it explicitly sends the default
   work mode and preserves that choice across metadata refreshes. Applying this
   page fix needs only updated HQ web files and a browser refresh (§8).
   **Permissions**
   independently selects Read Only, Default, **Approve for me** or Full Access.
   **Approve for me** keeps the workspace-write sandbox and routes approval
   requests to Codex's own automatic reviewer, which can allow or deny them.
   It needs native automatic-review support (protocol checked on Codex 0.166.0).
   The choice is saved and applied when starting or resuming the conversation;
   leaving permissions at Agent default adds no reviewer override. The phone's
   Codex mode picker offers the same option; text commands can select it with
   `--codex --approve-for-me` or `--codex --mode approve-for-me`.
   For Leader-managed Codex conversations, an installed Boss Agent permission hook
   abstains before creating an Approval, allowing Codex's native policy and
   automatic reviewer to run first. Only a subsequent native request for the
   Boss creates a permission card; questions and forms keep their answer
   paths. Applying this correction needs a rebuild and safe Leader restart (§8),
   with no HQ restart, new setting, hook installation or trust change.
   Plan mode uses Codex's built-in planning instructions; it is not a read-only
   permission preset. Claude's **Mode and permissions** selects its native
   permission mode, including Plan, with no separate Codex work-mode control.
   Managed Claude offers Auto, Edit, Plan, Don't ask and Bypass permissions; it
   offers neither Manual nor **Agent default**, and Auto is selected initially.
   If the chosen model explicitly reports that Auto is unsupported, the selector
   and submitted intern use Edit (`acceptEdits`) automatically. Unknown custom
   models, incomplete metadata and failed discovery retain Auto. An explicit
   managed `manual` value from an API or text command is rejected and the allowed
   modes are listed. Terminal-origin Claude retains the mode chosen in its own
   command. Leaving managed Claude Plan applies this same Auto-or-Edit policy.

   The form starts from the Project's model (`projects[].model`), else the
   Leader's (`agent.claude.model`, `agent.codex.model`, or `agent.model` for the
   agent `agent.kind` names), else the one last chosen in that Project, else the
   agent's own. A Project's model is for the Project's own agent alone. The menu
   shows a configured model as **Project default** or **Leader default**; left
   there, it adds no override and the Leader applies its configuration. Another
   model applies to this conversation only, and the next one starts from the
   configured model again. A Leader that has not been updated does not say that
   its model is configured, so the one last chosen comes first there.
   Reasoning and work mode left at **Agent default** likewise add no override.
   The conversation keeps its choices across follow-ups, eviction and a Leader
   restart. The browser or the app remembers the model last chosen for each HQ
   account, Leader, Project and agent, and the effort, work mode and permissions
   for each HQ account, Leader and agent. Permission
   choices from the old browser-wide preference are not imported into another
   account or Leader. A model that does not offer the remembered effort uses Agent
   default, and the effort stays remembered for the models that offer it.
   The conversation heading distinguishes a configured model from one the agent
   has actually reported, and shows the selected effort and work mode.

   **Change an existing conversation.** The input of a conversation Boss Agent
   manages shows one row of chips under the message box: **Mode**, **Model**,
   **Reasoning effort** and **Permissions**, each with its current value. When
   they do not fit, the row scrolls sideways beside **Send**; on a phone they show once
   you tap the box, each as its value alone. Their model catalog
   and effort choices load from that Leader when the conversation opens, as for a
   new conversation; a failed load waits for the refresh button beside them, and
   custom model IDs remain accepted. A chip left alone keeps its value; one the
   next message changes has a dark border. **Mode** selects Plan or
   Execute. Codex work mode and permissions are independent. Claude Plan
   disables the separate permission selector; an explicitly unsupported Auto
   model still uses Edit automatically.

   Editing only changes the message's draft. **Send** submits the message and
   choices together; the next instruction resumes the same native history with those
   settings, and later messages retain them. Running work, work awaiting your call, a queued
   message, execution recovery or concurrent change blocks setting changes.
   Finish the current instruction or use **Halt** before changing its next message's
   settings. A failed send retains the text and choices; an uncertain send
   reuses the original idempotency key when retried with the same payload.
   A missing native transcript is an error, never a silent replacement. The model
   shown as configured is distinct from the agent's next actual model report.
   A custom model can still fail native validation on the next real instruction.

   The same text commands work on all three IM channels:
   `/settings <intern>` shows saved choices and native options;
   `/settings <intern> --model <id> --effort <level> --work-mode <mode> --mode <permissions>`
   saves explicit choices. Add `--interrupt` to interrupt the displayed instruction first.
   These IM commands save independently of sending: interruption retires the
   current instruction's requests and waits for native completion before saving. The
   conversation then stays stopped until a message is sent.
   `--work-mode` is for Codex; Claude selects Plan through `--mode plan`.
   `/continue <intern> <message>` sends a follow-up to that existing conversation.
   Use the complete intern ID. The channels name an intern by its Project and
   Title, not by its ID: `boss status` on the Leader prints it, and on HQ's
   page the conversation's address ends in `#task=<leader>/<intern>`. When
   HQ-hosted, write it with its Leader suffix, `<intern>~<leader>`. Ordinary text
   continues to create a task.

   The execution core advertises `session.settings` for discovery and IM edits,
   and `prompt.settings` for model/effort changes with messages; upgrade HQ first, then
   the Desk/Leader hosting these interns and every Connector host, and refresh
   the page. Older Leaders refuse the new operation. Schema v14 adds a settings
   revision to existing conversations automatically; command receipts and change
   stages use the existing database. A service restart during a switch leaves an
   unconfirmed change failed and never automatically replays its interrupted instruction.
   An IM settings timeout is pending until a matching receipt or settings query
   confirms the outcome. Retrying its exact body and idempotency key cannot
   interrupt a later instruction. Message settings use the existing execution journal;
   validation precedes acceptance and the resolved choices survive recovery.
   No new config key, global agent setting or credential is required.

   Update both HQ and the Leader to use these controls; an older Leader shows an update
   hint and cannot silently discard an explicitly requested override. No new
   config key, credential or file is required. The existing `boss.db` migrates
   automatically. Schema v9 leaves old conversations' reasoning and work mode
   unset and retains their permission preset; schema v13 changes Daemon-origin
   Claude rows whose mode is absent or Manual to Auto, including finished rows
   that may later resume. Terminal-origin Claude and Codex rows are unchanged.

   **Check:** after permission for a real instruction, create in a folder absent
   from `projects`, ask it to report its working directory, and confirm it matches
   the chosen folder on the chosen Leader. Verify follow-up and restart/resume too.
   Browsing and an empty conversation can be checked without model tokens.

   **Server details.** Open **Leader management**, then select a Leader's
   name. The page asks that Leader for a fresh report and shows its operating
   system and kernel, CPU model and logical cores, CPU use and load averages,
   memory and swap, the filesystem containing its home, network addresses,
   the Boss Agent service's version/runtime/PID/memory and agent executables and versions.
   **Refresh** asks again without starting a task or spending model tokens.
   CPU use is an average between reports; the first report has no usage figure. Unsupported readings and fields absent from old
   Leaders remain unavailable. An offline Leader shows its last report, marked
   stale, with HQ's receipt time. Network addresses are the Leader's own
   interface addresses, not proof of public reachability.

   **System status and history.** Open **System status** for HQ reachability,
   online Leader counts and running/bound channel counts. **Needs attention**
   groups offline Leaders, stale reports and enabled channels needing action,
   with one reason per object and links to Leader details or that channel's setup.
   The Leaders table shows CPU, memory, home-filesystem capacity and sample time
   (a phone's rows, the percentages in use); a Leader's name opens the full
   report, including load and uptime. Channel cards
   show receiver/binding state; **Diagnostic details** expands configuration and
   credential-check information. Unconfigured or deliberately disabled channels
   are grouped in a collapsed section. Saved credentials and a started receiver
   do not verify phone delivery or card actions.

   Select a machine and **Last hour**, **Last 24 hours** (the default), or
   **Last 7 days** for CPU, memory and disk usage trends. Sampling runs every
   minute while HQ is up, even when no page is open. History is retained
   in the existing `hub.db` for 7 days; no extra file, credential, configuration
   key or environment variable is needed. Old rows are pruned at startup and
   hourly. The longer views group samples into 5 and 30 minutes, with mean
   and peak values. Hover, tap or use the slider to inspect readings.
   Resource history follows the current status sections. In each chart the solid
   line is the mean and the dashed line the peak.
   Missing samples remain gaps; unsupported readings are unavailable, not zero.
   CPU needs two readings; history omits CPU averaged across a gap over
   90 seconds. Deleting a Leader deletes its history, including before reusing
   its name. Leader clocks do not determine historical order: HQ's receipt
   times do.

   The page refreshes once a minute and supports manual refresh. The overview
   reads HQ's cached reports; **Details → Refresh** asks a Leader directly.
   A manual refresh does not add an extra historical sample. Leaving System
   status or signing out stops its page polling; background sampling continues.
   On failure, retained data shows its original time. Refreshes preserve expanded
   diagnostics, the selected machine/time range and keyboard focus.

   An Admin's **System status** shows HQ's own host resources, version,
   runtime, process memory, uptime, resource history and account/Leader counts.
   It does not expose another User's Leader reports or channel settings. A
   normal User sees only HQ's version and reachability, alongside their own
   Leaders and channels.

6. **IM for that User.** Prefer the page: sign in as the User and open
   **Message channels**. A new User also sees a phone-access setup link.

   Each channel tab has a status light. Green means configured, enabled, receiver
   started, no reported error and a recognized user; all other states are red,
   including waiting for phone binding. Hover or use a screen reader for the
   specific state. Select a tab to see its **Connection status** card first,
   above QR setup and credential instructions. Opening the page, **Refresh**,
   saved changes, reconnects and QR results update the lights; there is no new
   automatic status polling. These are HQ's reported receiver and binding
   states; phone delivery and card callbacks still need the checks below.

   **Feishu by QR code.** Choose **Feishu → Create a bot with QR code**.
   Scan with Feishu or open the official authorization page from the link. On
   that page, create the dedicated Boss Agent bot and confirm its requested
   permissions. No App ID, App Secret, server shell or Leader configuration needs
   to be copied into this flow. The scanning Boss creates the app by
   confirming on the official page; HQ never creates it without that step.

   The QR requests the same three tenant permissions as §4 step 2, the event
   `im.message.receive_v1` and callback `card.action.trigger`. It asks for no
   user-identity API scopes. The platform's confirmation page controls the
   actual permissions and app setup: its custom subscription/permission
   presets are subject to Feishu's staged availability, as documented in the
   [official registration contract](https://github.com/larksuite/node-sdk/blob/b188be60134d409b61259546bcf69c731d2b0b7c/scene/registration/types.ts).
   Enterprise approval policy still applies. If those presets are unavailable,
   finish the platform configuration from §4 step 6 using **Use an existing app**
   below.

   After confirmation, HQ privately saves the returned credentials,
   pins the scanning user's identity and starts only that channel. No service
   restart is needed. If identity verification cannot yet pass, HQ keeps
   the new credentials in a disabled channel: complete the platform approval
   or fix connectivity, then choose **Reconnect** rather than creating another
   app. A saved or started receiver still requires the phone checks: send
   `/status`, confirm a real card tap in HQ's `card tap received` log and
   complete the applicable gates in §4. Never report scan success alone as
   an accepted installation.

   The page shows preparation, waiting, saving, refusal, expiry and failure.
   **Cancel scan setup** retires the local attempt; **Get a new QR code** retries.
   Refreshing the page recovers the current attempt for the signed-in User.
   The QR and device code are temporary in-memory state, not files under
   `~/.boss`; restarting HQ ends an unfinished attempt. QR images are
   drawn locally rather than sent to an image service. A code expires within
   10 minutes, each registration HTTP request has a 15-second timeout, and
   cancellation or HQ shutdown aborts outstanding requests. Only a new,
   unconfigured channel can use this create flow; existing channels keep the
   form below. Telegram and DingTalk use that form too.

   **Existing app or another platform:**

   - Choose **Feishu**, **Telegram** or **DingTalk**. The page lists the required
     bot/app preparation and links to the platform's setup console. Only the
     Boss creates the bot or app. For Feishu, use the batch permission import
     in §4 step 2 on this User's app before completing the subscriptions and
     publication below.
   - Enter the required identifiers and secret/token in the form. The secret
     stays out of chat and shell history. **Test credentials** checks the
     platform's bot/app identity without saving or starting a receiver.
   - **Save and apply** checks an enabled channel, saves its settings in the
     existing `hub.json` and its secret in a generated mode-`0600` file under
     `channel-secrets/` beside that config, then starts just that channel.
     The directory is mode `0700`. No service or Leader restart is needed.
     Each User has their own entries and files; the Admin manages no channel.
     Secrets are never returned by the API or filled back into the page.
     Leave a saved secret blank to retain it.
   - The **Enable** switch, saved with the form, stops or starts only that
     channel. Disabled settings survive an HQ restart. **Reconnect** starts
     a fresh bootstrap window when app preparation took over 15 minutes.
     **Remove channel** stops it, removes its entry and web-managed credential,
     and clears its recipient/card state. It never deletes a user-managed
     credential file. Changing bot/app identity likewise clears the old state.
   - Follow the page's remaining platform steps. For Feishu, start the receiver
     before saving the event and card-callback long-connection subscriptions,
     then publish the app. Valid credentials or **Receiver started** alone are
     not evidence of publication, message delivery or working card buttons.
   - Send `/start` and `/status` from the phone, refresh the channel page, and
     **Pin this user** once the recognized identity is yours. It saves the pin
     and reconnects only that channel. The optional settings also accept an
     already-known identity and a qualified default Project (`node/project`).
     Complete the real phone, card and agent checks below.

   **Help**, last in the navigation, is the Boss's guide to daily use from
   the chat app: starting tasks, answering cards, following and stopping work,
   continuing a task, the commands, and what differs on each channel. Its text is
   on the page after a browser refresh. The per-channel notes come from HQ
   process, so they appear once HQ runs a build that has them.

   A rejected credential check leaves the running receiver and saved settings
   intact. A channel that cannot start is shown as needing attention without
   taking down HQ or another channel. Duplicate credentials are refused
   across Users, including disabled entries. If a channel entry is edited outside
   the page, safely restart HQ before using the page again; the page refuses
   to overwrite changes it has not loaded. Unrelated HQ settings are preserved.
   Credential checks wait up to 15 seconds for platform identity. Feishu's SDK
   HTTP requests also have a 15-second default timeout, and SDK error objects
   are kept out of logs because they may contain authenticated request bodies.
   On HQ startup, enabled channels are checked in parallel while the page
   remains available; each channel reports that it is starting or needs attention.

   **Manual alternative.** Add a `connectors` entry in `hub.json`. Its `user` is an
   existing, enabled User account, never the Admin. The remaining settings are
   the same as a Leader's `connector` block in §7. For example:

   ```json
   {
     "connectors": [
       {
         "user": "alice",
         "kind": "feishu",
         "appId": "cli_example",
         "appSecretPath": "feishu.secret",
         "operatorOpenId": "ou_example",
         "defaultProject": "laptop/app"
       }
     ]
   }
   ```

   Merge this into the existing file, preserving its listen, TLS and other
   settings. Use the Boss's actual App ID and pinned identity; omit
   `defaultProject` to ask which Project every time. The credential file is on
   HQ, mode `0600`; a relative path resolves beside `hub.json`, and `~/`
   expands to the home of HQ's service user. Telegram uses `tokenPath` and
   `operatorId`; DingTalk uses `clientId`, `clientSecretPath` and
   `operatorStaffId`. Each User can have one entry per `kind`, with separate
   credentials for every entry. Reusing one bot or app for multiple entries is
   refused before any IM connection starts.

   When moving an existing bot, copy its pinned identity and save its credential
   privately on HQ. Safely restart every Leader that used it with the HQ
   binding in place **before** starting that bot on HQ. Otherwise two
   consumers split the platform's messages. Old Connector state in a Leader's
   database is not automatically copied; send `/start` to HQ's bot so it
   learns the chat when needed.

   Safely restart HQ after a manual edit. On Feishu, complete the Bot,
   message-event, card-callback and publication steps from §4 steps 2 and 6
   against HQ's running connection. Send `/start`, then `/whoami` when
   needed, and pin the identity in this `connectors` entry. Restart safely to
   apply it. The bot speaks HQ's `language`, and cannot see or steer
   another User's Leaders. Disabling the User stops event forwarding and command
   dispatch immediately.

   **What the bot sends.** **Notifications** (推送), under Management after
   **Message channels**, lists every kind of message the User's channels and
   Device push send unasked, with one switch each. Everything starts on, which
   is the behaviour before this view existed. A switch applies to the next
   message without a restart or reconnect, and is kept per User in `hub.db`.
   Approvals, questions and forms, and plans to confirm cannot be switched off.
   With **Intern output** off, each instruction's completion carries the final answer.
   A Leader's own channel, used without an HQ, always sends everything.

   **With the Secretary.** While the User's Secretary can run (§6: HQ runs
   Secretaries and the User has added a key of their own), an
   HQ-hosted Feishu chat is its window ([ADR-0032](./docs/adr/0032-the-assistant-runs-in-the-hub.md)):
   typed text goes to the Secretary, which answers there and makes Proposals
   with Start or Confirm and Dismiss, and `/confirm <proposal>` starts or confirms
   one by its number. A Proposal that shows or takes a secret, or restarts or
   removes a channel, offers only Dismiss there and is confirmed on the page
   ([ADR-0036](./docs/adr/0036-the-secretary-acts-through-its-accounts-api.md)).
   The chat starts no task of its own: `/new`, `/task`, `/continue`
   and `/settings` answer as unknown, and an older project picker starts
   nothing. Approvals, questions, forms, plans, `/stop` and `/kill` work as
   before. A User without a key of their own has the chat behave as described in step 7. Telegram
   and DingTalk are unchanged.

7. **Accept the fleet path.** `/projects` lists connected Leaders' Projects by
   folder and path, without the Leader. Send a plain message and choose from the
   picker, which then names the Project as `node/project`, or send
   `/new laptop/app <message>`; confirm that only `laptop` starts it.
   `/status` lists each Leader's report and
   marks offline state. Approvals and answers name their originating Leader;
   their text-command ids end in `~node`. Answer one controlled real request
   and check that the original agent continues. Also answer from the page and
   verify that the IM card retires without another decision.

   Check every agent in scope using §4's completion gates. After a safe
   **HQ-only** restart, a request still pending on its Leader appears on a fresh
   card, and the old buttons retire. A reconnect does not reannounce old tasks
   or duplicate a card already waiting. A Leader restart keeps its Desk and pending requests running. A Desk restart retires dead native requests and runs the recovery procedure below. Test an offline Leader: the bot refuses an action at once,
   does not replay it later, and the Leader starts no competing IM connection.
   `doctor` on a Leader verifies its HQ link, not delivery from HQ's bot.

   Check Activity on the page too: refresh it, then sign out while the Leader
   produces an ordinary event and sign back in. The recent events appear once.
   Safely restart only HQ and check again, including while a Leader is
   offline. Old events remain visible to their original User after a Leader name
   is removed and enrolled by another account.

## 6. Configure the Secretary

HQ runs each User's Secretary itself
([ADR-0032](./docs/adr/0032-the-assistant-runs-in-the-hub.md)): one conversation per
User in the page's Secretary view, on a DeepSeek model HQ calls directly. The
Secretary runs HQ for that User and never hands HQ's work to an intern; it answers a
requirement for work inside a Project with Proposals, and it never answers an
Approval, a question, a form or a plan. It reaches whatever that User's account
reaches on HQ ([ADR-0036](./docs/adr/0036-the-secretary-acts-through-its-accounts-api.md)):
it reads the Interns list as the page shows it, Leader logs, resource history, folders
and files, message channels, notifications, HQ's update and Activity. A change the
page makes in one tap — archiving or pinning a task, messaging or halting one, a Todo, a folder or
Project added, knowledge, a Terminal opened, a notification — it makes at once when the
Boss's own words ask for it, as that User, and keeps a Record of each change and its
result in the window
([ADR-0039](./docs/adr/0039-the-secretary-does-what-the-page-does-at-once.md)). A change
the page asks the Boss to confirm — letting an intern go, removals, a new badge, a
Leader's or HQ's update, closing a Terminal, a permission Mode — and any change the
Secretary suggests itself is a Proposal that runs through the page's own routes once
the Boss confirms it. A Proposal that shows or takes a secret, or restarts or removes a
channel, is confirmed on the page only. After a confirmation the Secretary reads what
it did and answers on its own. Asked to, it drafts the
answer to an Approval, a question, a form or a plan as a Proposal the Boss sends, and
it may put a permission Mode on a step or a task, never Bypass permissions or Full
Access ([ADR-0037](./docs/adr/0037-the-secretary-drafts-answers-and-modes.md)). The
Admin has a Secretary too, beside the accounts, for the accounts and HQ. It may propose
one command to check something on a Leader, which runs once when the Boss presses Run, and files
sent to it on the page go to the intern a Proposal is for
([ADR-0038](./docs/adr/0038-the-secretary-runs-commands-and-hands-on-files.md)); a
Leader runs commands unless its config says `commands: false`, and needs this build to
run one or to start a task with files. The code is
`packages/assistant/` (the model loop, its tools and persona) and HQ's
`assistant-*.ts`, `api-internal.ts`, `secret-paths.ts` and `fleet-view.ts`. It was
called the Assistant until 2026-12-01; the code, the `assistant` key in `hub.json`,
`hub.db` and the API keep that name.

Each account's Secretary runs on that account's own DeepSeek key
([ADR-0049](./docs/adr/0049-each-account-runs-its-secretary-on-its-own-key.md)), the
Admin's as well as each User's: its turns, its confirmed Proposals and its usage are
paid for by that key alone, and an account without one has no Secretary.

1. **The keys.** Each account adds its own key on the page: **Settings**, under
   Management (the Admin's **Settings** beside the accounts), group **Secretary**,
   **Key**: paste the key and press **Save**. HQ checks it with DeepSeek's balance
   endpoint, which costs nothing, before keeping it; a key DeepSeek refuses is not
   kept. Installing agents never handle a key: the Operator pastes it. HQ keeps each
   key as `assistant-keys/<account id>.key` beside `hub.db` (§7), mode `0600` in a
   `0700` folder, and nowhere else: never in `hub.db`, a log or an answer of the API,
   which shows the key's first and last characters only. It is read for every
   request, so **Replace** or **Remove** applies to the next request without a
   restart. The Secretary has no way to read or set a key; a key pasted into a
   message to it is masked like any token.

   The same group picks the model the account's Secretary runs on, from the models
   DeepSeek lists for that key (read when the key is saved and every 24 hours), and
   shows the key's balance and what the Secretary used today, this month and since
   this build: turns, input tokens and the cached part of them, output tokens, and a
   cost estimated from the prices DeepSeek publishes. HQ reads the Markdown copies of
   DeepSeek's price pages, in yuan and in dollars, when it starts and every 24 hours,
   and prices each request when it is made, at that hour's price; a public holiday
   is priced as a working day. A price page HQ cannot read keeps the last prices in
   use and logs a warning.

   What the Secretary reads to answer — task history, agent replies, service logs,
   file contents, channel status and Activity included — is sent to DeepSeek. It
   never reads key, token or credential files, nor the folders that keep them
   (`~/.ssh`, `~/.boss`, `.env` files and the like), and anything shaped like a
   token, key or password, in what it reads and in what the Operator sends it, is
   masked before DeepSeek or `hub.db` sees it; the masking is a heuristic, so a
   secret in an unknown shape can pass.

2. **The config.** None is needed: `assistant` in `hub.json` (§7) defaults to
   `deepseek-flash`, the model an account runs on until it picks another, at
   DeepSeek's Anthropic-compatible address. `"assistant": false` turns every
   Secretary off and hides the Settings group.

3. **HQ.** Apply the build that has it (§8). Before it, HQ's Secretaries shared one
   key, `~/.boss/deepseek.key` (`assistant.keyPath`). The first time this build
   starts, an HQ with exactly one User gives that key to the User, once; the
   Admin's Secretary needs a key of its own. With more Users, or none, nobody gets
   it, and each account adds its own. The old file is left where it was, no longer
   read, so an older build put back still runs on it; delete it once it is no
   longer wanted. An account without a key shows the Secretary view as needing one,
   with a **Settings** button, and its chat channel behaves as it does without the
   Secretary.

   **Check:** open **Settings**: the group **Secretary** shows the key as
   `sk-…` and its last four characters, its balance, the model, and a usage table
   with a cost and the date of the prices. Paste a wrong key under **Replace**:
   「DeepSeek 拒绝了这个密钥。」 appears and the old key stays. Then, on the page,
   open Secretary and ask 「现在哪些任务在等我？」: the
   reply names what is awaiting the Boss's call. This spends a few model tokens. Then ask for
   something to be done in a Project: a Proposal appears with its steps, and no task
   starts. Dismiss it: still none starts. Start another: a Todo with its steps
   appears under Todos, and each step's task appears on its Leader. Then ask it to
   add an existing folder on a Leader as a Project: a Proposal of changes appears
   and Project management is unchanged; Confirm it: the Project appears there, and
   the Secretary reports it in a line without being asked. On a Leader updated to
   this build, ask how full its disk is: a Proposal shows the exact command, and Run
   prints its output on the card.

4. **Debugging a turn.** Each Operator message the Secretary has taken up shows its
   turn's debug ID underneath, such as `u_SdQYGQTiKHRk`, with a copy button.
   Messages answered together share one. On HQ's machine:

   ```bash
   boss hq secretary-log u_SdQYGQTiKHRk   # that turn in full
   boss hq secretary-log -n 50            # the newest turns, and messages not yet answered
   boss hq secretary-log <id> --json      # the same rows, unformatted
   ```

   A turn prints the Boss's words and the events it answered (a turn a confirmed
   Proposal started has no words, only that event), its context block,
   every model reply with its thinking, text and tool calls, every tool result, the
   Proposals it opened and what became of them, and HQ's log lines that name the
   turn. Beside them stand the model and HQ build it ran on, and each request's
   round, duration, stop reason, token usage and how much history it carried, and
   each tool call's duration and outcome (`done`, `failed`, `timeout` or
   `stopped`). All of it is kept in `hub.db` with the window itself, so it lasts as
   long as the window's entries (the newest 5,000 per User); turns from before this
   build have the words without the times and usage. HQ's own log names each turn
   too: `boss service-logs --level debug --grep <id>` finds its start, end and failures.
   The command reads `hub.json`, the database and the log files directly, so it
   needs no sign-in and works with HQ stopped.

   **Check:** once the Secretary has answered a message, copy the ID under it and
   run `boss hq secretary-log <id>`: it prints that message, each round with its
   duration and tokens, and the outcome `answered`.

## 7. Reference

### Environment variables

| Variable | Read by | Meaning |
|---|---|---|
| `BOSS_HOME` | everything | The directory for Boss Agent's state. Default `~/.boss`. |
| `BOSS_CONFIG` | the Daemon, the CLI | The Leader's config file. Default `$BOSS_HOME/config.json`. |
| `BOSS_HUB_CONFIG` | HQ, the CLI | HQ's config file. Default `$BOSS_HOME/hub.json`. |
| `BOSS_SOCKET` | the hook | The Daemon's socket. Default `$BOSS_HOME/daemon.sock`. |
| `BOSS_PTY_SESSION` | owned Claude terminals and the hook | Internal ID of the owned intern. Only hooks reporting this exact ID use the owned terminal's connection. |
| `BOSS_PTY_SOCKET` | owned Claude terminals and the hook | Internal private `hook.sock`, under the `pty/` directory beside the Daemon's socket. Set together with `BOSS_PTY_SESSION`; do not set it in a login shell. |
| `BOSS_HELPER` | the hook | Set internally on Boss Agent's own helper processes, such as the title helpers. A hook that sees it reports nothing and hands any request back, so a helper never becomes an intern. Never set it yourself. |
| `BOSS_SHELL_PATH_PROBE` | the Boss's login shell profile | `1` while a Leader reads the login shell's `PATH` to find agents the Boss installed ([Agents on a Leader](#agents-on-a-leader)). A profile that prints or waits can skip that when it is set. |
| `BOSS_TELEGRAM_TOKEN` | the Telegram Connector | The bot token, when `connector.tokenPath` is unset. |
| `BOSS_FEISHU_APP_SECRET` | the Feishu Connector | The app secret, when `connector.appSecretPath` is unset. |
| `BOSS_DINGTALK_CLIENT_SECRET` | the DingTalk Connector | The client secret, when `connector.clientSecretPath` is unset. |
| `BOSS_HUB_TOKEN` | the Leader's HQ link | The badge, when `hub.tokenPath` is unset. |
| `BOSS_SETUP_LANGUAGE` | the installer's scripts | The language they speak, as a tag such as `zh-CN`. Default: the locale's. HQ's install command sets it to the page's. |
| `BOSS_KEEP_TMP` | `scripts/test.mjs` | `1` keeps the run's scratch directory. |
| `BOSS_SMOKE` | the Claude smoke suite | `1` runs it. |
| `BOSS_SMOKE_BIN` | the Claude smoke suite | The `claude` to drive. |
| `BOSS_SMOKE_CODEX` | the Codex smoke suite | `1` runs it. |
| `BOSS_SMOKE_CODEX_BIN` | the Codex smoke suite | The `codex` to drive. |
| `BOSS_SMOKE_DEBUG` | both smoke suites | Set it to log at `debug`. |
| `BOSS_MCP_LOG` | the MCP fixture in `packages/cli/src/eliciting-mcp.ts` | Where it records what a form returned. The smoke suite sets it. |
| `BOSS_TTY` | the TTY suite | `1` runs it. |
| `BOSS_TTY_PARK` | the TTY suite | `1` adds the park case, about 11 minutes. |
| `BOSS_TTY_PARK_CEILING_S` | the TTY suite | Seconds to wait in the park case. Default 700. |
| `BOSS_TTY_BIN` | the TTY suite | The `claude` to drive. |
| `BOSS_TTY_TMUX` | the TTY suite | The `tmux` to use. |
| `BOSS_TTY_DEBUG` | the TTY suite | Set it to log at `debug`. |
| `BOSS_PARK` | the park suite | `1` runs it. |
| `BOSS_PARK_FLOOR_S` | the park suite | How long the hook must survive to pass. Default 900. |
| `BOSS_PARK_CEILING_S` | the park suite | When to stop waiting. Default the floor plus 120. |
| `BOSS_PARK_BIN` | the park suite | The `claude` to drive. |
| `BOSS_PARK_DEBUG` | the park suite | Set it to log at `debug`. |

Others that matter: `CLAUDE_CONFIG_DIR` and `CODEX_HOME` move the agents' own
configuration, and `scripts/test.mjs` sets `TMPDIR` and `TMUX_TMPDIR` for the
tests.

### Files under `~/.boss`

| File | What it is |
|---|---|
| `config.json` | The Leader's config. |
| `daemon.sock` | The Daemon's socket. The hook connects to it. |
| `boss.db` | The EventLog, in SQLite. It is the source of truth for interns, completion markers and Approvals. |
| `boss.db.before-runtime` | A copy of `boss.db`, mode `0600`, taken once when the Leader first adopts the independent Desk. Delete it after that migration has been accepted. |
| `hook-audit.log`, `hook-audit.log.1` | The hook's own log, rotated at 1 MiB. |
| `telegram.token`, `feishu.secret`, `dingtalk.secret` | The IM credential, mode `0600`. |
| `hub-node.token` | The Leader's badge for its HQ, mode `0600`. |
| `hub-password` | The password `boss service-logs --hq` signs in with, mode `0600`. See [Service logs](#service-logs). |
| `deepseek.key` | The DeepSeek API key HQ's Secretaries shared before each account had its own, mode `0600`. Read once, the first time a build with keys of their own starts, to give it to an HQ's only User; then no longer read. See [Configure the Secretary](#6-configure-the-secretary). |
| `hub.json` | HQ's config. |
| `attachments/` | Files attached to messages on HQ's page ([Message attachments](#message-attachments)): a mode-`0700` directory with one mode-`0700` folder per file, named by its id, holding the file under the name it was sent with. Each is removed 7 days after it arrived. A custom `socketPath` keeps the directory beside the socket. |
| `channel-secrets/` | Web-managed IM credentials beside `hub.json`: a mode-`0700` directory of generated `<user-id>-<kind>-<random>.secret` files, each mode `0600`. A custom HQ config keeps this directory beside itself. |
| `hub.db` | HQ's accounts, Leaders and sign-ins, what each Leader last reported about itself and its Projects, each User's persistent Connector state, each User's Todos with their steps, the interns each User pinned, each User's Secretary window and Proposals, each User's Project profiles, the notification categories each User switched off, whether each User's Leaders follow HQ's updates, and which files each User sent their Secretary. |
| `assistant-keys/` | On HQ, beside `hub.db`: each account's own DeepSeek key for its Secretary ([ADR-0049](./docs/adr/0049-each-account-runs-its-secretary-on-its-own-key.md)), a mode-`0700` directory of `<account id>.key` files, each mode `0600`, written from the page's Settings and read for every request. `.shared-key-moved` records that `deepseek.key` was dealt with, so it is never moved again. |
| `assistant-files/` | On HQ: files the Boss sent their Secretary on the page ([ADR-0038](./docs/adr/0038-the-secretary-runs-commands-and-hands-on-files.md)), one mode-`0700` folder per file, named by its id, holding the file under the name it was sent with, mode `0600`. Each is removed 7 days after it arrived; a User keeps at most 200 MB. A Proposal hands a file to the Leader of the intern it is for when it starts or is sent. |
| `logs/` | The services' own logs, a mode-`0700` directory of mode-`0600` files: `node`, `runtime` and `hub`, each with `.info.log` and `.debug.log` and one rotated `.1` generation, at most 1 MiB per file. Read them with `boss service-logs` ([Service logs](#service-logs)). A Leader keeps the directory in its `home`; an HQ keeps it beside its `databasePath`. |
| `terminal-<socket-hash>/` | The terminal host's private directory, mode `0700`, beside `daemon.sock`: its tmux socket and config, the persistent Claude terminals' records, and `terminfo/`, where the Leader compiles the `xterm-boss` terminal type that Terminals are drawn with. See [Optional persistent Claude terminals](#optional-persistent-claude-terminals-linux) and [Terminals on HQ's page](#terminals-on-hqs-page-linux). |
| `android/` | On HQ, beside its `databasePath`: the release of the Android app HQ offers its phones, `boss-0.<n>.apk`, and `android.json`, which describes it; a mode-`0700` directory of mode-`0600` files, holding only the current release ([ADR-0048](./docs/adr/0048-the-android-app-updates-itself-from-hq.md)). |
| `runtime-<socket-hash>/` | The Desk's releases, a mode-`0700` directory beside `daemon.sock`: `releases/`, `current` and `pending.json`. The Desk deletes old releases itself. See [Independent Desk and restart recovery](#independent-desk-and-restart-recovery). |
| `updates/` | Update jobs, a mode-`0700` directory of mode-`0600` files. A Leader keeps its latest remote update in `updates/<config-hash>/` under its home; an HQ keeps its own in `updates/hub/` beside its `databasePath`. See [Update HQ from its page](#update-hq-from-its-page). |
| `backup/<time>/` | What the page's install line replaced on a computer that had Boss Agent already: `config.json`, `hub-node.token` and any service unit that could not start the new program ([§4](#add-an-ubuntudebian-leader-from-the-page)). Mode `0700`. Nothing reads or deletes it. |
| `daemon.log`, `hub.log` | The service manager's stderr capture on macOS. On Linux, use `journalctl --user -u boss-leader` and `journalctl --user -u boss-hq`. |

### `~/.boss/config.json`

Read by `packages/daemon/src/config.ts`. Relative paths resolve against the
directory the file is in.

<!-- keys: packages/daemon/src/config.ts validateConfig -->
| Key | Default | Meaning |
|---|---|---|
| `home` | `$BOSS_HOME` | Where Boss Agent keeps its state. |
| `socketPath` | `<home>/daemon.sock` | The Daemon's socket. |
| `databasePath` | `<home>/boss.db` | The EventLog. |
| `auditLogPath` | `<home>/hook-audit.log` | The hook's own log. |
| `maxWarmSessions` | `3` | How many idle agents stay resident. It does not limit how many tasks run at once. |
| `idleTimeoutMs` | `1800000` | How long an idle resident agent is kept before it is evicted. |
| `reminderScheduleMs` | `[3600000, 21600000, 86400000]` | The ages at which a still-parked Approval is sent again. |
| `approvalHardCapMs` | `null` | Deny an Approval older than this. `null` waits forever. |
| `logLevel` | `"info"` | `debug`, `info`, `warn` or `error`: the least severe level written to the service manager's journal. The files in `logs/` record every level whatever this says. |
| `language` | `null` | The language the bot speaks: a tag with a catalog in `packages/i18n/locales/`, such as `"zh-CN"`. `null` is English. |
| `agent.kind` | `"auto"` | The agent a Project gets unless it names one: `claude`, `codex`, or `auto` for the first of them the Leader can run, Claude Code before Codex. The Agents page on HQ sets it. |
| `agent.bin` | `null` | That agent's executable, from before each agent had its own `bin`. `null`, or an agent's bare name, finds one. A Leader moves one it finds by itself anyway out once ([Agents on a Leader](#agents-on-a-leader)). |
| `agent.model` | `null` | Its model. `null` leaves the choice to the agent. |
| `agent.titleTasks` | `true` | Ask the agent's own titler to name a task Boss Agent started that its agent has not named: one small model request per untitled task ([ADR-0021](./docs/adr/0021-tasks-are-titled-by-their-agents-own-titler.md)). `false` makes none. Terminal interns are never affected. |
| `agent.claude.bin`, `agent.codex.bin` | `null` | The executable the Boss set for that agent, its Command on the Agents page. `null` finds one: the Boss's own install, then Boss Agent's copy. |
| `agent.claude.model`, `agent.codex.model` | `null` | That agent's default model. |
| `agent.claude.enabled`, `agent.codex.enabled` | `true` | Whether it is offered for new tasks. `false` keeps its running tasks and hooks. |
| `agent.claude.env`, `agent.codex.env` | `{}` | Variables the agent runs with, such as a gateway's address and token: every agent Boss Agent starts gets them, the Claude wrapper's too. Set on the Agents page, where values are never shown again; HQ passes them through and keeps none. Keep this file at mode `0600`. |
| `agent.ask`, `projects[].ask` | none | Ignored ([ADR-0011](./docs/adr/0011-boss-agent-makes-no-decisions.md)), and `start` and `doctor` say so. Permission rules go in the agent's own settings. |
| `projects` | required | An array of registered Projects. `[]` is valid, including after deleting the last registration; existing interns retain their saved directories and configuration. |
| `projects[].name` | required | Unique on this Leader; the identifier used by `/new` and Project defaults. Display names use the working directory's last component. |
| `projects[].cwd` | required | The directory the Project's tasks run in. |
| `projects[].model` | `null` | Overrides the agent's model for this Project. |
| `projects[].description` | `null` | Shown beside the Project in `/projects`. |
| `projects[].agent` | `null` | `claude` or `codex`. `null` means `agent.kind`. |
| `projects[].repository` | `null` | The Repository this Project is, so HQ groups it with the same work on other Leaders ([ADR-0014](./docs/adr/0014-a-repository-groups-projects-across-nodes.md)). `null` reads the git remote of `cwd`: `origin`, or the only remote. Set it for a fork that should count as its upstream, or a directory that is not a git checkout. A remote URL is normalised to `host/path`; any other text is taken as written. |
| `connector.kind` | none | The local IM platform: `telegram`, `feishu` or `dingtalk`. The rest of `connector` is in that platform's table below. Required only when `hub` is unset; inactive while bound to an HQ. |
| `hub` | `null` | How this Leader reaches its exclusive upstream. All IM runs on HQ while this is set, without local fallback. See [below](#the-hub-section-of-configjson). |
| `shells` | `true` | Whether HQ may open Terminals on this Leader from its page ([ADR-0024](./docs/adr/0024-shells-on-the-hub-page.md)). `false` refuses every Terminal request and the page says why; Terminals already open keep running until closed. Read when the Leader starts. |
| `commands` | `true` | Whether a Proposal the Boss confirmed may run one command on this Leader ([ADR-0038](./docs/adr/0038-the-secretary-runs-commands-and-hands-on-files.md)): through the account's login shell, in a folder, with nothing on its input, no terminal and a two-minute limit, once. `false` refuses every run and the Proposal says why. Read when the Leader starts. |

### `connector` for Telegram

Read by `packages/connector-telegram/src/config.ts`. The token comes from
`tokenPath`, then `BOSS_TELEGRAM_TOKEN`, then
`token`.

<!-- keys: packages/connector-telegram/src/config.ts -->
| Key | Default | Meaning |
|---|---|---|
| `tokenPath` | none | The file holding the bot token, mode `0600`. |
| `token` | none | The token, inline. This works but logs a warning: use `tokenPath`. |
| `operatorId` | `null` | The Boss's numeric Telegram id, which `/start` prints. Pin it. |
| `chatId` | learned | The chat to post in. Learned from `/start` when unset. |
| `defaultProject` | `null` | Where a plain message starts a task. Unset, the bot asks every time. |
| `streamDrafts` | `true` | Stream a task's prose as a live draft with a Stop button. Works in private chats only, and on HQ only once the User switches **Progress** on for their channels ([ADR-0052](./docs/adr/0052-what-an-intern-says-on-its-way-is-not-its-result.md)). |
| `buttonStyles` | `false` | Coloured buttons. Needs Bot API 10.3. |
| `nodeName` | the hostname | Shown on messages, so several Leaders' bots can be told apart. |
| `bootstrapWindowMs` | `900000` | How long after start-up an unpinned bot can be claimed. |
| `documentThresholdChars` | `8000` | Output longer than this is sent as a file. |
| `minSendIntervalMs` | `1100` | The shortest gap between two sends. |
| `pollTimeoutSeconds` | `45` | The long-poll timeout for updates. |
| `apiBaseUrl` | Telegram's | The URL of a Bot API server of your own. |

### `connector` for Feishu or Lark

Read by `packages/connector-feishu/src/config.ts`. The secret comes from
`appSecretPath`, then `BOSS_FEISHU_APP_SECRET`,
then `appSecret`.

<!-- keys: packages/connector-feishu/src/config.ts -->
| Key | Default | Meaning |
|---|---|---|
| `appId` | required | The self-built app's id, `cli_…`. |
| `appSecretPath` | none | The file holding the app secret, mode `0600`. |
| `appSecret` | none | The secret, inline. This works but logs a warning. |
| `domain` | `"feishu"` | `"lark"` for open.larksuite.com. |
| `operatorOpenId` | `null` | The Boss's `open_id`, `ou_…`, which `/whoami` prints. Pin it. |
| `defaultProject` | `null` | As for Telegram. |
| `nodeName` | the hostname | As for Telegram. |
| `bootstrapWindowMs` | `900000` | As for Telegram. |
| `documentThresholdChars` | `8000` | As for Telegram. |
| `minSendIntervalMs` | `250` | The shortest gap between two sends. |
| `apiBaseUrl` | the domain's | Another API server. |

### `connector` for DingTalk

Read by `packages/connector-dingtalk/src/config.ts`. The secret comes from
`clientSecretPath`, then `BOSS_DINGTALK_CLIENT_SECRET`, then `clientSecret`.

<!-- keys: packages/connector-dingtalk/src/config.ts -->
| Key | Default | Meaning |
|---|---|---|
| `clientId` (or `appKey`) | required | The app's AppKey. |
| `clientSecretPath` | none | The file holding the client secret, mode `0600`. |
| `clientSecret` | none | The secret, inline. This works but logs a warning. |
| `robotCode` | `clientId` | The robot's code, when it differs from the AppKey. |
| `operatorStaffId` | `null` | The Boss's staff id, which `/whoami` prints. Pin it. |
| `defaultProject` | `null` | As for Telegram. |
| `nodeName` | the hostname | As for Telegram. |
| `bootstrapWindowMs` | `900000` | As for Telegram. |
| `documentThresholdChars` | `8000` | As for Telegram. |
| `minSendIntervalMs` | `350` | The shortest gap between two sends. |
| `apiBaseUrl` | DingTalk's | Another API server. |

### The `hub` section of `config.json`

Read by `parseHubLinkConfig` in `packages/hub/src/config.ts`. The badge comes from
`tokenPath`, then `BOSS_HUB_TOKEN`.

<!-- keys: packages/hub/src/config.ts parseHubLinkConfig -->
| Key | Default | Meaning |
|---|---|---|
| `url` | required | HQ's address, such as `https://hub.example:7878`. `wss://` works too. Plain `http` or `ws` is accepted only to loopback, unless `allowInsecure` is set. |
| `tokenPath` | none | The file holding the badge, `bal_…`, mode `0600`. `boss init --hq` names `~/.boss/hub-node.token`. |
| `caPath` | `null` | A CA bundle, for an HQ with a private certificate. |
| `allowInsecure` | `false` | Allows plain text to a non-loopback HQ. Use it on private networks only. |

### `~/.boss/hub.json`

Read by `parseHubServerConfig` in `packages/hub/src/config.ts`.

<!-- keys: packages/hub/src/config.ts parseHubServerConfig parseListen -->
| Key | Default | Meaning |
|---|---|---|
| `listen`, `listen.host`, `listen.port` | `"127.0.0.1:7878"` | Either `"host:port"` or `{"host", "port"}`. |
| `tls.cert`, `tls.key` | `null` | Paths to a certificate and key, to serve https and wss directly. |
| `insecure` | `false` | Allows plain http on a non-loopback `listen`, behind a TLS proxy or on a private network. |
| `publicUrl` | Single configured HTTPS origin when omitted; otherwise `null` | Externally reachable origin for authenticated IM-to-Web file preview links. Explicit null disables inference from `allowedOrigins`. Remote HTTP requires `insecure`; paths and credentials are refused. |
| `allowedOrigins` | `[]` | Browser origins, besides HQ's own, that may open the stream, such as the name a reverse proxy serves it under. |
| `language` | `null` | The language of HQ's bots and push notifications, and of the page when the browser asks for none HQ has. |
| `logLevel` | `"info"` | `debug`, `info`, `warn` or `error`: the least severe level written to the service manager's journal. The files in `logs/` record every level whatever this says. |
| `databasePath` | `<home>/hub.db` | HQ's database. Its `logs/` directory is kept beside it. |
| `eventBufferSize` | `1000` | How many numbered feed frames HQ saves on disk across all Users, from 10 to 100000. They restore recent Activity on opening, refreshing or signing in, and bridge reconnects. Older frames are removed; live drafts are excluded. |
| `connectors`, `connectors[].user`, `connectors[].kind` | `[]` | IM Connectors hosted on HQ, one per User and kind. `user` names an existing enabled User, not an Admin. `kind` and the remaining entry fields use the same platform settings as the Leader Connector tables above, with credential paths relative to `hub.json`. The bot sees only that User's Leaders. Duplicate bot/app credentials are refused. |
| `connectors[].enabled` | `true` | Whether to run this entry. The web page saves this switch and applies it immediately; a manual file edit needs a safe HQ restart. Disabled entries retain their credentials and state. |
| `assistant` | `{}` | The Secretary (ADR-0032). `false` turns every account's off; otherwise each account's runs once it has added its own key in Settings (ADR-0049). |
| `assistant.keyPath` | `<home>/deepseek.key` | The file, relative to `hub.json`, holding the key HQ's Secretaries shared before each account had its own. Read once, to give it to an HQ's only User (§6); each account's key is then its own, set in Settings. |
| `assistant.model` | `"deepseek-flash"` | The model an account's Secretary runs on until the account picks another in Settings, from the models DeepSeek lists for its key; `deepseek-v4-pro` is the other DeepSeek offers. |
| `assistant.baseUrl` | `"https://api.deepseek.com/anthropic"` | Where the Anthropic-compatible Messages API is served. A local stand-in for tests may use plain `http`. Only at DeepSeek's own address does HQ check keys, list models, read balances and price usage. |

## 8. A deployment running from this checkout

### Apply local HQ changes

To apply saved local edits, run as the service owner from the checkout named in
the installed HQ's startup command:

```bash
pnpm run restart:hq
```

This builds the current checkout, then restarts only the installed HQ. Multiple
uncommitted changes, untracked files and a feature branch are allowed. It leaves
the branch and local edits in place and does not fetch `main`. A failed build
stops before requesting a restart. The command does not run the full test suite;
use §2 when validating a change. Install locked dependencies first if they
changed (§2).

The shortcut reuses the installed service definition and does not check that its
startup path matches the current directory. Check the service's executable path
as described under Applying changes below. A build in another worktree does not
deploy that worktree's code to the installed HQ.

Run after saving the edits you want to apply. Changes made during or after the
build may need another run. The running HQ serves web files from its checkout
immediately, so a change that also needs new server routes is not fully applied
until the restart completes. Check `/api/v1/health` and the page's scripts after
the restart. Open pages, the Android app's too, load the new files by themselves the
next time they come into view, and offer **Reload for the new version** while in use.

If the code is already built, `pnpm run restart hq` is the faster process-only
restart. It also allows uncommitted changes and does not check Leader Approvals.
Confirm it is safe to interrupt HQ before running either command.

### Update from main

Run one command as the service owner, without `sudo`:

```bash
./scripts/update.mjs
# Or:
pnpm update:services
```

`scripts/update.mjs` starts without a prior build and resolves the checkout from
its own location. `./scripts/update.mjs --help` explains its scope. It updates
this user's local Leader and HQ services; run it separately on each host in a
fleet. It finds installed Linux user units, or already loaded macOS GUI agents,
and checks that their startup command names this checkout's CLI. A missing Leader
or HQ is skipped; no matching services or an installed service using a different
checkout stops the update.

Save or commit all local work first, including untracked files. From a clean
named branch, the script fetches the current `main` from `origin`, switches to
local `main` and fast-forwards it to that exact commit. It creates tracking
`main` if necessary and retains the previous branch. Local `main` commits absent
from the fetched history must be resolved before updating.
For local HQ edits in the deployment's checkout, use `pnpm run restart:hq`
above to apply the code without switching branches or requiring a clean working
tree.

It runs `pnpm install --frozen-lockfile --prod=false`, then `pnpm build`, with
the Node the services run first on `PATH`, read from their startup commands.
pnpm and the install scripts of native modules (better-sqlite3, node-pty) run on
that Node, so a module the update fetches or compiles loads in the services at
their restart, whichever Node started the updater. The log names it:
`Installing and building with /usr/bin/node.` Services that run different Nodes
keep the `PATH` they had. It does not rerun the seam check or the tests: CI runs
both for every pull request and every push to `main`. The worker itself runs its
original version, so the build's `PATH` changes from the update after the one
that brings this; the new checkout's lifecycle hooks prepare dependencies and
local integration on the first update to this version. A Leader's existing
build is checked for pending Approvals before the fetch, when present; its newly
built CLI checks again before any service restarts. Match the shell's
`BOSS_HOME` and `BOSS_CONFIG` to the installed Leader as in the restart section
below. A pending request, a failed install or a failed build stops the restart.
Existing service definitions, autostart settings and credentials are reused. The updater stages the freshly built Desk with `boss desk stage` before restarting the Leader.
The restarted Leader installs or starts the `boss-terminal` host when its
Terminals need it, as described under [Terminals on HQ's page](#terminals-on-hqs-page-linux),
so the update that first brings this build brings the host too. It brings the
memory settings under [Independent Desk and restart recovery](#independent-desk-and-restart-recovery)
the same way.
An idle Desk switches to a new release within two seconds of staging, by
exiting for its service manager to start it again. In between, `boss status`
finds no Daemon and exits 1; that is the switch, not a failure.
`boss desk stage` returns only when the switch is over: it waits up to 10 seconds for the
Desk to take the release, then up to 30 seconds for it to listen again on
that release, and prints `The Desk switched to the staged release.` If the
Desk does not come back, the command exits 1, the Leader is not restarted
and the updater fails; read `journalctl --user -u boss-desk`. An
instruction at work or awaiting your call, an unanswered request, or background work
that cannot be handed over keeps the old release. Staging says so after those 10 seconds, and the restarted
Leader runs with it meanwhile. Until the switch the Leader offers HQ only
that Desk's features. Where the page or a Connector would ask for a Leader
update to use a newer one, it says instead that the Leader's update is pending
until its tasks finish, and the Leader's server view shows the Desk's build
with `Update pending until tasks finish`. Under it the Desk names, from its
report, each intern holding the release and why: `Waiting for you` (an
Approval, a question, a plan or a recovery to confirm), `Working`, `Queued`,
`Background unconfirmed` (its agent has not confirmed what runs in the
background), or `Background tasks` (a switch that cannot carry them, such as
an incompatible release). The Leaders list says `Desk update pending` instead
of `Already matches HQ`, and the Secretary reads the same. It may finish and
switch at any time after that, so the updater's own check before the restart
still waits up to 30 seconds for a Desk that is away.

**Updating with a resident background task.** With two compatible pinned
releases, a managed intern standing by can keep its background service running
while the Desk switches. Use the usual independent Leader update or local
updater. The Desk takes over the same live agent and hook listener inside the
existing service process. Open TCP connections and the native conversation stay
in place; after reconnection, the next message to that same intern is handled by
the new Desk. The running agent binary is never replaced. A Claude agent started
by a Desk that can hand it over is taken over by the new release's code at the
switch, or as soon as nothing is in flight for it; otherwise its existing adapter
keeps running it, and until that agent's process ends the intern's Properties
show `Desk build` with the older build and `old`. Until a whole instruction has
gone through the new code, the new code never ends that agent by itself: an
instruction it cannot confirm ends with `The intern did not confirm this step
after its Desk moved to new code`, and the agent, its background work and the
conversation stay. Check the Desk's build in the Leader's server view, not just
the Boss Agent service's.

The handoff waits for foreground work, queues, approvals and plan confirmations.
It requires a confirmed background registry and compatible handoff and database
versions. Unsupported releases continue to wait for idle. Agents started by a Desk
from before takeovers keep their adapter until their process ends. The **first upgrade from a Desk without this capability** also
needs an idle window: don't force a restart to clear the pending indicator.
The switch deletes no release, because the process and its agents still use theirs.
After eight distinct target modules have been tried in one process, further live
switches wait for idle to bound memory use. A manual Desk restart or host reboot
still stops managed agents and their services.

A Leader installed before the independent Desk has only the `boss-leader` service.
On Linux the updater adopts the Desk for it during the same run, whether or
not its interns are working: it runs `boss service --install` with the
service's own interpreter and `--config`, reloads systemd, enables
`boss-desk` when `boss-leader` is enabled, and restarts. That restart is one
service-manager job, so it completes even when the updater was started by an
agent the old Leader owns. Tasks the old Leader was running stop there; the Desk
marks their interns standing by and each conversation continues from the Boss's next
message. Only pending Approvals stop it, as they do any restart of such a Leader.
The updater then waits up to 30 seconds for the pinned Desk to report ready,
retrying a status read that fails while the Desk is still starting,
and fails if it does not; read `journalctl --user -u boss-desk`. It converts
only a stock definition: `ExecStart` is `start` with at most `--config`, the
environment sets only `NODE_ENV` and `PATH`, and there is no environment file
or drop-in. Any other definition, and every macOS Leader, is refused before the
fetch; migrate it by hand as described under the independent Desk
below, then run the updater again.

`.tmp/update-services.lock/` prevents concurrent updates; its `pid` file names
the updater. HQ's own update from its page takes the same lock and writes
its job id beside the `pid`. Normal success, failure and handled interruption
remove the lock. After an unhandled kill, check that PID before removing a stale
lock.

Failures after the fast-forward can leave source, dependencies and build output
updated even though no restart was requested. The running HQ reads its web
assets from this checkout, so those may already have changed. Correct the error
and rerun when safe. Successful restart messages confirm the service manager's
state; perform the application readiness and deployment acceptance checks in
§4–5 separately.

### Update HQ from its page

Sign in to the page as the Admin, or as a User granted **Allow HQ updates**.
Choose **Update HQ** on the **HQ version** card: above the Admin's accounts,
or in the authorized User's **System status**. HQ fetches `origin/main` and
lists what it would add to the running build. Confirm to fast-forward this
checkout to exactly that commit, install
locked dependencies, build, and restart `boss-hq`. When this user's installed
`boss-leader` service runs from the same checkout, the same job also updates its
Desk and restarts the Leader. The confirmation lists the current builds of the Leader and its Desk
and, while your Leaders follow HQ's updates (below), the Leaders that will follow; the Admin's
confirmation says how many. The page loses its
connection for the few seconds the restart takes, reconnects by itself and
reloads once `/api/v1/health` reports the new commit. Users' open pages reconnect
as usual; where the page's files changed, they offer **Reload for the new version**,
and reload by themselves the next time they come into view. A User without update permission
is refused with `403 update_forbidden` on the update status, check and start routes.
Existing accounts also default to no update permission after upgrading.

Grants and revocations apply to the same sign-in token on its next request;
enter or refresh **System status** to pick up a grant without signing in again.
A refusal removes the page's update controls and pending confirmation and stops
update polling. A job already accepted by the updater continues after permission
is revoked. Multiple authorized Users share one HQ update job; a second start
is refused while one is starting or running. The job records who started it.

It needs what the local updater above needs, from HQ's service rather than
a shell:

- HQ runs as the installed `boss-hq` systemd user service (on macOS, the
  loaded `dev.boss.hq` agent) and is that service's main process. An HQ
  started in a terminal is refused. The service's `ExecStart` names this
  checkout's CLI; the checkout is clean and on a branch; local `main` has no
  commits missing from `origin/main`.
- The service fetches `origin` without a terminal: a credential helper with a
  stored token (such as `gh auth git-credential`) or a deploy key. Check in the
  checkout with
  `env -i HOME="$HOME" PATH=/usr/bin:/bin GIT_TERMINAL_PROMPT=0 git ls-remote origin main`.
- `pnpm` is in `~/.local/bin`, beside `node` or on HQ's `PATH`: the worker
  runs with the Leader service's `PATH` followed by HQ's own. HQ's
  integration runs with its own service's `PATH`; preparation adds a
  private pnpm there when that `PATH` has none (§1).

One commit is deployed: the target of a check made at most 15 minutes earlier,
which must still be on `origin/main`. Later commits wait for the next update. No
tests run, as with the local updater. The update is refused while a Leader update
has reported in the last minute, since that Leader downloads from HQ, and Leader
updates are refused while it runs.

The shared Leader must be running, bound to this HQ, and have an independent
pinned Desk. Its service's interpreter,
`--config`, `HOME`, `BOSS_HOME` and `BOSS_CONFIG` determine the Leader configuration;
HQ's own configuration is not substituted. Unreadable service settings,
Linux environment files, an unrecognised startup command, a stopped Leader or an
unverifiable binding refuse the update. A service in another checkout is not
included. There is no new configuration switch or additional update permission.

Interns at work, background work, pending approvals and plan confirmations do
not refuse the combined update, and new work is accepted while it runs. The job
stages the Desk as an independent Leader update does: an idle Desk switches at
once, one whose interns hold only confirmed background work switches live, and
otherwise the Desk keeps its release until they allow and the Leader shows
`Desk update pending`, naming them. The last look at the shared Leader before the
restart waits up to 30 seconds for a Desk that is away while it switches.

The job builds once, stages the Desk, then restarts both services. It uses one
fixed target commit throughout. It also offers an update when HQ is already
current but the local Leader is behind. **Already running the latest main**
requires HQ and the Leader to match; a Desk still on its old release is shown as
pending on the Leader instead. Independent Leaders are updated separately from
**Leaders**, as below; their target becomes HQ's new build.

Adopt this feature once with the local `pnpm update:services` procedure during an
idle window, so HQ, the Leader and its Desk all have the new code. A worker that
was already running the older version still updates only HQ; its historical
job retains that meaning. Refresh the page after adoption. The local updater's
existing policy of staging a busy Desk for later is unchanged. The first
combined update after a build that waits for no idle Desk still runs the
previous worker from the checkout, which needs one: until then the Desk keeps
answering update reservations for it.

An independent `boss-hq-update-<id>` systemd user service (`systemd-run --user
--collect`, at most 30 minutes) or launchd job runs `scripts/hub-update.mjs`
outside HQ's service, so the restart does not stop it. Its files are in
`updates/hub/` beside HQ's `databasePath` (`~/.boss/updates/hub/` by
default): `active.json`, `check.log` with the last check's own messages and,
for the latest job, `<id>/` holding `job.json`, `state.json`, `worker.log` (at most
1 MiB), `started.json` (written by the restarted HQ) and, on macOS,
`worker.plist`. Directories are mode `0700` and files `0600`. No credential is
stored; the worker inherits only an allowlist of HQ's environment. The next
job removes the previous job's directory.

The restarted HQ must run the clean target build for five seconds, so an HQ
that keeps crashing never counts as updated. For a combined job the Leader must
also make a fresh connection with the clean target build and complete inventory
sync; its Desk follows once its interns allow. An HQ that returns alone cannot
complete the job. The card then shows
**Updated**, **Update failed** with its reason, or **The new HQ has not reported
in**. A failure before the restart leaves the running HQ in place but, as with
the local updater, the source, dependencies and build output may already have
changed, and the running HQ already serves the new page files. There is no
automatic rollback, because HQ's database upgrades only move forward: read
`worker.log`, fix the cause and update again. If HQ does not come back, the
page says so after two minutes. On the machine, read `journalctl --user -u
boss-hq` (on macOS, `~/.boss/hub.log`) and `worker.log`. After a crash loop,
fix the cause, then run `systemctl --user reset-failed boss-hq` and
`pnpm run restart hq`.

The running HQ must already have this feature: adopt it once with
`./scripts/update.mjs`, or `pnpm run restart:hq`, as the service owner.

### Remote Leader updates from HQ

After both sides have this feature, open **Leaders** on HQ's page and choose
**Update** beside an independently deployed Leader. Confirm its current and target
commits. An update starts from that button, one Leader at a time, or from HQ itself
for a User whose Leaders follow its updates (below); the target is the running HQ's
build commit, not the latest remote branch. No SSH login or GitHub credential is
needed: the existing badge downloads a Git bundle from HQ.

For first adoption, use the local update procedure above once on HQ and once
on every older Leader, as each service owner. Rebuild with `pnpm build` or
`pnpm check`, safely restart, and refresh the page. HQ needs complete Git
history and a clean, committed build. A build made directly with TypeScript,
without the build script, has no deployable identity. `pnpm clean` removes the
identity too. The identity is captured at process startup, so pulling more code
without rebuilding and restarting does not change the update target. It is
stored as build-info.json beside the CLI output.

The Leader must run under the installed Linux systemd user service or a loaded
macOS GUI launchd agent, and its HQ link must use a token file configured with
`hub.tokenPath`. Environment-only badges do not enable this feature.
The Leader verifies that the installed service is its own running process and
points at its checkout. A checkout shared with any installed HQ service is
refused by this independent Leader update route; use **Update HQ** to include the
shared local Leader, or use the local update procedure. Older installations need
the one-time local adoption described above. Keep the Leader's main history
compatible with HQ: remote updates only fast-forward, never overwrite
local work or downgrade a newer Leader. Resolve dirty files, divergent commits or
an HQ that is behind locally before trying again.

With an independent Desk running from a pinned release, the Leader can
update while tasks, requests and plan confirmations continue. Accepted commands
remain durable during reconnection. The worker checks Desk readiness before
restarting the Leader, as the local updater does; the Desk closes admission
and switches when idle or when its resident interns standing by can be handed over
to the staged release. Legacy installations must first adopt the
Desk with the local updater or by hand, as described below.
The worker installs development dependencies too, sets CI for noninteractive
package-manager execution and runs `pnpm build`, without tests. Its progress
still reports this step as the `checking` stage. It restarts only the Leader,
preserving the installed service command, configuration and autostart.

An independent `boss-update-<id>` systemd user service or launchd job runs the
worker outside the Leader's service. It survives the Leader's restart. On macOS,
package-manager children stay in the worker's process group so launchd reaps
them when it exits, following [Apple's launchd contract](https://github.com/apple-oss-distributions/launchd/blob/main/man/launchd.plist.5). Each job is
limited to 30 minutes. The Leader's existing home directory contains
`~/.boss/updates/` (under `BOSS_HOME` when set), with one directory per config
hash and the latest job's private files: active.json, job.json, state.json,
worker.log, the restart handshake files and, on macOS, worker.plist. Directories
are mode `0700` and files `0600`; the worker log keeps at most 1 MiB. Temporary
bundles are removed after execution. The next accepted job removes the previous
job's directory. The existing `.tmp/update-services.lock/` also excludes local
updates; recovery removes only a dead worker's own lock, never another updater's.

The page retains the last job and displays its phase after refreshing or an HQ
restart. **Updated and reconnected** requires a fresh Leader hello with the target
build and a successful inventory sync. A service-manager success alone does not
pass this gate. A quiet worker or a reconnect timeout is **unconfirmed**, not
success; reconnecting reconciles its state without starting a second update.
The worker waits up to two minutes for application verification.

Failures before restart leave the running service in place. As with the local
script, source, dependencies or build output may already have changed; there is
no automatic rollback. Inspect the Leader's worker.log, fix the reported cause,
then retry. A restart failure may require local recovery. A failure after the
Desk has switched release leaves it a build ahead of its Leader. That
Leader names to HQ only the features its own build knows, so the page says
the Leader needs updating for the newer ones instead of waiting on a command the
Leader would drop. `boss service-logs --source node --level warn` on the Leader
lists what was left out. Updating again, or restarting the Leader, restores
them. Desk checks use
fixtures in the ordinary test suite; do not restart real services or run gated
agent suites without the permission required in Ground rules.

### Leaders that follow HQ's updates

A User who turns on **Update Leaders after HQ updates** in **Settings** has their
Leaders updated by HQ itself, as **Update** on **Leaders** would, whenever HQ
starts running a new build
([ADR-0042](./docs/adr/0042-leaders-follow-hq-updates.md)). The switch is off for
every User until they turn it on. HQ keeps it per User in `hub.db`, so it follows
the account to every browser; the Admin owns no Leaders and has none. Turning it
on updates nothing by itself: it applies from the next build HQ runs. Turning it
off stops further automatic updates; one already started finishes.

- HQ looks every five seconds. A User's Leaders follow once HQ runs a clean build
  other than the one it ran when the switch was turned on, whether **Update HQ**,
  a Secretary card or a local `pnpm update:services` brought it. Nothing starts
  while HQ updates itself. When HQ's own checkout also runs a Leader, the others
  wait until that Leader reconnects on the new build, and stay as they are while
  it does not.
- Each of the User's Leaders whose build is behind HQ's in HQ's Git history is
  updated, all at the same time. A Leader ahead of HQ, on other history or of
  unknown build is left alone. One that is offline is updated when it reconnects
  and is still behind. Interns at work do not hold it back, as with **Update**.
- Each Leader is tried once per HQ build, and an earlier update to that build,
  the Operator's own included, counts. A failure is not retried: **Update**
  retries it by hand, and the next HQ build tries again.
- A failed automatic update, one HQ could not start (such as a Leader too old for
  remote updates) and one left unconfirmed for a minute are sent once to the
  Leader's owner as a notice, under the **Leader auto-update failures**
  notification category: to Activity and their HQ-hosted channels. Manual updates
  send none.
- An unconfirmed update whose Leader reconnects on another clean build ends as
  failed with `nodeUpdate.otherBuild`, automatic or not, so the next update can
  start.
- The page, the Secretary's `leaders.auto_update` and `GET`/`PUT /api/v1/settings`
  change the same switch; [docs/hub-api.md](./docs/hub-api.md) has the routes.

### Restart script

After `pnpm build`, run as the user who owns the installed services, without
`sudo`:

```bash
pnpm run restart leader     # this machine's Leader
pnpm run restart hq         # this machine's HQ
pnpm run restart all        # both services on this machine
node scripts/restart.mjs --help
```

Include `run`: `pnpm restart` invokes pnpm's built-in lifecycle command, which
runs `stop`, `restart` and `start` scripts. This repo defines only `restart`, so
the lifecycle command fails on the missing `stop` script before reaching it.
The direct equivalent is `node scripts/restart.mjs <leader|hq|all>`.

An explicit target is required. The script uses `systemctl --user` on Linux
(`boss-leader` and `boss-hq`), or `launchctl kickstart -k` on macOS
(`dev.boss.leader` and `dev.boss.hq`, already loaded in `gui/<uid>`). It
checks that all selected services are loaded before restarting any. It reuses
their installed executable, config and environment; it does not build, install
units or change autostart settings. To restart a remote HQ, run it on that
HQ's machine.

For `leader` and `all`, the script reads status as `boss status` does. A live Desk using a pinned release keeps pending Approvals across a Leader restart; an older installation still refuses to restart with pending Approvals. A failed status check stops the restart. This check uses
the calling shell's `BOSS_HOME` and `BOSS_CONFIG`. If the installed Leader unit
uses `--config` or a custom environment, set those variables to the matching
state directory and Leader config before running the script. An HQ-only restart
does not read the Leader config or interrupt its agents.

Confirm it is safe to interrupt the selected services before invoking it. Its
success message confirms the service manager reports running; complete the
socket and health checks in §4–5 for application readiness, and check the phone
and real-session paths when accepting a deployment. The script's output follows
the shell's locale, falling back to English.

### Applying changes

A Leader or HQ on this machine may run from this checkout's `dist/`. To see,
run `systemctl --user cat boss-leader` and `systemctl --user cat boss-hq`: the
`ExecStart` line names the path. If so:

- **Desk code has its own release.** For changes to agents, hooks, intern
  execution or their translations, build from the deployment checkout and run
  `boss desk stage` with the installed Leader's config and environment. The
  Desk switches when idle or by live handoff as described above. The
  command returns once the Desk listens again on the release, or after
  10 seconds when work keeps it on the old one. A
  Leader restart alone does not load new execution code. Use
  `systemctl --user cat boss-desk` to inspect its pinned entry point, and
  the Desk section of the Leader's server view on HQ's page to check the running
  version. First adoption
  follows the migration below, which the service updater performs for a stock
  Linux Leader; it stages later releases automatically.
- **A build does not reach the running process.** After building `hub` or
  `i18n`, restart HQ with `systemctl --user restart boss-hq`. It reads
  `packages/hub/web/` from disk on every request but keeps the routes from the
  `dist/` it started with, so until it restarts, new page files meet old routes.
  It takes about 5 seconds to listen again.
- **For a change confined to `packages/hub/web/`**, refresh the browser after
  updating those files. The running HQ serves them directly; no build or service
  restart is needed. This includes the browser navigation and polling timer fix.
  Changes to HQ routes or the translator still need the build and safe restart
  above.
- **When adopting workspace tabs**, rebuild and safely restart HQ so it can
  serve the new tabs module, then refresh the page. No Leader restart is needed.
- **When adding persistent Activity**, HQ upgrades its existing `hub.db`
  automatically on restart. Only events received by the upgraded HQ are saved;
  it cannot recover activity already lost by earlier versions. No new config,
  credential or Leader restart is needed. Keep the database with the deployment
  to retain the saved feed.
- **When adopting Todos**, rebuild and safely restart HQ, then refresh the
  page. HQ adds the `todos` table to its existing `hub.db` (schema v11)
  automatically, preserving accounts, tokens, reports, feed and channel state.
  Todos are kept only in that database, so keep it with the deployment. No Leader
  update or restart, configuration, credential or hook change is needed, and no
  agent is started.
- **When adopting notification categories**, rebuild and safely restart
  HQ, then refresh the page. HQ adds `users.notifications_off` to its
  existing `hub.db` (schema v12) automatically, preserving accounts, tokens,
  reports, feed, Todos and channel state, and every User starts with
  everything on. HQ-hosted channels apply each User's choice; no Leader
  update or restart, configuration, credential or hook change is needed, and no
  agent is started. A Leader built before 2026-11-18 does not mark the instructions its
  agent starts itself, so their messages count as those of instructions you gave.
- **When adopting a category on every message**, update HQ from its page, then
  refresh the page. HQ adds `users.activity_off` to its existing `hub.db`
  (schema v21) automatically, preserving everything else. Every User keeps
  their channel choices and starts with Activity showing everything. HQ labels
  what its hosted channels send; a Leader's own channel labels its messages
  once that Leader is updated. Leaders need nothing else, and no configuration,
  credential or hook changes ([ADR-0044](./docs/adr/0044-every-message-names-its-category.md)).
- **When adopting Progress apart from Output**, update HQ from its page, then
  refresh the page. HQ changes each User's choices in its existing `hub.db`
  (schema v24) automatically, preserving everything else: **Progress** is off for
  everyone's channels and shown in Activity, except to a User who hides **Output**
  there; and a User who had **Done** off and **Output** on gets **Done** switched
  on, since results now come as **Done** alone. A Leader's own channel follows the
  new rule once that Leader is updated, and has no switches. Leaders need nothing
  else, and no configuration, credential or hook changes
  ([ADR-0052](./docs/adr/0052-what-an-intern-says-on-its-way-is-not-its-result.md)).
- **When adopting Leaders that follow HQ's updates**, update HQ from its page.
  HQ adds `users.auto_update_since` and `nodes.auto_update_build` to its existing
  `hub.db` (schema v20) automatically, preserving everything else, and every
  User starts with the switch off. Leaders need no update for it. After a User
  turns it on, the next build HQ runs is the first their Leaders follow.
- **When adopting system status and resource history**, rebuild and safely
  restart HQ. It adds the history table to the existing `hub.db`
  automatically, preserving accounts, tokens, reports, feed and channel state.
  History starts with the upgraded HQ; it cannot reconstruct earlier readings.
  Keep this database with the deployment to preserve history across restarts.
  No new configuration or credentials are needed. Older Leaders still work;
  upgrade and safely restart them to provide any missing resource
  fields. HQ's resource collection starts no agent and spends no model
  tokens.
- **When a change adds a field that the page reads from a Leader**, restart the
  Leader as needed with `systemctl --user restart boss-leader`, and stage the Desk
  release when its execution core produces that field.
- **When adopting intern archiving**, rebuild and safely restart HQ and
  each Leader, then refresh the page. The Leader upgrades its existing
  `boss.db` from schema v9 to v10 automatically, preserving history and marking
  existing interns unarchived. Keep this database to preserve later completion
  markers. No configuration, credential or hook changes are needed. An older
  Leader refuses Archive and Restore with an update message. Check the Interns
  list, its **Archived** view, restoration and a safely authorized new instruction as listed
  in the manual acceptance checks; a zero `doctor` exit does not verify those interactions.
- **When adopting empty terminal cleanup**, deploy the updated HQ and the
  execution core hosting interns (the Desk on migrated Leaders), following §8,
  then refresh the page. EventLog schema v12 adds `listed` and `archive_reason`;
  old archives remain manual and existing data is retained. Background inspection
  checks historical terminal endings with at most two concurrent reads. Its
  `empty terminal registrations checked` log reports cumulative checked, archived,
  retained and unknown counts. Unknown agents or unreadable sources remain for
  review; inspection can retry on the next restart. No new configuration, native
  agent run, credential or hook rewrite is needed. Registered transcript paths are
  retained after exit; older records use the known agent, working directory and
  native ID under the configured agent home. Verify the current lists, counts,
  archived history and restoration using the manual acceptance checks.
- **When adopting folder-based web conversations**, rebuild and safely restart
  both HQ and every Leader used for creating conversations. Old Leaders show an
  update message instead of accepting a folder they would ignore. No new config,
  hook installation or credentials are needed; configured Projects still serve
  the IM pickers.
- **When adopting Add project and the web Project selector**, rebuild and safely
  restart HQ and the Leaders, then refresh the page. Leaders advertise `project.add`;
  an older Leader can still list and use its configured Projects, but adding one
  shows an update message. Projects remain in the Leader's existing config file,
  so no database migration, credential or hook installation is needed. Later
  additions take effect without another restart. Verify adding, refreshing,
  selecting and persistence as listed in the manual acceptance checks.
- **When adopting actionable plan confirmations**, rebuild and safely restart
  HQ and each Leader, then refresh the page. Leaders advertise `session.plan`.
  Plan-ready cards appear in Awaiting your call, the counts beside Leaders and existing message
  channels for managed and native interns. Codex native actions require the shared
  connection and binary described in §4; Claude uses its existing trusted permission
  hook. A disconnected native connection leaves actions unavailable until restored.
  Selecting Continue planning clears that version's reminder across surfaces and
  opens feedback entry; it starts no model work. `/approve <plan-id>` executes,
  `/answer <plan-id>` selects continued planning, and `/answer <plan-id> <changes>`
  sends revision feedback on every channel. Bare text still creates a new task.
  Execution and revision stay in the same conversation. Managed Claude applies
  Auto on execution, or Edit when the selected model explicitly reports Auto
  unsupported; native Claude restores its own pre-plan permission mode.
  Readiness requires explicit agent evidence: a completed Codex plan or Claude's
  plan-exit permission request with plan text. A completed reply in Plan mode,
  including a background progress report, never creates an execution reminder.
  On Desk upgrade, unresolved managed reminders saved by the old mode-based
  inference are retired; their text stays in history. Existing native requests
  and recorded decisions are preserved, and explicit completed plans can be
  recovered after a restart. Plan snapshots and choices use the existing `boss.db`; channel card references
  use existing upstream storage, with no schema migration or new credentials.
  Rebuild the process hosting each Connector too: HQ for bound Leaders and the
  Leader for standalone channels. Older Leaders retain their conversation controls
  and need upgrading for the new shared actions. Check real agent and phone flows
  in the manual acceptance checks with permission for the required instructions. Builds and fixture
  tests do not establish deployment acceptance.
- **When adopting plan-to-execution controls**, rebuild and safely restart both
  HQ and the Leader, then refresh the page. The Leader advertises `prompt.options`;
  older Leaders explain that an update is needed instead of ignoring a mode change.
  With an explicit plan confirmation the page offers Execute plan or Continue
  planning. An older Leader without plan confirmations keeps the composer's mode
  selector; the page does not infer readiness from its reply history. Changes apply
  only while the intern has no running instruction or pending request, resume the same
  transcript and persist across Leader restarts. Codex keeps its permission preset;
  leaving managed Claude Plan applies Auto, or Edit when the selected model
  explicitly reports Auto unsupported.
  No new configuration, credentials or hook installation is needed. Verify the
  real agent interactions in the manual acceptance checks with permission for real instructions.
- **When adopting managed Claude Auto mode**, rebuild and safely restart every
  Leader, HQ and each process hosting a Connector, then refresh the
  page. New Leaders publish `mode_defaults` with Claude set to Auto; an older Leader
  continues to use its inherited-default behavior until upgraded. EventLog
  schema v13 changes Daemon-origin Claude rows with no saved mode or Manual to
  Auto, including interns off duty, while leaving Terminal-origin Claude and
  Codex untouched. At process start the selected model's cached native metadata
  resolves only an explicit lack of Auto support to Edit; unknown capability
  remains Auto. Effective Auto interns confirm only Claude's exact native
  `Enable auto mode?` menu. No configuration, credential, hook installation or
  trust change is required. Complete the manual acceptance checks before
  treating the deployment as accepted.
- **When adopting HQ-hosted IM**, put the User's Connector settings and private
  credential on HQ (§5), rebuild both hosts, safely restart the bound Leaders
  to release their old IM connections, then safely restart HQ. Without an
  HQ `connectors` entry a bound Leader is available through the page and API only.
- **When adopting web channel setup and server details**, rebuild and safely
  restart HQ for the new account API, and the Leader for its additional
  report fields. Existing channel entries and private credential paths are read
  as before; they appear on their User's Message channels page. Subsequent
  saves, pins and reconnects on that page apply to just that channel, without
  restarting either service. Older Leaders remain viewable with unavailable
  readings until upgraded.
- **When adopting web QR channel setup**, install the locked dependencies,
  rebuild and safely restart HQ, then refresh its page. The QR encoder
  is a dependency of the Feishu Connector; HQ's generic setup routes and
  page do not learn the registration protocol. Bound Leaders keep their existing
  HQ links. Real phone and card checks in §4–5 are still required.
- **After updating intern naming**, rebuild and restart both Leader and HQ so
  the name readers, completion-message editors and translated placeholders run
  together. Existing stored Project ids and database rows need no migration;
  display names are derived from their saved paths, and the first name scan
  backfills available Codex names. The Leader and Codex must use the same
  `CODEX_HOME`. Existing hooks already pass the agent kind; reinstall only if
  `boss doctor` reports them out of date. Complete the pending-Approval check
  below before restarting the Leader.
- **After updating service logs**, rebuild, then restart HQ and each
  Leader; stage the Desk release as above so its log starts too. A service
  writes nothing to `logs/` until it runs the new build, and HQ reads a
  Leader's log only once that Leader announces `logs.query`. No config
  or database change is needed.
- **When adopting native Codex instruction endings**, update each Leader hosting terminal
  Codex interns following §8, so the execution core (the Desk on migrated
  Leaders) runs the new build; HQ needs no change. A terminal Codex instruction that
  ends without its `Stop` hook is then reported from the shared server after a
  three-second wait for that hook, once. An intern still shown as working whose
  native instruction has already ended becomes stopped when the Leader reconnects to the
  shared server, or when the Boss chooses **Halt** on it; that correction
  sends no completion message. No configuration key, hook reinstallation or
  trust decision is needed, though hooks without `Stop` and `UserPromptSubmit`
  should still be reinstalled with `boss observe --install-hooks` to carry the
  agent's own closing message. A stopped intern whose Codex terminal has been
  closed stays listed until it is archived, and a message from the page or
  `/continue` still continues it through the shared server.
- **When adopting terminal continuation** ([ADR-0025](docs/adr/0025-terminal-sessions-continue-through-one-writer.md)),
  nothing is configured. Build the Leader, stage its Desk and restart the
  Leader and HQ with the required permission (§8), then refresh the page.
  Codex interns started in a terminal and Claude Code conversations whose
  terminal process has gone then accept messages; a Claude Code still running
  directly in a terminal shows *can't continue here* in the Origin field. Hooks
  installed before this change still work; reinstalling them with
  `boss observe --install-hooks` is not required. Claude Code conversations are taken over
  only once no other process has them open in Claude Code's own register,
  verified with 2.1.321.
- **When adopting the wait for a Desk switching release**, nothing is
  configured. Update HQ first. Updates follow the steps of the version
  they start from, but every version stages with the CLI it has just built, and
  `boss desk stage` now waits for the switch itself. A Leader whose updater
  predates the wait therefore still completes its update to this build on the
  first try. An update to an earlier build may have failed on an idle Leader while
  its Desk switched, leaving the Leader on its old build and the Desk on
  the new one; the Leader's `worker.log` ends with "Could not check pending
  Approvals". Update it again from the updated HQ. From an HQ on an earlier
  build the retry can fail the same way. It succeeds there only when staging
  changes nothing, because HQ is still on the build that failed, or when
  the checkout the failed update left already has the updater's own wait.
- **When adopting the Leader's feature check**, nothing is configured. A
  Leader applies it once it runs this build, so update each Leader. A Leader on
  an earlier build still names every feature its Desk offers, including one
  it cannot carry.
- **When adopting input acknowledgement diagnostics**, update the Leader through
  §8 so both the installed checkout's hook and the pinned Desk's hook use the
  new build. A global hook pointing at another checkout must be updated there too:
  either copy can refuse input, so staging only the Desk may leave the old
  500 ms deadline active. Existing processes can still use their previous release;
  verify with an intern started or resumed after the update. No new configuration
  key or hook command argument is needed. If updating changes an installed hook
  command, follow the normal native hook trust procedure.
- **When adopting Terminals on HQ's page**, rebuild and safely restart HQ
  and each Leader; the Desk needs no new release for them. Signing
  out now closes that sign-in's stream at once.
- **When adopting the Leader-installed terminal host**, nothing is configured.
  Update each Leader: once restarted, it installs and starts `boss-terminal`
  as described under [Terminals on HQ's page](#terminals-on-hqs-page-linux).
  Install tmux 3.4 or newer first where it is missing; a tmux installed later
  takes effect when `boss-leader` next starts, at the next update or a restart made
  with the Ground rules' permission. A host installed by hand earlier is kept.
  HQ needs this build too for the page's new wording.
- **When adopting the one Interns list**, rebuild and safely restart HQ, then
  refresh the page. A **Show** choice saved earlier is kept. For **All tasks** to
  leave out a terminal registration that has done no work, update the execution
  core hosting interns (the Desk on migrated Leaders) following §8; an older one
  still lists it there. No configuration, credential or hook change is needed,
  and no agent is started.
- **When adopting pinned interns**, update HQ from its page, then refresh the
  page. HQ adds the `session_pins` table to its existing `hub.db` (schema v25)
  automatically, preserving everything else. Leaders need no update, and no
  configuration, credential or hook changes. Until HQ runs the new build, its page
  shows no pins.
- **Before restarting the Leader**, `boss status` should show no pending
  Approvals. If it shows some, ask the Boss first.

## 9. Keeping this file true

When a change touches how Boss Agent is set up, update this file in the same commit.
That covers a script, a CLI command or flag, a `BOSS_*` variable, a config key
or its default, a file under `~/.boss`, a toolchain version, a gated suite, or a
CI step.

`packages/cli/src/setup-doc.test.ts` enforces part of this. It fails when:

- a root `package.json` script, or a `boss` command in `boss help`, is missing
  here, or this file names one that does not exist;
- a `BOSS_*` variable the code reads is missing here, or this file names one
  that nothing reads;
- a key that a config parser reads is missing from its table, or a table names a
  key that the parser does not read. A new `packages/connector-*/src/config.ts`
  needs a table of its own;
- a path or link here points at nothing;
- the Node or pnpm version here disagrees with `package.json` or CI, or the
  Claude Code version disagrees with `VERIFIED_AGAINST_CLAUDE_CODE`.

It cannot check the prose, the defaults or the steps. Check those yourself.


### Independent Desk and restart recovery

`boss start` runs the Leader. `boss desk start [--config <path>] [--json]`
runs the Desk; start it first when using foreground
processes. Stopping the Leader leaves agents, PTYs, in-flight commands and
pending native requests running. Stopping the Desk ends its owned processes.
The Desk does not depend on HQ being online.

`boss service --install` installs both the Leader and Desk services.
`boss service --desk --install` installs only the Desk. On Linux their
independent units are `boss-leader.service` and `boss-desk.service`; enable both
with `systemctl --user enable --now boss-desk boss-leader`. On macOS load the
printed `dev.boss.desk` and `dev.boss.leader` LaunchAgents, in that order.
The Desk's macOS service log is `~/.boss/runtime.log`.

On Linux the `boss-desk`, `boss-terminal` and `boss-leader` units carry
`OOMPolicy=continue` and `MemoryMax=90%`. When memory runs out the kernel kills
one process, the largest; under systemd's default `OOMPolicy=stop` the whole unit
would then stop, and every intern in the Desk with it. With these only that
process ends, and it is killed inside its unit before the machine runs short. A
unit installed without them gets them from the `boss-leader` service when it
starts, as the drop-in
`~/.config/systemd/user/<unit>.service.d/10-boss-containment.conf`, which
`systemctl --user daemon-reload` applies without restarting the unit. It only
replaces the defaults, `OOMPolicy=stop` and `MemoryMax=infinity`, and leaves a
Leader with no `boss-desk` unit alone. For other values use
`systemctl --user edit <unit>`: its `override.conf` sorts after the drop-in.

First adoption does not wait for an idle Leader. A live PTY cannot be transferred
between processes, so the tasks the old Leader is running stop when it does; the
Desk marks those interns standing by at its first start, their native conversations
are kept, and each continues from the next message. An intern recorded as
working may also be stale, or a terminal the Leader never owned. Installation
refuses a first release switch only while an Approval is pending: answer it or
let it expire. It first copies the database to `boss.db.before-runtime` beside
it, once. The local updater does all of this for a stock Linux Leader, as
described under updating. By hand: run `boss service --install`, then, with the
required permission, `systemctl --user daemon-reload`,
`systemctl --user enable boss-desk` and `systemctl --user restart boss-leader`.
Use the same absolute config path and carry any required native-home, shared-server
and provider environment settings from the old Leader service into the Desk
service. Supervisors do not inherit the invoking shell's environment.
Observation hooks retain the same path and trust settings; do not reinstall them.

Desk attachments use a mode-0600 `runtime-<socket-hash>.sock` and a persistent SQLite OS lease file with suffix `.lock.db` beside the hook
socket. Pinned versions live beside it in `runtime-<socket-hash>/releases/`;
`current` selects the installed version and `pending.json` names an update waiting
for idle. With the default socket this is under `~/.boss`. Each release contains
its own built packages and dependencies; it does not use a checkout's live
`node_modules/`. A directory under `packages/` with no `package.json`, as a package removed from the repository leaves behind with its ignored `dist/`, is not part of a release. `boss desk stage` snapshots the current built workspace when a supervised pinned Desk is already running. Without one it refuses; the updater then performs the first adoption above, or asks for the manual migration when the Leader's service definition is not stock.
The updater runs it automatically. An idle Desk switches the current release
and exits for its service manager to restart; a compatible release can instead
take over the live background work of an intern standing by without a process
restart.
The command waits for an idle Desk to listen again on the new release and
exits 1 if it has not within 30 seconds. When work delays the switch it returns
after 10 seconds, and the release stays in `pending.json`.

Each release is a whole copy of the program, over 200 MB. When its service manager
starts the Desk, the Desk deletes the old ones and names them in its log. It keeps
the release it runs, one waiting in `pending.json`, and the one it ran before, to go
back to by hand. A switch without a restart deletes nothing: the agents it takes
over still call the hook of the release that started them, so the next start of the
Desk cleans up. Do not remove a release by hand while a running Desk or one of its
live adapters uses it. Hooks in an agent's own settings and the Claude wrapper outlive
the Desk, so when the Desk writes them, as it does on installing an agent from HQ,
their path goes through `current`.

The existing `boss.db` now also journals accepted messages, FIFO queues, execution
attempts, native delivery evidence and unacknowledged events. Critical commits
use SQLite WAL with FULL synchronization. HQ's existing `hub.db` stores
accepted commands and durable event receipts. A successful HTTP 202 means the
command is retained for delivery; a newly submitted operation to an offline Leader
still fails immediately. Updated clients send an `Idempotency-Key` and reuse it
when retrying the same operation. Reconnection installs the current inventory
before replaying earlier events. A small acknowledgement window bounds delivery
memory while an upstream is slow; the remaining backlog stays in SQLite.

After a host or Desk restart, unfinished managed tasks retain their original
conversation IDs, settings and working directories. Unsent messages are delivered
in order. Previously delivered work is checked against native history before
continuation. Incomplete, literal worktree creation can be verified against its
path, branch and base; explicit PR creation can be verified with read-only GitHub
queries matching its repository, branches, title, body and draft state. Probe
results are recorded and supplied to the resumed agent. Arbitrary recorded shell
commands are never executed by the inspector; an unverified write or delivery pauses for
confirmation. The page shows Recovering, Waiting for recovery confirmation, or
Needs attention and offers Continue task / Cancel unfinished work. Missing native
records never silently create another conversation. Completed, archived, explicitly
stopped and old failed tasks do not automatically restart. Terminal-origin tasks
remain observed and are never automatically spawned. Only an explicit Boss
message takes one over, once its terminal process has gone (ADR-0025); it is then
recovered like the Desk's own tasks. The optional persistent terminal host
below has its own verified execution bindings.

Recovery startup has at most three retries after the initial start, with delays
of 5, 15 and 60 seconds. An agent that never started has taken no message, so Continue
task sends it the original one, with nothing to confirm. Recovery startup inspection
runs in batches of two.
Native approvals remain subject to their agent's deadline; dead requests retire
and cannot authorize a newly created request. Genuine agent failures remain
failures. Inspect both Leader and Desk readiness, page state and a real card
before accepting a deployment. Ordinary fixtures verify restarts without model
calls; real service restarts and gated suites still require the permission in
Ground rules.

### Optional persistent Claude terminals (Linux)

Automatic installation enables this for new interactive terminal launches unless
`--no-terminal` was selected. The manual opt-in procedure below remains available. Existing native
processes stay observed. It does not change Codex or the Desk-owned warm
pool. The same host also keeps the Terminals on HQ's page (below). Use tmux 3.4 or newer; fixtures verify tmux 3.4
and main-input recognition targets Claude Code 2.1.316.

Build and check the updated Leader and HQ first. Follow the safe service update
procedure for Desk, Leader and HQ, retaining their deployment executable
paths. On an HQ-bound Leader with Terminals on, the restarted Leader has already
installed and started the independent host (see [Terminals on HQ's page](#terminals-on-hqs-page-linux)),
and automatic installation also supplies its wrapper and PATH. For a manual
installation, `boss terminal install` remains the wrapper step. Elsewhere, for example with
`"shells": false`, install the host with the required service authorization:

```bash
boss service --terminal --install
systemctl --user daemon-reload
systemctl --user enable --now boss-terminal
loginctl enable-linger "$USER"
boss terminal install
```

The wrapper installer retains the native executable and records nothing in the
config: each launch finds Claude as the Leader's tasks do. It creates `~/.boss/bin/claude`
(under the configured Leader home). Put its directory first in the login shell's
PATH, preserving existing entries, then verify a fresh login shell. Another
program at the wrapper path is never replaced. The native path remains usable
for maintenance; metadata, management and print-mode calls pass through.
Launching-shell settings and environment are preserved, with the Leader's
`agent.claude.env` and Claude's own updater off added. Internal helpers call the
native executable directly, avoiding wrapper recursion.

The host has its own service and cgroup, without stop propagation from Desk
or the Leader. Its private directory is `~/.boss/terminal-<socket-hash>/`, beside
the configured hook socket. `server.sock` is tmux's local control connection;
`tmux.conf` is independent of the user's tmux configuration. The mode-0600
`sessions/<host-id>.json` records contain launch environment, native identity,
pane/server bindings, input ownership and delivery evidence. They may contain
provider credentials: keep them private and out of logs or issues. The sibling `identities/` directory holds kernel-managed native-ID locks;
per-session `.json.lock` files fence input changes. Neither lock needs stale-PID
cleanup after a process crash. Desk-side
bindings and accepted messages also remain in the existing `boss.db`.

Run `claude` normally. Closing the terminal or disconnecting SSH detaches its
client. `boss attach <intern-id>` returns to the same process and native UI;
`claude --resume <native-session-id>` reconnects when that ID is already hosted.
The wrapper refuses to resume a conversation another process has open,
including one the Desk is running for an HQ message; wait for that instruction to
end, or halt it from HQ, first.
Explicit native exit and Let go end execution. Archive only changes the work list.
Persistent executions are exempt from idle, capacity and completed-instruction eviction.
End idle conversations explicitly to release their memory.

Open the conversation on the page to see its current input owner. **Switch to
remote input** makes attached clients read-only before checking that Claude's
main input is empty. Submit or clear a draft and finish native dialogs first;
an unfamiliar screen never receives speculative keys. Messages are retained in
order and confirmed by the native input hook. Uncertain delivery pauses input
instead of repeating it or stopping Claude. Use `boss attach` to regain keyboard
control; Ctrl-b followed by w in the terminal detaches and reconnects with control.
Halt and approval cards retain their normal meanings. The updated Desk must
advertise `session.input`; update HQ and refresh the page too.

Leader, HQ and Desk restarts must preserve host and agent PIDs. Reconnection
verifies the existing binding and imports native history. Host or machine loss
uses original-ID recovery for unfinished accepted work; uncertain writes need
confirmation and explicitly stopped work does not restart. Ordinary updates do
not restart `boss-terminal`, and the Leader only ever installs or starts it.
Stopping that service ends its terminals and needs the Ground rules' permission.
Do not remove a checkout still used by the host, its launch helpers or a running
Desk.

`boss doctor` checks the optional host and warns when linger cannot be verified.
For acceptance, launch a real task, disconnect SSH, continue from Web and reconnect
the terminal, verifying the same native ID and PID. Also verify a real approval
and phone delivery. Real instructions require the Ground rules' permission;
fixture checks do not establish those acceptance results.

To stop wrapping future launches, run `boss terminal uninstall` and remove the
wrapper directory from PATH. Existing sessions and the host remain until ended.

### Terminals on HQ's page (Linux)

A Terminal is an interactive login shell the Boss runs on a Leader from HQ's
page ([ADR-0024](./docs/adr/0024-shells-on-the-hub-page.md)). It lives in the
same terminal host as the persistent Claude terminals above, as a tmux session
`shell-<id>` beside theirs, so it keeps running with no page open and through
restarts of HQ, the Leader and the Desk, and ordinary updates. Closing
it from the page, its own `exit`, a restart of `boss-terminal` or of the
machine ends it, with everything running in it. Each Leader offers Terminals unless
its config sets `"shells": false`.

The Leader needs Linux, tmux 3.4 or newer, util-linux `flock`, `tic` and the
host, which it sees to itself. Each time the installed `boss-leader` service
starts on an HQ-bound Leader with Terminals on and finds the host not answering, it
reads `systemctl --user show boss-terminal`:

| The host's unit | What the Leader does |
|---|---|
| missing | Writes `~/.config/systemd/user/boss-terminal.service` for its own `--config`, keeping a file already there, then runs `systemctl --user enable --now boss-terminal`. |
| running or starting | Nothing: the host is never restarted. |
| enabled, but stopped or failed | `systemctl --user reset-failed` when it failed, then `start`. |
| disabled, masked, static, linked or broken | Nothing: that is the Boss's choice. |

Without tmux 3.4 or `flock` it installs nothing, since the host would only
restart in a loop. A Leader run in a terminal rather than as the service never
writes a unit, and linger, which the Leader already needs, is left as it is.
It starts the host through the user manager, so the host keeps its own cgroup,
then gives it 15 seconds to answer. Its service log says what it did, under
`boss service-logs --source node --grep "terminal host"`; the host's own
messages are in `journalctl --user -u boss-terminal`. To keep the host off,
set `"shells": false` or run `systemctl --user disable boss-terminal`;
`disable --now` also ends its Terminals and needs the Ground rules' permission.

For a Leader the `boss-leader` service does not run, install the host by hand with the
required service authorization, without the `claude` wrapper unless the
persistent Claude terminals are wanted too:

```bash
boss service --terminal --install
systemctl --user daemon-reload
systemctl --user enable --now boss-terminal
loginctl enable-linger "$USER"
```

`boss service --terminal` writes a `BOSS_HOME` set in its
environment into the unit, so the host shares the private directory of a Leader
that uses one.

The Leader answers Terminal requests itself, never the Desk, so a Terminal stays
reachable while the Desk is down. Changing `shells` needs a Leader restart.
Each page connection is one tmux client the Leader attaches through a pty,
with the `xterm-boss` terminal type it compiles into `terminal-<socket-hash>/terminfo/`.

- **Environment.** A Terminal runs the account's login shell with `-l`, in the
  account's home directory or the folder the page asked for. It starts with the
  Leader's umask rather than the host's private `0077`, a UTF-8 `LANG` (the
  Leader's own, or `C.UTF-8`), and `COLORTERM=truecolor`, and without `TMUX`, so
  `tmux` typed in it reaches the account's own server, not the host's. The rest
  comes from the host's environment when it started and the login profile;
  there is no SSH agent.
- **Keys.** Terminals take no tmux prefix key: Ctrl-b and everything else reach the
  program. The Leader lowers the host's `escape-time` to 10 ms (tmux 3.5's
  default) the first time it uses it, and `boss terminal start` sets it too, so
  Esc is prompt in editors and in persistent Claude terminals alike.
- **Limits.** 16 Terminals per Leader, 32 page connections per Leader and 16 per
  User. A Terminal keeps 5000 lines of scrollback, which a page receives first
  whenever it connects. A connection that falls far behind is paused and then
  redrawn whole.
- **Nothing is recorded.** What is typed or printed is not journaled, queued,
  saved by HQ, put in Activity, pushed, or sent to IM, and the services log
  only which Terminal was opened, closed, attached or detached. Only the Leader's
  owner reaches its Terminals; the Admin, the IM bots and the Secretary never do.

`boss doctor` reports "Terminals from HQ" on an HQ-bound Linux Leader: ready,
turned off, or what is missing. For acceptance, open a Terminal on the page, run a
command, reload the page and find the same Terminal with its scrollback, restart
the Leader and reconnect, then close it and see it gone from the page and from
`tmux -S ~/.boss/terminal-<socket-hash>/server.sock ls`. Phone keyboards, input
methods and copying need a real browser and phone.
