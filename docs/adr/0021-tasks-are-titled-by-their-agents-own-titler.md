---
status: accepted
---

# Tasks are titled by their agent's own titler

The Operator decided this on 2026-11-03 and confirmed the Claude helper on
2026-11-04. It refines how [ADR-0011](./0011-boss-agent-makes-no-decisions.md) applies to
Titles: Boss Agent still writes no word of a Title, but for a task it starts it now asks
the agent's own titler, the way the agent's terminal does.

## Context

Every surface labelled Claude tasks `Unnamed-<id>` and Codex tasks with the
Operator's first prompt. The following was measured on one Node, with Claude Code
2.1.316 and codex-cli 0.166.0.

**Claude.** Since [ADR-0019](./0019-claude-tasks-via-pty-hooks.md), a task runs in an
interactive terminal, and Boss Agent only read `custom-title` and `ai-title` from its
transcript. Claude Code's interactive titler only runs when its `dPo()` gate is
false: `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` set to any non-empty string, or
`CLAUDE_CODE_DISABLE_TERMINAL_TITLE` truthy, turns it off.

Gateway users, the people Boss Agent is for, often set the first. On the measured Node
it came from `~/.claude/settings.json`, and none of 10 transcripts and none of 14
Claude Sessions had a title.

The stream-json control request `generate_session_title` is not gated. Its 2.1.316
handler, called without `persist`, asks the same titler (`kyt` → `dan`) and only
returns the answer. The answer is in the language of the prompt, or of the
`language` setting, and is null for a prompt under ten characters or a failed
model call. The pre-PTY stream adapter used this request; the PTY switch lost it.

**Codex.** The app-server never names a thread. Codex's terminal names threads
itself, on the client side (`tui/src/app/thread_title.rs` and
`tui/src/temporary_structured_request.rs`, rust-v0.166.0):

1. It starts an ephemeral, read-only helper thread with hooks, tools, skills, web
   search and MCP servers off.
2. It sends a fixed prompt with a `{title}` output schema of at most 36 characters.
3. It saves the answer with `thread/name/set`, unless the thread was named
   meanwhile.

In Codex's own database, threads started from the terminal were 23 of 40 named;
threads Boss Agent started were 2 of 37, so Boss Agent showed their preview.

## Decision

For a Session Boss Agent starts, it asks the agent's own titler after a prompt, as the
agent's terminal would.

### Claude

A short-lived headless helper (`claude -p` in stream-json with
`--no-session-persistence`, an empty MCP config and `disableAllHooks`) does the
asking:

1. It sends `initialize` and `get_settings`.
2. If Claude's terminal titler is on, judged with Claude's own rule (a settings
   `env` key wins over the process environment, even when empty), the helper asks
   nothing. Boss Agent then watches the transcript for Claude's `ai-title` for up to 30
   seconds. This also fixes a short first Turn releasing the agent before that
   title was written.
3. Otherwise it sends `generate_session_title` without `persist`.

Ordering rules:

- It asks about the first confirmed prompt of at least ten characters, once per
  agent process, as Claude's terminal does.
- A transcript title from `/rename` or Claude's own titler always wins over a
  generated one.

### Codex

