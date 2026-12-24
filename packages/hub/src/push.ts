import type { ApprovalOutcome, ApprovalSummary, ControlEvent, Logger, NotificationCategory, ParkKind } from '@boss/protocol';
import { abbreviateSessionId, describeError, NotificationGate, projectDisplayName, requestCategory, sessionLabel, turnCompletion } from '@boss/protocol';
import { english, type BossTranslator } from '@boss/i18n';
import { notificationFilter } from './notifications.js';
import type { PushItem } from './push-stream.js';
import type { HubState } from './state.js';
import type { DeviceRow, HubStore } from './store.js';

/**
 * Push notifications to the phone apps.
 *
 * The Android app holds its own connection to HQ and gets each message there
 * (`direct`, ADR-0046). The Device registry and `PushSender` are the seam an APNs or
 * FCM sender plugs into; none is written yet, so registered Devices get nothing.
 *
 * A payload could cross Apple's or Google's servers, so it carries only what a lock
 * screen needs and never `tool_input`: the command an agent wants to run can hold a
 * secret, and the app fetches the full Approval over the Client API when it is opened.
 */

export type PushKind = 'approval.requested' | 'approval.reminder' | 'approval.decided' | 'turn.completed' | 'session.settled';

export interface PushMessage {
  kind: PushKind;
  /**
   * Notifications with the same collapse id replace each other, so an Approval's
   * reminder replaces its request and its decision clears it from the lock screen.
   */
  collapse_id: string;
  node: string;
  session_id: string;
  approval_id: string | null;
  project: string | null;
  /** The tool's name only: `Bash`, `Edit`, an MCP tool. */
  tool_name: string | null;
  park_kind: ParkKind | null;
  outcome: ApprovalOutcome | null;
  expires_at: number | null;
  /** The message's category (ADR-0044), which its title also names. */
  category: NotificationCategory;
  title: string;
  body: string;
}

export interface PushSender {
  send(device: DeviceRow, message: PushMessage): Promise<void>;
}

/** Until there is an app, there is nothing to send to. Says what it would have done. */
export class NoopPushSender implements PushSender {
  constructor(private readonly logger: Logger) {}

  async send(device: DeviceRow, message: PushMessage): Promise<void> {
    this.logger.debug('push (no sender configured)', { device: device.id, kind: message.kind, collapse_id: message.collapse_id });
  }
}

export class PushDispatcher {
  private readonly i18n: BossTranslator;
  /** Each User's choice of what reaches them (ADR-0029), with who started each Turn. */
  private readonly gates = new Map<string, NotificationGate>();

  constructor(
    /** `i18n` is the language of the lock screen: hub.json's `language`, English by default. */
    private readonly deps: {
      store: HubStore;
      state: HubState;
      sender: PushSender;
      logger: Logger;
      i18n?: BossTranslator;
      /** The connections the User's apps hold to HQ (ADR-0046). */
      direct?: { publish(owner: string, message: PushMessage): void };
    },
  ) {
    this.i18n = deps.i18n ?? english;
  }

  /**
   * Called for each live event, after the state has taken it in. Never for a Node's
   * inventory on reconnect: a picture being corrected is not news, and pushing it
   * would re-ring every phone for every Approval each time a Node's network blinks.
   */
  handle(node: string, owner: string, e: ControlEvent): void {
    const gate = this.gateFor(owner);
    gate.observe(e, node);
    const category = gate.category(e, node);
    // An intern reporting in while its own work goes on has finished nothing a phone could announce (ADR-0052).
    if (category === null || category === 'progress') return;
    const unlabelled = this.messageFor(node, e, gate.running(e, node));
    if (!unlabelled) return;
    // A decision clears its Approval from every other phone, whatever the User muted.
    if (e.type !== 'approval.decided' && !gate.allows(category)) return;
    const message = this.labelled(unlabelled, category);
    // Only the phones of the User whose Node it is, and none while they are disabled.
    if (this.deps.store.user(owner)?.disabled_at !== null) return;
    this.deps.direct?.publish(owner, message);
    const devices = this.deps.store.listDevices(owner);
    for (const device of devices) {
      this.deps.sender.send(device, message).catch((error: unknown) => {
        this.deps.logger.warn('push failed', { device: device.id, kind: message.kind, error: describeError(error) });
      });
    }
  }

