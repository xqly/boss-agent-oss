---
status: accepted
---

# `/btw` opens a side chat: a fork of the task beside it

On 2026-11-26 the Operator asked again for "btw", taking [T3 Code](https://github.com/pingdotgg/t3code) and [Orca](https://github.com/stablyai/orca) as the model. The request is to ask about a task without adding to its conversation, while the task keeps working.

The first attempt (PR #142, 2026-11-24, closed unmerged) answered each question through the agent's own one-shot side request: Claude Code's `side_question`, Codex's `thread/sample`. Answers went nowhere: no tools, no follow-up conversation, nothing kept. The Operator shelved it once it was clear the result could not match Claude Code's own `/btw`.

T3 Code (PR #26901) and Orca (`native-chat-side-chat-command.ts`) build it differently, and so does Codex's own `/side`:
- A side chat is a **hidden fork of the conversation**, opened beside it with its own composer.
- `/btw <question>` or `/side <question>` starts one, and the question is its first message.
- The original keeps running and never sees it.
- T3 Code's and Codex's add a boundary to the fork, saying the inherited work is not the side chat's to carry on.

## Decision

**A side chat is a Session of its own, forked from its task's conversation by the task's agent.** It is listed only with its task.

- **The fork is the agent's own** ([research §12](../research/claude-code-control-surfaces.md#12-side-chats-forking-a-live-conversation-in-a-pty-21321-), [codex-app-server §11](../research/codex-app-server.md#11-side-chats-threadfork-from-another-process-)):
  - **Claude Code:** `--resume <task> --fork-session --session-id <side chat>` in the side chat's own PTY. If the task may be mid-Turn, Claude's own `CLAUDE_CODE_RESUME_SOURCE_ALIVE` mark is set, so a call the copy has no result for reads "not in this copy". It does not read as interrupted.
  - **Codex:** `thread/fork` in the side chat's own `app-server`, never `attachToSource`.
  - Neither writes to the task's conversation or takes its lock, so the task may be working, parked, at rest or in a terminal.
  - Until the fork has taken a message of its own, each start forks again. After that it resumes its own conversation, as any task does.
- **It knows what the task knew.** The copy is the whole transcript, including a Turn still running, up to the moment it starts. Boss Agent never chooses or summarises what the agent sees (ADR-0011).
- **Its first message carries a boundary,** in English for the agent (ADR-0009). It says:
  - the conversation is a copy, made to ask about it, and the original goes on separately;
  - what came before is reference, not a task to continue;
  - nothing in the workspace should change unless asked here.

  This follows Codex's own side-conversation boundary. The record and the page keep only the Operator's words. Titles are asked for from those words too. A side chat's preview, or a name it shares with its task, never names it.
- **It runs as its task runs:** the same agent, folder, model, effort and Mode, unless the request names others (the page's side chat box offers none yet). Boss Agent picks no safer Mode for it (ADR-0011). Its Approvals and questions are ordinary ones and reach the Operator on every surface.
- **It is never a task of its own.**
  - Task lists, History, the Projects overview, `/status`, the counts and the page's Activity leave it out.
  - Its unread answers wait in its panel, not on the overview.
  - A Node lists it with `side_of`, the task it came from. The page shows it beside that task.
  - Archiving a task archives its side chats. Restoring the task restores the side chats archived with it.
- **The Hub page:**
  - The task's composer turns `/btw <question>` or `/side <question>` into a side chat, and offers both commands ahead of the agent's own.
  - The panel beside the task lists the task's side chats and holds the selected one's conversation, its requests and a composer of its own.
  - On a phone the panel covers the task.
  - **Add to task** puts an answer in the task's composer, to edit and send.
- **Compatibility.** A Node advertises `session.side`. The Hub sends `session.create` with `side_of` only to one that does, and the page offers side chats only there. Elsewhere `/btw` stays the agent's text, as before.

## Rejected

- **The agent's one-shot side request** (PR #142). It has no tools and no follow-ups, and it cannot be continued or reopened.
- **Typing `/btw` into Claude Code's TUI.** Its answer exists only on a screen Boss Agent does not expose (ADR-0019).
- **A digest of the running Turn in the first message, as T3 Code sends.** That is Boss Agent choosing what the agent knows. Both agents' forks already copy the running Turn.
- **A first Turn forced into an approval-required Mode, as T3 Code does.** Boss Agent does not pick Modes (ADR-0011). The boundary asks the agent to change nothing unasked, and the task's Mode is the Operator's choice for this work.
- **`attachToSource` for Codex.** It needs the source's writer lock, so it fails while the task's own server holds the thread.
- **Bring back as a merged context handoff, as T3 Code does.** The answer goes into the composer instead, where the Operator sees and edits it before anything reaches the task.

## Consequences

- **Amends ADR-0025:** a process may read a conversation another process is writing when it forks it. Forking makes no second writer.
- **Cost.** Each side chat's first message sends the task's whole conversation again. Its prefix matches the task's, so a provider's prompt cache can serve it.
- **Claude Code.** A terminal conversation whose transcript lives under another `CLAUDE_CONFIG_DIR` cannot be copied: the side chat fails to start and says so.
- **IM.** A chat Connector shows a side chat's requests, and its replies under the categories the User chose (ADR-0029), as it does any Session's: under the side chat's own Title, not its task's. It does not list side chats in `/status`, and does not start them: `/btw` sent there stays the agent's text.
- **No nesting.** A side chat of a side chat is refused.
