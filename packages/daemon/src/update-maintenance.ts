import { UPDATE_ID } from '@boss/protocol';
import type { ExecutionStore } from './execution-store.js';

export class UpdateMaintenance {
  constructor(private readonly store: Pick<ExecutionStore, 'get' | 'set'>, private readonly busy: () => boolean, private readonly now = Date.now) {}

  private lease(): { id: string; until: number; cancelled?: boolean } | null {
    try {
      const value = JSON.parse(this.store.get('update_maintenance') ?? 'null');
      return value && UPDATE_ID.test(value.id) && value.until > this.now() ? value : null;
    } catch { return null; }
  }

  get active(): boolean { return this.lease() !== null; }

  cancel(): void {
    const lease = this.lease();
    if (lease) this.store.set('update_maintenance', JSON.stringify({ ...lease, cancelled: true }));
  }

  request(action: string, id?: string): { ok: boolean; error?: string; busy: boolean } {
    const lease = this.lease();
    const busy = this.busy();
    if (action === 'probe') return { ok: true, busy: busy || !!lease };
    if (!id || !UPDATE_ID.test(id)) return { ok: false, error: 'invalid', busy };
    if (action === 'release') {
      if (lease?.id === id) this.store.set('update_maintenance', 'null');
      return { ok: true, busy };
    }
    if (action !== 'acquire' && action !== 'renew') return { ok: false, error: 'invalid', busy };
    if (lease && lease.id !== id) return { ok: false, error: 'locked', busy };
    if (action === 'renew' && !lease) return { ok: false, error: 'expired', busy };
    if (busy || lease?.cancelled) return { ok: false, error: 'busy', busy: true };
    this.store.set('update_maintenance', JSON.stringify({ id, until: this.now() + 60_000 }));
    return { ok: true, busy: false };
  }
}
