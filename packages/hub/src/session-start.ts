import { command, newRequestId } from '@boss/protocol';
import type { PromptOptions, SessionOptions, SkillSelection } from '@boss/protocol';
import type { NodeRegistry } from './registry.js';

/**
 * Starting a task and sending one a message, as the Client API's routes do and as the
 * Operator's Start on an Assistant card does: the same command, the same wait for the
 * Node's answer, so both read the Node's refusals alike.
 *
 * A Node that is not connected throws NodeOfflineError from `registry.send`; nothing is
 * queued for it.
 */

export type Refusal = { text: string; key?: string | undefined; params?: Record<string, string | number> | undefined };

export type StartOutcome =
  | { status: 'started'; session_id: string }
  | { status: 'pending'; session_id: string }
  | ({ status: 'rejected'; session_id: string } & Refusal);

export interface StartRequest {
  node: string;
  project: string | null;
  cwd?: string;
  prompt: string | null;
  skill?: SkillSelection;
  agent: string | null;
  mode: string | null;
  overrides: SessionOptions;
  commandId: string;
  sessionId: string;
  /** Files already stored on the Node, by id, for the first message (ADR-0038). Needs `session.attachments`. */
  attachments?: string[];
}

export async function startSession(registry: NodeRegistry, waitMs: number, request: StartRequest): Promise<StartOutcome> {
  const { node, commandId, sessionId, skill } = request;
  // The Daemon answers a create with `session.created`, or refuses it with a notice
  // about the Session it would have been — an unknown Project, say. Notices carry no
  // request id, so the Session id the Hub chose is what ties the answer to the ask.
  const outcome = registry.waitFor<{ ok: true } | ({ ok: false } & Refusal)>(
    node,
    (e) => {
      if (e.type === 'command.ack' && e.command_id === commandId) return e.error ? { ok: false as const, text: e.error.text, key: e.error.key, params: e.error.params } : { ok: true as const };
      if (e.type === 'session.created' && e.session_id === sessionId && !skill) return { ok: true };
      if (skill && e.type === 'turn.started' && e.session_id === sessionId) return { ok: true };
      if (e.type === 'notice' && e.session_id === sessionId && e.level !== 'info') {
        return { ok: false, text: e.text, key: e.key, params: e.params };
      }
      return undefined;
    },
    waitMs,
  );
  registry.send(
    node,
    command({
      type: 'session.create', command_id: commandId,
      session_id: sessionId,
      project: request.project === null ? null : request.project.trim(),
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      prompt: request.prompt && request.prompt.trim() ? request.prompt : null,
      ...(skill ? { skill } : {}),
      request_id: newRequestId(),
      agent: request.agent === null ? null : request.agent.trim(),
      mode: request.mode,
      ...request.overrides,
      ...(request.attachments?.length ? { attachments: request.attachments } : {}),
    }),
  );
  const result = await outcome;
  if (!result) return { status: 'pending', session_id: sessionId };
  if (result.ok) return { status: 'started', session_id: sessionId };
  return { status: 'rejected', session_id: sessionId, text: result.text, key: result.key, params: result.params };
}

export type PromptOutcome = { status: 'started'; turn_id: string } | { status: 'sent' } | ({ status: 'rejected' } & Refusal);

export interface PromptRequest {
  node: string;
  sessionId: string;
  text: string;
  overrides: PromptOptions;
  /** Set when the message changes settings or picks a skill, so its Turn can be told apart. */
  changing: boolean;
  commandId: string;
  /** Files already stored on the Node, by id (ADR-0035). */
  attachments?: string[];
}

export async function submitText(registry: NodeRegistry, waitMs: number, request: PromptRequest): Promise<PromptOutcome> {
  const { node, sessionId, commandId, overrides } = request;
  const durable = registry.supports(node, 'durable.execution');
  const requestId = request.changing || durable || overrides.skill ? newRequestId() : undefined;
  const outcome = registry.waitFor<{ turn_id: string } | Refusal>(
    node,
    (e) => {
      if (e.type === 'command.ack' && e.command_id === commandId) {
        if (e.error) return { text: e.error.text, key: e.error.key, params: e.error.params };
        if (e.turn_id) return { turn_id: e.turn_id };
      }
      if (e.type === 'turn.started' && e.session_id === sessionId && (!requestId || e.request_id === requestId)) return { turn_id: e.turn_id };
      // The agent did not start: the Daemon says so as the Session's crash.
      if (!durable && e.type === 'session.exited' && e.session_id === sessionId && e.reason === 'crashed') return { text: e.detail ?? e.reason };
      // "Queued behind…" is info, and the Turn it speaks of still comes.
      if (e.type === 'notice' && e.session_id === sessionId && e.level !== 'info' && (!requestId || e.request_id === requestId)) return { text: e.text, key: e.key, params: e.params };
      return undefined;
    },
    waitMs,
  );
  registry.send(node, command({ type: 'prompt.submit', command_id: commandId, session_id: sessionId, text: request.text, ...overrides, ...(request.attachments ? { attachments: request.attachments } : {}), ...(requestId ? { request_id: requestId } : {}) }));
  const result = await outcome;
  if (!result) return { status: 'sent' };
  if ('turn_id' in result) return { status: 'started', turn_id: result.turn_id };
  return { status: 'rejected', ...result };
}
