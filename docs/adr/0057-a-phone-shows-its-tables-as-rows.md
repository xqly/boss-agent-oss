---
status: accepted
---

# A phone shows its tables as rows

On 2026-12-25 the Boss accepted a layout for phones, to be made in two parts. [ADR-0053](./0053-a-phone-has-a-layout-of-its-own.md) is the first: the Interns, a new conversation, a conversation and the bar of pages. This is the second: Management, files and Activity.

Until now these were the wide screen's pages in one column. Measured on a page of 360×736 CSS pixels:

- **Leader management's table** was 842px wide and Projects' 820px. The screen showed 326px of either, and the pinned name and ⋯ took most of that.
- **A file** began 260px down, under five rows of controls.
- **Activity** showed two whole lines. A line held its words in full, up to 18em with a scroll of their own, and a press on it did nothing.

## Decisions

The Boss answered Q19–Q22 on 2026-12-25 and took every recommendation. All of this is a phone's alone (760px or narrower).

### Leaders and Projects

- **A row is as wide as the screen,** and a press anywhere on it opens what it names. It has the name, then a line for each thing there is to say, which wraps where it is long. ⋮ at its end opens the row's actions under it, where a question or a new badge opens too.
- **A Leader says** who is on duty there, how full its CPU, memory and storage are, and whether it and its agents are up to date. What is wrong with it comes after that. It gives no version and no host: those are on its details.
- **A Project says** its Leaders, how many interns it has, with those that work or want the Boss named, and when they last did anything; then its Repository and branch, or its folder where it has no Repository.
- **The order is the wide screen's,** so a row stays where it was.

### The rest of Management

- **System status** lists its Leaders as the same rows, and says how HQ, the Leaders and the channels stand on three lines of one panel.
- **What the Secretary used** has a row for each period: the period and its cost, then the other numbers, each with its name.
- **Notifications** stay a table. Its three columns fit.
- **Message channels** are picked from equal tiles, each with its state under its name.
- **Todos** run from edge to edge, and › at the end of a step is the way to its conversation.
- **Settings and Help** keep their form, with less space between their parts.

### A file

- **One row stands over it:** Back, its name over its folder and Leader, Reading | Source, and ⋮.
- **⋮ has the rest:** the file's size, Download, Copy, Refresh, Up and Home, then the Leader and the path that lead to another file. Those two stay at the menu's foot while one of them is in use, for the keyboard leaves it less room. A press on a button closes the menu first.
- **What a press did** is said over the file for four seconds. It moves nothing in it.
- **Source** has all the room under the row, and scrolls by itself there.

### Activity

- **A line says** the intern, the category and how long ago, over two lines of what was said. The screen shows eight of them.
- **A press on it opens the conversation,** which has the words in full. A press on the category still opens its switches.
- **The words are the agent's own,** without their Markdown marks. A line about an instruction that failed or was halted says that first.

## How it holds

- **`onPhone(table)`** in `app.js` says which kind of rows a table has. The table, the keys of its rows and what opens under them stay the same, so both kinds keep their place as [ADR-0051](./0051-a-page-stays-where-the-boss-has-it.md) asks.
- **`row()` and `activity()`** in `phone.js` draw a phone's rows. `leaderLines`, `projectLines` and `machineLines` in `logic.js` decide what they say.
- **A file's controls are the same elements, moved** into its head and into `#files-menu`, as ADR-0053 has it for the list's filter. The menu is a popover. A browser without popovers keeps the rows of controls.
- **Each menu is a step of the browser's history** while it is open (`watchMenu`), so Back closes it first.

## Consequences

- **HQ serves no new file,** so this is live with a checkout's fast-forward, and the app needs no new release.
- **A Leader and a Project are drawn twice,** as cells and as lines, as an intern is. What one says or does is changed in both.
- **A long report is read in its conversation,** no longer in Activity.
- **The Admin's accounts still scroll sideways.** The Admin's page has no layout for a phone.
- **A chart's marker is round, on a wide screen too.** The plot is stretched to its place, and stretched the marker with it.

## Considered

- **Each cell on a line of its own, after its column's name.** A Project has eight columns. That is eight lines for every row, and most would have nothing to say.
- **The words in full in Activity,** as on a wide screen. Beside the work they save opening the conversation. On a phone they fill the screen, and the conversation is one press away.
