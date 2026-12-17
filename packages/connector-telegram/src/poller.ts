import type { KeyValueStore, Logger } from '@boss/protocol';
import { BotApi, TelegramError, sleep } from './api.js';
import type { TelegramUpdate } from './types.js';

export interface PollerOptions {
  api: BotApi;
  /** Persists the offset so a restart does not replay or skip updates. */
  store: KeyValueStore;
  logger: Logger;
  onUpdate: (update: TelegramUpdate) => Promise<void> | void;
  /** Server clamps to 50. */
  timeoutSeconds?: number;
  allowedUpdates?: string[];
}

const OFFSET_KEY = 'update_offset';

/**
 * The single `getUpdates` loop.
 *
 * One token permits exactly one update consumer, and it is **last-writer-wins**:
 * a second poller evicts this one, then this one evicts it back, forever, with
 * both seeing 409s and neither holding a stable lease (ADR-0003). So there is
 * exactly one of these per Node and the 409 path shouts rather than shrugs.
 *
 * Reconnect speed is a correctness property, not a nicety. A button press produces
 * a `callback_query` with a hard 150-second TTL — if nobody is polling when it
 * expires, the press is lost forever and silently, and the Operator just sees a
 * spinner that stops. Hence the tight backoff ceiling (ARCHITECTURE §4.4).
 */
export class UpdatePoller {
  private running = false;
  private offset: number;
  private loop: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  /** Cancels the in-flight long poll, which `wake` cannot reach. */
  private aborter: AbortController | null = null;

  constructor(private readonly options: PollerOptions) {
    const stored = Number(options.store.get(OFFSET_KEY) ?? '0');
    this.offset = Number.isFinite(stored) && stored > 0 ? stored : 0;
  }

  get currentOffset(): number {
    return this.offset;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.aborter = new AbortController();
    this.loop = this.run();
  }

  /**
   * Comes back promptly, which is a requirement and not a courtesy.
   *
   * `wake` only interrupts the backoff sleep. The loop spends almost all of its
   * life inside a 45-second `getUpdates` long poll, so without aborting that too
   * this waited up to 45 s — past systemd's `TimeoutStopSec`, which then SIGKILLed
   * the Daemon and orphaned any blocked hook, the exact thing `KillSignal=SIGTERM`
   * is there to prevent (ARCHITECTURE §4.5).
   */
  async stop(): Promise<void> {
    this.running = false;
    this.aborter?.abort();
    this.wake?.();
    await this.loop?.catch(() => {});
    this.loop = null;
    this.aborter = null;
  }

  private async run(): Promise<void> {
    const { api, logger, onUpdate } = this.options;
    const signal = this.aborter?.signal;
    const timeout = Math.min(this.options.timeoutSeconds ?? 45, 50);
    let backoffMs = 0;
    let webhookCleared = false;

    while (this.running) {
      try {
        const updates = await api.getUpdates(
          {
            offset: this.offset,
            timeout,
            ...(this.options.allowedUpdates ? { allowed_updates: this.options.allowedUpdates } : {}),
          },
          signal,
        );
        backoffMs = 0;
        for (const update of updates) {
          if (!this.running) break;
          try {
            await onUpdate(update);
          } catch (error) {
            logger.error('failed to handle an update', { update_id: update.update_id, error: String(error) });
          }
          // Acknowledge only after handling. The offset is a destructive global
          // ack — there is no per-consumer cursor to rewind to.
          this.setOffset(update.update_id + 1);
        }
      } catch (error) {
        if (error instanceof TelegramError && error.isWebhookConflict && !webhookCleared) {
          webhookCleared = true;
          logger.warn('a webhook is set on this token, which blocks polling; removing it');
          await api.deleteWebhook(false).catch((cause) => logger.error('deleteWebhook failed', { error: String(cause) }));
          continue;
        }
        if (error instanceof TelegramError && error.isConflict) {
          logger.error(
            'another process is polling this token — one Node per token, or both will keep evicting each other',
            { detail: error.description },
          );
          await this.pause(3_000);
          continue;
        }
        if (!this.running) break;
        backoffMs = backoffMs === 0 ? 250 : Math.min(backoffMs * 2, 5_000);
        logger.warn('getUpdates failed; reconnecting', { error: String(error), wait_ms: backoffMs });
        await this.pause(backoffMs);
      }
    }
  }

  private setOffset(next: number): void {
    if (next <= this.offset) return;
    this.offset = next;
    this.options.store.set(OFFSET_KEY, String(next));
  }

  /** Interruptible sleep, so `stop()` does not wait out a backoff. */
  private async pause(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(finish, ms);
      this.wake = finish;
      function finish(): void {
        clearTimeout(timer);
        resolve();
      }
    });
    this.wake = null;
    await sleep(0);
  }
}
