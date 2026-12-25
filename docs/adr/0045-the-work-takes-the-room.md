---
status: accepted
---

# The work takes the room

Amended by [ADR-0053](./0053-a-phone-has-a-layout-of-its-own.md) (2026-12-25): a phone, 760px
or narrower, has a layout of its own. Its Interns are rows in groups, with what awaits the
Boss's call among them; a bar at its foot leads to Activity, a new conversation, the Secretary
and Todos; its tabs and its account button are gone from the top; a task's Properties are its ⋯
page; and its box to write in is one line, whose choices show while the Boss is in it. The top
bar still folds while they read, and a phone on its side keeps what is written here.

On 2026-12-18 the Boss wrote: 「当前整个中间的工作区，空间利用效率很低，你有办法帮我优化一下吗？保证排版美观的前提下。」
Asked how, they named the phone first: 「我希望在看中间内容（例如滑动中间页面）时，上面和下面无关的内容能自动收缩掉」, and 「很难看到当前实习生的属性。我不知道在手机上怎么看」.

Measured on HQ's page at 1512×900 with both side panels open:

- **The overview** put the Interns table at about 800px from the top, below the fold, and a Project's overview at about 880px. Above it stood an empty dashed Awaiting your call box (about 150px), a second copy of the bar's title with its buttons (about 110px) and the New conversation form, always open at 300–480px tall and up to 1300px wide on a 1920px screen.
- **A task** had three rows over its conversation: the bar (60px), the tabs (44px) and Back with Side chats (44px). An empty box to write in was 120px tall. The title showed three times, in the trail, the tab and Properties.
- **The Secretary** was held to the measure as a whole, its replies in frames about 640px wide, so about 200px of the work stood empty at that width.
- **Every management view** repeated the bar's title in a row of its own, under a back arrow.
- **On a phone** (905px tall) the bars took about 156px and the box about 130px: a third of the screen, before the browser's own. A task's Properties were a card above its first message, so a conversation opened at its newest end hid them, and its facts were folded behind a second tap.

## Decisions

The Boss answered Q1–Q25 between 2026-12-18 and 2026-12-19 and took every recommendation. What was settled before stands: phone and desktop matter equally; text sizes and the 36px and 44px controls stay; room comes from removing what is repeated, empty or always open.

### One heading, in the bar (every width)

- A view's title is the bar's last crumb, in full ink, and is not shown again in the work. Its heading stays there for screen readers and takes focus when the view opens. Nothing in the bar is capitalised.
- Every step before it is a way back: Workspace to every Leader, a Leader to its overview, a Project to its own. Back to all tasks, Show all Leaders and the views' back arrows are gone. A phone's Back is the browser's or the app's.
- The view's own buttons stand in the bar after the trail: Browse files and New terminal, Side chats, a Terminal's state and buttons, Add project, Add Leader, Refresh and Help. On a phone they fold into a ⋯ menu.
- The account name, the version and Sign out are one menu from the account button at every width.
- The bar is 48px, 56px on a narrow or touch screen; the sidebar's head follows it. The tabs keep a row of their own.

### The views

- **Awaiting your call** takes no room while it holds no card; the bar still counts and opens it.
- **New conversation** is a box to write in, as a task's is: the words, one row of chips for what the scope leaves to choose (Leader, Project, Intern, Model, Reasoning effort, Mode), the paperclip and a round Send. It stands atop the overview and scrolls away with the list.
- **A task's** empty box is one line high. While the intern works, the grey Mode chip says why when it is pressed, not under the box all the while. On a phone the intern's words start at its mark's edge.
- **The Secretary** fills the work as a task's conversation does: the Boss's words in the blue bubble, its own as unframed prose that keeps the measure, and the same box with Stop beside Send.
- **Todos** put Plan, Edit and Delete at the end of the title's line; a phone folds them behind ⋯. A Todo's conversations show their prompt on one line.
- **Leader management** opens Add Leader from the bar, and keeps it open while there is no Leader.
- The left sidebar and the panel beside the work on a wide screen do not change.

### A phone folds its bars while the Boss reads

