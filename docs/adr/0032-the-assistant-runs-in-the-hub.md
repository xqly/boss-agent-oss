---
status: accepted
---

# The Assistant runs in the Hub, and plans with the Operator in cards

> **Amended 2026-12-22 by [ADR-0049](./0049-each-account-runs-its-secretary-on-its-own-key.md).** Each account's Secretary runs on that account's own DeepSeek key, set in Settings; HQ's one key file is read once, to give it to an HQ's only User, and no account spends another's. `assistant.model` is the default for an account that has picked no model of its own.

> **Amended 2026-12-01.** The Operator renamed the Assistant the Secretary (秘书) on every
> surface: the page, the Feishu chat, Help and what the model calls itself. Nothing it
> does changed. The code, the `assistant` key in `hub.json`, `hub.db`, the frames and
> the routes keep the old name, so no Hub, configuration or stored window needs a
> migration.
>
> **Amended 2026-12-03** by [ADR-0036](./0036-the-secretary-acts-through-its-accounts-api.md).
> The Secretary also reaches everything its account reaches on HQ: it reads further
> through the Client API as that account, and proposes cards of changes — Projects,
> Leaders, channels, notifications, Todos, tasks, HQ's update — that run through the
> page's own routes once the Operator confirms them. After any confirmation but a
> steps card's Start, it hears what the card did and answers on its own. A card that
> shows or takes a secret is confirmed on the page only. It still decides nothing and
> picks no permission Mode.
>
> **Amended 2026-12-03** by [ADR-0037](./0037-the-secretary-drafts-answers-and-modes.md).
> It may draft answers to what waits on the Operator, which only their Send gives, and
> put a permission Mode on a step or a task, never `bypassPermissions` or `full-access`.
> The Admin gets a Secretary too, for accounts and HQ.
>
> **Amended 2026-12-08** by [ADR-0039](./0039-the-secretary-does-what-the-page-does-at-once.md).
> The Secretary runs HQ itself. What the page does in one tap it does at once when the
> Operator's own words ask for it, kept as a record; interns get only the work inside a
> Project, and nothing else the model reaches sends a command.

The Operator wanted Boss Agent to plan with them. They send a requirement in their own
words. Something works out what it is for, splits it into a few coarse steps and
sends each step to the right Node, Project and agent. The agent there writes the
detailed workflow for its own step; the Operator reviews it; the agent carries it
out. The requirement is kept as a Todo.

The Assistant of ADR-0013 was the obvious place, and it was idle. It lived on its
own DeepSeek Harness page, which the Operator had used once; it started one task per
confirmation, could not start Codex in plan mode, could not see Todos, and the dsh
approval card it confirmed through never showed the prompt about to be sent. The
Operator works from the Hub page and Feishu, and asked for the Assistant there. Asked
what DeepSeek Harness brought that the Hub could not, they said they only needed an
agent.

## Decision

**The Hub runs each User's Assistant itself.** `packages/assistant` holds a loop that
calls DeepSeek's Anthropic-compatible Messages API with plain `fetch`, the tools the
model is offered and its persona. The Hub gives it, per User, ports to read that
User's fleet (`fleet-view.ts`) and to open cards (`assistant-host.ts`). There is no
dsh process, no password on disk and no second page: the Assistant reads as the User
it serves, and its key is `~/.boss/deepseek.key`. `deepseek-flash` is the default
model; measured, it split real requirements as well as `deepseek-v4-pro` at a third
of the latency ([research note](../research/deepseek-anthropic-api.md)).

**One window per User.** The Assistant's conversation never ends and has no list of
past ones. The page's Assistant view and, later, the Feishu bot chat show the same
window. A request carries only its newest whole turns within a budget; what the model
needs from before, it reads with its tools. One turn runs at a time; a message sent
meanwhile waits and is answered by the next turn, never inserted between a tool call
and its result.

**Two levels of planning.** The model proposes coarse steps; it sees no code. Each
step names a Node, a Project there, an agent, an approach and the prompt the agent is
sent. The approach is `plan`, where the agent first writes a plan the Operator reviews
in today's plan card (ADR-0020), or `direct`. The Assistant picks it per step, shown
on the card.

**A card per requirement, and nothing runs until Start.** A proposal becomes a card,
numbered per User so it can be named in words; several can be open at once, and a
revision replaces only the card it names. On the page every field of a step can be
changed and a step removed. Start is the Operator's act, on their own route: it files
the card as a Todo, its title the card's summary and its notes the Operator's words,
and starts every step. A plan step starts Claude in its `plan` mode, or Codex with its
`plan` work mode. Each step's Session id is fixed by the card, so a retried Start, or
a Retry of a step whose Node was offline, reaches the same Session. Cards that send a
follow-up to a task, stop its Turn or end it are confirmed the same way.

