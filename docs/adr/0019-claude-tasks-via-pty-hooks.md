---
status: accepted
---

# Claude tasks run in an interactive PTY and report through hooks

The Operator selected PTY + hooks on 2026-11-02. This supersedes ADR-0002's
choice of a structured print-mode process for Daemon-created Claude Sessions.
The distinction between process ownership and native observation still applies,
as does the shared Session policy in ADR-0018.

## Decision

The default Claude factory creates `ClaudePtyAdapter`: one `node-pty` terminal
per owned Session, with native `claude` and no print-mode or permission-prompt
suppression flags. Model and effort are passed only when chosen. Permission mode
follows the managed policy in ADR-0022.
An xterm headless emulator answers terminal queries and bounds screen history.
Its screen is not parsed into the chat transcript.

As of 2026-11-03, the Operator selected automatic workspace trust for owned
Claude Sessions. During startup only, the emulator recognizes the native
folder-trust menu once both its answers are drawn. It selects the Yes, waits
750 ms after output for terminal negotiation and the selection to settle, and
confirms once per process. Native Claude persists the trust; Boss Agent does not
write its trust store. A SessionStart hook is still required before any queued
input, including on cold resume. Creating an empty conversation remains lazy.

As of 2026-12-29, the menu is known by its answers, not by the question above
them. Claude Code 2.1.355 rewrote the question. The adapter still looked for the
old one, so no task could start in a folder that was not trusted yet. A Yes is
confirmed when it covers the task's folder, the repository the folder is part
of, or both: what older versions saved for `Yes, I trust this folder`. Two wider
ones are left to the Operator, who gives each once in the native CLI: a
repository together with the home folder that holds it, and every worktree a
folder lists. Older versions ask about those in the words of any folder, so
there they are still confirmed. A start that ends without SessionStart logs the
heading of the screen it ended on, so that the next rewrite shows in the log.

As of 2026-11-07, an effective Auto Session also recognizes Claude Code's exact
native `Enable auto mode?` two-option startup menu and confirms its affirmative
choice. This happens only for an owned Session whose resolved mode is `auto`.
Known unsupported models resolve to `acceptEdits` before startup and do not
answer the menu. All other setup dialogs remain unanswered (ADR-0022).

Inline lifecycle, MessageDisplay, tool and decision hooks report normalized
frames to a private mode-0600 socket inside a mode-0700 Session directory beside
the Node socket. Only matching Session IDs are rerouted there. This also routes
an existing global Boss Agent hook to the owned adapter, where display batches, tools
and pending requests are deduplicated. Nested agents keep their normal route.
The adapter exposes decisions through the existing `agent.request` port, so the
Daemon, Hub and IM continue to share their approval registry and Session policy.

Input is bracketed paste followed by a separate submission. The input hook must
confirm the queued text before it reaches the model. Unconfirmed input stops
the terminal instead of being resent. Pasted tabs follow the native four-space
expansion. Chat input cannot issue control keys, slash commands or shell mode;
those require a terminal connection. The current page exposes chat and cards,
not a raw terminal connection.

As of 2026-11-30, a message Claude has queued is not unconfirmed input. Claude Code
2.1.321 queues a message it cannot take yet. For example, it may be compacting the
conversation, which it does by itself once a one-hour prompt cache has been idle for
54 minutes. It writes the queue entry to its transcript as the message arrives, and
runs the input hook only when it takes the message from the queue. At the input
deadline the adapter reads the transcript written since the paste. A queue entry
keeps the Turn waiting for the hook, with no further deadline, so the agent and its
background work go on. The stop that this replaces ended a retained process and
its running subagent.

