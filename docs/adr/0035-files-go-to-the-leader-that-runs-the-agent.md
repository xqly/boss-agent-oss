---
status: accepted
---

> **Amended 2027-01-01.** The Boss raised the limit to 25 MiB per file, as much as the
> Leader's file API reads back, so a file that was sent can still be opened and
> downloaded. A Leader from before drops a chunk that names a larger size and answers
> nothing, so one that takes 25 MiB announces `attachments.25mib`. HQ tells the page what
> each Leader takes, and a file over 10 MiB for one not yet updated is refused before a
> byte of it is sent. More than 25 MiB would need HQ to pass a file on as it arrives
> instead of holding it whole, longer than the five minutes Node's HTTP server gives a
> request, and a larger limit in the file API.

> **Amended 2026-12-18.** The new-conversation form and side chats take files too, as a
> task's box does, on a Leader that announces `session.attachments`. Their first message
> carries them through `session.create.attachments`. A Leader starts a first message only
> for words, so HQ sends files that come with none as the new intern's first message once
> the Leader confirms the create; a side chat still starts with a question. A file chosen
> before the form's Leader changes goes to the new Leader again, and `/btw` with a
> question takes the files in the task's box to the side chat.

> **Amended 2026-12-03** by [ADR-0038](./0038-the-secretary-runs-commands-and-hands-on-files.md).
> Files sent to the Secretary on the page are kept on HQ for seven days, until a Proposal
> hands them to the Leader of the intern they are for; a new task's first message can
> carry files too, through `session.create.attachments`.

# Files go to the Leader that runs the agent

On 2026-12-03 the Boss asked whether a task's box takes pictures or files. It took
words only: `prompt.submit` carried `text`, and the IM Connectors dropped every
message that was not text. The Boss chose the first version's scope: HQ's page and
the Android app that shows it, at most 10 MiB per file, each kept 7 days.

Eleven reference projects were read for how they do it (`docs/references.md`).
Every one that supports files stores the bytes on the machine that runs the agent
and gives the agent a path. Pictures go to the model as pictures where the agent
takes them: Claude through the Agent SDK as `image` blocks (T3 Code, Orca, happy,
claudecodeui, Claude-to-IM, cc-connect's stream-json mode), Codex as `localImage`
(Orca, cc-connect, happy) or a data URL (T3 Code). Every other file is named by path
for the agent to open. Paperclip and vibe-kanban give even pictures only as links.
Boss Agent runs Claude as its interactive terminal (ADR-0019), where only Orca
delivers pictures: it pastes each picture's path, waits, pastes the words, then
sends Enter. cc-connect's terminal agent drops pictures, and happy stops the
terminal Claude and switches to the SDK.

Claude Code 2.1.321 was measured ([research note](../research/claude-code-control-surfaces.md),
§16). A pasted line holding only paths to PNG, JPEG, GIF or WebP files is read as
those pictures and shown as `[Image #N]` marks ahead of the words. The hook reports
the words with the marks, and the model gets real `image` blocks plus each picture's
source path. The rest of such a paste is rebuilt without its blank lines, and an
Enter that arrives while Claude reads is very likely lost. Codex
0.166's app-server takes `localImage {path}` ([research note](../research/codex-app-server.md), §12).

## Decision

- **The bytes go to the Leader when the file is chosen.** The page uploads each
  file to HQ, which hands it to the task's Leader in 1 MiB `attachment.put` chunks,
  each answered before the next, checking ownership after every answer. HQ keeps
  nothing; chunks never enter the feed. The Leader writes the file to
  `attachments/<id>/<name>` beside its socket. A name keeps its last segment without
  control characters, and a picture's name ends as its kind.
- **A message names its files by id.** The Leader looks them up, refuses a message
  naming one it no longer has, and keeps their description with the Turn, so a retry
  hands over the same files and history shows them. A message may be files alone.
- **Claude gets pictures as pictures.** The pictures' paths go first, in a paste of
  their own, which Claude reads as the pictures. The words follow in a second paste
  once the box shows a mark for each picture, so Claude keeps them as written; then
  Enter. A picture Claude could not read leaves its path in the box, and once the box
  stands still the words go on a new line after it. Input confirmation compares the
  words without picture marks or picture-path lines, and only their spacing where
  Claude rebuilt them. That also confirms a picture path the Boss typed.
- **Codex gets pictures as `localImage`** after the text item.
- **Every other file is named after the words** as `Attached file: <path>`, in
  English for the agent (ADR-0009), and the agent reads it with its own tools.
- **Kept 7 days from arrival.** The Leader removes older folders at every start and
  at most every 6 hours, and stalled uploads after an hour. The conversation marks a
  file expired after its week.
- **Limits:** 10 files per message, 10 MiB each, any kind. The page refuses larger
  files before sending a byte, and Send waits for every upload.
- **Where it applies.** A task's box, for interns that HQ drives through the
  Leader's own adapters. Interns started in a terminal and continued through it
  (ADR-0025) refuse attachments, since their input is a terminal's. The new-task
  form, side chats and IM messages carry none yet.

## Considered

- **Paths in the words for Claude to read** (Paperclip, vibe-kanban). It works in a
  terminal unchanged, but costs a tool call per picture, and a read outside the
  task's folder can stop on a permission prompt.
- **Keeping files in the task's folder** (cc-connect, vibe-kanban). It adds files to
  the Boss's repository and needs an ignore rule there; Claude reads a pasted path
  outside the folder with default settings.
- **Keeping the bytes on HQ** until the message is sent. A second store with its own
  retention, for nothing the Leader's file API does not already serve.
- **Data URLs for Codex** (T3 Code). They copy every picture into the request and the
  rollout; `localImage` passes the path.
- **The Agent SDK for messages with pictures** (happy). Two writers of one
  conversation, which ADR-0019 rules out.

## Consequences

- Pictures in the conversation are read through the Leader's file API; a picture just
  sent shows the browser's own copy.
- A follow-up's record in `turn.accepted` and `turn.started` carries the files'
  descriptions, so history shows them on any surface that reads it.
- The IM Connectors still drop pictures and files. Taking them in Feishu needs the
  message resource API and batching of the several messages a phone sends for
  several pictures, as cc-connect does.
