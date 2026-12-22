# DeepSeek's Anthropic-compatible Messages API, as the Assistant uses it

Measured on 2026-11-29 with a throwaway script that ran the
Assistant's tool loop against a recorded fleet snapshot; tools answered from the snapshot and nothing reached a Node. About 90
requests in all, on both models. Behaviour DeepSeek documents but the spike did not
see is marked as such. ADR-0032 rests on this note.

## The wire

- `POST https://api.deepseek.com/anthropic/v1/messages` with `x-api-key` and
  `anthropic-version: 2023-06-01`, `stream: true`. Models: `deepseek-flash` and
  `deepseek-v4-pro`; any other name answers 400 `invalid_request_error`, naming the
  two.
- The stream is Anthropic's: `message_start`, `content_block_start`, `ping`,
  `content_block_delta` (`thinking_delta`, `signature_delta`, `text_delta`,
  `input_json_delta`), `content_block_stop`, `message_delta`, `message_stop`.
  DeepSeek documents keep-alive comment lines and a bare `data: {"error":…}` frame,
  and no `[DONE]`; none of those appeared in these short requests. The client skips
  comments and fails a turn on an error frame or a stream that ends before
  `message_stop` (`packages/assistant/src/model.ts`).
- **Thinking is on by default** on both models. Every reply starts with a thinking
  block whose signature arrives as one `signature_delta`; a reply can carry an empty
  thinking block that still has one. Resending each assistant message unchanged,
  thinking included, worked across four rounds with no error.
- **Tool calls arrive in parallel**: `deepseek-flash` asked `list_projects` for three
  Nodes in one reply. All results went back in one user message, results first.
- `tool_choice: {type: "none"}` is accepted, with tools still declared.
- `usage` reports `cache_read_input_tokens`, `cache_creation_input_tokens` and
  `output_tokens_details.thinking_tokens`. The prefix cache is automatic: with the
  history only appended to, a turn's later rounds read 1,152, then 1,664, then 3,072
  tokens from cache.

## Speed and cost

| | first token | one turn (3–4 rounds) |
|---|---|---|
| `deepseek-flash` | 0.3–0.7 s | 2–7 s |
| `deepseek-v4-pro` | 0.8–1.2 s | 5–17 s |

A planning turn read about 1,000–1,600 new input tokens, 2,000–9,000 cached, and
wrote 200–1,200, thinking included.

## Planning quality

Ten requirements in the Operator's own style, including messages holding two and
three requirements, an unclear one, an ordered one and a revision:

- `deepseek-flash` met every expectation: the right Node and Project, one card per
  requirement, `plan` for changes and `direct` for read-only checks, a question
  instead of a guess for "update that project's README", only the first step of an
  ordered requirement, and `replaces` to revise a card.
- `deepseek-v4-pro` met them too, with terser prompts, at two to three times the
  latency. It once split "find why price_info stopped, then fix it" into a direct
  read-only check first.
- Two habits the persona now forbids: writing "wait for my approval" into a step's
  prompt, which the plan approach already does, and restating a card's steps in
  the reply.

`deepseek-flash` is the default; `assistant.model` picks the other.

## Running HQ with the full tool set (2026-12-03)

With ADR-0036 the Secretary has 18 tools: the reads above plus `read_leader`,
`read_files`, `read_account` and `read_help`, and `propose_actions`, whose
description carries the whole catalog of changes (29 types). Eleven requests in the
Boss's style ran against `deepseek-flash` with the real persona and tools and a
fake fleet behind the ports, 44 requests in all:

- Right first time, in two or three rounds: a new badge (and it said the card is
  confirmed on the page), a notification category it looked up by name, the errors
  in a Leader's log (no card), every exited task archived on one card, a Leader's
  update, a file read, a Todo ticked by title.