**The Assistant never chooses permissions.** No tool input carries a permission Mode.
A direct step runs in the Project's usual one, managed Claude's Auto (ADR-0022) or
Codex's own default, which the card names; Full Access and Bypass are the Operator's
to pick on the card.

**Waiting items are answered in the window.** The plans, Approvals, questions and
forms of tasks started from cards show in the Assistant's window, with the page's
own controls, each answering its own request.

**It still decides nothing** (ADR-0013). It cannot answer an Approval, a
Clarification, an Elicitation or a plan, and nothing can configure it to.
`scripts/check-seam.sh` refuses the decision words in its code, and refuses any
command — `session.create`, `prompt.submit`, `turn.interrupt`, `session.kill`,
`registry.send`, and the functions that start or confirm a card — in the code the
model reaches: `packages/assistant`, `fleet-view.ts` and `assistant-host.ts`. Only
`assistant-cards.ts` sends, from the Operator's Start, Confirm and Retry.

**No automatic ordering.** When one step must wait for another, the model proposes
the first and says what follows. When the Operator says to continue, it proposes the
next steps for the same Todo.

## Consequences

- ADR-0013 is superseded where it put the Assistant in DeepSeek Harness, made it sign
  in with a password and left the Hub unchanged. Its "decides nothing" stands, now
  enforced on the Hub's side as well.
- ADR-0026 is amended: a Todo also holds the steps the Operator started from a card,
  each linked to its Session as ADR-0026 foresaw, by the Operator's Start.
- `hub.db` v13 adds the window's entries, the cards, the Todo steps and their links. A
  link goes with its Node; the step stays.
- **The window is the Secretary's log** (amended 2026-12-03). The entries already hold
  everything the model read and wrote, so its diagnostics are stored beside them rather
  than in a second log: each context names the model and HQ build, each reply carries
  its round, duration, stop reason, usage and the history its request held, and each
  tool result its duration and outcome, in a `trace` the model is never sent. No
  migration was needed, and the log lasts exactly as long as the conversation. The page
  shows each Operator message's turn id as its debug ID; `boss hq secretary-log <id>`
  prints that turn on HQ's machine, with HQ's log lines that name it.
- Frames `assistant.changed`, `assistant.delta` and `assistant.activity` go live to
  the owner's streams only and never into the feed, as `todo.changed` does.
- **Data leaves for DeepSeek.** What the Assistant reads to answer — Node reports,
  Projects, task titles and history, agents' replies, Todos — is sent to DeepSeek,
  as it was from the dsh page. SETUP and Help say so. Agent-written text reaches the
  model as data; the Operator's Start on each card remains the defence.
- **Tokens cost money and every ordinary User spends the Hub owner's key.** The Admin
  has no Assistant. Tests run against a scripted model and spend none.
- **Feishu.** A Hub-hosted Feishu chat reaches the window through `AssistantAccess` (`packages/protocol/src/assistant.ts`), which the composer lends as it lends file access. While the Hub can run the Assistant, typed text goes to it. The Assistant's reply and cards come back to the surface that asked, and every later change to a card redraws it there. Start, Confirm and Dismiss are buttons, with `/confirm <card>` as the typed fallback. The chat then starts no task of its own (ADR-0005, amended).
- The DeepSeek Harness page ran until the Hub's Assistant passed acceptance; then it,
  `packages/assistant-dsh` and `packages/hub-client` were removed. A Hub's
  dependency check no longer installs dsh or asks for the Node 24.9 dsh needed:
  a system Node 22.13 or newer will do, as on a Node.

## Considered and rejected

- **Driving dsh from the Hub over ACP.** It is dsh's stable protocol, with sessions,
  cancel and permission requests, but it means a resident Node 24 process of about
  300 MB beside the Hub, a profile layer of dsh's own to maintain across its
  pre-releases, and none of dsh's other features in use.
- **The Assistant writing the detailed workflow.** It sees no code; the steps would be
  guesses. The agent in the Project writes them in its own plan mode.
- **Starting plan-mode tasks without a card.** A wrong Node or Project would show only
  once the agent had spent its tokens, and ADR-0013's one confirmation per write
  would go.
- **A Hub scheduler that starts the next step when one settles.** Settled is not
  succeeded; the Operator says continue instead.
