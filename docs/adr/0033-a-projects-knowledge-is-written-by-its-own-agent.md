---
status: accepted
---

# A Project's knowledge is written once by its own agent, and kept on the Hub

The Assistant routes each step of a card to a Node and a Project (ADR-0032), and it
had little to route by. The fleet's 13 Projects had no descriptions and only two had a
Repository; names such as `projects`, `misc` or `checker` say nothing of what work
belongs in them. The Operator asked for an initialization: when a Project is added, its
basic facts are written to the Hub as a knowledge base.

## Decision

**A Project's own agent writes it, reading only.** Initialize, on the Projects view or
when adding a Project, starts an ordinary task in that Project with a fixed English
prompt (`KNOWLEDGE_PROMPT` in `packages/hub/src/knowledge.ts`). The prompt asks for
seven sections in under 350 words: purpose, stack, layout, build and test, conventions,
what belongs here, and what does not.

The task runs on the Project's default agent, and only in that agent's read-only Mode:
- Claude's `dontAsk`, which refuses whatever would have asked;
- Codex's `read-only`, whose sandbox cannot write.

A Project whose agent has neither on its Node is refused, and is never started in
another Mode. Plan mode is not used: Claude Code there asks for every turn to end with a
plan or a question, which here would be a plan card for nothing to execute.

**The Hub keeps the answer.** When the task's Turn completes, the Hub reads that Turn's
output back from the task's history and stores it. It then marks the task's result read,
since the answer is where the Operator asked for it. A task that fails, is stopped or
ends without an answer marks the entry failed, and says why. After a restart, a running
entry is checked when its Node reconnects.

**One entry per Repository.** Projects on several Nodes with one Repository are one
piece of work (ADR-0014), so they share an entry. A Project with no Repository has its
own, which goes when its Node is removed. Entries are their User's, as Todos are
(ADR-0026).

**The Operator owns the words.** The page shows each Project group's entry and lets the
Operator edit it. An edit wins over an initialization still running. Re-initialize asks
first when the text was edited.

**The Assistant reads it.** `list_projects` carries the start of each entry, and
`read_project_knowledge` the whole.

## Measured

On 2026-11-29 one real run of the prompt took 17 s on this checkout, under Claude Code
in `dontAsk` with a sandboxed config. It made two read-only shell calls and was refused
nothing. It raised no plan and no question. It answered with all seven sections, about
430 words, and cost USD 0.37 on the Operator's default model.

## Consequences

- An initialization is a task like any other. It appears on its Node, its completion is
  sent as its notification category says, and it can be opened, stopped or archived.
  Initializing every Project costs one agent run each.
- `hub.db` v14 adds `project_knowledge`. `knowledge.changed` goes live to the owner's
  streams only, like `todo.changed`.
- What the knowledge says is sent to DeepSeek whenever the Assistant reads it (ADR-0032).
