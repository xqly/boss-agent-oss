---
status: accepted
---

# A Repository groups Projects across Nodes; the Hub keeps each Node's last report

The Operator works on the same code from more than one machine, and wanted to see it
that way: one piece of work, with the Sessions on each Node under it, and each machine's
own health beside it. Until now a Project was one row in one Node's configuration, a
name and a directory. "The same name on two Nodes is two Projects," and nothing told the
Hub that two of them were the same work. The Hub also kept nothing about a Node except
whether it was connected, so a Node that went offline took its version, its Projects
and everything else it had said with it.

## Decision

**A Project stays tied to one Node.** It is what a Session is launched into: a Node, a
directory and the agent defaults. That does not change, and neither does any name in
the code or on the wire.

**A Repository is what makes two Projects the same work.** A Repository is the git
remote of a Project's directory, normalised so that every way of cloning it agrees:
`git@github.com:acme/boss-agent.git`, `https://github.com/acme/boss-agent` and
`ssh://git@github.com:22/acme/boss-agent` are all `github.com/acme/boss-agent`. The Hub groups
Projects with the same Repository, from any of the User's Nodes, and counts the Sessions
in that Repository under the group, including terminal Sessions in a checkout nobody
configured as a Project. The Operator chose this over matching Project names, which
would have made a Repository depend on two config files agreeing, and over linking
Projects by hand on the Hub, which would have been one more thing to keep.

How the Daemon reads one (`packages/daemon/src/repository.ts`):

- **From git's own files, not from git.** It walks up from the directory to `.git`,
  follows a `.git` file to a worktree's or a submodule's git directory and a worktree's
  `commondir` to the shared config, and reads the branch from `HEAD`. That is a handful
  of small reads that cannot hang and need no git on the Daemon's PATH.
- **`origin`, or the only remote.** A checkout with several remotes and none of them
  `origin` has no Repository, because picking one would be a guess (ADR-0011).
- **Never a credential.** A remote's user and password are dropped before anything is
  stored or sent. A remote that is a path on the same machine names nothing another Node
  could share, so it gives none.
- **The Operator can say otherwise.** `projects[].repository` names the Repository
  outright, for a fork that should count as its upstream or a directory that is not a
  checkout at all. A URL there is normalised like a detected one; other text is taken
  as written.

**A Session's status is read in one place.** `describeSession()` in the protocol
package derives four things from a Session's summary and the pending Approvals:

- `state`, which is Parked whenever an Approval is pending;
- `detail`, which says why a Settled or exited Session stopped where it did (`failed`,
  `interrupted`, `crashed`, `killed`, `ended`, `vanished`);
- `waiting_on`, the kinds of answer wanted;
- `stale`, which is true while the Node is offline.

The Hub and the Connectors both call it, so they cannot disagree. A crashed task stays
Settled and continuable (ADR-0010). Only an Operator's kill, a terminal's own end, or a
terminal agent that vanished leaves a Session exited. The Hub keeps an exited Session for
a day, so the Operator can see what ended and how, instead of losing it at once.

**The Hub keeps what each Node last said about itself.** A Node now reports its host,
its Daemon, the agents it can run with their versions, and its load, memory and disk,
when asked (`node.query`). The Hub asks on connect and every minute, and keeps the last
report and the last list of Projects in its database. An offline Node still shows what
it last reported, marked as old. Only the owning User sees any of it; the Admin's view
stays a name, whether it is online, and when it was last seen (ADR-0012).

## Considered and rejected

- **Renaming Project to mean the shared work.** Every surface, command and stored row
  says Project for the Node's binding, and a Session launches into exactly that. A new
  word for the new thing costs less than moving the old one.
- **Running `git` to read a remote.** Slower, can hang on a network filesystem, and
  needs git on the service's PATH. The files hold everything needed.
- **Pushing the Node report on a timer.** A Node nobody is looking at would pay for it,
  and a pushed report would need queuing rules on the Hub link. Asking costs one round
  trip, and only a Hub that knows the command asks.

## Costs and constraints, accepted

- **A Repository is what git says now.** A remote changed after a Session was recorded
  leaves that Session under the old one. The Project's own grouping is read afresh each
  time.
- **A fork is its own Repository** until the Operator says otherwise in its config.
- **The Hub's copy of a report can be up to a minute old,** and an offline Node's is as
  old as its last connection. Both say when they were taken.
- **A terminal Session's end is known only for Claude Code.** Its agent process is
  watched by pid and start time. A Codex terminal runs its hooks from a shared
  app-server that outlives the Session, so a Codex Session still ends only when it says
  so ([research §9](../research/claude-code-control-surfaces.md#9-a-terminal-sessions-turns-and-its-end-)).
