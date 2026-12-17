import type { ApprovalRequestedEvent, ControlEvent, InventoryResultEvent, SessionOrigin } from '@boss/protocol';

export interface KnownSession {
  project: string;
  cwd?: string | null;
  origin: SessionOrigin | null;
  title: string | null;
}

/**
 * Restores a Connector from an authoritative inventory without announcing old tasks
 * as new ones. Existing pending cards keep their partially entered answers; only
 * requests that appeared or disappeared produce rendering work.
 */
export function reconcileInventory(
  inventory: InventoryResultEvent,
  sessions: Map<string, KnownSession>,
  approvals: ReadonlyMap<string, ApprovalRequestedEvent>,
): { retitled: string[]; events: ControlEvent[] } {
  const retitled: string[] = [];
  for (const session of inventory.sessions) {
    const known = sessions.get(session.session_id);
    if (known?.title !== (session.title ?? null) || known?.cwd !== session.cwd || known?.project !== session.project) retitled.push(session.session_id);
    sessions.set(session.session_id, { project: session.project, cwd: session.cwd, origin: session.origin, title: session.title ?? null });
  }
  const events: ControlEvent[] = [];
  const pending = new Set(inventory.approvals.map((approval) => approval.approval_id));
  for (const approval of approvals.values()) {
    if (!pending.has(approval.approval_id)) {
      events.push({
        type: 'approval.decided', ts: Date.now(), session_id: approval.session_id, approval_id: approval.approval_id,
        outcome: 'abandoned', decided_by: null, reason: null,
      });
    }
  }
  for (const approval of inventory.approvals) {
    if (approvals.has(approval.approval_id) || approval.stale) continue;
    events.push({
      ...approval, type: 'approval.requested', ts: approval.requested_at,
      origin: sessions.get(approval.session_id)?.origin ?? 'terminal',
    });
  }
  return { retitled, events };
}
