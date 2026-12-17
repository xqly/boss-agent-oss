---
status: accepted
---

# Terminal Sessions take follow-ups through one verified writer

The Operator asked on 2026-11-21 that the Hub page, and IM `/continue`, continue
every Session started in a terminal except one: a Claude Code run directly in a
terminal that is still running. That one stays unsupported, and the Hub's
Origin field says so.

ADR-0002, ADR-0010 and ADR-0016 kept new messages for a terminal Session in its
terminal. They had two reasons. First, there was no native input channel.
Second, resuming a transcript that a terminal process still writes gives it two
writers and splits it. This decision keeps the second rule absolute. It adds
input only where one writer is guaranteed.

## Decision

**Execution is separate from origin.** `origin` still says where a Session
started (ADR-0018). `SessionSummary.execution` says who runs its next Turn:

- `runtime`: a Runtime adapter.
- `persistent`: the ADR-0023 host.
- `observed`: a native process Boss Agent watches, or reaches through its agent's
  shared server.

A terminal conversation the Runtime takes over keeps `origin: terminal`. Its
ownership is recorded in the Runtime's store and survives restarts. It returns
to the terminal as soon as a native process opens the conversation again.

**Codex goes through its shared server.**

- Why it is safe: since 0.166 a terminal Codex is a client of the shared
  `codex app-server --managed-daemon`. That server is the conversation's only
  writer, and Boss Agent's observer already holds a connection to it.
- How a message is sent: it is journaled before it is written, then sent with
  `turn/start`. The request carries `clientUserMessageId` (the command id) and no
  settings overrides, so the thread keeps its own model, permissions and work
  mode.
- Only at rest: a message is written only while the thread is at rest. The
  latest Turn is read again immediately before the write, because `turn/start`
  on a Turn in progress steers it. While the thread is busy, messages queue.
- After the terminal: closing it does not end the conversation's reach. A
  message loads the thread on the same server with `thread/resume`, and that
  happens only for an explicit message. A thread Boss Agent archived with Kill is
  unarchived first, as a killed task is resumed.
- What Boss Agent does not do: it never starts the server, and it never uses the
  Runtime's private app-server for a terminal thread.
- After a restart: a write begun by a process that has gone is uncertain, and
  waits for the Operator's confirmation. It is never resent.

**Claude goes through the Runtime once nothing else has the conversation open.**

- No native channel: a Claude Code terminal owns its own transcript, and no
  supported channel reaches it while it runs.
- When it can be taken over: once its process has gone, the Runtime resumes it
  with its own adapter, `claude --resume <id>`, as it resumes a Hub task.
- How Boss Agent knows nothing else has it open: it checks Boss Agent's own pid evidence,
  plus Claude Code's own register of open conversations,
  `<config>/sessions/<pid>.json`. That register is internal, so the check is
  pinned to 2.1.321 (research §10). Anything Boss Agent cannot read or verify refuses.
- When the check runs: when advertising, and again immediately before an agent
  starts. The same check guards every Claude cold resume, a Hub task included,
  so a terminal that resumed a Hub task holds it until it exits.
- How the resumed agent runs: it keeps the terminal's last reported permission
  mode, `default` (Manual) and `bypassPermissions` included. This is the
  Operator's choice and an explicit exception to ADR-0022. It also keeps the
  model the terminal's SessionStart reported. A mode or model never reported is
  left to Claude's own default.
- Hosted Claude: a Claude in the ADR-0023 host keeps its host path while it
  runs. One whose host has ended is taken over like any other.

**A second writer stops the Runtime's run.** A hook on the main socket for a
conversation the Runtime took over comes from a terminal that has opened it
again; the Runtime's own Claude reports to a private one. So does a register
entry that names it. When either appears:

- the Runtime's Turn is ended as interrupted, and its process is stopped;
- messages still waiting are held for the Operator;
- the Session is the terminal's again.

The wrapper refuses to start a conversation the Runtime is running.

**The Node says why, and the page says where.** `SessionControls.prompt_reason`
names a lasting reason that a message cannot reach a Session:

- `terminal_live`: a terminal Claude still holds it.
- `native_server`: Codex's shared server is not running.

A passing connection loss carries none. Neither does a hosted terminal whose
keyboard owns the input. The Hub marks the Origin on all three views only when
the Node names a reason, and explains it in the composer. Older Nodes name none,
and keep today's generic note.

## Rejected

- **Writing into the live terminal.** The kernel refuses TIOCSTI
  (`dev.tty.legacy_tiocsti=0`). A reptyr-style takeover needs ptrace of a process
  Boss Agent did not start (`kernel.yama.ptrace_scope=1`). Neither has input fencing.
- **Stop-hook injection** (ADR-0002) and Claude Code's messaging socket. The
  socket is internal and has no public protocol, and its messages are another
  session's, not the Operator's.
- **Resuming a terminal Codex thread in the Runtime's private app-server.** If its
  terminal opened it again, that would give it a second writer.
- **Codex's `turn/steer` and its experimental `thread/queue/*`.** Boss Agent does not
  join a Turn in progress, and the queue's behaviour is unmeasured.
- **Starting the shared Codex server.** It belongs to Codex. A service started
  from Boss Agent's environment could lack the Operator's.

## Consequences

- There are two narrow windows: between the final check and the agent's start,
  and while a terminal resumes a conversation the Runtime is mid-Turn on. Boss Agent
  detects and contains a second writer, but cannot prevent one. Claude Code
  itself lets two processes resume one id (research §10).
- The steer race on Codex is narrowed by the check before each write, not
  removed.
- The register's format is an internal dependency, like the transcript format
  in ADR-0019. A change in it makes takeover refuse rather than guess.
- `--model` loses a `[1m]` context suffix, which SessionStart does not report.
- A reloaded Codex thread takes the server's configuration for anything the
  thread itself does not keep.
- A fork reads a conversation without writing it, so a side chat may copy one that
  another process is writing ([ADR-0027](./0027-btw-opens-a-side-chat-a-fork-of-the-task.md)).
  The copy is a conversation of its own, with one writer: the side chat.
