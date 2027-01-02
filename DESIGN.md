---
name: Boss Agent
description: One quiet page for a whole fleet of coding agents, in Paperclip's neutral workbench, where only what needs the Boss carries a hue.
colors:
  ground: "#ffffff"
  panel: "#ffffff"
  float: "#ffffff"
  recess: "#f5f5f5"
  ink: "#0a0a0a"
  muted: "#737373"
  border: "#e5e5e5"
  input-border: "#e5e5e5"
  ring: "#a1a1a1"
  mark: "#dcdcdc"
  primary: "#171717"
  primary-ink: "#fafafa"
  sidebar: "#f2f2f2"
  sidebar-accent: "#d7d7d7"
  waiting-violet: "#7c3aed"
  waiting-violet-ink: "#ffffff"
  working-blue: "#2563eb"
  settled-green: "#15803d"
  holding-amber: "#b45309"
  stopped-red: "#dc2626"
  unread-gold: "#854d0e"
  hue-blue: "#2563eb"
  hue-green: "#22c55e"
  hue-amber: "#f59e0b"
  hue-violet: "#7c3aed"
  hue-red: "#dc2626"
  hue-gold: "#eab308"
  ground-night: "#171717"
  panel-night: "#171717"
  float-night: "#212121"
  recess-night: "#262626"
  ink-night: "#fafafa"
  muted-night: "#a1a1a1"
  border-night: "rgb(255 255 255 / .10)"
  input-border-night: "rgb(255 255 255 / .15)"
  ring-night: "#737373"
  mark-night: "#4d4d4d"
  primary-night: "#e5e5e5"
  primary-ink-night: "#171717"
  sidebar-night: "#262626"
  sidebar-accent-night: "#333333"
  waiting-violet-night: "#a78bfa"
  waiting-violet-ink-night: "#171717"
  working-blue-night: "#60a5fa"
  settled-green-night: "#34d06f"
  holding-amber-night: "#fbbf24"
  stopped-red-night: "#ef4444"
  unread-gold-night: "#facc15"
typography:
  display:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif"
    fontSize: "20px"
    fontWeight: 700
  page-title:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif"
    fontSize: "20px"
    fontWeight: 600
  figure:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif"
    fontSize: "20px"
    fontWeight: 600
    fontFeature: "'tnum'"
  title:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif"
    fontSize: "15px"
    fontWeight: 600
  body:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
  nav:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif"
    fontSize: "13px"
    fontWeight: 500
  label:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif"
    fontSize: "12px"
    fontWeight: 500
  nav-label:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif"
    fontSize: "12px"
    fontWeight: 500
    letterSpacing: "0.05em"
    textTransform: "uppercase"
  mono:
    fontFamily: "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Monaco, Consolas, monospace"
    fontSize: "13px"
    lineHeight: 1.5
  mono-small:
    fontFamily: "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Monaco, Consolas, monospace"
    fontSize: "12px"
    lineHeight: 1.5
rounded:
  sm: "4.8px"
  md: "6.4px"
  lg: "8px"
  xl: "11.2px"
  2xl: "14.4px"
  full: "9999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
  section: "32px"
layout:
  sidebar: "240px"
  bar: "48px"
  rail: "320px"
components:
  button:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    borderColor: "{colors.input-border}"
    rounded: "{rounded.md}"
    padding: "6px 14px"
    height: "36px"
  button-hover:
    backgroundColor: "{colors.recess}"
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-ink}"
    rounded: "{rounded.md}"
    padding: "6px 14px"
    height: "36px"
  button-danger:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.stopped-red}"
    rounded: "{rounded.md}"
    height: "36px"
  button-ghost:
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    height: "36px"
  icon-button:
    rounded: "{rounded.md}"
    size: "36px"
  input:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    borderColor: "{colors.input-border}"
    rounded: "{rounded.md}"
    padding: "6px 12px"
    height: "36px"
  card:
    backgroundColor: "{colors.panel}"
    borderColor: "{colors.border}"
    rounded: "{rounded.lg}"
    padding: "16px"
  card-waiting:
    backgroundColor: "{colors.panel}"
    edgeColor: "{colors.waiting-violet}"
    rounded: "{rounded.lg}"
    padding: "16px"
  table-head:
    textColor: "{colors.muted}"
    typography: "{typography.label}"
    height: "36px"
  row:
    height: "48px"
  row-two-lines:
    height: "60px"
  row-three-lines:
    height: "72px"
  status-chip:
    rounded: "{rounded.full}"
    typography: "{typography.label}"
    padding: "1px 10px"
    height: "22px"
  count-badge:
    backgroundColor: "{colors.waiting-violet}"
    textColor: "{colors.waiting-violet-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.full}"
    height: "20px"
  count-badge-quiet:
    backgroundColor: "{colors.recess}"
    textColor: "{colors.muted}"
    rounded: "{rounded.full}"
    height: "20px"
  nav-item:
    textColor: "{colors.ink}"
    typography: "{typography.nav}"
    rounded: "{rounded.lg}"
    padding: "6px 8px"
    height: "36px"
  nav-item-current:
    backgroundColor: "{colors.sidebar-accent}"
  breadcrumb-bar:
    height: "48px"
    padding: "0 24px"
    borderColor: "{colors.border}"
  rail:
    backgroundColor: "{colors.panel}"
    borderColor: "{colors.border}"
    width: "320px"
  menu:
    backgroundColor: "{colors.float}"
    borderColor: "{colors.border}"
    rounded: "{rounded.xl}"
    padding: "5px"
  menu-row:
    rounded: "{rounded.md}"
    padding: "6px 7px"
  bubble-own:
    backgroundColor: "{colors.hue-blue}"
    textColor: "#ffffff"
    rounded: "14.4px 14.4px 4.8px 14.4px"
    padding: "8px 14px"
  composer:
    backgroundColor: "{colors.panel}"
    rounded: "16px"
    padding: "14px 16px 12px"
  send:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.ground}"
    rounded: "{rounded.full}"
    size: "36px"
  jump:
    backgroundColor: "{colors.ground}"
    rounded: "{rounded.full}"
    size: "36px"
---

# Design System: Boss Agent

The visual system for HQ's page (`packages/hub/web`), and the reference for any later client of the Client API. Product truth is in [PRODUCT.md](./PRODUCT.md), vocabulary in [CONTEXT.md](./CONTEXT.md), and architecture in [ARCHITECTURE.md](./ARCHITECTURE.md). The tokens live as CSS custom properties at the top of `packages/hub/web/app.css`; the frontmatter above mirrors them. Tokens with a `-night` suffix are the `prefers-color-scheme: dark` values of the same role.

