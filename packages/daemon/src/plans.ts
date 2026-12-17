import { event, newApprovalId, type ControlEvent, type PlanConfirmation, type PlanOutcome, type PlanRespondCommand, type SessionSummary } from '@boss/protocol';
import type { EventLog } from './eventlog.js';

interface RecordOfPlan {
  plan: PlanConfirmation;
  source: string;
  text: string;
  approvalId: string | null;
  outcome: PlanOutcome | null;
  decidedBy: string | null;
  /** A continued request must not be answered by a late Execute tap. */
  continued: boolean;
  /** Older managed snapshots could be inferred from mode alone. */
  explicit?: true;
}

export class PlanError extends Error {
  readonly params = {};
  constructor(readonly key: 'notice.planGone' | 'notice.planUnavailable' | 'notice.planBusy' | 'notice.planFeedbackEmpty') { super(key); }
}

/** The Node owns the choice; a browser or a channel only renders its snapshot. */
export class PlanRegistry {
  private readonly store;
  private readonly records = new Map<string, RecordOfPlan>();
  private readonly busy = new Set<string>();

  constructor(private readonly deps: {
    log: EventLog;
    emit(e: ControlEvent): void;
    session(id: string): SessionSummary | undefined;
    available(id: string, approvalId: string | null): boolean;
    deliver(id: string, record: { turnId: string | null; approvalId: string | null }, text: string, execute: boolean, requestId: string, decidedBy: string, commandId?: string, skill?: import('@boss/protocol').SkillSelection): Promise<void>;
  }) { this.store = deps.log.keyValueStore('session_plans'); }

  private read(id: string): RecordOfPlan | undefined {
    if (!this.records.has(id)) {
      try {
        const value = JSON.parse(this.store.get(id) ?? 'null') as RecordOfPlan | null;
        if (value && typeof value.source === 'string' && typeof value.plan?.plan_id === 'string' && typeof value.text === 'string'
          && ['pending', 'editing', 'submitting'].includes(value.plan.state)) {
          // A delivery whose acknowledgement was lost is never retried automatically.
          this.records.set(id, value);
        }
      } catch { /* A damaged optional snapshot cannot create an executable choice. */ }
    }
    return this.records.get(id);
  }

  snapshot(id: string): PlanConfirmation | null {
    const record = this.read(id);
    if (!record || record.outcome) return null;
    const available = !this.busy.has(id) && record.plan.state !== 'submitting' && this.deps.available(id, record.approvalId);
    return { ...record.plan, capabilities: { execute: available && !record.continued, feedback: available } };
  }

  ready(id: string, source: string, turnId: string | null, text: string, approvalId: string | null = null, expiresAt: number | null = null): void {
    if (!text.trim()) return;
    const previous = this.read(id);
    if (previous?.source === source) return;
    this.retire(id, 'superseded');
    const record: RecordOfPlan = {
      source, text, approvalId, outcome: null, decidedBy: null, continued: false, explicit: true,
      plan: { plan_id: `plan-${newApprovalId()}`, turn_id: turnId, requested_at: Date.now(), expires_at: expiresAt, preview: text.slice(0, 500), state: 'pending', capabilities: { execute: false, feedback: false } },
    };
    this.records.set(id, record);
    this.save(id, record);
    this.deps.log.append('plan.ready', id, { plan_id: record.plan.plan_id, text, turn_id: turnId });
    this.deps.emit(event({ type: 'plan.ready', session_id: id, session: this.deps.session(id), plan: this.snapshot(id)!, plan_text: text }));
  }

  private save(id: string, record: RecordOfPlan): void { this.store.set(id, JSON.stringify(record)); }

  backing(approvalId: string): string | undefined {
    // Restore only known Sessions; the Node's Session list bounds this lookup.
    return [...this.records].find(([, r]) => r.approvalId === approvalId)?.[0];
  }

  advance(id: string, turnId: string): void {
    const record = this.read(id);
    if (record && record.plan.turn_id !== turnId) this.retire(id, 'superseded');
  }

