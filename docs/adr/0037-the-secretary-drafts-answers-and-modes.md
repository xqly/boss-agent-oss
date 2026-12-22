---
status: accepted
---

# The Secretary drafts answers and permission Modes, and the Admin gets one too

> **Amended 2026-12-22 by [ADR-0049](./0049-each-account-runs-its-secretary-on-its-own-key.md).** Each account's Secretary runs on that account's own DeepSeek key, set in Settings; HQ's one key file is read once, to give it to an HQ's only User, and no account spends another's. `assistant.model` is the default for an account that has picked no model of its own.

ADR-0013 kept the Secretary from answering anything: an Approval, a question, a form or
a plan was the Operator's alone, and the Secretary only said what was waiting. ADR-0032
kept it from choosing a permission Mode. ADR-0036 gave it everything its account
reaches, each change on a Proposal, and left both rules standing. Asked on 2026-12-03,
the Operator opened both: the Secretary may draft answers and may put Modes on its
Proposals, with the Operator still pressing every button — except for the two Modes that
run an agent with nobody asked, which stay theirs alone. They also asked for the Admin to
have a Secretary with the Admin's powers.

## Decision

**It drafts answers; the Operator sends them.** `propose_answer` opens a Proposal that
answers one waiting request: an Approval with allow, allow for the rest of the task or
deny with a reason; a question or a form with the chosen labels or typed words, or
decline; a plan with implement, keep planning, or revise with what to change. The
Secretary speaks in those words of its own, and nothing in its packages can decide: the
seam check still refuses the decision words and endpoints there. Only the Operator's
Send turns a draft into a decision, in `packages/hub/src/assistant-answers.ts`, through
the page's own decide or plan route, as the Operator. A draft is checked against the
request when proposed — it waits, the answer fits its kind and what the agent offered,
every question is answered — and again on Send: a request answered elsewhere, or a plan
replaced since, is left alone and the card says so. An answer given elsewhere closes the
drafts still waiting to be sent for it, so no stale Send stays. The Secretary drafts
only what the Operator asked for or what their words already settle, and only within a
turn; it never wakes up to draft one.

**It may put a Mode on a Proposal, never an unattended one.** A step may carry a
permission Mode the agent offers on that Node (a direct step, or a Codex one; a Claude
plan step works in Claude's plan mode), and `task.settings` may change a task's Mode. On
the page the steps editor preselects the proposed Mode, and the Operator may change it,
to any Mode. Claude's `bypassPermissions` and Codex's `full-access`, however written
(`isUnattendedMode`, folded as `resolveMode` folds), are refused when proposed, when a
settings change runs, and for an Approval whose "for the rest of the task" would switch
the task to one. Only the Operator picks those, on the card. A plan's answer carries no
Mode: `plan.respond` has none, on the page either.

**The Admin's Secretary has the Admin's powers.** The Admin's account owns no Leaders
and sees nothing inside any account, and neither does its Secretary: it reads the
accounts and HQ (status, metrics, its own log, its update) and proposes account changes —
create, new password, disable, enable, the update permission — and HQ's update. A
password HQ generates comes back once, to the page that confirmed the card, and is shown
where creating or resetting one shows it. Its window sits beside the accounts on the
Admin's page; the Admin has no stream, so the window is read while it is open. Its turns
spend the same key. A User's Secretary proposes no account change, and the Admin's none
of a User's.

## Consequences

- ADR-0013 is amended: the Secretary still decides nothing, because only the Operator's
  Send answers; it may now draft. ADR-0032 is amended: it may propose Modes but never an
  unattended one, and the Admin has a Secretary.
- The answer card is the `answer` kind ADR-0036's v17 already admitted; no migration.
- The seam check adds `fleet-admin.ts` to the Secretary's packages and refuses the answer
  executor there.
- Feishu shows drafted answers with Send; the Admin has no channel, so its window is the
  page alone.

## Considered and rejected

- **Letting the Secretary answer on its own.** The Operator chose to press every button.
- **Letting it propose Bypass or Full Access with a confirmation.** One tap from a chat
  would start an agent that asks nobody; the Operator kept those two for themselves.
- **Drafting automatically whenever something waits.** That is an unasked wake-up, each
  costing a turn; the Operator chose drafts only when they ask.
- **Giving a User's Secretary the Admin's powers.** A Secretary acts as its account,
  never above it.
