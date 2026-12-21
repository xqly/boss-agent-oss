---
status: accepted
---

# The Android app updates itself from HQ

The Android app ([ADR-0028](./0028-the-android-app-shows-the-hub-page.md)) changes
only with a new package: its frame, its notifications
([ADR-0046](./0046-the-android-app-holds-its-own-connection-for-push.md)) and its icon.
Until now the only packages were CI's debug builds, kept as a run's artifact. Getting
one meant signing in to GitHub, unpacking a zip and moving it to the phone. Each run
signed with a key made for that run, so a newer package would not install over an
older one: the Operator uninstalled first, which dropped the app's HQ address and
sign-in. The version was written by hand and never changed. On 2026-12-20 the Operator
asked for the app to fetch its update itself and install it from inside the app.

## Decision

- **One release key.** Every release build is signed with the same key, which Android
  requires before a package installs over the last. It is a PKCS12 file held in the
  repository's Actions secrets, with a copy kept by whoever made it. Its certificate
  names nothing but *Boss Agent*. Pull requests from forks get no secrets, and their
  release builds stay unsigned.
- **The version counts commits.** CI passes the number of commits on main as the app's
  versionCode, and the name is `0.<n>`. Main only moves forward, so each release is newer
  than the one before it. A build made elsewhere is version 1, older than any release.
- **A release only when the app changed.** On main, CI publishes the release package as
  the GitHub Release `android-0.<n>`, with `boss-0.<n>.apk` and `boss-android.json`.
  That file gives its version, commit, size, SHA-256 and a fingerprint of what the app
  is built from: `apps/android/` and each catalog's `app` group. When the newest Release
  has the same fingerprint, nothing is published. A change to the page, its words
  included, reaches the app through the page itself (ADR-0047) and makes no new release.
  Releases are public, as the repository is. The phone is given HQ's address after
  installing, so a package holds nothing of a deployment.
- **The app follows HQ.** HQ looks at the Releases of the GitHub repository its
  checkout's `origin` names, at start and every 10 minutes, asking with the list's
  ETag. It offers the newest Release whose commit is in its own history. A Release
  built after HQ's code waits until HQ runs that code, so the app's native parts never
  talk to an HQ older than themselves. HQ downloads the package once, checks it against
  its description, keeps it in `android/` beside its database, and reports it as
  `android` in `GET /api/v1/health`.
- **The phone downloads from HQ.** `GET /api/v1/android/app.apk` serves the package
  with no sign-in, like health. It is the same file GitHub publishes for anyone, and a
  first install happens before there is an app to sign in with. The phone needs no route
  to GitHub and no GitHub account. The page signs in with a header, not a cookie, so a
  download link in a browser could not carry a sign-in anyway.
- **One tap, inside the app.** The page asks the app's frame which release it is.
  Inside a release app older than HQ's offer, the bar shows *Update app*, which opens
  Settings, and Settings shows *Update app* beside the app's version. The app then
  downloads the package from HQ and checks its size and SHA-256 against health. It also
  checks that the package is the same app, the offered version, and signed as the
  installed app is. Then the app hands the package to the phone's installer. From
  Android 12 an app updating itself may do that without the installer's question, and
  it asks for that; a phone that insists asks once more. The first time, the phone
  asks to let the app install apps. Progress and what failed are shown in Settings,
  and nothing happens without the tap: no update installs in the background, and none
  is forced.
- **Debug builds stand beside it.** They are signed with the key of the computer that
  built them, so they could never install over the release. They get their own package
  name and the label *Boss Agent Debug*, and the page offers them no update.
- **The first install comes from a browser.** In a browser, and in an app from before
  this, Settings offers HQ's package to download. The older app cannot install it in
  place: its key was thrown away with its CI run. It is uninstalled once.

## Consequences

- The Operator merges an app change and updates HQ, as for any change. The app then
  shows *Update app*, and one tap, with the phone's own confirmations, installs it.
- Every phone with an app from before this has to uninstall it once, and sign in again
  in the new one.
- The release key has to be kept. Without it the next release cannot install over the
  app, and every phone uninstalls once more.
- HQ needs to reach `api.github.com` and `github.com`. It writes what fails to its log and
  goes on offering what it has. An HQ whose checkout is not from GitHub, or that runs no
  known commit, offers no app, and its phones install by hand.
- The app's release can no longer be inspected from a computer's `chrome://inspect`: a
  debuggable package would let a connected computer read its sign-in. A debug build,
  beside it, can be.
- Rolling back means uninstalling: Android refuses an older version over a newer one.
  A broken release is fixed by the next one.
