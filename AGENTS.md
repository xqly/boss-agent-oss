# Boss Agent

## This repository is public

- Never write a deployment's own details into the repository, a commit message,
  a pull request or a comment: host names, domains, addresses, accounts, email
  addresses, session ids, project names, transcripts or logs. Use placeholders
  such as `hub.example.com`, `node-a` and `s_1`.
- Commit with a GitHub noreply address.
- The checks the Operator makes by hand — a real phone, the real agent
  binaries, the deployed Hub — are kept outside the repository. A
  `CLAUDE.local.md` beside the checkout, when there is one, says where.

## One worktree per development task

- Keep the primary checkout on `main` for synchronization and deployment. Before
  editing, inspect `git status --short --branch` and `git worktree list`.
- For a new task, fetch `origin` and create a dedicated branch and worktree from
  `origin/main` under the primary checkout's `.tmp/<task>/`. For example:
  `git worktree add --no-track -b fix/example .tmp/example origin/main`.
  Continue an existing task in its own worktree instead of creating another.
- Do all task edits, installs, builds, checks, commits and pushes from that
  worktree. Give concurrent tasks separate directories and branches. Leave any
  pre-existing changes in the primary checkout intact; do not carry them into a
  new task or switch the shared checkout to a feature branch.
- Follow `SETUP.md` for dependencies and checks. Each worktree has its own
  `node_modules/` and `dist/`; do not share them with the deployed checkout.
- Before committing, review the diff against the PR base and include only the
  task's changes. After pushing the commits and publishing the requested PR,
  confirm the task worktree is clean and the primary checkout's changes are
  preserved, then remove the task worktree with `git worktree remove`. Retain
  its branch for the PR. If work remains uncommitted, preserve the worktree and
  report its path and what remains.
- Worktrees do not isolate `~/.boss`, agent configuration, sockets, ports or
  installed services. Restart scripts retain the installed service's executable
  path; building a task worktree does not deploy it. Apply merged changes from
  the service's checkout using `SETUP.md`, with the required restart permission.

## Setting up and configuring

`SETUP.md` is how an agent installs, builds, tests and configures Boss Agent.
It covers the toolchain, the scripts, the gated suites, a Node and a Hub, and
lists every config key and `BOSS_*` variable. Follow it instead of working the
steps out again.

- Whenever a change touches how Boss Agent is set up, update `SETUP.md` in the
  same commit. That covers a script, a CLI command or flag, a `BOSS_*` variable,
  a config key or its default, a file under `~/.boss`,
  a toolchain version, a gated suite, or a CI step.
- `packages/cli/src/setup-doc.test.ts` fails `pnpm test` when `SETUP.md` leaves
  out a script, command, variable, config key or path that the repo has, or
  names one it no longer has. Fix `SETUP.md`, not the test. The test cannot
  check prose, defaults or steps, so check those yourself.
- If a step in `SETUP.md` turns out to be wrong while you follow it, fix the
  step.

## Installation execution rules

- Follow `SETUP.md` through acceptance, not just through building. For a normal
  install, include phone access and forwarding for the installed agents unless
  the Operator explicitly narrows the scope. Establish the channel and any
  exclusions early, and honour decisions already made in the conversation.
- Gather external inputs and platform actions together. Check App ID and secret
  file separately; do not assume saving one supplied the other. Complete the
  authorized local work before asking for a missing input or an external action.
- Do not call a build, a config template, an active process, API authentication,
  or written hook files a completed installation. Apply the completion gates in
  `SETUP.md`, including the phone, card and real-session checks. `doctor` exiting
  0 is not sufficient; inspect warnings and skipped checks too.
- A check without evidence remains unverified. Report the current stage and all
  remaining blockers together. Never invent a passing event, trust a hook by hand or
  with a bypass, or spend model tokens without the required permission to finish
  acceptance. Boss Agent trusts the Codex hooks it wrote itself, through Codex
  (ADR-0050); any other hook is the Operator's to trust.
- Limit installation work to setup and configuration. Do not turn missing setup
  instructions into new CLI commands, config surfaces or product changes unless
  the Operator requests that work.

## Reference projects

`docs/references.md` lists every outside project Boss Agent has studied,
borrowed from or measured itself against, with what it took or avoided.

- When a change, ADR or research note draws on a project not yet listed, or
  changes what Boss Agent takes from one, update `docs/references.md` in the
  same commit. Keep the analysis in the research note or ADR and link it; the
  list is the index.
- Libraries Boss Agent only depends on stay in `package.json`, not in the list.

## The README

`README.md` is the project's front page: what Boss Agent is, a quick start and
where each document is. Detail goes in those documents, chiefly
`docs/guide.md` and `SETUP.md`, not in the README.

