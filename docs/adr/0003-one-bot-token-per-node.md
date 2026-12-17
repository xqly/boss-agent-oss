---
status: accepted
---

# One Telegram bot token per Node

> **Amended by [ADR-0015](./0015-hub-owns-messaging-for-bound-nodes.md).** This remains the standalone-Node rule. Hub-bound Nodes share their User's Hub-hosted bot, whose credential has one consumer on the Hub.

A Telegram bot token permits exactly one update consumer, so N Nodes cannot share one bot. Rather than introduce a Hub in the MVP purely to work around this, each Node gets its own bot token and its own DM with the Operator — the mental model becomes "laptop bot", "workstation bot".

## The constraint, precisely

Verified against Telegram's own open-source Bot API server, not just the docs:

- Two concurrent `getUpdates` calls on one token produce `409 Conflict: terminated by other getUpdates request`, and it is **last-writer-wins** — the arriving poller evicts the incumbent, so N pollers ping-pong forever and nobody holds a stable lease.
- Two silent failure modes are worse than the 409: short polls (`timeout=0`) do **not** trigger eviction and simply steal each other's updates with no error at all, and `offset` is a **destructive global ack** — any process polling at a higher offset permanently deletes those updates for every other process.
- Webhooks do not help: `setWebhook` takes a single URL.
- **Sending is not exclusive.** Only receiving is. This asymmetry is the only degree of freedom available.

Feishu and DingTalk are worse: both load-balance events randomly across connected clients instead of broadcasting, so a fleet sharing one credential silently receives a fraction of its own events with no error and, on Feishu, no way to query the connection count. This is why they too are one-connection-per-Node, and why their Connectors ship for a single Node while the fan-out waits for the Hub — [ADR-0006](./0006-feishu-and-dingtalk-on-a-single-node.md) works the case through.

## Consequences

- Provisioning uses **Managed Bots** (Bot API 9.6): the Operator taps a `t.me/newbot/...` link once per Node and the tooling harvests the token via `getManagedBotToken`. One tap per machine rather than N rounds of BotFather.
- **Open risk:** the 20-bots-per-account cap (40 with Premium) is community-reported, not official, and whether managed bots count against it is undocumented. This is the fleet ceiling and must be measured before the design is relied upon.
- Per-Node bots also sidestep Telegram's 1 message/second **per-chat** limit, which all Threads in a single DM would otherwise share.
- A Hub is still required eventually — to let one bot serve a whole fleet. See [ADR-0001](./0001-control-protocol-connector-seam.md), which keeps that migration cheap.
