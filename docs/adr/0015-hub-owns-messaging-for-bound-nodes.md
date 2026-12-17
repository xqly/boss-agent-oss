---
status: accepted
---

# The Hub owns messaging for bound Nodes

## Decision

A standalone Node runs its own IM Connector. A Node with a `hub` binding uses only
its Hub link; its local Connector settings are inactive, including when the Hub
cannot be reached. IM credentials live on the Hub in this mode. This replaces
ADR-0008's simultaneous local-bot and Hub topology and completes the fleet routing
deferred by ADR-0003 and ADR-0006.

`hub.json` has a `connectors` array. Each entry names an enabled ordinary User and
one Connector kind, followed by that platform's existing settings. The CLI
composer instantiates the same Connector classes on either host. The Hub package
keeps its platform-independent seam; it adds `HubControlLink`, which presents one
User's fleet as a Control Protocol link over the existing registry, state and
event feed. Agent processes, hooks and the authoritative Approval record remain
on their Nodes.

## Routing and ownership

The bot lists Projects as `node/project`, including when a User has only one
Node. A task must target that qualified Project. Session and Approval ids on the
bot are `local-id~node`. They remain stable across reconnects and Hub restarts,
keep the Session's short display id, and fit the platforms' compact controls.
The Node link and Client API continue to use their existing local ids.

Every event is filtered by the User stamped on the feed and by the Node's current
owner. Every command checks that User is still enabled and the Node is still
theirs. The registry rechecks enrolment before sending a command or accepting an
event. Removing and re-enrolling a Node under another User does not transfer its
old picture or live connection. The Admin gets no messaging access.

A User may have one Connector per kind. Separate entries need separate bot/app
credentials, even across Users. The composer compares credential fingerprints
before starting conflicting Connectors and refuses duplicate consumers. Persistent
Connector state is namespaced by User id and kind in `hub.db`; credentials still
come from private files.

Users can manage these same entries on the Hub's Message channels page. The
composer supplies an opaque form and lifecycle port; the Hub package and its page
still learn no platform vocabulary. Credentials are write-only, saved to generated
private files, and never returned by the account API. A saved change reconnects
only that User's selected Connector. Disabled entries retain their settings,
and an invalid or failed Connector leaves the Hub and other Connectors available.
Changing bot/app identity or removing an entry clears its recipient/card state,
so a new bot cannot inherit the previous one's audience or controls.

## Recovery

On a Node reconnect, the Hub replaces its picture from inventory, then gives the
Connector a fleet snapshot. Snapshots populate Session labels without announcing
old tasks, preserve cards and partial answers that are still pending, recover
missing pending cards, and retire requests no longer present. After a Hub restart
the Connector retires its persisted old controls and renders the requests still
pending on their Nodes. This creates no agent Turn and makes no decision.

Commands for an offline Node are refused immediately and never queued. A bound
Node keeps the existing bounded event outbox while the Hub is away; it never
starts an IM connection as a fallback. Its terminal remains usable. Starting a
second consumer as a fallback would compete for the same platform events and
could duplicate notifications.

`/status` includes the User's Nodes and their last reports, marking offline
Sessions stale. `/projects` queries the connected Nodes; an unresponsive one is
reported without hiding responsive Nodes' Projects. A choice of agent or Mode is
passed to the selected Node, whose existing validation remains authoritative.

## Migration

Copy the bot settings and pinned identity to the User's Hub entry and save its
credential privately on the Hub. Safely restart the bound Nodes to release their
local IM connections before starting that credential on the Hub. Node database
state is not copied automatically; send `/start` to establish the Hub bot's chat.
Removing a Node's `hub` binding restores its local Connector on the next start.
SETUP.md describes the procedure and the real-phone checks are made by hand.
