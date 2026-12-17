---
status: accepted
---

# The Operator can mark completed work as Archived

A Session coming to rest means its Turn ended. Only the Operator knows whether
the work itself is finished. Keeping every resting Session in current lists makes
unfinished work hard to find.

## Decision

- **Completed work is archived explicitly and reversibly.** Either origin can be archived once
  it is Settled or exited, with no running or queued Turn, prompt being started,
  or pending request. Restoring it starts no agent.
- **An empty terminal registration is not unfinished work.** With Turn-capable
  hooks, startup/resume/clear registers identity and liveness internally. The first
  Turn, message, tool, request or result publishes the same Session before its work
  events. Metadata alone does not publish it, nor does what was only run in the
  agent's own terminal: a local command such as `/mcp` and its output, or `!` shell
  input ([research §13](../research/claude-code-control-surfaces.md)). Legacy hooks
  without Turn signals retain their earlier launch visibility; explicitly created
  managed tasks stay visible.
- **Verified empty endings are archived automatically.** After a two-second flush
  grace, a bounded final native-history read and full database evidence check must
  find no work or pending execution/request. Missing files are distinguished from
  unreadable, truncated or unrecognized sources. Uncertain registrations remain
  visible for review. Only an already registered Session can learn from an end hook.
- **Archive provenance survives restart.** `archive_reason` distinguishes `manual`
  from `empty`; old markers remain manual. Late imported work clears only `empty`,
  quietly, without replaying a Turn. Explicit restoration publishes the Session and
  takes precedence over cleanup of that same exit. New actual Turns still reopen
  work under the existing rule. No Session, message or approval is deleted.
- **The Node records completion separately.** `sessions.archived_at` is nullable
  and leaves the agent's runtime state, transcript, Turn outcomes and activity
  time intact. An upgrade leaves existing work unarchived.
  A background inspection subsequently applies the same empty-registration rule
  to historical terminal endings, in batches of two; other work stays unchanged.
- **Current work omits Archived Sessions.** Inventory, current Session lists,
  Project and Node counts, local status and phone status focus on unarchived work.
  History offers unarchived, archived and all tasks. The Node filters before
  limiting results, and archived history is ordered by archive time.
- **Real activity reopens work.** A managed follow-up, a new observed terminal
  Turn or a pending request clears the marker before work is reported. A late
  title, model report or idle process release keeps it.
- **Confirmation comes from the Node.** The Hub waits for the correlated
  `session.archived` or `session.unarchived` event. Delivery without confirmation
  remains pending. Both events carry a full summary so a restored Session can
  re-enter a Hub picture that no longer held it after reconnecting.
- **Older Nodes refuse the action.** The `session.archive` link feature covers
  archive, restore and history filtering. Existing agents and trusted hooks need
  no new permissions or configuration.

## Consequences

The page offers Archive on resting work and Restore in archived history and the
opened Session. Its composer is available after restoration; direct API prompts
also reopen archived managed work in the same transcript. Opening history,
archiving and restoring spend no model tokens and invoke no native agent control.

The EventLog adds internal `listed` and `archive_reason` columns in v12. Completion survives Daemon and Hub restarts
because the Node's database remains the record. Real phone, native-agent and
deployment checks are checked by hand.
