---
status: accepted
---

# One catalog per language, keyed notices, and a Daemon that speaks none

> **Amended 2026-10-01.** The accounts screens (ADR-0012) shipped with 72 new messages in English only, and nothing said so. A shipped catalog must now be complete: a new English string lands with its translations in the same change, and the check fails otherwise. A reworded one is retranslated in the same change too, though no check can tell. Words written into the page without a key fail the tests as well. The runtime fallback below stays as a safety net.

Until now Boss Agent spoke only English. The Operator reads its words in four places: the IM bots, the Hub's page, push notifications, and the notices the Daemon sends up the link. The CLI may join them later. Adding a language had to mean writing one file and nothing else, and it had to reach all four places.

## Decision

**`@boss/i18n` holds one JSON catalog per language**, at `packages/i18n/locales/<tag>.json`. English (`en.json`) is the source, and every other catalog is a translation of it. The package finds catalogs by listing the directory. Adding a language means dropping a file in, and removing one means deleting it. No list, import or build step names the languages.

- **Messages.** Keys are dotted paths into nested groups (`bot.button.allowOnce`), and `{name}` is a placeholder. A message whose words change with a number is an object of `Intl.PluralRules` categories. English gives `one` and `other`, and Chinese, Japanese and Korean give `other` alone.
- **Fallback.** A key missing from a translation falls back to English, and a key missing from English shows as itself. That is a safety net at runtime, not a way to ship: every catalog in the repository translates every key.
- **The check.** `pnpm i18n:check` compares every catalog with `en.json`. It fails on a key still in English, and on a catalog that would show something broken: a placeholder that is never filled, a lost `{id}`, a key nothing uses, or a misspelt plural form. The test suite runs the same check, and also fails on words the page writes into its HTML or scripts without a key.
- **Types.** The key type is derived from `en.json`, so a Connector that asks for a key English lacks does not compile. The Daemon and the page are not compiled against it, so a test scans them for keys instead.

**The Daemon speaks no language.** A `notice` gains an optional `key` and `params` beside its English `text`. Each surface translates the key when its catalog has it, and shows `text` otherwise. The Daemon has no language setting, and its package does not depend on `@boss/i18n`. It names keys the way it names tool names, as opaque strings. The 422 `rejected` error of the Client API carries the same `key` and `params`.

**Each surface chooses its own language.**

- A Node's top-level `language` sets its bot.
- `hub.json`'s `language` sets push notifications.
- The Hub's page chooses in this order:
  1. what the Operator picked there;
  2. the browser's languages;
  3. the Hub's `language`;
  4. English.

  A tag with no catalog negotiates to the closest one: `zh-HK` finds `zh-TW` by script, and `ja` finds `ja-JP`. Otherwise it falls back to English.

**The page runs the same translator.** `src/core.ts` imports nothing, so the Hub serves its compiled output as `/i18n.js`. It also serves `/locales/index.json` and `/locales/<tag>.json`, but only for tags found on disk, so no path is built from the request.

## What stays English

- **Words the agent reads.** "Denied from Telegram." and the other deny and decline reasons are read by the model, not the Operator.
- **Commands and machine values.** `/approve <id>`, button payloads, `outcome` and `tool_name` in a push payload, and log lines.
- **`doctor` and the CLI.** They are out of scope for now, but can use the package when they need to.

## Escaping

Most parameters are agent text, and agent text may have been written by whatever the agent read. So `markup(escape)` escapes the message's own words and every parameter. Only a parameter wrapped in `raw()` goes in as it is, and a Connector uses that for bold, code spans and the like, built with its own platform helpers. A translation therefore cannot inject markup, and neither can an agent through one. On the page every string still reaches the DOM through `textContent`.

## Consequences

- **English output is unchanged,** byte for byte. The existing tests pass without edits, and they now read the words from `en.json`.
- **Translators write plain text.** Where escaping would have changed the English, as with Feishu's `open_id` and the `[project]` in the help lines, the Connector uses `t()` rather than `markup()`. A translator's own `*` or `_` in those few lines is not escaped.
- **Emoji and layout live in code, not in catalogs.** A catalog holds words, so a translation cannot drop the ✅ that a card's outcome line relies on.
- **Changing languages reloads the page.** The page writes its words as it renders, so this was simpler than re-rendering everything in place.
