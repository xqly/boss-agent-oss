---
status: accepted
---

# A User chooses which notifications reach them, by category

Extended by [ADR-0044](./0044-every-message-names-its-category.md) (2026-12-18): every
message now has a category, replies and the Secretary's included, and shows it; Activity
has a switch per category of its own; and a channel's replies and the Secretary's answers
are locked on, like the requests below.

Amended by [ADR-0052](./0052-what-an-intern-says-on-its-way-is-not-its-result.md)
(2026-12-24): the short lines an agent says on its way left `output` for a category of their
own, `progress`, which starts switched off; a Turn's result is told by its completion alone;
and the two groups of Turns are one.

The message channel had become too busy to read. Replaying the Feishu Connector's
rules over the Hub's retained feed for 11 hours on 2026-11-24 gave about 460
messages: 68% were `turn.output` segments, many of them a line of narration between
two tool calls; 18% were completions; 10% were "Preview files" cards; and about a
third of everything came from Turns the agent started itself, such as background
reports and wake-ups. Only about 4% asked anything of the Operator, and every
Approval, plan and Stop of the previous two weeks had been made on the Hub page. Each
of those messages rang the phone. Activity and the channel read the same feed, but
each hard-coded its own rule, and the channel had no switch at all.

## Decision

- **Every message a channel sends unasked belongs to exactly one category.** There
  are fourteen, in four groups:
  - Needs you: approval, question (clarifications and forms), plan, and reminder
    (a request still waiting, or its agent giving up).
  - Turns the Operator started: output, done, failed (failed or stopped), and files
    (the "Preview files" offer after a Turn).
  - Turns the agent started itself (`turn.started{trigger:'native'}`): its output,
    result and file offer, together.
  - Problems and notices: exit, warning (a warn or error `notice`), info, online
    (the Connector's greeting on start), and auto_update (HQ's notice that a Leader
    it updated on its own did not follow it, added 2026-12-10 by
    [ADR-0042](./0042-leaders-follow-hq-updates.md)).

  The list, the classification and the gate live in `@boss/protocol`
  (`notifications.ts`), so the Hub and every Connector apply one rule.
- **The choice is the User's, kept by the Hub.** `hub.db` stores the categories a
  User switched off (`users.notifications_off`, schema v12); nothing stored means
  everything is sent, which is where every User starts and today's behaviour.
  Storing what is off means a category added later is sent until it is switched off.
  The choice covers all of that User's Hub-hosted Connectors and Device push.
  Activity, the page's sound and a task's conversation are not affected. A Node's
  own Connector is given no filter and sends everything.
- **A request that stops an agent cannot be switched off.** Approvals, questions and
  forms, and plans to confirm are always sent: an agent waits on them until it is
  answered or gives up (ADR-0004), and an Operator who is never told cannot answer.
  The API refuses to switch them off, the store never records them as off, and the
  gate lets them through whatever it is given.
- **Switching output off loses no answer.** A suppressed `turn.output` does not count
  as sent, so the completion message carries the Turn's result, as it already did for
  a Turn without output. Measured on the same feed, 89 of 90 results were the Turn's
  last output word for word.
- **Notices are classified by level.** Most notices carry no request id, so whether
  one answers a command typed in this chat cannot be known; a command that failed in
  chat is a warning like any other. A reply a Connector writes to a command in its own
  chat (`/status`, `/projects`, expand, `/files`) belongs to no category and is
  always sent, and so is an edit of something already sent. On DingTalk, whose robot
  cannot edit, the follow-up that stands in for an edit counts as one: with reminders
  off, an agent giving up still gets its plain verdict.
- **A change applies to the next message.** Each Connector is given a filter that
  reads the store for every message, so nothing reconnects. The page has a
  Notifications view (推送) under Management, one switch per category, and the Client
  API has `GET /api/v1/notifications` and `PUT /api/v1/notifications/:category`.
  One category changes at a time, so two devices switching different rows both keep
  theirs.

## Consequences

The channel can be cut to the results of what the Operator asked, the requests that
wait on them and what went wrong. With Agent output and the agent's own Turns
switched off, the same 11 hours give about 100 messages, each completion still
carrying its answer.

A Node older than 2026-11-18 does not mark the Turns it starts itself, so their
messages count as the Operator's. Nodes need no update otherwise: the Connectors of
bound Nodes run on the Hub (ADR-0015).

The rule ADR-0018 gave the channel, that it hears of a Session when it asks for
something, when its agent says something, when a Turn ends and when it crashes, is
now the default. Each User may narrow it.
