/** The slice of a logger this package needs; every Connector's Logger satisfies it. */
export interface QueueLogger {
  debug(message: string, data?: Record<string, unknown>): void;
}

export interface SendQueueOptions {
  logger: QueueLogger;
  /**
   * Every platform meters sends per conversation somewhere — Telegram at 1
   * message per second per chat, Feishu and DingTalk at their own budgets — and
   * that is the binding constraint on everything a Connector sends. A little
   * headroom keeps bursts out of the throttled path entirely.
   */
  minIntervalMs?: number;
}

/**
 * Serialises sends per conversation and paces them.
 *
 * Ordering matters as much as the rate: an approval card must not overtake the
 * message that explains it, and a card's "decided" edit must not land before the
 * card itself.
 */
export class SendQueue {
  private chains = new Map<string | number, Promise<unknown>>();
  private lastSentAt = new Map<string | number, number>();
  private readonly minIntervalMs: number;

  constructor(private readonly options: SendQueueOptions) {
    this.minIntervalMs = options.minIntervalMs ?? 1_100;
  }

  run<T>(chatId: string | number, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(chatId) ?? Promise.resolve();
    const next = previous.then(async () => {
      const elapsed = Date.now() - (this.lastSentAt.get(chatId) ?? 0);
      if (elapsed < this.minIntervalMs) await sleep(this.minIntervalMs - elapsed);
      try {
        return await task();
      } finally {
        this.lastSentAt.set(chatId, Date.now());
      }
    });
    // Keep the chain alive past a failure: one rejected send must not wedge the
    // chat. The caller still sees the rejection.
    this.chains.set(
      chatId,
      next.catch((error: unknown) => {
        this.options.logger.debug('queued send failed', { chat: chatId, error: String(error) });
      }),
    );
    return next;
  }

  /** Waits for everything queued so far. */
  async drain(): Promise<void> {
    await Promise.all([...this.chains.values()].map((chain) => chain.catch(() => {})));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
