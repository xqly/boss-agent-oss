# grok.com's side panels

How grok.com's web app folds and sizes its side panels, read on 2026-12-08 from its
public release notes (`grok.com/release-notes`, entries from 2025-09 to 2026-10) and
from the JavaScript and CSS bundles its home page loads; where the sidebar's button sits
was read from the same bundles on 2026-12-18. Nothing was signed in to.
The bundles are the desktop shell's code, so what a flag or a sign-in changes may
differ. It informed the HQ page's Workspace sidebar and the panel beside its work ([DESIGN.md](../../DESIGN.md),
Layout).

## The left sidebar: always there, folded away or dragged

- **Folding.** A button at the header's leading end toggles it (Toggle sidebar,
  Cmd/Ctrl+B). Folded, its width is 0 and the content takes the row. The button stays
  in the header (release notes, 2026-08-22), and a click on the divider brings the
  sidebar back (2026-08-29). The 2025 sidebar folded to an icon rail instead (Tech Dev
  Notes on X, May 2025: it "does not hide completely"); the current shell does not.
- **The button stays put.** Toggle sidebar is one of the shell's own controls (its
  catalog groups it with Back, Forward and Search under `desktop-shell.shell.*`), not of
  a conversation's header. They are pinned at the window's top left, after room for the
  macOS window buttons where there are any (`--grok-traffic-light-clearance`, 83px or
  0px). The chat's header beside the sidebar leaves them a leading clearance of
  `max(12px, where they end − the sidebar's width)` (`--grok-chat-nav-leading-clearance`;
  without window buttons they end at 78px: 12px in, then two 32px controls 2px apart). Open,
  the sidebar runs under them and the header starts at its edge; folded, the header's
  words start after them. The release notes of 2026-08-22 say the expand button "now
  stays in the header after you collapse it".
- **Width.** The divider drags it between 241px and 400px. A drag under 166px folds it,
  and it comes back at the width it had before (`collapseBelow`, `lastOpenWidth`). The
  divider is a focusable `role="separator"` whose `aria-valuenow` is in pixels; ← and →
  move it 16px, and Home and End to either end.
- **Kept** in `localStorage`: `sidebarOpen`, no longer synced across tabs (2026-08-29),
  and `desktop-shell.sidebar-last-open-width`.
- **Motion.** Opening and closing is a 0.2s width transition (`--grok-duration-pane`).
  A drag sets the width directly, with transitions off.
- **Narrow.** Under 500px wide, or on a coarse pointer under 768px, it is an overlay
  drawer: closed at first, and closed again after navigating.

## The right pane: opened for content

- It opens for sources, files, previews, the browser or a canvas, and Hide pane closes
  it. Expand pane hides the chat and gives the pane the whole row, Show chat brings the
  chat back, and a drag 96px past the pane's maximum does the same as Expand pane.
- **Width.** A share of the row, 60% at first, kept as `desktop-shell.right-pane-share`:
  at least 503px, and the chat keeps at least 458px. Where the row cannot hold both, the
  pane floats over the chat instead of squeezing it.

## What Boss Agent took

Workspace and the panel beside the work (Activity on the overview, Properties on a task)
both follow Grok's left sidebar, mirrored on the right. Either folds to its edge from
a button or a drag under a threshold. Clicking the folded edge restores its last width;
dragging it open sets a new width. Each focusable separator moves 16px a key; each panel's
width and fold are kept separately in the browser. Folding slides for 0.2s unless motion
is reduced. Side chats open for a purpose, as the right pane does, and drag wider with
a width of their own. Workspace's button is pinned at the window's top left as Grok's
controls are, and the bar leaves it room with the same `max()`: its usual 24px, or as far
as the button reaches past the folded sidebar's edge. Folding moves the sidebar's edge
over its contents, which stay where they are, so nothing passes under the button.

**Changed:** Workspace keeps HQ's 240px starting width. It opens up to 400px when the
window has room for the work and side chats, and folds below 166px. HQ keeps its existing
phone drawer at 760px and below. The right panel runs from 260px to the work's own width; while it is folded
on the overview a blue dot on its button marks new Activity.

**Not taken:** the icon rail, since nothing useful fits it; Cmd/Ctrl+B, which Firefox
uses for bookmarks and the Help view would have to teach; the right pane's 60% share,
its whole-row expansion and its floating over the work. On narrow screens only Workspace
becomes a navigation drawer; Activity keeps its place after the overview's work.
