import { isSessionArchived, isSideChat } from '@boss/protocol';
import type { SearchHit } from '@boss/protocol';
import { LIST_RESULT_LIMIT, ToolError } from '@boss/assistant';
import type { AccountAspect, FleetReader, Json, LeaderQuery, TaskAspect, TaskQuery, TaskSearch } from '@boss/assistant';
import { loadCatalog } from '@boss/i18n';
import type { ApiGet, InternalAnswer } from './api-internal.js';
import type { NodeRegistry } from './registry.js';
import type { HubSession, HubState } from './state.js';
import type { AssistantCardRow, HubStore, KnowledgeRow, TodoStepRow } from './store.js';
import { knowledgeFailure, knowledgeScope } from './knowledge.js';
import { pinnedSessions } from './pins.js';
import { isSecretPath } from './secret-paths.js';
import { taskScope } from './assistant-proposals.js';
import type { AssistantFiles } from './assistant-files.js';

/** How many Todos one list_todos call carries. */
const TODO_PAGE = 100;
/** How much of a Project's knowledge `list_projects` carries; `read_project_knowledge` has the rest. */
const KNOWLEDGE_EXCERPT = 600;
/** How much of a text file one read_files call carries. */
const FILE_WINDOW = 8_000;
/** How much of a task's last result a row of the list carries; read_task has all of it. */
const ROW_TEXT = 100;
/** How many ended tasks each Node is asked for, as the page asks. */
const HISTORY_LIMIT = 100;
/** Rows are packed under this, so the list ends at a whole row inside what the model is sent. */
const LIST_BUDGET = LIST_RESULT_LIMIT - 1_000;

/**
 * One User's fleet as the Assistant reads it (ADR-0032): their own Nodes and nothing of
 * anyone else's, exactly as the Client API answers them. Every read is a read: nothing
 * here sends a command.
 */

export interface FleetViewDeps {
  registry: NodeRegistry;
  state: HubState;
  store: HubStore;
  /**
   * The Client API's reads, as this User (ADR-0036): what the page would be told, and
   * nothing a GET cannot do. Absent from fixtures that read no further than the lists.
   */
  get?: (userId: string, path: string) => Promise<InternalAnswer>;
  /** Files the Operator sent their Secretary (ADR-0038). */
  files?: AssistantFiles;
}

export class UserFleetView implements FleetReader {
  private readonly get: ApiGet;

  /** `zone` is the Operator's, as their page last said, which their days and months of usage fall in. */
  constructor(private readonly deps: FleetViewDeps, private readonly userId: string, private readonly zone = 'UTC') {
    this.get = (path) => deps.get ? deps.get(userId, path) : Promise.reject(new ToolError('this HQ cannot read that'));
  }

  /** The Secretary itself (ADR-0049): its model and those it may run on, its key's balance, and what it used and cost. */
  async secretary(): Promise<Json> {
    const answer = await this.read(`/api/v1/settings/assistant?tz=${encodeURIComponent(this.zone)}`);
    if (answer.enabled !== true) return 'HQ runs no Secretary';
    const model = (answer.model ?? {}) as { current?: string; default?: string; picked?: string | null; options?: Array<{ id?: string }> };
    const usage = (answer.usage ?? {}) as Record<string, { turns?: number; hit?: number; miss?: number; output?: number; costs?: Array<{ currency?: string; amount?: number; unpriced?: number }> } | number | null>;
    const period = (name: string): Json => {
      const total = usage[name];
      if (!total || typeof total !== 'object') return null;
      return {
        turns: total.turns ?? 0, input_tokens: (total.hit ?? 0) + (total.miss ?? 0), cached_input_tokens: total.hit ?? 0, output_tokens: total.output ?? 0,
        cost: (total.costs ?? []).map((cost) => ({ currency: cost.currency ?? null, amount: Math.round((cost.amount ?? 0) * 10_000) / 10_000, requests_without_a_price: cost.unpriced ?? 0 })),
      };
    };
    return {
      has_key: answer.key === true,
      model: model.current ?? null, hq_default_model: model.default ?? null, models_you_may_run_on: (model.options ?? []).map((option) => option.id ?? null),
      balance: (answer.balance ?? null) as Json,
      today: period('today'), this_month: period('month'), all: period('all'),
      prices_read_at: typeof usage.prices_at === 'number' ? new Date(usage.prices_at).toISOString() : null,
    };
  }

  /** A GET's answer, or its refusal as the model reads one. */
  private async read(path: string): Promise<Record<string, unknown>> {
    const answer = await this.get(path);
    if (answer.status >= 400) {
      const error = (answer.body?.error ?? {}) as { code?: string; message?: string };
      throw new ToolError(`${error.message ?? `HQ answered ${answer.status}`}${error.code ? ` (${error.code})` : ''}`);
    }
    return answer.body ?? {};
  }

  /**
   * The User's Node names now, re-read on every call: a Node can be removed mid-turn. A
   * name re-enrolled by this User must not show the previous owner's picture, so that is
   * forgotten, as the Client API's routes do.
   */
  private owned(): Set<string> {
    const owned = new Set(this.deps.store.listNodes(this.userId).map((row) => row.name));
    for (const node of owned) {
      if (!this.deps.registry.ownsState(node, this.userId)) this.deps.state.forget(node);
    }
    return owned;
  }

  private node(name: string): string {
    if (!this.owned().has(name)) throw new ToolError(`there is no Node named ${name}; list_nodes names them`);
    return name;
  }