- `README.zh-CN.md` translates `README.md`. A change to one changes the other
  in the same commit.

## What gets a test

Write a test only for a failure that is likely, or costly when it happens. Name
that failure first; if it is improbable, or would be obvious and cheap the
moment it happened, write no test.

- Worth a test: an Approval, question or form that does not reach the
  Operator, an answer that reaches the wrong request or none, anything approved
  or run without them, a parked hook released early; a wrong Working, Settled
  or Parked state; sign-in, tokens, one User reaching another's Node, file
  paths, escaping what the agent wrote; stored data lost or corrupted, and
  migrations; a Hub and an older Node misreading each other; install, update
  and restart paths that can leave a Node or the Hub down; parsing what other
  programs send, concurrency, reconnects and races; and the checks this file
  requires (the catalogs, `SETUP.md`).
- Not worth one: the wording of a message, help text or document (check the
  key or the value, not the sentence); CSS, class names, element order, icons
  and other static markup; how the source is written, call order, private
  state or exact log lines; constants, one-line helpers and getters; what
  another test, here or at another layer, already covers (one or two rows of a
  table, not every row, and one language, not all five); inputs Boss Agent's
  own components cannot produce; timing corners with nothing at stake.
- A bug fix adds a test only when the bug could plausibly come back.

## Scratch files and spikes

Development boxes may be small, with `/tmp` in RAM.

- Run tests through `pnpm test` or `node scripts/test.mjs <files>`, never bare
  `node --test`: the runner gives the run its own `TMPDIR` under `.tmp/` and
  removes it afterwards.
- A spike, a throwaway script or a scratch checkout goes in `.tmp/<name>/` in
  the repo (ignored by git), never in `/tmp`. Delete it when it has answered
  its question.
- Leave nothing running. Stop every tmux server (`tmux -L <name> kill-server`),
  agent and MCP fixture you started before you finish.
- A real `claude` run outside the suites uses its own `CLAUDE_CONFIG_DIR`, as
  `packages/cli/src/claude-sandbox.ts` builds one; otherwise the machine-wide
  hooks put it on the Operator's phone.

## Every language, in the same change

Every word the Operator reads comes from `packages/i18n/locales/`. `en.json` is
the source, and every other catalog there translates all of it.

- When you add a message to `en.json`, or change what one says, write its
  translation into every other catalog in the same commit. Don't leave the
  translations for later: a key missing from any catalog fails `pnpm i18n:check`
  and `pnpm test`.
- On the Hub's page, every visible word goes through a `data-i18n` attribute
  (`data-i18n-placeholder`, `data-i18n-aria-label`) or `t()`, never a literal.
  The tests fail on words written into `packages/hub/web/` without a key.
- Words the agent reads rather than the Operator stay English (ADR-0009). If
  the page needs one, add it to `forTheAgent` in
  `packages/i18n/src/catalog.test.ts` and say why.

## Words on the page

The Hub page and the cards say what a thing is, what state it is in, what
failed and what to do. They never explain how Boss Agent works. If a control
needs a paragraph to be understood, change the control; what the Operator has
to learn once belongs in the Help view (`web.help.*`).

- Add no hint, intro, note or aside: not what a view is for, defaults and
  fallbacks, what is saved or kept, privacy or storage, keyboard shortcuts, a
  chart legend in prose, or which views a filter applies to.
- A message is a label, a value, a state, an error (what failed, then what to
  do), or a question before a destructive action with at most one consequence.
  A placeholder names what to type.
- `pnpm lint` checks `packages/i18n/locales/en.json` with
  `scripts/eslint-catalog.mjs`: outside the Help view and the steps followed on
  another platform, a `web.*` or `common.*` key may not be named as a hint,
  intro or note, and its message may not run past 100 characters. Shorten the
  words or change the control; never add an exemption to get past it.

## Every message names its category

Every message a channel sends, and every line Activity shows, belongs to exactly one
category from `packages/protocol/src/notifications.ts`, and shows it (ADR-0044). This
holds for every message added later too.

- A new Control Protocol event gets its category in `notificationCategory`, or none
  when it makes no message. There is no default branch, so the build fails until it
  has one.
- A Connector sends only through its `src/outbox.ts`, whose methods take the category
  and put its label on the message. `pnpm lint` (`boss/message-sends`) fails a send
  anywhere else. Device push's payload needs a category too.
- A new kind of message takes the category that fits it. Add a category only when none
  does: give it a short name in every catalog (`web.notifications.categories.*`), say
  in the pull request which one you added, and lock it on only if an agent waits on it
  or it answers the Operator.
