# T3 Code's sidebar: what each thread is doing

How T3 Code's web sidebar marks a thread that is working, waiting on its user or
finished but not yet seen. Read on 2026-12-18 from its `main` branch (commit `080d15d`)
on GitHub; nothing was built or run, so colours and icons come from class names. Orca is
noted at the end. It informed the interns at work or waiting that HQ's Workspace lists
under their Leader and Project ([DESIGN.md](../../DESIGN.md), Components).

## A row's status takes the place of its time

- **Where.** A sidebar row shows its thread's title and, at its end, how long ago it
  moved. When the thread has a status, an icon and a word take that place
  (`apps/web/src/components/SidebarThreadRow.tsx`: "The status takes the time's place").
  The older coloured pill, `resolveThreadStatusPill` in `Sidebar.logic.ts`, is now drawn
  only in the command palette; the sidebar used it until about v0.0.20.
- **Statuses, the first that applies** (`resolveThreadListStatus`,
  `packages/client-runtime/src/state/threadStatus.ts`):
  1. Approval (amber shield): an approval is pending, the thread's or a subagent's.
  2. Input (indigo question mark): a question is pending; "Needs you" when only a
     background task flagged as needing the user is.
  3. Request: a guest's message is waiting.
  4. Connecting, Reconnecting or Offline (muted), only while the thread is at work.
  5. Waiting (grey): running, but blocked on another thread.
  6. Setting up or Working (blue dashed circle with an elapsed time): preparing, queued,
     starting, running or waiting.
  7. Waiting (grey): the run ended but background work goes on.
  8. Limited (amber, a usage limit) or Failed (red). Failed goes once the run is seen.
  9. Woke (blue alarm clock): a snooze ended since the last visit.
  10. Done (emerald check): a completion not yet seen.

  So a request beats work, work beats Done, and a plan to review shows as Done.
- **Seen.** Done means the latest run completed after the thread's `lastVisitedAt`.
  That timestamp is kept on the server, so every device shares it. The client moves it
  forward only while the thread's chat is open and the window is visible and focused.
  Seeing the row in the sidebar does not count, and "Mark unread" moves it back.

## How the list is ordered

- **By default, one inbox across projects**, in sections: Pinned, Active, Working,
  Snoozed and Settled. A thread that leaves Working, finished or needing its user, goes to
  the top of Active. Working is a shelf at the bottom that starts collapsed and never holds
  a thread that needs the user. Settled shows 10 threads, then more in pages of 25.
- **Per project**, as an opt-in (`boringSidebarEnabled`), threads sit in project folders
  by their latest user message, 6 to a folder before "Show N more". A folder's header
  carries one dot for its hidden threads, the most urgent first: needs you, then failed,
  then working, then done.
- **Folded away**, the sidebar leaves only its toggle, with no badge. A count shows
  outside it: the dock badge in the desktop app, a redrawn favicon in a browser.

## Orca

Orca's sidebar lists its worktrees as cards, each with one mark for all its agents: a
spinner while working, a question mark for a permission, a red dot for a failure, a grey
dot when interrupted and a green dot when done
(`src/shared/worktree/row-display/worktree-status-rollup.ts`).

## What HQ took

- The state as a word in its hue at the row's end, kept whole while the Title gives way.
- A finished report that leaves once it is read, as Done and Failed do, with the read
  kept on the server for every device, as HQ already did.
- A request ahead of work, and work kept apart from a report.
- Since 2027-01-02, pinned ones in a section of their own over the rest, whatever Leader and
  Project they are of ([ADR-0059](../adr/0059-pinned-interns-stay-at-hand.md)).

**Left out:**
- The inbox across projects: the Boss wanted each intern under its Leader and Project.
- A row moving to the top when its work ends: a Project's interns go by kind, then by the
  longest wait or by creation, so a row moves only when its kind changes.
- The ticking elapsed time, and the folder's summary dot: a folded Leader still shows
  the Projects with interns listed, and their rows.
