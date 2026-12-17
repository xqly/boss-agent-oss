---
status: accepted
---

# Users own Nodes; an Admin keeps the accounts

[ADR-0008](./0008-hub-is-an-upstream.md) gave the Hub one Operator and one secret, the
Operator token. Whoever held it could see and steer every Node. That fits one
person with a few machines. It does not fit a team sharing one Hub, where each person
brings their own machines and nobody should be able to approve a tool call on someone
else's.

This ADR replaces ADR-0008's single Operator token with accounts. The rest of ADR-0008
stands: the Hub is an upstream, IM stays on Nodes, Node tokens work as before.

## Decision

The Hub has **Users**, and each **Node belongs to exactly one User**.

- **A User is the Operator of their own Nodes.** They see those Nodes' Sessions and
  Approvals, start and steer tasks on them, and answer for them. They add Nodes
  themselves, from the page or the API, and can replace a Node's token or remove it.
  Another User's Node does not exist for them: every route answers `404 unknown_node`,
  exactly as for a name nobody has.
- **The Admin keeps the accounts, and steers nothing.** It creates Users, resets their
  passwords, and disables and enables them. It sees each User's Nodes by name, with
  whether each is online and when it was last seen. It never sees a Session, a prompt
  or an Approval, and it cannot act on any Node. Every Node route refuses the Admin with
  `403 users_only`, and its stream is closed with 4403.
- **Hub updates may be delegated to Users.** The Admin may grant or revoke an
  independent `update` permission for any number of ordinary accounts. Users
  default to no grant; the Admin can always update. A grant permits checking,
  starting and watching the Hub's own update, without exposing its logs or host
  resources, granting account management, or changing Node ownership. Permission
  changes apply to existing sign-ins; an already accepted update continues.
- **Sign-in is a username and a password.** Passwords are hashed with scrypt, salted.
  A sign-in returns a **sign-in token** (`bau_…`) that lasts 30 days and is stored only
  as its SHA-256. It ends early on sign-out, on a password change (every other sign-in
  of that User), on a reset, and when the User is disabled.
- **Guessing is slowed.** Five failures for one username, or twenty from one address,
  within 15 minutes, answer `429` for 15 minutes from the last failure. A wrong
  password, an unknown username and a disabled User all answer the same `401`.
- **Node names are the Hub's.** They are unique across Users, because the Node link,
  push collapse ids and `decided_by` all name a Node without its owner.
- **`decided_by` names the User**: `hub:<username>`, or `hub:<username>@<device id>`
  from a registered phone.
- **A disabled User's Nodes stay connected.** Their Daemons keep working, and any IM
  bot beside the Hub keeps answering. The User cannot sign in, and nothing is pushed
  to their phones, until the Admin enables them again.
- **The first Admin comes from the command line.** `boss hq init` creates `admin` and
  prints its password once. `boss hq add-user`, `reset-password` and `users` do the
  same jobs as the page, for whoever holds the Hub's machine.

There is no migration. A Hub from ADR-0008 had Nodes with no owner. Guessing one would
hand every machine to whoever signs in first, so the upgrade drops the Node and Device
tables, and each User adds their Nodes again. The old `hub-operator.token` opens nothing,
and `boss hq start` says it can be deleted.

## Considered and rejected

- **Keep the Operator token, and add per-User tokens beside it.** Two ways in, one of
  which sees everything, is the problem this ADR exists to remove.
- **Let the Admin steer Nodes too.** Then the Admin's password is the whole fleet's,
  which is the Operator token again under another name. Anyone who needs to steer a
  Node signs in as the User who owns it.
- **Sign in with a token each User keeps in a file.** It works for one technical
  person. It does not work for someone given an account on a shared Hub, who expects a
  username and a password and a way to change it.
- **Sharing a Node between Users.** Not now. A Node has one Operator, as it always has
  (CONTEXT: *Operator*); "who answered" stays a single name.

## Costs and constraints, accepted

- **The Admin is a root password for the accounts.** It can reset a User's password and
  then sign in as them. That is visible — the User's own password stops working, and
  their other sign-ins end — but it is not prevented. The Hub's machine is trusted
  anyway: whoever holds it holds `hub.db`.
- **Passwords can be phished, where the Operator token rarely was typed.** The stream
  still checks `Origin` and authenticates in its first frame, and the page still runs
  under the strict CSP. Sign-ins expire, and a password change ends every other one.
- **The throttle is in memory.** A Hub restart forgets it. That is acceptable at this
  scale; a determined guesser still gets only 5 tries per username per 15 minutes
  per run.
- **Behind a proxy, the address the throttle counts is only right if the proxy is on
  loopback.** The Hub believes `X-Forwarded-For` only from 127.0.0.1 or ::1, and takes
  its last address.
