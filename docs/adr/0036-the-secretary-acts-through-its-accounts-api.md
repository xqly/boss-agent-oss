---
status: accepted
---

# The Secretary reaches what its account reaches, through the Client API

> **Amended 2026-12-22 by [ADR-0049](./0049-each-account-runs-its-secretary-on-its-own-key.md).** Each account's Secretary runs on that account's own DeepSeek key, set in Settings; HQ's one key file is read once, to give it to an HQ's only User, and no account spends another's. `assistant.model` is the default for an account that has picked no model of its own.

> **Amended 2026-12-03** by [ADR-0037](./0037-the-secretary-drafts-answers-and-modes.md):
> it also drafts answers and permission Modes, and the Admin's account has a Secretary.
>
> **Amended 2026-12-08** by [ADR-0039](./0039-the-secretary-does-what-the-page-does-at-once.md):
> not every change is a card. The changes the page makes in one tap the Secretary makes
> at once when the Operator asks, each on its own, and HQ keeps them as a record; what
> the page asks to confirm, and anything it suggests itself, stays a card.

The Operator asked whether the Secretary could see every Boss Agent interface,
creating Projects included. It could not. It read Leaders, Projects, tasks, waiting
requests, Todos and Project profiles, and proposed steps, follow-ups, halts and
dismissals (ADR-0032). Project management, Leader management, message channels,
notifications, HQ's own status and update, Terminals, files, archives, side chats and
a task's settings were out of its reach: a requirement for work in a folder that was no
Project yet could only end in "add it on the page first". The Operator asked for all of
it, and settled the rules on a phone in four rounds on 2026-12-03.

## Decision

**The Secretary acts as its account, through the Client API.** Inside HQ, a request can
be made to the same router the page uses, carrying an account rather than a token
(`packages/hub/src/api-internal.ts`). The account rides on the request object under a
symbol, which nothing arriving over the network can set, and every check that re-reads
the caller re-reads that account from the store, refusing it once disabled. Sign-ins,
push devices and the Secretary's own routes refuse such a call. Everything the
Secretary reads beyond its lists, and everything a confirmed card changes, goes this
way, so it is checked exactly as the page's request is, answers as the page's does,
and can do nothing the account cannot: another User's Leader answers as one that does
not exist, an Admin-only route refuses a User.

**Reading needs no confirmation.** New tools read one Leader in depth (`read_leader`:
its report, service log, resource history, the Operator's Terminals there, folders,
what an agent offers, its update), files on a Leader (`read_files`), the account
itself (`read_account`: channels, notifications, HQ's version and update, Activity)
and the page's Help (`read_help`); `read_task` adds a task's settings, pull requests,
background tasks and side chats, `list_tasks` archived tasks, and `list_cards` one card
in full with what it did. The model-reachable code is handed a GET and nothing else;
the seam check refuses the internal router, write methods and the card executor
there.

**Every change is a card the Operator confirms.** `propose_actions` proposes a card of
changes for one requirement: archive, restore, settings, side chats, recovery and the
message box of a task; Todo and step edits; adding and removing Projects, making
folders, initializing and rewriting a Project's profile; adding and removing Leaders, a
new badge, a Leader's update; opening and closing a Terminal; saving, checking,
reconnecting, removing and scanning a message channel; a notification category; HQ's
own update. The Hub checks each change against the account when it is proposed — a
Node that is the User's, a task, Todo or Project that exists, a permission the account
has — and again when it is confirmed. Confirm takes the card first, so two taps run it
once, then runs the changes in order through the routes; the first that fails stops
the rest. A card holds at most one change that finishes later, and it comes last.

**A secret never passes through the model.** A card that shows a secret — a new
Leader's badge, a new badge — or takes one — a channel's credentials — is confirmed on
the page only, and so is anything that restarts or removes a channel, which could be
the chat confirming it. The Operator types a channel's secret fields on the card; they
go with the confirmation, straight to the channel's save, and are never stored. A badge
HQ shows comes back only in the confirmation's answer: the page shows it where adding a
Leader does, once; the card's outcome records only that it was shown. The Secretary
never reads secret files: `packages/hub/src/secret-paths.ts` withholds keys, tokens,
credentials and the folders that keep them, judged on the path asked for and on the
path the Leader resolved, so a link to a secret is one. Everything a tool returns, and
every event, passes `packages/assistant/src/redact.ts` before the model reads it or
hub.db stores it, masking Boss Agent's tokens, private keys, common API key shapes,
URL credentials and values named as secrets. Masking is a heuristic behind the
deny-list, not a promise.

**The Secretary hears what a card did, and answers on its own.** A confirmed card's
result is stored as an event that wakes the Secretary, as an Operator's message does,
answering at the surface the Operator confirmed from: it reports in a line or two, or
proposes the next card. A change that finishes later — a Leader's update, HQ's own, a
Project profile, a channel set up by a scan — leaves the card running; a watcher looks
at it every few seconds as its owner's account and settles it once it is final, or
after two hours. Each result is stored under a key, so it wakes the Secretary once
however often it is seen; a restarted HQ settles what it left mid-confirmation, marks
the change that was running then as unknown and runs nothing again. Starting a steps
card still wakes no one: the steps report through their tasks.

**Terminals stay private** (ADR-0024, amended). The Secretary may read which Terminals
a Leader has — their id, folder and what runs in each — and a card may open or close
one. Nothing in its packages attaches to a Terminal, types into one or reads what it
shows; the seam check refuses that vocabulary there.

## Consequences

- ADR-0032 is amended: the Secretary also manages HQ for its account, every change on a
  card; a confirmation wakes it. ADR-0024 is amended as above. ADR-0013 holds: the
  Secretary still answers no Approval, question, form or plan, and picks no permission
  Mode.
- `hub.db` v17 rebuilds `assistant_cards` to admit the card kinds `actions`, `answer`
  and `command` and the state `running`, and adds `assistant_entries.wake`. Nothing
  references the table, so the rebuild cascades nothing; a Hub rolled back past v17
  cannot read the new kinds.
- **More data leaves for DeepSeek**: service logs, file contents, resource history,
  channel status and Activity, besides what ADR-0032 named. Secrets are withheld and
  masked as above. SETUP and Help say so.
- **Every confirmation spends a turn** of the Hub owner's key.
- A channel's restart or removal, and anything with a secret, cannot be confirmed from
  a chat; the chat says to confirm it on the page.
- The page's Help and the Feishu card gain the new card's lines; Telegram and DingTalk
  still show no Secretary.

## Considered and rejected

- **Moving each route's logic into functions the cards call.** The routes hold most of
  their checks inline; extracting them doubles the paths to keep in step, and a card
  could drift from what the page does. Calling the router as the account cannot drift.
- **Running reversible changes without a card.** The Operator chose one rule for every
  change; batching keeps the taps few.
- **Letting the Secretary type a secret.** Whatever the model reads leaves for DeepSeek
  and lands in hub.db; the page takes secrets instead.
- **Reading Terminal screens or typing into Terminals.** Their contents cannot be
  screened for secrets, and ADR-0024 keeps them on the page. Running a command is a
  separate, confirmed card (later work), not a Terminal.
