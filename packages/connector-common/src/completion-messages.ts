import type { KeyValueStore } from '@boss/protocol';

export interface CompletionMessage<T> {
  at: number;
  label: string;
  message: T;
}

const KEY = 'completion_messages';
const TTL_MS = 24 * 3_600_000;
const LIMIT = 200;

/** Only the latest completion per Session; enough to rename it after a restart. */
export class CompletionMessages<T> {
  private readonly records = new Map<string, CompletionMessage<T>>();

  constructor(private readonly store: KeyValueStore) {
    try {
      const entries: unknown = JSON.parse(store.get(KEY) ?? '[]');
      if (Array.isArray(entries)) for (const entry of entries) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
        const record = entry[1] as CompletionMessage<T> | null;
        if (record && typeof record.at === 'number' && Number.isFinite(record.at) && typeof record.label === 'string' && record.message) {
          this.records.set(entry[0], record);
        }
      }
    } catch {
      store.delete(KEY);
    }
    this.prune();
  }

  get(sessionId: string): CompletionMessage<T> | undefined {
    this.prune();
    return this.records.get(sessionId);
  }

  remember(sessionId: string, label: string, message: T, at = Date.now()): void {
    this.records.delete(sessionId);
    this.records.set(sessionId, { at, label, message });
    this.prune();
    this.save();
  }

  private prune(): void {
    const cutoff = Date.now() - TTL_MS;
    let changed = false;
    for (const [id, record] of this.records) {
      if (record.at >= cutoff && this.records.size <= LIMIT) continue;
      this.records.delete(id);
      changed = true;
    }
    if (changed) this.save();
  }

  private save(): void {
    this.store.set(KEY, JSON.stringify([...this.records]));
  }
}
