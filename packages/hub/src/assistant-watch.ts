import { describeError, updateFinished } from '@boss/protocol';
import type { CardDeps } from './assistant-cards.js';
import { actionsOf, finalStatus, settle } from './assistant-actions.js';
import type { ActionResult, ActionsOutcome, ActionWatch } from './assistant-actions.js';
import { knowledgeFailure, knowledgeScope } from './knowledge.js';
import type { AssistantCardRow } from './store.js';
import type { FeedFrame } from './wire.js';

/**
 * Cards whose last change finishes after the confirmation answers (ADR-0036): a Leader's
 * update, HQ's own, a Project's knowledge, a channel set up by a scan. While any is
 * running, each is looked at every few seconds, as its owner's account; once it is final
 * the card settles, once, and the Secretary is told.
 *
 * A card HQ stopped in the middle of confirming is settled at start: the change that was
 * running then may or may not have happened, and nothing is sent again.
 */

const POLL_MS = 3_000;
/** A change that has not finished by then is given up on, so a card never runs forever. */
const GIVE_UP_MS = 2 * 60 * 60_000;
const SCAN_FINAL = new Set(['saved', 'cancelled', 'expired', 'denied', 'failed']);

export class CardWatcher {
  private timer: NodeJS.Timeout | null = null;
  private checking = false;
  private stopped = false;

  constructor(private readonly deps: CardDeps, private readonly pollMs = POLL_MS) {}

