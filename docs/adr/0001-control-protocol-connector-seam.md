---
status: accepted
---

# The Daemon speaks a Control Protocol, never an IM protocol

The MVP ships without a Hub, but a Hub becomes mandatory at final release — so the boundary between "what the Daemon knows" and "what talks to Telegram" is the most expensive thing in this codebase to get wrong. We therefore define an IM-agnostic **Control Protocol** (Sessions, Turns, Approvals, Clarifications) that the Daemon speaks upstream, and a separate **Connector** that translates it to one specific IM platform. In direct mode the Connector runs in-process on the Node; in Hub mode the identical Connector runs on the Hub. The Daemon is byte-identical in both.

## Consequences

- **Invariant, enforced in review: `grep -ri telegram packages/daemon/src` returns zero hits, forever.** All rendering — markdown flavour, button layout, message chunking, topic management, rate-limit backoff — belongs to the Connector.
- Every Control Protocol message carries a `session_id` from day one, even though the MVP runs one active Session per Node. This is what makes "one Thread per Session" a later Connector change rather than a protocol change.
- The Hub migration becomes a deployment change instead of a rewrite.

## Considered options

- **Pluggable Channels** (Daemon holds `TelegramChannel`, later `HubChannel`) was rejected: the interface is inherently IM-shaped, so IM vocabulary leaks into the Daemon and the Hub migration reopens every call site.
- **Embed Telegram now, refactor later** was rejected for the same reason, more so.
