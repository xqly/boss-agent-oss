---
status: accepted
---

# The Android app shows the Hub's own page

The Operator answers from a phone. The Hub's page already does everything there:
Sessions, Approvals, questions and forms, Shells, Todos, files. It is laid out for
a phone screen and checked on one. What a browser tab cannot be is an app on the
home screen that opens straight onto the fleet, and later the place a push
notification lands. ADR-0008 named native Android and iOS apps on the Client API
as the next clients. This records what the first one is.

## Decision

- **The app frames the page; it does not redraw it.** One Activity holds a WebView
  on the Hub's root. The page signs in, keeps its token and talks to the Client API
  itself, as it does in a browser. The app has no screen of its own except choosing
  the Hub. A second set of screens would have to follow every change to the page's
  roughly eleven thousand lines. The Client API remains the contract for native
  screens, should one ever be worth it.
- **One Hub, an https origin, checked before it is kept.** The Operator types the
  address once. The app keeps nothing until that origin answers
  `GET /api/v1/health` as a Boss Agent Hub. Plain `http` is refused, since the page would
  send its sign-in over it. The Hub can be changed from the icon's long-press menu,
  or when it cannot be reached.
- **Nothing else stands in the app's frame.** A navigation to any other origin
  (a link in an agent's reply, say) opens in the phone's browser. Otherwise a page
  from elsewhere could sit inside the app's frame and ask for the Hub password.
- **The sign-in stays on the phone.** The token lives in the WebView's storage, as
  the page keeps it. The app opts out of cloud backup and device transfer.
- **Its words are in the catalogs.** The app's own messages are the `app` group of
  `packages/i18n/locales/`, translated in the same change as every other message.
  The build turns that group into Android string resources. The page inside the app
  speaks its own catalogs, as it does in a browser.
- **It lives in this repository, apart from the workspace.** `apps/android/` is a
  Gradle project. Neither the pnpm workspace nor `pnpm build`, the tests, or a Node
  or Hub install touches it. It holds source only, because every Node install
  carries the repository's whole history. Google publishes no Android build tools
  for ARM64 Linux, so it builds on macOS, Windows or x86_64 Linux, and in CI.

## Consequences

Nothing changes on the Hub or on any Node. A change to the page reaches the app
the moment the Hub serves it; the app needs an update only for its own frame.

The page cannot hand a downloaded file to the app: it builds a `blob:` address
only it can read. Downloading a file from the app therefore says to use a browser
instead.

Push is a separate decision. The push-Device registry and `PushSender` are as
ADR-0008 left them, and the app registers no Device yet. On the Operator's phone
there are three channels to choose between. FCM needs Google services and a route
to Google. The phone maker's own channel needs an account with that maker. A
connection the app holds open needs none of these, but costs battery and needs an
exemption from the phone's background limits.

*2026-12-19:* the Operator chose the connection the app holds open
([ADR-0046](./0046-the-android-app-holds-its-own-connection-for-push.md)).

*2026-12-19:* the app has no reload of its own, so its page could stay days behind the
browser's. An open page now moves to the one HQ serves by itself
([ADR-0047](./0047-an-open-page-follows-the-files-hq-serves.md)).

*2026-12-20:* the app's own parts change only with a new package. Releases are now signed
with one key, published by CI and offered by HQ, and the app installs them itself
([ADR-0048](./0048-the-android-app-updates-itself-from-hq.md)).

*2026-12-27:* the app has a second screen of its own. It says what the connection is doing
until the page is there to say it ([ADR-0054](./0054-the-boss-sees-what-the-connection-is-doing.md)).
