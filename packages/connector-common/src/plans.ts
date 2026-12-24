import { command, newRequestId, type ControlEvent, type KeyValueStore, type PlanConfirmation, type PlanAction, type UpstreamSideLink } from '@boss/protocol';
import type { BossTranslator } from '@boss/i18n';

export interface IncomingPlan {
  session_id: string;
  plan: PlanConfirmation;
  text: string;
  /** The line its agent said right before it, which its card carries (ADR-0052). */
  said?: string;
}

/** Shared version checks, recovery and explicit text commands for every channel. */
export class PlanInbox {
  private readonly plans = new Map<string, IncomingPlan>();
  private readonly submitting = new Set<string>();
  private readonly actions = new Map<string, string>();
  private readonly continuing = new Set<string>();
  private readonly feedback = new Map<string, string>();

  constructor(private readonly deps: {
    link: UpstreamSideLink;
    store: KeyValueStore;
    i18n: BossTranslator;
    actor(): string;
    show(plan: IncomingPlan): Promise<void>;
    close(plan: IncomingPlan, message: string): Promise<void>;
    say(text: string): Promise<unknown>;
  }) {
    try {
      for (const value of JSON.parse(deps.store.get('plan_inbox') ?? '[]')) {
        if (typeof value?.plan?.plan_id === 'string' && typeof value.session_id === 'string' && typeof value.text === 'string') {
          this.plans.set(value.plan.plan_id, value);
        }
      }
    } catch { /* A new inventory repairs optional cached channel state. */ }
  }

  private save(): void { this.deps.store.set('plan_inbox', JSON.stringify([...this.plans.values()].slice(-200))); }

  /** `said` is what the agent said right before a plan it has just made ready. */
  async handle(e: ControlEvent, said: string | null = null): Promise<boolean> {
    if (e.type === 'inventory.result') {
      const ids = new Set<string>();
      for (const session of e.sessions) {
        const plan = session.plan_confirmation;
        if (!plan) continue;
        ids.add(plan.plan_id);
        const offline = session.stale === true;
        const known = this.plans.get(plan.plan_id);
        await this.remember({ session_id: session.session_id, plan: offline ? { ...plan, capabilities: { execute: false, feedback: false } } : plan,
          text: known?.text ?? plan.preview, ...(known?.said ? { said: known.said } : {}) });
      }
      for (const id of [...this.plans.keys()]) if (!ids.has(id)) await this.remove(id, this.deps.i18n.t('plan.outcome.unavailable'));
      return false;
    }
    if (e.type === 'plan.ready' || e.type === 'plan.updated') {
      if (e.plan.state !== 'submitting' && !(e.plan.state === 'editing' && this.submitting.has(e.plan.plan_id) && !this.continuing.has(e.plan.plan_id))) {
        this.submitting.delete(e.plan.plan_id);
        for (const [request, id] of this.actions) if (id === e.plan.plan_id) this.actions.delete(request);
      }
      const known = this.plans.get(e.plan.plan_id);
      const line = said ?? known?.said;
      const rendering = this.remember({ session_id: e.session_id, plan: e.plan, text: e.plan_text ?? known?.text ?? e.plan.preview, ...(line ? { said: line } : {}) });
      if (e.plan.state === 'editing') {
        this.continuing.delete(e.plan.plan_id);
        const text = this.feedback.get(e.plan.plan_id);
        this.feedback.delete(e.plan.plan_id);
        if (text) await this.respond(e.plan.plan_id, 'revise', text);
      }
      await rendering;
      return true;
    }
    if (e.type === 'plan.resolved') {
      await this.remove(e.plan_id, this.deps.i18n.t(`plan.outcome.${e.outcome}`));
      return true;
    }
    if (e.type === 'notice' && e.request_id && this.actions.has(e.request_id)) {
      const id = this.actions.get(e.request_id)!;
      this.actions.delete(e.request_id);
      this.submitting.delete(id);
      this.continuing.delete(id);
      this.feedback.delete(id);
      return false;
    }
    return false;
  }

  private async remember(value: IncomingPlan): Promise<void> {
    const id = value.plan.plan_id;
    const previous = this.plans.get(id);
    this.plans.set(id, value);
    this.save();
    if (!previous || JSON.stringify(previous) !== JSON.stringify(value)) await this.deps.show(value);
  }

  private async remove(id: string, message: string): Promise<void> {
    this.submitting.delete(id);
    this.continuing.delete(id);
    this.feedback.delete(id);
    for (const [request, plan] of this.actions) if (plan === id) this.actions.delete(request);
    const value = this.plans.get(id);
    if (!value) return;
    this.plans.delete(id);
    this.save();
    await this.deps.close(value, message);
  }

  async respond(id: string, action: PlanAction, text?: string): Promise<void> {
    const value = this.plans.get(id);
    if (!value || (action === 'execute' && value.plan.state !== 'pending')) return void await this.deps.say(this.deps.i18n.t('notice.planGone'));
    if (this.submitting.has(id)) {
      if (action === 'revise' && this.continuing.has(id) && text?.trim() && !this.feedback.has(id)) this.feedback.set(id, text);
      return;
    }
    if (action === 'execute' ? !value.plan.capabilities.execute : !value.plan.capabilities.feedback) return void await this.deps.say(this.deps.i18n.t('notice.planUnavailable'));
    this.submitting.add(id);
    if (action === 'continue_planning') this.continuing.add(id);
    const requestId = newRequestId();
    this.actions.set(requestId, id);
    this.deps.link.send(command({ type: 'plan.respond', session_id: value.session_id, plan_id: id, action, ...(text ? { text } : {}), decided_by: this.deps.actor(), request_id: requestId }));
  }

  /** No implicit current task: text always names the exact plan version. */
  async text(verb: string | null, argument: string): Promise<boolean> {
    const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(argument.trim());
    const id = match?.[1];
    if (!id?.startsWith('plan-') || !['/approve', '/answer'].includes(verb ?? '')) return false;
    await this.respond(id, verb === '/approve' ? 'execute' : match?.[2]?.trim() ? 'revise' : 'continue_planning', match?.[2]);
    return true;
  }

  async showPending(): Promise<number> {
    const values = this.pending();
    if (values.length) {
      await this.deps.say(this.deps.i18n.t('plan.pendingHeader', { count: values.length }));
      for (const value of values) await this.deps.show(value);
    }
    return values.length;
  }

  pending(): IncomingPlan[] { return [...this.plans.values()].filter((value) => value.plan.state === 'pending'); }
}
