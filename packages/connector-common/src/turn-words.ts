import {
  isSubstantial,
  type ApprovalRequestedEvent,
  type NotificationCategory,
  type NotificationGate,
  type PlanChangedEvent,
  type SessionSettledEvent,
  type TurnActivityEvent,
  type TurnCompletedEvent,
  type TurnCompletion,
  type TurnOutputEvent,
} from '@boss/protocol';

/**
 * How long words wait for the event that tells what they were. A Turn ends within seconds
 * of its last words, so what still waits after this was said by an agent that went on
 * thinking, and is worth more on time than in its place.
 */
const HOLD_MS = 10_000;

/** The tool Claude Code asks with once its plan is ready. */
const PLAN_TOOL = 'ExitPlanMode';

interface Said {
  output: TurnOutputEvent;
  /** Neither sent, nor passed over, nor carried by another message yet. */
  waiting: boolean;
  /** The category these words went out under, once they did. */
  sentAs: NotificationCategory | null;
  /** A request's card carries them already. */
  asked: boolean;
  /** The tools the agent has used since. */
  tools: string[];
  timer: NodeJS.Timeout | null;
}

/** An Approval, question or form, with the line its agent said right before asking. */
export type AskedRequest = ApprovalRequestedEvent & { said?: string | null };

/**
 * What an agent says in a Turn, held until the next event tells what it was (ADR-0052).
 *
 * A `turn.output` cannot say whether it is the Turn's last; only what follows can. So the
 * newest words of each Session wait. If the agent goes on, they were said mid-Turn and go
 * out under their own category. If the Turn ends, they are its result, which the
 * completion's message carries. If the agent asks something, a line said right before it
 * tells what the request is for, and rides on the request's card.
 *
 * Only the words wait, never the handling of their event: a standalone Node delivers the
 * next event once this one is dealt with, so waiting there would hold back the very event
 * that is waited for.
 */
export class TurnWords {
  private readonly bySession = new Map<string, Said>();

  constructor(private readonly deps: {
    notifications: NotificationGate;
    /** Sends an agent's words as a message of their own. */
    send(words: Pick<TurnOutputEvent, 'session_id' | 'source' | 'text'>, category: NotificationCategory): Promise<unknown>;
    /** Does `work` once everything the channel is already drawing is done. */
    later(work: () => Promise<void>): void;
    holdMs?: number;
  }) {}

  async output(event: TurnOutputEvent): Promise<void> {
    await this.release(this.bySession.get(event.session_id));
    const said: Said = { output: event, waiting: true, sentAs: null, asked: false, tools: [], timer: null };
    this.bySession.set(event.session_id, said);
    if (!this.deps.notifications.permits(event)) return;
    said.timer = setTimeout(() => this.deps.later(() => this.release(said)), this.deps.holdMs ?? HOLD_MS);
    said.timer.unref();
  }

  async activity(event: TurnActivityEvent): Promise<void> {
    const said = this.bySession.get(event.session_id);
    if (said?.output.turn_id !== event.turn_id) return;
    said.tools.push(event.tool_name);
    await this.release(said);
  }

  /**
   * The line the agent said right before it asked, for the top of the request's card; null
   * when there was none, or it is in the chat already. Longer words are a message of their
   * own, and go out first. A line from before other work is not about the request.
   */
  async asked(event: ApprovalRequestedEvent | PlanChangedEvent): Promise<string | null> {
    const said = this.bySession.get(event.session_id);
    if (!said || said.asked) return null;
    const words = said.output.text.trim();
    const plan = event.type !== 'approval.requested';
    // The plan itself, which its card holds in full.
    if (plan && words === event.plan_text?.trim()) {
      this.settle(said);
      return null;
    }
    const tool = plan ? PLAN_TOOL : event.tool_name;
    if (words === '' || isSubstantial(words) || said.sentAs || said.tools.some((used, at) => at > 0 || used !== tool)) {
      await this.release(said);
      return null;
    }
    this.settle(said);
    said.asked = true;
    return words;
  }

  /**
   * The message a Turn's end is told in: its category, and the result to put under its
   * header, null where there is none or it went out already. Null when there is no such
   * message: the User switched it off, the plan's card stands for it, or the agent only
   * reported in while its background work goes on, which goes out here as the line it is.
   */
  async completed(event: TurnCompletedEvent | SessionSettledEvent, completion: TurnCompletion): Promise<{ category: NotificationCategory; words: string | null } | null> {
    // Whatever was said last waits for `plan.ready`, which follows.
    if (event.plan_ready) return null;
    const category = this.deps.notifications.category(event) ?? 'done';
    const words = await this.result(event, completion.result, category);
    if (!this.deps.notifications.allows(category)) return null;
    if (category !== 'progress') return { category, words };
    if (words) await this.deps.send({ session_id: event.session_id, source: event.source, text: words }, category);
    return null;
  }

  /** The Session's agent is gone, and no Turn's end will follow. */
  async exited(sessionId: string): Promise<void> {
    const said = this.bySession.get(sessionId);
    this.bySession.delete(sessionId);
    await this.release(said);
  }

  /** The channel is closing: sends what waits, since nothing will tell this instance what it was. */
  async stop(): Promise<void> {
    const waiting = [...this.bySession.values()];
    this.bySession.clear();
    for (const said of waiting) await this.release(said);
  }

  /** What a completion in `category` has yet to say. */
  private async result(event: TurnCompletedEvent | SessionSettledEvent, result: string | null, category: NotificationCategory): Promise<string | null> {
    const text = result?.trim() ? result : null;
    const said = this.bySession.get(event.session_id);
    // A settlement names no Turn.
    if (!said || (event.type === 'turn.completed' && said.output.turn_id !== event.turn_id)) return text;
    this.bySession.delete(event.session_id);
    if (text !== null && text.trim() !== said.output.text.trim()) {
      await this.release(said);
      return text;
    }
    const waited = said.waiting;
    this.settle(said);
    if (waited) return said.output.text;
    // A line of progress is no result: only a message of the Turn's outcome is one.
    return said.sentAs && (said.sentAs !== 'progress' || category === 'progress') ? null : text;
  }

  /** Sends words that waited as said mid-Turn, unless the User switched their category off. */
  private async release(said: Said | undefined): Promise<void> {
    if (!said?.waiting) return;
    this.settle(said);
    const category = this.deps.notifications.category(said.output);
    if (category === null || !this.deps.notifications.allows(category)) return;
    said.sentAs = category;
    await this.deps.send(said.output, category);
  }

  private settle(said: Said): void {
    said.waiting = false;
    if (said.timer) clearTimeout(said.timer);
    said.timer = null;
  }
}