  async nodes(): Promise<Json> {
    const owned = this.owned();
    return this.deps.registry.nodes(this.userId).filter((n) => owned.has(n.name)).map((n) => {
      const report = (n.report ?? {}) as Record<string, unknown>;
      const host = (report.host ?? {}) as Record<string, unknown>;
      const resources = (report.resources ?? {}) as { memory?: { total?: number; available?: number }; disk?: { free?: number; total?: number } };
      const agents = Array.isArray(report.agents) ? (report.agents as Array<{ kind?: unknown; available?: unknown; version?: unknown }>) : [];
      return {
        name: n.name,
        online: n.online,
        stale: !n.online,
        os: str(host.os ?? host.platform),
        arch: str(host.arch),
        memory_gb: gb(resources.memory?.total),
        available_memory_gb: gb(resources.memory?.available),
        free_disk_gb: gb(resources.disk?.free),
        agents: agents.filter((a) => a.available === true && typeof a.kind === 'string').map((a) => String(a.kind)),
        tasks: { ...n.sessions } as unknown as Json,
        // Approvals, questions and forms, and the plans waiting to be confirmed: everything the page's 等你拍板 counts.
        waiting_on_operator: n.pending + this.deps.state.sessions(n.name).filter((s) => s.plan_confirmation?.state === 'pending').length,
        ...(n.online ? {} : { last_seen_at: n.last_seen_at ?? null }),
        ...(n.report?.execution?.update_pending ? { desk_update_pending: true } : {}),
      };
    });
  }

  async projects(input: { node?: string }): Promise<Json> {
    const names = input.node ? [this.node(input.node)] : [...this.owned()];
    const known = new Map(this.deps.store.knowledgeFor(this.userId).map((row) => [row.scope, row]));
    const nodes = await Promise.all(names.map(async (node) => {
      const online = this.deps.registry.isOnline(node);
      let agents: string[] = [];
      let modes: Record<string, string[]> = {};
      let defaults: Record<string, string> = {};
      let projects: Array<Record<string, unknown>>;
      let error: string | null = null;
      if (online) {
        try {
          const answer = await this.deps.registry.askProjects(node);
          agents = answer.agents ?? [];
          modes = answer.modes ?? {};
          defaults = answer.mode_defaults ?? {};
          projects = answer.projects as unknown as Array<Record<string, unknown>>;
        } catch {
          error = 'the Node did not answer; these are the Projects it last reported';
          projects = (await this.deps.registry.projects(node)).projects as unknown as Array<Record<string, unknown>>;
        }
      } else {
        projects = (await this.deps.registry.projects(node)).projects as unknown as Array<Record<string, unknown>>;
      }
      return {
        node,
        online,
        ...(error ? { error } : {}),
        agents,
        permission_modes: modes,
        // The Mode each agent starts in when a step names none.
        default_modes: defaults,
        codex_plan: online && this.deps.registry.supports(node, 'session.options'),
        can_remove_projects: this.deps.registry.supports(node, 'project.remove'),
        projects: projects.map((p) => {
          const row = known.get(knowledgeScope(node, { name: str(p.name), repository: str(p.repository) || null }).scope);
          return {
            name: str(p.name),
            folder: str(p.cwd),
            description: str(p.description) || null,
            default_agent: str(p.agent) || null,
            repository: str(p.repository) || null,
            branch: str(p.branch) || null,
            knowledge: excerpt(row),
            // How its knowledge stands: being written, written, failed and why, and whether the Boss edited it.
            knowledge_state: row ? { state: row.state, edited: row.edited_at != null, ...(row.error ? { error: knowledgeFailure(row).text } : {}) } : null,
          };
        }),
      };
    }));
    return nodes as unknown as Json;
  }

  /**
   * The page's Interns list (ADR-0039): live tasks, the pinned ones (ADR-0059), and every
   * online Node's ended ones that are not archived — or the archived ones — in the page's
   * order, with its columns and filters. Rows are packed whole; `more` counts those that did
   * not fit.
   */
  async tasks(input: TaskQuery): Promise<Json> {
    const names = input.node ? [this.node(input.node)] : [...this.owned()];
    const owned = new Set(names);
    const problems: Json[] = [];
    const ended = await Promise.all(names.map((node) => this.history(node, input.archived ? 'archived' : 'unarchived', problems)));
    const rows = new Map<string, HubSession>();
    if (!input.archived) {
      for (const session of this.deps.state.sessions(input.node, { includeExited: true })) {
        if (owned.has(session.node) && !isSideChat(session)) rows.set(`${session.node}\0${session.session_id}`, session);
      }
    }
    for (const session of ended.flat()) {
      const key = `${session.node}\0${session.session_id}`;
      if (!rows.has(key) && !isSideChat(session)) rows.set(key, session);
    }
    // A pinned one is listed whatever its Node can say of it now.
    const pins: string[] = [];
    for (const { node, session_id, session } of input.archived ? [] : pinnedSessions(this.deps.store, this.deps.state, this.userId)) {
      if (!owned.has(node) || isSessionArchived(session)) continue;
      const key = `${node}\0${session_id}`;
      pins.push(key);
      if (!rows.has(key)) rows.set(key, session);
    }
    const matching = [...rows].map(([key, session]) => {
      const row = taskRow(session, ROW_TEXT);
      const place = pins.indexOf(key);
      if (place >= 0) row.pinned = true;
      return { session, row, place };
    })
      .filter(({ session, row }) => (!input.state || row.state === input.state)
        && (!input.origin || row.origin === input.origin)
        && (!input.project || session.project === input.project)
        && (!input.repository || session.repository === input.repository)
        && (input.cold === undefined || (session.residency === 'cold') === input.cold)
        && (input.new_report === undefined || !!session.unread_result === input.new_report))
      .sort((a, b) => input.archived ? (b.session.archived_at ?? 0) - (a.session.archived_at ?? 0) : rank(a.row) - rank(b.row)
        || (rank(a.row) === PINNED ? a.place - b.place : b.session.last_activity_at - a.session.last_activity_at));
    const tasks = wholeRows(matching.slice(0, input.limit ?? 50).map(({ row }) => row));
    return {
      tasks,
      ...(matching.length > tasks.length ? { more: matching.length - tasks.length, narrow: 'ask with a filter or a smaller limit for the rest' } : {}),
      ...(problems.length ? { not_listed: problems } : {}),
    };
  }

