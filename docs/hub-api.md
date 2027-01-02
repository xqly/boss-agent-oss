# HQ Client API, v1

This is the contract between Boss Agent's HQ and its clients: the web page it serves today, and the Android and iOS apps that will come later. It covers every endpoint, frame, and error and close code. ADR-0008 explains why HQ is shaped this way. Payloads that are Control Protocol messages (interns, Approvals, events) are defined in `packages/protocol/src/control.ts` and `session.ts`, and are passed through unchanged.

This document speaks the office words of [CONTEXT.md](../CONTEXT.md) ([ADR-0034](./adr/0034-the-boss-reads-an-office.md)). Paths, fields, parameters, frames and codes keep the code's names: HQ is `hub`, a Leader `node`, an intern `session`, an instruction `turn`, a Terminal `shell`, a Proposal `card`, and a badge a Node token.

A Leader (`node`) is always named in the URL path or in the envelope around an event, never inside a Control message. Approval ids and intern ids (`session_id`) are unique only within one Leader, so a client must key everything by `(node, id)`.

## Basics

- **Base URL:** `https://<hub>:<port>`. The default listen address is `127.0.0.1:7878`. It is `http` only on loopback, behind a TLS proxy, or when the Boss set `insecure`.
- **Versioning:** every path starts with `/api/v1`. `GET /api/v1/health` reports `api: 1`. Changes within v1 only add fields, so clients must ignore fields they don't know.
- **Encoding:** except file content downloads, request and response bodies are JSON (`application/json; charset=utf-8`). A request body is limited to 64 KiB. Times are milliseconds since the epoch, in HQ's clock.
- **CORS:** there is none. The page is same-origin and native apps are not browsers.
- **Caching:** every API response carries `Cache-Control: no-store`.
- **HQ's own answers:** every one carries `X-Boss-HQ: 1`. One without it is a proxy's, whatever its status says.
- **Compression:** an answer of 1400 bytes or more comes with `Content-Encoding: br` or `gzip` to a client whose `Accept-Encoding` names one.

## Authentication

HQ has accounts ([ADR-0012](./adr/0012-users-own-nodes.md)):

- a **User** owns Leaders, and sees and steers those Leaders alone;
- the **Admin** keeps the accounts, and steers no Leader.

Sign in with `POST /api/v1/signin` (below) to get a **sign-in token** (`bau_…`). Every endpoint except `/api/v1/health`, `/api/v1/signin` and `/api/v1/android/app.apk` requires one:

```
Authorization: Bearer bau_…
```

A sign-in token lasts 30 days. It ends early when it is signed out, when its User changes their password (every other sign-in of theirs ends), when the Admin resets that password, and when the Admin disables the User. After that it answers `401 unauthorised`: sign in again. A Leader's **badge** (`bal_…`) is never accepted here (`403 wrong_scope`), and a sign-in token is never accepted on the Leader link.

**What each account may reach:**

- A User reaches `/me`, `/signout`, `/status`, their own `/channels`, `/notifications`, `/todos` and `/pins`, and every route below about Leaders, interns, Approvals, events, devices and pushes, filtered to their own Leaders. A Leader that is another User's answers `404 unknown_node`, exactly as a name nobody has.
- The Admin reaches `/me`, `/signout`, `/users`, `/status`, `/hub/metrics`, `/hub/logs` and `/hub/update`. Leader, channel, notification, Todo and pin routes answer `403 users_only`.
- Only the Admin reaches `/users`; a User gets `403 admin_only`.
- HQ's resource details, `/hub/metrics` and `/hub/logs` are Admin-only. A User's `/status` includes only HQ's version and reachability, never its machine readings or global counts.
- `/hub/update` and `/hub/update/check` require the Admin role or `permissions.update: true`. This permission grants only HQ self-update and does not change the account's role or Leader ownership.

A registered push device may add its id, which only changes the `decided_by` recorded for its answers:

```
X-Boss-Device: <device id from POST /api/v1/devices>
```

An id that is unknown, or registered to another User, is ignored.

## Errors

Every error has the same shape. Some errors add fields beside `error`:

```json
{ "error": { "code": "already_resolved", "message": "Approval a1b2 was resolved elsewhere" },
  "outcome": "deny", "decided_by": "hub:ann" }
```

| Status | `code` | When |
|---|---|---|
| 400 | `bad_request` | Malformed JSON, a missing or mistyped field, or a bad query parameter |
| 400 | `weak_password` | `POST /me/password`: the new password is under 8 or over 256 characters |
| 400 | `invalid_settings`, `missing_credential` | A channel form has invalid values or lacks a required credential. No settings or receiver changed. |
| 401 | `unauthorised` | No sign-in token, or one that has expired or ended |
| 401 | `wrong_password` | `POST /signin`: the username and password do not match. An unknown username and a disabled User get the same answer. |
| 403 | `wrong_scope` | A badge on the Client API, or a sign-in token on the Leader link |
| 403 | `wrong_password` | `POST /me/password`: the current password is wrong |
| 403 | `admin_only` | A User on `/users`, `/hub/metrics` or `/hub/logs` |
| 403 | `update_forbidden` | A User without update permission on `/hub/update` or `/hub/update/check` |
| 403 | `users_only` | The Admin on a route about Leaders, channels, notifications, Todos or pins |
| 404 | `not_found` | No such endpoint |
| 404 | `unknown_node` | No Leader of yours with that name, whether nobody's or another User's |
| 404 | `unknown_user` | No User with that name |
| 404 | `unknown_approval` | HQ knows no such pending Approval and no `session_id` was given |
| 404 | `unknown_session` | The Leader has no record of that intern |
| 404 | `unknown_shell` | The Leader has no such Terminal: it was closed, it exited, or it never existed |
| 404 | `unknown_category` | `PUT /notifications/:category`: no notification category has that id |
| 404 | `unknown_device` | No such registered device |
| 404 | `unknown_todo` | No Todo of yours with that id, whether nobody's or another User's |
| 404 | `unknown_channel` | The channel kind is unsupported, or removal names an unconfigured channel |
| 405 | `method_not_allowed` | Wrong HTTP method |
| 409 | `name_taken` | `POST /nodes`: a Leader, anyone's, already has that name |
| 409 | `username_taken` | `POST /users`: an account already has that username |
| 409 | `already_resolved` | The Approval was settled already, by another surface or an earlier request. Carries `outcome` and `decided_by`. |
| 409 | `directory_browsing_unsupported` | The Leader needs an update before it can browse folders or start an intern with `cwd`. Nothing was sent. |
| 409 | `project_add_unsupported` | The Leader needs an update before it can save Projects. Nothing was sent. |
| 409 | `project_remove_unsupported` | The Leader needs an update before it can remove Projects. Nothing was sent. |
| 409 | `directory_create_unsupported` | The Leader needs an update before it can create folders. Nothing was sent. |
| 409 | `project_config_changed` | Projects changed on disk outside the page. Safely restart the Leader to reload its configuration before changing Projects. |
| 409 | `logs_unsupported` | The Leader needs an update before its service logs can be read. Nothing was sent. |
| 409 | `shell_unsupported` | The Leader needs an update before it can be asked about Terminals. Nothing was sent. |
| 409 | `shell_unavailable` | The Leader cannot open a Terminal now. Carries `status`, and `error.key` from `web.shell.status`. |
| 409 | `shell_limit` | The Leader already has as many Terminals as it allows. Close one first. |
| 409 | `session_options_unsupported` | The Leader needs an update before model/effort/work-mode discovery or an explicit conversation override. Nothing was sent. |
| 409 | `session_archive_unsupported` | The Leader needs an update before it can archive or restore work. Nothing was sent. |
| 409 | `search_unsupported` | The Leader needs an update before its interns can be searched. Nothing was sent. |
| 409 | `session_busy` | The intern is working or waiting for a response, or a prompt is being prepared. Finish the instruction and resolve its requests before archiving. |
| 409 | `credential_in_use` | A bot/app credential is already assigned on this HQ, including in a disabled entry. No owner or credential is disclosed. |
| 409 | `settings_changed` | Channel settings changed on disk outside the page; safely restart HQ before retrying. |
| 409 | `update_running` | An update is already under way: the Leader's on `POST /nodes/:node/updates`, HQ's own on `/hub/update`. Carries `update`. |
| 409 | `hub_update_refused` | `/hub/update`: HQ cannot update itself now. `error.key` says why, from `hubUpdate`. Nothing changed. |
| 409 | `hub_updating` | `POST /nodes/:node/updates` while HQ updates itself. Nothing was sent. |
| 409 | `todo_limit` | `POST /todos`: you already have 5000 Todos. Delete some first. |
| 409 | `pin_limit` | `POST …/pin`: you already have 100 pinned interns. Unpin one first. |
| 409 | `session_archived`, `side_chat` | `POST …/pin`: the intern is archived, so restore it first, or it is a side chat, which is not pinned by itself |
| 409 | `category_locked` | `PUT /notifications/:category`: approvals, questions, plans to confirm, replies and the Secretary's answers are always sent and shown |
| 409 | `category_not_on_surface` | `PUT /notifications/:category`: that category never appears on the `surface` named |
| 413 | `too_large` | The body is over 64 KiB |
| 422 | `wrong_decision` | `allow_*` for a question or form, `answer` for an Approval, or `allow_session` where the agent did not offer it |
| 422 | `check_failed` | The platform did not confirm the channel's identity. The old settings and receiver are retained. |
| 422 | `directory_unavailable` | A folder cannot be browsed: it is missing, is not a directory, or the Leader's account cannot access it. Carries the translated `notice.directoryUnavailable` key and `path` parameter. |
| 422 | `directory_name_invalid` | `POST /nodes/:node/directories`: the name is not a single folder name. Carries `notice.directoryNameInvalid` and `name`. |
| 422 | `directory_create_failed` | `POST /nodes/:node/directories`: the Leader could not make the folder, because its parent is not writable or a file already has that name. Carries `notice.directoryCreateFailed` and `path`. A 500 with this code means the Leader failed unexpectedly. |
| 422 | `logs_unavailable` | `GET /nodes/:node/logs`: the Leader could not read its log directory. On `GET /hub/logs` the same code is a 503: HQ could not read its own, or was started without one. |
| 422 | `rejected` | The Leader refused to start an intern, or to take a prompt into one. `message` is the Leader's own words, in English, for example about an unknown Project. When the Leader has a catalog key for them, `error` also carries `key` and `params`, so a client can show them in its own language (see [Languages](#languages)). Carries `session_id`. |
| 429 | `too_many_attempts` | `POST /signin`: too many failures for that username (5) or from that address (20) within 15 minutes. `Retry-After` says how long, in seconds. |
| 500 | `internal` | A bug in HQ. The details are in its log. |
| 500 | `shell_failed` | The Leader could not open the Terminal. |
| 500 | `settings_failed` | HQ could not persist channel settings, or saved them but could not construct the receiver. Refresh the channel's state before retrying. |
| 500 | `project_config_unavailable`, `project_save_failed` | The Leader has no config file for saving Projects, or could not write it. The running Project list is unchanged. |
| 503 | `node_offline` | The Leader is not connected. **Nothing is queued**, so retry after it reconnects. |
| 503 | `setup_unavailable`, `settings_unavailable`, `restart_failed` | Channel setup is unavailable, or its receiver could not be safely replaced. |
| 504 | `node_timeout` | The Leader is connected but did not answer a query within 8 s |

## Endpoints

### `GET /api/v1/health`
Needs no authentication.
```json
{ "ok": true, "version": "0.3.0", "api": 1, "page": "3f2a9c0d1e4b5a67", "now": 1790000000000 }
```

`page` names the page HQ serves now: a digest of all its files, catalogs included,
which changes when they do, with or without a restart. HQ writes the same value into
the page as it serves it, in `<meta name="boss-page">`; a page whose own value differs
is out of date ([ADR-0047](./adr/0047-an-open-page-follows-the-files-hq-serves.md)).
An older HQ leaves it out.

`android` is the release of the Android app HQ offers, when it offers one
([ADR-0048](./adr/0048-the-android-app-updates-itself-from-hq.md)):

```json
{ "android": { "code": 61, "name": "0.61", "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", "size": 6291456 } }
```

`code` is the app's versionCode and `name` its versionName; `sha256` and `size` are the
package's. An app whose own versionCode is lower can update to it. An older HQ, or one
that offers no app, leaves it out.

### `GET /api/v1/android/app.apk`
Needs no authentication. The package `android` in health describes, as
`application/vnd.android.package-archive`, with `Content-Disposition: attachment;
filename="boss-<name>.apk"`; `HEAD` gives its headers alone. `404 not_found` when HQ
offers no app. It is the package the repository publishes as a GitHub Release: HQ
fetches it once, checks it, and serves it so that a phone needs no route to GitHub.

### System status and resource history

#### `GET /api/v1/status`

Requires a sign-in. Reads the current cached picture without probing Leaders or
message platforms. A User receives:

```json
{
  "now": 1790000000000,
  "hub": { "ok": true, "version": "0.3.0" },
  "nodes": [{
    "name": "laptop", "online": true, "version": "0.3.0",
    "last_seen_at": 1790000000000, "report": "NodeReport or null",
    "report_at": 1790000000000
  }],
  "channels_available": true,
  "channels": [{
    "kind": "opaque-kind", "name_key": "catalog.key",
    "configured": true, "enabled": true, "running": true, "starting": false,
    "secret_set": true, "identity": "verified app identity", "operator": "bound user",
    "pinned": true, "checked_at": 1790000000000, "error": null
  }]
}
```

Only the calling User's Leaders and channels appear. Channel summaries omit form
definitions, configuration values, credential paths and credentials; identity,
operator, check time and catalog-backed error can be null. `running` says the
receiver started, not that phone delivery or card actions have been verified.
If no channel setup service is installed, `channels_available` is false and
`channels` is empty; machine status remains available.

The Admin receives `{now, hub}` only. Its `hub` additionally contains `report`,
`report_at`, `collection_failed` and `counts: {accounts, nodes, online_nodes}`.
`accounts` counts all accounts, including Admins and disabled Users. `report` is
`{sampled_at, host, service, resources, network?}`, using the same host/resource
definitions as `NodeReport`, and `service` has the fields of `NodeReport.daemon`
for HQ's process. It contains no agent inventory, User settings or Leader
reports. A failed collection retains the last report and its original receipt
time; before the first success both are null. `ok` confirms this request to HQ
was served, not the health of every resource or channel.

#### `GET /api/v1/nodes/:node/metrics?range=24h`
#### `GET /api/v1/hub/metrics?range=24h` (Admin)

Leader history is available only to its owner, even while the Leader is offline.
HQ history is Admin-only (`403 admin_only` for a User). Both return:

```json
{
  "node": "laptop",
  "range": "24h", "from": 1789913600000, "to": 1790000000000,
  "sample_interval_ms": 60000, "interval_ms": 300000,
  "points": [{
    "at": 1789999800000, "until": 1789999920000,
    "sampled_at": 1789999920000, "samples": 3, "break_before": false,
    "cpu": { "mean": 0.25, "peak": 0.4 },
    "memory": { "mean": 0.6, "peak": 0.65 },
    "disk": { "mean": 0.5, "peak": 0.5 }
  }]
}
```

- `range` defaults to `24h`; only `1h`, `24h` and `7d` are accepted. Other
  values return `400 bad_request` with `error.key: "web.status.invalidRange"`.
- Sampling is every minute. The 1-hour view returns minute points; 24 hours
  groups by 5 minutes, and 7 days by 30 minutes. Aggregates contain the
  arithmetic mean and peak of usage fractions (0–1). Memory/disk use is
  `(total - available) / total`. Disk is the service account's home filesystem.
- `at` and `until` delimit the actual readings in a group on HQ's receipt
  clock; `sampled_at` is the latest reading's machine clock. The response window
  is on HQ's clock. Points are ordered by receipt time. HQ history has
  `node: null`.
- Missing minutes split groups even within the same bucket. `break_before`
  prevents drawing a line across a gap over 90 seconds; null metric values
  also break that metric's line. Groups split when a metric becomes available
  or unavailable. Nothing is zero-filled or interpolated.
- CPU needs two readings and is averaged over the report's sampling interval.
  CPU history is null when that interval is absent, invalid or over 90 seconds
  (for example after an outage). Old Leaders can retain memory/disk history
  without supplying CPU usage.
- History lives in HQ's existing SQLite database for 7 days, collected while
  no page is open. Expired rows are pruned on HQ startup and hourly. Manual
  Leader refreshes update the current report but do not add historical samples;
  concurrent report requests share one in-flight query.
- Deleting a Leader deletes its history. A later enrolment under the same name
  inherits none of it, even for the same owner. Delayed responses from revoked
  or superseded connections cannot write reports or history for its successor.
  Restarting HQ retains history; shutdown and offline periods remain gaps.

### Accounts

#### `POST /api/v1/signin`
Needs no token. The username is taken in any case; the password exactly as typed.
```json
{ "username": "ann", "password": "…" }
```
returns
```json
{ "token": "bau_…", "user": { "id": "u_…", "username": "ann", "role": "user", "permissions": { "update": false } },
  "expires_at": 1792592000000 }
```
`role` is `user` or `admin`. A wrong password, an unknown username and a disabled User all answer `401 wrong_password`. Too many failures answer `429 too_many_attempts` with `Retry-After`. Keep the token as you would a password.

#### `GET /api/v1/me`
Who this sign-in belongs to, and how their answers are recorded:
```json
{ "user": { "id": "u_…", "username": "ann", "role": "user", "permissions": { "update": false } }, "decided_by": "hub:ann" }
```
Every public account object includes `permissions.update`: true for the Admin,
otherwise the User's saved grant. Existing and newly created Users default to
false. An older HQ omits `permissions`; clients treat that as no extra permission
for Users and retain the Admin's built-in update capability.

#### `POST /api/v1/me/password`
`{"current": "…", "password": "…"}` returns `204`. The new password is 8 to 256 characters. Every other sign-in of this User ends, and their streams are closed; this one carries on. A wrong `current` is `403 wrong_password`.