The look follows [Paperclip](https://github.com/paperclipai/paperclip)'s interface: its neutral shadcn palette, its sidebar and breadcrumb shell, its radii and its Lucide icons ([docs/references.md](./docs/references.md)). What it shows, and what it lights, is Boss Agent's own.

## Overview

**Creative North Star: "The Quiet Workbench"**

HQ's page is a workbench over a fleet of machines. Everything sits on a neutral ground in black, white and greys: the Leaders in the sidebar, the work in the middle, Activity or a task's facts beside it. A working intern has a green state badge; inside its conversation, a small blue mark accompanies live tool calls. A request waiting on the Boss has a violet edge, is lifted a little, and is counted.

The mood is **quiet, exact, operational**. Density comes from information, never from chrome. It has to work both ways: as a phone held in one hand to clear one request, and as a wide tab left open beside a terminal all day.

Everything is served under a strict CSP. The page uses system fonts, same-origin stylesheets and scripts, inline SVG icons built node by node, and no inline style. The system is designed to look finished within those limits. The one exception is a Terminal's frame, a separate document in which xterm.js draws the terminal and fills its own `<style>` elements; it renders nothing but the terminal, and the page around it keeps the strict policy ([ADR-0024](./docs/adr/0024-shells-on-the-hub-page.md)). It also has the one font HQ serves, for the lines, blocks and marks a phone has not ([ADR-0058](./docs/adr/0058-a-terminal-fits-a-phone.md)).

**Key Characteristics:**
- A white or near-black ground, a grey sidebar, and black or light-grey primary buttons. No brand hue outside the mark.
- Hue means a state. Individual intern badges distinguish work in progress, work waiting for a reply and results ready to read.
- Flat by default. A shadow is earned by waiting on the Boss, by a popover, or by the box being written in.
- One set of sizes on every page: things of one kind are one size, and what stands side by side lines up.
- Monospace only for what is copied or typed as it stands: a path, an id, a branch, a command. All else is in the sans.
- One shell: a full-height sidebar, a 48px bar of breadcrumbs over the work, the work scrolling under it, and a 320px panel beside it on a wide screen.
- Motion only for things that just changed; none under reduced motion.

## Colors

A colourless workbench with one hue per state.

### Neutral
- **Ground** (`ground`; night `ground-night`): the page behind the work, and the bar.
- **Panel** (`panel`): cards, tables and the right panel. Equal to the ground: a panel is separated by its border, not by a fill.
- **Float** (`float`): what opens over the page, a list or a menu. White by day, and a step lighter than the ground at night, where a shadow is hardly seen.
- **Recess** (`recess`): code, hover fills, the idle chip, the setup tip and a confirm row.
- **Ink** (`ink`): primary text.
- **Muted** (`muted`): secondary text: labels, meta, timestamps, placeholders, section labels.
- **Border** (`border`): panel borders and row dividers. Translucent white at night, so it reads on any surface.
- **Input border** (`input-border`): fields and outline buttons.
- **Mark** (`mark`): behind the words looked for, in a result and in a conversation, a grey a step darker than any fill, and at night a step lighter. The place a conversation stands at is on the primary, in its ink.
- **Ring** (`ring`): focus. A 2px outline at full strength for keyboard focus; a 3px halo at 50% around a focused field.
- **Primary / Primary ink** (`primary`, `primary-ink`): the primary button: near-black on day, light grey on night.
- **Sidebar / Sidebar accent** (`sidebar`, `sidebar-accent`): the sidebar's fill, and the fill behind a hovered or current item.

### State hues
Each hue has a text-safe colour and a full-strength token (`hue-*`, the same in both schemes) for dots, edges and tints. The general palette below is unchanged by the [individual intern badges](#intern-state).
- **Waiting violet:** an Approval, a question or a form waiting on the Boss; the count beside Awaiting your call; a waiting card's edge and its reminder ring; attention in Activity and the conversation.
- **Working blue:** the count of working interns; the Boss's own message bubble; links; the trend chart's mean line; a draft that is still streaming.
- **Settled green:** online, succeeded, link connected.
- **Holding amber:** reconnecting, degraded, a warning result.
- **Stopped red:** errors, destructive buttons (Reject, Let go), a countdown about to expire.

**The chip recipe.** A state chip (link status, an intern's state, a count of interns by state) is one rule: set `--sc` to the state's hue and `--sc-ink` to its text-safe colour. The fill is the hue at 12% on the panel, the ring the hue at 40%, the words the text-safe colour mixed 85% with the ink. Paperclip mixes its text from the raw hue; that fails 4.5:1 for green and amber on day, which is why the ink comes from the text-safe token.

### Named Rules
**The Hue Means State Rule.** A hue says something real is in a state. Never use a hue for headings, decoration, illustration or branding; the mark's own colours stay in the mark. The primary button is not a hue: it is the ink.

**The Lamps-Are-States Rule.** Green, amber and red are only ever a state of something real. They are never decoration or category coding.

**The Two-Scheme Rule.** Every colour is defined for light and dark through the `:root` custom properties. No component may hard-code a colour that has no night value.

**The Terminal Palette Rule.** A Terminal's 16 ANSI colours, its ground, ink, cursor and selection are the `--term-*` properties in `app.css`, in both schemes, which the page reads and gives its terminal. They are a program's own output colours, not states: they follow the program, never the Hue Means State Rule, and appear nowhere but inside a Terminal.

## Typography

**Body Font:** the system UI stack (`ui-sans-serif, system-ui, …`). Paperclip ships Inter; the CSP names no `font-src`, so the page uses the system's.
**Mono Font:** the system monospace stack (`ui-monospace, SFMono-Regular, …`).

### Hierarchy
Text is 12, 13, 14, 15, 17 or 20px, on every page ([ADR-0056](./docs/adr/0056-a-page-uses-one-set-of-sizes.md)). A phone has three sizes more: 10 and 11px at its foot and on its badges, 16px for a page's title.
- **Display** (700, 20px): the wordmark on sign-in only.
- **Page title** (600, 20px): the title of a page with a row of its own for it, as a file's and the Admin's views have. In the bar, the page's title (its last crumb) is 600, 14px, in full ink, and the steps before it 400, muted.
- **Figure** (600, 20px): a reading that stands alone, as System status's do.
- **Title** (600, 15px): the heading of a section, a card or a chart.
- **Body** (400, 14px, 1.5): everything read as prose, including agent text; at 500 a row's name and a button, at 600 the headline of a waiting card.
- **Nav** (500, 13px): sidebar items and labels on forms. At 400 and muted, what goes with the body's text: the second line of a cell, a time, a fact's name.
- **Label** (500, 12px): table headers, chips, counts, field captions.
- **Nav label** (500, 12px, uppercase, 0.05em): the sidebar's section labels.
- **A reply's headings** (600): 20, 17 and 15px, then the size of its text. In Activity all are 15.
- **Mono** (13px; 12px in Properties and beside 12px text): what The Readout Rule gives it.

### Named Rules
**The Readout Rule.** Mono is for what a person copies, types or compares letter by letter: a path, an address, an id, a branch, a version, a permission rule, a command. It has a column or a box of its own there; within a line of words it takes the line's face. A name, a time, a count or a host is read, so it is in the sans, with tabular figures where its digits change in place or stand under one another.

**The One-Size Rule.** On a page, things of one kind are one size, and what stands side by side starts, and ends, on one line. New text takes the size of what it stands beside. No text is sized in `em`: inside another size it makes one more. `pnpm lint` (`boss/text-sizes`) fails any size that is not in the set.

**The No Web Fonts Rule.** The CSP names no `font-src`, so a web font will not load. Hierarchy comes from weight, size and colour within the system stack.

**The Any-Script Rule.** Every string can be Chinese, Japanese or Korean. Capitals and letter-spacing appear only on the sidebar's section labels, and under `:lang(zh)`, `:lang(ja)` and `:lang(ko)` the spacing goes. No fixed-width label may depend on Latin script.

## Layout

One shell on CSS grid, the height of the screen. Only the work scrolls.

- **The sidebar** runs the full height on the left, 240px at first, on the sidebar fill: the mark and "Boss Agent" in a head as tall as the bar, then **Workspace** (Secretary, Todos, the [pinned interns](#navigation) if there are any, All Leaders, each Leader with its presence dot, its Projects and the interns at work or waiting under them) and **Management** (Projects, Leaders, Message channels, System status, Help).
  - **Desktop:** drag its right edge between 240px and 400px; on smaller desktops its maximum narrows to leave room for the work and side chats. Drag below 166px or use the workspace button to fold it to a 6px edge. Click or drag the folded edge to bring it back at its last width. The focused edge moves 16px with the arrow keys; Enter toggles it. Its width and fold are kept in this browser, independently of Activity and the phone drawer.
  - **The workspace button never moves.** It is pinned at the window's top left, its icon over the column of the sidebar's icons: at the head's start, before the mark, while Workspace is open, and at the bar's start once it is folded. The head stays while the navigation under it scrolls. Folding moves the sidebar's edge over its contents, which stay where they are, while the breadcrumbs slide to the button.
- **The bar**, 48px (56px on a touch screen wider than a phone) with a bottom border, sits over the work only. On the left, the breadcrumbs, after the workspace button while Workspace is folded, and after them the open view's own buttons; on the right, the link pill while the link is lost, Awaiting your call with its count, Restore sound when it is needed, Reload for the new version once HQ serves other page files than the page came from ([ADR-0047](./docs/adr/0047-an-open-page-follows-the-files-hq-serves.md)), the account button, and, on the overview and a task, the panel button ([ADR-0045](./docs/adr/0045-the-work-takes-the-room.md)).
- **Before HQ has answered** the page is one screen on the ground ([ADR-0054](./docs/adr/0054-the-boss-sees-what-the-connection-is-doing.md)): the mark at 56px, the state 20px under it at 16px, HQ's address 4px under that, muted at 13px. The three are in the middle of the window. Retry now, primary, and in the app Change HQ address, ghost, hang 24px below and move nothing as they come. In a window 500px tall or less it all stands 60px higher. The Android app shows the same screen, at the same sizes and places, until the page can. Nothing turns or pulses on it.
- **One heading:** a view's title is the bar's last crumb and is not repeated in the work; its buttons are the bar's. The work starts with the view's content.
- **Tabs**, a row under the bar while any is open: one for each intern opened, each with the bot icon, its Title cut with an ellipsis, then its state's dot while it is at work or waiting (none while it stands by), then a close button. A tab never moves or opens by itself; the current one takes the ground's fill and a 2px underline in the primary colour. When the last tab closes with its page still open, the row keeps its height until another page opens.
- **The work** scrolls in its own column with 24px gutters and fills it: every section of a page reaches from one gutter to the other. 16px stand above the first, 32 between two, 12 between a section's title and what it heads. Only forms and prose keep a measure of their own.
- **Wide (≥1280px): a panel beside the work.** On the overview, Activity; on a task, its Properties. 320px on the panel fill with a left border and its own scroll, under a 48px sticky heading. Management views have no panel. The account, the version and Sign out are a menu from the account button at every width.
  - **Width:** its left edge drags it from 260px to as wide as the work, never wider, and the arrow keys move a focused edge 16px. The panel narrows with the window and widens back to the width it was given.
  - **Folding away:** the square panel-right button at the bar's right end folds the panel away and brings it back, as do Enter on the edge and a drag under 180px; one fold and one width serve both views. Folded, the work takes the width and the panel leaves a 6px edge behind a hairline, beside the work's scroll bar; a click or a drag on the edge brings the panel back at its last width, as does tapping a task's background count. It slides for 0.2s unless motion is reduced; a drag only follows the pointer. While the panel is folded on the overview, new Activity puts a blue dot on the button, read out as New activity, until the panel is back.
  - **Kept:** the fold, the width and the newest Activity seen are kept on the browser, not the account; side chats keep their own width.
- **Default (761–1279px):** no panel beside the work. The panel button opens Activity or a task's Properties as a drawer over the work from the right, the panel's width, below the bar, over the work dimmed; its X, Escape or the dimmed work close it, and the page under it is inert until then. Closed, neither takes room in the work. A task's title in the bar is two lines, its name and then its state (the badge's dot and word) and Project, and the steps between Workspace and it give way. Restore sound and Reload use square icons with their accessible names retained, so both can appear without crowding out navigation.
- **Narrow (≤760px): phone.** One column, with a layout of its own ([ADR-0053](./docs/adr/0053-a-phone-has-a-layout-of-its-own.md)). Gutters drop to 16px, and to none around rows.
  - **The bar**, 48px: Menu, the current crumb only (a task's in two lines), the list's search, a magnifier, and its Show as a quiet picker, and the open conversations as their number in a 22px square with a 2px outline, which opens the list of them over the page. A conversation, a new one, a search and a Terminal have the way back in Menu's place: ‹, with a violet count while other interns wait, or ✕. A conversation ends the bar with ⋯. The link has no pill here: a line says when it is lost. A view's own buttons fold into ⋯ (named Actions) in the same place, a menu like the account's. A phone draws each ⋯ upright: ⋮.
  - **The bar of pages**, 54px at the foot: Interns with the waiting count, Activity with its blue dot, ＋ on a filled 44×34px block, the Secretary and Todos, each a 20px icon over an 11px word, the current one in full ink at 600. It stays while the Boss scrolls and goes while the keyboard is up. A conversation, a new one, a file and a Terminal have none.
  - **The menu** is a drawer over a dimmed page, closed by its X, Escape, Back or the backdrop; focus stays inside it. It holds the Leaders with their Projects, Management and Your account; the interns are the list's. Each Project has its part of its Leader's violet count at its row's end, and a folded Leader still shows the Projects that have one.
  - **Activity** is a page of its own, and Properties are a conversation's ⋯ page over the whole screen.
  - **Back** closes what lies over the page, then goes to the page before, and leaves the app only from the whole list.
- **A phone folds its bars while the Boss reads**, in portrait or landscape (≤760px wide, or ≤500px tall on a touch screen). The work runs under the bar and the tabs and starts below them. Scrolled by the Boss more than 40px either way, the bar folds into a 32px strip that names the page, and on a phone on its side the tabs slide away and the box to write in keeps its words and Send; upright, it is one line already. The page's own scrolling (following a reply, opening at the newest, Jump to latest) never folds them. They come back at the page's home end (a conversation's newest message, a list's top), on a tap on the strip or the box, and on another page or tab. A Terminal never folds; nothing folds under a sheet, the drawer, side chats or a file. The fold slides for 0.2s unless motion is reduced.
- **Narrow or touch (`any-pointer: coarse`), any width:** standalone controls use the shared `--control-size` of 44px, and fields use `--field-font-size` of 16px. Desktop controls use 36px and 14px respectively. Component selectors retain these variables so they cannot undo touch sizing. A finger's press flashes in the ink at 10%, not in the browser's blue. Inline file references keep the surrounding sentence's metrics and wrap with it.
- **Lists:** every list is a table with its header row. A phone has rows of its own instead, for [the Interns](#interns-on-a-phone-signature-component) and for [the Leaders and the Projects](#leaders-and-projects-on-a-phone). The rows of a table are one height: 48px where a cell has one line, 60 where it has two, 72 where it has three, and 36 for the header. The second line of a cell is 13px and muted. What does not fit its line is cut with an ellipsis, and the whole of it shows on hover. When the columns do not fit the table's own container it scrolls sideways inside its panel: the name column stays pinned at the left edge and the actions at the right, each behind a hairline. A column is left out only where it says the same on every row or nothing on any, and rows never stack into blocks. While the whole table fits, a row's actions are its buttons; once it would scroll, a row with more than one folds them into a ⋯. The table is measured with its buttons showing, and the viewport width alone never decides.

The overview's work runs in priority order: **Awaiting your call**, while it holds a card, then **New conversation**, then **Interns**. On a phone it is the Interns alone, those that await the Boss's call first; New conversation is ＋'s page.

### Named Rules
**The Waiting-First Rule.** Nothing may render above Awaiting your call in the overview's work, at any width.

**The Both-Ends Rule.** Every change is checked at phone width and with the wide panel. Neither is the "real" layout.

**The One-Scroller Rule.** The page itself never scrolls; the work does, and each panel scrolls on its own. On a task, the conversation normally scrolls and the dock stays put; a short screen allows the task to scroll so the dock remains reachable. Nothing may give the frame or the work a `transform`, `filter`, `backdrop-filter` or `contain`, because the wide panels are fixed to the screen; on a phone only the tabs slide.

**The Still-Page Rule.** A press never moves what is on the screen ([ADR-0051](./docs/adr/0051-a-page-stays-where-the-boss-has-it.md)). What was pressed stays under the finger, and what it opens, closes or redraws does so around it; if it is gone, what stood beside it stays, and what takes the place of something that began above the screen is seen from its start. Nor does what happens elsewhere move what is being read, except at a view's very top, where what arrives is seen. A view opened again is where it was left. What a press opens past the screen's end is brought into view, no further than it must.

## Elevation & Depth

Flat and bordered. Surfaces separate by a one-pixel border and the sidebar's fill, not by shadow.

### Shadow Vocabulary
- **xs** (`0 1px 2px rgb(0 0 0 / .05)`): outline buttons and fields, as Paperclip's.
- **sm** (`0 1px 3px …/.1, 0 1px 2px -1px …/.1`): a waiting card while it can be answered, the sign-in box, a task's request panel and Jump to latest.
- **Composer** (`0 2px 8px -2px …/.07, 0 12px 32px -8px …/.12`): the box to write in, on day only.
- **md** (`0 4px 6px -1px …/.1, 0 2px 4px -2px …/.1`): the phone drawer.
- **Float** (`0 2px 6px -2px …/.08, 0 12px 28px -6px …/.16`): every list and menu that opens over the page.
- **Reminder ring** (`0 0 0 2px` waiting violet, over sm): a card whose reminder has fired.
- **Focus halo** (`0 0 0 3px` ring at 50%): a focused field.

Night values use darker alphas of the same shapes.

### Named Rules
**The Lift-Means-Needs-You Rule.** Among the work's panels, only a waiting card, the panel of a task's requests, and the box being written in are lifted. A card that has been answered (here or elsewhere), has expired, or sits on an offline Leader drops its shadow and its edge turns the input border.

## Shapes

Paperclip's scale on an 8px base: **sm** 4.8px (code, checkboxes), **md** 6.4px (buttons, fields, the rows of a list or a menu, a question's options), **lg** 8px (cards, tables, nav items, the setup tip), **xl** 11.2px (the sign-in box, lists and menus), **2xl** 14.4px (the Boss's message bubble), and **full** for chips, counts, dots and round icon-only buttons. A button with a word is never a pill. The recurring mark is the small filled circle: 6–8px dots for Leader presence, intern state, feed tone and the link pill. A waiting card carries a 3px violet edge flush with its left side.

## Mark

Boss Agent's mark is the Boss's striped necktie, white on a black tile with rounded corners. A cyan copy sits a little up and to the left of the tie and a red copy down and to the right: Douyin's split, chosen by the Operator ([docs/references.md](./docs/references.md)). These are the page's only colours that are not a state.

- **Where:** `packages/hub/web/favicon.svg` is the tab's icon, the image beside "Boss Agent" in the sidebar head and at sign-in, and the README's. The Android app's launcher icon draws the same tie and copies on black; its themed (monochrome) layer is the tie alone.
- **Waiting:** while anything waits on the Boss, the tab shows `favicon-lit.svg`, the same mark with a violet dot at its top right, set off from the tie by a black ring.
- **Home screen:** `manifest.webmanifest` names the page Boss Agent and opens it on its own, without the browser's bars. `icon-192.png` and `icon-512.png` are the mark as drawn; `icon-maskable.png` and `apple-touch-icon.png` run the black to the edges and keep the tie within the launcher's safe circle.

## Icons

Lucide's, on a 24-unit grid with a 2-unit round stroke, drawn as inline SVG by `packages/hub/web/icons.js` (ISC; its notice is in that file). 16px by default, 14px for chevrons and separators, in the current text colour. An icon is always beside a word, never instead of one: it is `aria-hidden`, and an icon-only button carries its word as a visually hidden span or an `aria-label`.

In the markup an icon is a `<span class="icon" data-icon="name">` placeholder that the script replaces; it must be a sibling of a `data-i18n` element, never inside one, because applying a language replaces that element's whole text.

## Components

### Buttons
Paperclip's: compact, uniform, and labelled plainly, each doing exactly one thing.
- **Shape:** 6.4px radius, at least the shared control size, 14px at 500, 8px between an icon and its word. In a table's row it is 13px, with 10px at its sides. Text may wrap and grow the button; its maximum width stays within its container. A form's submit button aligns with the fields without stretching to include their labels.
- **Default (outline):** the ground with an input border and the xs shadow; night fills it with white at 4.5%. Hover fills the recess.
- **Primary:** the primary fill with primary ink; hover lowers it to 90%. At most one per card or form, and it is the safe or expected action (Approve once, Create conversation, Sign in).
- **Danger:** outline with stopped-red words; hover turns the border red over a red tint. Used for Reject, Decline, Skip and Let go. Never filled: a solid red Reject would outrank Approve once.
- **Ghost:** no border or shadow; hover fills the recess. Used for chrome: back buttons, Refresh, the bar's controls. Its words, or its icon, start and end where the rest of the page does, and its padding goes past that edge.
- **Icon button:** a square ghost holding one icon and a hidden word, using the shared control size for both dimensions. Send, Copy and Jump to latest use the same target size.
- **Disabled:** 50% opacity and a not-allowed cursor, still hoverable so a title can say why.

### Inputs / Fields
- **Style:** transparent (white at 4.5% on night), input border, 6.4px radius, at least the shared control size, the xs shadow, the label above at 13px 500. Fields use the shared field font size and may shrink within their grid column; hidden model fields leave no empty label cell.
- **Focus:** the border turns the ring with a 3px halo of the ring at 50%; no outline.
- **Selects** are fields with a small chevron at the end, drawn by two gradients, since the CSP forbids a `data:` image. A value too long for its box ends in an ellipsis. While its list is open the border turns the ring, with no halo. Those of a settings page are 240px wide, each as wide as the next; a filter over a table is 160px.
- **Checkboxes and radios:** 16px, drawn by the page: an edge in muted ink, 4.8px corners or round, and once chosen filled with the primary, with a tick or a dot in the primary ink. A name beside one is pressed with it.

### Lists & Menus
What opens over the page is one thing everywhere: a select's list, the account menu, a phone's ⋮ and the skills under a `/` ([ADR-0060](./docs/adr/0060-the-page-draws-its-own-lists.md)).
- **Panel:** the float fill, a border, 11.2px radius, the float shadow and 5px inside. Nothing dims the page behind it.
- **Rows:** the shared control size high, 6.4px radius, 14px (15px on a phone), their words in line with those in the box above. One row is lit, the ink at 7%: the one that Enter takes. The arrows and the mouse move the same light. The chosen row ends in a tick.
- **Groups** are set off by a hairline, with their name over them, 12px and muted.
- **A list says each choice once.** What only names an empty select, as *Choose a Leader*, is in the box and not in the list. In a conversation's box the choice it has now keeps its own place in the order.
- **Place:** 4px under its box from the box's left edge, and at least as wide as the box; over it where there is no room under. It is 400px wide at most and keeps 12px from the screen's sides, and a name longer than that wraps. One too long for either side takes the larger and scrolls. The skills are as wide as the box they are written in, and stand over it, or under the line where the bar leaves no room.
- **Opening and closing:** a press anywhere on a select's label opens its list, and another closes it, as do Escape, a press elsewhere and, on a phone, Back. None of them does anything else. News that comes meanwhile leaves an open list as it is.
- **Without it:** a browser that cannot draw a select's list opens the system's own from the same box.

### Cards / Containers
- **Corner style:** 8px. **Background:** the panel. **Border:** 1px border. **Shadow:** none, except a waiting card.
- **Internal padding:** 16px, and 14px in a request's card on a phone. 16px stand between cards, and those side by side are equally tall.

### Navigation
- **Sidebar items:** Paperclip's nav item: at least the shared control size, 6×8px padding, 8px radius, 13px at 500, an icon in a 16px slot, ink at 80%. Hover and the current item fill with the sidebar accent in full ink. A count badge sits at the end. A Leader's presence dot follows its name, so that the names of Leaders, Projects and interns start on one line. A Leader's Projects are listed under it behind a chevron, indented against a thin rule, each name 12px and muted, since it heads the interns under it. Then come its Terminals, each its folder · command with the terminal icon after it, until it is closed.
- **Interns in Workspace:** under each Project are its interns at work or waiting, one row each; interns in no Project sit under a muted heading named for their folder, which follows the Projects and opens nothing. A row is the Title, cut first, then a 6px dot and the state's word in its hue at the row's end: what waits on the Boss (the request's kind, or a plan to review), a report not yet read (red when the Turn failed), working, then background work still running after the Turn. A Project lists them in that order, the longest wait first, and work in the order it was created, so a busy row never moves. Folded, a Leader still shows those Projects and their interns; the rest of its Projects and its Terminals wait for the chevron, and opening an intern leaves the fold as it was. The open intern's row stays in place, by its current state, until another page opens. An offline Leader's rows turn neutral and say they show the last known state. A phone's menu leaves the interns to its list and has a count in their place; a folder there is a row like a Project's, and opens its Leader's list. A Leader's Terminals show there though it is folded, since a phone has no other list of them on every page.
- **Pinned interns** ([ADR-0059](./docs/adr/0059-pinned-interns-stay-at-hand.md)) stand over All Leaders, in a section that is there only while it has any: a muted heading with the pin icon, which opens nothing, then a row for each, whatever Leader it is on, in the order they were pinned. A row is one as under a Project, with the state of an intern that stands by or is off duty too; its Project and Leader are on the second line of its tooltip. A pinned intern is not listed again under its Project.
- **The pin** takes the place of the state on any intern's row in Workspace, 32px wide, while the pointer is on the row or the focus on the pin. Here, in the bar and in the Interns table it is one icon, muted, and in full ink under the pointer: an outline to press, filled once the intern is pinned. What failed is said where it was pressed.
- **Section labels:** the nav label style, 16px apart.
- **Breadcrumbs:** in the bar, the page's one heading. The overview reads **Workspace › its scope** (**Workspace › Leader › Project** for a Project); a task reads **Workspace › Leader › Project › Title**; a Terminal reads **Workspace › Leader › its folder · command**; a Leader's details read **Your Leaders › its details**. Every step before the last is a button to its own list: Workspace to every Leader, a Leader to its overview, a Project to its own. A task's Title opens its Properties, and its pin stands right after it; a phone has that on the ⋯ page. A management view is its one title. Crumbs are separated by a 14px chevron and cut with an ellipsis, the title last and keeping at least 10em; the current one is in full ink, 600, with `aria-current="page"`. The view's heading stays in the work for screen readers only, and takes focus when the view opens.
- **The view's own buttons** stand in the bar after the trail, all ghost at 13px: Browse files and New terminal on the overview, Side chats on a task, a Terminal's state, Copy, Paste and Close terminal, Add project, Add Leader, Refresh and Help where a view has them. On a phone they are the ⋯ menu.
- **Account controls:** the account name, the version and Sign out, in a [menu](#lists--menus) from the account button at every width, 280px wide, which Escape or a click outside closes. Without popover support they stay inline. On a phone they end the menu, under Your account.

### Waiting Card (signature component)
The request for the Boss, and the reason the page exists.
- A 3px violet left edge, a 14px 600 headline, a muted 12px line (`laptop · app/7f3a91`, plus "in a terminal" for a Terminal-origin intern) and a countdown right-aligned in the head row. The countdown counts whole minutes, then "under a minute left"; it turns stopped red at 600 in the last two minutes.
- Agent text sits in recess `pre` blocks; the full tool input folds behind a `details` summary.
- The answer row sits below a border and holds three buttons: Approve once (primary), Approve for this intern, and Reject (danger, sends no reason). The two Approve buttons stand 16px apart, so one slip cannot turn one into the other. When the agent said what approving for the whole internship would grant, a muted line names it, with the rule in mono.
- The rarer answers fold behind "Reject with a reason, or cancel".
- A question is its name, its words and its options, in no frame of their own. An option is a row pressed anywhere: its box, its words and, muted under them, what they mean. The pointer's row and the chosen ones are on the recess. An "other" field follows. A Terminal-origin card says the terminal is asking too, and that whichever is answered first wins.
- **Order:** answerable cards first, soonest to expire on top; then expired; then stale; answered last. The overview lists and counts only cards for the selected Leader, Project or Repository. The top bar counts all Leaders and opens the full list.
- **States:** *reminded* adds the violet ring. *expired* goes flat with an input-border edge, and Approve once loses its fill. *stale* (Leader offline) goes flat; the request and its disabled buttons fade to 50% while the head and the amber explanation stay at full strength. *done* goes flat, folds its answer row, and shows its outcome as a state-coloured result line with a Dismiss button.
- **Keyboard:** each card is a focusable, labelled `article` with a `#card-…` address. j and k move between open cards; on a card, a is Approve once and d is Reject. No single key grants a whole internship.
- **On a phone** the list has no cards: a request is a row there, and its card stands in its conversation, straight over the box with no panel round it. The headline opens with the request's kind; the meta line goes, since the bar names the intern and its Project; the answers share one row, Reject at the narrow end; "Reject with a reason, or cancel" and the full input are two quiet links on one line under them. A question's options stand as close as their words allow.
- **Arrival:** it slides up 8px and fades in over 0.45s.

### Intern State
- The overview and open conversation use the same chip: a dot and a written label on a tinted fill. Every state has the same type size, weight and padding. In a table's row the chip is one line and says only the state that most wants the Boss's eye: that something waits on them, a side chat's request too; else a failure; else the work still running after an instruction; else where the intern stands. The rest shows on hover. In Properties it says all that goes on, on as many lines as that takes.
- Green means working or recovering automatically. Violet asks for the Boss's action. Gold means the result is unread but needs no answer; blue means standing by. Failure is red. An offline Leader, an intern off duty for an ordinary reason, or an archived intern is neutral.
- A hollow dot means cold, without changing the badge colour. The label, not the colour or dot, identifies the state. These colours apply only to individual interns, not the activity feed, Terminals or group counts. They also mark an intern's row in Workspace and its tab. A tab is too narrow for the label, so it shows the dot alone and gives the label to its tooltip and to screen readers; it is the one place a dot stands without its words.

### Link Pill and Count Badge
- **Pill:** an amber chip in the bar while the link is lost, and nothing at any other time. Once the link has been lost for 2 seconds it says *Reconnecting…* and the time of what the page shows, its dot breathing, until the page has caught up.
- **On a phone, a line** says that instead: 29px tall, amber words centred on the amber tint, across the screen under the bar, or under the strip while the bar is folded, and at the very top over a file. It takes its own room, and what is being read stays where it is on the screen as it comes and goes. Connected, nothing shows.
- **Count badge:** a violet capsule, 20px high with 12px digits, beside Awaiting your call, on a Leader's row and, in a phone's menu, on a Project's, hidden when empty. It counts only what can be answered now. What cannot (on an offline Leader, or past its countdown) is a second, quiet badge: recess fill, muted digits, an input-border ring. The tab title and favicon follow the global violet count only.

### Activity Feed
A plain list separated by borders, newest first, in the right panel on a wide screen. Each entry has a 6px tone dot, then on one line its time, its category as a grey chip and its place, both at 12px and muted, then a 500 title and a muted 13px body capped at 18em with its own scroll. Tone colours the dot and the title. What an intern says on its way is one line per task, which its next words replace and the instruction's end removes ([ADR-0052](./docs/adr/0052-what-an-intern-says-on-its-way-is-not-its-result.md)). While it is being written it is a **draft**: a hollow blue dot that breathes, an italic muted title, and its body in full ink. Whole, it has no title. It never puts the blue dot on the panel button.

On a phone the list is a page of its own, for every Leader, and the dot is on the bar of pages. A line there ([ADR-0057](./docs/adr/0057-a-phone-shows-its-tables-as-rows.md)) has the intern's Title (15px, 600), its category as a chip 20px high and its age, over two lines of its words at 13px, without their Markdown marks. A press on it opens the conversation, which has the words in full; one on the chip opens the category's switches. An instruction that failed or was halted says that before its words.

### Task Summary
A task's project, title, state chip, labelled facts and its actions (Browse files, Halt, Archive). On a wide screen it is the Properties panel: one column of rows, a 76px muted label beside each value, both 13px; the working directory on one line, cut with an ellipsis; then the GitHub row, where each pull request the task names is one link: `owner/repo#N` with its state as a badge at the end of that line (open green, merged violet, closed red, draft and unavailable plain), and its title muted under them on up to two ([ADR-0030](./docs/adr/0030-properties-list-the-github-prs-a-task-names.md)). The actions stand at the foot and share its width equally, words without icons. Below that width the same rows open over the work, from the bar's panel button or the task's title, as the drawer. On a phone they are the conversation's **⋯ page**, over the whole screen under its title: a row of actions first, an icon over a word (Side chats with their count, Browse files, Find, Pin, then Halt or Archive), each as wide as its word needs and the rest shared equally; then the state with the last activity, the Project and Leader, the agent with its settings, the directory, GitHub and background work; the ids last; and under a rule Let go, in red, which asks in its place. While side chats are open it is a compact card atop the conversation, scrolling away with it as Paperclip's chat header does; its facts fold behind **Properties**.

### Task Conversation (signature component)
Paperclip's chat, over an intern's instructions. The page itself does not scroll: under the bar the conversation scrolls on its own, and the dock with the box to write in stays at its foot. Both fill the work beside the Properties panel. Sentences keep a measure that follows the screen: the column's full width up to 56rem, then 60% of each further pixel, at most 100rem (about 100 CJK characters). Code blocks, tables, tool calls and event lines always use the whole width.
- **Order:** oldest at the top, newest just above the box, as any chat. A task opens at its newest end.
- **Following:** within 48px of the end, the conversation follows what arrives, instantly. Scrolled further up, it stays where the Boss is reading, anchored on the line in view, even as lines above it are redrawn; a round **Jump to latest** button (the shared control size, an arrow down, the sm shadow) appears centred above the dock, and scrolls back smoothly (instantly under reduced motion). Sending always shows the Boss's own message.
- **The Boss's words** sit right-aligned in a blue bubble (working blue, white words, 14.4px radius with a 4.8px corner at the bottom right), no wider than the measure or 85% of the column (90% on a phone), with the time and a copy button under it; the copy button shows on hover where there is one.
- **The intern's words** are prose, not a bubble: its mark (a 24px round recess with the bot icon) and name in 600, then the Markdown indented under the name, then a copy button and the time. A reply still being written is the same, its time replaced by "Writing…".
- **Anything else** (an instruction that ended, an Approval decided, going off duty, a plan's outcome) is one 12px muted line: an icon (info, a bell for attention, an octagon for a failure), the words and the time, coloured by tone.
- **On a phone** no mark or name stands over a finished reply, and its words take the whole width. The copy button, the time and how long the instruction took are one 12px muted line. A time is the hour and minute; the day's name stands centred between two messages where the day changes. An instruction that simply ended has no line of its own. 14px stand between messages.
- **Finding words** ([ADR-0061](./docs/adr/0061-interns-are-found-by-what-was-said.md)): a field, which of the places it stands at (3/12), ∧ to the one before, ∨ to the one after, and ✕. On a wide screen the bar floats at the conversation's top right, a 240px field in the panel of a menu, and shows only for an intern opened from a search; on a phone it takes the whole bar, from the ⋯ page too. The newest place that says the most of the words comes first. A place out of sight comes to a third of the way down; one in sight moves nothing. It stays where it is, whatever arrives, until the Boss scrolls on.
- **Spacing:** 24px between messages; 12px next to an event, the instruction in progress or a reply being written; 8px between two events.
- **Copy** writes the message's own words, the Markdown as written, and the button turns to a check and says Copied. Where the browser has no clipboard (plain HTTP), it says to select and copy instead.

### Instruction in progress
While the intern is working, the newest end shows what it is doing, after the last message and before any reply being written. It is one line: the agent's name after a blue dot that breathes, how many tool calls the instruction has made (muted), and the newest call. That call is an icon for the tool's kind (a terminal, a file, a pen, a magnifier, a globe, the bot, a checklist, else a wrench), the tool's name, what it acts on in mono cut with an ellipsis, and the time. Where the call does not fit beside the count, as on a phone, it takes a second line. Pressing the count, which carries a chevron, opens one 28px row per call kept, oldest to newest, with only the newest in full ink; pressing it again closes them. It is neutral, never violet, because nothing waits on the Boss. It goes as soon as the instruction ends, and while a plan, an Approval or a question waits on the Boss, which the head and the dock already show. Phones drop the time. A side chat shows the same line without the chevron.

### The dock
Below the conversation, top to bottom: the task's notes; **this task's own requests**; the terminal's input control or a recovery choice when there is one; then the box to write in.
- **Requests:** while a task is open, its own Approvals, questions and forms wait here rather than in Awaiting your call: the same cards, answered the same way, in a panel (11.2px radius, the sm shadow) headed Awaiting your call and "1 pending", capped at half the screen with its own scroll; on a phone there is no panel and no heading, and 62% of the screen. Cards in it carry no lift of their own. Where the first request is taller than the panel, its answers stay at the panel's foot while the rest scrolls behind them, with why an answer did not go above them and what the lasting one grants below; those of a later request wait at its own end, so none is offered before what it asks has been on screen. On a phone three short answers share one row. j and k move between them and a and d answer them, as on the overview; an answered card stays where it was answered, and Dismiss returns focus to the box. A plan is not docked: it is answered in the box. Requests from other tasks stay in Awaiting your call, which the bar still counts in full.
- **The box to write in:** a card (16px radius, the composer shadow; on night the recess with no border or shadow) whose field is one line high while empty and grows with its words up to 28% of the screen, then scrolls. Under the field, a row holds the next-message mode, when the agent has one, then for a Boss Agent conversation its Model, Reasoning effort and Permissions with a refresh button, and the round **Send** button at its right (the shared control size, the ink filled, an arrow up). It is one line: choices that do not fit scroll sideways beside a pinned Send. While the intern is working and nothing is written, the same button is **Halt**, a filled square, and halts the instruction; typing turns it back into Send. Meanwhile the Mode chip is grey, and pressing it says why under the box for a few seconds; its title says it on hover. Enter sends and Shift+Enter adds a line; an input method's confirmation never sends, and Enter on an empty box never halts anything. A plan waiting for an answer shows its Execute and Continue planning above the field. On a phone the box is one line, the paperclip, the field and Send at 36px; the row of choices stands under it only while somebody is in the box or something waits in it, each choice its value alone in a 36px chip, all in sight. Every one takes its press within 44px.
- **Short screens:** when requests, expanded settings and the keyboard leave too little height, the requests give way first, down to 144px, and then the task itself scrolls vertically. Its conversation retains a small readable area and all dock controls remain reachable.
- **Unsent words** are kept for that task, in that tab only, and come back when the task is opened again; sending, or Sign out, forgets them.

### Side chats
A task's side chats ([ADR-0027](./docs/adr/0027-btw-opens-a-side-chat-a-fork-of-the-task.md)) take the right panel beside it, on any screen wider than a phone: about a third of the screen (between 320px and 460px) until its left edge is dragged, from 320px to as wide as the work. The width is kept on the browser, apart from the panel's. The task's Properties return atop its conversation while the panel is open, and the conversation narrows. On a phone the panel is the whole screen, a modal over the task.
- **Opening:** a quiet button in the bar after the task's trail, the message-square icon, "Side chats" and a count, shown only where the task can have one or has one; on a phone it is the first action of the conversation's ⋯ page. `/btw` or `/side`, with or without a question, does the same from the box.
- **Head:** the 48px heading and a close button. Under it, one row of rounded chips, one per side chat, oldest first, each a 7px state dot (green working, violet waiting, else muted) and its Title or "Side chat" and a time. The selected chip is on the recess. **New side chat** is the last chip; the row scrolls sideways and never wraps.
- **The side chat:** its state chip, with Halt and Archive as ghost buttons where they apply. Its conversation uses the Task Conversation's lines, flush left, with **Add to task** beside an answer's copy button. Its requests are below the conversation, in the cards used everywhere else. The box at the foot is the composer card without settings: the field and the round Send.
- **The task's own dock** holds the requests of its other side chats, named "Side chat · task".

### The Secretary
Its conversation fills the work as a task's does ([ADR-0041](./docs/adr/0041-every-conversation-opens-at-its-newest.md)): the Boss's words in the same blue bubble, the Secretary's as unframed prose whose sentences keep the measure while code and tables take the width, its cards beside the words that made them and as wide as those, before they are answered and after. The box at its foot is the composer card: the field, the paperclip, and at its corner a round **Stop** (a filled square) beside **Send** while it works.

### Terminal view
A Terminal fills the work like a task does, and keeps no right panel. Its name is the bar's last crumb, and the bar holds its state chip (Connecting… blue, Connected green, Reconnecting… amber, Leader offline and Ended muted, Unavailable red), then Copy, Paste where the browser lets the page read the clipboard, and **Close terminal**, which asks first. The terminal sits in one bordered 8px-radius box filled with `--term-bg`. Each live Terminal has its own frame stacked in that box; only the current one is visible, and none is ever moved, since moving a frame reloads it.

What is said of it lies over its top, centred on the panel's ground with the md shadow: the question before it is closed, that text was copied, or why it ended or cannot connect, with Retry where the reason may pass. Nothing that comes and goes takes room from the terminal, which would give the Shell another size each time. While what is typed goes nowhere, the terminal is drawn at half strength.

- **On a touch screen** ([ADR-0058](./docs/adr/0058-a-terminal-fits-a-phone.md)) one row of keys follows, 36px high on the recess at 13px and 500, each taking a press within 44px. It scrolls sideways: Esc, Tab, a sticky Ctrl (on the primary fill while armed), Ctrl+C, Paste, ↑, ↓, Enter, then the rest. Text that a finger chose has a round blue handle at each end, and Open for a web address, Copy, Select all and Cancel in the row's place. A box to paste into takes that place too, where the page may not read the clipboard. Scrolled back, the terminal has Jump to latest at its lower right, and a 3px mark at its right edge while it moves. Lines, blocks and marks are drawn from `shell-marks.woff2`, each as wide as its cell, and letters from the phone's own monospace.
- **On a phone** the terminal runs from edge to edge in no box, its text 11px. Its state and its Leader stand under its name in the bar, as a conversation's do. ⋮ has the text's size between − and +, which leave the menu open, Wrap lines with a tick while it is on, and Close terminal, whose question stands at the terminal's foot.

### Files
A file opens over the page it was opened from ([ADR-0043](./docs/adr/0043-a-file-opens-over-its-page-and-markdown-reads-formatted.md)): on a wide screen over the work column, with Activity and Properties still beside it; on a phone over the whole screen, side chats included. The page underneath is kept as it was, out of sight. The head stays at the top while the file scrolls: Back, "Files", and at its end Home, Up and Refresh. One row under it says where: the Leader, the path and Open. Back, Escape, or the page's own step in the breadcrumb, which ends with the file's name, return to that page in one step however many files were opened since; the browser's or phone's Back steps through them one at a time.
- **A folder** is a bordered list with one 48px row for each entry, its icon before its name.
- **An open file** has a row of its own over it, which a folder has not: its name and size, muted, and at the end Reading | Source, Download and Copy.
- **Reading | Source:** a two-part switch, the pressed half on the recess in full ink. A Markdown file opens in Reading, unless a reference names a line; a text file opens in Source. Copy takes the text either way.
- **On a phone** one row of 48px stands over the file ([ADR-0057](./docs/adr/0057-a-phone-shows-its-tables-as-rows.md)): ‹; the file's name (15px, 600) over its folder and Leader (12px, muted), each cut with an ellipsis; Reading | Source, 34px high on the recess with the pressed half on the ground; and ⋯, whose menu begins with the size, has Download, Copy, Refresh, Up and Home, an icon before each word, and ends with the Leader, the path and Open, which stay at its foot while one of them is in use, for the keyboard leaves it less room. That a text was copied is said for four seconds on the primary fill, over the file's foot. Source has all the room under the row and no panel round it, and a folder's entries run from edge to edge, 44px each.
- **Reading:** the conversation's Markdown at the page's width, 15px with a 1.65 line height. Front matter is a code block of at most eight lines that scrolls inside. HTML stays visible as text; comments are left out. Pictures are links, as in a reply.

### Interns Table
A panel with a border and 8px radius; a phone has [rows of its own](#interns-on-a-phone-signature-component) instead. Headers are 12px 500 muted with no fill; rows are 60px high with 16px at the sides, border dividers and an opaque recess tint on hover; no stripes. Interns is the overview's one list of tasks, live and finished, each task in one row. Its columns run, left to right: Intern (pinned), State and last activity, Project and Leader, Origin, then the actions (pinned). A cell is two lines, each on one level across the row: the state's chip over the age, the Project over its Leader, the origin over the agent and its settings. The Intern column holds the agent's Title as the link into its conversation (a modified click opens another tab), over one line of words. It takes the width the others leave, down to 200px or 42% of a narrower list, so the table stands beside an Activity panel of 530px without scrolling. A Project is its folder's name, and the path shows on hover.
- **Show:** one picker. **Unarchived** comes first and is the default: everything not archived, off duty included. Then one state (Awaiting your call, Working, Standing by, Off duty) or residency (Warm, Cold) among those, then **Archived** and **All tasks**. The choice is kept across reloads.
- **Search** ([ADR-0061](./docs/adr/0061-interns-are-found-by-what-was-said.md)): a field of up to 320px before Show, the magnifier in it and, once it has words, an ✕. The table then lists what was found, in two groups, each under a 32px row with its name and count: Titles and projects, then Conversations. The line under a Title is the sentence that was found, *You:* before the Boss's own, and in how many places there are more. Over the table a line names the one Leader, Project or Repository that is searched, with *Search all Leaders* at its end; under it another names the Leaders that were not searched. Nothing found stands in the table's place, with a button for All tasks. An empty field the Boss is in opens the last five searches under it, as a menu.
- **Order:** what awaits the Boss first, then the pinned ones in the order they were pinned, then the new reports, then the rest on duty, then what is off duty or archived, each of these most recent first. Archived on its own runs most recently archived first.
- **The line under a Title** is the first of these there is: what became of a Halt or Let go, or why an Archive or Restore has not happened; what the intern asks; the newest it has said, while it works; how its last instruction ended, in its own words, with "Instruction failed" in stopped red. It is what [a phone's row](#interns-on-a-phone-signature-component) says too.
- **One colour a column:** the Title is in full ink and what stands beside it muted, whatever the state of the row, which its chip says; a cold intern's has a hollow dot. In the other tables a whole row recedes where what it names is away or off: a Leader, a disabled account, a Project of an offline Leader.
- **The pin** stands after the Title, 24px wide in a hit area of a control's height. It shows while the pointer is on the row, and always once the intern is pinned. Where nothing can hover it is always there, at half strength while the intern is not pinned.
- **Row actions:** Archive, or Restore on an archived row, Halt where something runs, and Let go, at the shared control size. While the whole table fits they are buttons; once it scrolls, a row with more than one folds them into a ⋯ of the same size, named Actions, which opens them in a recess row under it. Escape or the ⋯ again closes that row. Let go asks in a recess row under its intern, with Let go and Keep, in place of the opened actions; left alone, it withdraws after 15 seconds. A row opened under an intern stays in the visible part of the table as it scrolls.
- **What the scope names** is not said again: the Leader's line goes on a Leader's overview, and while the fleet has a single Leader; the whole column goes on a Project's.
- **No Refresh:** the list follows the stream. The Leaders are asked for finished tasks again when a task starts, ends, is archived or restored, when a Leader comes or goes, when the scope changes or Show switches to or from Archived or All tasks, and on the way back from another view.
- **Management tables** follow the same rule. What failed is said in the row, under its name, whole and on as many lines as that takes. A new badge or password opens in a recess row under the row it is for, with Copy beside each thing to copy and Done. A cell that wraps keeps a width of its own.
- **Leader management** has rows of 72px. The Leader's name is the link to its details, and under it is its version, `current → new` while that is behind HQ. Then come its state over a chip for each count of interns; its host; its load, memory and storage, each a name, a 48px meter and what is left, in columns of their own; and a line for each agent. Update, Agents, New badge and Remove stand behind its ⋯.
- **Accounts** put the account first, over its role, and have *Allow HQ updates* as a checkbox in a column of its own. They stay a table on a phone, where the Admin's page has no layout of its own.

### Interns on a phone (signature component)
The same Interns and the same Show, as rows the width of the screen, a hairline between them and no panel round them.
- **Groups**, in this order, each a 12px 600 muted heading with its count: Awaiting your call, Pinned, New report, working, standing by, quiet for 3 days, off duty. An intern with only background work left is working. The most recent comes first; one at work keeps its place by when it last came to rest, and pinned ones stand in the order they were pinned. One of those that awaits the Boss is in the first group meanwhile. Only the default Show has groups.
- **A row:** the Title (15px, 600; 500 once nothing in it is new) on up to two lines; its words (13px) on two, or three where it waits on the Boss or has a new report; then one 12px line: a 7px dot with the state's word, how many requests wait when there are several, the Project, the age. The Title and the words are cut with an ellipsis, never the state. The words are plain: what it asks, else the newest it has said while it works, else its last result. For a request, the time left stands in place of the state's word, and turns with the countdown.
- **One line** for an intern quiet for three days or off duty, and for a pinned one that stands by: its Title and its age in 44px. The Title of a pinned one is muted while its Leader is offline.
- **A small pin**, 14px and muted, stands before the Title of a pinned intern wherever it is not under Pinned. It is not a button: an intern is pinned from its conversation's ⋯ page.
- **A Leader's own list** has its Terminals too, in a group of that name after Awaiting your call and Pinned: a row of one line each, the terminal icon before its folder · command, and when it was last used.
- **A search** is a page of its own: the field in the bar on the recess, 36px high in a 44px press, between ‹ and Show; under it the same groups and lines as over the table, as rows. A row has its state, its Project, its age and in how many places it was found, and no button. The keyboard goes as the results are scrolled.
- **The one button** is Archive, an 18px icon in a 44px column at the row's end, at once and without asking; Restore on an archived row. An intern that waits or works has none.
- **The notice:** what became of an archive or a restore stands over the bar of pages for six seconds, on the primary fill, with Restore.
- **The open conversations** use the same one-line row, the state as a dot whose word is read out, and an X that closes the tab.

### Leaders and Projects on a phone
Leader management, Projects and System status's Leaders ([ADR-0057](./docs/adr/0057-a-phone-shows-its-tables-as-rows.md)), as rows the width of the screen, a hairline between them and no panel round them.
- **A row:** the name (15px, 600), then a 13px line for each thing there is to say, the first in ink and the others muted, whose parts have a dot between them. It is as tall as its words. A press on it opens what it names. ⋯, an 18px icon in a 44px column, opens the row's actions under it as words without borders; a question, a new badge and a profile open there on the recess.
- **A Leader:** a 7px dot with Online, or with Offline and when it was last seen, and the interns on duty by state; its CPU, memory and storage in use, as percentages; whether it runs what HQ does, and which of its agents are missing or behind; then what went wrong. Its version and its host are on its details.
- **A Project:** its Leaders, its interns with those that work or want the Boss in brackets, and its last activity; then its Repository, or its folder, and its branch.
- **In System status** a Leader's percentages stand beside its dot, over its host, and it has no ⋯.

### New conversation on a phone
＋'s page: the bar says New conversation after ✕. The projects are 36px round chips, the three used last and a menu for the others, the chosen one with a 2px ink edge; under them the field takes the height that is left, the focus in it from the start; at the foot, over the keyboard, the choices as in a conversation's box, then the paperclip and Send.

### Management views
Projects, Leader management, Message channels, Notifications, System status, Help, a Leader's details, Todos and Your account fill the work column under the bar, which holds their title and buttons.
- **Lists** are tables, as the Interns Table says, and [rows on a phone](#leaders-and-projects-on-a-phone). System status lists the User's Leaders as one: the Leader's name (the link to its details), its state, its host with the time of its report, then CPU, memory and storage, each a value over a thin meter, in columns of one width.
- **Cards** stand side by side, as many as fit at 22rem each, those of a row equally tall: a Leader's details, System status's channels and its three charts. In a Leader's details each name is in a 112px column beside its value, on the same line in every card, and its addresses are a table of interface, type and address.
- **Help** is prose, without cards: its topics flow into columns of about 24rem, 32px apart, each under its title.
- **What came of a press** is said in its row, or in its form. On Settings, Notifications, Agents and Message channels one line at the view's top says it, and sticks to the top of the screen while the view is scrolled.
- **Projects** are one table, a row per Repository or lone Project, in the sidebar's order of Leaders and then by name, so rows never move under a tap. Its columns: the name, which opens the interns its row counts (a Repository's as a filter, a Project's own view); Leader; Interns as chips; Last activity; Profile, only its state, which opens the words under the row, where Edit profile opens its box too, and which is left out while no Project has one; Repository, without `github.com/`; Branch; Directory, which takes the width the others leave; then Initialize, Edit profile and Delete as the row's actions. A cell with nothing to say is blank. A Repository on several Leaders is one row: its Leader, Branch and Directory cells hold a line for each Leader, and it has a Delete for each. One that no Leader has as a Project says so under its name and has no actions. A Leader's interns in no Project or Repository share one *Elsewhere* row after its Projects. The Leader column hides while the fleet has a single Leader.
- **System status** opens with HQ, the Leaders and the channels at a glance, a card for each; on a phone they are three 44px lines of one panel.
- **Message channels:** each channel's button writes its state beside its light, which is hollow while there is nothing to run, green while it runs and amber where something is missing. On a phone they are equal tiles in one row, the state under the name. The editor's cards sit side by side in reading order, in columns of at least 22rem; once a channel is set up and its QR card is gone, its status runs along one line across the top.
- **Forms** are as wide as what they ask for: Add Leader and Create account hold one name field beside their button, and Add project is one column: the Leader, then its folders under the path box, which names the folder to add until another path is typed. Add Leader opens from the bar's **Add Leader**, as Add project does from **Add project**, and stands open while there is no Leader yet.
- **Settings** are rows of 48px with a hairline under each: the choice's name in a 224px column, then its select, its checkbox or its button. The Secretary's follow under a heading of their own, and end with a table of what it used. On a phone each period of that table is a row: the period and its cost, over the other numbers with their names.
- **A Leader's agents** are one bordered row each, 8px apart: a 28px tile, the name over its version and state, and at the end its buttons and its switch.
- **Notifications** (推送) is Management's item after Message channels: its title and Help in the bar, then its four groups, each a heading over its own table of *Category*, *Activity* and *Channels*, which stand at the same places in all four. A row is the category's name and a checkbox for each surface; a change saves at once and is announced. A category that cannot be switched off says *Always* instead, and one that never appears on a surface has a dash there. What each category holds is Help's to say, not the view's.

### Todos
The User's own list, a management view with no panel: under the bar, one row to add by (the field, named *New todo*, and the primary **Add**), and the open Todos, newest first, in a bordered list with border dividers.
- **A row:** a checkbox named by the Todo's title, inside a label with the shared control target size; the title in 14px, with up to three lines of its notes muted under it; its age, the full time on hover. **Plan**, **Edit** and **Delete**, all ghost and Delete in red, stand at the end of the title's line, after the age, at the shared control size. Each conversation a Todo started shows its prompt on one line, and has *View conversation* at its end. On a phone the list runs from edge to edge with its titles at 15px; the three fold behind a ⋯ (named Actions) that opens them under the words, the age moves below the title, and › stands for *View conversation*.
- **Ticking** moves the Todo at once, and focus stays where it stood in the list it left. Done Todos fold under **Done** and their count, the most recently done first, struck through and muted.
- **Edit** turns the row into its form: Title, Notes, **Save** (primary) and Cancel; Escape cancels. Another device's change redraws around an open form, never through it, so its words, caret and input method stay put.
- **Delete** asks in a recess row under it, with Delete and Keep; left alone, it withdraws after 15 seconds.
- **In the navigation**, Todos follows the Secretary at the top of Workspace, with the number still open in muted digits. It is a tally, not a call: never the violet badge, the tab title or the favicon.

## Do's and Don'ts

### Do:
- **Do** keep hue for states and use the same badge wherever an individual intern appears.
- **Do** use the radius scale: 6.4px for controls, 8px for cards and nav items, round for chips, counts, dots and icon-only buttons.
- **Do** give new text, a new row or a new button the size of what it stands beside, and end it on the same line.
- **Do** set in mono only what is copied or typed as it stands, and give what ticks, or stands under another number, tabular figures.
- **Do** pair every state colour with a word; a dot or tint never stands alone.
- **Do** keep Awaiting your call first in the overview's work and lift only its cards.
- **Do** keep a task's conversation oldest first, following its end only while the Boss is there.
- **Do** define every new colour for both schemes as a `:root` custom property in `app.css`.
- **Do** put an icon beside its word, as a sibling of the `data-i18n` element.
- **Do** gate motion behind `prefers-reduced-motion: no-preference` and limit it to arrivals, "still trying" pulses and the panel the Boss folds away or brings back.
- **Do** route every visible string through a `data-i18n` key and check the layout with CJK text.

### Don't:
- **Don't** add a brand hue, use the mark's cyan or red outside it, colour a heading, or use a state hue as decoration.
- **Don't** put a shadow on a resting panel (a table, an empty state, the right panel). New conversation is a box to write in, and lifts as one.
- **Don't** load web fonts, icon fonts or anything cross-origin, use a `data:` image, or use inline `style`/`<script>`. The CSP forbids all of them.
- **Don't** pill-shape a button that has a word on it, or invent a radius outside the scale.
- **Don't** capitalise or letter-space anything but the sidebar's section labels, and never in CJK.
- **Don't** let the page scroll as a whole, or give the frame a transform.
- **Don't** let a table's row grow with its words: cut them, and show the whole on hover. Only what failed is said whole. A phone, where nothing hovers, gives a line the room it needs.
- **Don't** stack a table's rows into blocks or hide its header; let it scroll sideways with its name and actions pinned. A phone's rows are drawn for it and say what matters there: they are no table that gave way.
- **Don't** animate anything that did not just change, and never loop motion except the reconnecting and draft pulses.
- **Don't** make the primary button the risky choice. Reject and Let go are danger; Approve for this intern is never primary.
- **Don't** explain Boss Agent on the page: no intro under a heading, hint under a control, or note on defaults, saving, privacy or scope. A label, a state, an error that says what to do, or a question before something destructive; the Help view teaches the rest. `pnpm lint` checks this in `en.json`.
