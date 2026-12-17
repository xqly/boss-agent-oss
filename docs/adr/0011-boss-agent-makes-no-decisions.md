---
status: accepted
---

# Boss Agent makes no decisions

Every allow, deny, answer and "ask me first" belongs to one of two parties:

- **the agent**, through its own permission mode and its own settings;
- **the Operator**, through a live answer, a Mode picked for a task, or a limit they configured themselves.

Boss Agent carries requests between the two. It never takes either party's place.

Until now Boss Agent made decisions of its own in several places, and they looked like conveniences:

- **It invented four Modes**: manual, auto-edit, plan and full-auto.
  - It translated them into each agent's settings.
  - On Claude Code, "full-auto" was `acceptEdits` plus an emptied ask-list.
  - On Codex, "plan" was an approval-and-sandbox pair that Codex's own menu does not offer.
- **It injected its own ask-list into every Claude Code Session**, and that list outranked the mode Claude was in.
- **It filled in Codex's defaults** with its own choice of policy and sandbox.
- **It answered on its own in fallbacks**:
  - it denied "to be safe" when a decision could not be rendered;
  - it turned "Allow for session" into a one-time allow when the agent had offered no session scope;
  - it cancelled a form it could not fill in;
  - it sent a deny when the Operator dismissed an Approval without deciding.

Each of those is Boss Agent deciding something that was not its to decide.

## Decision

**Boss Agent relays. When it cannot relay, it gives the request back to the agent unanswered.**

**Managed Claude policy (2026-11-07).** ADR-0022 supersedes this ADR's
unfiltered-list and inherited-default rules for Daemon-origin Claude only. The
Operator selected Auto as the fixed managed default, removed Manual from managed
selection and chose `acceptEdits` only when native metadata explicitly says the
selected model cannot use Auto. Terminal-origin Claude and every Codex rule below
remain unchanged.

### A Mode is the agent's own

A task's Mode is one of its agent's own permission modes or presets, under the agent's own name. Each Agent Adapter lists its agent's Modes. The Node publishes those lists in `projects.result`, and every surface shows the chosen agent's list and nothing else.

Claude Code (`claude --help`, 2.1.283) receives the Mode verbatim as `--permission-mode`:

| id | label |
|---|---|
| `manual` | Manual |
| `acceptEdits` | Edit automatically |
| `plan` | Plan |
| `auto` | Auto |
| `dontAsk` | Don't ask |
| `bypassPermissions` | Bypass permissions |

Codex receives its native permission preset as `approvalPolicy`, `sandbox` and,
for Approve for me, `approvalsReviewer`:

| id | label | approvalPolicy | sandbox | approvalsReviewer |
|---|---|---|---|---|
| `read-only` | Read Only | `on-request` | `read-only` | inherited |
| `auto` | Default | `on-request` | `workspace-write` | inherited |
| `approve-for-me` | Approve for me | `on-request` | `workspace-write` | `auto_review` |
| `full-access` | Full Access | `never` | `danger-full-access` | inherited |

**Automatic review (2026-11-02).** Approve for me follows Codex's own
`--approve-for-me` preset, checked against 0.166.0. Codex reviews requests at its
sandbox boundary and makes the approval decision. Boss Agent sends that reviewer
selection on both thread creation and resume, independently of work mode, model
and reasoning effort. The original three presets keep their reviewer inheritance.
For managed Codex Sessions, global Boss Agent permission hooks hand back unanswered
before parking anything: native review runs first, and only a later native human
request becomes a permission card. A hook's presence must not replace the
Operator's selected reviewer with Boss Agent's manual approval path.

**No Mode picked means no Mode sent, except for managed Claude (ADR-0022).**
- Claude Code gets no `--permission-mode`, and Codex gets no policy, sandbox or reviewer override.
- The agent runs in whatever its own settings say. Surfaces call this "Agent default" instead of leaving it blank.

The Node reads a typed Mode loosely: `accept-edits`, `acceptedits` and `acceptEdits` are the same Mode. It refuses a word that is not one of the agent's Modes, and says which ones are. That is input validation, not a decision. Connectors keep no list of Modes, so any `--word` flag is passed through for the Node to read.

**Work modes and conversation overrides (2026-11-01).** Codex's native work modes
are distinct from those permission presets. The web page labels its permission
presets **Permissions** and uses **Mode** for native default/plan work modes. The
protocol preserves `mode` for permissions and adds `work_mode` for how the agent
works. Selecting plan sends Codex's native collaboration mode with its built-in
instructions, never an invented permission-and-sandbox pair. Existing Sessions'
permission presets retain their meaning.

The Operator may also select a model and reasoning effort for a conversation.
Codex supplies its available models and model-specific efforts through read-only
metadata discovery. No model list or effort ceiling is imposed by Boss Agent. Explicit
choices are persisted and restored; missing choices stay missing and use the
existing Project, Node and agent defaults. Configured values are kept separately
from the model the agent actually reports.

Outside ADR-0022's managed Claude policy, Boss Agent does not filter the list for what
the machine can run. Claude Code still refuses `bypassPermissions` as root.

### No rules are injected