#### `POST /api/v1/signout`
Ends this sign-in and returns `204`. Its stream and Terminal connections are closed at once.

#### `GET /api/v1/users` (Admin)
Every account, with each User's Leaders: whether each is online and when it was last seen, and nothing about what it is doing.
```json
{ "users": [ { "id": "u_…", "username": "ann", "role": "user", "created_at": 1790000000000,
               "permissions": { "update": false }, "disabled": false, "last_signin_at": 1790000500000,
               "nodes": [ { "name": "laptop", "online": true, "last_seen_at": 1790000600000 } ] } ] }
```
`last_signin_at` is null for an account that has never signed in. The Admin's own `nodes` is always empty.

#### `POST /api/v1/users` (Admin)
`{"username": "bob"}` creates a User and returns `201 {"user", "password"}`. The password is generated, 16 characters, and returned this once; give it to them privately. A `password` in the request is used instead, and then `password` in the answer is null. Usernames are 1 to 32 characters: lower-case letters, digits, `.`, `_` and `-`, starting with a letter or digit. A taken one is `409 username_taken`. Admins are made only from a shell on HQ's machine (`boss hq add-user <name> --admin`).

#### `POST /api/v1/users/:username/password` (Admin)
Resets a User's password to a generated one and returns `200 {"user", "password"}`, the password shown this once. Every sign-in of that User ends.

#### `PUT /api/v1/users/:username/permissions` (Admin)
`{"update": true}` grants HQ update permission; `{"update": false}` revokes it.
Exactly this boolean field is accepted; other fields or values are `400 bad_request`.
Returns `200 {"user": …}` with the updated public account. Repeating a setting
is idempotent. It reaches ordinary Users, including disabled ones; an Admin or
an unknown username is `404 unknown_user`. A User, even one with update permission,
gets `403 admin_only`. HQ logs the actor, target and new setting.

Permission changes preserve current sign-ins and take effect on their next
request. Checks and starts recheck after reading the request body, before calling
the updater. A job already accepted continues if its requester's grant is revoked.

#### `POST /api/v1/users/:username/disable` and `…/enable` (Admin)
Both return `204`. A disabled User cannot sign in, every sign-in of theirs ends, and nothing is pushed to their devices. Their Leaders stay connected and keep working, and any IM bot beside HQ keeps answering. These routes, like `password`, reach Users only: another Admin is `404 unknown_user`.

### Message channels (User)

The composer supplies a platform-independent form description. HQ and its
page do not select transports or interpret credential fields. All these routes
derive ownership from the sign-in: no username or User id is accepted in a form.
The Admin's sign-in and Leaders' badges are refused. Failures carry a translated
`error.key`; SDK messages, request URLs and secrets are never returned.

#### `GET /api/v1/channels`

Returns `{channels: [ChannelView…]}`, including supported but unconfigured kinds.
Each view contains:

- `definition`: opaque `kind`, catalog `nameKey`, an HTTPS `consoleUrl`,
  `fields`, `bindingField` and ordered `before`/`after` guide catalog keys.
  Optional `usage` lists catalog keys for what daily use is like on that
  channel; the page shows them in Help, and an HQ that predates them sends none.
  A field has `name`, `labelKey`, optional `hintKey`, `required`, `secret`,
  `advanced`, and optional select `options` of `{value, labelKey}`.
  Optional `scan: true` advertises the provider's QR setup flow.
- `configured`, `enabled`, `running`, `starting`, `secretSet`, `pinned`: booleans.
  `running` means the receiver started, not proof of phone delivery or callbacks.
- `values`: only public form values as strings. Secret values, credential paths,
  environment values and credential fingerprints are never included.
- `identity`, `operator`, `checked_at`, `error`: the last verified app identity,
  recognized or pinned recipient, check timestamp and a catalog-backed receiver
  error, each nullable. Checks are not persisted; startup rechecks enabled
  channels while the account page remains available.

#### `PUT /api/v1/channels/:kind`

`{values: {<field name>: <string>…}, enabled?: boolean}` returns
`200 {channel: ChannelView}`. Omitted values are retained; a blank secret retains
the saved credential, and a blank public optional field clears it. Only the
described fields are accepted: clients cannot supply file paths or API URLs.
An enabled save verifies bot/app identity before persisting. `enabled: false`
can save offline; sending only that switch disables an existing entry even if its
credential is no longer readable.

HQ atomically replaces its config and writes credentials to private files.
It stops and replaces only this User's selected receiver; no Leader, other receiver
or HTTP/WebSocket service restarts. Changing bot/app identity clears the old
recipient/card state. A start failure can still return a saved view with
`running: false` and `error`; clients must inspect these fields, not call any
`200` an accepted phone setup.

#### `POST /api/v1/channels/:kind/test`

Accepts the same form and returns `200 {identity, checked_at}`. Uses a saved
credential when left blank. No config, receiver, recipient or card state changes.
The check confirms platform identity only, never subscriptions, publication,
phone delivery or card interactions.

#### `POST /api/v1/channels/:kind/reconnect`

Returns `200 {channel: ChannelView}` after verifying and reconnecting the saved
channel. Enables a disabled entry and refreshes its bootstrap window. Existing
recipient and card state is preserved for the same identity.

#### `DELETE /api/v1/channels/:kind`

Returns `204` after removing this entry, stopping its receiver, clearing its
private recipient/card state and deleting its web-managed credential file.
User-managed credential files, Leaders, interns and other channels are retained.

#### `GET`, `POST`, `DELETE /api/v1/channels/:kind/scan`

These routes exist only for providers whose definition advertises `scan`.
`POST {}` begins a registration attempt or returns the current active attempt.
`GET` recovers its state after refresh. `DELETE {}` cancels an attempt that is
still preparing or waiting; a save already in progress returns `409 scan_saving`.
No username, callback URL, device code or credential is accepted from the caller.
An already-configured channel refuses creation with `409 channel_configured`.
The same authentication and User-only ownership rules apply to all three routes.

Each returns `200 {scan: ChannelScan | null, channel: ChannelView}`. A scan has:

- `id`: an opaque attempt id, scoped to this User and kind.
- `status`: `starting`, `waiting`, `saving`, `saved`, `cancelled`, `expired`,
  `denied` or `failed`.
- `expires_at`: the provider's deadline as Unix milliseconds, or null before
  the QR is ready.
- `verification_url` and `qr`: an official HTTPS confirmation link and square
  rows of binary QR modules, both null when no confirmation is pending.
  Clients draw the image with a four-module quiet zone. No third-party image
  service is needed.
- `error`: a catalog key or null; upstream diagnostic bodies are never returned.

The provider obtains credentials server-side. After the Boss confirms on
its official page, setup saves the credential privately, pins the scanning
identity and starts this receiver. If identity verification is not yet possible,
it retains the issued credential in a disabled entry so reconnecting can retry
without creating another app. A manual save cancels the old attempt and late
credentials cannot overwrite it. Disabling a User before the save prevents it.
HQ shutdown aborts registration. Pending attempts are not persisted across an
HQ restart; saved channels use the normal persistent config and secret files.

Clients may poll active attempts every two seconds and should stop on terminal
states or navigation/sign-out. `saved` means settings and receiver are ready,
not that real phone delivery or a card callback has been verified. Publication,
provider rollout and enterprise approvals still apply. A `200` is a progress
response, never proof of those checks.

### Leaders

#### `GET /api/v1/nodes`
Lists your Leaders, whether or not they are connected.
```json
{ "nodes": [ { "name": "edge", "online": true, "connected_at": 1790000000000,
               "last_seen_at": 1790000005000, "version": "0.3.0", "pending": 2,
               "report": NodeReport, "report_at": 1790000000000,
               "sessions": { "total": 4, "states": { "working": 1, "parked": 1, "settled": 2 },
                             "details": { "failed": 1 }, "stale": 0 } } ] }
```
- `pending` is the number of Approvals waiting on you.
- For an offline Leader, `connected_at` is null, and `version` is the version it ran when it was last connected, or null if it never was.
- `sessions` counts its interns by `state`, and by `detail` for those that have one (see HubSession). The interns that ended in the last day are counted as `exited`. `stale` counts the interns of a Leader that is offline.
- `report` is what the Leader last said about itself, and `report_at` when HQ received it. Both are null for a Leader that never has, including one too old to report. HQ asks each connected Leader when it connects and every minute after, and keeps the last answer, so an offline Leader still shows it:
  ```json
  { "sampled_at": 1790000000000,
    "host": { "hostname": "edge", "platform": "linux", "release": "6.12.107+deb13-amd64",
              "arch": "x64", "uptime_s": 86400 },
    "daemon": { "version": "0.3.0", "started_at": 1789990000000, "runtime": "20.19.2" },
    "agents": [ { "kind": "claude", "bin": "claude", "available": true,
                  "version": "2.1.283 (Claude Code)", "error": null, "checked_at": 1790000000000 },
                { "kind": "codex", "bin": "codex", "available": false,
                  "version": null, "error": "not_installed", "checked_at": 1790000000000 } ],
    "resources": { "load": [0.12, 0.3, 0.25], "cpus": 2,
                   "memory": { "total": 2047000000, "available": 548000000 },
                   "disk": { "path": "/root", "total": 54800000000, "free": 20400000000 } } }
  ```
  - `sampled_at` is on the Leader's clock; `report_at` is on HQ's.
  - Each agent's `version` is its own `--version` answer, read at most every ten minutes (`checked_at`). An unavailable one's `error` is `not_installed`, `timed_out`, or the agent's own words.
  - `load` is the one-, five- and fifteen-minute load average, null where the platform has none. `memory.available` is what new work can use, which on Linux is more than what is free. `disk` is the filesystem the Leader's home directory is on, in bytes.
  - Any part the Leader could not read is null.
  - Newer Leaders additionally report `host.os_name`; `daemon.pid` and
    `daemon.memory: {rss, heap_used, heap_total}` in bytes;
    `resources.cpu: {model, speed_mhz, usage, sample_ms}`; optional
    `resources.swap: {total, free}` in bytes; and `network`, at most 32
    `{name, address, family}` interface addresses excluding loopback.
    `cpu.usage` is a fraction from 0 to 1 averaged over `sample_ms` between
    readings, not a load average; both are null before a second reading or
    after counters reset. Older Leaders omit these additional fields. Network
    addresses do not establish public reachability. HQ validates these
    fields and discards unknown process or interface fields.

#### `GET /api/v1/nodes/:node/status`
One Leader as it is now: `{node, …the fields of GET /nodes, stale, error, now}`. A connected Leader is asked for its report first. For an offline Leader, the report is the last one it sent, `stale` is true and `error` is `offline`. If the Leader did not answer in time, `error` says so and the report is the last one.

#### `POST /api/v1/nodes`
Adds a Leader of yours: `{"name": "laptop"}` returns
```json
{ "node": { "name": "laptop", "created_at": 1790000000000 }, "token": "bal_…" }
```
with `201`. The badge (`token`) is returned this once, and only its SHA-256 is kept. Install it on that machine as `~/.boss/hub-node.token`, mode 0600, and point its config's `hub` section at this HQ. A name is 1 to 32 characters: lower-case letters, digits and `-`, starting with a letter or digit. Names are unique across HQ, so one that any User has is `409 name_taken`.

#### `POST /api/v1/nodes/:node/token`
Gives the Leader a new badge and returns `200 {"node", "token"}`, the badge shown this once. The Leader is cut off now, and stays out until its machine has the new badge.

#### `DELETE /api/v1/nodes/:node`
Removes the Leader and returns `204`. It is cut off now, and what HQ knew of its interns and Approvals is forgotten. The Leader itself, and any IM bot beside it, carry on.

### `GET /api/v1/inventory[?include=exited]`
Returns every one of your Leaders' interns and pending Approvals. HQ asks each connected Leader in parallel and refreshes its own picture from the answers. An offline Leader's entry comes from HQ's last picture, with `error: "offline"` and its Approvals and interns marked `stale`. With `include=exited`, the interns that ended in the last day are listed too.
Archived work is omitted. Use the Leader's filtered History to read completed work.
```json
{ "nodes": [ { "node": "edge", "online": true, "sessions": [HubSession…],
               "approvals": [HubApproval…], "error": null } ],
  "now": 1790000000000 }
```

### `GET /api/v1/nodes/:node/inventory`
The same data for one Leader: `{node, online, sessions, approvals, error, now}`.

### `GET /api/v1/sessions[?node=&state=&repository=&include=exited]` and `GET /api/v1/approvals[?node=]`
Return HQ's current picture, without asking any Leader. The picture is kept up to date from events and replaced whenever a Leader connects. The responses are `{sessions: [HubSession…], now}` and `{approvals: [HubApproval…], now}`.
The current intern list and Leader/Project counts omit archived work. A pending
request always remains visible.

The interns can be narrowed:
- `node`: one of your Leaders.
- `state`: one of the states below. Anything else is `400 bad_request`.
- `repository`: one Repository, e.g. `github.com/acme/boss-agent`.
- `include=exited`: also the interns that ended in the last day. Without it, and without `state=exited`, an intern off duty is not listed. HQ keeps at most 100 per Leader.

