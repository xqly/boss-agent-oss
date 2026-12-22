---
status: accepted
---

# Each account runs its Secretary on its own key

Every Secretary on an HQ ran on one DeepSeek key
([ADR-0032](./0032-the-assistant-runs-in-the-hub.md)). The key was a file, `~/.boss/deepseek.key`,
that HQ's owner put on HQ's machine, and every User and the Admin spent it
([ADR-0036](./0036-the-secretary-acts-through-its-accounts-api.md),
[ADR-0037](./0037-the-secretary-drafts-answers-and-modes.md)). The page had nowhere to
see or change it. Nobody could tell what their own Secretary cost. On 2026-12-22 the
Operator asked for each account to manage its own key on a page of its own. The
decisions below are theirs, from one grilling session. Where they made no comment,
the recommendation stood.

## Decision

- **Each account has its own key, and there is no shared one.** An account's Secretary
  runs only on the key that account added. Its turns, confirmed Proposals and
  wake-ups all spend that key. An account without a key has no Secretary. HQ's one
  key is retired: no account falls back on it, so nobody pays for another's
  Secretary without knowing. The Admin's account is an account like any other.
- **The key is set on the page, in Settings.** Settings has a **Secretary** group, in
  the Admin's view as in a User's, with these rows:
  - **Model**: the model the Secretary runs on.
  - **Key**: shown by its first three and last four characters and when it was
    saved, with **Replace** and **Remove**. Remove asks first.
  - **Balance**: the key's balance at DeepSeek.
  - A usage table, and the date of the prices it is costed by.

  A Secretary window without a key says so and offers **Settings**. A turn that
  fails on a refused key, a removed one or an empty balance does the same.
- **A key is write-only.** It goes to HQ in one request and never comes back. No API
  answer, page, log line, Feishu message or model request names more than its ends.
  The routes that take it, `/api/v1/assistant/key`, are out of reach of the
  Secretary's in-process calls, and the Secretary has no tool for it. Asked to
  change it, the Secretary says it cannot. A chat app cannot set one either, since a
  key sent there stays in the chat's history.
- **A key is checked before it is kept.** HQ asks DeepSeek's `GET /user/balance`,
  which costs nothing. A key DeepSeek refuses is not kept. When DeepSeek cannot be
  reached, the old key stays. At an address that is not DeepSeek's, such as a local
  stand-in, nothing is checked.
- **Keys are files, not rows.** Each key is kept as `assistant-keys/<account id>.key`
  beside `hub.db`, mode 0600 in a 0700 folder, as channel secrets are kept.
  - Every `boss hq` command opens `hub.db`, and so does anyone looking into a
    problem, so a key there would be printed along the way.
  - HQ encrypts nothing anywhere else either. A master key would sit in the same
    folder as the keys and add no protection.
  - The Secretary's file reads already refuse `assistant-keys` and `*.key`.
  - The same key may be added to several accounts, unlike a channel's credentials.
- **One move, once.** The first time this build starts, HQ looks at `assistant.keyPath`.
  When HQ has exactly one User, the shared key goes to that User, since they are the
  one who has been using it. The Admin gets nothing. With more Users, or none,
  nobody gets it, because whose key it was is not known. A mark keeps the move from
  happening twice, so a key removed on the page never comes back. The old file is
  left in place and no longer read, so an older build put back still runs on it.
- **Each account picks its model.** The models offered come from DeepSeek's
  `GET /models` for that account's key, again at no cost, read when the key is saved
  and every 24 hours. Only models marked as served by the Anthropic API, the one the
  Secretary uses, are listed. `assistant.model` in `hub.json` becomes the default for
  an account that has picked none. A picked model applies from the next turn, and
  one the key no longer lists falls back to the default. The address stays HQ-wide:
  letting an account point HQ at any address would have HQ send what the Secretary
  reads wherever that account liked.
- **Usage and an estimated cost.** Each model request is recorded under its account
  with its model, tokens, and time. The tokens are kept as the cached input, the
  uncached input, and the output with any thinking in it. A reply cut short counts
  the tokens it had used. HQ reads DeepSeek's price pages, using the Markdown copy
  each offers: the Chinese page for yuan, the English one for dollars. It reads them
  when it starts and every 24 hours, with no separate script or timer to install.
  - Pricing: a request is priced when it is recorded, at its model's price for that
    hour. Peak and off-peak hours come from the page's own note. Public holidays are
    not known, so a holiday that falls on a weekday is priced at peak and estimated
    high.
  - The currency is the one the account's balance is in.
  - If HQ cannot read a page, the last prices stay in use and a warning goes to
    HQ's log.
  - Requests made before HQ had any prices are priced at its first good read. A later
    price change leaves what was spent alone.
  - Settings shows turns, input, cached input, output and the estimated cost for
    today, this month and in all. Days and months are counted in the browser's time
    zone.
  - Counting starts with this build; earlier turns are not counted.
  - Each account sees only its own.
- **The Secretary knows itself.** `read_account secretary` reads the Secretary's own
  model, models, balance and usage, and so does `read_hq secretary` for the Admin's.
  When the Operator's words ask for it, `secretary.model` switches the model at once,
  as the page does in one tap ([ADR-0039](./0039-the-secretary-does-what-the-page-does-at-once.md)).
- **Secrets pasted into a message are masked.** What the Operator sends the Secretary,
  from the page or a chat app, goes through the same masking as what the Secretary
  reads. This happens before it is kept or sent. A key pasted by mistake therefore
  reaches neither `hub.db` nor DeepSeek, and the window shows it masked. HQ's service
  log masks `sk-` keys too, because the Admin reads that log.
- **Feishu follows the account.** For a User whose Secretary can run, their Feishu chat
  is its window, as before. For a User without a key, the chat behaves as it did
  without a Secretary.

## Consequences

- Every account on an HQ with several Users adds its own key after this update, the
  Admin's included. Until it does, its Secretary is off and its chat app starts tasks
  directly again. On an HQ with one User, that User keeps the key they had, and the
  Admin's Secretary waits for a key of its own.
- Setting up a new HQ no longer writes a key to a file. The Operator pastes it into
  Settings, so an installing agent never handles it.
- HQ now reaches `api-docs.deepseek.com` every day for prices, and `api.deepseek.com`
  for each account's models daily and its balance whenever Settings opens. None of
  these costs tokens. Without them, Settings shows no balance and no cost, and the
  Secretary still runs.
- The cost is an estimate. It misses holidays and any discount DeepSeek gives outside
  its price page, and it counts only the Secretary's model requests: no search, OCR or
  speech. The balance is the real figure.
- A price page in a new shape gives no prices until the parser learns it. The old
  prices stay in use, and the dated *Prices* row shows how stale they are.
