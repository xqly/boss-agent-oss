---
status: accepted
---

# A task's Properties list the GitHub pull requests it names

The Operator asked on 2026-11-26 for a task's Properties to list every GitHub pull
request that appeared in it, with its state, mostly to check from a phone which of a
task's pull requests have merged. The task's branch cannot say which they are: the
working practice in `AGENTS.md` keeps a task's directory on the primary checkout
while the work happens in `.tmp/<task>/` worktrees, and one task may open several.
The conversation can say. The Hub cannot read it: its history is bounded (2,000
entries, 2 MiB), carries no tool output, and the Hub keeps no copy (ADR-0010). The
page may not reach github.com either: its CSP allows only its own origin.

Measured the same day, over 59 Claude transcripts (162 MB, largest
15.3 MB) and 111 Codex threads:

- The Operator's and the agent's words held about two thirds of the (conversation,
  pull request) pairs that appear anywhere: 47 of 73 in Claude and 75 of 112 in
  Codex, with almost no noise. 42 of those 47 were the session's own pull requests.
- The rest appeared only in tool input or output, and most of it was noise: other
  sessions' rows read from `hub.db`, web search results, whole `gh pr list` dumps.
  That was 19 of 26 in Claude and about 31 of 37 in Codex. No conversation listed
  more than 8 pull requests without them; one `gh pr list` brought a Codex thread
  to 16.
- Claude Code writes a `{"type":"pr-link","sessionId","prNumber","prUrl","prRepository"}`
  row whenever it links a session to a pull request. It does so when a command that
  it or one of its subagents runs looks like `gh` and prints a pull request's link,
  as `gh pr create` does. In every other transcript, these rows named only pull
  requests the session opened; 3 of those were mentioned in the agent's words only by
  number. In the transcript of the session that designed this, they also named 4
  unrelated pull requests, printed by an analysis script whose code mentioned `gh`.
- Pull requests mentioned only by number (`PR #124`, `#83`) without a link made 40
  pairs in 24 transcripts. None was the session's own; most were merges the agent
  noticed in git output.

## Decision

- **A task names a pull request when a full link to it on github.com appears in
  what the Operator or the agent said.** This means the rows its conversation shows
  (`claudeMessage`, `codexMessage`), and in Claude also its `pr-link` rows, which
  the Operator kept knowing they may name a pull request a command only printed. Any
  suffix counts (`/files`, `/commits/…`, `#…`), but `/pull/new/<branch>` does not.
  The following do not count: tool input and output, numbers without a link, issues
  and commits, GitHub Enterprise hosts and GitLab, and a task's side chats. A pull
  request the task opened and one it only mentioned are listed alike, first
  appearance first, at most 50.
- **The Node reads the agent's own record.** It reads the whole file once, in
  chunks of `TRANSCRIPT_READ_BYTES`, then only the lines appended since. This keeps
  ADR-0019's bound per read rather than per file, so a pull request named early in a
  long task stays listed. A line longer than a whole chunk is passed over: no words
  are that long. A last line still being written is read again next time.
- **Title and state come from the Node's own `gh` login.** The Runtime asks one fixed,
  read-only GraphQL query for all of them, with owners, names and numbers as
  variables. This is ADR-0021's rule for its GitHub queries. The Hub holds no GitHub
  token: one token for the Hub would lend its access to every User's tasks.
  - A pull request that does not exist or cannot be seen is `unavailable`.
  - A `gh` that is not installed is `gh_missing`, one that is not logged in (exit
    status 4) is `gh_auth`, and any other failure is `gh_failed`. The links are
    still listed with the error.
- **States are read when a task is opened.** A state read within the last minute is
  reused. While the task stays open, only pull requests it names since are looked
  up; nothing polls. Reopening the task reads the states again.
- **The page shows one GitHub row in Properties.** Each pull request gets a line:
  `owner/repo#N` and its title, linking to github.com, then a state badge. The link
  is rebuilt from the repository and the number, never taken from the text. Beneath
  it, one line says what failed and what to do.
- **Older Nodes show no row.** The Node feature is `session.pull_requests`, and
  `/history` answers `pull_requests: true` when the Node has it.
  - The page asks `GET /api/v1/nodes/:node/sessions/:sid/pull-requests`, with
    `?refresh=1` the first time.
  - The Hub sends `pull_requests.query {session_id, refresh}`.
  - The Node answers `pull_requests.result {pull_requests, error}`.

## Consequences

A Node without `gh`, or whose service user has not run `gh auth login`, lists links
with an error line until it does (`SETUP.md`).

Pull requests a task mentions only by number are not listed. A Codex task that opens
a pull request and never writes its link loses it, since Codex keeps no `pr-link`.
None of the 70 measured did.

`pr-link` is an internal Claude Code format, read knowingly as ADR-0019 reads the
rest. If it goes, the pull requests an agent opened but only mentioned by number drop
out, which was 3 of 50 in Claude. While it stays, a Claude task whose commands look
like `gh` and print other pull requests' links lists those too.

The Hub stores nothing new, and an offline Node's tasks show no row, like their
history.
