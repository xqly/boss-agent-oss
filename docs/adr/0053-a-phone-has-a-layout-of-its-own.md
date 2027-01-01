---
status: accepted
---

# A phone has a layout of its own

> **Amended 2027-01-01.** A new conversation's model is no longer remembered as before, on a phone or a wide screen: the Project's configured model comes first, then the Leader's, then the one last chosen in that Project ([SETUP.md](../../SETUP.md)). The one last chosen used to hold for every Project of the Leader, and to stand before a configured one. The Boss wrote: 「我希望模型当前的选择优先级按照项目配置，leader配置，上次项目选项来」. Effort and permissions are remembered as they were.

> **Amended 2026-12-31.** In the menu, each Project has its own count of what waits on the Boss, and a folded Leader still shows the Projects that have one. The menu had left its interns to the list and kept the count at the Leader alone, so nothing there said which Project it meant. The Boss wrote: 「当前的app，提示的紫色信息，没显示到具体的项目」.

On 2026-12-25 the Boss wrote: 「当前的 APP，它的使用体验不是特别的好。主要感觉很多重要信息没有显示完全，以及空间利用率不是特别好。所以，我希望你给我梳理并优化一下当前这个 APP 的排版和布局，使其有更好的使用体验。」

The app shows HQ's own page ([ADR-0028](./0028-the-android-app-shows-the-hub-page.md)), so this is the page in a phone's browser as well. A phone had the wide screen's layout in one column. Measured on a page of 360×736 CSS pixels, with 40 interns, two requests and five reports not yet read:

- **The list** began 4085px down, under seven cards and the New conversation form. A title had about 80px beside its state, so 32 of 39 were cut, and a result showed 3% of its words.
- **A conversation** had 514px to read in, 223px with the keyboard up, and 101px while the intern asked something. Every message had the agent's name over it and a 44px row under it for its copy button and time.
- **Everything but the list** was a menu away, and a new conversation began with a scroll to the form and its pickers.
- **Back** left the conversation while the menu or its Properties lay over it, and left the app from a conversation that a notification had opened.

## Decisions

The Boss answered Q1–Q22 on 2026-12-25 and took every recommendation. All of this is a phone's alone (760px or narrower); a wider screen stays as it was. Text keeps its sizes. A control may look smaller than 44px, and still takes a press within 44px.

### The list of Interns

- **The app opens on it.** The interns stand in groups by what each needs of the Boss: awaiting their call, a new report, working, standing by, quiet for three days, off duty. One that has only background work left is working. In each group the most recent comes first, and an intern keeps its place while it works.
- **An intern is a row as wide as the screen:** its title on up to two lines, its words on two, then its state, Project and age. The words are the newest it has said while it works, else its last result, without their Markdown marks. One that waits on the Boss has what it asks, on up to three lines, and the time left to answer; a new report has three lines too.
- **One quiet for three days, or off duty, takes one line:** its title and its age.
- **Nothing is answered in the list.** A request is answered in its conversation, where it is read in full.
- **A row's one button archives, without asking.** What became of it is said over the bar of pages for six seconds, with Restore; after that the intern is under Archived. An intern that waits or works has no button. Halt and Let go are in its conversation.

### The pages

- **A bar at the foot** leads to Interns, Activity, a new conversation (＋), the Secretary and Todos. It stays while the Boss scrolls and goes while they type. A conversation, a new one, a file and a Terminal have the screen without it.
- **The top bar** has the menu, the page's name, the list's filter and the open conversations. The link shows only when it is lost.
- **The tabs are a number,** as in a phone's browser. It opens the list of open conversations, to switch to one or close it.
- **The menu** keeps the Leaders with their Projects, Management and the account.

### A new conversation

- **＋ opens a page to type in at once.** The project is the one whose list was open, else the last one used. The three used last are buttons, and the others are in a menu. The model, effort and permissions are remembered as before.
- **The conversation takes that page's place** once it is created: Back leads past it.

