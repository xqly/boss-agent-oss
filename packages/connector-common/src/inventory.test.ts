import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ApprovalRequestedEvent, InventoryResultEvent, SessionSummary } from '@boss/protocol';
import { reconcileInventory, type KnownSession } from './inventory.js';

const session: SessionSummary = {
  session_id: 's_task~node', project: 'node/app', origin: 'daemon', cwd: '/app', state: 'parked', residency: 'warm',
  agent_session_id: null, created_at: 1, last_activity_at: 2, parked_on: ['pending~node'], title: 'A title',
};
const approval: ApprovalRequestedEvent = {
  type: 'approval.requested', ts: 2, session_id: session.session_id, approval_id: 'pending~node', project: session.project,
  origin: 'daemon', kind: 'clarification', tool_name: 'question', tool_input: {}, suggestions: [],
  session_scope: false, terminal_prompt: true, questions: [{ question: 'Which?', header: 'Pick', options: [{ label: 'A', description: null }], multiSelect: false }],
  expires_at: null,
};
const snapshot: InventoryResultEvent = {
  type: 'inventory.result', ts: 3, request_id: 'snapshot', sessions: [session],
  approvals: [{ ...approval, requested_at: 2, reminders_sent: 0 }],
};

describe('restoring an upstream inventory', () => {
  it('recovers metadata and pending questions without announcing old tasks', () => {
    const sessions = new Map<string, KnownSession>();
    const result = reconcileInventory(snapshot, sessions, new Map());
    assert.deepEqual(sessions.get(session.session_id), { project: session.project, cwd: session.cwd, title: session.title, origin: 'daemon' });
    assert.deepEqual(result.retitled, [session.session_id]);
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0]!.type, 'approval.requested');
    assert.deepEqual(result.events[0], { ...snapshot.approvals[0], type: 'approval.requested', ts: 2, origin: 'daemon' });
  });

  it('leaves an existing card and its partially entered answers alone', () => {
    const sessions = new Map<string, KnownSession>([[session.session_id, { project: session.project, cwd: session.cwd, title: session.title!, origin: 'daemon' }]]);
    const result = reconcileInventory(snapshot, sessions, new Map([[approval.approval_id, approval]]));
    assert.deepEqual(result, { retitled: [], events: [] });
  });

  it('retires only requests that disappeared, and waits to post requests on offline Nodes', () => {
    const result = reconcileInventory({
      ...snapshot,
      approvals: [{ ...snapshot.approvals[0]!, approval_id: 'other~node', stale: true }],
    }, new Map(), new Map([[approval.approval_id, approval]]));
    assert.equal(result.events.length, 1);
    const retired = result.events[0];
    assert.ok(retired?.type === 'approval.decided');
    assert.equal(retired.approval_id, approval.approval_id);
    assert.equal(retired.reason, null, 'a snapshot cannot know how it was answered');
  });
});