  /**
   * Finds tasks as the page's search does (ADR-0061), each Node in its own conversations, and the archived ones too
   * unless the others alone are asked for: the Secretary has no Show to read the Operator's choice from.
   */
  async search(input: TaskSearch): Promise<Json> {
    const names = input.node ? [this.node(input.node)] : [...this.owned()];
    const limit = input.limit ?? 20;
    const query = new URLSearchParams({ q: input.text, archive: input.archived === undefined ? 'all' : input.archived ? 'archived' : 'unarchived', limit: String(limit) });
    if (input.project) query.set('project', input.project);
    if (input.repository) query.set('repository', input.repository);
    const problems: Json[] = [];
    let more = false;
    const hits = (await Promise.all(names.map(async (node) => {
      try {
        const answer = await this.read(`/api/v1/nodes/${encodeURIComponent(node)}/search?${query}`);
        more ||= answer.more === true;
        return answer.hits as Array<SearchHit & { session: HubSession }>;
      } catch (error) {
        problems.push({ node, reason: error instanceof Error ? error.message : String(error) });
        return [];
      }
    }))).flat().sort((a, b) => Number(b.named) - Number(a.named) || b.session.last_activity_at - a.session.last_activity_at);
    const tasks = wholeRows(hits.slice(0, limit).map(({ session, said, places }) => {
      const { node, session_id, project, agent, state, title, last_activity_at, archived_at } = taskRow(this.deps.state.session(session.node, session.session_id) ?? session, 0);
      return {
        node, session_id, project, agent, state, title, last_activity_at, ...(archived_at ? { archived_at } : {}),
        ...(said ? { said: { at: said.at, [said.kind === 'prompt' ? 'operator' : 'agent']: said.text }, places } : {}),
      } as Json;
    }));
    return {
      tasks,
      ...(more || hits.length > tasks.length ? { more: true, narrow: 'ask with more words, a filter or a larger limit for the rest' } : {}),
      ...(problems.length ? { not_searched: problems } : {}),
    };
  }

