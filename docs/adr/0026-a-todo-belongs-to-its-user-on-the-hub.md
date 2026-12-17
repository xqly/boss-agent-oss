---
status: accepted
---

# A Todo belongs to its User on the Hub, not to a Node or a Project

> **Amended 2026-11-29 by [ADR-0032](./0032-the-assistant-runs-in-the-hub.md).** A Todo now also holds steps: those of an Assistant card the Operator started, each linked to the Session it started, keyed by the step and the Session's `(node, session_id)` as below. A Todo holds what the Operator wrote or confirmed on the card: its title is the card's summary as they left it, its notes their words. The link is made only by their Start; removing a Node drops its links and keeps the steps. Only the Operator ticks a step or a Todo done.

The Operator keeps a list of what they mean to get done, and that list does not
follow the fleet's shape. One piece of work may need Sessions on two Nodes, in
three Projects, or in none yet. The list has to outlive a Node being removed or a
Project being deleted, and read the same from the phone and from a desktop tab.
Later, each Session is to be attributed to the Todo it serves, so this list is also
where the fleet's work will be gathered.

## Decision

- **A Todo is its User's, kept by the Hub.** It lives in `hub.db`'s `todos` table
  and is owned the way a push Device is: another User's Todo answers
  `404 unknown_todo`, exactly as one nobody has would (ADR-0012), and the Admin,
  who steers no Node, has none. No Node holds, sends or is asked about a Todo, so
  Todos need no Node feature, update or protocol change, and a standalone Node
  without a Hub has none.
- **It holds the Operator's words and nothing else.** A one-line title, notes, and
  whether it is done, with when. Boss Agent writes, reorders and closes none of it on
  its own (ADR-0011): nothing is inferred from a Session, its Title or a prompt.
- **The Client API is how it is reached:** `GET` and `POST /api/v1/todos`,
  `PATCH` and `DELETE /api/v1/todos/:id`. The page gets no private route, so the
  phone apps and the Assistant can be given Todos as the page was. An add that
  carries an `Idempotency-Key` is made once however often it is retried, because
  a phone that lost the answer tries again.
- **Pages learn of a change from the stream, not the feed.** `todo.changed` goes
  live to the owner's streams alone. It is never kept or replayed, is not
  Activity, makes no sound, and reaches no Connector, whose inventory every
  non-event feed frame refreshes. A client reads the list whenever it connects and
  on each such frame.
- **A shared Hub stays bounded.** At most 5000 Todos per User, titles of 200
  characters and notes of 4000.

## Consequences

The page has a Todos view, first under Workspace in the navigation, with the
number still open beside it. Each page or app follows the others within a moment,
and an edit being written survives another device's change. Todos survive Hub
restarts and updates with `hub.db`; schema v11 adds the table to an existing Hub,
and nothing changes on any Node.

Attributing a Session to a Todo is left to its own change, and its shape follows
from this one. The link is the Hub's, keyed by the Todo and by the Session's
`(node, session_id)` as read receipts are, so Nodes stay unaware of Todos and an
older Node works unchanged. Removing a Node drops its Sessions' links, deleting a
Todo drops its own, and neither ends or archives a Session. A Session is
attributed only by something the Operator does, such as starting a task from a
Todo or choosing one for a Session, and never by Boss Agent guessing from its words.