- The work runs under the bar and the tabs. Scrolled by the Boss more than 40px, either way, the bar folds into a 32px strip that names the page, the tabs slide away, and the box keeps only its words and Send. Reading back through older messages is reading too, so the direction does not matter.
- Only the Boss's own scrolling folds them: a touch that moved, a wheel or a scrolling key, and a fling's momentum for a second after. The page's own scrolling never does: following a reply, opening at the newest end, Jump to latest.
- They come back at the page's home end (a conversation's newest message, within the follow slack; a list's top), on a tap on the strip or into the box, and on any other page or tab. The box folds only while it is empty and nobody is in it, and never over a plan waiting on the Boss.
- Portrait or landscape: ≤760px wide, or ≤500px tall on a touch screen. Never on a desktop or a tablet, in a Terminal, or under a sheet, the drawer, side chats or a file.
- This is an exception to the choice of 2026-11-25 that a task's choices always show: on a phone, while the Boss scrolls.

### The panel where there is no room beside the work

- Below 1280px the bar's panel button opens Activity or a task's Properties over the work: a drawer of the panel's width from the right, over the work dimmed, from 761px to 1279px; the whole screen on a phone. Its X, Escape or the dimmed work close it; the page under it is inert until then. A task's title in the bar opens Properties too.
- Closed, neither takes room in the work: Properties no longer sit above the first message, nor Activity under the Interns. While side chats are open, Properties are still the card atop the conversation.
- Without the panel beside it, a task's title in the bar is two lines: its name, then its state (the badge's dot and word) and its Project. The steps between Workspace and the title give way.
- On a phone Side chats open from Properties' head, and the panel button carries the task's count of them.
- This is the narrow-screen drawer the panel's design of 2026-12-08 left for later.

### Added to the home screen

A phone's browser never hides its own bar, because the page scrolls inside a fixed frame. The page now has a web app manifest: added to the home screen, it opens on its own with the mark as its icon and none of the browser's bars. HQ serves `manifest.webmanifest` and four icons, and its Content Security Policy allows `manifest-src 'self'`. The Android app needed no change.

## How it holds

- **`packages/hub/web/bars.js`** decides when a phone's bars fold: it listens for scrolling on the page's own scroller and for the Boss's input, and sets `bars-folded` and `dock-folded` on the frame. `app.js` gives it the open view's scroller and its home end, which for a conversation is `atEnd()` from `threads.js`.
- **The bar's buttons** are `#view-menu`, one `.bar-actions` group per view, shown by `renderBarActions` from `renderCrumbs`. On a phone `#view-menu` is a popover from ⋯, as `#account-menu` is from the account button.
- **The drawer and the sheet** are `#activity` and `#task-summary` themselves, fixed over the work while `.panel-sheet` is on the frame; `openPanelSheet` makes everything else inert and `closePanelSheet` puts it back.
- **A Terminal's** views take the whole frame as their root, because its state and buttons are in the bar.
- **CSS:** on a phone `.content` spans the bar's and the tabs' rows and its scrollers start below them by padding, so folding moves nothing in the work.

## Consequences

- **HQ serves new files**, so this ships with HQ's update, not with a checkout's fast-forward alone.
- **One heading per view** means a view without the bar has no title: the Admin's page keeps its own rows.
- **The bars fold under the Boss's fingers only.** A page that scrolls by itself, while a reply streams in, leaves them where they are.
- **The drawer covers the work** rather than narrowing it, so a tablet reads the same conversation with or without Properties.

## Considered

- **Folding by direction, as a browser's address bar does**: hide on the way down, show on the way up. In a conversation, scrolling up is how the Boss reads, so the bars would come back exactly then.
- **Folding the bars away entirely.** Nothing would say which page it is, and nothing would be there to tap them back.
- **Showing a phone's chips only while typing.** Simpler, but it would undo the 2026-11-25 choice when the Boss is not reading.
- **The tabs in the bar's row.** Too crowded with the trail beside them, and the tabs are being given counts of their own.
- **Scrolling the document instead of the work**, so the browser hides its bar. Every conversation's following and every panel's position would have to change; the home screen gives the same room.