  restore(ids: readonly string[]): void {
    for (const id of ids) {
      const record = this.read(id);
      if (record && !record.outcome && record.source.startsWith('turn:') && !record.explicit) this.retire(id, 'unavailable');
      if (record && !record.approvalId && record.plan.state === 'submitting' && this.deps.log.execution.pendingCommands().some((c) => c.type === 'plan.respond' && c.session_id === id && c.plan_id === record.plan.plan_id)) { record.plan.state = record.continued ? 'editing' : 'pending'; this.save(id, record); }
      if (record && !record.outcome && (record.plan.state === 'submitting' || (record.approvalId && !this.deps.available(id, record.approvalId)))) this.retire(id, 'unavailable');
      if (record) continue;
      // Recover explicit evidence recorded before its confirmation was saved.
      // Neither planning mode nor a completed reply proves a plan is ready.
      const session = this.deps.session(id);
      if (session?.origin !== 'daemon' || session.state !== 'settled' || session.archived_at != null
        || session.parked_on.length || session.last_turn?.outcome !== 'completed'
        || (session.exit?.reason === 'crashed' && session.exit.at >= session.last_turn.at)) continue;
      const last = this.deps.log.recentEvents(id, 1, ['turn.completed'])[0]?.payload;
      if (last && typeof last === 'object' && 'turn_id' in last && typeof last.turn_id === 'string'
        && 'plan' in last && typeof last.plan === 'string' && last.plan.trim()) {
        this.ready(id, `turn:${last.turn_id}`, last.turn_id, last.plan);
      }
    }
  }

  refresh(id: string): void {
    const plan = this.snapshot(id);
    if (plan) this.deps.emit(event({ type: 'plan.updated', session_id: id, session: this.deps.session(id), plan }));
  }

  retire(id: string, outcome: PlanOutcome, decidedBy: string | null = null, requestId?: string): void {
    const record = this.read(id);
    if (!record || record.outcome || this.busy.has(id)) return;
    this.finish(id, record, outcome, decidedBy, requestId);
  }

  private finish(id: string, record: RecordOfPlan, outcome: PlanOutcome, decidedBy: string | null, requestId?: string): void {
    record.outcome = outcome;
    record.decidedBy = decidedBy;
    if (this.read(id) === record) this.save(id, record);
    this.deps.log.append('plan.resolved', id, { plan_id: record.plan.plan_id, outcome, decided_by: decidedBy });
    this.deps.emit(event({ type: 'plan.resolved', session_id: id, session: this.deps.session(id), plan_id: record.plan.plan_id, outcome, decided_by: decidedBy, ...(requestId ? { request_id: requestId } : {}) }));
  }

  async respond(command: PlanRespondCommand): Promise<void> {
    const id = command.session_id;
    const record = this.read(id);
    if (!record || record.plan.plan_id !== command.plan_id) throw new PlanError('notice.planGone');
    if (record.outcome) {
      // A duplicate command can recover its outcome, but never deliver twice.
      if ((command.action === 'execute' && record.outcome === 'executed') || (command.action === 'revise' && record.outcome === 'revised')) {
        this.deps.emit(event({ type: 'plan.resolved', session_id: id, session: this.deps.session(id), plan_id: command.plan_id, outcome: record.outcome, decided_by: record.decidedBy, request_id: command.request_id }));
        return;
      }
      throw new PlanError('notice.planGone');
    }
    if (this.busy.has(id) || record.plan.state === 'submitting') throw new PlanError('notice.planBusy');
    const session = this.deps.session(id);
    if (!session || session.archived_at != null || session.state === 'exited') throw new PlanError('notice.planGone');
    if (!this.deps.available(id, record.approvalId)) throw new PlanError('notice.planUnavailable');
    if (command.action === 'execute' && record.continued) throw new PlanError('notice.planGone');
    if (command.action === 'continue_planning') {
      record.continued = true;
      record.plan.state = 'editing';
      this.save(id, record);
      this.deps.log.append('plan.updated', id, { plan_id: command.plan_id, state: 'editing' });
      this.deps.emit(event({ type: 'plan.updated', session_id: id, session: this.deps.session(id), plan: this.snapshot(id)! }));
      return;
    }
    const text = command.action === 'execute' ? 'Implement the plan above.' : command.text?.trim();
    if (!text) throw new PlanError('notice.planFeedbackEmpty');
    this.busy.add(id);
    record.plan.state = 'submitting';
    this.save(id, record);
    this.refresh(id);
    try {
      await this.deps.deliver(id, { turnId: record.plan.turn_id, approvalId: record.approvalId }, text, command.action === 'execute', command.request_id, command.decided_by, command.command_id, command.skill);
    } catch (error) {
      this.busy.delete(id);
      record.plan.state = record.continued ? 'editing' : 'pending';
      if (this.read(id) === record) this.save(id, record);
      if (this.read(id) === record && error instanceof PlanError && error.key === 'notice.planGone') this.retire(id, 'unavailable');
      else this.refresh(id);
      throw error;
    }
    this.busy.delete(id);
    this.finish(id, record, command.action === 'execute' ? 'executed' : 'revised', command.decided_by, command.request_id);
    if (this.read(id) !== record) this.refresh(id);
  }
}
