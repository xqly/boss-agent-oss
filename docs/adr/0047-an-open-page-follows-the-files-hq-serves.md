---
status: accepted
---

# An open page follows the files HQ serves

The Android app ([ADR-0028](./0028-the-android-app-shows-the-hub-page.md)) frames HQ's
page and has no reload of its own. Android keeps it, and since
[ADR-0046](./0046-the-android-app-holds-its-own-connection-for-push.md) its process,
alive for days. On 2026-12-19 the Operator found the app showing an older page than the
browser after a day of page changes. Two things kept it old:

- **The page compared builds, not files.** It offered *Reload for the new version* when
  HQ's build commit differed from the one it saw at sign-in. HQ reads the page's files
  on every request, so a page-only change goes live with a fast-forward of HQ's checkout
  and no restart, and the commit stays. A page brought back from a kept copy (a
  recycled app, a restored tab) also signed in against the new HQ, and took the new
  build as its own.
- **Nothing reloads the app.** A browser tab is reloaded or reopened by hand. The app's
  page is reloaded only when Android recreates it.

## Decision

- **HQ names the page it serves.** The page's version is a digest of every file the
  page can load, catalogs included. HQ works it out again when a file's size or time
  changes. A fast-forward changes it without a restart, and a restart that changes no
  page file leaves it as it was. `GET /api/v1/health` reports it as `page`. It is no
  secret: the page itself carries it.
- **The page knows which one it is.** HQ writes the version into `index.html` as it
  serves it, in `<meta name="boss-page">`. A copy kept by a phone or a tab keeps the
  version it was served with, whichever cache brought it back.
- **A page reloads by itself as it opens or comes back into view,** when HQ's version
  differs from its own. That covers loading, `visibilitychange` to visible and a page
  restored from the back-forward cache. The app's WebView turns hidden and visible with
  its activity. The Operator is arriving, not in the middle of something, so the reload
  looks like the page opening. Drafts live in storage and come back.
- **Unless the reload would take something away:** words in the box that has focus,
  files waiting to go with a message, or a change still waiting for its answer. A
  reload could lose that answer, or send the change twice. The page waits for the next
  return.
- **While in use, it only offers.** The page asks every minute while in view, and when
  the stream reconnects after HQ restarts. A page out of date shows *Reload for the new
  version*, as before, and never reloads under the Operator.
- **Once per version.** If a reload brings back the same page, because a cache keeps
  it anyway, that tab does not try that version again. The button stays.

## Consequences

- The app and the browser show the same page after each change, at the latest once
  the Operator comes back to them. Neither needs an app update or a reload by hand.
- A page open when this ships still runs the old code. It moves to the new code once:
  through the old button, which the restart's new commit shows, or by closing the app.
  After that it follows by itself.
- The button no longer appears after a restart that changed only server code. The
  page's files are the same, so a reload would load the same page.
- Every open page asks `/api/v1/health` once a minute while in view. The answer is a
  few hundred bytes, and HQ reads only the files' sizes and times unless one changed.
- The app's own parts (its frame, notifications and icon) still change only with a
  new APK.

*2026-12-27:* the document names its files by the page's version, and the browser keeps
those. The document itself is still never kept. The reload on return says *Updating to the
new version…* instead of nothing
([ADR-0054](./0054-the-boss-sees-what-the-connection-is-doing.md)).
