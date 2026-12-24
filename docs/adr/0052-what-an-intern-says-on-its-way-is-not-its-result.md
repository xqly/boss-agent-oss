---
status: accepted
---

# What an intern says on its way is not its result

On 2026-12-24 the Boss wrote: 「当前的“输出”类型的通知中，太鱼龙混杂了，有些是实际的结果，有些只是念念碎，一两句话，这个类别的通知，还可以精细化一点吗？」

`output` ([ADR-0029](./0029-a-user-chooses-which-notifications-reach-them.md)) took every
piece of text an agent writes: a line between two tool calls, a report halfway through, and
the answer itself. Nearly everything said halfway is a sentence or two, and a Turn's last
words are nearly always its `result`, word for word. So a channel rang for every sentence,
sent the answer as one more output, and followed it with a "Done" that said nothing. The one
switch took all of it or none.

## Decisions

The Boss's answers:

- **What words are is told by their place in the Turn, then by their form.** The last words
  of a Turn are its result. Words before them are `progress` (过程), a new category, when they
  are under 300 characters and hold no heading, list, table or code block. Longer or
  structured words stay `output`: they are worth reading by themselves. No model judges what
  the words mean, so everything that asks gets the same answer (`isSubstantial` in
  `@boss/protocol`).
- **A Turn ends in one message.** `done` or `failed` carries the result in full, and no
  `output` says it as well. Activity tells it once too.
- **`progress` starts switched off for the channels and on for Activity,** for every account,
  those that exist included.
- **Work an agent started itself follows the same rule.** Its results, and what it writes on
  the way that is worth reading, stay `agent_turn`. Its short words are `progress`.
- **One group, "The intern's work",** holds `progress`, `output`, `done`, `failed`, `files`
  and `agent_turn`, in that order. It replaces "Instructions you gave" and "Work the intern
  started itself".
- **Activity keeps one line of progress per task:** the newest words, until the Turn's end
  takes their place. That line lights no blue dot and makes no sound.
- **A line said right before a request belongs to it.** Said just before an Approval, a
  question, a form or a plan, a short line tells what the request is for. It goes at the top
  of the request's card, marked as the intern's words, whatever `progress` is set to. Only
  the call that asks may stand between the two.
- **A Turn may end while the agent's background work goes on.** An instruction of the Boss's
  still gets its `done`, which says how many tasks run on. A Turn the agent started itself
  that only reports in, briefly, is `progress`: the Turn that brings the result will come.
  What goes on is tasks still running and one-time wake-ups the agent set itself. A schedule
  that repeats never ends, so it does not count.
- **A plan is told once, on its card.** The card holds all of it, and keeps it under what
  became of it. The plan used to go out as a message of its own first.

## How it holds

- **HQ names a frame at once, by its form,** because `turn.output` does not say whether it is
  the Turn's last. A short answer therefore arrives as `progress`, a long one as `output`, and
  both again as the completion's `result`. The page folds them (`reduceFeed`): the completion
  takes the live line's place, and that of an `output` with the same words.
- **A channel cannot take a message back, so it waits for what follows.** `TurnWords` in
  `@boss/connector-common` holds each Session's newest words until the next event. More words
  or a tool: they were said on the way. The Turn's end: they are the result. A request: they
  go on its card. After ten seconds they go out as said on the way, since a Turn ends within
  a few seconds of its last words and an agent still going is thinking on.
- **Only the words wait, never the event that brought them.** A standalone Node delivers the
  next event once this one is dealt with, so waiting inside it would hold back the very event
  waited for.
- **`running` on a completion's frame** says how much goes on. An agent's background work is
  reported before its Turn's end, so `NotificationGate`, which sees every event, knows it.
- **Words still being written are `progress`** (`turn.delta`): what they are is known once
  they are whole. Telegram's live draft shows them, and so goes with `progress` instead of
  `output`.
- **The choices already made are kept as they were meant** (`hub.db` v24). `progress` is added
  to what no User's channels send, and to what Activity hides for a User who hid `output`
  there. A result came as `output` until now, so whoever had `done` off and `output` on gets
  `done` switched on.
- **Frames HQ kept are named again as they are read back,** so Activity follows the rule from
  the first start.

## Consequences

- `done` is the switch for the results of the Boss's instructions. With it off, a result is
  only on the page.
- With `progress` on for the channels, each sentence is a message again. Like `output`, it
  comes a few seconds late.
- Only HQ needs the update: what Leaders send has not changed. A Leader's own channel has no
  switches and still sends everything, `progress` included.
- Device push sends no words, so a completion that is `progress` rings no phone, whatever the
  switch says.
- A plan too long for a Feishu card, or one Feishu refuses, shows its start on the card and
  comes whole as a file. Telegram sends one that is longer than a message ahead of its card.
  DingTalk cuts its end, as it does with any long text.
- The rule reads form, not meaning. A short remark that matters, said halfway, is `progress`;
  the last words are the result however short they are.
- Another client of the API that shows both `turn.output` and `result` has to compare them, or
  it shows the answer twice ([Hub API](../hub-api.md)).
