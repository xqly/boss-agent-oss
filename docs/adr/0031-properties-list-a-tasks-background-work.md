---
status: accepted
---

# A task's Properties list its background work

A task's state can read `告一段落 · 后台：3 个任务 · 0 个定时任务`: the foreground
Turn has ended, and Claude still has work that keeps its process (ADR-0019). The
Operator asked on 2026-11-26 what that work is. The counts come from the registry
Claude Code sends with its Stop and SubagentStop hooks, and Boss Agent kept only the
counts.

Read from the Claude Code **2.1.321** binary the same day, with no model call
(details in [the research note](../research/claude-code-control-surfaces.md), §11):

- Each `background_tasks` entry is `{id, type, status, description}`, plus
  `command` (shell), `agent_type` (subagent), `server` and `tool` (MCP monitor
  or task), or `name` (workflow). `type` is a label: `shell`, `subagent`,
  `monitor`, `workflow`, `MCP task`, `cloud session`, `teammate`, and a few
  housekeeping kinds. The built-in Monitor tool's work is a `shell`.
- It lists only running and pending work. A task leaves the list as soon as it
  ends, with no outcome, and nothing in it says when a task started.
- Each `session_crons` entry is `{id, schedule, recurring, prompt}`. A `/loop`
  wake-up is a one-off entry. Durable cron jobs are kept in the project's
  `.claude/scheduled_tasks.json` and are never listed, so the count misses them.
- Only Stop and SubagentStop carry the registry. PostToolUse carries the launching
  tool's result, whose `backgroundTaskId` (Bash), `agentId` (async Agent) or
  `taskId` (Monitor) is the id the registry lists later.

Codex Sessions report no background work. Codex keeps background terminals after a
Turn, and its app-server can list them, but Boss Agent releases a Runtime-owned Codex
process after each Turn, which very likely ends them. That is a separate question.

## Decision

The Operator chose each of these.

- **Read only.** Properties show what runs; nothing on the page stops a task or
  reads its output. To stop one, the Operator asks the agent.
- **Claude only, and only what the registry lists.** Codex's background terminals
  and Claude's durable cron jobs are left to separate decisions.
- **Running work only.** A finished task leaves the list when the registry does.
  Its result reaches the conversation when the agent wakes up to report it.
- **Two tables at the end of Properties**, each shown only when it has a row:
  - Background tasks: what it is (the agent's description), its kind, its detail
    (a command, subagent type, MCP tool or workflow name), and when it started.
  - Scheduled tasks: the prompt, the cron expression as Claude gives it, and
    whether it repeats.

  Each cell holds one line, and a row opens to show all of its text. The tables
  follow the page's table rule, scrolling sideways when narrow. The first table's
  heading says when the list was read.
- **The start time is the launch the Node saw.** The hook reads PostToolUse's
  result for Bash, Agent and Monitor, and the Node keeps the newest 64 launch ids
  with their times. That also tells a Monitor from a shell. A task whose launch the
  Node did not see shows no start.
- **The state leads to the list.** In the task's head, the state that counts the
  work opens Properties at the tables.
- **A snapshot that cannot read the registry keeps the last list**, with the time it
  was read. That happens at SubagentStart, which carries no registry, and when the
  Node infers the state from a transcript. Once the process has gone, its work has
  gone too: the Node drops the list, keeps the counts unconfirmed, and the page
  shows none.

On the wire, `SessionBackground.details` is `{at, tasks, scheduled, omitted?}`.
The hook builds it, puts it in Control Protocol words (`kind` is `mcp`, `cloud`, or
`other` with Claude's word as `label`), keeps at most 20 entries per list with
`omitted` counting the rest, and cuts each text to 400 characters. It is absent when
the registry listed nothing. The Node feature is `session.background_details`, and
`/history` answers `background_details: true` when the Node has it. A Node without
it sends counts alone, and its tasks' Properties say to update it, or that its update
is pending.

## Consequences

The list is as of the last Stop or SubagentStop, so during a long Turn it can lag
the work, as the count always has. Its time says how old it is.

The agent's words now travel in each `session.background` event, so the Hub's
event feed keeps them as it keeps the conversation's. The Node's log keeps only the
counts.

A Session that has background work holds its Runtime on its release (ADR-0019).
Sessions already running at an update can keep sending counts alone until that work
ends, and a persistent terminal keeps the hook it was launched with until it exits.

The registry is an internal Claude Code format, read knowingly as ADR-0019 reads
it. Entries the hook cannot read are counted but not listed. A kind it does not know
shows Claude's own word.
