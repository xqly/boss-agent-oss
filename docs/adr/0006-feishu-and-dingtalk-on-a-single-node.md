---
status: accepted
---

# Feishu and DingTalk on a single Node

> **Amended by [ADR-0015](./0015-hub-owns-messaging-for-bound-nodes.md).** The same Connectors now run on a Hub for its Users' fleets; a bound Node opens no local IM connection.

ARCHITECTURE §6 deferred the Feishu and DingTalk Connectors to "post-Hub", and [ADR-0003](./0003-one-bot-token-per-node.md) recorded why: both platforms load-balance events randomly across the clients connected on one credential, so a fleet sharing a single app would silently receive a fraction of its own events. That reasoning is correct and it is also fleet-only. A single Node holds a single connection, and a single connection is not a fraction of anything — it receives every event addressed to the app. The hazard ADR-0003 names for a fleet is the same one it already accepts for Telegram (one update consumer per token), and the MVP is one Node. So both Connectors ship now, against the same seam as Telegram ([ADR-0001](./0001-control-protocol-connector-seam.md)), with the fleet caveat intact and unchanged.

## The constraint, precisely, and why it is fleet-only

- **Feishu / Lark.** The long connection (the WebSocket the bot dials out over `lark.WSClient`) delivers each event to exactly one of the clients currently connected on the app credential, chosen without any affinity. Two Nodes on one app therefore split the stream and each sees roughly half, with no error — and Feishu offers no call to ask how many connections are live, so the split is invisible. One Node, one connection: it sees all of it.
- **DingTalk.** Stream mode behaves the same way — one open Stream connection per credential receives the events; a second connection on the same credential races it for them.

Neither is worse than Telegram's `409` for a single Node; both are worse for a fleet, because Telegram at least *tells* you (`409 Conflict`) when a second consumer appears, whereas these two just quietly divide the traffic. That asymmetry is a reason the Hub must own credential fan-out for all three platforms, not a reason to withhold the single-Node Connectors that people can use today. The Hub work is unchanged by shipping them (ADR-0001).

## Feishu: editable cards over a long connection

Feishu is close to Telegram in shape, which is why it needs no new ideas:

- **Callbacks arrive.** Interactive-card button values come back over the same long connection as a card action, so a tap is a structured callback carrying the button's value — not a second inbound message. The Connector answers it the way the Telegram one answers a `callback_query`.
- **Cards are editable.** A decided Approval is rewritten in place: the buttons come off and the outcome replaces them, exactly as `editMessageText` does on Telegram.
- **Identity is the `open_id`** (`ou_…`), which is per-app and stable. Usernames and mobile numbers are not identities here any more than a Telegram username was (ARCHITECTURE §5).
- **Feishu and Lark are one Connector.** `connector.domain` (`feishu` → open.feishu.cn, `lark` → open.larksuite.com) selects the credential namespace. It is deliberately *not* a second `connector.kind`: making it one would invite a Lark deployment to be misconfigured as Feishu and fail only at the first token fetch.

## DingTalk: no callbacks, no edits, no uploads

DingTalk removes three things the other two Connectors lean on, and each removal forces a specific choice rather than a workaround:

- **No callback a NAT'd Node can receive.** A robot behind NAT has no public URL, and Stream mode delivers messages, not button callbacks. So a button is not a callback at all: it is a `dtmd://dingtalkclient/sendMessage?content=<urlencoded command>` link, and tapping it makes the *client* send an ordinary text message pre-filled with a Boss Agent command (`/approve <id>`, `/pick <id> <q> <choice>`, …). There is therefore **one inbound path** — `onMessage` — and a tap and a typed command are indistinguishable by construction. This is not a downgrade of the button model so much as a merge of it with the text-fallback model Boss Agent already mandates everywhere else (ARCHITECTURE §4.4): here the buttons *are* the fallback commands.
- **No message editing.** An outcome cannot replace a card in place, so it arrives as a follow-up message that names the decision. The card that raised the Approval stays as it was; the verdict is a new line, not an edit.
- **No file upload from a robot.** There is no "send this document to this person" call, so Expand cannot become a `sendDocument` the way it does on Telegram. Output longer than `documentThresholdChars` is cut to a head, with a note saying how much was dropped and where the full text lives. A truncation that says so beats a silent one.
- **Identity is the `senderStaffId`** — the immutable organisation userid, not a nickname.

## Consequences

- **Full parity below the seam.** Both Connectors carry the whole Control Protocol: the approval round-trip, Clarifications (single- and multi-select, with the active question threaded explicitly so a multi-select stays put until "That's all"), the machine-wide task feed, every command, and `diagnose()` for `boss doctor`. Pinned by their own suites — Feishu 31 tests, DingTalk 30 — run under `pnpm test` like the rest.
- **The seam held.** No Feishu or DingTalk vocabulary crossed into the Daemon or the Protocol; `scripts/check-seam.sh` grows `feishu`, `lark`, `larksuite`, `open_id`, `dingtalk`, `dingtalkclient`, `staffid` and `dtmd` and stays green (ADR-0001).
- **Credentials follow ARCHITECTURE §5 unchanged.** The app secret (Feishu) and client secret (DingTalk) live in a mode-`0600` file or in `BOSS_FEISHU_APP_SECRET` / `BOSS_DINGTALK_CLIENT_SECRET`, are never logged and never appear in an error message, and `doctor` warns on a world-readable secret file exactly as it does for a bot token.
- **The Hub is still required for a fleet**, and now for three platforms rather than one. The reason to build it is unchanged; the reason to wait for it before shipping a single-Node Connector has gone.
