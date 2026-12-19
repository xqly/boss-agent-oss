import { randomUUID } from 'node:crypto';
import { describeError, newSessionId } from '@boss/protocol';
import type { Logger, ProjectSummary } from '@boss/protocol';
import { english, type MessageKey } from '@boss/i18n';
import { NodeOfflineError, QueryTimeoutError } from './registry.js';
import type { NodeRegistry } from './registry.js';
import { startSession } from './session-start.js';
import type { HubState } from './state.js';
import { HubStoreError, MAX_KNOWLEDGE } from './store.js';
import type { HubStore, KnowledgeRow } from './store.js';
import type { EventFeed } from './feed.js';
import type { FeedFrame } from './wire.js';

/**
 * Each User's Project knowledge (ADR-0033): what a Project is for, written once by the
 * Project's own agent in a read-only task the Operator asked for, kept on the Hub, and
 * read by the Assistant to route work. One entry per Repository, or per Node and Project
 * when there is none.
 *
 * The task is an ordinary one the Operator can open; the Hub only reads its answer back
 * when its Turn completes, then marks that answer read, since it has landed where the
 * Operator asked for it.
 */

/**
 * Why an initialization failed, kept as a catalog key so the page says it in the
 * Operator's language; `{node}` is the task's Leader. A failure with no key keeps its words.
 */
const FAILURE = {
  failed: 'web.projects.knowledgeFailure.failed',
  stopped: 'web.projects.knowledgeFailure.stopped',
  ended: 'web.projects.knowledgeFailure.ended',
  noAnswer: 'web.projects.knowledgeFailure.noAnswer',
  gone: 'web.projects.knowledgeFailure.gone',
  offline: 'web.projects.knowledgeFailure.offline',
  timeout: 'web.projects.knowledgeFailure.timeout',
} as const satisfies Record<string, MessageKey>;

/** A failed initialization's reason: its key, if it has one, and its words in English for the Secretary (ADR-0009). */
export function knowledgeFailure(row: Pick<KnowledgeRow, 'error' | 'task_node'>): { text: string; key?: MessageKey; params?: Record<string, string> } {
  const error = row.error ?? '';
  if (!english.has(error)) return { text: error };
  const params = { node: row.task_node ?? '' };
  return { text: english.t(error, params), key: error, params };
}

/** What the agent is asked. English, as everything an agent reads is (ADR-0009). */
export const KNOWLEDGE_PROMPT = `Write the record a planning assistant keeps about this Project, to decide which work belongs here. Read what you need (README, docs, manifests, the layout) and change nothing. Reply with only these sections, in English, together under 350 words:
Purpose: what this is, and for whom.
Stack: languages, frameworks and services it runs on.
Layout: the main folders and what is in each.
Build and test: the commands.
Conventions: rules anyone changing it must follow.
Belongs here: the kinds of work to send to this Project.
Not here: work that looks related but belongs elsewhere.`;

/**
 * The only Modes an initialization runs in: each agent's own way to read without
 * asking anything and without changing anything. Claude's `dontAsk` refuses whatever
 * would have asked; Codex's `read-only` sandbox cannot write.
 */
export const READ_ONLY_MODES: Readonly<Record<string, string>> = { claude: 'dontAsk', codex: 'read-only' };

export class KnowledgeError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly key?: string) {
    super(message);
  }
}

export interface KnowledgeDeps {
  store: HubStore;
  registry: NodeRegistry;
  state: HubState;
  feed: EventFeed;
  logger: Logger;
  createWaitMs: number;
  /** Tells a User's open pages their Projects' knowledge changed. */
  changed: (userId: string) => void;
}

/** A Project's knowledge entry: its Repository, or the Node and Project when it has none. */
export function knowledgeScope(node: string, project: Pick<ProjectSummary, 'name' | 'repository'>): { scope: string; projectNode: string | null } {
  return project.repository ? { scope: project.repository, projectNode: null } : { scope: `${node}/${project.name}`, projectNode: node };
}

export class ProjectKnowledge {
  private unsubscribe: (() => void) | null = null;
  private readonly capturing = new Set<string>();

  constructor(private readonly deps: KnowledgeDeps) {}