A Daemon-origin Claude Code Session gets hooks in its inline settings and nothing else: no `permissions` block. Which requests stop for a human is up to the mode and the user's own Claude Code settings. The `ask` keys in Boss Agent's config are gone. A config that still has them loads, logs that they are ignored, and `boss doctor` says so.

### Hand back instead of answering

| Where | Before | Now |
|---|---|---|
| The hook gets a decision it cannot render | deny, "to be safe" | abstains |
| "Allow for session" where the agent offered no session scope | allowed once | not offered on any surface. The Node refuses it (`notice.decisionNotOffered`) and the Hub API answers 422, so the Approval stays pending |
| A form that is incomplete, or an allow with required fields | cancel, or accept `{}` | the hook abstains |
| A Codex request Boss Agent cannot map | cancel | JSON-RPC error |
| No surface can take a parked request | deny, "Boss Agent cannot forward" | handed back |
| The Operator dismisses an Approval without deciding | deny | `daemon.hand_back`: the hook abstains, and Codex gets an error |

**How a hand back reaches each agent:**
- **Claude Code**: the hook abstains. Claude Code then applies its own rules, as if Boss Agent were not there.
- **Codex**: Boss Agent returns a JSON-RPC error.

The Daemon closes the hook's socket after a hand back, so a hook older than this change abstains too, on EOF.

`session_scope` on an Approval says whether the agent offered a session-scoped allow:
- **Claude Code**: a `destination: 'session'` permission suggestion.
- **Codex**: `acceptForSession`.

An older hook sends no `session_scope`, and the Daemon reads its absence as true.

### What stays, and why it is not Boss Agent deciding

- **`approvalHardCapMs`** (default: none). The Operator configures it ahead of time, so it is their decision made in advance.
- **The Clarification answer inside a deny's message.** That deny is how the Operator's answer is delivered, not a verdict on anything.
- **Warning styling on the Hub for `bypassPermissions` and `full-access`.** It is display only. Every Mode is offered on the same terms.
- **Asking the agent's own titler for a task Boss Agent started** ([ADR-0021](./0021-tasks-are-titled-by-their-agents-own-titler.md)). It answers, filters and pre-empts nothing, and the words are the agent's. It spends one small model request, so `agent.titleTasks` lets the Operator turn it off.

## Measured

On 2026-09-30, Claude Code 2.1.283 was run headless:
- with `--permission-prompts none`;
- with inline settings holding only a `PermissionRequest` hook, which logged each request and abstained;
- with an isolated `CLAUDE_CONFIG_DIR` that held nothing but the gateway environment.

Each run asked for one Write and one Bash `touch`.

| Mode | Write | Bash |
|---|---|---|
| none sent (`default`) | reached the hook; not run after the hook abstained | reached the hook; not run after the hook abstained |
| `manual` | reached the hook; not run after the hook abstained | reached the hook; not run after the hook abstained |
| `acceptEdits` | ran, unasked | reached the hook; not run after the hook abstained |
| `auto` | ran, unasked | ran, unasked |

This overturns what ARCHITECTURE §4.1 used to say. That section said the hook only fires when something in the settings asks, and the injected ask-list existed because of it. With no rules at all, the hook still fires wherever the mode would have asked a human. That makes the ask-list unnecessary as well as a Boss Agent decision.

The `auto` run went through an `ANTHROPIC_BASE_URL` gateway on Opus 5.5, so auto mode does not depend on a first-party login. In the same run the model declined a `curl … | sh` by itself, so the run shows nothing about how auto mode's classifier handles a risky command.

## Consequences

- **An unpicked task runs in the user's own mode, except managed Claude.**
  - Before this change, a Claude Code task started with no Mode always asked before edits and commands.
  - Now it runs in whatever the user's Claude Code settings give as the default mode, and that could be `auto` or `bypassPermissions`.
  - ADR-0022 now overrides this for Daemon-origin Claude: Auto is persisted, or
    `acceptEdits` when the selected model explicitly reports Auto unsupported.
- **A handed-back request follows the agent's own rules.** Headless Claude Code with no one to ask does not run the tool, as measured above. Codex handles the error its own way.
- **Existing tasks are migrated.** EventLog schema v5 renames the Modes of existing tasks, and only where the old Mode sent exactly one native setting:
  - Claude `manual` → `manual`, `plan` → `plan`;
  - Claude `auto-edit` and `full-auto` → `acceptEdits`, since that was the only mode either one passed;
  - Codex `auto-edit` → `auto`.

  Every other old Mode becomes "Agent default", including Codex's old `plan`, which was a pairing Codex does not offer. A resumed task therefore runs either in the one native mode its old Mode used to send, or in the agent's own default.
- **Unknown flags are no longer refused by Connectors.** A mistyped flag such as `--codx` becomes a Mode word, and the Node refuses it and names the Modes the agent has.
- **The Hub API accepts any non-empty string as `mode`.** The Node validates it. The API gains `modes` in the Projects response and `session_scope` on Approvals, and answers 422 for an allow-for-session the agent did not offer ([hub-api.md](../hub-api.md)).
- **New Boss Agent features must pass one test.** Anything that would answer, filter or pre-empt a request on the agent's or the Operator's behalf needs an Operator setting, or it doesn't ship.