The port of the terminal's naming runs in a separate short-lived `codex
app-server`, because the task's own server reports every notification as the
task's own.

- **Helper thread.** It copies the terminal's helper exactly:
  - `ephemeral: true`, the built-in `:read-only` profile or a custom profile the
    task already uses, and empty workspace roots, environments, dynamic tools and
    capability roots
  - per-thread config turning off hooks, apps, shell, multi-agent, plugins and the
    other features listed in 0.166.0, plus skills, `request_user_input`,
    `update_plan`, web search and every configured MCP server
- **Refusals.** It refuses to run unless the thread starts read-only, and refuses
  every request the thread makes, with the terminal's own message.
- **Model.** `gpt-5.6-luna` at low effort applies only on the `openai` provider
  with a ChatGPT account whose catalog lists it. Otherwise the task's own model is
  used, with no effort, as the terminal does.
- **Prompt and answer.** The prompt (at most 960 bytes), the output schema and the
  parsing of the answer are the terminal's, rule for rule.
- **`threadSource`.** The terminal sends `Feature("thread_title")`. Boss Agent omits it:
  the field is optional analytics, and its wire form could not be confirmed.
- **Saving.** Boss Agent re-reads the thread and saves the name with `thread/name/set`
  through the task's own server. A name the thread already has or receives
  meanwhile is never replaced. A later prompt tries again while the thread has no
  name, as the terminal does.

### Common

- **Release.** The Daemon now asks the adapter before releasing a finished task
  rather than only when the Session has no Title, so a name that will replace a
  Codex preview is not lost. The 60-second grace stays.
- **Load.** At most two helpers per agent run at once on a Node.
- **Hook guard.** Every helper's environment carries `BOSS_HELPER`, and the hook
  ignores any event that has it. A helper never becomes a Session, and never
  claims the identity of a task starting in the same folder through
  `resolveForHook`.
- **Setting.** `agent.titleTasks`, on by default, turns all of this off. Each
  untitled task costs one small model request on the agent's own account, which
  ADR-0011's test requires the Operator to control.

## What Boss Agent still does not do

- **Writing.** It composes no word of a Title, writes no agent file (transcript,
  `session_index.jsonl`, trust store) and reads no screen.
- **Terminal-origin Sessions.** They are left to their agent. SETUP.md explains how
  an Operator can turn Claude's terminal titler back on, and what else that
  re-enables.
- **Retries.** It asks no more often than the agent's own terminal would.
- **Backfill.** Old untitled tasks are named on their next prompt.

## Alternatives rejected

- **Changing or overriding `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`.** In 2.1.316
  the variable gates 68 modules: plugins, marketplace, MCP registry, feedback,
  usage and more. Removing it is the Operator's privacy choice, not a title
  setting. Overriding it with `--settings` would be Boss Agent making that choice.
- **Typing `/rename` into the terminal.** In 2.1.316 the no-argument form generates
  an English kebab-case name, records it as if the Operator had renamed the
  Session, and needs keystroke automation that ADR-0019 avoids.
- **`--name`, the hooks' `sessionTitle` output, and `rename_session`.** These only
  set a title that already exists. A later change might use the `SessionStart`
  `sessionTitle` output on resume to hand a generated title back into Claude's own
  record. A second process writing to a live transcript stays ruled out.

## Consequences

- **Claude's own list.** A Claude title Boss Agent obtains is shown on Boss Agent's
  surfaces, but `claude --resume` still lists the first prompt. Codex names are
  native.
- **Cost and load.** Each untitled Claude task briefly runs one extra `claude`
  process and one small model call. Each untitled Codex task runs one helper Turn:
  cheap on luna, at the task's own model's cost otherwise.
- **Version pins.** The Claude gate (`rQt`/`dPo`, the ten-character minimum) and the
  Codex port are pinned to the versions above. Re-run the probes below after an
  upgrade.

## Validation

These probes ran on 2026-11-04 against the real binaries, each with an isolated
configuration and a local fake model endpoint. No real model was called and no
tokens were spent.

**Codex 0.166.0.** The probe used its own `CODEX_HOME`, a fake Responses endpoint,
and probe hooks trusted with the hashes `hooks/list` reported.

- An ordinary thread's Turn fired `SessionStart`, `UserPromptSubmit` and `Stop`.
- `thread/name/set` produced `thread/name/updated`, and the name was written to
  `session_index.jsonl`.
- The helper ran unchanged against the real server. Every `thread/start` field was
  accepted and the thread reported read-only. The provider received one request,
  with a `json_schema` text format whose only property was `title` and no tools.
  The parsed name came back, and **no hook ran**.
- With the same Turn on an ephemeral thread **without** the `features.hooks`
  override, all three hooks ran, each with `BOSS_HELPER` in its environment. So the
  override is required, and the hook guard is a real second line.

**Claude Code 2.1.316.** The probe used its own `CLAUDE_CONFIG_DIR`, a dummy API
key and a fake Messages endpoint.

- With `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` in the settings `env`, the
  helper answered `{ kind: 'titled' }` in about 0.9 s. It made one streamed Messages
  request with a `json_schema` output format, on the model Claude chose for its
  titler; with no model configured that was its default main model.
- With the variable set to empty in the settings `env`, overriding a non-empty
  process value, the helper answered `{ kind: 'native' }` and made no model request.

**Not covered here.** These probes do not cover a real provider, a real Claude
terminal writing its own `ai-title`, or a phone. Those are checked by hand.
Unit tests use fakes for both helpers, both adapters, the release wait, the
configuration key, the composer and the hook guard.