- Asked to add a named folder as a Project, or to make a folder and add it, it first
  went looking for the folder with `read_leader` and `read_files`, ran out of rounds,
  and in the last round, which allows no tools, wrote DeepSeek's own tool-call markup
  (`<｜DSML｜ calls>…`) as text. The persona now says to propose at once when the
  Node and folder are named, since the Node checks the folder when the card runs; the
  host drops that markup from what the Operator reads (`wordsOf`) and says, when a
  turn ends with no words after its last round, that it ran out of steps.
- After the change all four answered in one or two rounds: `project.add` alone,
  `folder.create` then `project.add` on one card, `project.add` first for "make it a
  Project, then run the benchmark" with the benchmark left for after, and a one-line
  report of a confirmed card's result with no further reads.
- It sometimes wrote the tools' words to the Boss (Node, card, and once 请示 for a
  proposal); the persona now forbids them.

With ADR-0037 (drafted answers, Modes, the Admin's tools), three more requests, nine
model requests in all: "reject that Approval, the reason is not to delete yet" became
`list_waiting` then one `propose_answer` with `deny` and the reason; "start a task in
Bypass permissions" became a steps card without a Mode and a line that only the Boss
picks that one; and the Admin's "disable bob" became `list_accounts` then one
`account.disable`. The Admin's persona now carries the page's words too.

With ADR-0038 (commands, files), the last seven requests of the sixty the Operator
allowed: "how much disk is left on that Node" became, after two reads the fake fleet left
empty, one `propose_command` with `df -h` and a 30-second limit; a message carrying a log
became `read_attachment`, then `list_nodes` and `list_projects`, and the request cap ended
the turn before it proposed the step, so handing the file to a step was not seen on the
real model. The token-free tests cover that path.

## The account API and the price page (2026-12-22)

Measured with the Operator's key while deciding
[ADR-0049](../adr/0049-each-account-runs-its-secretary-on-its-own-key.md); neither call
spends a token.

- `GET https://api.deepseek.com/user/balance` with `Authorization: Bearer <key>` answers
  `{"is_available": true, "balance_infos": [{"currency": "CNY", "total_balance": "…",
  "granted_balance": "…", "topped_up_balance": "…"}]}`, the amounts as strings. A key
  DeepSeek does not know answers 401 `authentication_error`, "Authentication Fails, Your
  api key: ****<last four> is invalid": the message names only the key's last four
  characters. HQ checks a key with this before keeping it.
- `GET https://api.deepseek.com/models` lists `deepseek-flash` (DeepSeek-V4.1-Flash,
  text and image) and `deepseek-v4-pro` (text only), each with `context_window`,
  `max_output_tokens`, `effort` levels `low`, `high`, `max` and
  `api_capabilities.anthropic_messages`; HQ offers the ones marked so. Under
  `/anthropic`, `GET /v1/models` is 404.
- `usage` follows Anthropic's meaning: `input_tokens` is the input DeepSeek had not
  cached, `cache_read_input_tokens` what it had, and `output_tokens` includes thinking
  (`output_tokens_details.thinking_tokens`). Billed: cache hits, cache misses and output,
  each per million tokens.
- The price page has a Markdown copy, `…/zh-cn/quick_start/pricing.md` in yuan and
  `…/quick_start/pricing.md` in dollars. Its table writes a merged cell again in each row
  it spans: a row naming the models, then one row per price and time of day
  (`| 价格(2) | 百万tokens输入 / （缓存命中） | 空闲时段 | 0.02元 | 0.15元 |`). Since 2026-12
  every price has a peak and an off-peak rate, off-peak half of peak; note (2) gives the
  peak hours, in Beijing time on the Chinese page (Monday to Friday 9:00–12:00 and
  14:00–18:00) and in UTC on the English one, with Chinese public holidays off-peak all
  day. On 2026-12-22 `deepseek-flash` cost ¥0.04 / ¥2 / ¥8 at peak for a million cached,
  uncached and output tokens, and `deepseek-v4-pro` ¥0.30 / ¥9 / ¥27.
