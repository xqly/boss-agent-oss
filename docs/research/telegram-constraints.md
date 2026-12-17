# Telegram Bot API — constraints that shape the design

Bot API **10.3** (2026-08-24). Error semantics verified against [tdlib/telegram-bot-api](https://github.com/tdlib/telegram-bot-api) — Telegram's own open-source server, the same code that runs `api.telegram.org` — pinned at `e3e9dd8e`. Note: **the string "409" does not appear anywhere in the public Bot API docs**; the docs only say the two update mechanisms are "mutually exclusive". Everything exact below comes from the source.

---

## 1. One token = one update consumer

```
409  Conflict: terminated by other getUpdates request; make sure that only one bot instance is running
409  Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first
```

**It is last-writer-wins, not first-wins.** This corrects the common folklore. `Client::do_get_updates`:

```cpp
if (timeout != 0 && updates.size() == 0) {
  abort_long_poll(false);          // 409s whoever is already parked
  long_poll_query_ = std::move(query);   // newcomer takes the slot
```

One token → one `Client` actor → exactly one `long_poll_query_` slot. The **arriving** poller evicts the **incumbent**; the newcomer is never rejected. N pollers ping-pong forever, all seeing 409s, nobody holding a stable lease.

### Two silent failure modes, worse than the 409

- **Short polls don't evict.** Eviction only runs on the branch where the caller actually parks (`timeout != 0 && updates.size() == 0`). A `timeout=0` caller is answered inline and never touches the slot. **Two short-pollers coexist indefinitely with zero errors, silently stealing each other's updates.**
- **`offset` is a destructive global ack.** "An update is considered confirmed as soon as getUpdates is called with an offset higher than its update_id." Any process polling at a higher offset permanently deletes those updates for every other process. There is no per-consumer cursor.

### The one degree of freedom

**Sending is not exclusive.** N machines may call `sendMessage` concurrently on one token. Only *receiving* is locked.

### Throttling

`fail_query_conflict` returns at most one immediate 409 per 3 s; every other conflicting query is held open in a `SleepActor` for a full **3.0 s** first. Conflict detection is slow.

---

## 2. Consequences for a fleet

| Approach | Verdict |
|---|---|
| **One token per Node** | ✅ The only correct hub-free design. See [ADR-0003](../adr/0003-one-bot-token-per-node.md). |
| Shared poll lease | ❌ The poller must still route to other machines — that *is* a Hub. And `offset` acks are global, so a losing poll destroys the winner's updates. |
| Webhook fan-out | ❌ One URL per token, plus public HTTPS on 443/80/88/8443 with a valid non-wildcard cert per machine. Strictly worse. |
| Per-machine `allowed_updates` | ❌ Single per-token setting, and a filter rather than a router. |
| MTProto user account | ⚠️ Would work (user accounts genuinely multi-session), but needs a phone number, puts full account credentials on every box, and carries real ban risk. Don't. |

### Provisioning: Managed Bots (Bot API 9.6, 2026-04-03)

A bot can create and manage other bots on its owner's behalf:

- Enable Bot Management Mode in the BotFather Mini App → `getMe` returns `can_manage_bots: true`.
- Send `https://t.me/newbot/{manager_username}/{suggested_username}?name={suggested_name}`, or a `KeyboardButtonRequestManagedBot`. One tap, pre-filled, editable.
- Receive a `managed_bot` update, then call **`getManagedBotToken(user_id)`** → token string. `replaceManagedBotToken` rotates.

⚠️ **Unresolved, and it is the fleet ceiling:** bots-per-account is **20 (40 with Premium)** per community tracking — **not in any official doc** — and **whether managed bots count against it is undocumented**. Measure before relying on this (ROADMAP Phase 0).

---

## 3. Topics work in 1:1 DMs

The finding that makes one-Thread-per-Session cheap:

- **Bot API 9.3** (2025-12-31) — topics in private chats. `message_thread_id` on ~20 send methods; `Message.message_thread_id` and `is_topic_message` on receive.
- **Bot API 9.4** (2026-02-09) — **bots can create topics in private chats.** `createForumTopic`'s description now reads *"...or a private chat with a user."*

Requires only a **BotFather toggle**, versus the supergroup path (create supergroup → enable Topics → add bot → promote to admin with `can_manage_topics` → disable Privacy Mode).

`createForumTopic(chat_id, name, icon_color?, icon_custom_emoji_id?)`; `name` 1–128 chars; `icon_color` must be one of exactly six values.

⚠️ **`closeForumTopic` / `reopenForumTopic` were NOT extended to private chats** — supergroup only. "Archive a finished Session" in a DM means `deleteForumTopic` (which deletes all its messages) or simply leaving it.

⚠️ **All topics in one DM share that chat's 1 msg/sec budget.** An independent argument for per-Node bots.

⚠️ *Inference, not documented:* in a forum supergroup, General-topic messages typically arrive with **no** `message_thread_id`, and in non-forum supergroups with a linked channel the field means the root message id instead. The field is overloaded — verify empirically before depending on it.

**Privacy Mode is on by default.** In a group, a bot sees only `/command@bot`, replies to its own messages, and service messages — not arbitrary operator chatter. Private chats are exempt. Another point for DMs.

---

## 4. Inline keyboards — and the 150-second cliff

`callback_data` is **1–64 bytes** (bytes, not characters). Store an opaque key; keep the payload server-side. If the stored bytes aren't valid UTF-8 the server substitutes the literal string `"INVALID"`.

`CallbackQuery.from` is **required** and is the presser, not the message author. In a group any member can press — check `callback_query.from.id` against the allowlist.

New in 10.3 and useful here: `InlineKeyboardButton.style` accepts `"danger"` / `"success"` / `"primary"`, plus `disabled`.

### Expiry has two halves

**(a) The button never expires.** Verified in source: `add_new_callback_query` queues every press unconditionally and `process_new_callback_query_queue` has no age test — explicitly unlike `add_message_update`, which does compute an age-based TTL. A press two weeks later still fires.

**(b) ⚠️ The resulting update has a hard 150-second TTL.**

```cpp
add_update(UpdateType::CallbackQuery, JsonCallbackQuery(...), 150, ...);
```

Plain messages get **86400**. **If the Daemon is not polling within 150 s of the press, the press is lost forever and silently** — the Operator sees a spinner, then nothing.

**(c) Answering too late** → HTTP 400 `Bad Request: query is too old and response timeout expired or query ID is invalid`. The numeric window is enforced by closed-source backend and appears in no open repo; community consensus is ~10 s (folklore, not spec). **Call `answerCallbackQuery` first, before any real work.**

Then `editMessageText(...)` with `reply_markup` omitted to record the outcome and strip the buttons. **No documented time limit on a bot editing its own messages** (unlike `deleteMessage`, capped at 48 h).

---

## 5. Rate limits

- **1 message/second per chat** — the binding constraint.
- 20 messages/minute in a group.
- ~30 messages/second globally.
- 429 carries `retry_after` in three places: `parameters.retry_after` (use this), the `Retry-After` HTTP header, and the description text — note the description uses a **space**: `"Too Many Requests: retry after 30"`.

Other server-side limits: `getUpdates` `timeout` clamps to **50 s**; re-polling the same offset within 3 s silently forces `timeout=3`, within 0.5 s forces `limit=1`; flood shed is a 3 s sleep then 429 with `retry_after=60`.

### Streaming: use `sendMessageDraft` (9.3), not edit-in-a-loop

Streams a partial message as an ephemeral **30-second preview** with animated diffing; then `sendMessage` the final text to persist. Supports `message_thread_id`. Private chats only. Far cheaper on the rate budget.

**`can_stop: true` puts a Stop button on the draft and delivers a `stopped_message_generation` update** — a native interrupt control, free.

---

## 6. Message size

| Thing | Limit |
|---|---|
| `sendMessage` / `editMessageText` text | **1–4096 chars**, *after* entity parsing |
| Media caption | 1024 |
| `answerCallbackQuery` text | 0–200 |
| Rich Messages (10.1) | **32768** |
| `sendDocument` upload | **50 MB** |
| `getFile` download | 20 MB |

Overflow returns 400 `Bad Request: message is too long` — the API **rejects, it does not truncate**.

⚠️ The limit counts *rendered* length, so HTML/Markdown tags don't count but a naive 4096-byte chunker will split mid-tag and produce a parse error. Chunk on rendered length; never split inside a `<pre>` block. Prefer HTML parse mode over MarkdownV2 — far easier to escape correctly.

For diffs and logs: `sendDocument` with a real filename so clients syntax-highlight the preview. Rich Messages' `InputRichBlockExpandableBlockQuotation` (10.3) gives collapsible blocks for the middle case. **Never paginate a 40 KB diff into ten messages** — it hits the per-chat limit and is unreadable.

---

## 7. Identity

`User.id` — up to 52 significant bits; use int64. **Stable; the only thing to authorise on.**

`User.username` is **optional and freely reassignable**, and a released username can be claimed by someone else. Display only, never authorisation.

`CallbackQuery.from` is always present. `Message.from` is optional in the schema (empty for channel posts / anonymous admins) — in a DM it is always populated, but if you ever move to a supergroup, treat `from == null` as **deny**.

Bootstrap: Operator sends `/start` once, capture `from.id`, persist, refuse everything else. Don't resolve usernames at config time.

---

## 8. Feishu / DingTalk — same constraint, silent failure

| Platform | Multi-consumer? | Delivery | Cap | Error on exceed |
|---|---|---|---|---|
| Telegram | No | — | 1 consumer | **409, loud** |
| Feishu/Lark | No | **random 1 of N** | 50 conns/app | none documented |
| DingTalk | No | **random 1 of N** | none documented | none documented |

**Feishu, from official docs:** 「长连接模式的消息推送为集群模式，不支持广播，即如果同一应用部署了多个客户端（client），那么只有其中随机一个客户端会收到消息。」 — *push is cluster mode, broadcast unsupported; if one app deploys multiple clients, only one randomly chosen client receives the message.* Cap is 50 connections per app, selection is random with equal weights, and 「当前不支持查看应用已建立多少个长连接」 — **you cannot query your own connection count**, so fleet drift is undetectable. Their own FAQ attributes common HTTP 500s and "lost events" reports to multiple online long-connection instances. Long connection is restricted to 企业自建应用 (self-built apps only).

**DingTalk Stream** behaves the same — 「钉钉服务端每次推送消息时候，通过随机策略选取一个Stream通道推送。」 Sourcing is weaker (the official `open-dingtalk` Developerpedia, self-declared as pending internal review); one third-party report claims only *one* connection per ClientID with the old session kicked, which would be worse still.

**Both rule out a hub-free fleet, and both fail silently — strictly worse than Telegram's loud 409.** Neither has a Managed-Bots equivalent: N credentials on Feishu means N self-built apps created by hand in the tenant admin console.
