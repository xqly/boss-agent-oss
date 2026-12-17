---
status: accepted
---

# The Boss reads an office: HQ, Leaders, Desks and interns

The words the Operator read were the engineering ones: Node, Session, Turn, Hub, Daemon,
Runtime. In Chinese they came out as 节点, 会话, 轮次, and the same thing had two names
(会话 and 任务). Stop and Kill read as 停止 and 终止, one character apart. The Operator
found the vocabulary opaque and asked, on 2026-12-01, for one built on a boss theme, with
levels: a machine is a Leader, a session is an intern. Renaming the Assistant to the
Secretary the same day (ADR-0032, amended) was the first word of it.

## Decision

**Everything a person reads describes an office.** The Operator is the **Boss**; the Hub
is **HQ**; a Node, with its Daemon and gateway, is a **Leader**; the execution Runtime is
the Leader's **Desk**; a Session is an **intern**, one Claude Code or Codex doing one
task; a Turn is an **instruction**; the Secretary's Card is a **Proposal**; a Shell is a
**Terminal**; Project knowledge is a **Project profile**; a Node token is a **Badge**. The
states read standing by (Settled), awaiting your call (Parked) and off duty (exited);
interrupted, killed, ended and vanished read halted, let go, internship over and lost
contact. Stop is **Halt** and Kill is **Let go**. The Secretary is still the Secretary.
CONTEXT.md lists every term with its code name.

**One vocabulary, in all five languages, replaced outright.** There is no switch back to
the old words: two vocabularies would double every message and split the help, the
Secretary and the cards. The Chinese words are the Operator's: 老板, 总部, Leader (kept in
Latin letters, as they wrote it), 工位, 实习生, 指示, 方案, 请示, 等你拍板, 待命, 已离岗,
叫停, 辞退. The other catalogs translate the same meaning.

**Formal workplace words, not jokes.** 请示, 批准, 驳回, 叫停 and 辞退 are what an office says;
memes such as 牛马 or 摸鱼 read well once and then need guessing, and do not translate.

**The page still says "you".** Messages stay labels, states and errors. Only the
Secretary, a persona, calls the Operator Boss, and it uses the words of their language.

**The Help view says who is who**, once: Boss, Secretary, HQ, Leader, Desk, intern. No
other message names a term's old word.

**Only the words a person reads change.** Agent-native words keep their translations:
permission modes, models, MCP, subagents and background tasks are named as the agent
names them, as the Boss meets them in its terminal. Pure technical words (hook,
systemd, tmux) stay. The code, the Control Protocol, the Client API, `hub.db`, the
configuration keys and the IM commands (`/stop`, `/kill`, `/new`…) keep `node`,
`session`, `turn`, `hub` and the rest, as the code kept `assistant` for the Secretary:
renaming them would mean migrations and a new HQ misreading an older Leader, for no
difference anyone sees.

## Consequences

- A message that means the worker says intern; one that means the software (installing,
  signing in, choosing a model) still says agent. Which is which is judged per message.
- IM cards that carry Approvals, questions and plans stay cards; only the Secretary's
  proposal changed its name.
- Older ADRs and research notes keep the words they were written in.
