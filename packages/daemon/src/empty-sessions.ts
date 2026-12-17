import type { Logger, TranscriptHistory } from '@boss/protocol';
import type { EventLog } from './eventlog.js';
import type { SessionManager } from './session-manager.js';

/** Bounded, restart-safe inspection of registrations that ended without work evidence. */
export class EmptySessionCleaner {
  private timers = new Map<string, NodeJS.Timeout>();
  private queue = new Map<string, number>();
  private active = new Set<Promise<void>>();
  private stopped = false;
  private counts = { checked: 0, archived: 0, retained: 0, unknown: 0 };

  constructor(private readonly deps: {
    log: EventLog; sessions: SessionManager; logger: Logger;
    read: (id: string) => Promise<TranscriptHistory | null>; graceMs: number;
  }) {}

  schedule(id: string): void {
    if (this.stopped || this.timers.has(id) || this.queue.has(id)) return;
    const exit = this.deps.log.emptyTerminalExit(id);
    if (!exit) return;
    const timer = setTimeout(() => {
      this.timers.delete(id);
      this.queue.set(id, exit.seq);
      this.pump();
    }, Math.max(0, exit.at + this.deps.graceMs - Date.now()));
    timer.unref();
    this.timers.set(id, timer);
  }

  private pump(): void {
    while (!this.stopped && this.active.size < 2 && this.queue.size > 0) {
      const [id, seq] = this.queue.entries().next().value!;
      this.queue.delete(id);
      const task = this.check(id, seq).catch((error) => {
        this.deps.logger.warn('could not inspect an empty terminal registration', { session_id: id, error: String(error) });
      }).finally(() => {
        this.active.delete(task);
        if (!this.stopped) {
          this.pump();
          if (this.active.size === 0 && this.queue.size === 0) {
            this.deps.logger.info('empty terminal registrations checked', { ...this.counts });
          }
        }
      });
      this.active.add(task);
    }
  }

  private async check(id: string, seq: number): Promise<void> {
    if (this.deps.log.emptyTerminalExit(id)?.seq !== seq) return;
    const history = await this.deps.read(id);
    if (this.stopped) return;
    this.counts.checked++;
    // The read can import work, or a trusted hook can resume the conversation while waiting.
    if (this.deps.log.emptyTerminalExit(id)?.seq !== seq) { this.counts.retained++; return; }
    if (!history || history.truncated || history.status === 'unavailable') {
      this.deps.sessions.publishSession(id);
      this.counts.unknown++;
      return;
    }
    if (history.has_work || history.messages.length > 0) { this.counts.retained++; return; }
    if (this.deps.sessions.archiveEmpty(id, seq)) this.counts.archived++;
    else this.counts.retained++;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.queue.clear();
    await Promise.allSettled([...this.active]);
  }
}