  start(): void {
    this.unsubscribe = this.deps.feed.subscribe((frame) => this.onFrame(frame));
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /**
   * Starts the read-only task that writes a Project's knowledge. Refused while one runs
   * for the same entry, on an offline Node, and wherever the Project's agent has no
   * read-only Mode there: never in a Mode that could change something.
   */
  async initialize(userId: string, node: string, projectName: string): Promise<KnowledgeRow> {
    if (this.deps.store.node(node)?.owner_id !== userId) throw new KnowledgeError(404, 'unknown_node', `no Node named "${node}"`);
    if (!this.deps.registry.isOnline(node)) throw new NodeOfflineError(node);
    const answer = await this.deps.registry.askProjects(node);
    const project = answer.projects.find((p) => p.name === projectName);
    if (!project) throw new KnowledgeError(404, 'unknown_project', `${node} has no Project named "${projectName}"`);
    const agent = project.agent ?? answer.agents?.[0] ?? null;
    const mode = agent ? READ_ONLY_MODES[agent] : undefined;
    if (!agent || !mode || !(answer.modes?.[agent] ?? []).includes(mode)) {
      throw new KnowledgeError(409, 'knowledge_unsupported', 'this Project\'s agent cannot read it without asking here; update the Node', 'web.projects.knowledgeUnsupported');
    }
    const { scope, projectNode } = knowledgeScope(node, project);
    const sessionId = newSessionId();
    let row: KnowledgeRow;
    try {
      row = this.deps.store.startKnowledge(userId, { scope, projectNode, taskNode: node, sessionId });
    } catch (error) {
      if (error instanceof HubStoreError && error.message === 'knowledge_running') throw new KnowledgeError(409, 'knowledge_running', 'this Project is being initialized already');
      throw error;
    }
    this.deps.changed(userId);
    try {
      const result = await startSession(this.deps.registry, this.deps.createWaitMs, {
        node, project: project.name, prompt: KNOWLEDGE_PROMPT, agent, mode, overrides: {}, commandId: randomUUID(), sessionId,
      });
      // A refusal without parameters is kept by its key, which the page says in its language.
      if (result.status === 'rejected') this.fail(userId, scope, sessionId, result.key && !result.params ? result.key : result.text);
    } catch (error) {
      this.fail(userId, scope, sessionId, error instanceof NodeOfflineError ? FAILURE.offline : error instanceof QueryTimeoutError ? FAILURE.timeout : describeError(error));
    }
    return this.deps.store.knowledge(userId, scope) ?? row;
  }

  edit(userId: string, node: string, project: Pick<ProjectSummary, 'name' | 'repository'>, text: string): KnowledgeRow {
    const { scope, projectNode } = knowledgeScope(node, project);
    const row = this.deps.store.editKnowledge(userId, { scope, projectNode, text: text.slice(0, MAX_KNOWLEDGE) });
    this.deps.changed(userId);
    return row;
  }

  private fail(userId: string, scope: string, sessionId: string, error: string): void {
    if (this.deps.store.failKnowledge(userId, scope, sessionId, error)) this.deps.changed(userId);
  }

  private onFrame(frame: FeedFrame): void {
    if (frame.t === 'node.status') {
      if (frame.online) void this.reconcile(frame.node);
      return;
    }
    if (frame.t !== 'event' || frame.historical) return;
    const { event } = frame;
    if (event.type !== 'turn.completed' && event.type !== 'session.exited') return;
    for (const row of this.waiting(frame.node, event.session_id)) {
      if (event.type === 'session.exited') {
        this.fail(row.owner_id, row.scope, event.session_id, FAILURE.ended);
      } else if (event.is_error) {
        this.fail(row.owner_id, row.scope, event.session_id, event.interrupted ? FAILURE.stopped : FAILURE.failed);
      } else {
        void this.capture(row, frame.node, event.turn_id, event.result, event.result_id ?? null);
      }
    }
  }

  /** The entries waiting on this task, if the task's Node is still their owner's. */
  private waiting(node: string, sessionId: string): KnowledgeRow[] {
    const owner = this.deps.store.node(node)?.owner_id;
    return this.deps.store.runningKnowledge().filter((row) => row.task_node === node && row.session_id === sessionId && row.owner_id === owner);
  }

  /** Reads the answer back from the task's history: the Turn's output, whole. */
  private async capture(row: KnowledgeRow, node: string, turnId: string | null, fallback: string | null, resultId: string | null): Promise<void> {
    const key = `${row.owner_id}\0${row.scope}\0${row.session_id}`;
    if (this.capturing.has(key)) return;
    this.capturing.add(key);
    try {
      let text = '';
      try {
        const history = await this.deps.registry.query(node, { kind: 'history', sessionId: row.session_id! });
        const outputs = history.entries.filter((entry) => entry.kind === 'output' && (turnId === null || entry.turn_id === turnId));
        text = outputs.map((entry) => (entry as { text: string }).text).join('\n\n').trim();
      } catch (error) {
        this.deps.logger.warn('could not read an initialization task\'s answer', { node, session: row.session_id, error: describeError(error) });
      }
      if (!text) text = (fallback ?? '').trim();
      if (!text) return this.fail(row.owner_id, row.scope, row.session_id!, FAILURE.noAnswer);
      if (this.deps.store.finishKnowledge(row.owner_id, row.scope, row.session_id!, text)) {
        // Its answer is where the Operator asked for it, so it no longer waits to be read.
        if (resultId && this.deps.store.readResult(node, row.owner_id, row.session_id!, resultId)) this.deps.feed.publishRead(node, row.owner_id, row.session_id!, resultId);
        this.deps.changed(row.owner_id);
      }
    } finally {
      this.capturing.delete(key);
    }
  }

  /**
   * After a restart or a reconnect, an initialization may have finished unwatched. Its
   * history says how: a completed Turn's answer is read back; a task that ended without
   * one fails; one still working is left to its Turn.
   */
  private async reconcile(node: string): Promise<void> {
    const owner = this.deps.store.node(node)?.owner_id;
    for (const row of this.deps.store.runningKnowledge().filter((r) => r.task_node === node && r.owner_id === owner && r.session_id)) {
      try {
        const history = await this.deps.registry.query(node, { kind: 'history', sessionId: row.session_id! });
        const session = history.session;
        if (!session) {
          this.fail(row.owner_id, row.scope, row.session_id!, FAILURE.gone);
          continue;
        }
        const ended = [...history.entries].reverse().find((entry) => entry.kind === 'turn_end');
        if (ended && ended.kind === 'turn_end') {
          if (ended.outcome === 'completed') await this.capture(row, node, ended.turn_id, session.last_turn?.text ?? null, session.last_turn?.result_id ?? null);
          else this.fail(row.owner_id, row.scope, row.session_id!, ended.outcome === 'interrupted' ? FAILURE.stopped : FAILURE.failed);
        } else if (session.state === 'exited') {
          this.fail(row.owner_id, row.scope, row.session_id!, FAILURE.ended);
        }
      } catch (error) {
        this.deps.logger.debug('could not check an initialization task yet', { node, session: row.session_id, error: describeError(error) });
      }
    }
  }
}