- **HubSession:** a `SessionSummary` plus `node` and its status. The fields are `session_id`, `project`, `origin` (`daemon` or `terminal`), `cwd`, `state`, `residency`, `agent_session_id`, `created_at`, `last_activity_at`, `archived_at`, `parked_on`, `last_turn`, `agent`, `mode`, `title`, `model`, `repository`, `exit`, `detail`, `waiting_on` and `stale`.
  Optional `debug_id` is a persisted, three-part diagnostic label for the Leader,
  original working directory and intern, also carried by the intern's events.
  It is available in live inventories, historical summaries and conversation details;
  older Leaders omit it. It survives restarts and resumption, including directory
  changes. Use it to search service logs, and continue using `node` and `session_id`
  to address API requests. It is not guaranteed unique and grants no access.
  - `state` is what the intern is doing:

    | `state` | Meaning |
    |---|---|
    | `working` | A prompt is being prepared, its agent is starting up, or an instruction is under way. |
    | `parked` | It is awaiting your call: an Approval is pending, or its completed result has not been read. |
    | `settled` | It is standing by: it has come to rest and its result has been read (or there is no result yet). A task resting Cold can be continued. |
    | `exited` | It is off duty. |

    HQ reads older Leaders' `starting` as `working` in live events, inventories
    and historical summaries. `starting` is no longer a state filter.

  - `runtime_state` preserves the Leader's execution state. `unread_result` is the
    stable `last_turn.result_id` awaiting a read receipt, or null. An unread
    completion displays as `parked` while its runtime is already `settled`;
    Halt, settings and resource decisions use `runtime_state`. Archived work,
    empty conversations, work still queued/running and interns off duty do not
    acquire unread attention. Older Leaders without result identities keep their
    previous display. Leader-local status remains the runtime state.
  - `detail` says why a runtime `settled` or `exited` intern stopped where it did,
    including while an unread result displays as `parked`:

    | `detail` | With | Meaning |
    |---|---|---|
    | `failed` | `settled` | Its last instruction ended in an error the agent reported. |
    | `interrupted` | `settled` | You halted its last instruction. |
    | `crashed` | `settled` | Its agent died since its last instruction. A task can still be continued. |
    | `killed` | `exited` | You let it go. |
    | `ended` | `exited` | A terminal intern said it was over: its terminal was closed or cleared. |
    | `vanished` | `exited` | A terminal intern's agent is gone without having said so. Watched for Claude Code only. |

  - `waiting_on` lists the kind of each pending Approval on a `parked` intern, oldest first: `approval`, `clarification` or `elicitation`. It is empty otherwise.
  - `stale` is true while the intern's Leader is offline: everything else is what was last known.
  - `archived_at` is when the Boss marked the work complete, or null while it
    is unfinished. An older Leader omits it, meaning unarchived. This marker is
    independent of the runtime `state`, retains the transcript and history, and
    survives restarts. Show archived resting work as Archived; a new instruction or
    pending request clears the marker automatically.
  - `repository` is the Repository its working directory is a checkout of (see `GET /api/v1/projects`), or null. Absent from a Leader too old to report it.
  - `exit` is how its agent process last went away, `{reason, detail, at}`, or null if it never has. `reason` is `evicted`, `killed`, `crashed`, `completed`, `daemon_shutdown`, `ended` or `vanished`; only `killed`, `ended` and `vanished` leave an intern `exited`. Absent from a Leader too old to report it.
  - `project` remains the configured or recorded Project identifier. For display, take the last component of `cwd` (the root path for a filesystem root), falling back to `project` when `cwd` is unavailable. Do not use that display name for command addressing or grouping; distinct Projects can share a folder name.
  - `title` is the intern's Title: its agent's own name, or Codex's first-message preview until a name is available, on one line and at most 80 characters. It is null until either is available, and absent from a Leader too old to report it. Label interns `folder · title`, or `folder · Unnamed-<short-id>` with a translated placeholder. Keep the saved full path and intern id available to distinguish equally named folders.
  - `model` is the model the intern's agent last said it runs on, as the agent names it (`claude-opus-5-5`, `gpt-5-codex`). It is not the configured one: a task left to its agent's default still reports what the agent chose. It is null until the agent has said, and absent from a Leader too old to report it.
  - `configured_model`, `reasoning_effort` and `work_mode` are the saved conversation settings, each nullable and absent from older Leaders. `configured_model` is separate from the observed `model`; an empty conversation can have the former before any agent runs. `work_mode` describes how the agent works, independently of the permission preset in `mode`.
  - `agent` is the agent the intern runs on (`claude`, `codex`) and `mode` its Mode (see below). Terminal hooks report `agent` when known. A terminal Claude intern's `mode` is the native permission mode its hooks last reported, the one a takeover resumes it in (`manual` for Claude's own `default`); it is null for other terminal interns and before any is reported. Both fields are absent from a Leader too old to report them.
  - `controls` advertises `{interrupt: boolean, kill: boolean, prompt?: boolean, prompt_reason?: string}` for every intern: its verified lifecycle and input connections. Clients gate actions on connectivity, runtime state and archiving, not creation origin. `prompt` includes cold continuation when supported. `prompt_reason` names a lasting reason `prompt` is false ([ADR-0025](./adr/0025-terminal-sessions-continue-through-one-writer.md)): `terminal_live`, a Claude Code running directly in a terminal still has the conversation open; `native_server`, the agent's shared server is not running. It is absent for a passing connection loss, for a hosted terminal whose keyboard owns input, and from older Leaders; clients show no reason for values they do not know. On older Leaders, missing lifecycle controls retain the managed-intern compatibility default and remain unavailable for observed interns; a missing `prompt` retains the same compatibility default. Explicit values always take precedence. `session.controls` updates availability without changing activity time, including after a terminal intern exits.
  - `execution` says who runs the intern's next instruction, independently of `origin`: `runtime` (the Desk's adapter, including a takeover of a terminal conversation whose own process has gone), `persistent` (the terminal host) or `observed` (a native process Boss Agent observes, or reaches through its agent's shared server). Daemon-origin interns and older Leaders omit it.
  - `last_turn` says how the intern's most recent instruction ended, so a page that has just opened can show what an intern standing by did. It is null before any instruction has ended, and also when the Leader is too old to report it. Otherwise it is `{result_id?, at, outcome, text, duration_ms, cost_usd}`:
    - `result_id` identifies the completion in the Leader's event log. It is shared by live completion events and inventory, and survives restarts. Older Leaders omit it.
    - `outcome` is `completed`, `failed` or `interrupted`.
    - `text` is the agent's closing words, cut to 500 characters, or null.
    - `duration_ms` and `cost_usd` are known only for a `daemon`-origin intern; for a `terminal` one they are null.
  - The Leader computes it from its own event log, so it survives an HQ restart; HQ keeps it current from `turn.completed` and `session.settled` events.
  - `side_of` names the intern a side chat was forked from ([ADR-0027](./adr/0027-btw-opens-a-side-chat-a-fork-of-the-task.md)); it is absent for every other intern. A side chat belongs to that intern's view, not to task lists: the Leader lists no side chat in History, and HQ counts none for its Leader or in `GET /api/v1/projects`. The list here does include side chats, so a client can show them with their task.
  - Optional `background: {tasks, scheduled, known, observed_at}` is separate from foreground `state`. Counts are nonnegative integers, `known` is boolean, and `observed_at` is a Unix millisecond timestamp. An intern standing by can retain a warm process for background tasks or scheduled wakeups and accept chat input. `known: false` means the resource registry is unconfirmed, even if both counts are zero; omission means this Leader has not reported a snapshot. Retained resources defer automatic process eviction and the Desk's switch to a new release. `report_pending: true` means a stopped child's report may not have reached its parent yet, which also retains the process.
  - Optional `background.details: {at, tasks, scheduled, omitted?}` lists what the counts count, as the agent's registry listed it at `at` (ADR-0031). A snapshot that could not read the registry keeps the last list with its `at`; it is absent when the registry listed nothing, once the agent's process has gone, and from Leaders without the `session.background_details` feature. Each of `tasks` is `{id, kind, label?, description, detail?, started_at?}`: `kind` is `shell`, `subagent`, `monitor`, `workflow`, `mcp`, `cloud`, `teammate`, or `other` with the agent's own word in `label`; `detail` is a command, subagent type, MCP server and tool, or workflow name; `started_at` is when the tool call that launched it returned. Each of `scheduled` is `{id, schedule, recurring, prompt}`, with `schedule` a five-field cron expression in the Leader's local time. Each list holds at most 20, and `omitted: {tasks, scheduled}` counts the rest; text is cut to 400 characters. Clients should skip entries they cannot read.
- **HubApproval:** an `ApprovalSummary` plus the following.
  - `node`.
  - `origin`: the intern's origin, or null if HQ never saw it.
  - `stale`: true while the Leader is offline. The Leader still holds the Approval, but it cannot be answered until the Leader reconnects.

  The `ApprovalSummary` fields are `approval_id`, `session_id`, `project`, `kind`, `tool_name`, `tool_input`, `suggestions`, `session_scope`, `terminal_prompt`, `questions`, `requested_at`, `expires_at` and `reminders_sent`. `terminal_prompt: true` means the native terminal can answer this same request concurrently. False or absent does not establish a local prompt; clients must not infer one from `origin: "terminal"`. This field is also carried by `approval.requested`. `kind` is one of:
  - `approval`: a tool wants permission. Answer with `allow_once`, `allow_session` or `deny`. `allow_session` is the agent's own offer, and exists only where `session_scope` is true; a Leader too old to send `session_scope` leaves it out, and that reads as true.
  - `clarification`: the agent asks questions. Answer with `answer`, or `deny` to skip.
  - `elicitation`: an MCP server wants a form filled in. Answer with `answer`, or `deny` to decline. `tool_input` has `server` and `message`.

  `expires_at` is when the agent is expected to stop waiting, or null if no limit is known. Correct it for clock skew using HQ's `now`.

### `GET /api/v1/projects`
Every Project of yours, grouped by **Repository** across your Leaders, with the interns in each ([ADR-0014](./adr/0014-a-repository-groups-projects-across-nodes.md)). Each connected Leader is asked for its Projects; an offline Leader's are the ones it last reported.
```json
{ "groups": [ { "repository": "github.com/acme/boss-agent", "name": "boss-agent",
                "projects": [ { "node": "edge", "online": true, "stale": false, "reported_at": 1790000000000, "project_remove": true,
                                "name": "boss-agent", "cwd": "/root/boss-agent", "branch": "main",
                                "agent": "claude", "description": null, "repository": "github.com/acme/boss-agent" },
                              { "node": "laptop", "online": false, "stale": true, "name": "boss-agent-laptop", … } ],
                "nodes": ["laptop", "edge"],
                "sessions": { "total": 3, "states": { "working": 1, "settled": 2 }, "details": {}, "stale": 1 },
                "last_activity_at": 1790000000000 } ],
  "unfiled": [ { "node": "edge", "sessions": { "total": 1, … } } ],
  "errors": [ { "node": "laptop", "error": "offline" } ],
  "now": 1790000000000 }
```
- A **Repository** is the normalised git remote of a directory: `origin`, or the only remote, as lower-case `host/path` with no scheme, user, password, port or `.git`. A Leader's configuration may name one instead (`projects[].repository`).
- Projects with the same Repository form one group, whichever Leaders they are on. A Project with no Repository is a group of its own, with `repository` null.
- `name` is the Projects' folder display name when they all agree, else the last part of the Repository. Each member's `name` remains its Project identifier; use its `cwd` to derive the member's display name.
- `sessions` counts the interns in the group as `GET /nodes` does: those whose `repository` is the group's, and those of its Projects that have none. A Repository that only a terminal intern works in is a group with no `projects`.
- `unfiled` counts, per Leader, the interns in no Project and no Repository.
- `errors` lists the Leaders whose Projects are not current, and why.
- A member's `project_remove` says its Leader advertises Project removal. Absent on an older HQ; treat it as false. Offline Leaders cannot be changed.
- Groups come with those waiting on you first, then by most recent activity.

### `GET /api/v1/nodes/:node/projects`
Asks the Leader for its Projects. Possible errors are 503 and 504.
```json
{ "node": "edge", "projects": [ { "name": "boss-agent", "cwd": "/root/boss-agent", "agent": "claude",
                                   "repository": "github.com/acme/boss-agent", "branch": "main", … } ],
  "agents": ["claude", "codex"], "project_add": true, "project_remove": true, "session_options": true,
  "session_attachments": true, "attachment_limit": 26214400,
  "modes": { "claude": ["acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"],
             "codex": ["read-only", "auto", "full-access"] },
  "mode_defaults": { "claude": "auto" } }
```
`repository` is the Project's Repository and `branch` the branch its checkout is on, each null when there is none; a Leader too old to say leaves them out. `agent` on a Project is the agent it runs on unless a task says otherwise; `agents` is every agent the Leader can run a task on. A Leader too old to say leaves `agent` out and answers `agents: []`; its tasks run on each Project's own agent, and a client should not offer a choice. `modes` lists each agent's managed Modes, under the agent's own names; a Leader too old to say answers `modes: {}`, and a client should then offer none. `mode_defaults` names a default Boss Agent manages, currently Claude Auto. Clients show that mode directly instead of an Agent default choice. An old Leader omits the field; HQ normalizes a single-Leader response to `{}`. An aggregate publishes a default only when every contributing Leader for that agent reports the same value.

`project_add` says this Leader supports saving Projects; `project_remove` says it
supports deleting their registrations. Absent flags are false. `session_options` says
per-conversation model, reasoning-effort and work-mode overrides are supported;
`session_attachments` says a new intern's first message can carry files (below), and
`attachment_limit` is the largest file the Leader takes, in bytes.
HQ derives these from the Leader's advertised features. The page first selects
a Leader, then one of these Projects, and submits its `name` when creating an intern.

### `POST /api/v1/nodes/:node/projects`
Register an existing folder as a Project on an owned, online Leader.
```json
{ "cwd": "/home/ann/code/app" }
```
Paths follow the directory endpoint's rules, including `~`, absolute paths and
symbolic links. The Leader resolves and validates the folder, then atomically
appends it to its active configuration file's `projects` array, preserving other
fields. The Project is available immediately and survives a restart. It inherits the
Leader's defaults. Its identifier is generated from the folder name, replacing
characters unsuitable for a command word and adding numeric suffixes when needed,
including when a name is still used by a recorded intern after its Project was removed;
clients display the folder name from `cwd`, rather than this identifier.

New registrations return **201**; adding an already registered real folder
returns **200** with the existing Project, including its original identifier and
defaults. Different folders with the same name remain separate Projects.
```json
{ "node": "laptop", "project": { "name": "app", "cwd": "/home/ann/code/app",
  "description": null, "agent": "claude", "repository": null, "branch": null } }
```
Requires the Leader's `project.add` feature. The Control Protocol command and
`project.added` reply carry the same `request_id`; replies update HQ's cached
Project list without entering Activity or being replayed after a reconnect.
Errors include 400 for an invalid body, 409 for unsupported or externally changed
configuration, 422 for an unavailable folder, 500 for a failed configuration save,
and 503/504 for an offline or unresponsive Leader. Refusals carry localized keys.
A timeout leaves the save outcome unknown: refresh Projects or retry the same
folder, which cannot create a duplicate. This endpoint creates no folder, intern
or agent process. Another User's Leader answers 404.

### `DELETE /api/v1/nodes/:node/projects/:project`
Remove one registration on an owned, online Leader. URL-encode the configured
Project `name` as one path segment; a display name or Repository is not its id.
No body is required. A confirmed removal returns **204**; an already absent
registration also returns **204** after the Leader checks its active configuration.

Requires the Leader's `project.remove` feature. The command carries
`{ type: "project.remove", request_id, project }`, and its reply carries
`{ type: "project.removed", request_id, project }`, each with the usual `ts`.
HQ matches both the request and Project id. Replies remove the member from
HQ's cached Project list without entering Activity or being replayed after
reconnect; a late reply can still update the cache after an HTTP timeout.

The Leader atomically removes the entry from its active `projects` array and then
updates its running list. Other configuration, directory contents, interns,
pending requests and history remain intact. The directory need not exist.
Deleting the last registration saves `projects: []`, which remains valid after
restart. Existing interns retain their recorded directory and settings;
creating a new intern with the removed Project id is refused. Repository groups
with remaining interns can still appear without that Project; interns with no
Repository and no remaining registration are counted in `unfiled`.

Errors include 400 for an invalid id, 409 for unsupported or externally changed
configuration, 500 for an unavailable config or failed save, and 503/504 for an
offline or unresponsive Leader. Refusals carry localized keys. No offline request
is queued. A timeout leaves the outcome unknown: refresh Projects before
retrying. Another User's Leader answers 404; the Admin cannot operate Leaders.

### `GET /api/v1/nodes/:node/directories[?path=]`
Browses one level of folders on the selected Leader, as the Leader's account.
With no `path`, starts at that account's home directory. A path must be
absolute, or start with `~/`; `~` itself also opens the home directory. Paths are
resolved on the Leader, including symbolic links. Files are not listed.

```json
{ "node": "laptop", "path": "/home/ann/code", "parent": "/home/ann",
  "directories": [{ "name": "app", "path": "/home/ann/code/app" }],
  "truncated": false, "agent": "claude", "agents": ["claude", "codex"],
  "modes": { "claude": ["acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"],
             "codex": ["read-only", "auto", "full-access"] },
  "mode_defaults": { "claude": "auto" },
  "session_options": true, "directory_create": true }
```

`parent` is null at the filesystem root. Hidden folders and links to folders are
included; broken links and links to files are left out. At most 500 folders are
returned, sorted by name; `truncated` means more exist, and a client can open any
known path directly. The query never creates a folder and never scans recursively.
`agent` is the exact configured folder's default, or the Leader's default for another
folder. `agents`, `modes` and `mode_defaults` have the same meaning as in
`/projects`.
`session_options: true` says per-conversation model, reasoning and work-mode
overrides are supported. Older Leaders omit it. `directory_create` says the Leader
can create a folder through `POST` below; it is false for an older Leader and
absent on an older HQ.

An older Leader answers `409 directory_browsing_unsupported`. Inaccessible folders
answer `422 directory_unavailable`; an empty `path` answers `400 bad_request`.
Offline and timed-out Leaders answer 503 and 504. Folder listings are not cached or
published to Activity. Another User's Leader remains `404 unknown_node`.

### `POST /api/v1/nodes/:node/directories`
```json
{ "parent": "/home/ann/code", "name": "new-app" }
```
Makes one folder, `name`, inside the existing folder `parent` on an owned, online
Leader, as the Leader's account. `parent` follows the same rules as `path`
above and is resolved on the Leader, including symbolic links. `name` must be a
single folder name: not empty, not `.` or `..`, with no `/`, NUL or control
character, and at most 255 bytes. The folder is never made recursively, gets the
Leader's default permissions, and is not added as a Project. Use `POST
/nodes/:node/projects` for that.

```json
{ "node": "laptop", "path": "/home/ann/code/new-app", "created": true }
```
A new folder answers **201**. A folder already there under that name, or a link to
one, answers **200** with `created: false`, which makes retrying safe. `path` is the
resolved folder.

Requires the Leader's `directory.create` feature. The command carries
`{ type: "directory.create", request_id, parent, name }`, and its reply carries
`{ type: "directory.created", request_id, path, created }`, each with the usual `ts`.
Replies do not enter Activity and are not replayed.

HQ validates the body before sending, answering `400 bad_request` when
`parent` or `name` is missing, empty or contains NUL. An older Leader answers `409
directory_create_unsupported`. A parent that cannot be browsed answers `422
directory_unavailable`, an unacceptable name `422 directory_name_invalid`, and a
failed `mkdir` `422 directory_create_failed`. Offline and timed-out Leaders answer 503
and 504, and nothing is queued for an offline Leader. A timeout leaves the outcome
unknown: browse the parent folder, or retry the same name, which cannot create a
second folder. Another User's Leader answers 404.

### `GET /api/v1/nodes/:node/agent-options?agent=&cwd=`

Reads the chosen agent's configuration and available options for a folder on that
Leader. Both query parameters are required. It never creates an intern or calls a
model. Only the Leader's owner can read it.

```json
{ "node": "laptop", "agent": "codex", "error": false, "options": {
  "models": [{ "id": "provider-model", "label": "Provider model",
    "reasoning_efforts": ["low", "high"], "default_reasoning_effort": "high" }],
  "reasoning_efforts": ["low", "high"],
  "work_modes": ["default", "plan"],
  "default_model": "provider-model", "default_model_source": "agent",
  "default_reasoning_effort": "high"
} }
```

The model catalog and reasoning levels are agent-supplied, not a fixed list in
HQ. For a known model, use its own `reasoning_efforts`, including an empty list
when appropriate; for a custom model, the agent-wide list is available. Direct
model-ID entry remains supported. `default_model` includes the exact Project's or
Leader's configured model when applicable, and `default_model_source` says who names
it: `project`, `leader`, or `agent` for the agent's own. An older Leader omits the
source. No credentials or raw native config are returned.

Claude Code supplies its model aliases through native metadata discovery. A model
may additionally have `resolved_model` (the model ID behind the alias) and
`supports_auto_mode` (a boolean reported by the agent). Resolve an explicitly
entered model ID against `resolved_model` as well as `id` before falling back to
the agent-wide effort list. These fields are optional for older Leaders and other
agents. `reasoning_efforts_known: false` distinguishes missing native effort
metadata from a reported empty supported-effort list; preserve an explicit
choice until capabilities are known. `default_permission_mode`, when present,
reports the native effective permission mode; displaying it does not request an
override. Claude's `work_modes` is empty because plan is one of its permission
modes. Its default
model and effort include the native effective settings and environment. Discovery
disables hooks and MCP startup, persists no transcript and returns none of the raw
settings or account response.

`error: true` marks failed or incomplete discovery; `options` can still contain
known defaults and work modes, or be null. A client must show the failure and offer
a retry, rather than claim the catalog is complete. A successful native read can
be cached by the Leader for one minute per agent and folder. An older Leader returns
`409 session_options_unsupported`; offline and timed-out Leaders return 503 and
504. Discovery responses never enter Activity.

### `POST /api/v1/nodes/:node/sessions`
Starts a task.
```json
{ "project": "boss-agent", "prompt": "Fix the flaky test", "agent": "codex", "mode": "read-only" }
```
Choose exactly one of `project` and `cwd`. `project` names a configured Project;
`cwd` selects an existing folder directly, with the same path rules as `/directories`:

```json
{ "cwd": "/home/ann/code/app", "agent": "codex", "prompt": null }
```

No config edit is required for a new folder. An exact configured folder keeps its
Project name and defaults. Another folder uses its resolved absolute path as the
Project name and the Leader's agent/model defaults. The directory and chosen agent
and Mode are recorded with the intern, so it remains continuable after a restart.
An inaccessible `cwd` is `422 rejected` with `notice.directoryUnavailable`; an
older Leader is `409 directory_browsing_unsupported`. HQ never silently falls
back to a configured Project.

- `agent` picks the agent, from the Leader's `agents`. Left out or null, the task runs on the folder's default. A Leader that does not run the one named refuses with `422 rejected`.
- `mode` is the task's **Mode**: one of the permission modes in `modes` for the agent the task runs on. Left out or null, managed Claude uses its advertised `mode_defaults` value; Codex keeps its agent default. On a new Leader managed Claude defaults to Auto. Before process startup, only a selected model explicitly reporting Auto unsupported resolves that intern to Edit (`acceptEdits`); unknown capability retains Auto ([ADR-0022](./adr/0022-managed-claude-defaults-to-auto.md)).

  | Agent | Modes | Sent as |
  |---|---|---|
  | `claude` | `acceptEdits`, `plan`, `auto`, `dontAsk`, `bypassPermissions` | `--permission-mode`; managed Auto may resolve to `acceptEdits` as above |
  | `codex` | `read-only`, `auto`, `full-access` | Codex's own `/approvals` presets: an approval policy and a sandbox |

  Any non-empty string is passed to the Leader, which reads it loosely: `accept-edits` is `acceptEdits`. A word that is not one of the agent's Modes, including managed Claude `manual`, is refused with `422 rejected`, and `message` lists the Modes it has. Anything that is not a string is a `400 bad_request`. Other native restrictions still belong to the agent: Claude Code can refuse `bypassPermissions` as root, and the intern's exit says so.

  The Mode is kept with the intern, so a task picked up again later runs as it was started.

- `model` optionally overrides the Project/Leader model for this conversation.
- `reasoning_effort` optionally selects a native effort from the agent's options.
  Values are strings rather than a fixed enum, so future native levels can pass
  through. The agent makes the final capability check.
- `work_mode` optionally selects a native work mode. For Codex this is `default`
  or `plan`, separate from the permission preset in `mode`. Unsupported work modes
  are refused by the Leader before creation. Claude uses its existing `mode: "plan"`
  and has no separate work mode.

- `attachments` optionally lists the files the first message carries: at most 10 ids
  returned by [`POST /api/v1/nodes/:node/attachments`](#files-attached-to-messages), in
  the order they were attached. `prompt` may then be null or empty. It requires the
  Leader's `session.attachments` feature, or HQ returns `409 attachments_unsupported`
  (`attachments.unsupported`) before sending anything. A Leader starts a first message
  only for words, so files with none follow the create as the intern's first message,
  as `POST …/prompt` sends them. If the Leader does not confirm the create in time,
  HQ sends no files and answers `504 node_timeout`: the same request with its
  `Idempotency-Key` sends them, and the Leader makes no second intern.

Missing or null overrides preserve existing defaults. An override must be a
nonempty string without control characters, at most 2,000 characters; malformed
values are `400 bad_request`. Explicit overrides require the Leader's
`session.options` feature, otherwise HQ returns
`409 session_options_unsupported` before sending anything. A conversation stores
the overrides and restores them on every follow-up and resume.

HQ allocates the intern id and waits up to 5 s for the Leader to answer.
`prompt` is optional: without one, the intern is created without starting an
agent or spending model tokens; its first message starts the agent. Such an intern
is `settled` from the start, at rest until that message, and its `session.created`
says so. The web page opens the new conversation after a confirmed `201` and
prevents duplicate submits.

| Response | Meaning |
|---|---|
| `201 {"session_id"}` | Started |
| `422 rejected` | The Leader refused, and `message` says why |
| `202 {"session_id", "status": "pending"}` | Sent, but not confirmed in time. Watch the stream for `session.created` with this id. |
| `409 attachments_unsupported` | Files named, and the Leader cannot start an intern with them. Nothing was sent. |
| `503 node_offline` | Not sent |
| `504 node_timeout` | Files without words, and the create was not confirmed in time; no files were sent |

### `GET /api/v1/nodes/:node/history[?limit=&archive=]`
Asks the Leader for its tasks of both origins, newest first, finished ones included: `{node, sessions: [SessionSummary…], now}`. `limit` is 1 to 200; left out, the Leader's default applies. A finished task comes back with `state: "exited"`; one whose agent the Leader has released, with `residency: "cold"`. The Leader's own log is the record, so an offline Leader's tasks cannot be listed (503).

`archive` is `unarchived` (the default), `archived`, or `all`. Any other value is
`400 bad_request`. A Leader advertising `session.archive` filters before applying
`limit`, so recent completed work does not crowd unfinished work out of its
history. Archived results are ordered by `archived_at`, newest first; other
results are ordered by task activity. An older Leader has no archive markers.
A terminal registration that has done no work is left out unless it is archived;
a Leader built before 2026-12-02 still lists it under `all`.

### `GET /api/v1/nodes/:node/search?q=[&archive=&project=&repository=&limit=]`
Finds a Leader's interns by their Titles, their Projects' names and what the Boss and the agents said in them ([ADR-0061](./adr/0061-interns-are-found-by-what-was-said.md)): `{node, hits, more, now}`.

- `q` is 1 to 200 characters. Spaces part the words, and the first ten count. Every word has to be in the Title, the Project's name or the conversation, in any case, exactly as written.
- `archive` is as for [history](#get-apiv1nodesnodehistorylimitarchive), and no cap applies to what is looked through. `project` is a Project's name on that Leader, `repository` a Repository as the lists give it.
- `limit` is 1 to 200, and 200 when left out; `more` is true when there were others.

```json
{ "session": { …SessionSummary… }, "named": false, "places": 3,
  "said": { "kind": "prompt" | "output", "at": 1767000000000, "text": "…the sentence that has the words" } }
```

Hits that are `named` come first: their Title and Project have every word, their conversation was not read, and `said` is null. Then come those whose conversation has them, each group most recently active first. `places` counts where the conversation says what was typed, or each of its words where it says that nowhere. `said.text` is one line of at most 240 characters with Markdown's marks left out. Tool calls and side chats are never looked through.

A client that shows all of a User's Leaders asks each of them. An offline Leader is `503 node_offline`, one too old `409 search_unsupported` (the feature is `session.search`), and one that takes longer than 8 s `504 node_timeout`. The page marks the words by the same rule, which HQ serves as `/finder.js`.

### `GET /api/v1/nodes/:node/sessions/:sid/history`
What happened in one intern's conversation, oldest first: `{node, session, entries, truncated, activity?, prompt_options, side_chats, attachments, session_attachments, attachment_limit, pull_requests, background_details}`, or `404 unknown_session`. `prompt_options` is true only when the connected Leader advertises support for mode changes on follow-ups, `side_chats` only when it starts side chats (below), `attachments` only when it keeps files for messages ([Files attached to messages](#files-attached-to-messages)), `session_attachments` only when a side chat's question can carry them too, `attachment_limit` is the largest file it takes, in bytes, `pull_requests` is true only when it lists the pull requests an intern names (below), and `background_details` only when its `background` snapshots carry `details`. `entries` are the Boss's prompts, the agent's replies, how each instruction ended, the Approvals and questions it raised with how they were answered, and how the intern ended:

```json
{ "kind": "prompt",   "at": 1767000000000, "turn_id": "t1", "text": "Fix the flaky test", "attachments": [{ "id": "a1b2c3d4e5f60718", "name": "shot.png", "path": "/home/boss/.boss/attachments/a1b2c3d4e5f60718/shot.png", "size": 48213, "mime": "image/png", "image": true }] }
{ "kind": "output",   "at": …, "turn_id": "t1", "text": "Fixed: the retry…" }
{ "kind": "turn_end", "at": …, "turn_id": "t1", "outcome": "completed" | "failed" | "interrupted", "duration_ms": 41000, "cost_usd": 0.12 }
{ "kind": "approval", "at": …, "approval_id": "a1", "park_kind": "approval" | "clarification" | "elicitation", "tool_name": "…", "tool_input": {…}, "outcome": "allowed" | … | null, "decided_by": "hub:ann" | null }
{ "kind": "exited",   "at": …, "reason": "killed" | "crashed" | … }
```

A prompt's `attachments` is present only when it carried files, as the Leader stored them; the files themselves are read through [Read-only Leader files](#read-only-leader-files) until the Leader removes them.

Terminal histories include the results, outcomes and Approvals already observed by this Leader. Terminal prompts and pre-observation messages are not collected. Their instruction duration and cost remain null. Reading history never resumes an agent.

Tool activity is left out of `entries`. Long string values in `tool_input` are cut to 2,000 characters. An answer carries at most 2 MiB of entries, the newest kept; `truncated` is true when older ones were left out.

`activity` says what an instruction still in progress has done, so a client opened mid-instruction can show it before the next `turn.activity` arrives: `{turn_id, count, steps: [{at, tool_name, tool_input?}]}`, the newest 30 tool calls oldest first, with `count` the instruction's total. It is `null` when the intern is not working or parked, or its latest instruction has ended, and absent from a Leader that does not keep it; then a client relies on the stream alone. `tool_input` is cut down as on the stream event below.

### `GET /api/v1/nodes/:node/sessions/:sid/pull-requests[?refresh=1]`

The GitHub pull requests an intern names, first appearance first (ADR-0030): `{node, session_id, pull_requests, error}`. Each is `{repository: "owner/repo", number, title?, state?}`, with `state` one of `open`, `draft`, `merged`, `closed` and `unavailable` (it does not exist, or the Leader's login cannot see it). `title` and `state` are absent until GitHub has answered for that one. `error` is `gh_missing`, `gh_auth`, `gh_failed` or null; with an error, the pull requests are still listed. At most 50.

A pull request counts when a full link to it on github.com is in what the Boss or the agent said, or in a `pr-link` record, which Claude writes when one of its commands links the conversation to a pull request. Other tool input and output are not read. The Leader reads the states with its own `gh` login. `refresh=1` reads again any state read over a minute ago, as when a task is opened; without it, only pull requests not looked up before are. An unknown intern lists none. Requires the Leader's `session.pull_requests` feature: `409 pull_requests_unsupported` otherwise.

### `POST /api/v1/nodes/:node/sessions/:sid/read`

Acknowledges the completed result actually loaded in a visible conversation.
Send `{ "result_id": "123" }` using the history response's `unread_result`.
Requires ownership of the Leader. Returns 200 `{read: true, result_id: "123"}`
when it matches the intern's current last result; repeated receipts are
idempotent. A stale or unknown result returns 200 with `read: false` and does
not clear a newer result. Malformed or absent identities are `400 bad_request`;
an unknown intern is `404 unknown_session`. A known intern can be acknowledged
while its Leader is offline. Otherwise HQ must query its history first.

HQ persists receipts per account, Leader, intern and result, and publishes
`session.read` to the owner's other clients. Reading history, polling lists and
reconnecting never acknowledges a result. The web page acknowledges only after
successfully rendering the history of its visible conversation; background tabs
wait until visible. Real pending approvals remain pending after a read.

### `POST /api/v1/nodes/:node/sessions/:sid/plan`

Requires the connected Leader's `session.plan` feature and ownership of that Leader.
The body is `{ "plan_id": "plan-12345678", "action": "execute" }`.
Actions are `execute`, `continue_planning` and `revise`; `revise` requires nonempty
`text` with the Boss's changes. The existing 64 KiB body limit applies.
The Leader validates the exact version and available native connection. No action is
queued for an offline Leader. A confirmed result returns 200 `{plan: <plan event>}`;
202 `{status: "sent"}` means delivery is unconfirmed and clients must wait for
state reconciliation rather than automatically submit again. Conflicts return
409 `plan_conflict` with a translated notice; older Leaders return 409
`plan_unsupported`. Retrying a completed operation never executes it twice.

Intern summaries optionally contain `plan_confirmation`: `{plan_id, turn_id,
requested_at, expires_at, preview, state, capabilities: {execute, feedback}}`, or null.
`state` is `pending`, `editing` or `submitting`; only pending choices count as
notifications. `expires_at` is the backing request's estimated deadline or null;
completed plans have no deadline. An unavailable connection disables its capabilities. The plan is
independent of runtime state: completed planning can leave the intern standing by,
while a native blocking request keeps it parked. Full plans and choices are
recorded in history; history can include `{kind: "plan", at, plan_id, outcome}`.

The stream carries `plan.ready` and `plan.updated` with `session_id` and `plan`;
readiness also carries `plan_text`. `plan.resolved` carries `plan_id`, `outcome`,
`decided_by` and a response `request_id` when applicable. Plan events also carry
the current `session` snapshot so a backing request's park and release update
runtime state without publishing a duplicate Approval card. Outcomes are `executed`,
`revised`, `superseded`, `unavailable` and `archived`. Selecting continued planning
changes the snapshot to editing without starting an instruction. A later revision gets a
new version id. These interfaces support both intern origins, using a verified
native connection for terminal actions.

### `POST /api/v1/nodes/:node/sessions/:sid/prompt`
Sends a follow-up prompt into a task: `{"text": "Now add a test"}`. A task that has finished is picked up again first — its agent is resumed with what it already knows and its saved settings — and the stream says so with a `session.created` event carrying `resumed: true` (ADR-0010). A prompt sent while an instruction is running waits for it. An intern started in a terminal takes the prompt when its `controls.prompt` says so ([ADR-0025](./adr/0025-terminal-sessions-continue-through-one-writer.md)): a Codex thread through its shared server, a Claude conversation whose terminal process has gone, through a takeover by the Desk in its terminal's mode. Neither accepts `mode` or `work_mode`.
A follow-up clears an archive marker before starting the agent. The page asks the
Boss to restore archived work before offering its composer.

Optional `model` and `reasoning_effort` strings require the Leader's `prompt.settings`
feature; older Leaders return `409 prompt_settings_unsupported` before delivery.
History advertises this as `prompt_settings`. They are validated and accepted with
the message, applied before it starts, and retained for subsequent messages and
restarts. Invalid effort/model combinations refuse the entire submission. When
only the model changes, an incompatible inherited effort uses that model's native
default. The page keeps these choices in the input's model, effort and
permission fields until Send; editing does not save settings or interrupt work.
A lost response can be retried with the original payload and idempotency key.

Optional `work_mode` and `mode` strings change the saved native work mode and
permission mode before this instruction. Omitted or null values retain the saved modes;
empty, malformed or unsupported values are rejected. These fields require the
Leader's `prompt.options` feature; otherwise HQ returns
`409 prompt_options_unsupported` before sending anything. The Leader refuses mode
overrides (including model and effort) while an instruction, prompt submission or request is pending. Accepted changes
resume the same transcript, retain omitted settings, and persist across
restarts. For example, `{"text":"Implement the plan above.","work_mode":"default"}`
leaves Codex Plan without changing its permission preset. Claude's web execution
action applies the managed default: Auto, or Edit when the selected model
explicitly reports Auto unsupported. Web and phone plan actions use the same rule.

Optional `attachments` is an array of at most 10 ids returned by
`POST /api/v1/nodes/:node/attachments`, in the order they were attached; with it,
`text` may be empty. It requires the Leader's `prompt.attachments` feature, or HQ
returns `409 attachments_unsupported` (`attachments.unsupported`) before sending
anything. Malformed ids return `400 bad_request`, more than 10 `400 too_many`. The
Leader refuses a message naming a file it no longer keeps (`attachments.missing`),
and one for an intern whose terminal holds it (`attachments.terminal`).

For overrides, HQ supplies a `request_id` on `prompt.submit`; the Leader echoes
it on `turn.started` or a refusal notice. Unrelated instruction starts do not confirm
the request. New Leaders also include their saved `mode` and `work_mode` on
`turn.started`, and `configured_model` and `reasoning_effort` when settings change,
so HQ's picture of the intern follows the accepted settings immediately.

| Response | Meaning |
|---|---|
| `200 {"turn_id"}` | The instruction started |
| `202 {"status": "sent"}` | Delivered, but the instruction had not started within 5 s, for example because it is queued behind a running one. Watch the stream for `turn.started`. |
| `422 rejected` | The Leader refused: for example, a conversation a terminal still has open (`notice.terminalHoldsSession`), a terminal intern with no path to it (`notice.promptUnavailable`, `terminal.codexServer`), or an intern it has no record of |
| `503 node_offline` | Not sent |

The IM bots continue a task with `/continue <intern> <message>`, which reaches the same Leader command and follows the same rules.

### `POST /api/v1/nodes/:node/sessions/:sid/side`
Starts a side chat of an intern ([ADR-0027](./adr/0027-btw-opens-a-side-chat-a-fork-of-the-task.md)): `{"prompt": "Why a recursive descent parser?"}`. It is a new intern on the same Leader, whose agent forks this intern's conversation and takes `prompt` as its first message. The intern itself is only read, so it may be working, parked, at rest, or a terminal's. The side chat runs on the same agent and in the same folder, with the same model, reasoning effort, work mode and Mode, unless `model`, `reasoning_effort`, `work_mode` or `mode` names others (the first three need `session.options`).

`attachments` optionally names files for the question, as for [`POST …/sessions`](#post-apiv1nodesnodesessions), and needs the Leader's `session.attachments` feature. A side chat starts with a question, so files never go without one.

The agent's first message is the Boss's after an English boundary. The boundary says the conversation is a copy of a task that goes on elsewhere, and that nothing in it should change unless asked. The history and the stream carry only the Boss's words. Follow-ups go to `POST …/sessions/<side chat>/prompt`, and Halt, archive and Approvals work as for any intern. Archiving an intern archives its side chats, and restoring it restores those archived with it.

| Response | Meaning |
|---|---|
| `201 {"session_id", "side_of"}` | The side chat exists, and its first instruction is starting. |
| `202 {"session_id", "side_of", "status": "pending"}` | Sent, but not confirmed in time. Watch the stream for `session.created` with `side_of`. |
| `400 bad_request` | No `prompt`, or one over 100,000 characters. |
| `404 unknown_session` | HQ knows no such intern on this Leader. |
| `409 side_unsupported` | The Leader does not advertise `session.side` (key `notice.sideChatUnsupported`), or its update is pending (`nodeUpdate.pending`). Nothing was sent. |
| `409 side_nested` | The intern is a side chat itself (`notice.sideChatNested`). |
| `409 attachments_unsupported` | Files named, and the Leader cannot start a side chat with them (`attachments.unsupported`). Nothing was sent. |
| `422 rejected` | The Leader refused: for example, an intern with no conversation yet (`notice.sideChatUnavailable`). |
| `503 node_offline` | Not sent. |

### `POST /api/v1/nodes/:node/sessions/:sid/archive` and `…/unarchive`

Mark work complete, or restore it to unfinished work. The body is empty. An intern of
either origin may be archived when standing by or off duty and no instruction,
prompt submission or pending request remains. The Leader changes only its completion marker: the
transcript, runtime state, outcomes and activity time remain. Restoration starts
no agent and remains available for historical interns.

| Response | Meaning |
|---|---|
| `200 {"session_id", "archived_at"}` | The Leader confirmed its saved marker. An archive has a timestamp; restoration returns null. |
| `202 {"session_id", "status": "pending"}` | Delivered but unconfirmed. Watch the stream or fetch the intern again; do not assume completion. |
| `404 unknown_session` | The Leader has no such intern. |
| `409 session_busy` | Work or a request is still in progress. The marker is unchanged. |
| `409 session_archive_unsupported` | Update the Leader first. |
| `503 node_offline` | Nothing was sent. |

These map to `session.archive` and `session.unarchive` commands with a unique
`request_id`. A repeated action is idempotent and confirms that request without
moving the original archive time. Confirmation is the matching
`session.archived` or `session.unarchived` event. A rejection is a translated
`notice` with that same request id.

### `POST /api/v1/nodes/:node/sessions/:sid/pin` and `…/unpin`

Keep an intern at hand, or stop keeping it ([Pinned interns](#pinned-interns-user)).
The body is empty. HQ keeps the pin and tells the Leader nothing, so both work while
the Leader is offline. Only an intern HQ does not know is asked for there.

| Response | Meaning |
|---|---|
| `200 {"session_id", "pinned_at"}` | Pinned, after those already there; one that was pinned keeps its place and its time. Unpinning returns null, also for one that was not pinned. |
| `404 unknown_session` | The Leader has no such intern. |
| `409 session_archived` | Restore it first. |
| `409 side_chat` | A side chat is not pinned by itself. |
| `409 pin_limit` | You have 100 already. `error.key` and `params` say so in the page's words. |
| `503 node_offline` | HQ does not know this intern, and the Leader cannot be asked. |

### `POST /api/v1/nodes/:node/sessions/:sid/interrupt` and `…/kill`
Halts the intern's current instruction, or lets the intern go. Both return `202 {"accepted": true}` once sent; this acknowledges delivery, not execution. A 503 means the request was not sent.

Daemon-origin interns use their managed agent. Terminal interns require their advertised `controls` ([ADR-0016](./adr/0016-terminal-session-lifecycle-controls.md)): on native Codex, `interrupt` uses its current turn id, and `kill` closes and archives only that conversation. On a Claude terminal intern, `kill` requires its dedicated process identity to be verified, and `interrupt` is unavailable. Shared native servers are never signalled. Unavailable or rejected controls report a `notice` and preserve the intern and pending Approvals. If the native connection itself is lost, its undeliverable cards retire as before; this does not establish that the requested control succeeded.

The outcome arrives on the stream: `turn.completed` with `interrupted` for a managed Halt, `session.settled` with `outcome: "interrupted"` for an observed native Halt, or `session.exited` with `reason: "killed"` once Let go is confirmed. New prompts for a terminal intern follow its advertised `controls.prompt` (ADR-0025). A conversation the Desk took over uses the managed Halt and Let go.

A managed Halt that arrives before the agent has been given the prompt, while it is still starting, ends that instruction the same way: `turn.completed` with `interrupted`, after which the intern is `settled`. The agent being started for it is stopped, and the intern's next prompt starts its agent afresh.

### `POST /api/v1/nodes/:node/approvals/:aid/decide`
```json
{ "decision": "allow_once" | "allow_session" | "deny" | "answer",
  "message": "optional reason, shown to the agent on deny",
  "answers": [["label", …], …],
  "session_id": "optional; only needed when HQ has never seen this Approval" }
```
`answers` is required when `decision` is `answer`, and forbidden otherwise. It has one array per question, in order, each holding the chosen option labels and/or free text. An empty array skips an optional question.

Several surfaces can hold the same Approval: this client, another browser, a phone, and the Leader's own IM bot. The first answer wins (ADR-0008). HQ waits up to 5 s for the Leader's verdict:

| Response | Meaning |
|---|---|
| `200 {"outcome", "decided_by"}` | This request settled the Approval |
| `409 already_resolved` + `outcome`, `decided_by` | Something else settled it first, possibly before this request was sent |
| `202 {"status": "sent"}` | Delivered, but not confirmed in time. Watch the stream for `approval.decided`. |
| `503 node_offline` | Not sent. The Approval is still parked on the Leader. |

`outcome` is one of `allow_once`, `allow_session`, `deny`, `answer`, `cancelled` or `abandoned`. `decided_by` is `hub:<username>`, `hub:<username>@<device id>` from a registered phone, or whatever identity another surface recorded, such as an IM user.

### `POST /api/v1/nodes/:node/approvals/:aid/cancel`
Withdraws the Approval without answering it, which the agent sees as a deny. The body is empty, or just `{"session_id"}`. The responses are the same as for `decide`, and the outcome is `cancelled`.

### `GET /api/v1/events?since=<seq>&epoch=<hub_epoch>&limit=<n>`
The same feed as the stream, for polling or catching up in a batch. `limit` defaults to 500 and is capped at 1000. Without `since`, returns your newest retained frames, oldest first, even when earlier frames have already expired. With `since`, returns frames after that cursor or asks for a resync.
```json
{ "hub_epoch": "k3j…", "events": [Frame…], "next": 1234, "resync": false }
```
To continue, request again with `since=next`. If `resync` is true, see [Resuming](#resuming).

HQ saves the feed in `hub.db` even when nobody is signed in. `eventBufferSize`
bounds the saved numbered frames across all of HQ (1000 by default); older
frames are removed. A restart restores those frames under the new HQ epoch.
Ownership stays with the User a frame was published for, even if its Leader name
is removed and enrolled by someone else. Live progress and query replies are
not saved. This recent feed does not replace a Leader's full task history.

### Devices (push registry)

- `POST /api/v1/devices {"platform": "apns" | "fcm", "token": "<push token>", "label": "Pixel 9"}` returns `201 {"device": {"id", "platform", "label", "created_at"}}`. Registering the same platform token again returns the existing device with its label updated, so an app should register on every launch.
- `GET /api/v1/devices` returns `{"devices": [Device…]}`. Push tokens are never returned.
- `DELETE /api/v1/devices/:id` returns `204`, or `404 unknown_device`.

### Pinned interns (User)

The interns you keep at hand ([ADR-0059](./adr/0059-pinned-interns-stay-at-hand.md)), of all your Leaders. A pin changes only where the page lists an intern.

- `GET /api/v1/pins` returns `{"pins": [{"node", "session_id", "pinned_at", "session"}…], "now"}` in the order they were pinned, the newest last. `session` is the intern as `/sessions` has it, or as HQ last knew it where `/sessions` no longer does: one that went off duty more than a day ago, or one whose Leader has been away since HQ started, which is `"stale": true` as any intern of an offline Leader. An archived one stays in the list with its `archived_at`, and the page leaves it out.
- [`POST …/sessions/:sid/pin` and `…/unpin`](#post-apiv1nodesnodesessionssidpin-and-unpin) change one.

Each change sends [`pins.changed`](#frames) to your streams. Re-read `GET /api/v1/pins` on it, and whenever the stream connects.

### Todos (User)

Your own list of what you mean to get done ([ADR-0026](./adr/0026-a-todo-belongs-to-its-user-on-the-hub.md)). A Todo belongs to no Leader or Project, so no Leader is asked or told anything, and these routes work with every Leader offline. Another User's Todo answers `404 unknown_todo`, as one nobody has would; the Admin gets `403 users_only`.

```json
{ "id": "t_Xk2…", "title": "Renew the certificate", "notes": "Before the 30th.\nBoth Leaders.",
  "created_at": 1790000000000, "updated_at": 1790000100000, "done_at": null }
```
`done_at` is when it was marked done, or null while it is open. Times are HQ's clock.

- `GET /api/v1/todos` returns `{"todos": [Todo…], "now"}`: open ones first, newest first, then done ones, most recently done first.
- `POST /api/v1/todos {"title", "notes"?}` returns `201 {"todo"}`. The title is one line: runs of white space, line breaks included, become one space, and it must be 1 to 200 characters after trimming. Notes are up to 4000 characters, with line breaks kept as `\n`. With an `Idempotency-Key` header (printable ASCII, up to 200 characters), retrying the same add returns the Todo the first attempt added instead of adding another. At 5000 Todos the add is refused with `409 todo_limit`.
- `PATCH /api/v1/todos/:id` with any of `{"title", "notes", "done": true | false}` returns `200 {"todo"}` with what was not given unchanged. `done: true` keeps the original `done_at` of a Todo already done; `done: false` reopens it. An empty change is `400 bad_request`.
- `DELETE /api/v1/todos/:id` returns `204`. It and `PATCH` answer `404 unknown_todo` for a Todo already deleted, here or elsewhere.

Each change sends [`todo.changed`](#frames) to your streams. Re-read `GET /api/v1/todos` on it, and whenever the stream connects.

A Todo started from a Proposal carries `steps` ([ADR-0032](./adr/0032-the-assistant-runs-in-the-hub.md)); every Todo has the field, empty when it has none.

```json
{ "id": "p_9fQ…", "position": 1, "node": "alpha", "project": "web", "agent": "claude", "approach": "plan",
  "mode": null, "prompt": "Fix the login page", "session_id": "s_3be…", "status": "working",
  "start_error": null, "created_at": 1790000000000, "done_at": null }
```
`status` is the linked task's state as HQ knows it, or null. `session_id` is null until the step starts, and after its Leader is removed. `start_error` is `{"code", "text", "key"?, "params"?}` when the step did not start: `node_offline`, `unsupported`, `rejected` (the Leader's own refusal), `interrupted` (HQ restarted first) or `internal`.

- `PATCH /api/v1/todos/:id/steps/:step {"done": true | false}` returns `200 {"step"}`.
- `DELETE /api/v1/todos/:id/steps/:step` returns `204`; the task it started is left alone.
- `POST /api/v1/todos/:id/steps/:step/start` starts a step that did not start, into the same intern id as before: `200 {"step": {"status": "started" | "pending" | "failed", …}}`, or `409 step_started` when it already has a task.

### Project profiles (User)

What each Project is, written by its own agent and kept on HQ ([ADR-0033](./adr/0033-a-projects-knowledge-is-written-by-its-own-agent.md)). There is one entry per Repository, or per Leader and Project without one. `GET /api/v1/projects` gives each group its profile as `knowledge`, or null:

```json
{ "scope": "github.com/x/web", "text": "Purpose: …", "state": "ready", "error": null,
  "task_node": "alpha", "session_id": "s_3be…", "edited_at": null, "updated_at": 1790000000000 }
```
`state` is `running`, `ready` or `failed`. While it is `running` the earlier text stays.

- `POST /api/v1/nodes/:node/projects/:project/knowledge` starts the initialization task: `202 {"knowledge"}`.
  - The task runs in the Project's agent's read-only Mode: Claude `dontAsk`, Codex `read-only`.
  - `409 knowledge_running` while one runs; `409 knowledge_unsupported` where the agent has no read-only Mode on that Leader.
  - `503` when the Leader is offline.
- `PUT /api/v1/nodes/:node/projects/:project/knowledge {"text"}` keeps the Boss's own words, up to 20,000 characters: `200 {"knowledge"}`. It wins over an initialization still running.

Each change sends `knowledge.changed` to your streams.

### The Secretary (User, and the Admin's own)

Your own Secretary window ([ADR-0032](./adr/0032-the-assistant-runs-in-the-hub.md)): one conversation that never ends, and the Proposals the Secretary makes in it. Its routes and frames keep the names from before they were renamed: `assistant` for the Secretary and `card` for a Proposal. The model reads your Leaders, Projects, tasks and Todos and opens Proposals; only the routes below that the page calls on your behalf start, send, end, answer or change anything. The Admin has a window of its own on the same routes, whose Secretary reads the accounts and HQ and proposes account changes and HQ's update ([ADR-0037](./adr/0037-the-secretary-drafts-answers-and-modes.md)); for the Admin, Start and `todo_id` are `403 users_only`, and the Admin has no stream, so its page reads `GET /api/v1/assistant` while the window is open.

The Secretary reads beyond its lists, and a confirmed Proposal of changes runs, through this API, called inside HQ as your account ([ADR-0036](./adr/0036-the-secretary-acts-through-its-accounts-api.md)): each read and each change is checked and answered exactly as the page's request would be. Such a call carries no token and cannot be made over the network; `/me`, `/signout`, `/devices`, `/push` and `/assistant` refuse it with `403 not_internal`.

- `GET /api/v1/assistant` returns `{"available", "setup", "model", "entries", "more", "cards", "running", "now"}`. `available` is false when HQ runs no Secretary (`"setup": "off"`) or your account has no key of its own yet (`"setup": "key"`, [ADR-0049](./adr/0049-each-account-runs-its-secretary-on-its-own-key.md)); `setup` is null while it can run. `model` is the model your next turn runs on. `entries` are the newest 80, oldest first: `{"seq", "kind": "operator", "text", "surface", "answered", "turn", "todo_id"?}`, `{"seq", "kind": "reply", "text"}` and `{"seq", "kind": "event", "event"}`, each with `at`. `turn` is the id of the turn that took the message up, null until one has; the page shows it as the message's debug ID, and `boss hq secretary-log <turn>` prints that turn on HQ's machine. `?before=<seq>` pages back. `running` is `{"turn", "since", "draft", "tool"}` while a turn runs, else null.
- `POST /api/v1/assistant/messages {"text", "time_zone"?, "todo_id"?}` returns `202 {"seq", "created"}`. Text is up to 16,000 characters. With an `Idempotency-Key`, a retry is the same message. A message sent while a turn runs waits for the next turn. What looks like a token, key or password in the text is masked before it is kept or sent. `409 assistant_unavailable` while your Secretary cannot run.
- `POST /api/v1/assistant/stop` stops the running turn, keeping what it had said: `200 {"stopped"}`.
- `POST /api/v1/assistant/cards/:id/start {"title", "notes"?, "steps": [{"node", "project", "agent", "approach", "mode"?, "prompt"}]}` starts a Proposal of steps, with the steps as the Boss left them, 1 to 10. It files a Todo (or adds to the one the Proposal continues) and starts each step: `200 {"todo_id", "steps": [{"position", "step_id", "status": "started" | "pending", "session_id"} | {"position", "step_id", "status": "failed", "code", "text", "key"?, "params"?}]}`. A plan step starts Claude with `mode: "plan"` or Codex with `work_mode: "plan"`; `mode` is a permission Mode only the Boss picks. The same `Idempotency-Key` returns the first answer; any other Start of a Proposal no longer open is `409 card_closed`. A step on a Leader that is not yours refuses the whole Start with `404 unknown_node`.
- `POST /api/v1/assistant/cards/:id/confirm` sends the one command of a follow-up, interrupt or end Proposal: `200 {"status": "started" | "sent" | "failed", …}`. For a drafted answer it sends that answer through the Approval's decide or the plan's answer route as you, once: `200 {"status": "done" | "failed", "surface", "actions": [{"type": "answer", "status", "code"?, "key"?, "text"?}]}`; a request answered elsewhere first, or a plan replaced since, sends nothing and answers with `code: "answered_elsewhere"`. For a Proposal of changes it runs them in order, each through its own route as you, and stops at the first that fails: `200 {"status": "done" | "partial" | "failed", "surface", "actions": [{"type", "status": "done" | "failed" | "skipped" | "unknown", "code"?, "key"?, "params"?, "text"?, "result"?}]}`, or `202` with `"status": "running"` while its last change finishes, after which the Proposal settles on its own. The body may hold `{"secrets": {"<index>": {"<field>": "<value>"}}}`: the secret fields of a channel that change number `index` saves, typed on the page; only that channel's secret fields are used, and they are stored nowhere. A badge HQ issues comes back once as `"secret": {"kind": "badge", "node", "token", "rotated"}`; a replay with the same `Idempotency-Key` answers without it. A Proposal that shows or takes a secret, or restarts or removes a channel, confirmed from a chat, is `409 page_only`. After a confirmation, the Secretary is told what the Proposal did and answers on its own.
- `POST /api/v1/assistant/cards/:id/dismiss` returns `204`.
- `GET /api/v1/assistant/key` returns `{"key": {"tail", "saved_at"} | null}`: your own DeepSeek key ([ADR-0049](./adr/0049-each-account-runs-its-secretary-on-its-own-key.md)), named by its first three and last four characters, `sk-…3f9a`. No route returns more of it.
- `PUT /api/v1/assistant/key {"key"}` keeps a new key, trimmed, after DeepSeek's `GET /user/balance` accepts it: `200 {"key": {"tail", "saved_at"}, "balance"}`, `balance` as in Settings below. The body holds that field and nothing else (`400 bad_request`). A key in no key's shape is `400 bad_key` (`web.secretary.keyMalformed`), one DeepSeek refuses `422 key_refused` (`web.secretary.keyRefused`), and DeepSeek out of reach `502 deepseek_unreachable` (`web.secretary.unreachable`); none of these changes the key you had. HQ then reads the models the key may use.
- `DELETE /api/v1/assistant/key` removes your key: `204`. Your Secretary stops at its next request, and your chat apps behave as without it.

- `POST /api/v1/assistant/files?name=<file name>` keeps one file for your Secretary, sent as the raw body as `POST /nodes/:node/attachments` takes one ([ADR-0038](./adr/0038-the-secretary-runs-commands-and-hands-on-files.md)): `201 {"file": {"id", "name", "size", "mime", "image"}}`, kept for seven days, at most 200 MB per User (`409 files_full`). `POST /assistant/messages` then takes `"files": [id…]`, and its text may be empty with files. The Secretary reads a text file, sees a picture by name, and may name files on a step or a follow-up; Start or Send hands them to that task's Leader, and a step whose Leader lacks `session.attachments` fails with `web.assistant.stepFilesUnsupported`, one with a file larger than its Leader takes with `attachments.tooLargeForLeader`. The Admin sends none.

A Proposal is `{"id", "number", "kind": "steps" | "follow_up" | "interrupt" | "end" | "actions" | "answer" | "command", "state": "open" | "superseded" | "dismissed" | "starting" | "running" | "done", "todo_id", "superseded_by", "body", "outcome", "created_at", "resolved_at"}`; `body` is the proposal as the model made it. A Proposal of changes (`actions`) adds `"actions": [{"type", "label_key", "params", "details", "danger", "page_only"}]`, one per change in the order they run — `label_key` is a `web.assistant.action.*` catalog key, `params` its values and `details` the words a change carries — and `"danger"` (one cannot be undone) and `"page_only"` (only the page confirms it). `running` means confirmed, and a change it made — a Leader's or HQ's update, a Project profile, a channel's scan — is still finishing. A drafted answer's `body` holds `{"node", "session_id", "project", "title", "waiting": {"kind": "approval" | "question" | "form" | "plan", "id", …}, "answer": {"choice", "reason"?, "answers"?}, "why"}`, where `choice` is the Secretary's own word (`allow`, `allow_for_task`, `deny`, `answer`, `decline`, `implement`, `keep_planning`, `revise`); an answer given elsewhere closes the draft as `done` with `answered_elsewhere`. A step the Secretary proposed may carry a `mode`, never `bypassPermissions` or `full-access`, which the page preselects in Start's steps. A command's `body` is `{"node", "folder", "command", "why", "timeout_s"?}`; Confirm (the page's Run) answers `202` with `"status": "running"` and the Proposal settles on its own with `actions[0].result`: `{"exit_code", "signal", "timed_out", "duration_ms", "output", "truncated"}`, the output masked and cut to 16 KiB. A step may name `files`.

### Notifications (User)

Every message belongs to one category ([ADR-0029](./adr/0029-a-user-chooses-which-notifications-reach-them.md), [ADR-0044](./adr/0044-every-message-names-its-category.md)), and you choose, per category, what Activity shows (`activity`) and what your channels and phones send (`push`). Every category starts on, except `progress` for `push` ([ADR-0052](./adr/0052-what-an-intern-says-on-its-way-is-not-its-result.md)). `push` covers each of your channels hosted on this HQ and Device push; a Leader's own channel sends everything. The Admin gets `403 users_only`.

```json
{ "groups": [
  { "id": "attention", "categories": [
    { "id": "approval", "locked": true, "activity": true, "push": true },
    { "id": "reminder", "locked": false, "activity": true, "push": true } ] },
  { "id": "work", "categories": [
    { "id": "progress", "locked": false, "activity": true, "push": false } ] },
  { "id": "other", "categories": [
    { "id": "leader", "locked": false, "activity": false, "push": null } ] } ] }
```
`activity` and `push` say whether that surface shows the category; null means it never appears there. The groups, in order, are `attention` (`approval`, `question`, `plan`, `reminder`), `work` (`progress`: a sentence or two an intern says on its way; `output`: what it writes on the way that is 300 characters or longer, or holds a heading, list, table or code block; `done` and `failed`: how an instruction of yours ended, with its result; `files`; `agent_turn`: an instruction the agent started itself, its output, result and file offer together, but not its `progress`), `other` (`exit`, `warning`, `info`, `online`, `auto_update`: HQ's notice that a Leader it updated on its own did not follow it, [ADR-0042](./adr/0042-leaders-follow-hq-updates.md); `task`: an intern started, resumed, observed, archived or restored; `leader`: a Leader connected or disconnected) and `answers` (`reply`: a channel's answer to your own command or tap; `secretary`: what the Secretary says in a chat). `files`, `online`, `reply` and `secretary` exist only in a chat, and `task` and `leader` only in Activity. A `locked` category is a request an agent waits on, or an answer to you, and is always sent and shown.

- `GET /api/v1/notifications` returns the view above.
- `PUT /api/v1/notifications/:category {"on": true | false, "surface"?: "activity" | "push"}` switches one category on one surface and returns the view. Without `surface` it is `push`. The body holds those two fields and nothing else (`400 bad_request`). An unknown id is `404 unknown_category`, a locked one `409 category_locked`, and one the surface never shows `409 category_not_on_surface`. One category changes per call, so two devices switching different categories both keep theirs. The next message any of your channels sends already follows it, and every stream of yours gets `notifications.changed`.

### Settings (User)

The settings HQ keeps for you rather than your browser. The Admin gets `403 users_only`, except for the Secretary's below, which every account has.

- `GET /api/v1/settings` returns `{"auto_update_leaders": false, "agent_updates": "remind"}`. `auto_update_leaders` says whether HQ updates your Leaders itself after its own updates ([ADR-0042](./adr/0042-leaders-follow-hq-updates.md)); it starts off. `agent_updates` is how your agents are kept updated ([ADR-0050](./adr/0050-a-leaders-agents-are-kept-from-hq-as-orca-keeps-them.md)): `off`, `remind` (the default: newer releases are offered on each Leader's Agents page) or `auto` (HQ updates each agent itself when no intern on it is at work, and sends a notice in the `auto_update` category when that fails).
- `PUT /api/v1/settings {"auto_update_leaders": true | false}` switches it and returns the same view. Switching it on updates nothing at once: your Leaders follow from the next build HQ runs, and switching it on again keeps that starting point. `PUT /api/v1/settings {"agent_updates": "off" | "remind" | "auto"}` sets the other. A body holds one of the two fields and nothing else (`400 bad_request`).
- `GET /api/v1/settings/assistant?tz=<IANA zone>` returns your own Secretary ([ADR-0049](./adr/0049-each-account-runs-its-secretary-on-its-own-key.md)), the Admin's included: `{"enabled", "key", "model": {"current", "default", "picked", "options": [{"id", "name"}]}, "balance", "usage": {"today", "month", "all", "currency", "prices_at"}}`. `enabled` is false, and nothing else is sent, when HQ runs no Secretary. `key` says whether you have one. `options` are the models DeepSeek lists for your key, read when it is saved and every 24 hours, with HQ's `default` first when DeepSeek did not list it. `balance` is read from DeepSeek now: `{"status": "ok", "available", "balances": [{"currency", "total"}]}`, or `{"status": "refused" | "unreachable" | "none"}`; `?balance=0` skips that read. Each usage period is `{"turns", "hit", "miss", "output", "costs": [{"currency", "amount", "unpriced"}]}`: input tokens DeepSeek had cached and had not, output tokens, and the estimated cost per currency, where `unpriced` counts the requests it leaves out for want of a price. Days and months fall in `tz`, UTC by default. `prices_at` is when HQ last read DeepSeek's prices, null before it has. Reachable from inside HQ, so the Secretary can read its own.
- `PUT /api/v1/settings/assistant {"model": "<id>" | null}` picks the model your Secretary's next turn runs on; null, or HQ's default, goes back to the default. It returns the view above without a balance. A model your key does not list is `409 unknown_model` (`web.secretary.modelGone`).

## The stream: `WS /api/v1/stream`

```
wss://<hub>/api/v1/stream[?recent=<n>&since=<seq>&epoch=<hub_epoch>]
```

1. **Authenticate in the first frame.** It must arrive within 5 s:
   ```json
   { "t": "auth", "token": "bau_…" }
   ```
   The token never appears in the URL, so it stays out of proxy logs and history. A missing or wrong token, or a badge, closes the socket with **4401**, and the Admin's with **4403**. A token that did not come in time closes it with 4401 too, with the reason `auth required`: nothing is wrong with that one. The stream carries only your own Leaders' frames.
2. **Origin.** A browser's `Origin` must be HQ's own, or one listed in HQ's `allowedOrigins`, otherwise the upgrade is refused with 403. Native apps send no `Origin` and are not affected.
3. **HQ answers `hello`:**
   ```json
   { "t": "hello", "hub_epoch": "k3j…", "seq": 1234, "now": 1790000000000, "pings": true }
   ```
   `seq` is the newest sequence number at this moment. `now - Date.now()` is the client's clock skew. `pings` says that this HQ answers `ping` (step 6); an older one leaves it out.
4. **Backlog.** If `since` was given, HQ then sends every buffered frame after it, or a `resync` frame. With `recent`, an initial connection without `since`, or a connection that needs `resync`, then receives your newest retained frames, oldest first. `recent` is a positive integer capped at 1000; absent or invalid values request no initial history. A valid resume cursor takes precedence and does not repeat the recent backlog. Replay and live subscription happen in the same tick.
5. **Live frames** follow until either side closes.
6. **Ask whether the connection still works** at any time after `hello`, if it said `pings`:
   ```json
   { "t": "ping", "id": 7 }
   ```
   HQ answers `{ "t": "pong", "id": 7 }`. It answers nothing else a client sends after `auth`. A phone's sleep or a change of network can take a connection away with neither end told, and a browser does not tell its page of HQ's WebSocket pings ([ADR-0054](./adr/0054-the-boss-sees-what-the-connection-is-doing.md)). The page asks when it comes back into view, when the network changes and every 25 s while it is in view.

### Frames

**`event`:** one Control event from one Leader.
```json
{ "t": "event", "seq": 1235, "hub_epoch": "k3j…", "node": "edge",
  "received_at": 1790000000100, "category": "approval", "event": { "type": "approval.requested", "ts": …, … } }
```
`category` is the category of the message the event makes, or null for one that makes none, such as `turn.started` ([ADR-0044](./adr/0044-every-message-names-its-category.md)). HQ names it, having seen every event before it, so a client need not know who started a Turn. Frames kept by an older HQ have no `category`.

`running`, on a `turn.completed` or `session.settled`, says how much of the intern's own background work goes on: tasks still running, and one-time wake-ups it set itself. It is absent when there is none.

An instruction's last words come twice: as a `turn.output`, which cannot say that it is the last and is named by its length and form alone, and as the `result` of the `turn.completed` that follows. To show them once, let the completion replace an output of the same instruction with the same words ([ADR-0052](./adr/0052-what-an-intern-says-on-its-way-is-not-its-result.md)).

`seq` is **null** for `turn.delta` and `turn.activity`. That progress is delivered live but never buffered or replayed, because `turn.output` carries the full text afterwards. The `*.result` query replies are never sent.

`turn.activity` is one tool call: `{session_id, turn_id, tool_name, tool_input?}`. `tool_input` says what the call acts on — a command, a path, a pattern, a URL — and is never the whole input: string values are cut to 240 characters, a list keeps its first five strings or numbers, nested objects and lists of them are dropped, and at most eight fields are kept. It is absent when nothing short was left, and from older Leaders. Tool names are the agent's own (`Bash`, `Read`, `apply_patch`, `mcp__server__tool`, …).

A `session.created` event with `resumed: true` is a finished task picked up again by a follow-up prompt. It keeps its intern id, so a client updates the row it already has rather than adding one.

A `session.titled` event (`session_id`, `project`, `title`) says an intern has acquired an agent name or preview, or has been renamed. A managed Codex preview may arrive while its first instruction runs. Late native Codex names are synchronized on startup and regular sweeps for both origins, including ended interns; a name replaces a preview without another completion event. `session.created` also carries `title` where one is already known. Keep the intern's cached `cwd` when applying title-only events.

A `session.model` event (`session_id`, `model`) says which model an intern's agent runs on, or that it has switched. An intern Boss Agent runs says so when its agent starts, and a Terminal-origin intern's arrives when it comes to rest. `session.created` also carries `model` where one is already known.

`session.created` carries `repository` and an explicit `state`: `working` for a managed task created with a prompt, including while its agent starts, or `settled` for a task created without a prompt. A terminal intern seen at launch and waiting for its first prompt is also `settled`. When an older Leader omits `state`, a new intern defaults to `working` and a resumed one to `settled`.

A `session.settled` event may carry `outcome`: `failed` when a terminal intern's instruction ended in an error, `interrupted` when the Boss halted it at the keyboard or through its native remote control. Absent means it completed.

New Leaders include `result_id` on `turn.completed` and result-bearing
`session.settled` events, matching `last_turn.result_id` in inventory and history.
New Leaders also carry `completion`: true when the settlement carries the instruction's
result, false when `turn.completed` already delivered it. Treat both result
transports with the same success, failure and interruption policy, and never
announce a state-only settlement as another completion. For older unmarked
settlements, the prior origin-based compatibility rule remains. A
`turn.completed` event may carry `pending_turns`; when positive, the intern
continues working unless a pending request keeps it awaiting your call.


A `session.controls` event (`session_id`, `controls: {interrupt, kill, prompt?}`) updates an intern's verified control paths. It is not task activity. `session.created` and intern summaries may also carry `controls`; older Leaders leave it out.

A `session.archived` or `session.unarchived` event carries `session_id`, the
Leader's full `session` summary, and `request_id` (null for automatic reopening).
Use the supplied summary even when the intern was absent from current
inventory. Archiving removes it from unfinished lists and counts; reopening
restores it. `session.created` also carries `archived_at` when known. New native
terminal activity reopens archived work, while late names and process release
retain its marker.

A `turn.started` event with `observed: true` is a prompt typed in the terminal of a Terminal-origin intern. Nothing streams for it; its recorded history is readable, and lifecycle actions depend on `controls`.

A `turn.started` event may also carry `trigger: "native"` for an autonomous
background report or scheduled wakeup in a managed intern. This is its own
logical instruction, independent of queued user commands; it does not acknowledge a
chat submission. `session.background` carries `{session_id, background}` with
the same optional summary field described above. It never changes foreground
`state`. Clients discard resource snapshots older than their current
`observed_at`; reconnect inventories provide the Leader's latest snapshot.

A `session.exited` event's `reason` is the HubSession's `exit.reason`. After `killed`, `ended` or `vanished` the intern is `exited`; after any other it is `settled` and Cold.

**`node.status`:** a Leader connected or disconnected.
```json
{ "t": "node.status", "seq": 1236, "hub_epoch": "k3j…", "node": "edge",
  "received_at": …, "online": true, "resynced": true, "category": "leader" }
```
`resynced: true` means HQ has just replaced its picture of the Leader from a fresh inventory. That is the cue to re-fetch `/approvals` and `/sessions`. On `online: false`, the Leader's Approvals become `stale`.

**`session.read`:** the User read a completed result on another page or device.
```json
{ "t": "session.read", "seq": 1237, "hub_epoch": "k3j…", "node": "edge",
  "received_at": 1790000000200, "session_id": "s_example", "result_id": "123" }
```
Refresh interns and counts. Clear cached unread attention only when its result
identity matches; never clear a newer result or answer an Approval. This frame is
retained and replayed only to the owning User, and produces no Activity item or
notification sound.

**`todo.changed`:** one of your Todos was added, changed or deleted, from this client or another.
```json
{ "t": "todo.changed", "seq": null, "hub_epoch": "k3j…", "todo_id": "t_Xk2…", "received_at": 1790000000300 }
```
Re-read `GET /api/v1/todos`. Like `turn.delta`, it is sent live with a null `seq` and never saved or replayed, and `/events` never returns it, so read the list again whenever the stream connects. It goes to your own streams only, and produces no Activity item or notification sound.

**`pins.changed`:** you pinned or unpinned an intern, from this client, another one or the Secretary, or HQ learned what became of a pinned one while its Leader was away. Re-read `GET /api/v1/pins`. Live only, to your own streams, like `todo.changed`.
```json
{ "t": "pins.changed", "seq": null, "hub_epoch": "k3j…", "received_at": 1790000000350 }
```

**`assistant.changed`**, **`assistant.delta`** and **`assistant.activity`:** your Secretary window changed, or the turn running in it wrote words or started a tool.
```json
{ "t": "assistant.changed", "seq": null, "hub_epoch": "k3j…", "received_at": 1790000000400 }
{ "t": "assistant.delta", "seq": null, "hub_epoch": "k3j…", "turn": "u_7Hq…", "text": "Looking at" }
{ "t": "assistant.activity", "seq": null, "hub_epoch": "k3j…", "turn": "u_7Hq…", "tool": "list_projects" }
```
Re-read `GET /api/v1/assistant` on `assistant.changed`, and whenever the stream connects. Like `todo.changed`, these are live only, to your own streams, and never saved, replayed or put in Activity.

**`knowledge.changed`:** your Projects' profiles changed. Re-read `GET /api/v1/projects`. Live only, to your own streams, like `todo.changed`.
```json
{ "t": "knowledge.changed", "seq": null, "hub_epoch": "k3j…", "received_at": 1790000000500 }
```

**`notifications.changed`:** you switched a category on or off, from this client, another one or the Secretary. Re-read `GET /api/v1/notifications`, and hide from Activity what it hides. Live only, to your own streams, like `todo.changed`.
```json
{ "t": "notifications.changed", "seq": null, "hub_epoch": "k3j…", "received_at": 1790000000600 }
```

**`resync`:** the requested resume point is no longer available.
```json
{ "t": "resync", "hub_epoch": "k3j…", "seq": 1236 }
```

### Resuming

Keep the `hub_epoch` and the last non-null `seq` you received, and reconnect with `?since=<seq>&epoch=<hub_epoch>`. HQ replays what you missed from its saved buffer (1000 frames by default). It sends `resync` instead in any of these cases:
- the gap is older than the buffer;
- the epoch differs, which means HQ restarted;
- `since` is ahead of HQ.

On `resync`, discard what you hold, including unfinished drafts, re-fetch `/inventory`
(or `/approvals` and `/sessions`), and carry on from the frame's `seq`. If you also
requested `recent`, saved frames follow the reset before live events. Otherwise,
fetch `/events` without `since` to read the retained recent activity. The page asks
for 300 recent frames on opening and resync.

A stream client that falls more than 8 MiB behind is disconnected, and resumes the same way.

Reconnect with backoff: the page starts at 1 s and doubles up to 5 s while it is in view, and up to 30 s while it is not.

### Close codes

| Code | Meaning | Client should |
|---|---|---|
| 1001 | HQ is shutting down | Reconnect with backoff |
| 4401 | Unauthorised, or the sign-in has ended: expired, signed out, the password changed or reset, or the User disabled | Stop, and sign in again |
| 4401 with the reason `auth required` | No sign-in came within 5 s | Reconnect with backoff |
| 4403 | The Admin has no Leaders to follow | Stop |

## Push notifications

HQ builds a payload for each event worth a notification. The Android app receives it over its own connection, `GET /api/v1/push` (below, [ADR-0046](./adr/0046-the-android-app-holds-its-own-connection-for-push.md)). HQ also stores Devices, but does **not** yet send to APNs or FCM: that sender is a pluggable interface (`PushSender`) whose only implementation logs.

A payload could cross Apple's or Google's servers, so it **never carries `tool_input`**. It holds only what a lock screen needs, and the app fetches the Approval over this API when opened.

```json
{ "kind": "approval.requested",
  "collapse_id": "edge:a1b2c3",
  "node": "edge", "session_id": "…", "approval_id": "a1b2c3",
  "project": "boss-agent", "tool_name": "Bash", "park_kind": "approval",
  "outcome": null, "expires_at": 1790000600000, "category": "approval",
  "title": "[Approval] Approval needed · edge", "body": "boss-agent: Bash" }
```

`category` is the message's category, and `title` starts with its name ([ADR-0044](./adr/0044-every-message-names-its-category.md)). A category switched off for `push` is not pushed, except a decision, which clears its Approval from every phone. A completion named `progress` is never pushed: the intern only reported in while its background work goes on.

| `kind` | Sent when | `collapse_id` |
|---|---|---|
| `approval.requested` | Something waits on the Boss | `node:approval_id` |
| `approval.reminder` | It is still waiting | `node:approval_id` (replaces the request) |
| `approval.decided` | It was settled, on any surface | `node:approval_id` (clears it) |
| `turn.completed` | A task's instruction finished, failed or was halted | `node:session_id` |
| `session.settled` | A settlement carrying an instruction result; state-only settlements do not push | `node:session_id` |

A payload goes to the devices of the User who owns the Leader, and to nobody else's. Nothing goes to a disabled User.

Nothing is pushed when a Leader reconnects and its picture is replaced, because a corrected picture is not news.

`title` and `body` are written in HQ's `language` (`hub.json`, English by default). The machine-readable fields (`kind`, `outcome`, `tool_name`, …) never change with it.

### The app's own connection: `GET /api/v1/push`

A User's sign-in token as `Authorization: Bearer`. The answer is `200` with `Content-Type: text/event-stream`, and it stays open until the client or HQ ends it. Each event's `data` is one line of JSON.

| `event` | `data` | When |
|---|---|---|
| `push` | `{"at": <ms>, "message": <payload>}` | Each payload above, as HQ makes it |
| `pending` | `{"items": [{"at": <ms>, "message": <payload>}, …]}` | Once per connection, after any `push` events it replays: every request still waiting, as its `approval.requested` payload, with `at` when it was made |

Every event has an `id`, `<run>:<number>`. Send the last one received as `Last-Event-ID` when reconnecting, and HQ first replays the pushes made since, from the last hour and at most the last hundred, keeping only the last of each `collapse_id`. A request decided in the meantime therefore comes back as its decision. An id from an earlier HQ run, or one older than what is kept, replays nothing. `pending`'s id is the latest at the moment of connecting.

A comment line (`: ping`) comes every 45 seconds. A client that hears nothing for much longer should reconnect. When the sign-in ends (signed out, the password changed or reset, the User disabled, expired), HQ ends the response, and the next request answers `401`. The Admin gets `403 users_only`, and a call made inside HQ gets `403 not_internal`.

## Languages

HQ serves its message catalogs, so a client can speak the Boss's language without shipping its own copy of every string. These need no token: they are the same for everyone.

| Path | Returns |
|---|---|
| `GET /locales/index.json` | `{ "languages": ["en", "ja-JP", …], "default": "zh-CN" }`. `default` is HQ's `language` setting, resolved to a catalog that exists. |
| `GET /locales/<tag>.json` | One catalog, for a tag listed in `languages`. Anything else is 404. |
| `GET /i18n.js` | The translator the web page uses (`createTranslator`, `negotiate`, `localise`, …) as a plain ES module. |

A catalog nests messages under dotted keys (`web.card.allowOnce`). A message is a string with `{name}` placeholders, or an object of plural forms keyed by `Intl.PluralRules` category. A key a catalog lacks is in `en.json`.

A Leader's `notice` events, and the `rejected` error, carry English `text` for clients that do not care, plus `key` and `params` for clients that do. Show `text` when a catalog does not know the `key`.

## The Leader link: `WS /node/v1`

This is internal to Boss Agent and documented here for completeness. A Leader dials HQ with its badge, `Authorization: Bearer bal_…`, in the upgrade request.
- A bad badge is refused with 401, and a sign-in token with 403.
- A disabled User's Leaders still connect.
- Once connected, the Leader sends `{"t": "hello", "proto": 1, "boss_version", "gap", "features"}`.
  - the Leader sends `{"t": "event", "event"}` frames;
  - HQ sends `{"t": "command", "command"}` frames.
- Close codes:
  - **4001**: superseded by a newer connection for the same Leader.
  - **4400**: unsupported `proto`.
  - **4401**: the badge was revoked: replaced, or the Leader removed.
- `GET /node/v1/whoami`, with the badge, returns `{"node", "online"}`. It is used by `boss doctor`.
- `GET /install.sh`, and `GET /<language>/install.sh` for a tag that `/locales/index.json`
  lists, send the script that makes a computer a Leader, as `text/plain` with
  `Cache-Control: no-store` ([ADR-0055](./adr/0055-one-line-makes-a-computer-a-leader.md)).
  It is `scripts/install-leader.sh` of HQ's checkout with HQ's address and that
  language's words written in; without a language, HQ's `language` setting decides. It
  needs no sign-in and holds no secret. The address is the one the request came to, or
  `publicUrl` when that one is a loopback address. Another language is 404.
- `GET /node/v1/install.bundle`, with a current badge, downloads an
  `application/octet-stream` Git bundle of the committed `HEAD` of HQ's
  checkout and its ancestors. A fresh host can fetch `HEAD` from this bundle without
  GitHub credentials. It includes no working files, other branch refs or Git
  configuration. Sign-in tokens receive 403; missing, unknown or revoked
  badges receive 401. The response is `Cache-Control: no-store`. HQ requires
  complete Git history; a shallow checkout returns 500 and logs how to fetch
  the missing history rather than returning an unusable bundle.
- Frames are limited to 4 MiB. HQ pings every 30 s, and a Leader that misses a pong is dropped.


## Remote Leader deployment updates

`GET /api/v1/health` optionally adds `build: {commit, dirty}`. This identifies the
running build, captured at startup. `commit` is a full SHA-1 or null; missing or
dirty identities cannot be offered as update targets. Leader hello frames may add
the same `build` object and advertise `node.update` in `features`. Old peers keep
working without those fields. The link version remains 1.

`GET /api/v1/nodes` adds `hub_build` beside `nodes`; each Leader adds `build`,
`update_supported` and `update` (the latest job, or null). These additions are
optional to clients of an older HQ. The SDK's `Node` type includes them.

A User updates only their own Leader. The Admin owns no Leaders and cannot invoke
these routes on other Users' behalf.

- `POST /api/v1/nodes/:node/updates` takes `{}`. It chooses the running HQ's
  clean build commit; caller-supplied revisions, repositories and commands are
  refused. Returns `202 {update}` for a new asynchronous job, or
  `200 {already_current: true}` when the Leader already runs that clean build.
  Offline Leaders return 503; an old Leader, an unknown/dirty HQ build, busy Leader,
  an existing unfinished update or HQ updating itself returns 409. A Leader's
  authoritative preflight can subsequently fail a job accepted with 202.
- `GET /api/v1/nodes/:node/updates/:id` returns `{update}` for its latest job, or
  404. Other Users' Leaders also return 404. A stale unfinished job is presented as
  `unconfirmed`; an online Leader is asked to reconcile its local worker.

An update contains `update_id`, `node`, `target_commit`, `stage`, `seq`,
`error_key`, `created_at` and `updated_at`, and `auto: true` when HQ started it
itself after its own update ([ADR-0042](./adr/0042-leaders-follow-hq-updates.md)),
with `reported: true` once its failure was sent. Stages are `preparing`, `downloading`,
`installing`, `checking`, `restarting`, `verifying`, `unconfirmed`, `succeeded`
and `failed`. Only the last two are terminal. Errors are catalog keys in
`nodeUpdate`; raw subprocess output and credentials are never returned. HQ
retains only the latest job per enrolment, removed with the Leader. An unfinished
job blocks duplicate submissions. An `unconfirmed` job whose Leader reconnects
on another clean build ends as `failed` with `nodeUpdate.otherBuild`, so the next
update can start. Refreshing or restarting HQ does not resubmit commands.

HQ sends `node.update {update_id, commit}` on the existing Control link.
`node.update.query {update_id, after_seq}` requests local reconciliation without execution.
The Leader answers with `node.update.status {update_id, stage, seq, error_key}`.
Only HQ can mark success, after receiving a fresh matching clean build and
its inventory. Leader-reported success is refused; late progress cannot regress a
stage or change a terminal result.

Worker routes require a current badge and the job must belong to
that exact enrolment; sign-in tokens are refused:

- `GET /node/v1/updates/:id` returns `{update}`.
- `PUT /node/v1/updates/:id` takes `{update_id, stage, seq, error_key}` and returns
  `{update}`. Sequence numbers increase across stages and worker heartbeats.
- `GET /node/v1/updates/:id/source.bundle` downloads the immutable target commit
  and its ancestors, with no other branches, working files or Git configuration.
  Finished jobs cannot download a new bundle.

All update responses use `Cache-Control: no-store`. A new badge revokes the
old worker credential. A reconnect timeout means uncertainty, never permission
to start a second worker; the Leader's durable state and supervisor reconcile it.

## HQ self-update (Admin or User with update permission)

The Admin or an authorized User updates HQ to the latest `origin/main`
from the page. It fast-forwards HQ's checkout, installs, builds and restarts `boss-hq`,
including the same user's local Leader and pinned Desk when the installed Leader
service uses that checkout. Interns at work and waiting requests do not refuse a
combined update; its Desk switches once they allow. Unverifiable local services,
configuration or binding to this HQ refuse the update. Other checkouts and
remote Leaders are not included. The update runs
in a service-manager job outside HQ's own process (SETUP.md §8). Every route
answers a User without update permission with `403 update_forbidden`.
Refusals are `409`, never `502` to `504`:
a page watching an update reads those, and a lost connection, as HQ
restarting.

- `GET /api/v1/hub/update` returns `{build, supported, reason_key, update}`.
  `build` is the running build. `supported` is false, with a `hubUpdate` key in
  `reason_key`, when this HQ is not the installed service's process or runs on
  another platform. `update` is the latest job, or null.
- `POST /api/v1/hub/update/check` takes `{}`. It fetches `origin/main` and returns
  `{check}`, which holds `build`, `branch` (null when detached), `target` (`commit`,
  `subject`), `behind` (commits other than merges between the running build and
  the target), `commits` (the newest 20 of them, each `commit` and `subject`),
  `current` (every included component already runs the clean target), `shared_node`
  (a Leader service on the machine runs from the same checkout and joins the update),
  optional `local_node` (`build` and `runtime_build`, each a build identity),
  `follow` and `checked_at`. `follow` counts the Leaders, behind the target, of the
  Users whose Leaders follow HQ's updates: they update after it
  ([ADR-0042](./adr/0042-leaders-follow-hq-updates.md)). For a User it has `count`
  and `nodes`, their own such Leaders by name; for the Admin, `count` alone.
  Local config paths, service details and token hashes are not returned.
  A dirty, detached or diverged checkout, a held update lock, a
  missing package manager or an unreachable origin is a `409 hub_update_refused`.
- `POST /api/v1/hub/update` takes exactly `{commit}`, a full SHA-1 that must be
  the target of a check made in the last 15 minutes; any other field is a 400.
  Repositories, branches and commands cannot be supplied. It returns
  `202 {update}`, or `200 {already_current: true}` when HQ already runs that
  clean build and every included local component matches it. A changed target is `409 hub_update_refused` with
  `hubUpdate.targetMoved`; a starting or running update, including one another
  account requested, is `409 update_running`. It is also
  refused while a Leader update has reported progress in the last minute.

An update contains `update_id`, `from_commit`, `target_commit`, `stage`,
`error_key`, `requested_by`, `shared_node`, `includes_node`, `created_at` and `updated_at`.
`includes_node` records whether this job actually includes the local Leader;
historical jobs may have `shared_node: true` but `includes_node: false`. Stages
are those of a Leader update; only `succeeded` and `failed` are final, and
`unconfirmed` means an included component has not been verified. Success means the
restarted HQ has run the clean target build for five seconds. Combined jobs also
require a fresh matching Leader hello, completed inventory and a fresh report of
the matching Desk. A returned HQ alone never settles a combined job as
successful, including recovery after the worker dies. `hubUpdate.nodeBusy`,
`hubUpdate.nodeUnavailable`, `hubUpdate.nodeWrongBuild` and
`hubUpdate.nodeUnconfirmed` describe local-component refusals and verification
failures; `hubUpdate.nodeUnconfirmed` can accompany `unconfirmed`.
Errors are catalog
keys in `hubUpdate`; subprocess output stays in the worker's log on HQ's
machine. Only the latest job is kept, and it survives the restart.

## Commands on a Leader

`POST /api/v1/nodes/:node/commands {"cwd", "command", "timeout_ms"?}` runs one command
on your Leader ([ADR-0038](./adr/0038-the-secretary-runs-commands-and-hands-on-files.md)):
through the Leader account's login shell in `cwd` (absolute or `~/…`), with nothing on
its input and no terminal, stopped with everything it started after `timeout_ms` (1,000 to
120,000; 60,000 without one). With an `Idempotency-Key`, a repeat within ten minutes answers
the first run and starts nothing. It answers `200 {"node", "result": {"status": "finished",
"exit_code", "signal", "timed_out", "output", "output_bytes", "truncated", "duration_ms"}}`,
`output` holding the first 16 KiB and the last 48 KiB of what it printed, escape codes
removed. Refusals: `409 commands_unsupported` for a Leader without the `exec` feature (nothing
is sent), `409 commands_disabled` when its config sets `commands: false`, `409 commands_busy`
when it runs four already, `422 directory_unavailable`. HQ waits up to the time limit plus
30 seconds. This is what a confirmed command Proposal runs.

## Files attached to messages

`POST /api/v1/nodes/:node/attachments?name=<file name>` stores one file on the
Leader for a message to carry ([ADR-0035](./adr/0035-files-go-to-the-leader-that-runs-the-agent.md)).
The body is the file's bytes (`Content-Type: application/octet-stream`), at most
25 MiB, or 10 MiB for a Leader that does not announce `attachments.25mib`, which
drops a larger file's chunks unanswered; `name` is required. It requires a User
sign-in, current ownership of `:node` and the Leader's `prompt.attachments`
feature. HQ sends the file to the Leader in 1 MiB `attachment.put` chunks, each
answered by `attachment.result` before the next goes, and checks ownership again
after every answer. Chunks and answers are ephemeral: never feed events, stored
history or offline replay.

| Response | Meaning |
|---|---|
| `200 {"attachment": {id, name, path, size, mime, image}}` | Stored. `name` is the given name's last segment without control characters, at most 200 bytes; a picture's ends as its kind (`.png`, `.jpg`, `.gif`, `.webp`). `image` is true for PNG, JPEG, GIF and WebP files, read from their bytes. |
| `400 bad_request` | No `name` |
| `409 attachments_unsupported` | An older Leader |
| `413 too_large` | Over 25 MiB (`attachments.tooLarge`), or over the 10 MiB an older Leader takes (`attachments.tooLargeForLeader`). Nothing was sent to the Leader. |
| `502 attachment_*` | The Leader could not store it (`attachments.failed`) |
| `503 node_offline` | Not sent |

The Leader keeps each file in `attachments/<id>/<name>` beside its socket for
7 days from arrival. A message names files by `id`, a new intern's or side chat's
first message too; the agent receives them as described in
[SETUP.md](../SETUP.md#message-attachments).

## Read-only Leader files

All three routes require a User sign-in and current ownership of `:node`.
Reads run under the Leader account's filesystem permissions, including through
symbolic links. The `files.preview` Leader feature is required. File query replies
are ephemeral: never feed events, stored history or offline replay. Authorization
is checked again after each Leader reply, including every content chunk.

| Route | Response |
|---|---|
| `GET /api/v1/nodes/:node/files?path=…` | `{path,parent,entries,truncated}`; immediate entries have `{name,path,kind,size}`. `kind` is `directory` or `file`; directories have null size. Missing path starts at the Leader account home. At most 500 entries, directories first then name. |
| `GET /api/v1/nodes/:node/files/preview?path=…` | `{file,text,truncated}`. File metadata is `{path,name,size,modified_at,revision,kind,mime,language}`. `kind` is `text`, `image`, `audio` or `binary`. Text is UTF-8, bounded to 1 MiB without splitting a final character; other kinds have null text. HTML and SVG are source text. |
| `GET /api/v1/nodes/:node/files/content?path=…` | Original bytes, maximum 25 MiB, with `Content-Type`, `Content-Length` and an attachment `Content-Disposition` supporting Unicode filenames. |

Paths are absolute or start with `~/`; URI schemes, relative paths and NUL are
not accepted. Clients resolve conversation-relative references against that
conversation's Leader directory first. Only regular files are read. `revision`
identifies the open file's identity and modification state: a change during
transfer fails the operation instead of combining different versions. Transfers
use bounded 256 KiB reads on the Leader link and HTTP backpressure; closing a client
request stops further reads. A failure after content headers closes the response,
so clients must reject an incomplete body.

Additional errors use the standard `{error:{code,message,key}}` shape and translated
`files.error.*` catalog keys: `400 file_invalid`, `422 file_unavailable`,
`409 file_changed`, `409 file_unsupported`, `413 file_too_large`,
`503 file_offline` and `404 file_forbidden`. Existing sign-in, account-role and
unknown-node refusals apply before these routes. Older Leaders receive no file
command and return `409 file_unsupported`.

`GET /api/v1/nodes` adds `files_supported` for capability discovery. The client
library provides `listFiles`, `previewFile` and `fileContent`; the latter returns
an authenticated `Response` for streaming or `blob()`/`arrayBuffer()` use and
performs the existing single sign-in retry after a 401.

Web preview links use `#files=<node>&path=<path>&line=<optional line>`, with URL
encoding for names and paths. They contain no credential. The normal sign-in
flow retains the destination. HQ's optional `publicUrl` supplies the origin
for links sent by upstream surfaces.


## A Leader's agents

Which of Claude Code and Codex a Leader has, from where and at which version, and the
changes its Boss makes to them ([ADR-0050](./adr/0050-a-leaders-agents-are-kept-from-hq-as-orca-keeps-them.md)).
HQ stores none of it: each request goes to the Leader, and a variable's value set here
passes through to the Leader's own configuration and is never sent back. The Leader must
announce `agents.manage`; an older one gets `409 agents_unsupported` (`web.agents.unsupported`).

| Route | Response |
|---|---|
| `GET /api/v1/nodes/:node/agents` | `200 {node, state, login, now}`. `state` is `{default, default_kind, agents, checked_at}`: `default` is `auto`, `claude` or `codex`, `default_kind` what a new task gets now (null when none can run). Each agent is `{kind, source, path, version, available, error, enabled, minimum, below_minimum, latest, updatable, update_blocked, boss_copy, command, env, download_bytes, job}`: `source` is `command` (the Boss's Command), `own` (one they installed), `boss` (Boss Agent's copy) or null (none); `error` `not_installed`, `timed_out`, `damaged` or the agent's own words; `update_blocked` `{directory, command}` where this account cannot write the install; `env` the names of its variables, never their values; `job` the install, update or removal under way or last finished, `{id, action, stage, done_bytes, total_bytes, version, error, started_at, finished_at, automatic}`. `login` says whether the Leader can open a sign-in Terminal. `?refresh=1` looks again for every agent, its login shell's path and its maker's newest release, which takes longer. |
| `POST /api/v1/nodes/:node/agents` | One change, answered with the state it leaves: `{action: "install" \| "reinstall" \| "update" \| "remove" \| "cancel", kind}`, `{action: "default", value: "auto" \| "claude" \| "codex"}`, `{action: "enabled", kind, value: true \| false}`, `{action: "command", kind, value: "<path>" \| null}` or `{action: "env", kind, set: {"NAME": "value"}, unset: ["NAME"]}`. An install or update answers once started; read `job` for its progress. `400 bad_request` for a body that is not one of these; a refusal is `409 agents_refused` with the state and `error: {key, params}`, such as `agentJob.busy`, `agentJob.notWritable` or `agentJob.notOwned`. |

The Leader link carries `agents.query` and `agents.change`, each answered by
`agents.result`. Neither is journaled, on HQ or in the Leader's Desk.

## Terminals

A Terminal is an interactive login shell the Boss runs on a Leader from the page
([ADR-0024](./adr/0024-shells-on-the-hub-page.md)). It is not an intern: it has no
agent, no instructions and no history, and nothing typed into it or printed by it is kept,
logged, put in Activity, pushed, or sent anywhere but the page connection that is
showing it. A Terminal keeps running with no page open, through restarts of HQ and
of the Leader's gateway and Desk, until it is closed or exits. A restart of the
Leader's terminal host, or of the machine, ends it.

Only a User reaches Terminals, on their own Leaders; the Admin gets `403 users_only`, and
another User's Leader answers as a missing one. The IM bots cannot open or type into a
Terminal, and the Secretary's packages never name these routes. The Leader must announce
the `shell` feature, which its gateway answers itself; an older one gets
`409 shell_unsupported` and nothing is sent. `GET /api/v1/nodes` adds
`shell_supported` for capability discovery, and `shell_login` when a Terminal there can start
an agent's own sign-in (`login`, below).

| Route | Response |
|---|---|
| `GET /api/v1/nodes/:node/shells` | `{node, status, shells, limit, now}`, answered even when no Terminal can be opened. `status` is `ready`, `disabled` (the Leader's config sets `shells: false`), `unsupported` (not Linux), `tmux_missing` (no tmux 3.4 or newer) or `host_stopped` (its `boss-terminal` host is not running). Each Terminal is `{shell_id, created_at, activity_at, attached, command, cwd}`: `command` is what runs in it now, a script by its own name, and `cwd` where, as the Leader reads them, and `attached` counts the clients showing it. |
| `POST /api/v1/nodes/:node/shells` | Body `{cwd?, cols?, rows?, login?}`: a starting folder (absolute or `~/…`; the Leader account's home without one) and a size, 120×32 without one. `login`, `claude` or `codex`, types that agent's own sign-in into the new Terminal, as the Boss would ([ADR-0050](./adr/0050-a-leaders-agents-are-kept-from-hq-as-orca-keeps-them.md)); a Leader without the `shell.login` feature is `409 login_unsupported`. `201 {node, shell, created: true, status, shells, limit}`; with the same `Idempotency-Key` as a request that already opened one, `200` and `created: false` for that Terminal, so a retry opens nothing twice. Refusals: `409 shell_unavailable` with `status`, `409 shell_limit` (16 per Leader), `422 directory_unavailable`, `500 shell_failed`. |
| `DELETE /api/v1/nodes/:node/shells/:shell_id` | Ends the Terminal and everything running in it, as closing a terminal window does, and returns `204`. Its page connections close with **4410**. `404 unknown_shell` when there is none. |

The Leader link carries `shells.query`, `shell.open` and `shell.close`, each answered by
one `shells.result` with the Leader's Terminals as they now are, and for one page
connection `shell.attach`, `shell.input`, `shell.resize`, `shell.ack` and
`shell.detach`, answered by `shell.attached`, `shell.output` and `shell.detached`.
Bytes travel base64-encoded on it. None of these is queued for an absent Leader,
replayed on a reconnect, journaled, or put in the feed.

### `WS /api/v1/shell`

One connection shows one Terminal. Open it with the same Origin rule as the stream,
and authenticate in the first frame, within 5 s:

```json
{ "t": "auth", "token": "bau_…", "node": "edge", "shell": "<shell_id>",
  "cols": 120, "rows": 32, "history": 5000 }
```

- `cols` (2–500) and `rows` (1–300) are the client's size. `history` (0–5000,
  5000 without one) is how many lines of the Terminal's scrollback to send first.
- HQ answers `{"t": "attached", "shell": "<shell_id>"}` once the Leader has
  attached it, then sends what the Terminal prints as **binary** frames: first its
  scrollback, then the screen as the terminal host draws it for this client, for an
  xterm-compatible terminal emulator to show.
- The client sends what is typed as **binary** frames of raw bytes, of any size up
  to 64 KiB each, and two text frames:
  - `{"t": "resize", "cols": 120, "rows": 32}` when its size changes. The Terminal
    takes the size of whichever client typed into it last.
  - `{"t": "ack", "bytes": 123456}`: the total output bytes it has drawn so far.
    A client more than about 1 MiB behind is paused until it catches up, and then
    drawn afresh; one more than 4 MiB behind HQ is dropped and should reconnect.
- Bytes typed before `attached` are dropped.

| Code | Meaning | Client should |
|---|---|---|
| 1000 | Detached at the Leader's request | Reconnect if still wanted |
| 1001 | HQ is shutting down | Reconnect with backoff |
| 1011 | The Leader could not attach the Terminal | Retry later |
| 4400 | The first frame was malformed: a bad Terminal id or size | Stop |
| 4401 | Unauthorised, or the sign-in ended | Stop, and sign in again |
| 4403 | The Admin has no Leaders | Stop |
| 4404 | No such Leader of yours, whether nobody's or another User's | Stop |
| 4409 | The Leader cannot show Terminals: `update` (an older build), or a `status` above | Stop, and say why |
| 4410 | The Terminal ended: `ended` (it exited), `closed`, `missing` or `host_stopped` | Stop, and refresh the list |
| 4429 | Too many Terminal connections, for you or on the Leader | Close some, then retry |
| 4503 | The Leader went away, or its gateway is stopping | Reconnect with backoff |
| 4504 | The Leader did not attach the Terminal in time | Reconnect with backoff |

## Service logs

What the services themselves logged, as opposed to what interns did: the Leader's
gateway (`node`), its Desk (`runtime`) and HQ (`hub`). Each
keeps two tiers on its own disk, `info` (`info`, `warn`, `error`) and `debug`,
bounded and rotated separately; the debug tier is recorded whatever level the
service was started at. `SETUP.md` describes the files and `boss service-logs`,
which calls these routes.

| Route | Who | Reads |
|---|---|---|
| `GET /api/v1/nodes/:node/logs` | The User who owns `:node` | That Leader's `node` and `runtime` logs, asked over the Leader link |
| `GET /api/v1/hub/logs` | The Admin | HQ's own `hub` log |

Both take the same query parameters, all optional:

| Parameter | Default | Meaning |
|---|---|---|
| `level` | `info` | The least severe level wanted: `debug`, `info`, `warn` or `error`. `debug` reads both tiers. |
| `limit` | `200` | The newest this many matching entries, 1 to 1000. |
| `source` | every service | Comma-separated service names, such as `runtime` or `node,runtime`. |
| `since`, `until` | none | Milliseconds since the epoch, in the logging machine's clock: at or after `since`, before `until`. |
| `contains` | none | Keeps entries whose message or fields contain this text, ignoring case. At most 200 characters. |

```json
{
  "node": "laptop",
  "entries": [
    { "ts": 1790000000000, "level": "warn", "source": "node", "msg": "lost the Hub; reconnecting",
      "fields": { "component": "hub-client", "code": 1006 } }
  ],
  "truncated": false,
  "sources": ["node", "runtime"],
  "now": 1790000000500
}
```

`entries` are oldest first. `truncated` is true when older entries matched and
did not fit `limit`, or the answer's 1 MiB bound; page backwards by repeating the
request with `until` set to the oldest `ts` received (entries stamped in that
same millisecond are then skipped). `sources` lists every
service with a log on that machine, whether or not `source` named it. HQ's
answer has no `node`. `fields` are whatever the log line carried; string fields
are cut at 4000 characters, and the badges and sign-in tokens HQ issues are redacted when written.

The Leader's gateway answers from files, so a Desk that is stopped or
restarting does not prevent reading its log. The `logs.query` Leader feature is
required: an older Leader is sent nothing and answers `409 logs_unsupported`. An
offline Leader answers `503 node_offline`, one that does not reply in 8 s
`504 node_timeout`, and a parameter that is not valid `400 bad_request`. Answers
are ephemeral: never feed events, stored history or offline replay. Ownership is
checked again after the Leader replies. Every read is itself logged at `debug` by
HQ.

## Durable execution and recovery

Leaders advertising `durable.execution` retain accepted commands and queued prompts
across gateway, Desk and host restarts. Restarting HQ or a Leader's gateway
keeps the Desk and native processes running. Ordinary offline
submissions still return 503 and are not accepted for later execution.

Send an `Idempotency-Key` header on conversation creation, prompts and plan
responses. Use the same key for a retry with the same payload. A reused key with
a different payload returns 409 `idempotency_conflict`. Updated browser clients
retain uncertain submission keys across a network failure. On a durable Leader, a
prompt's 200 `turn_id` identifies its accepted logical instruction even while queued; it
does not promise native execution has started. A 201 identifies the created
conversation. A 202 means the command is retained while its outcome is pending.
Cached receipts also confirm retries without dispatching another native turn.

Intern summaries optionally include `recovery: {recovery_id, turn_id, status,
reason, attempts}`. Status is `recovering`, `needs_confirmation` or `blocked`;
null means no recovery is pending. `session.recovery` carries the current intern
snapshot. Clients should show this status ahead of a historical instruction's failure.
History includes `kind: "recovery"` entries with status and reason, retaining the
original logical instruction ID across native execution attempts.

`POST /api/v1/nodes/:node/sessions/:sid/recovery` accepts
`{"recovery_id":"<current-id>","action":"continue"}` or `action: "cancel"`.
It requires `session.recovery`, an online Leader, normal ownership and the current
non-running recovery ID. It returns 202 after submission; a missing/changed
recovery is 409 `recovery_conflict`. Continue explicitly permits continuation
when a previous delivery or write outcome was uncertain; it does not broaden
native permissions. Cancel removes the unfinished queue without reviving it.
Missing native history never silently creates a new conversation.
Reason `start_failed` means the agent did not start, so it never took the message:
Continue starts it again with the message unchanged.
For reason `native_turn_interrupted`, only Cancel is allowed. The interrupted
autonomous trigger cannot safely be replayed as a user prompt. Review the saved
conversation before sending new input. A verified foreground completion is
recovered independently of any background resources it left running.

Leader reports optionally include `execution` with its build, persistent source
identity, pinned-release flag and update-pending flag. Leader features come from the
connected Desk, less any that the gateway's own build does not know. A
gateway's newer build therefore cannot advertise unsupported execution features,
and a Desk's newer build cannot advertise one whose commands its gateway would
drop: HQ answers that the Leader needs updating instead of waiting on it. The
gateway logs a warning naming the features it left out. `runtime.pinned`
identifies an independently retained release, allowing gateway updates while
managed tasks continue.

Leader transport envelopes optionally carry durable `delivery: {source,seq}`.
A durable hello supplies `execution_source`; welcome supplies `execution_ack`.
HQ persists an event and its receipt before `execution.ack`. Inventory
snapshots carry `snapshot_cursor`, preventing older replay from replacing newer
state. The gateway sends inventory before starting the ordered replay, and
HQ installs its watermark synchronously. A small delivery window waits for
receipts before sending more events. A historical feed frame remains visible in Activity but does not recreate
old IM cards or change the current conversation. These optional extensions are
capability-gated; old Leaders keep their existing behavior.

### Persistent terminal input control

Leaders advertising `session.input` may return `execution: "persistent"` and
`input_control` in an intern summary or `session.controls` event. The input state
contains `owner` (`terminal` or `remote`), a monotonic `generation`, `pending`
and `attention` booleans. Origin continues to describe the creation entry point.
`controls.prompt` says whether remote ordinary messages are currently accepted.

`POST /api/v1/nodes/:node/sessions/:sid/input` takes
`{"owner":"remote","generation":3}`. It requires ownership of the online Leader
and its advertised capability. The Leader compares the generation, fences existing
writers and checks its native input before granting control. A confirmed transfer
returns 200 with `input_control`; a pending response returns 202. A stale or
unavailable transfer returns 409 with a translated error. Malformed requests
return 400. Reconnect with the Leader's `boss attach` command to regain local
keyboard control. This endpoint exposes no raw terminal-byte stream.

The corresponding Control command is `session.input`, with `session_id`, `owner`,
`generation` and `request_id`. Its reply is a `session.controls` event carrying
that same request ID, or a correlated notice. Remote prompts continue using the
existing prompt endpoint and idempotency mechanism; an input transfer starts no
instruction. Older Leaders are never sent this command.


## Conversation settings

`GET /api/v1/nodes/:node/sessions/:sid/settings` reads one conversation
Boss Agent manages and the model/effort options its Leader's agent offers. `session.settings` is
required. The response is `{ session, revision, active_turn_id, queued,
operation, modes, options }`. `options` may be null when discovery fails; explicit
custom model IDs still work. `operation` is null or has `command_id`, `phase`
(`validating`, `interrupting`, `stopping`, `saved`, `failed`) and an optional catalog error key.
The history response also advertises `session_settings`.

`POST` at the same path accepts `{ expected_revision, changes,
interrupt_turn_id?, operation_id? }`. An optional client-generated `operation_id`
(1–128 ASCII letters, digits, underscores or hyphens) is echoed in
`operation.operation_id`, so a client can confirm its change even if the HTTP
response is lost. Query `GET .../settings?operation_id=<id>` for that request’s
receipt alongside the current settings, even if another change has since
succeeded; a null operation means no recorded outcome yet. Retries must retain
the original body and Idempotency-Key. The nonempty `changes` object accepts explicit nonempty
strings for `model`, `reasoning_effort`, `work_mode`, and `mode`; other fields and
null values are refused. Omitted choices retain their values. Use native mode IDs
returned by GET. Codex work mode and permissions are independent; Claude uses its
single native mode. A newly selected known model clears an incompatible inherited
effort to that model's default; an explicitly incompatible effort is rejected.

An active instruction requires its exact `interrupt_turn_id`. Queued messages block the
operation; its settings revision prevents stale updates. Settings are committed
only after the old process is stopped. The request never submits a prompt.
Continue manually through the existing `/prompt` route. Resume must retain the
same native conversation; a missing transcript must not create a new one.

Responses: 200 returns the saved/current settings snapshot, 202 returns
`{ status: "pending", command_id }`, 409 reports version/busy/queue conflicts,
and 422 reports invalid native choices or stop failures. Malformed requests are
400; unsupported Leaders are 409. Use `Idempotency-Key` for retries and GET or the
stream's `session.settings.updated` event to confirm a pending outcome. Repeating
an accepted request never interrupts a later instruction. Queries are
`session.settings.query/result` on the Control Protocol; writes are
`session.settings.update/updated`. The existing identity and Leader ownership checks
apply to both API and channel requests.
