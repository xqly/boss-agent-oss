---
status: accepted
---

# Explicit plan confirmations across surfaces

> **Amended 2026-11-21 by [ADR-0025](./0025-terminal-sessions-continue-through-one-writer.md).** Generic prompt input to terminal Sessions is now allowed through single-writer paths. Plan responses keep their own explicit actions as described here.

The Operator requested plan confirmation on the Node page and all configured
channels, including Sessions started in native terminals. A completed plan was
previously only actionable inside an open managed conversation.

The Node now owns a versioned plan confirmation independently of Session runtime
state. A completed Codex plan does not fabricate a parked tool request. A Claude
plan-exit permission request retains its original return path and becomes one
plan card. The Node persists the current version and Operator choice; all
surfaces render its events and authoritative Session snapshots.

Readiness requires the agent's explicit completed plan or a plan-exit request
carrying plan text. Planning mode and a completed reply are insufficient: a
foreground Turn can end while background agents are still preparing the plan.
The page likewise never infers readiness from reply history on older Nodes.
Restart recovery uses recorded explicit evidence and retires unresolved managed
reminders saved by the former mode-based inference, preserving native requests,
conversation history and recorded decisions.

Execute and revise are explicit, plan-specific Operator actions. For managed
Sessions the existing submission path resumes the same transcript. Native Codex
uses its already-connected shared server and validates the latest Turn before
submitting with the selected native work mode, current model and effort, and
inherited permissions. Native Claude answers the existing plan-exit request.
Selecting continued planning only acknowledges the reminder and opens feedback;
it neither starts a model Turn nor supplies a fabricated answer.

This narrows the no-terminal-input restriction in ADR-0002 and ADR-0016 for these
explicit plan responses through native connections. It does not introduce
terminal keystrokes, a second transcript writer, generic terminal prompt input,
or automatic plan approval. The Assistant remains unable to answer these choices.
Opening, observing, reconnecting and restarting never execute a plan.

Plan ids bind operations to a version. The Node serializes decisions and rejects
obsolete actions. Unconfirmed delivery stays unconfirmed until native state or a
recorded result establishes what happened. Channels preserve their existing
authentication, formatting, message limits and card-update capabilities.
