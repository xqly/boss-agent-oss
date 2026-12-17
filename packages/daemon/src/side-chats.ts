/**
 * Side chats (ADR-0027): a Session forked from another Session's conversation, so the
 * Operator can ask about the work without adding to it. The fork is each agent's own,
 * made by its Agent Adapter (`AgentSpawnSpec.forkFrom`); what is here is only what every
 * agent shares.
 */

/**
 * What the agent reads before the Operator's first message in a side chat. Words for
 * the agent, so English (ADR-0009). They say where the conversation came from and that
 * its inherited work is not this conversation's to carry on, as Codex's own side
 * conversations do; the Operator's words follow unchanged.
 */
export const SIDE_CHAT_BOUNDARY = `<side_chat>
This conversation is a copy of another one, made so that the user can ask about it on the side. The original conversation goes on separately, and its task may still be in progress there. Nothing said here reaches it.

Everything before this message is inherited history, for reference only. It is not your current task: do not continue, redo or complete any request, plan, tool call or edit from it. Only the user's messages from here on are instructions for this side chat.

Answer what the user asks. Reading files and running commands that change nothing are fine. Do not modify files, git state, permissions, configuration or anything else in the workspace unless the user explicitly asks for it here, and then keep the change to what they asked, since the original task may be working in the same folder.
</side_chat>

`;

/** The first message of a side chat as its agent receives it. */
export function sideChatPrompt(text: string): string {
  return SIDE_CHAT_BOUNDARY + text;
}

/** Why a side chat cannot be started from a Session; the message is the catalog's English. */
export class SideChatError extends Error {
  readonly params: Record<string, string> = {};
  constructor(readonly key: 'notice.sideChatUnavailable' | 'notice.sideChatNested') {
    super(key === 'notice.sideChatNested'
      ? 'A side chat cannot have side chats of its own.'
      : 'This task has no conversation to ask about yet. Send it a message first.');
    this.name = 'SideChatError';
  }
}