### A conversation

- **No name over a message.** Its copy button, its time and how long the instruction took share one small line. A time is the hour and the minute; the day's name stands between two messages where the day changes.
- **The box to write in is one line** until the Boss is in it. Then its four choices stand under the words, each as its value alone.
- **A request stands straight over the box:** what it asks, its answers on one row, and the rest behind two quiet links.
- **⋯, or the title, opens the conversation's own page:** Side chats, Browse files and Archive (or Halt) at the top, then its facts, the ids last, and Let go at the foot, which still asks first.
- **‹ leads to the list,** and counts the other interns that wait on the Boss.

### Back

- **Back closes what lies over the page first,** then goes to the page before, and leaves the app only from the whole list.
- **A conversation opened by a notification has the list under it.**

### Decided too, and still to come

- **Leaders and Projects** are rows as well: a Leader's state, interns, CPU, memory, storage and whether an update waits; a Project's Leader, interns, last activity, repository and branch.
- **A file's five rows of controls** become one: Back, its name, Reading | Source, and ⋯ for the rest.
- **A line of Activity** opens its conversation, and says the intern, the category, the time and two lines of what it holds. Its label still opens the category's switches.

These came on 2026-12-31 ([ADR-0057](./0057-a-phone-shows-its-tables-as-rows.md)).

## How it holds

- **`packages/hub/web/phone.js`** draws what only a phone has: the rows, the bar of pages, the open conversations, the projects of a new one, the ⋯ page's facts and the box at rest. The state, the requests to HQ and the actions stay `app.js`'s. `(max-width: 760px)` decides, in the script as in the stylesheet, so turning the phone or widening a window lays the page out again.
- **What is listed and said** is decided in `logic.js`: `phoneGroups`, `requestWords`, `plainWords` and `phoneLines`. Every request the page has heard of gets a row, whatever the page knows of its intern.
- **A control that a phone has elsewhere is the same element, moved:** the New conversation form, the filter and the account's buttons. It keeps its words and what it does.
- **`packages/hub/web/layers.js`** stands between the page and the browser's history. Each step says how deep it lies and whether it is a list. What lies over a page is a step of its own while it is open: the menu, the ⋯ menu, a conversation's ⋯ page, its side chats, the open conversations. Closed in any other way, it takes its step back, so no press of Back does nothing.
- **The app asks the page.** The page says whether Back has anywhere to go, `{"t":"back","can":…}`, each time that changes, and the app's Back runs the page's own `history.back()`. `WebView.canGoBack()` and `goBack()` pass over the steps a page made without a touch, and the list put under a notification's conversation is one.
- **The rules** are the last section of `app.css`.

## Consequences

- **HQ serves two new files,** so this ships with HQ's update, not with a checkout's fast-forward. The app's part of Back needs a new release of it. An app not yet updated closes what lies over a page too, but still leaves from a conversation that a notification opened.
- **Of [ADR-0045](./0045-the-work-takes-the-room.md), a phone keeps** the bar that folds while the Boss reads. This replaces its Awaiting your call and New conversation atop the overview, its panel button, its account button, its tabs and the choices that always show under the box.
- **Every other list stays a table** that scrolls sideways, as on every width since 2026-11-24, until the second change (ADR-0057).
- **An intern is drawn twice,** as a table's row and as a phone's. What a row says or does is changed in both places.

## Considered

- **The table, scrolled sideways with its name and actions pinned.** It was the choice of 2026-11-24 for every width. On 360px it leaves the title 80px and hides the project and the age.
- **Answers in the list.** Three lines are not what a request asks for, and an Approval would be a slip away while scrolling.
- **Asking before archiving.** One press more for each of a day's results, for something Restore undoes.
- **Folding the bar of pages while the Boss scrolls,** as the top bar folds. 54px more to read, and the way to any other page would have to be called back first.
- **Native screens in the app.** The phone's browser would keep the old layout, and every later change would be made twice.
