---
status: accepted
---

# Every conversation opens at its newest, and reads alike

On 2026-12-08 the Boss wrote: 「当前的秘书会话框里面显示的是最旧的消息。我希望和会话里面的逻辑一样，显示最新的内容，并统一这些场景的显示逻辑」

The Secretary's window opened at its oldest message. Its view had only a minimum height, so
its timeline grew with every entry and never scrolled. The page scrolled instead, from its
top. The window's own `list.scrollTop = list.scrollHeight` moved nothing. The Admin's
Secretary shares the code and did the same. A task's conversation opened at its newest end,
followed what arrived, held the line being read and had a round button back. A side chat
followed but had no button and did not always open at the end of a tab switched back to.

## Decisions

The Boss's answers, 2026-12-08:

- **Four conversations, one way:** a task's, a side chat's, the Secretary's and the Admin's
  Secretary's. A task's is the model. IM channels are outside this.
- **The same five behaviours in each:**
  - Every open lands on the newest: opening a task or the Secretary, coming back to it, and
    switching side chat tabs.
  - Within 48 px of the end it follows what arrives, a streamed reply included.
  - Scrolled away from the end, a redraw or an arrival leaves the line being read where it is.
  - Away from the end, a round button brings the newest back. No count of new messages and
    no label.
  - What the Boss sends is shown, wherever the conversation was.
- **Only where it scrolls.** How messages look stays as it is: the Secretary keeps its bubbles,
  a task its transcript.
- **The Secretary's window is laid out as a task's.** Its head and its box stay put and the
  conversation scrolls between them. The scrollbar is at the work's edge, and the words keep
  their measure.
- **Earlier stays a button**, at the top of the conversation. Loading older entries leaves
  the line being read where it was. A task's conversation still reads its whole history at
  once; paging it would need its Leader to answer in pages.
- **Awaiting your call** in the Secretary's window sits above its box, as in a task's: with
  its count, at most half the screen (on a phone 40%, and 55% since 2026-12-25), and scrolling on its own.
- **Writing in a field inside the conversation pauses following.** While the cursor is in a
  field on a Secretary card, what arrives does not move it. The round button shows instead.
  A focused button, such as Copy, does not pause it.
- **At the end, it stays at the end as its room changes:** a phone's keyboard opening or
  closing, the box growing, a file attached, requests docked or answered, the panel beside it
  dragged. A task's conversation did not do this before, and stopped short when a phone's
  keyboard opened.

### Returning to an open Intern tab (2026-12-09)

The Operator requested the closable working tabs of 163 Mail for Interns, Projects
and Leaders. Returning to an open Intern is a continuation of reading, not a new
open: keep the visible message when scrolled back, or follow the newest when at
the end. Closing its tab discards the reading position but keeps the text draft.
The first open, and the Secretary and side chats, still start at the newest.

On 2026-12-11 the Operator kept tabs for Interns only. A Leader or Project opens
from the navigation without a tab, and the tabs an earlier page saved for them are
dropped. Closing the last tab goes back to the list, as a conversation's Back does,
rather than to All Leaders.

On 2026-12-18 the Operator asked that archived Interns leave the tabs too. Whoever
archives an Intern, its tab closes as if closed by hand, except that the page on
screen stays. An archived Intern opens no tab, even while it is shown; restored,
it has one again once it is shown. A connecting page is replayed recent archive
markers in one burst, so the tabs wait for the burst to end and take each Intern's
last marker: one archived and restored since keeps its tab.

On 2026-12-19 the Operator asked that Workspace show the Interns at work or waiting. It
lists them under their Leader and Project (DESIGN.md, Components). An Intern's tab
shows the same state as a dot between its Title and the close button, and none while
the Intern stands by. A change of state never moves a tab or opens one. Opening an
Intern no longer unfolds its Leader in the navigation, because an Intern at work or
waiting is listed there either way.

### Opening one that was found (2027-01-02)

An intern that a search found by what was said in it opens at that sentence, and stays there
while messages arrive until the Boss scrolls on ([ADR-0061](./0061-interns-are-found-by-what-was-said.md)).

## How it holds

`packages/hub/web/threads.js` holds the rule. `createThread({ scroller, list, jump })` gives
each conversation:

- `keep(redraw)`, which measures where the Boss is reading, redraws, and puts them back: at the
  end, or at the same row, found again by node or by its `data-line`.
- `follow()`, which sends the next redraw to the end, on opening and on sending.
- The round button, and a `ResizeObserver` that keeps an end in view as the room changes.

A hidden conversation is never moved; it goes to its end once it is shown and drawn.

`scripts/eslint-page.mjs` adds `boss/thread-scroll`. It fails any other page script that
measures a conversation's end or scrolls to it: a statement that reads `scrollHeight` and sets
`scrollTop` or calls `scrollTo`, or a `scrollIntoView` to `block: 'end'`. A new conversation
cannot scroll in a way of its own, as the Secretary's did.

## Consequences

- `threads.js` is a new file on HQ's list of page files (`packages/hub/src/static.ts`). The
  page therefore needs HQ restarted, by Update HQ, not only its checkout moved forward.
- The page's tests measure no layout. The task conversation's tests drive `threads.js` with
  measured rows. That the Secretary's conversation really scrolls by itself is checked by
  hand.
