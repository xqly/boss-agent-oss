# Native skills in the Hub composer

The Hub asks its selected Node for workflows available to the actual agent and
working directory. It does not scan the Hub's filesystem or maintain a skill
catalog of its own. One selected skill has an opaque native identity and travels
beside the visible prompt through the existing command journal.

Claude Code's [control API](https://code.claude.com/docs/en/agent-sdk/typescript)
exposes `initialize.commands`, the callable command surface including local UI
commands, and `reload_skills.skills`, which lists only the skills the model may
invoke. A skill whose author set `disable-model-invocation: true` is therefore
missing from the reload, although the Operator can still run it: measured with
real 2.1.321 on 2026-11-24, `/grill-me` was a command but not a reloaded skill,
and the picker left it out. The internal `get_skills_dialog` request returns the
rows of the terminal's `/skills` menu. Its `advertised` field marks each skill
offered as a slash command, and such a skill reports
`state: user-invocable-only` with `locked_by: author`. A command named by the
reload or by an advertised menu row is a skill. This covers user, project,
plugin and bundled workflows and leaves out hidden skills and local UI
commands, since neither list names those. A CLI that refuses the menu request
keeps the reload list alone. The Claude smoke suite checks all three kinds
against the real binary. The existing metadata helper disables hooks, MCP
startup and session persistence, and sends no prompt. Older binaries without
this metadata fail discovery visibly. Native skill names, precedence and
aliases remain the agent's responsibility.

Claude's [skill invocation](https://code.claude.com/docs/en/skills) uses a slash
token at the start of user input. The PTY and persistent terminal allow that
input only with a Node-validated skill reference; arbitrary slash commands and
control bytes remain unsupported. The original text must still be confirmed by
the native input hook. A live plan approval remains feedback on a running Turn:
its feedback explicitly names the selected workflow. A completed plan uses the
ordinary prompt delivery path.

Codex's [app-server](https://learn.chatgpt.com/docs/app-server) provides
`skills/list` scoped by `cwds`, with enabled status and instruction paths.
Discovery creates no thread. Sending uses the native dollar-prefixed token and
an additional `skill` input item with the exact name and path, so two skills
with the same name retain distinct identities.

Automated fixtures verify protocol discovery, selection, text/path delivery,
input confirmation, queue persistence and recovery without inference. Real
binary execution and phone interaction are tracked in the branch's verification
checklist; fixture success is not evidence that those manual checks passed.