  /** Settles what a stopped HQ left mid-confirmation, then watches the rest. */
  start(): void {
    this.stopped = false;
    for (const card of this.deps.store.runningAssistantCards()) {
      if (card.kind === 'actions') this.recover(card);
      // A command was running in the process that stopped: whether it finished is not known, and it is never run again (ADR-0038).
      if (card.kind === 'command') {
        settle(this.deps, card.owner_id, card, {
          status: 'failed', surface: parse(card).surface,
          actions: [{ type: 'command', status: 'unknown', key: 'web.assistant.actionUnknown', text: 'HQ restarted while it ran' }],
        }, 'settled');
      }
    }
    this.poke();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * A request answered elsewhere — on the page, in a chat, by the agent giving up — closes
   * the drafted answers still waiting to be sent for it, so no stale Send stays (ADR-0037).
   */
  onFeed(frame: FeedFrame, owner: string): void {
    if (frame.t !== 'event') return;
    const event = frame.event;
    const id = event.type === 'approval.decided' ? event.approval_id : event.type === 'plan.resolved' ? event.plan_id : null;
    if (!id) return;
    try {
      for (const card of this.deps.store.assistantCards(owner)) {
        if (card.kind !== 'answer' || card.state !== 'open') continue;
        const body = JSON.parse(card.body) as { node?: string; waiting?: { id?: string } };
        if (body.node !== frame.node || body.waiting?.id !== id) continue;
        const outcome = {
          status: 'failed', surface: 'page',
          actions: [{ type: 'answer', status: 'failed', code: 'answered_elsewhere', key: 'web.assistant.answeredElsewhere', text: 'it was answered elsewhere' }],
        };
        if (this.deps.store.closeAssistantCard(owner, card.id, 'done', outcome, null)) this.deps.assistant.cardChanged(owner, card.id);
      }
    } catch (error) {
      this.deps.logger.warn('drafted answers could not be closed', { error: describeError(error) });
    }
  }

  /** A card started running: look soon. */
  poke(): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.check();
    }, this.pollMs);
    this.timer.unref();
  }

  async check(now = Date.now()): Promise<void> {
    if (this.checking || this.stopped) return;
    this.checking = true;
    let more = false;
    try {
      for (const card of this.deps.store.runningAssistantCards()) {
        if (card.kind !== 'actions') continue;
        try {
          if (!(await this.checkCard(card, now))) more = true;
        } catch (error) {
          more = true;
          this.deps.logger.warn('a running card could not be checked', { card: card.number, error: describeError(error) });
        }
      }
    } finally {
      this.checking = false;
    }
    if (more) this.poke();
  }

  /** True once the card has settled. */
  private async checkCard(card: AssistantCardRow, now: number): Promise<boolean> {
    const outcome = parse(card);
    const index = outcome.actions.findIndex((result) => result.status === 'running');
    if (index < 0) return settle(this.deps, card.owner_id, card, { ...outcome, status: finalStatus(outcome.actions) }, 'settled') || true;
    const result = outcome.actions[index]!;
    const final = result.watch ? await this.look(card.owner_id, result.watch) : { status: 'failed' as const, code: 'lost', text: 'nothing to wait on' };
    if (!final) {
      if (now - (card.resolved_at ?? card.created_at) < GIVE_UP_MS) return false;
      outcome.actions[index] = { ...result, status: 'failed', code: 'timed_out', key: 'web.assistant.actionTimedOut', text: 'it did not finish in two hours' };
    } else {
      outcome.actions[index] = { ...result, ...final };
    }
    const done: ActionsOutcome = { ...outcome, status: finalStatus(outcome.actions) };
    settle(this.deps, card.owner_id, card, done, 'settled');
    return true;
  }

  /** Null while it is still under way; otherwise how it ended. */
  private async look(ownerId: string, watch: ActionWatch): Promise<Partial<ActionResult> | null> {
    switch (watch.kind) {
      case 'leader.update': {
        const answer = await this.deps.call(ownerId, { method: 'GET', path: `/api/v1/nodes/${encodeURIComponent(watch.node)}/updates/${encodeURIComponent(watch.update_id)}` });
        if (answer.status === 404) return { status: 'failed', code: 'lost', text: 'the update is no longer known' };
        const update = (answer.body?.update ?? {}) as { stage?: string; error_key?: string | null };
        if (!update.stage || !updateFinished(update.stage as never)) return null;
        return update.stage === 'succeeded'
          ? { status: 'done', result: { stage: 'succeeded' } }
          : { status: 'failed', code: 'update_failed', ...(update.error_key ? { key: update.error_key } : {}), text: `the update ended ${update.stage}` };
      }
      case 'agent.job': {
        const answer = await this.deps.call(ownerId, { method: 'GET', path: `/api/v1/nodes/${encodeURIComponent(watch.node)}/agents` });
        if (answer.status !== 200) return null;
        const agents = ((answer.body?.state ?? {}) as { agents?: Array<{ kind?: string; job?: { id?: string; stage?: string; error?: { key?: string } | null } | null }> }).agents ?? [];
        const job = agents.find((agent) => agent.kind === watch.agent)?.job;
        // A finished job is kept a while; one no longer there succeeded, as only success is dropped soon.
        if (!job || job.id !== watch.job_id || job.stage === 'succeeded') return { status: 'done', result: { stage: 'succeeded' } };
        if (job.stage === 'failed' || job.stage === 'cancelled') {
          return { status: 'failed', code: `agent_${job.stage}`, ...(job.error?.key ? { key: job.error.key } : {}), text: `the agent's job ended ${job.stage}` };
        }
        return null;
      }
      case 'hq.update': {
        const answer = await this.deps.call(ownerId, { method: 'GET', path: '/api/v1/hub/update' });
        const update = (answer.body?.update ?? null) as { update_id?: string; stage?: string; error_key?: string | null } | null;
        if (!update || (watch.update_id && update.update_id !== watch.update_id)) return { status: 'failed', code: 'lost', text: 'the update is no longer known' };
        if (update.stage !== 'succeeded' && update.stage !== 'failed') return null;
        return update.stage === 'succeeded'
          ? { status: 'done', result: { stage: 'succeeded' } }
          : { status: 'failed', code: 'update_failed', ...(update.error_key ? { key: update.error_key } : {}), text: 'HQ\'s update failed' };
      }
      case 'knowledge': {
        const project = (await this.deps.registry.projects(watch.node)).projects.find((p) => p.name === watch.project);
        if (!project) return { status: 'failed', code: 'lost', text: `${watch.node} no longer has that Project` };
        const row = this.deps.store.knowledge(ownerId, knowledgeScope(watch.node, project).scope);
        if (!row || row.state === 'running') return null;
        return row.state === 'ready'
          ? { status: 'done', result: { characters: row.text.length } }
          : { status: 'failed', code: 'knowledge_failed', ...(row.error ? knowledgeFailure(row) : { text: 'the task did not write it' }) };
      }
      case 'channel.scan': {
        const answer = await this.deps.call(ownerId, { method: 'GET', path: `/api/v1/channels/${encodeURIComponent(watch.channel)}/scan` });
        const scan = (answer.body?.scan ?? null) as { status?: string; error?: string | null } | null;
        if (!scan) return { status: 'failed', code: 'expired', key: 'web.channels.scan.expired', text: 'the scan ended' };
        if (!SCAN_FINAL.has(scan.status ?? '')) return null;
        return scan.status === 'saved'
          ? { status: 'done', result: { saved: true } }
          : { status: 'failed', code: `scan_${scan.status}`, ...(scan.error ? { key: scan.error } : {}), text: `the scan ended ${scan.status}` };
      }
    }
  }

  /**
   * A card HQ stopped while confirming: the change that was being made may have
   * happened or not, and those after it never ran. One whose change finishes later
   * keeps waiting on it.
   */
  private recover(card: AssistantCardRow): void {
    const outcome = parse(card);
    if (outcome.actions.some((result) => result.status === 'running')) return;
    const pending = outcome.actions.findIndex((result) => result.status === 'pending');
    if (pending < 0) {
      settle(this.deps, card.owner_id, card, { ...outcome, status: finalStatus(outcome.actions) }, 'confirmed');
      return;
    }
    outcome.actions[pending] = { ...outcome.actions[pending]!, status: 'unknown', key: 'web.assistant.actionUnknown', text: 'HQ restarted while this ran' };
    for (let rest = pending + 1; rest < outcome.actions.length; rest++) outcome.actions[rest] = { ...outcome.actions[rest]!, status: 'skipped' };
    settle(this.deps, card.owner_id, card, { ...outcome, status: finalStatus(outcome.actions) }, 'confirmed');
  }
}

function parse(card: AssistantCardRow): ActionsOutcome {
  const stored = card.outcome ? JSON.parse(card.outcome) as Partial<ActionsOutcome> : {};
  const actions = stored.actions ?? actionsOf(card).map((action) => ({ type: action.type, status: 'pending' as const }));
  return { status: 'running', surface: stored.surface ?? 'page', actions };
}
