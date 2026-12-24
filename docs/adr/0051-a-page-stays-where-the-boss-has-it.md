---
status: accepted
---

# A page stays where the Boss has it

On 2026-12-23 the Boss wrote: 「刚刚点击实习生的归档的时候，页面会跳动。这种操作很反人类，我希望所有的页面上，不要出现这种情况。」
and on 2026-12-24: 「另外要保证所有的页面都不会出现操作一下，就弹到最顶上的情况。」

Archiving an intern sent the whole list back to its top. The page had no rule for where a
view stands after a press, and several things moved it:

- A list was redrawn by taking its rows out one by one. The browser may lay out the
  half-empty view on the way, and cuts a scroll that is longer than the view: to its top.
- `focus()` on a control that was drawn anew scrolled to that control.
- Some views emptied themselves while their rows were read again.
- A view that really got shorter near its end moved up by what was gone.
- A view opened again, or loaded again for a new version, began at its top, wherever it had
  been left.

## Decisions

The Boss's answers:

- **An archived row disappears as it did, and the view does not move.**
- **No press, on any view, sends it to its top.**

What follows from them:

- **What was pressed stays where it is on the screen,** for five seconds, or for as long as
  its field is written in. What a press opens, closes or redraws does so around it. If the
  press took it away or sorted it elsewhere, what stood beside it stays. If that began above
  the screen, as a request longer than a phone does, what comes in its place is seen from its
  start: the next request would otherwise begin out of sight.
- **What happens elsewhere does not move what is being read.** Within 48 px of a view's top,
  what arrives there is seen.
- **A view that gets shorter leaves empty room under its last row** rather than move. The
  room goes as the Boss scrolls up.
- **What a press opens past the screen's end is brought into view,** no further than it must.
- **A view, folder or file opened again is where it was left,** by Back or the navigation,
  and so is the page after a reload in the same browser tab. Most of what was on the screen
  says where that is: an intern sorted to the top since does not take the view along. The
  first time, a view opens at its top.
- **A form opened from the bar opens at the view's top, as it did.** Closing it goes back to
  where the view was, unless the Boss has read on past the form.
- **A new badge or password opens under the row it is for,** and what failed is said in the
  row it failed in. Both stood over the list, which had to go to its top to show them. A
  Leader or account just added has its badge or password there still: its form is there.
- **Where one line at a view's top is the only word on a press, it stays in sight:** on
  Settings, Notifications, Agents and Message channels it sticks to the top of the screen.
  At the view's top it takes its room there, as it did.
- **A channel that was removed starts its page anew,** from the top: its settings were all
  the page showed.
- **The row of tabs keeps its height** when the last one closes with its page still open.
- **Conversations keep their own rule** ([ADR-0041](./0041-every-conversation-opens-at-its-newest.md)).

## How it holds

`createPlace({ scroller })` in `packages/hub/web/threads.js` keeps the work, the Admin's
work, the file layer and the navigation. It watches its scroller with a `MutationObserver`
and a `ResizeObserver`, and puts the view back before the screen shows the change.

- It finds a thing again by its `id` or by one of a few `data-` names, so every row that is
  redrawn carries one. A row that stands under another, as a question does, has the other's
  key and a `data-part` that says what it is. A box inside a view with a scroll of its own
  carries a name too, and keeps that scroll. The text of a document and of Help has no names;
  each piece goes by its order in what holds it, which is enough when its width changes.
- An empty `div.place-floor` holds the room down to the screen's end, so the browser never
  finds a scroll to cut.
- `turn(name)` says which view is about to show; `away()` and `back()` go with a form. `said`
  names the line that sticks, which marks no place.
- The rows of a view opened again arrive in parts, not always from the top. Each arrival takes
  it to its place, for ten seconds or until the Boss presses or scrolls.
- Places are kept in the browser tab's session storage as the page unloads. `forgetPlaces()`
  drops them on signing out.
- `reveal(node)` is the one way to bring something into view.

`scripts/eslint-page.mjs` adds `boss/page-place`. In any other page script it fails a
`focus()` without `preventScroll: true`, a call to `scrollIntoView`, `scrollTo`, `scrollBy` or
`scroll`, and an assignment to `scrollTop`.

## Consequences

- The browser's scroll anchoring is off for these scrollers. It does nothing at the top or
  once its anchor is removed, and otherwise would correct the same change twice.
- A row without a name is held only by the nearest thing that has one.
- On Back and Forward a browser scrolls to the element whose `id` the address names, as
  `#nodes` names the navigation's list. The keeper undoes that before the next frame.
- `packages/hub/src/web-place.test.ts` drives `createPlace` with made-up row heights. That a
  real browser stands still, on a phone above all, is checked by hand.
