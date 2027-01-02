---
status: accepted
---

# Pinned interns stay at hand

On 2027-01-01 the Boss wrote: 「添加一个实习生置顶的能力」, to be able to pin an intern.

The page places interns by what goes on: what awaits the Boss, work, then whoever moved last. An intern the Boss comes back to for days had no place to be found in:

- **The sidebar** drops it as soon as it stands by.
- **The Interns list** lets it sink as others move.
- **HQ itself** forgets it a day after it went off duty. It also forgets every intern of a Leader that is away when HQ restarts.

## Decisions

The Boss answered fifteen questions by the next day and took every recommendation.

### What a pin does

- **It keeps an intern at hand until it is unpinned:** at work, standing by, off duty, or with its Leader offline. Nothing else changes, neither what is sent to a phone nor how the intern runs.
- **It belongs to the account.** HQ keeps it, and every page the Boss has open follows at once.
- **Pinned interns stand in the order they were pinned,** the newest last, whatever each is doing.
- **Archiving an intern takes it out of sight,** and restoring it puts it back where it was.
- **At most 100.** An archived intern cannot be pinned, nor a side chat apart from its task.

### Where pinned interns stand

- **In the sidebar,** in a section of their own over the Leaders, with those of every Leader: a line each, the Title and the state. The Project and the Leader are in its tooltip. None is listed again under its Project, and its Leader's violet count has it as before.
- **In the Interns list,** after what awaits the Boss and before all others. One that awaits the Boss stands with the rest that do, and comes back once it is answered. New reports, which a wide screen's list mixed with what awaits the Boss, now follow the pinned ones, as on a phone.
- **On a phone,** in a group of their own with its count. One that stands by or is off duty takes one line; one at work or with a new report says what it says elsewhere. Outside that group a small pin stands before the Title.
- **A list of one Leader, Project or state** has those pinned ones that belong in it. The sidebar always has all.
- **Tabs and a phone's menu** stay as they were.

### How one is pinned

- **On a wide screen,** with a pin after the Title. In the Interns list it shows while the pointer is on the row; in the sidebar it takes the place of the state; in an open conversation it is always there. It is an outline to press, and filled once the intern is pinned.
- **On a phone,** from the conversation's ⋮ page, beside Browse files and Archive. The rows have no button for it, and holding one does nothing.
- **By the Secretary,** at once when asked ([ADR-0039](./0039-the-secretary-does-what-the-page-does-at-once.md)). It sees what is pinned, too.

## How it holds

- **`session_pins` in `hub.db`** (schema v25) has each pinned intern, when it was pinned, and the Leader's own summary of it as HQ last had it. A Leader that is removed takes its pins along.
- **HQ's own picture comes first, and that summary only where it has none** (`pinnedSessions` in `packages/hub/src/pins.ts`). `PinKeeper` writes the summary anew with each event of the intern. When a Leader is back, it asks there for a pinned intern that the inventory leaves out. One that was archived meanwhile goes out of sight, and one the Leader no longer has is unpinned.
- **`GET /api/v1/pins`** lists them, `POST …/sessions/:sid/pin` and `…/unpin` change one, and `pins.changed` tells the account's open pages. No Leader is told of a pin, so none needs an update, and one that is offline stands in no one's way.
- **`pinnedInterns`, `inListOrder` and `phoneGroups`** in `logic.js` place them. What awaits the Boss is settled before any pin is looked at.

## Consequences

- **HQ has to be updated for it,** not only its page. The page shows no pin anywhere while HQ is older than it.
- **The pinned intern of a Leader that is away is greyed,** with the state it was last known to be in.
- **The sidebar is as much longer as there are pins.** An intern that stands by had no line there before.

## Considered

- **Pins kept by the browser,** as its tabs are. A phone and a computer would each have their own.
- **Pinned ones before what awaits the Boss.** Half a dozen take most of a phone's screen, and the request that holds an intern up would be below.
- **The last active first, or an order made by dragging.** There are few of them, and a row that stays where it is is found without reading. Unpinned and pinned again, one goes last.
- **Under its Project as well as in the section.** That is the same row twice.
- **A button on a phone's rows, or a long press.** A row's one button archives, and a second beside it would be pressed by mistake. Nothing shows that a long press is there.

T3 Code's sidebar starts with a section of pinned threads as well ([t3-sidebar-status](../research/t3-sidebar-status.md)).
