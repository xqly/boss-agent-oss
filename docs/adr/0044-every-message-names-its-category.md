---
status: accepted
---

# Every message names its category

Amended by [ADR-0052](./0052-what-an-intern-says-on-its-way-is-not-its-result.md)
(2026-12-24): a category may start switched off, as `progress` does for the channels; the live
draft of output takes `progress`; and frames an earlier HQ named `output` or `agent_turn` are
named again.

[ADR-0029](./0029-a-user-chooses-which-notifications-reach-them.md) gave every message a
channel sends unasked a category, and let a User switch each one off for their channels.
That left gaps. Activity showed everything, by a rule of its own. A channel's replies to
the Operator's commands, the Secretary's messages and edits of cards had no category. No
message said which category it belonged to, so it was hard to know which switch would
silence it. On 2026-12-18 the Operator asked for three things, for Activity and Feishu
alike: every message has a category, each category can be switched on or off, and each
message shows its category. They added a standing rule: every message added later has
one too.

## Decision

- **One list, everywhere.** `@boss/protocol` (`notifications.ts`) holds the categories.
  It keeps ADR-0029's fourteen and adds four:
  - `task`: an intern started, resumed, observed, archived or restored.
  - `leader`: a Leader connected or disconnected.
  - `reply`: a channel's answer to the Operator's own command or tap.
  - `secretary`: whatever the Secretary says in a chat.

  The first two join "Problems and notices". The other two form a group of their own,
  "Answers to you". Each category says where it can appear. Files, the channel's
  greeting, replies and the Secretary exist only in a chat; `task` and `leader` only in
  Activity. Every other category appears in both. Categories are by kind only, never by
  Leader or Project; the overview's scope already narrows Activity that way.
- **Every event is classified, explicitly.** `notificationCategory` names every
  Control Protocol event type and gives it either a category or none, for an event that
  makes no message anywhere. There is no default branch, so a new event type does not
  compile until someone decides which it is.

  Some messages take the category of what they belong to:
  - a request's outcome takes its request's;
  - the live draft of output takes the output's;
  - an edit of a card already sent takes that card's;
  - a file sent with a message takes that message's.
- **Two choices per category.** Each User chooses what Activity shows and what their
  channels send. HQ stores both: `users.notifications_off` as before, and
  `users.activity_off` (schema v21). The page's Notifications view, renamed 通知 in
  Chinese, has one row per category and a column for each surface. A cell holds a
  switch, the word for always, or a dash where the category never appears.

  `PUT /api/v1/notifications/:category` takes an optional `surface`. Every change sends
  `notifications.changed` to the User's streams, so all their open pages follow at once.
  The Secretary can switch either column.
- **What cannot be switched off.** Approvals, questions and forms, and plans to confirm
  stay locked on both surfaces, as ADR-0029 decided: an agent waits on them. Replies and
  the Secretary's messages are locked as well, because each answers something the
  Operator just said.
- **HQ names each frame's category.** The feed sees every event in order. It alone knows
  who started a Turn and what a decided request had asked, so it stamps each frame with
  its category: `category` on events, `leader` on `node.status`. Frames an older HQ kept
  are stamped as they are read back. The page uses the stamp, and classifies its own
  lines, such as a Stop it sent, with the same function. A line with no category is not
  shown.
- **Hidden means gone.** A category hidden from Activity leaves it at once, including
  lines already listed. It lights no unseen dot and makes no page sound. Switching it
  back on shows again whatever HQ still keeps.
- **Every message wears its category.** The label uses the category's short name, the
  same word as its row in the view, so a label leads to its switch.
  - In Activity, a grey chip after the time. Tapping it opens the view at that row.
  - In Feishu, a neutral tag: beside the title of a card that has a header, else at the
    start of the first line. No card gains a header or a line for it, unless its first
    element cannot carry a tag (a heading, a list, buttons).
  - The Secretary's reply loses its bold "Secretary" first line: the tag says it.
  - DingTalk, Telegram and Device push start their text with `[Done]` or `【完成】`;
    DingTalk's title, which its chat list and notification show, starts with it too.
  - A file carries its category. Telegram puts the label in the file's caption; Feishu
    and DingTalk give a file nowhere to show it.
  - The task's own conversation, the Secretary's window and side chats are unchanged.
- **Nothing sends without a category.** Each Connector sends through an outbox
  (`src/outbox.ts`). Its methods require a category and put the label on, and it is the
  only code that calls the platform's sending methods. `pnpm lint` enforces that with
  `boss/message-sends` (`scripts/eslint-messages.mjs`). Device push's payload type
  requires a category. AGENTS.md states the rule.
- **The agent's words cannot forge a label.** Feishu's JSON 1.0 text escaped Markdown
  but not `<`. An agent's words therefore reached the chat as tags: `<at>`, `<font>`, and
  now a label of its own choosing. `escapeLarkMd` writes `<` as `&#60;`, the entity
  Feishu's guide gives.

## Consequences

The Operator can tell where any message came from, and find the switch that silences
it, from the message itself. Activity can be narrowed by the same choice the channels
use, without changing what the channels send.

A new kind of message cannot ship without a category. It takes an existing one if one
fits. Otherwise it adds one, with a short name in every catalog. A new category starts
on, because only what is off is stored. If an agent waits on it, it is locked like an
Approval.

Feishu's documentation does not say whether a card's tag shows in the chat list's
preview or in the phone's notification. A card without a header previews its first
line, which now starts with the label. A card with a header previews its title.

A Node's own Connector labels its messages too. Given no filter, it still sends
everything.
