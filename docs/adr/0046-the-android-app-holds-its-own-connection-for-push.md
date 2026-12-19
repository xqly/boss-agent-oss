---
status: accepted
---

# The Android app holds its own connection to HQ for push

[ADR-0028](./0028-the-android-app-shows-the-hub-page.md) made the Android app a frame
around HQ's page. It left push as a separate decision, so the app showed no
notifications. The page cannot show them either: a WebView has no Web Notifications,
and the page only sounds while it is open. HQ already built a payload for every event
worth a push. Its categories and the Notifications view's Channels column (推送) came
from ADR-0029 and ADR-0044, and a `collapse_id` lets a reminder or a decision replace
its request. But its only sender was a no-op.

ADR-0028 named three channels. On 2026-12-19 the Operator chose the third, a connection
the app holds open, over FCM and over notifications only while the app is open:

- FCM needs a Firebase project, a service-account key on HQ, and a phone that can
  always reach Google.
- The phone maker's channel needs an enterprise account with that maker.
- While-open-only stops within minutes of leaving the app, once the phone freezes it.

## Decision

- **HQ sends the pushes itself.** `GET /api/v1/push` is a Server-Sent Events stream for
  the signed-in User. HQ writes each push message to it as it is made, after the same
  checks as Device push: the User's own Leaders only, nothing while they are disabled,
  and only the categories on in their Channels column. A decision always goes, so it clears
  its request from every phone. A plain HTTP response, not a WebSocket, so the app reads
  it with Android's own `HttpURLConnection` and needs no library. A comment every 45
  seconds keeps the carrier's NAT open and lets the app tell a dead connection from a
  quiet one.
- **A gap is filled, and what waits is always listed.** Each push carries an id from this
  HQ run. For an hour, HQ keeps each User's last hundred pushes. A phone that reconnects
  with `Last-Event-ID` gets what it missed, but only the last of each `collapse_id`. A
  request answered while the phone was away therefore arrives as its decision, which
  clears it, rather than ringing first. Every connection then gets `pending`: each
  request still waiting, as its own push. A request made while the phone was away
  still rings, even across an HQ restart, which loses the kept pushes. A request
  answered elsewhere leaves the phone. The phone remembers which requests it has shown,
  so one the Boss swiped away does not come back on every reconnect; its reminders
  still do.
- **The page hands over its sign-in.** The app adds a `bossApp` object to HQ's own
  origin only, and only in the top frame, through `WebViewCompat.addWebMessageListener`.
  When a User signs in on the page, the page posts the token to it; when they sign out,
  it says so. The app keeps the token in its private preferences, which are already
  excluded from backups. A sign-out, a password change, a disabled User or expiry ends
  the stream as it ends the page's own. The app then says the sign-in has ended, and
  waits for the next one. Choosing another HQ drops the sign-in and every notification.
- **A foreground service holds the connection.** It uses the `specialUse` type, because
  no other type fits a connection held all day. `dataSync` stops after six hours on
  Android 15. A foreground service keeps its network in Doze. It reconnects with backoff
  when the network blinks, at once on a new network, after the phone restarts and after
  the app is updated. Its own notification sits on a minimal, silent channel and says
  only whether it is connected. The app asks for notifications on Android 13 and later.
  It asks once to be exempt from battery optimisation. The phone maker's own limits
  (ColorOS's auto-start and background activity, say) are switches only the Boss can
  set.
- **Two channels.** Approvals, questions and their reminders use a high-importance
  channel that pops up and sounds; task results use the default one. The title is HQ's,
  with its category label; tapping a push opens its task in the page. Which categories
  arrive at all is still the Channels column, so the Android channels only set how loudly.
  A push sounds whether or not the page is open, as the Operator chose for ADR-0029.

## Consequences

The payload never leaves the connection between HQ and the phone, though it still
carries no `tool_input`. The Device registry and `PushSender` stay as the seam for an
APNs or FCM sender. Neither is written, so registered Devices still get nothing.

The connection costs some battery: one wake for each push and for each heartbeat. The
connection notification stays in the shade while the Boss is signed in. An HQ older
than this answers `404`; the app stops trying until the page next hands it a sign-in.

A phone maker that kills the service anyway stops the pushes with no message, since
the app is no longer running to send one. The connection notification is then missing
from the shade. The real phone's settings and checks are in the Operator's manual check
list, not in this repository.

[ntfy](https://ntfy.sh)'s Android app delivers instantly the same way: a foreground
service holding a stream to a self-hosted server, with a battery-optimisation prompt.