A Stop sent while the message waits ends what Claude is busy with. Claude then hands
the message over at once, and that Esc is spent: the message runs as a Turn the
Operator can stop again, and no unconfirmed-interrupt stop follows. Refusing the
message at the hook would put it back in Claude's box, where the next paste would join
it. These were measured with real Claude against a local stand-in; see
[the research note](../research/claude-code-control-surfaces.md#14-a-message-sent-while-claude-is-busy-21321-).

Also as of 2026-11-30, a Stop that reaches Claude before the model's first reply is
confirmed by Claude's box. Claude Code 2.1.321 writes no interrupt mark then, while the
request is on its way or the model is still thinking. It takes the message out of the
conversation and puts it back in its box. Once the Turn is confirmed, the screen has
stopped changing, the box holds the message and the transcript holds no reply since the
paste, the adapter presses Ctrl+C once, which clears a box that holds text, and ends the
Turn as stopped. The agent and its background work go on, and the next paste does not
join the old message. Waiting for a mark that never came ended the agent after the
grace; see
[the research note](../research/claude-code-control-surfaces.md#15-a-stop-before-the-first-reply-21321-).

As of 2026-12-08, the input hook's text and the message are compared by what can be seen
of them. Claude Code 2.1.321 cleans a paste before its hook sees it: it drops invisible
characters, such as the zero-width space Slack copies after formatting, turns tabs and
line ends into its own, and composes accents. After a bidi control it holds the first
Enter for a review. Compared as written, a message copied from Slack was refused at the
hook, and its agent was ended as unconfirmed. The adapter,
the persistent terminal's delivery check and the box check behind a second Enter now
read both sides without spacing, controls or invisible characters, in NFC; see
[the research note](../research/claude-code-control-surfaces.md#17-what-claude-does-to-a-pasted-message-21321-).

As of 2026-12-21, a message's Enter goes only to a box that shows the message, and owned
terminals turn off Claude Code's `/auto-mode-setup`. Once auto mode has blocked five
actions on a machine, Claude Code asks "Teach auto mode about your environment?" at the
end of each Turn. The question stands over the message box with Yes chosen, and it takes
no paste. A process kept for its background work met the next message with it: the
message's Enter answered Yes, a setup wizard took the screen, and no input hook ran. The
adapter then stopped the agent as unconfirmed, ending its background work, and the
Operator was asked to send the message again. This happened five times on one machine
before it was found.

The inline settings now carry `skillOverrides: {"auto-mode-setup": "off"}`, which turns the
question off with its command; Claude Code merges it into the user's own entries. After a
paste, the adapter waits up to three seconds for the box to show the message before its
Enter. If the box does not show it, or the screen no longer shows the box, something else
holds the keys. No Enter goes, the agent is stopped as `input_not_taken`, and the Daemon
hands the message to a fresh agent once, as for a message Claude never took. A screen
that has never shown a box gets its Enter as before. A persistent terminal's remote
message waits the same way; there, a withheld Enter leaves the delivery uncertain, which
asks the Operator to go to the terminal, as an unconfirmed delivery always has.

That evidence of a message never taken now leaves out what Claude writes after the
adapter's own stop, such as the notification it queues for each background task the stop
kills. It also leaves out a history entry that is a slash command when the message is
not one. Either had kept every such message from being delivered again; see
[the research note](../research/claude-code-control-surfaces.md#19-a-question-at-the-end-of-a-turn-21321-).

A Stop callback proposes completion; another Operator hook may continue work.
The adapter waits for the native transcript's aggregate Stop outcome, reading
only bounded new bytes. Feedback keeps the same Turn active. An unfamiliar or
missing aggregate never supplies a successful completion; after the native hook
cap plus five seconds it stops the terminal with a translated diagnostic.
This deliberately adds a dependency on an internal transcript format, checked
with Claude Code 2.1.316, instead of treating screen inactivity as completion.

As of 2026-12-08, the adapter skips entries Claude only records
(`queueTranscriptOnly`). They are not work after that aggregate, and they do not hide
an interrupt mark. Claude Code 2.1.321 records a background subagent's
task-notification right after the Stop hooks of the Turn that its handed-back report
woke, and never starts the model on it. Read as new work, it kept the aggregate
unconfirmed until the cap. The adapter then ended the agent and its other running
subagent; see
[the research note](../research/claude-code-control-surfaces.md#18-entries-claude-only-records-21321-).

As of 2026-11-18, foreground completion and process residency are independent.
This replaces the 2026-11-03 rule that kept a Turn working until its background
resources ended. That rule creates a circular wait when a background login needs
an authorization code and the chat reply queues behind that same login. A
verified native Stop now completes the foreground and permits the next prompt;
background work retains the process independently. StopFailure also ends the
foreground. The same rule applies to persistent terminals.

The native Stop registry supplies task and schedule counts. Missing fields or
unfamiliar shapes mean unknown, not empty. Lifecycle hooks supply partial
knowledge until a complete registry arrives. The last child's exit cannot prove
its report has reached the parent. Active or unknown background resources prevent
idle/capacity eviction and automatic Runtime replacement. The Hub shows this
state separately and retains it through stream replay and snapshots.

As of 2026-11-22, a stopped child leaves the count at its SubagentStop. Claude
Code sends that hook, with the same registry as Stop, before it marks the child
finished, so the child's own entry, whose `id` is the hook's `agent_id`, still
reads running; counting it showed a finished child as running for the whole Turn
its report started. The snapshot now leaves that entry out and sets
`report_pending` instead, which retains the process like a task without being
shown as one. The parent's next complete Stop registry clears it. A child that
another Operator hook keeps running is counted again by the next registry. This
replaces the rule that turned an empty lifecycle snapshot into unknown to cover
the same window. The registry fields were read from the Claude Code 2.1.321 binary; see
[the research note](../research/claude-code-control-surfaces.md#11-the-background-registry-in-subagentstop-21321-).

A background report or scheduled wakeup after completion creates an independent
native Turn, including a durable source and identity. It cannot acknowledge or
remove a queued user prompt. If the native input wins a race with already-pasted
user input, the adapter preserves that delivery and waits for its confirmation;
it never pastes again. A native input after a Stop continuation remains in the
unfinished Turn. A verified aggregate also repairs a missed Stop notification,
but only within the current input's transcript boundary. Background status then
remains unknown until a complete snapshot arrives. A stop proposal's missing or
unfamiliar aggregate still has a bounded failure path.

Recovery records a verified foreground completion despite outstanding background
tools. An unfinished autonomous Turn is not replayable input: after process loss
it requires review, with cancellation rather than automatic continuation.
No terminal screen wording, inactivity timeout or display of `done` supplies
successful completion evidence. These fields and native input sources are described in the
[Claude hooks reference](https://code.claude.com/docs/en/hooks#stop-input).

As of 2026-11-04, two corrections follow from Sessions that stalled.
First, Claude Code 2.1.316's terminal ignores a PermissionRequest hook's `allow`
for its plan-exit dialog unless the hook restates the call's input as
`updatedInput`; the hook succeeded, its output validated, and the dialog stayed
up with no one to answer it. The hook now restates the input unchanged, with the
explicitly chosen work mode as before, for owned and observed terminals alike.
Second, owned terminals give their PermissionRequest and Elicitation hooks a
`timeout` of seven days on the hook object, replacing Claude Code's 600 s default,
and the adapter reports that window as its request deadline. An unanswered
Approval no longer ends the terminal at ten minutes; the recovery stop above
applies only once that window, or a lost connection, ends the request. Both were
measured against the real binary with a local model stand-in (see the
[control-surfaces research](../research/claude-code-control-surfaces.md)).
Hooks installed for Terminal-origin Sessions keep the default.

## Consequences

- Native agent questions are available to owned Claude tasks through the same
  hook conversion already used for observed terminal questions.
- Commands and hooks must not be auto-approved to make startup or tests pass.
  The startup folder-trust menu is accepted as explicitly requested by the
  Operator. Other dialogs, including native login and external-import
  confirmations, remain manual; readiness and input confirmation have bounded
  waits. Native gateway or sandbox setup dialogs may also occur before a
  permission hook; the current chat cannot answer them, and the adapter never
  accepts them. The exact Auto opt-in exception is defined by ADR-0022. No Enter
  goes while a dialog holds the keys after startup either; the one such question
  known, Claude's offer to set up auto mode, is turned off in the inline settings. A
  message Claude's transcript shows queued is the one input wait with no deadline.
- Stop sends the native interrupt key but requires a hook or a new transcript
  interruption marker as completion evidence, or, before the first reply, the
  message back in Claude's box. An unconfirmed interrupt ends the process and
  reports the need for a cold resume. Kill reaps the process group.
- Hook cancellation still hands back the decision without inventing allow or
  deny. For owned terminals, an unanswered disconnect or hand-back starts a
  five-second recovery window once no other requests need answers. Native
  continuation or settlement clears it. Otherwise the adapter ends the process
  and reports failure with a cold-resume notice instead of leaving a hidden
  dialog working forever. An Operator interruption retains its existing evidence
  checks. The historical hook deadline remains; the current chat exposes no raw
  native dialog. Observed terminals retain their local answer path.
- This shutdown rule is superseded by ADR-0021: a Node gateway shutdown retains the independent Runtime. Stopping the Runtime ends its owned terminals. Restoring their transcript ID
  is cold recovery. A persistent terminal broker, local attach and a full web
  terminal are separate capabilities and are not claimed by this adapter.
- Native processes the Operator started remain observed through their existing
  hooks. Starting another process on their live transcript is not attachment.
- `node-pty` adds a native build requirement on platforms lacking a prebuild.
  Runtime directories, environment routing, setup and manual checks are recorded
  in SETUP.md and the manual acceptance checks. No Agent SDK is introduced.

## Validation boundaries

The nongated fixtures run real PTYs and real hook processes without a model;
they cover queued input, duplicate hooks, approvals, questions, MCP forms,
interrupt evidence and cleanup. A real Claude input probe blocks every prompt
in UserPromptSubmit before model execution. A real Claude terminal connected to
a local fake Messages endpoint also confirmed Stop-hook continuation, its native
aggregate, and two queued Turns through the actual adapter with MessageDisplay.
In native manual mode, the same probe confirmed a real Bash approval and a native
question answered through the existing hook conversion, for four completed Turns.
No paid model requests were made. These do not prove real provider behavior,
phone delivery or a long parked approval; those remain gated acceptance checks.

The 2026-11-03 folder-trust probe ran real Claude Code 2.1.316 with an isolated
configuration and a fresh temporary git repository, pointing its provider at a
local HTTP fixture. The default adapter confirmed the native trust menu, received
SessionStart, and verified that Claude saved the repository's trust. A second
launch in the same project became ready without trust input. No prompt was
submitted and the local provider received zero requests. Both processes and
their private sockets were removed. Fixture regressions also cover selected No
or Yes, reversed menu order, fragmented/ANSI output, stale redraws, other setup
dialogs, cancellation and the readiness deadline.

The 2026-12-29 probe ran the default adapter with real Claude Code 2.1.316,
2.1.321 and 2.1.355, each with an isolated configuration and a local model
stand-in. A new folder, a repository's subfolder, a linked worktree, the home
folder and a folder whose earlier trust did not cover its permission rules each
became ready and completed a Turn. With 2.1.355 the two wider questions stayed
unanswered until the readiness deadline, and the log named them. The screens are in the
[control-surfaces research](../research/claude-code-control-surfaces.md), §20.
