---
status: accepted
---

# The page draws its own lists

On 2027-01-02 the Boss wrote: 「当前的网页和app的下拉框，选项框很丑，给我优化一下」. The drop-downs and the boxes of options, on the page and in the app, are ugly.

Only the closed box was the page's. A select opened the system's own list: another font, other sizes, other colours, and on a phone a dialog over a dimmed screen. Checkboxes and radios were each system's too, a question's options stood in a frame inside the card's frame, and what the page did draw itself (the account menu, a phone's ⋮, the skills under a `/`) came in three looks.

## Decisions

The Boss asked for the result and left the rest open.

### How it looks

- **What opens over the page is one thing everywhere:** the same panel, rows, light and tick for a select's list, a menu and the skills. [DESIGN.md](../../DESIGN.md#lists--menus) has the sizes.
- **Checkboxes and radios are drawn by the page,** and a question's options are rows in no frame, each pressed anywhere and filled once it is chosen.
- **A list says each choice once.** What only names an empty select (*Choose a Leader*) is not offered in the list. A conversation's model, effort and permissions listed the present one twice, first as what it keeps and again in the order; it now stands in the order alone, and choosing it still keeps it. To a Leader the two were the same already.

### How it behaves

- **One row is lit, and Enter takes that one.** A browser leaves the keyboard's row where it was while the mouse lights another, so Enter took a row that did not look chosen. The mouse now moves the keyboard's row with it. This is how a permission mode is picked, so the two must not differ.
- **A press anywhere on a select's label opens its list,** and another closes it. Escape closes the list and nothing under it.
- **On a phone Back closes an open list first,** as it does any layer ([ADR-0053](./0053-a-phone-has-a-layout-of-its-own.md)).
- **News leaves an open list as it is.** Some arrives every few seconds, and a view that is drawn anew would take its selects, and the open list, with it.

## How it holds

- **Selects stay selects.** CSS's `appearance: base-select` lets the page draw the list of a real one (Chrome and Android's WebView from 135, Safari from 27). The keyboard, typing to a row, screen readers, forms and `change` are still the browser's. Elsewhere the system's list opens from the same closed box, and nothing else differs.
- **The list is placed by CSS alone** (`::picker(select)` in `app.css`), by anchor positioning. Chrome tries five places after the first and no more, so the last two, for a list too long for either side, are the ones that scroll.
- **`packages/hub/web/choices.js`** has what CSS cannot do:
  - `setChoices(select, options, value)` leaves equal options alone, and otherwise keeps the lit row lit.
  - `afterLists(root, draw)` holds back the drawing of a view while a list in it is open, and then draws the last of what came.
  - `wireLists(doc, layers)` opens and closes by the label, moves the light and gives the phone's Back its step.
  - `closeList()` closes an open list before the view under it goes. A select that is hidden while its list is open has it open again when it is shown. There is no call to close one, but a list is a popover, and opening another popover closes it. Taking the look away from the select (`appearance: none`) closes it as well, but Chrome then opens the next list without the focus in it, and Back misses it.

## Consequences

- **Whoever adds a select** gives it its options with `setChoices`, or draws its view through `afterLists`.
- **HQ serves a new file,** `choices.js`, so this needs Update HQ and not only a checkout's fast-forward. The app needs no new release.
- **A browser that cannot draw the list** keeps the system's. On a phone that is a WebView older than 135.
- **The tests cannot see a list.** They guard that Enter takes the lit row and that what was held back is drawn. How a list looks, where it opens and what Back does were tried in a browser.

## Considered

- **Lists of our own, without a select.** They look the same everywhere, and every one of the page's selects, nearly thirty, would need its keys, its focus, its touch scrolling and its words for a screen reader written by hand.
- **A sheet from the foot of a phone's screen.** It suits long lists. Ours have a few short rows, and a list beside the finger leaves the page in sight.
- **Only the closed box restyled.** The list is what looked wrong.
