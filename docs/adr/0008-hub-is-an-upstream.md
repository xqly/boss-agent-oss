---
status: accepted
---

# The Hub is an upstream; IM stays on Nodes

> **Amended by [ADR-0015](./0015-hub-owns-messaging-for-bound-nodes.md).** A bound Node now uses only its Hub; the Hub runs the User's IM Connectors. The simultaneous local-IM topology below records the original design.

> **Amended by [ADR-0012](./0012-users-own-nodes.md).** The single Operator token is gone. Users sign in with a username and a password, each owns their own Nodes, and an Admin keeps the accounts. What follows about the Operator token is history; everything else stands.

Until v3 every Node was an island. Each ran its own Daemon with its own bot (ADR-0003), and the Operator had to keep one chat per machine and answer each one separately. CONTEXT.md already named the fix, the **Hub**. ADR-0001 was written so that adding one would change where the upstream lives and nothing in the Daemon, and v3 tests that claim. This ADR records what the Hub turned out to be, and which parts of the earlier picture it changes.

## Decision

The **Hub** is a separate process (`boss hq start`) that Nodes dial out to over one WebSocket each (`/node/v1`). Each Node authenticates with its own **Node token**. The Hub serves a versioned **Client API** (`/api/v1`, REST plus one WebSocket stream) authorised by a single **Operator token**, and a web page built on that API. Android and iOS apps will use the same API later; docs/hub-api.md is their contract.

On a Node, the Hub is **one more upstream**. `splitUpstream` fans the Daemon's single link out to every upstream the config names: the IM Connector, the `HubClient`, or both. Each upstream sees every event, and commands from all of them merge back into the one link. The Daemon is unchanged and does not know the Hub exists. The Control Protocol is also unchanged: the Hub wraps each event in an envelope that names the Node (`{seq, hub_epoch, node, received_at, event}`), and a Node is named in URL paths, never inside a Control message.

`HubClient` is **not a Connector**. CONTEXT defines a Connector as a translator between the Control Protocol and an IM platform. `HubClient` moves the Control Protocol across a network unchanged, which is the "network transport for the same link" that `link.ts` always anticipated.

## Amends ADR-0001

ADR-0001 expected that "in Hub mode the identical Connector runs on the Hub". v3 does not do this: **IM Connectors stay on Nodes**. The Hub runs no IM code, so `scripts/check-seam.sh` now covers `packages/hub` as well.

The core invariant of ADR-0001 still holds: the Daemon speaks only the Control Protocol, and an upstream can be added or moved without touching it. What changed is which upstream moved. A Connector on the Hub would need one IM chat to address N Nodes. That brings routing, Node prefixes in every card, and a single bot token serving the fleet, and each of those is a design of its own. The Hub's own page and API cover the fleet view, which was the need behind them. **IM fan-out on the Hub is deferred**, not rejected. If it arrives, it will be a Connector over the Hub's Client API rather than over one Daemon's link.

ADR-0003 (one bot per Node) is therefore unchanged. A Node can keep its bot and join the Hub too.

## Fan-out: first answer wins

When a Node has both an IM bot and the Hub, the same Approval appears on the phone chat, the web page and, later, the apps. No surface coordinates with the others. They don't need to, because the Daemon already enforces a single decision for each Approval (ADR-0004): the first `approval.decide` settles it, and every upstream then sees `approval.decided` with `decided_by` and retires its card. A later answer is refused with a warning notice.

The Client API reports the outcome to the surface that asked. It returns `200` when this request settled the Approval and `409 already_resolved`, with the winning outcome and `decided_by`, when another surface got there first. `decided_by` is `hub:operator` or `hub:device:<id>`, so the Operator can tell the surfaces apart.

## No commands are queued for an offline Node

A command for a Node that is not connected fails immediately with `503 node_offline`. The Hub never queues one to deliver later. A late "allow" is the dangerous case: it approves something the Operator saw minutes ago, possibly after they had already answered on the Node's own bot or the situation had changed. Refusing it costs one retry after the Node reconnects.

Events flow the other way and are queued, within limits. While the Hub is unreachable the `HubClient` keeps an outbox bounded by count and bytes and drops the oldest events first. Two kinds are handled differently:
- `turn.delta` and `turn.activity` are never queued, since `turn.output` carries the whole text again.
- Notices are never dropped.

If anything was dropped, the next `hello` carries `gap: true`. Nothing depends on the outbox being complete, though: on every connect the Hub re-reads the Node's inventory and **replaces** its picture of that Node. An Approval parked while the link was down therefore appears on the page, and one resolved while it was down disappears.

While a Node is offline the Hub keeps that Node's pending Approvals listed and marks them `stale`. The Daemon still holds them parked (ADR-0004), so they are real. They just cannot be answered until the Node is back.

## Static tokens

*Superseded in part by ADR-0012: the Operator token below is replaced by per-User sign-ins. Node tokens are unchanged, except that each Node now belongs to a User.*

There are two kinds of credential, told apart by prefix, and neither is accepted in the other's place:

- the **Operator token** is generated by `boss hq init` into `~/.boss/hub-operator.token` (mode 0600). The page and the apps use it.
- a **Node token** (`bal_…`) is generated for each Node by `boss hq add-leader <name>`. It is printed once, and only its SHA-256 is stored. The Node's name comes from the token, never from anything the Node says. `remove-leader` revokes the token, and `add-leader --rotate` replaces it. A live connection holding a revoked token is cut off at the next liveness sweep (30 s).

There is no login flow, no expiry and no per-device credential. The Hub has one Operator, just as each Node has always had one (CONTEXT: *Operator*). A registered push Device is only something to notify, and naming one in `X-Boss-Device` changes `decided_by`, not what the request may do. The upgrade path, if Boss Agent ever needs one, is to issue per-device tokens through the same `devices` table.

## Costs and constraints, accepted

- **The Hub is as sensitive as an IM credential, and more.** Anyone holding the Operator token can approve anything on every Node. Tokens live in 0600 files. A non-loopback `listen` without TLS is refused unless the config sets `insecure: true`, which is meant for a TLS-terminating proxy or a private network such as Tailscale. `HubClient` refuses `ws://` to a non-loopback host unless `allowInsecure` is set.
- **The page renders attacker-influenced text.** Tool inputs and agent prose come from whatever the agent read. The page uses `textContent` only and has no inline script or style, and the Hub sends a strict CSP (`default-src 'none'; script-src 'self'; …`). Static files come from a fixed allowlist.
- **The stream authenticates in its first frame, not its URL,** so the token stays out of proxy logs and browser history. It also checks `Origin`: a browser applies no CORS to WebSockets, so a page on another site could otherwise open the stream with a token it had phished.
- **The Hub is one more process to run** (`boss service --hq`). If it is down, Nodes carry on, and any Node that also has an IM bot keeps working through it.
- **Push is a registry and a payload, not a sender.** APNs and FCM tokens are stored and the payload shape is fixed. The payload never carries `tool_input`, because it crosses Apple's or Google's servers. The sender is a no-op until an app exists to receive it.
- **`prompt.submit` is not in the Client API**, per ADR-0005: a task is started with a prompt, not chatted with.
