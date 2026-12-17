---
status: accepted
---

# The Secretary runs HQ itself, and does at once what the page does in one tap

> **Amended 2026-12-08**, the rest of the page's reach, as decided here.
>
> - The Secretary marks a new report read, adds a Todo, stops a channel's scan, and
>   checks what an HQ update would bring (`hq.check`), all at once.
> - `hq.update` may name the commit that check showed.
> - A message may carry a model, effort, Codex work mode or skill.
> - A step may carry a model, effort or skill. `hub.db` v19 keeps them in
>   `todo_steps.options`, so a Retry starts the step the same way. The page's step editor
>   shows them, and Start sends them back.
> - Withdrawing a request is a drafted answer, `withdraw`, which Send turns into the page's
>   Cancel.
> - Its reads gain:
>   - in waiting requests: deadlines, whether the task runs in a terminal, what each option
>     means, a form's message and server;
>   - new reports as a list of their own;
>   - in a task's history: turn times and costs, files, who decided;
>   - knowledge state and default Modes per Project;
>   - an agent's skills and a coarse curve of each metric;
>   - for a channel: its chat account, last check, field labels, scan state;
>   - fuller Activity, scoped by Leader or Project;
>   - Todos with notes and times, a hundred at a time;
>   - Help in the Boss's language, filled in as the page fills it.

On 2026-12-07 the Boss told the Secretary 「把当前没有归档的终端实习生给我归档了吧」,
then 「来源是终端的实习生」. The Secretary could not tell which tasks came from a terminal.
`list_tasks` left out the page's Origin column, and it cut the list mid-row after 17 of
the 40-odd tasks. So it proposed a steps card: an intern in the boss-agent Project was
to query HQ's database. On 2026-12-03, asked to create a Project, it had likewise put an
intern on a card. Each time, what its own tools did not reach went to an intern.
Its persona called that its main job, and every turn replayed days of conversation
that did the same.

The Boss answered:

- What is on HQ is the Secretary's alone. Interns do not do it.
- The Secretary reads everything and does every operation the Boss can on HQ.
- It never reaches into a Project's details, such as code or configuration. It has no
  say over what the interns do.
- What it can do itself, it does instead of proposing it.

They settled the details over three rounds, taking every default offered.

## Decision

**HQ is the Secretary's, and a Project's inside is the interns'.** Everything the
account reads or does on HQ's page the Secretary reads and does with its own tools.
That covers Leaders, Projects and their knowledge, tasks, their archive and messages,
Todos, channels, notifications, which Terminals are open, and HQ's update. It never
hands HQ's work to an intern on a steps card, nor to a command.

Interns do the work inside a Project's folder. The Secretary dispatches that work on a
steps card the Boss starts, as before, but neither does it nor decides it:
- An answer to an Approval, a question, a form or a plan stays a draft the Boss sends
  (ADR-0037), and so does withdrawing one.
- A permission Mode stays on a card.

This is a division of the work, not a lock. An intern developing Boss Agent itself may
still read HQ's data.

**What the page does in one tap, the Secretary does at once, when asked.**
`do_actions` makes the changes the Boss's own words ask for, as their account, through
the page's own routes. It offers only the types the catalog marks `direct`
(`packages/assistant/src/actions.ts`):
- archiving and restoring a task, messaging it, halting it;
- its model and effort, a side chat, taking over its message box;
- editing and ticking a Todo, and retrying a step;
- making a folder, adding a Project, writing or editing its knowledge;
- opening a Terminal, a notification category, testing a channel;
- from the page alone, saving or restarting a channel (from a chat, that could be the
  very chat asking);
- for the Admin, enabling an account and the update permission.

What the page asks the Boss to confirm stays a card even when they ask for it:
- letting an intern go, a recovery, a Mode;
- deleting a Todo or a step, removing a Project or a Leader;
- a new badge, a Leader's or HQ's update;
- closing a Terminal, removing a channel;
- initializing knowledge the Boss edited.

So does anything that shows or takes a secret, and any change the Secretary thinks of
itself.

**The Boss's words are checked.** `asked` must be words from one of the Boss's own
messages of the last 24 hours. The check ignores spacing, punctuation and case. If they
are not there, HQ refuses and nothing runs. "Only what they asked for" therefore does not
rest on the model alone.

**Each call is a record.** HQ keeps it with the cards: an `assistant_cards` row of kind
`actions`, with `direct: true` in its body, never open, numbered with the cards. It holds
the changes, the quoted words and each change's result. The page and the Feishu chat show
it as Done #N (已办 #N).

The changes run one after another, each through `runAction` as a confirmed card's do.
Unlike a card's, each runs on its own: one that fails stops none of the others. HQ stops
starting more after two minutes, or on Stop, and marks the rest as not made. At most 100
changes go in one call, and at most one that finishes later, last.

The model gets every result in the same call, so nothing wakes it again. A change that
finishes later, such as a Project's knowledge, is watched, and its end wakes the
Secretary as a card's does. To undo, the Secretary makes the opposite change, at once or
on a card.

**It reads the Interns list the page shows.** `list_tasks` lists every live task, and
each online Leader's ended tasks that are not archived, merged from their history as the
page merges them.

A row carries the page's columns, and the rest only when it applies:
- always: origin (`terminal` or `boss_agent`), folder, Repository, model, effort, Mode;
- when so: new_report, cold, what waits, a plan, detail, recovery, background work,
  archived.

It filters by Leader, state, origin, Project, Repository, cold and new report, in the
page's order. Rows are packed whole under 24,000 characters; `more` counts the rest.

A result the Boss has not read is a new report on a settled task, not a parked one. The
page shows it parked so it is seen, but nothing there waits on the Boss.

**It is sent the last day.** A request carries the conversation of the last 24 hours,
and at least its newest three turns. Older turns taught by example: they handed HQ's work
to interns and used the names from before the rename. What is needed from them, the
Secretary reads again.

**A command only checks.** `propose_command` stays for read-only checks on a Leader, and
the Boss still presses Run on the exact words. A fix goes to an intern.

## Consequences

- ADR-0032's "nothing the model reaches sends a command" and ADR-0036's "every change is
  a card" are amended.
- `scripts/check-seam.sh` names `packages/hub/src/assistant-direct.ts` as the only way
  from the model to a change. It checks that the file checks `isDirect`, and that it
  starts no steps, sends no answer and runs no command or route of its own.
- ADR-0013 stands: the Secretary decides no Approval, question, form or plan.
- No `hub.db` migration and no Leader update: HQ alone changes.
- `AssistantCardSummary` gains `direct` and `asked`, and the Feishu connector shows a
  record when it is made.
- Help, `CONTEXT.md` and `SETUP.md` say what the Secretary does at once and what it
  still proposes.

## Considered and rejected

- **Keeping every change on a card, with the Secretary proposing it rather than handing
  it on.** The Boss asked that what it can do itself be done.
- **Letting it act on its own initiative.** A change it thinks of stays a proposal.
- **A filter refusing steps or commands that touch HQ's data.** Developing Boss Agent
  legitimately reads it. Complete reads and the persona carry the rule instead.
- **A direct call's first failure stopping the rest, as on a card.** The Boss asked that
  one failure stop none of the others.
- **A stronger model.** The failures came from missing reads and the persona, not the
  model. deepseek-flash stays, and is measured again after this.
