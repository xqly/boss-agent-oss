---
status: accepted
---

# The Secretary runs one command on a Proposal, and hands files on to interns

ADR-0036 gave the Secretary everything its account reaches through HQ, and kept the
Operator's Terminals private: it may list, open and close them, never type into one or
read what it shows. Two things were left: running a
command on a Leader for a quick check or fix outside any Project ("how full is
that Leader's disk"), and sending the Secretary a screenshot or a log on the page for the
intern who should act on it.

## Decision

**A command runs once, on a Proposal the Boss presses Run on.** `propose_command`
names a Leader, a folder and the exact command line; the card shows them, styled as one
that cannot be undone. Run calls `POST /api/v1/nodes/:node/commands` as the Operator,
which asks the Leader with `exec.run`; the Leader's gateway answers it itself, as it
answers `logs.query` — never the Runtime, never journaled — through the account's login
shell in that folder, with nothing on its input, no terminal, a clean environment
(`TERM=dumb`, no pager, no Boss Agent variables) and a time limit of at most two minutes,
after which the command and everything it started are stopped. It prints into a buffer
that keeps the first 16 KiB and the last 48 KiB, escape codes removed. A run id is the
card's, and a Leader remembers it for ten minutes, so a repeated ask answers the first
run instead of starting a second. HQ keeps the output masked and cut to 16 KiB with the
card; the Secretary reads it on its next turn, which the result starts. A command cut off
by HQ restarting is settled as unknown and never run again. HQ asks only a Leader that
announces `exec`; a Leader's config `commands: false` refuses every run. The Secretary may
not propose a command that names a secret file or folder (`secret-paths.ts`), or one that
starts an agent with nobody asked.

**Terminals stay the Operator's.** A command is not a Terminal: no tmux, no screen, no
shell the Operator types into. ADR-0024 stands as ADR-0036 amended it.

**Files go to the intern a Proposal is for.** On the page, the Secretary's composer takes
files as a task's does (ADR-0035's limits: 10 MiB each, 10 per message). Until a Proposal
says which Leader they are for, HQ keeps them — the one place ADR-0035 said it would not:
under the HQ home's `assistant-files/`, mode 0600, for seven days, at most 200 MB per
User. The Secretary sees each as `[Files: name (id, size, kind)]`, reads a text one with
`read_attachment` (masked like every read; a secret's name is withheld), and sees a
picture by name only, since its model takes no images. A steps card's step or a follow-up
may name files: Start, or Send, hands each to that task's Leader with `attachment.put`
and the first message carries them — a new task's through `session.create.attachments`,
which a Leader announces as `session.attachments`; a follow-up's through ADR-0035's
`prompt.attachments`. A Leader without them is sent neither the files nor the task, and
the step says to update it. A step keeps its files' ids, so a Retry sends them again.
Feishu takes no files for the Secretary yet.

## Consequences

- ADR-0024 is unchanged in substance; ADR-0035 is amended: HQ keeps the Secretary's
  files for seven days, and a new task's first message can carry files.
- Leaders need this build to run a command or to start a task with files; the protocol
  adds `exec.run`, `exec.result` and `session.create.attachments`. An older Leader is
  never sent them.
- `hub.db` v18 adds `assistant_files` and `todo_steps.files`.
- A command's output goes to DeepSeek like every read, masked; the Operator sees the exact
  command before it runs.
- The Leader logs that a command ran and how long it took, never what it printed.

## Considered and rejected

- **Typing the command into a Terminal and reading the screen back.** Screens hold
  whatever else is there, cannot be screened for secrets, and ADR-0024 keeps them on the
  page; the gateway runs the command itself instead.
- **Running read-only commands without a card.** Whether a command only reads cannot be
  told from its words; every run is the Operator's.
- **Uploading a file to every Leader when it is sent.** The Leader is known only when a
  Proposal is started or sent; HQ holds it until then.
