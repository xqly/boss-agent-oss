import {
  createLinkPair,
  describeError,
  event,
  newRequestId,
  type ApprovalSummary,
  type ControlCommand,
  type ControlEvent,
  type DaemonSideLink,
  type Logger,
  type SessionSummary,
  type UpstreamSideLink,
} from '@boss/protocol';
import { english, type MessageKey } from '@boss/i18n';
import type { EventFeed } from './feed.js';
import { NodeOfflineError, type NodeRegistry } from './registry.js';
import type { HubState } from './state.js';
import type { HubStore } from './store.js';

/**
 * Presents one User's fleet as a Control link, so an existing upstream can run on the
 * Hub. Platform rendering and transport stay in the upstream; routing stays here.
 *
 * Projects are `node/project`. Session and Approval ids are `local-id~node`: short
 * enough for constrained controls, reversible without a routing database, and stable
 * across Hub restarts. Every command rechecks the User and the Node's current owner.
 */
export interface HubControlLinkOptions {
  userId: string;
  store: HubStore;
  registry: NodeRegistry;
  state: HubState;
  feed: EventFeed;
  logger: Logger;
  queryTimeoutMs?: number;
}

export class HubControlLink {
  readonly link: UpstreamSideLink;
  private readonly output: DaemonSideLink;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly options: HubControlLinkOptions) {
    const pair = createLinkPair({
      onHandlerError: (error) => options.logger.error(english.t('hubConfig.handlerFailed'), { error: describeError(error) }),
    });
    this.link = pair.upstream;
    this.output = pair.daemon;
    this.output.onMessage((c) => {
      void this.receive(c).catch((error: unknown) => {
        if (this.link.closed) return;
        if (error instanceof NodeOfflineError) return this.notice(c, 'notice.hubNodeOffline', { node: error.node });
        options.logger.warn(english.t('hubConfig.commandFailed'), { type: c.type, error: describeError(error) });
        this.notice(c, 'notice.hubQueryFailed', {
          node: 'session_id' in c ? targetOf(c.session_id)?.node ?? '' : '',
          command: c.type,
        });
      });
    });
  }

  /** Start after the upstream has retired its old controls and subscribed. */
  start(): void {
    if (this.unsubscribe || this.link.closed) return;
    this.unsubscribe = this.options.feed.subscribe((frame, owner) => {
      if (owner !== this.options.userId || !this.active()) return;
      if (frame.t === 'event') {
        if (frame.historical) return;
        if (this.owns(frame.node)) this.output.send(this.relay(frame.node, frame.event));
      } else {
        // Reconnects and read receipts refresh the Connector's inventory, including
        // attention cleared by another page without changing the Node's lifecycle.
        this.inventory(newRequestId(), true);
      }
    });
    this.inventory(newRequestId(), true);
  }

  close(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.output.close();
  }

  private active(): boolean {
    const user = this.options.store.user(this.options.userId);
    return user?.role === 'user' && user.disabled_at === null;
  }

  private owns(node: string): boolean {
    return this.options.store.node(node)?.owner_id === this.options.userId;
  }

  private async receive(c: ControlCommand): Promise<void> {
    if (this.link.closed) return;
    if (!this.active()) return this.notice(c, 'notice.hubAccessDenied');
    // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- Fleet queries are answered here; remaining commands are relayed below.
    switch (c.type) {
      case 'inventory.query':
        return this.inventory(c.request_id, c.include_exited === true);
      case 'projects.query':
        return this.projects(c);
      case 'node.update':
      case 'node.update.query':
        return this.notice(c, 'nodeUpdate.unsupported');
      case 'node.query':
        // A fleet has no single host report. The inventory carries every Node's.
        return this.notice(c, 'notice.hubReports');
      case 'files.query':
        this.output.send(event({ type: 'files.result', request_id: c.request_id, result: { op: 'error', error: 'invalid' } }));
        return;
      case 'attachment.put':
        // A file is stored on one Node; the API sends it to the Node a message is for.
        this.output.send(event({ type: 'attachment.result', request_id: c.request_id, result: { status: 'error', error: 'unavailable' } }));
        return;
      case 'logs.query':
        // Service logs belong to one machine; the API reads them from an addressed Node.
        this.output.send(event({ type: 'logs.result', request_id: c.request_id, result: { error: 'unavailable' } }));
        return;
      case 'exec.run':
        // A command runs only for a Proposal confirmed through HQ (ADR-0038), never from a chat.
        this.output.send(event({ type: 'exec.result', request_id: c.request_id, result: { status: 'refused', error: 'disabled' } }));
        return;
      case 'agents.query':
      case 'agents.change':
        // A Leader's agents are kept from HQ's page and API, one addressed Leader at a time (ADR-0050).
        this.output.send(event({ type: 'agents.result', request_id: c.request_id, state: null, error: { key: 'agentConfig.unavailable', params: {} } }));
        return;
      case 'directories.query':
      case 'project.add':
      case 'project.remove':
      case 'directory.create':
        return this.notice(c, 'notice.hubFolderNodeRequired');
      case 'shells.query':
      case 'shell.open':
      case 'shell.close':
      case 'shell.attach':
      case 'shell.input':
      case 'shell.resize':
      case 'shell.ack':
      case 'shell.detach':
        // A Shell is opened and typed into only on the Hub's page (ADR-0024), never from chat.
        return this.notice(c, 'notice.hubShellsWebOnly');
      case 'search.query':
        // Searching is the page's and the Secretary's, one addressed Leader at a time (ADR-0061).
        this.output.send(event({ type: 'search.result', request_id: c.request_id, hits: [], more: false }));
        return;
      case 'agent.skills.query':
        this.output.send(event({ type: 'agent.skills.result', request_id: c.request_id, agent: c.agent, skills: [], error: true }));
        return;
      case 'agent.options.query':
        // Configuration discovery needs an explicitly addressed Node on the API.
        this.output.send(event({ type: 'agent.options.result', request_id: c.request_id, agent: c.agent, options: null, error: true }));
        return;
      case 'sessions.query': {
        const nodes = this.options.registry.nodes(this.options.userId).filter((node) => node.online);
        const replies = await Promise.allSettled(nodes.map(async (node) => ({
          node: node.name,
          result: await this.options.registry.query(node.name, { kind: 'sessions', limit: c.limit }, this.options.queryTimeoutMs ?? 4_000),
        })));
        if (this.link.closed || !this.active()) return;
        const sessions: SessionSummary[] = [];
        for (let index = 0; index < replies.length; index++) {
          const reply = replies[index]!;
          if (reply.status === 'fulfilled' && this.owns(reply.value.node)) {
            sessions.push(...reply.value.result.sessions.map((session) => this.session(reply.value.node, session)));
          } else if (reply.status === 'rejected') {
            this.notice({ ...c, request_id: '' }, 'notice.hubQueryFailed', { node: nodes[index]!.name, command: c.type });
          }
        }
        sessions.sort((a, b) => b.created_at - a.created_at);
        this.output.send(event({ type: 'sessions.result', request_id: c.request_id, sessions: c.limit === null ? sessions : sessions.slice(0, c.limit) }));
        return;
      }
      case 'session.create': {
        if (c.project === null || c.cwd != null) return this.notice(c, 'notice.hubProjectRequired');
        const slash = c.project.indexOf('/');
        const node = c.project.slice(0, slash);
        const project = c.project.slice(slash + 1);
        if (slash <= 0 || !project || !this.owns(node)) return this.notice(c, 'notice.hubProjectRequired');
        return this.deliver(node, { ...c, project });
      }
      default: {
        const target = targetOf(c.session_id);
        if (!target || !this.owns(target.node)) return this.notice(c, 'notice.noSuchSession', { id: c.session_id });
        const { node, id: sessionId } = target;
        if (c.type === 'prompt.submit' && (c.model != null || c.reasoning_effort != null)
          && !this.options.registry.supports(node, 'prompt.settings')) return this.notice(c, this.missing(node, 'settings.unsupported'));
        if (c.type === 'session.settings.query' || c.type === 'session.settings.update') {
          if (!this.options.registry.supports(node, 'session.settings')) return this.notice(c, this.missing(node, 'settings.unsupported'));
          if (c.type === 'session.settings.query') {
            const waiting = this.options.registry.waitFor<ControlEvent>(node, (e) => (e.type === 'session.settings.result' || e.type === 'notice') && e.request_id === c.request_id ? e : undefined, this.options.queryTimeoutMs ?? 4_000);
            this.options.registry.send(node, { ...c, session_id: sessionId });
            const reply = await waiting;
            if (this.link.closed || !this.active() || !this.owns(node)) return;
            if (reply?.type === 'session.settings.result') this.output.send(this.relay(node, reply));
            else if (!reply) this.notice(c, 'settings.pending');
            return;
          }
          if (c.type === 'session.settings.update' && c.interrupt_turn_id) {
            const turn = targetOf(c.interrupt_turn_id);
            if (!turn || turn.node !== node) return this.notice(c, 'settings.conflict');
            return this.deliver(node, { ...c, session_id: sessionId, interrupt_turn_id: turn.id });
          }
        }
        if (c.type === 'history.query') {
          const result = await this.options.registry.query(node, { kind: 'history', sessionId }, this.options.queryTimeoutMs ?? 4_000);
          if (this.link.closed || !this.active() || !this.owns(node)) return;
          this.output.send({
            ...result,
            request_id: c.request_id,
            session_id: c.session_id,
            session: result.session ? this.session(node, result.session) : null,
            entries: result.entries.map((entry) => ({
              ...entry,
              ...('plan_id' in entry ? { plan_id: qualified(node, entry.plan_id) } : {}),
              ...('approval_id' in entry ? { approval_id: qualified(node, entry.approval_id) } : {}),
              ...('turn_id' in entry ? { turn_id: qualified(node, entry.turn_id) } : {}),
            })),
          });
          return;
        }
        if (c.type === 'plan.respond') {
          const plan = targetOf(c.plan_id);
          if (!plan || plan.node !== node) return this.notice(c, 'notice.planUnsupported');
          if (!this.options.registry.supports(node, 'session.plan')) return this.notice(c, this.missing(node, 'notice.planUnsupported'));
          return this.deliver(node, { ...c, session_id: sessionId, plan_id: plan.id, decided_by: this.identity(c.decided_by) });
        }
        if (c.type === 'approval.decide' || c.type === 'approval.cancel') {
          const approval = targetOf(c.approval_id);
          if (!approval || approval.node !== node) return this.notice(c, 'notice.approvalGone', { id: c.approval_id });
          if (!this.options.registry.isOnline(node)) return this.notice(c, 'notice.hubNodeOffline', { node });
          const pending = this.options.state.approval(node, approval.id);
          if (!pending || pending.session_id !== sessionId) {
            this.notice(c, 'notice.approvalGone', { id: c.approval_id });
            this.inventory(newRequestId(), true);
            return;
          }
          return this.deliver(node, { ...c, session_id: sessionId, approval_id: approval.id, decided_by: this.identity(c.decided_by) });
        }
        this.deliver(node, {
          ...c,
          session_id: sessionId,
          ...('decided_by' in c ? { decided_by: this.identity(c.decided_by) } : {}),
        });
      }
    }
  }

  private identity(from: string): string {
    const user = this.options.store.user(this.options.userId)!;
    return `hub:${user.username}:${from}`;
  }

  private deliver(node: string, c: ControlCommand): void {
    if (c.command_id && (c.type === 'session.settings.update' || c.type === 'prompt.submit')) {
      // A durable retry may have only a receipt: the original event was already delivered.
      void this.options.registry.waitFor<ControlEvent>(node,
        (e) => e.type === 'command.ack' && e.command_id === c.command_id ? e : undefined, this.options.queryTimeoutMs ?? 4_000)
        .then((receipt) => { if (receipt && !this.link.closed && this.active() && this.owns(node)) this.output.send(receipt); });
    }
    try {
      this.options.registry.send(node, c);
    } catch (error) {
      if (!(error instanceof NodeOfflineError)) throw error;
      this.notice(c, 'notice.hubNodeOffline', { node });
    }
  }

  private inventory(requestId: string, includeExited: boolean): void {
    if (!this.active()) return;
    const nodes = this.options.registry.nodes(this.options.userId);
    this.output.send(event({
      type: 'inventory.result',
      request_id: requestId,
      nodes: nodes.map(({ name, online, report }) => ({ name, online, report })),
      sessions: nodes.filter(({ name }) => this.options.registry.ownsState(name, this.options.userId))
        .flatMap(({ name, online }) => this.options.state.sessions(name, { includeExited })
          .map((session) => ({ ...this.session(name, session), stale: !online }))),
      approvals: nodes.filter(({ name }) => this.options.registry.ownsState(name, this.options.userId))
        .flatMap(({ name, online }) => this.options.state.approvals(name)
          .map((approval) => ({ ...this.approval(name, approval), stale: !online }))),
    }));
  }

  private async projects(c: Extract<ControlCommand, { type: 'projects.query' }>): Promise<void> {
    const nodes = this.options.registry.nodes(this.options.userId).filter((node) => node.online);
    const replies = await Promise.allSettled(nodes.map((node) => this.options.registry.askProjects(node.name, this.options.queryTimeoutMs ?? 4_000)));
    if (this.link.closed || !this.active()) return;
    const projects: Extract<ControlEvent, { type: 'projects.result' }>['projects'] = [];
    const agents = new Set<string>();
    const modes: Record<string, string[]> = {};
    const modeDefaults = new Map<string, string>();
    const defaultConflicts = new Set<string>();
    for (let index = 0; index < replies.length; index++) {
      const reply = replies[index]!;
      const node = nodes[index]!.name;
      if (!this.owns(node)) continue;
      if (reply.status === 'rejected') {
        this.notice({ ...c, request_id: '' }, 'notice.hubQueryFailed', { node, command: c.type });
        continue;
      }
      projects.push(...reply.value.projects.map((project) => ({ ...project, name: projectName(node, project.name) })));
      for (const agent of reply.value.agents ?? []) agents.add(agent);
      for (const [agent, names] of Object.entries(reply.value.modes ?? {})) {
        modes[agent] = [...new Set([...(modes[agent] ?? []), ...names])];
      }
      const offered = new Set([
        ...(reply.value.agents ?? []),
        ...Object.keys(reply.value.modes ?? {}),
        ...reply.value.projects.map((project) => project.agent ?? 'claude'),
      ]);
      for (const agent of offered) {
        const managed = reply.value.mode_defaults?.[agent];
        const known = modeDefaults.get(agent);
        if (!managed || known && known !== managed) defaultConflicts.add(agent);
        else if (!known) modeDefaults.set(agent, managed);
      }
    }
    for (const agent of defaultConflicts) modeDefaults.delete(agent);
    this.output.send(event({
      type: 'projects.result', request_id: c.request_id, projects, agents: [...agents], modes,
      mode_defaults: Object.fromEntries(modeDefaults),
    }));
  }

  private session(node: string, session: SessionSummary): SessionSummary & { stale?: boolean } {
    return {
      ...session,
      session_id: qualified(node, session.session_id),
      project: projectName(node, session.project),
      parked_on: session.parked_on.map((id) => qualified(node, id)),
      ...(session.plan_confirmation ? { plan_confirmation: { ...session.plan_confirmation, plan_id: qualified(node, session.plan_confirmation.plan_id), turn_id: session.plan_confirmation.turn_id ? qualified(node, session.plan_confirmation.turn_id) : null } } : {}),
    };
  }

  private approval(node: string, approval: ApprovalSummary): ApprovalSummary & { stale?: boolean } {
    return {
      ...approval,
      approval_id: qualified(node, approval.approval_id),
      session_id: qualified(node, approval.session_id),
      project: projectName(node, approval.project),
    };
  }

  private relay(node: string, e: ControlEvent): ControlEvent {
    if (e.type === 'project.added' || e.type === 'project.removed') return e;
    const result = {
      ...e,
      source: node,
      ...((e.type === 'session.settings.result' || e.type === 'session.settings.updated') ? { settings: { ...e.settings, session: this.session(node, e.settings.session), active_turn_id: e.settings.active_turn_id ? qualified(node, e.settings.active_turn_id) : null } } : {}),
      ...('session_id' in e && e.session_id !== null ? { session_id: qualified(node, e.session_id) } : {}),
      ...('approval_id' in e ? { approval_id: qualified(node, e.approval_id) } : {}),
      ...(('session' in e && e.session && (e.type.startsWith('plan.') || e.type === 'session.recovery')) ? { session: this.session(node, e.session) } : {}),
      ...('plan_id' in e ? { plan_id: qualified(node, e.plan_id) } : {}),
      ...(('plan' in e && (e.type === 'plan.ready' || e.type === 'plan.updated')) ? { plan: { ...e.plan, plan_id: qualified(node, e.plan.plan_id), turn_id: e.plan.turn_id ? qualified(node, e.plan.turn_id) : null } } : {}),
      ...('turn_id' in e && typeof e.turn_id === 'string' ? { turn_id: qualified(node, e.turn_id) } : {}),
      ...('project' in e ? { project: projectName(node, e.project) } : {}),
    };
    if (result.type === 'notice') {
      const params = { ...result.params };
      if (typeof params.id === 'string' && ['notice.approvalGone', 'notice.noSuchSession', 'notice.decisionNotOffered'].includes(result.key ?? '')) {
        params.id = qualified(node, params.id);
      }
      if (typeof params.name === 'string' && result.key === 'notice.noSuchProject') params.name = projectName(node, params.name);
      result.params = params;
    }
    return result;
  }

  /** What a Node without a feature needs: nothing more when its Runtime has yet to take a staged update. */
  private missing(node: string, key: MessageKey): MessageKey {
    return this.options.registry.updatePending(node) ? 'nodeUpdate.pending' : key;
  }

  private notice(c: ControlCommand, key: MessageKey, params: Record<string, string | number> = {}): void {
    this.output.send(event({
      type: 'notice',
      level: 'warn',
      session_id: 'session_id' in c ? c.session_id : null,
      request_id: 'request_id' in c ? c.request_id ?? null : null,
      text: english.t(key, params),
      key,
      params,
    }));
  }
}

function qualified(node: string, id: string): string {
  return `${id}~${node}`;
}

function projectName(node: string, project: string): string {
  return `${node}/${project}`;
}

function targetOf(id: string): { node: string; id: string } | null {
  const at = id.lastIndexOf('~');
  return at > 0 && at < id.length - 1 ? { node: id.slice(at + 1), id: id.slice(0, at) } : null;
}