  /** One Node's ended tasks, archived or not, as the page reads them; an offline Node's cannot be listed. */
  private async history(node: string, archive: 'archived' | 'unarchived', problems: Json[]): Promise<HubSession[]> {
    if (!this.deps.registry.isOnline(node)) {
      problems.push({ node, reason: 'offline: its ended tasks cannot be listed' });
      return [];
    }
    try {
      const answer = await this.read(`/api/v1/nodes/${encodeURIComponent(node)}/history?archive=${archive}&limit=${HISTORY_LIMIT}`);
      return ((answer.sessions ?? []) as HubSession[]).map((session) => ({ ...session, node }));
    } catch (error) {
      problems.push({ node, reason: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }

  /**
   * What waits on the Operator, as the page's 等你拍板 shows it (ADR-0039): each request
   * with since when and until when, whether its task runs in a terminal, each option and
   * what it means, a form's message and server; the plans; then the new reports, which
   * wait on nobody.
   */
  async waiting(input: { node?: string; project?: string; repository?: string }): Promise<Json> {
    const owned = input.node ? new Set([this.node(input.node)]) : this.owned();
    const sessions = this.deps.state.sessions(input.node).filter((s) => owned.has(s.node));
    const known = new Map(sessions.map((s) => [`${s.node}\0${s.session_id}`, s]));
    const scoped = (node: string, sessionId: string, project: string) => {
      const session = known.get(`${node}\0${sessionId}`);
      return (!input.project || project === input.project) && (!input.repository || session?.repository === input.repository);
    };
    const approvals = this.deps.state.approvals(input.node).filter((a) => owned.has(a.node) && scoped(a.node, a.session_id, a.project)).map((a) => {
      const base = {
        node: a.node, session_id: a.session_id, project: a.project, title: known.get(`${a.node}\0${a.session_id}`)?.title ?? null,
        waiting_id: a.approval_id, since: a.requested_at, stale: a.stale,
        ...(a.expires_at ? { until: a.expires_at } : {}), ...(a.origin === 'terminal' ? { in_terminal: true } : {}),
      };
      if (a.kind === 'approval') {
        const scope = taskScope(a.suggestions);
        return {
          ...base, kind: 'approval', tool: a.tool_name, wants: a.tool_input as unknown as Json,
          // What allow_for_task would grant: a rule, or a Mode the task would switch to.
          allow_for_task: a.session_scope !== false, ...(a.session_scope !== false && scope ? { for_task_grants: scope as unknown as Json } : {}),
        };
      }
      const form = a.kind === 'elicitation';
      const input = a.tool_input ?? {};
      return {
        ...base, kind: form ? 'form' : 'question',
        ...(form ? { server: typeof input.server === 'string' ? input.server : null, message: typeof input.message === 'string' ? input.message : null } : {}),
        questions: (a.questions ?? []).map((q) => ({
          question: q.question, header: q.header,
          options: q.options.map((o) => (o.description ? { label: o.label, means: o.description } : o.label)),
          several: q.multiSelect,
          ...(q.freeText ? { typed: q.freeText } : {}), ...(q.required === false ? { optional: true } : {}),
        })) as unknown as Json,
      };
    });
    const plans = sessions.filter((s) => s.plan_confirmation && scoped(s.node, s.session_id, s.project))
      .map((s) => {
        const plan = s.plan_confirmation!;
        return {
          node: s.node, session_id: s.session_id, project: s.project, title: s.title ?? null, waiting_id: plan.plan_id, kind: 'plan', plan: plan.preview, since: plan.requested_at,
          ...(s.origin === 'terminal' ? { in_terminal: true } : {}),
          answers: [...(plan.capabilities.execute ? ['implement'] : []), 'keep_planning', ...(plan.capabilities.feedback ? ['revise'] : [])],
        };
      });
    const reports = sessions.filter((s) => s.unread_result && !isSideChat(s) && scoped(s.node, s.session_id, s.project)).map((s) => {
      const said = s.last_turn?.text?.trim() ?? '';
      return {
        node: s.node, session_id: s.session_id, project: s.project, title: s.title ?? null, at: s.last_turn?.at ?? s.last_activity_at,
        outcome: s.last_turn?.outcome ?? null, ...(said ? { text: said.length > 200 ? `${said.slice(0, 200)}…` : said } : {}),
      };
    });
    return { waiting: [...approvals, ...plans], new_reports: reports } as unknown as Json;
  }

  async readTask(input: { node: string; session_id: string; limit?: number; include?: TaskAspect[] }): Promise<Json> {
    const base = await this.taskHistory(input);
    if (!input.include?.length) return base;
    const extra: Record<string, Json> = {};
    const path = `/api/v1/nodes/${encodeURIComponent(input.node)}/sessions/${encodeURIComponent(input.session_id)}`;
    for (const aspect of input.include) {
      try {
        switch (aspect) {
          case 'settings': {
            const settings = await this.read(`${path}/settings`);
            extra.settings = { now: settings.session ?? null, offered: settings.options ?? null, modes: settings.modes ?? null, revision: settings.revision ?? null } as Json;
            break;
          }
          case 'pull_requests': {
            // Asked afresh, as the page's properties do when opened.
            const answer = await this.read(`${path}/pull-requests?refresh=1`);
            extra.pull_requests = { pull_requests: answer.pull_requests ?? [], error: answer.error ?? null } as unknown as Json;
            break;
          }
          case 'background': {
            const session = this.deps.state.session(input.node, input.session_id);
            extra.background = (session?.background ?? null) as unknown as Json;
            break;
          }
          case 'side_chats':
            extra.side_chats = this.deps.state.sessions(input.node, { includeExited: true })
              .filter((s) => s.side_of === input.session_id).map((s) => taskRow(s, ROW_TEXT));
            break;
        }
      } catch (error) {
        extra[aspect] = { error: error instanceof Error ? error.message : String(error) };
      }
    }
    return { ...(base as Record<string, Json>), ...extra };
  }

  private async taskHistory(input: { node: string; session_id: string; limit?: number }): Promise<Json> {
    const node = this.node(input.node);
    if (!this.deps.registry.isOnline(node)) {
      const known = this.deps.state.session(node, input.session_id);
      if (!known) throw new ToolError(`${node} is offline and no task ${input.session_id} is known there`);
      return { task: taskRow(known, TEXT_ROW_FULL), history: null, stale: true };
    }
    const result = await this.deps.registry.query(node, { kind: 'history', sessionId: input.session_id });
    if (!result.session) throw new ToolError(`${node} has no task ${input.session_id}`);
    const entries = result.entries.slice(-(input.limit ?? 30)).map((entry) => {
      switch (entry.kind) {
        case 'prompt': return { at: entry.at, operator: entry.text, ...(entry.attachments?.length ? { files: entry.attachments.map((file) => file.name) } : {}) };
        case 'output': return { at: entry.at, agent: entry.text };
        case 'turn_end': return {
          at: entry.at, turn_ended: entry.outcome,
          ...(entry.duration_ms != null ? { took_s: Math.round(entry.duration_ms / 1000) } : {}), ...(entry.cost_usd != null ? { cost_usd: entry.cost_usd } : {}),
        };
        case 'approval': return {
          at: entry.at, asked: entry.tool_name, wants: entry.tool_input as unknown as Json, outcome: entry.outcome ?? 'waiting',
          ...(entry.decided_by ? { decided_by: entry.decided_by } : {}),
        };
        case 'plan': return { at: entry.at, plan: entry.outcome };
        case 'exited': return { at: entry.at, exited: entry.reason };
        case 'recovery': return { at: entry.at, recovery: entry.status };
        case 'problem': return { at: entry.at, agent_unavailable: entry.key.replace('notice.', '') };
        default: return null;
      }
    }).filter((entry) => entry !== null);
    return { task: taskRow(this.deps.state.describeSummary(node, result.session), TEXT_ROW_FULL), history: entries as unknown as Json, truncated: result.truncated || result.entries.length > entries.length };
  }

  /** The Todos as the page lists them, a hundred at a time: what each says, when it was made and done, and its steps. */
  async todos(input: { done?: boolean; offset?: number } = {}): Promise<Json> {
    const steps = this.stepsByTodo(this.deps.store.todoSteps(this.userId));
    const all = this.deps.store.listTodos(this.userId).filter((todo) => input.done === undefined || (todo.done_at !== null) === input.done);
    const offset = input.offset ?? 0;
    const page = all.slice(offset, offset + TODO_PAGE);
    return {
      todos: page.map((todo) => ({
        todo_id: todo.id,
        title: todo.title,
        ...(todo.notes ? { notes: todo.notes.length > 200 ? `${todo.notes.slice(0, 200)}… (read_todo has the rest)` : todo.notes } : {}),
        made_at: todo.created_at,
        done: todo.done_at !== null,
        ...(todo.done_at !== null ? { done_at: todo.done_at } : {}),
        steps: (steps.get(todo.id) ?? []).map((step) => this.stepView(step, false)),
      })),
      ...(all.length > offset + page.length ? { more: `ask again with offset ${offset + page.length}` } : {}),
    } as unknown as Json;
  }

  async readTodo(input: { todo_id: string }): Promise<Json> {
    const todo = this.deps.store.todo(this.userId, input.todo_id);
    if (!todo) throw new ToolError(`there is no Todo ${input.todo_id}; list_todos names them`);
    return {
      todo_id: todo.id,
      title: todo.title,
      notes: todo.notes,
      done: todo.done_at !== null,
      steps: this.deps.store.todoSteps(this.userId, todo.id).map((step) => this.stepView(step, true)),
    };
  }

  async projectKnowledge(input: { node: string; project: string }): Promise<Json> {
    const node = this.node(input.node);
    const project = (await this.deps.registry.projects(node)).projects.find((p) => p.name === input.project);
    if (!project) throw new ToolError(`${node} has no Project named ${input.project}; list_projects names them`);
    const row = this.deps.store.knowledge(this.userId, knowledgeScope(node, project).scope);
    if (!row || !row.text) return { node, project: project.name, knowledge: null, state: row?.state ?? 'none' };
    return { node, project: project.name, knowledge: row.text, state: row.state, written: row.edited_at ? 'by the Operator' : 'by the Project\'s agent' };
  }

  async cards(input: { card?: number } = {}): Promise<Json> {
    if (input.card !== undefined) {
      const card = this.deps.store.assistantCardByNumber(this.userId, input.card);
      if (!card) throw new ToolError(`there is no card #${input.card}`);
      return { ...(cardView(card) as Record<string, Json>), outcome: card.outcome ? JSON.parse(card.outcome) as Json : null };
    }
    return this.deps.store.assistantCards(this.userId).filter((card) => card.state === 'open' || card.state === 'running').map(cardView);
  }

  async leader(input: LeaderQuery): Promise<Json> {
    const node = this.node(input.node);
    const base = `/api/v1/nodes/${encodeURIComponent(node)}`;
    switch (input.aspect) {
      case 'status': return trimmed(await this.read(`${base}/status`));
      case 'logs': {
        const query = new URLSearchParams({ limit: String(input.limit ?? 50) });
        if (input.level) query.set('level', input.level);
        if (input.contains) query.set('contains', input.contains);
        const answer = await this.read(`${base}/logs?${query}`);
        return { node, entries: (answer.entries ?? []) as Json, truncated: (answer.truncated ?? false) as Json };
      }
      case 'metrics': return summariseMetrics(await this.read(`${base}/metrics?range=${encodeURIComponent(input.range ?? '24h')}`));
      case 'terminals': {
        const answer = await this.read(`${base}/shells`);
        // What each Terminal is, never what it shows (ADR-0024, amended by ADR-0036).
        const terminals = ((answer.shells ?? []) as Array<Record<string, unknown>>).map((entry) => ({
          terminal_id: entry.shell_id as Json, folder: (entry.cwd ?? null) as Json, running: (entry.command ?? null) as Json,
          viewers: (entry.attached ?? 0) as Json, opened_at: (entry.created_at ?? null) as Json, active_at: (entry.activity_at ?? null) as Json,
        }));
        return { node, status: (answer.status ?? null) as Json, limit: (answer.limit ?? null) as Json, terminals };
      }
      case 'folders': {
        const answer = await this.read(`${base}/directories${input.path ? `?path=${encodeURIComponent(input.path)}` : ''}`);
        return {
          node, path: (answer.path ?? null) as Json, parent: (answer.parent ?? null) as Json,
          folders: (answer.directories ?? []) as Json, truncated: (answer.truncated ?? false) as Json,
          default_agent: (answer.agent ?? null) as Json, agents: (answer.agents ?? []) as Json,
        };
      }
      case 'agents': {
        const agent = input.agent ?? 'claude';
        const answer = await this.read(`${base}/agent-options?agent=${agent}&cwd=${encodeURIComponent(input.path ?? '~')}`);
        return { node, agent, options: (answer.options ?? null) as Json, error: (answer.error ?? null) as Json };
      }
      case 'installed': {
        // The Agents page's facts (ADR-0050); the variables' names are there, never their values.
        const answer = await this.read(`${base}/agents`);
        const state = (answer.state ?? null) as { default?: string; default_kind?: string | null; agents?: Array<Record<string, unknown>> } | null;
        if (!state) return { node, agents: null, error: 'this Node cannot say' };
        return {
          node, default: (state.default ?? null) as Json, default_kind: (state.default_kind ?? null) as Json,
          agents: (state.agents ?? []).map((agent) => ({
            agent: agent.kind as Json, source: (agent.source ?? null) as Json, version: (agent.version ?? null) as Json, available: (agent.available ?? false) as Json,
            enabled: (agent.enabled ?? true) as Json, minimum: (agent.minimum ?? null) as Json, needs_update: (agent.below_minimum ?? false) as Json,
            latest: (agent.latest ?? null) as Json, updatable: (agent.updatable ?? false) as Json, boss_copy: (agent.boss_copy ?? false) as Json,
            job: (agent.job ?? null) as Json,
          })),
        };
      }
      case 'skills': {
        // What the page's skill picker lists for that agent in that folder.
        const agent = input.agent ?? 'claude';
        const answer = await this.read(`${base}/agent-skills?agent=${agent}&cwd=${encodeURIComponent(input.path ?? '~')}`);
        const skills = ((answer.skills ?? []) as Array<Record<string, unknown>>).map((skill) => ({
          id: (skill.id ?? null) as Json, name: (skill.name ?? null) as Json, does: (skill.description ?? null) as Json,
          ...(skill.argument_hint ? { arguments: skill.argument_hint as Json } : {}),
        }));
        return { node, agent, skills, error: (answer.error ?? null) as Json };
      }
      case 'updates': {
        const answer = await this.read('/api/v1/nodes');
        const found = ((answer.nodes ?? []) as Array<Record<string, unknown>>).find((n) => n.name === node) ?? {};
        const execution = ((found.report ?? {}) as { execution?: { build?: unknown; update_pending?: unknown; update_holders?: Array<{ session_id: string; reason: string }> } }).execution;
        // The Leader's own build moves with an update; its Desk follows once its interns allow.
        return {
          node, build: (found.build ?? null) as Json, hq_build: (answer.hub_build ?? null) as Json, update: (found.update ?? null) as Json,
          desk_build: (execution?.build ?? null) as Json, desk_update_pending: execution?.update_pending === true,
          ...(execution?.update_pending === true ? { desk_held_by: (execution.update_holders ?? []) as unknown as Json } : {}),
        };
      }
    }
  }

  async files(input: { node: string; path?: string; offset?: number }): Promise<Json> {
    const node = this.node(input.node);
    if (input.path && isSecretPath(input.path)) return withheld(input.path);
    const base = `/api/v1/nodes/${encodeURIComponent(node)}/files`;
    if (input.path) {
      const preview = await this.get(`${base}/preview?path=${encodeURIComponent(input.path)}`);
      const error = (preview.body?.error ?? null) as { code?: string } | null;
      if (preview.status < 400) return this.fileWindow(preview.body ?? {}, input.offset ?? 0);
      // A folder is no file to preview: list it instead.
      if (error?.code !== 'file_unsupported') return this.refusal(preview);
    }
    const listing = await this.read(`${base}${input.path ? `?path=${encodeURIComponent(input.path)}` : ''}`);
    const path = String(listing.path ?? input.path ?? '');
    if (isSecretPath(path)) return withheld(path);
    const entries = ((listing.entries ?? []) as Array<{ name: string; path: string; kind: string; size: number | null }>).map((entry) =>
      isSecretPath(entry.path) ? { name: entry.name, kind: entry.kind, withheld: true } : { name: entry.name, kind: entry.kind, size: entry.size });
    return { node, path, parent: (listing.parent ?? null) as Json, entries: entries as unknown as Json, truncated: (listing.truncated ?? false) as Json };
  }

  private fileWindow(preview: Record<string, unknown>, offset: number): Json {
    const file = (preview.file ?? {}) as { path?: string; name?: string; size?: number; kind?: string; mime?: string; modified_at?: number };
    // The Node resolved links; what it opened is what is judged.
    if (file.path && isSecretPath(file.path)) return withheld(file.path);
    const head = { path: file.path ?? null, size: file.size ?? null, kind: file.kind ?? null, modified_at: file.modified_at ?? null } as Record<string, Json>;
    if (typeof preview.text !== 'string') return { ...head, text: null, note: 'not a text file: its contents are not read' };
    const text = preview.text;
    const window = text.slice(offset, offset + FILE_WINDOW);
    const end = offset + window.length;
    return {
      ...head, offset, text: window,
      ...(end < text.length ? { more: `ask again with offset ${end}` } : preview.truncated ? { more: 'the file goes on past what can be read here' } : {}),
    };
  }

  private refusal(answer: InternalAnswer): never {
    const error = (answer.body?.error ?? {}) as { code?: string; message?: string };
    throw new ToolError(`${error.message ?? `HQ answered ${answer.status}`}${error.code ? ` (${error.code})` : ''}`);
  }

  async account(input: { aspect: AccountAspect; limit?: number; node?: string; project?: string }): Promise<Json> {
    switch (input.aspect) {
      case 'channels': {
        const answer = await this.read('/api/v1/channels');
        // The view never holds a secret's value: only whether one is saved. Labels and steps in the page's English words.
        return Promise.all(((answer.channels ?? []) as Array<Record<string, unknown>>).map(async (channel) => {
          const definition = (channel.definition ?? {}) as {
            kind?: string; fields?: Array<Record<string, unknown>>; scan?: boolean; before?: string[]; after?: string[];
          };
          const scan = definition.scan && definition.kind ? await this.get(`/api/v1/channels/${encodeURIComponent(definition.kind)}/scan`) : null;
          const scanning = (scan && scan.status < 400 ? scan.body?.scan ?? null : null) as { status?: string; expires_at?: number | null } | null;
          return {
            kind: (definition.kind ?? null) as Json, configured: (channel.configured ?? false) as Json, enabled: (channel.enabled ?? false) as Json,
            running: (channel.running ?? false) as Json, starting: (channel.starting ?? false) as Json,
            identity: (channel.identity ?? null) as Json, chat_account: (channel.operator ?? null) as Json, pinned: (channel.pinned ?? false) as Json,
            checked_at: (channel.checked_at ?? null) as Json, error: english(channel.error) ?? (channel.error ?? null) as Json,
            secret_saved: (channel.secretSet ?? null) as Json, values: (channel.values ?? null) as Json, scan: (definition.scan ?? false) as Json,
            ...(scanning ? { scan_now: { status: (scanning.status ?? null) as Json, until: (scanning.expires_at ?? null) as Json } } : {}),
            fields: (definition.fields ?? []).map((field) => ({
              name: field.name as Json, label: english(field.labelKey), secret: (field.secret ?? false) as Json, required: (field.required ?? false) as Json,
              ...(Array.isArray(field.options) ? { choices: (field.options as Array<{ value: string; labelKey?: string }>).map((option) => ({ value: option.value, label: english(option.labelKey) })) } : {}),
            })),
            setup: [...(definition.before ?? []), ...(definition.after ?? [])].map((key) => english(key)).filter((line): line is string => !!line),
          };
        })) as unknown as Json;
      }
      case 'notifications': return trimmed(await this.read('/api/v1/notifications'));
      case 'secretary': return this.secretary();
      case 'hq': {
        // HQ's own version and update first, so a long list of Leaders after it never pushes them out of what is read.
        const status = await this.read('/api/v1/status');
        const update = await this.get('/api/v1/hub/update');
        // Only a User has Leaders to bring along; the Admin's Secretary is refused the setting.
        const settings = await this.get('/api/v1/settings');
        return {
          hq_update: update.status < 400 ? (update.body as Json) : 'you may not update HQ',
          ...(settings.status < 400 ? { leaders_follow_hq_updates: (settings.body as { auto_update_leaders?: boolean }).auto_update_leaders === true } : {}),
          ...(trimmed(status) as Record<string, Json>),
        };
      }
      case 'activity': {
        // Scoped as the page's filters scope it; the scope is applied to the newest items.
        const scoped = input.node || input.project;
        const answer = await this.read(`/api/v1/events?limit=${scoped ? 300 : input.limit ?? 30}`);
        const items = ((answer.events ?? []) as Array<Record<string, unknown>>)
          .filter((frame) => (!input.node || frame.node === input.node) && (!input.project || ((frame.event ?? {}) as { project?: unknown }).project === input.project));
        return items.slice(-(input.limit ?? 30)).map(activityItem);
      }
    }
  }

  async attachment(input: { file_id: string; offset?: number }): Promise<Json> {
    const file = await this.deps.files?.read(this.userId, input.file_id);
    if (!file) throw new ToolError(`there is no file ${input.file_id}; the [Files: …] lines name them`);
    const { row, bytes } = file;
    if (isSecretPath(row.name)) return withheld(row.name);
    const head = { file_id: row.id, name: row.name, size: row.size, kind: row.image ? 'picture' : row.mime.startsWith('text/') ? 'text' : 'file' } as Record<string, Json>;
    if (!row.mime.startsWith('text/')) return { ...head, text: null, note: 'not a text file: its contents are not read' };
    const text = bytes.toString('utf8');
    const offset = input.offset ?? 0;
    const window = text.slice(offset, offset + FILE_WINDOW);
    const end = offset + window.length;
    return { ...head, offset, text: window, ...(end < text.length ? { more: `ask again with offset ${end}` } : {}) };
  }

  /**
   * The page's Help, in the language asked for, so the Secretary names buttons and views
   * as the Operator's page does; a word a line names by placeholder is filled in from the
   * same catalog, where it says one.
   */
  async help(input: { topic?: string; language?: string }): Promise<Json> {
    const language = input.language ?? 'en';
    const help = (((loadCatalog(language as Parameters<typeof loadCatalog>[0]) as Record<string, unknown>).web ?? {}) as Record<string, unknown>).help as Record<string, Record<string, unknown>> | undefined;
    if (!help) return { topics: [] };
    if (!input.topic) return { topics: Object.keys(help) };
    const topic = help[input.topic];
    if (!topic || typeof topic !== 'object') throw new ToolError(`there is no Help topic ${input.topic}; read_help without topic lists them`);
    const lines = Object.values(topic).filter((line): line is string => typeof line === 'string');
    // The commands topic goes on to the chat's own command lines, as the page's does.
    if (input.topic === 'commands') lines.push(...HELP_COMMANDS.map((key) => messageIn(language, key)).filter((line): line is string => !!line));
    return lines.map((line) => fillHelp(language, line)).join('\n') as Json;
  }

  private stepsByTodo(steps: TodoStepRow[]): Map<string, TodoStepRow[]> {
    const map = new Map<string, TodoStepRow[]>();
    for (const step of steps) map.set(step.todo_id, [...(map.get(step.todo_id) ?? []), step]);
    return map;
  }

  private stepView(step: TodoStepRow, full: boolean): Json {
    const session = step.session_id ? this.deps.state.session(step.node, step.session_id) : null;
    const error = step.start_error ? (JSON.parse(step.start_error) as { text?: string }).text ?? 'did not start' : null;
    return {
      step: step.position,
      node: step.node,
      project: step.project,
      agent: step.agent,
      approach: step.approach,
      ...(full ? { prompt: step.prompt } : {}),
      session_id: step.session_id,
      state: session ? session.state : !this.deps.store.node(step.node) ? 'node_removed' : step.session_id ? 'unknown' : error ? 'not_started' : 'starting',
      ...(error ? { start_error: error } : {}),
      done: step.done_at !== null,
    };
  }
}

export function cardView(card: AssistantCardRow): Json {
  return { card: card.number, kind: card.kind, state: card.state, ...(JSON.parse(card.body) as Record<string, Json>) };
}

/** How much of its last result read_task's own row carries: what the history entries cut at. */
const TEXT_ROW_FULL = 2_000;

/**
 * A task as the page's Interns list shows it (ADR-0039), with what is only so when it is:
 * a result the Operator has not read is new_report, not a request waiting (the page
 * shows it parked so it is seen, but nothing waits on the Operator there).
 */
function taskRow(session: HubSession, text: number): Record<string, Json> {
  const waiting = session.parked_on.length > 0 || (session.waiting_on?.length ?? 0) > 0 || !!session.plan_confirmation;
  const state = session.state === 'parked' && !waiting ? session.runtime_state ?? 'settled' : session.state;
  const row: Record<string, Json> = {
    node: session.node,
    session_id: session.session_id,
    project: session.project,
    agent: session.agent ?? null,
    state,
    title: session.title ?? null,
    origin: session.origin === 'terminal' ? 'terminal' : 'boss_agent',
    folder: session.cwd,
    last_activity_at: session.last_activity_at,
  };
  if (session.repository) row.repository = session.repository;
  const model = session.model ?? session.configured_model;
  if (model) row.model = model;
  if (session.reasoning_effort) row.effort = session.reasoning_effort;
  if (session.mode) row.mode = session.mode;
  if (session.work_mode && session.work_mode !== 'default') row.work_mode = session.work_mode;
  if (session.unread_result) row.new_report = true;
  // Older Desk code still runs this intern's agent, since a live switch carried it over.
  if (session.desk_build?.commit) row.desk_build = session.desk_build.commit.slice(0, 12);
  if (session.residency === 'cold' && state !== 'exited') row.cold = true;
  if (session.waiting_on?.length) row.waiting = [...session.waiting_on];
  if (session.plan_confirmation) row.plan_waiting = true;
  if (session.detail) row.detail = session.detail;
  if (session.stale) row.stale = true;
  if (session.recovery) row.recovery = { status: session.recovery.status, reason: session.recovery.reason };
  if (session.background && (session.background.tasks > 0 || session.background.scheduled > 0)) {
    row.background = { tasks: session.background.tasks, scheduled: session.background.scheduled };
  }
  if (session.archived_at != null) {
    row.archived_at = session.archived_at;
    if (session.archive_reason === 'empty') row.archived_as = 'empty';
  }
  if (session.last_turn) {
    const said = session.last_turn.text?.trim() ?? '';
    row.last_turn = { outcome: session.last_turn.outcome, at: session.last_turn.at, ...(said ? { text: said.length > text ? `${said.slice(0, text)}…` : said } : {}) };
  }
  return row;
}

/** As many of a list's first rows, each whole, as fit in what the model is sent of one. */
function wholeRows(rows: Json[]): Json[] {
  let size = 0;
  const end = rows.findIndex((row, index) => {
    size += JSON.stringify(row).length + 1;
    return index > 0 && size > LIST_BUDGET;
  });
  return end < 0 ? rows : rows.slice(0, end);
}

/** Where the pinned tasks stand in the page's order, in the order they were pinned. */
const PINNED = 1;

/** The page's order: what waits on the Operator, what they pinned, the new reports, the other live tasks, then ended ones. */
function rank(row: Record<string, Json>): number {
  if (row.state === 'parked') return 0;
  if (row.pinned) return PINNED;
  if (row.state === 'exited') return 4;
  return row.new_report ? 2 : 3;
}

function excerpt(row: KnowledgeRow | undefined): Json {
  if (!row?.text) return null;
  return row.text.length > KNOWLEDGE_EXCERPT ? `${row.text.slice(0, KNOWLEDGE_EXCERPT)}… (read_project_knowledge has the rest)` : row.text;
}

/**
 * The words Help lines name by placeholder, as the page fills them in: the same map as
 * `HELP_WORDS` in `web/logic.js`, so the Secretary reads the lines the Operator reads.
 */
const HELP_WORDS: Record<string, string> = {
  channels: 'web.channels.open', optional: 'web.channels.advanced', defaultProject: 'web.channels.defaultProject', waiting: 'web.waiting.title',
  allowOnce: 'bot.button.allowOnce', deny: 'bot.button.deny', allowSession: 'bot.button.allowSession', expand: 'bot.button.expand',
  thatsAll: 'bot.button.thatsAll', skip: 'bot.button.skip', decline: 'bot.button.decline', implement: 'web.task.implement',
  keepPlanning: 'web.task.keepPlanning', ranOut: 'bot.ranOutOfTime', done: 'bot.done', failed: 'bot.failed', stopped: 'bot.stopped',
  terminal: 'bot.terminal', notifications: 'web.notifications.open', settings: 'web.settings.title',
  progress: 'web.notifications.categories.progress', output: 'web.notifications.categories.output',
  agentTurns: 'web.notifications.categories.agent_turn', warnings: 'web.notifications.categories.warning',
  autoUpdate: 'web.settings.autoUpdate', autoUpdateFailed: 'web.notifications.categories.auto_update',
};
/** The chat's own command lines, which the page's Help lists under its commands topic: `HELP_COMMANDS` in `web/logic.js`. */
const HELP_COMMANDS = [
  'bot.help.new', 'bot.help.flags', 'bot.help.projects', 'files.usage', 'bot.help.status', 'bot.help.pending',
  'bot.help.decide', 'bot.help.answer', 'bot.help.cancel', 'bot.help.stop', 'settings.usage', 'bot.help.kill',
];

/** One Help line with the words it names filled in from the same catalog, as the page shows it. */
function fillHelp(language: string, line: string): string {
  return line.replace(/\{(\w+)\}/g, (whole, name: string) => (HELP_WORDS[name] ? messageIn(language, HELP_WORDS[name]!) ?? whole : whole));
}

/** A catalog key as the page's English says it; null for one that names no message. */
function english(key: unknown): string | null {
  return typeof key === 'string' ? messageIn('en', key) : null;
}

/** A dotted catalog key's message in one language's catalog, or null. */
function messageIn(language: string, key: string): string | null {
  let value: unknown = loadCatalog(language as Parameters<typeof loadCatalog>[0]);
  for (const part of key.split('.')) {
    if (!value || typeof value !== 'object') return null;
    value = (value as Record<string, unknown>)[part];
  }
  return typeof value === 'string' ? value : null;
}

function withheld(path: string): Json {
  return { path, withheld: 'a secret file: its contents never reach you' };
}

/** An answer without the fields only a page needs. */
function trimmed(body: Record<string, unknown>): Json {
  const { now: _now, ...rest } = body;
  return rest as Json;
}

/** How many points a metric's curve is cut down to: enough to see a climb or a dip, as the page's chart shows. */
const METRIC_POINTS = 24;

/** Each series of a metrics answer as lowest, average and highest use, the latest, and its curve. */
export function summariseMetrics(body: Record<string, unknown>): Json {
  const points = (body.points ?? []) as Array<Record<string, { mean: number; peak: number } | null | number>>;
  const series = (key: 'cpu' | 'memory' | 'disk'): Json => {
    const values = points.map((point) => point[key]).filter((value): value is { mean: number; peak: number } => !!value && typeof value === 'object');
    if (!values.length) return null;
    const percent = (n: number) => Math.round(n * 1000) / 10;
    // The curve, oldest first: each point the mean of an equal share of the range.
    const size = Math.ceil(values.length / METRIC_POINTS);
    const curve: number[] = [];
    for (let i = 0; i < values.length; i += size) {
      const bucket = values.slice(i, i + size);
      curve.push(percent(bucket.reduce((sum, v) => sum + v.mean, 0) / bucket.length));
    }
    return {
      lowest: percent(Math.min(...values.map((v) => v.mean))),
      average: percent(values.reduce((sum, v) => sum + v.mean, 0) / values.length),
      highest: percent(Math.max(...values.map((v) => v.peak))),
      latest: percent(values.at(-1)!.mean),
      curve,
    };
  };
  return {
    node: (body.node ?? null) as Json, range: (body.range ?? null) as Json, from: (body.from ?? null) as Json, to: (body.to ?? null) as Json,
    unit: 'percent used', cpu: series('cpu'), memory: series('memory'), disk: series('disk'),
  };
}

/** How much of what an Activity item says it carries, as the page's Activity shows it. */
const ACTIVITY_TEXT = 1_000;

/**
 * One item of Activity, with what the page's Activity shows of it: a Leader going on or
 * offline, what a turn said, how long it took and cost, how a task ended, a plan's
 * start, and who decided a request.
 */
function activityItem(frame: Record<string, unknown>): Json {
  const event = (frame.event ?? {}) as Record<string, unknown>;
  const item: Record<string, Json> = { at: (frame.received_at ?? null) as Json, node: (frame.node ?? null) as Json, type: (event.type ?? frame.t ?? null) as Json };
  if (typeof frame.online === 'boolean') item.online = frame.online;
  for (const key of ['session_id', 'project', 'title', 'state', 'outcome', 'tool_name', 'reason', 'text', 'decided_by', 'detail', 'duration_ms', 'cost_usd', 'preview', 'origin']) {
    const value = event[key];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') item[key] = typeof value === 'string' ? value.slice(0, ACTIVITY_TEXT) : value;
  }
  // A finished turn's words, as its line on the page shows them.
  const result = event.result as { text?: unknown } | undefined;
  if (result && typeof result.text === 'string') item.said = result.text.slice(0, ACTIVITY_TEXT);
  return item;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function gb(bytes: unknown): number | null {
  return typeof bytes === 'number' && Number.isFinite(bytes) ? Math.round((bytes / 1e9) * 10) / 10 : null;
}