  /**
   * Every request still waiting on `owner`, as its own push would show it, for a phone
   * that connects now: it may have been away when the request was made. `owns` says
   * whether HQ's picture of a Leader is this User's, as a reused name may not be yet.
   */
  pending(owner: string, owns: (node: string) => boolean): PushItem[] {
    if (this.deps.store.user(owner)?.disabled_at !== null) return [];
    const gate = this.gateFor(owner);
    const items: PushItem[] = [];
    for (const { name } of this.deps.store.listNodes(owner)) {
      if (!owns(name)) continue;
      for (const approval of this.deps.state.approvals(name)) {
        const category = requestCategory(approval.kind);
        if (!gate.allows(category)) continue;
        items.push({ at: approval.requested_at, message: this.labelled(this.requestMessage(name, approval), category) });
      }
    }
    return items;
  }

  /** The message with its category, whose name also starts the title (ADR-0044). */
  private labelled(unlabelled: Omit<PushMessage, 'category'>, category: NotificationCategory): PushMessage {
    const label = this.i18n.t('common.categoryLabel', { name: this.i18n.t(`web.notifications.categories.${category}`) });
    return { ...unlabelled, category, title: `${label} ${unlabelled.title}` };
  }

  /** A request's own push, from the event that made it or from HQ's picture of it. */
  private requestMessage(
    node: string,
    request: Pick<ApprovalSummary, 'approval_id' | 'session_id' | 'project' | 'kind' | 'tool_name' | 'expires_at'>,
  ): Omit<PushMessage, 'category'> {
    const { t } = this.i18n;
    return {
      node,
      kind: 'approval.requested',
      collapse_id: `${node}:${request.approval_id}`,
      session_id: request.session_id,
      approval_id: request.approval_id,
      project: request.project,
      tool_name: request.tool_name,
      park_kind: request.kind,
      outcome: null,
      expires_at: request.expires_at,
      title: t('push.title', { what: t(`push.${request.kind}`), node }),
      body: `${projectDisplayName(request.project, this.deps.state.session(node, request.session_id)?.cwd)}: ${request.tool_name}`,
    };
  }

  private gateFor(owner: string): NotificationGate {
    let gate = this.gates.get(owner);
    if (!gate) {
      gate = new NotificationGate(notificationFilter(this.deps.store, owner));
      this.gates.set(owner, gate);
    }
    return gate;
  }

  /** What a lock screen shows of `e`, before `handle` names its category. `running` is what goes on after a completion. */
  messageFor(node: string, e: ControlEvent, running = 0): Omit<PushMessage, 'category'> | null {
    const { t, has } = this.i18n;
    const blank = {
      node,
      approval_id: null,
      project: null,
      tool_name: null,
      park_kind: null,
      outcome: null,
      expires_at: null,
    };
    // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- Only events that require the user's attention produce a push.
    switch (e.type) {
      case 'approval.requested':
        return this.requestMessage(node, e);
      case 'approval.reminder': {
        const approval = this.deps.state.approval(node, e.approval_id);
        return {
          ...blank,
          kind: e.type,
          collapse_id: `${node}:${e.approval_id}`,
          session_id: e.session_id,
          approval_id: e.approval_id,
          project: approval?.project ?? null,
          tool_name: approval?.tool_name ?? null,
          park_kind: approval?.kind ?? null,
          expires_at: e.expires_at,
          title: t('push.stillWaiting', { node }),
          body: approval ? `${projectDisplayName(approval.project, this.deps.state.session(node, approval.session_id)?.cwd)}: ${approval.tool_name}` : t('push.stillWaitingBody'),
        };
      }
      case 'approval.decided':
        return {
          ...blank,
          kind: e.type,
          collapse_id: `${node}:${e.approval_id}`,
          session_id: e.session_id,
          approval_id: e.approval_id,
          outcome: e.outcome,
          title: t('push.resolved', { node }),
          // The outcome as the Operator would say it; the raw value is in `outcome`.
          body: has(`common.outcome.${e.outcome}`) ? t(`common.outcome.${e.outcome}`) : e.outcome,
        };
      case 'turn.completed':
      case 'session.settled': {
        const session = this.deps.state.session(node, e.session_id);
        const completed = turnCompletion(e, session?.origin);
        if (!completed) return null;
        const project = session?.project ?? null;
        const label = session ? sessionLabel(session.session_id, session.project, session.title || t('common.unnamedSession', { id: abbreviateSessionId(session.session_id) }), session.cwd) : e.session_id;
        return {
          ...blank,
          kind: e.type,
          collapse_id: `${node}:${e.session_id}`,
          session_id: e.session_id,
          project,
          title: t(completed.interrupted ? 'push.stopped' : completed.is_error ? 'push.failed' : 'push.done', { node }),
          body: running > 0 ? `${label} · ${t('common.stillRunning', { count: running })}` : label,
        };
      }
      default:
        return null;
    }
  }
}
