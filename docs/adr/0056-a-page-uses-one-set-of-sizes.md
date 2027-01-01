---
status: accepted
---

# A page uses one set of sizes

On 2026-12-29 the Boss said that HQ's web page still had many uncomfortable places. Measured in a window of 1470×830, nineteen of its views had text in 25 sizes, 12.35, 12.5, 12.6 and 12.83px among them. The rows of the Interns table had four heights and those of Projects four, because names and state chips wrapped. Cards side by side ended at different heights, and buttons at different edges. The Boss wrote: 「我认为当前网页和app的设计不一定要统一，但是一定大小要统一，美观，不要出现一个页面，元素大小不对齐之类的不美观的问题」

So the page and the app may differ, as ADR-0053 has it. Within one page, things of one kind are one size, and what stands side by side lines up.

## Decisions

- **Six sizes of text.** 14px for what is read, 13 and 12 for what goes with it, 15 for a section's title and 20 for a figure. The headings inside a reply or a document are 20, 17 and 15. No text takes its size from what it stands in: an `em` is where most of the 25 came from.
- **One height for each kind of thing.** Buttons and fields are 36px. A table's row is 48px with one line, 60 with two and 72 in Leader management, which has three; its header is 36. A chip is 22px and keeps to one line. Cards have 16px inside and 16 between them, and those side by side are equally tall. 32px stand between sections, 12 between a title and what it heads, and 16 above a view's first thing.
- **A row keeps its height.** A long name is cut with an ellipsis, and the whole of it shows on hover. It wrapped to two lines before.
- **The Interns table says two things in a cell.** State and last activity share a column, and so do Project and Leader. The chip says only the state that most wants the Boss's eye; the rest shows on hover. Under each name is one line: what the intern asks, else the newest it has said while it works, else what it last did. The phone's rows say the same. The table fits beside an Activity panel of 530px, where it used to scroll.
- **A column that says nothing on any row is left out,** as a Project's profile is while none has one. The Leader's already was, where there is only one.
- **What is seen lines up, not its box.** A button without a border, or an icon, ends with its words or its drawing where the rest of the page ends. Its padding goes past that edge.
- **Mono is for what is copied or typed:** a path, an address, an id, a version, a branch or a command that stands in a column or a box of its own. Within a line of words such a thing takes the line's face, and so do names, times and counts. The rule was that everything a machine wrote is mono, which set half of each row in another face.
- **A fact is said once.** The bar says that the link is lost, and nothing while it is not. A Leader's version is one line, `current → new` while it is behind HQ. A Repository on GitHub goes without `github.com/`.
- **Lint holds the text to its sizes.** `boss/text-sizes` fails any other in `packages/hub/web/*.css`. A phone has three more: 10 and 11px for the bar at its foot, and 16 for a page's title. The screen before HQ has answered keeps its 16px, because the Android app draws the same one.

## Consequences

- New text takes the size of what it stands beside, and a new table one of the three row heights. Only the text is checked by lint. Heights and edges are measured in a drawing of the page.
- A long name is read whole on hover, or on the page it opens. A touch screen wider than a phone has only the second.
- On a phone, the management tables still scroll sideways. They become rows next, in these sizes and with the phone's 44px controls ([ADR-0057](./0057-a-phone-shows-its-tables-as-rows.md)).
