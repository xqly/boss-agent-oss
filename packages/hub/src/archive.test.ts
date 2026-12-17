import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { event } from '@boss/protocol';
import {
  call, connectNode, enrol, sessionSummary, signIn, startHub,
} from './test-harness.js';

describe('Client API: archived work', () => {
  it('refuses unsupported and offline Nodes and isolates archive actions to the owning User', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const node = await connectNode(hub, 'old', enrol(hub.store, 'old'));
    enrol(hub.store, 'away');
    t.after(() => node.close());
    const other = signIn(hub.store, 'other');
    const admin = signIn(hub.store, 'admin', 'admin');
    for (const action of ['archive', 'unarchive']) {
      const path = `/api/v1/nodes/old/sessions/s1/${action}`;
      assert.equal((await call(hub, 'POST', path, { token: null })).status, 401);
      assert.equal((await call(hub, 'POST', path, { token: other.token })).status, 404);
      assert.equal((await call(hub, 'POST', path, { token: admin.token })).status, 403);
      const unsupported = await call(hub, 'POST', path);
      assert.equal(unsupported.status, 409);
      assert.equal(unsupported.json.error.key, 'web.archive.unsupported');
      assert.equal((await call(hub, 'POST', `/api/v1/nodes/away/sessions/s1/${action}`)).status, 503);
    }
    assert.equal(node.of('session.archive').length, 0);
    assert.equal(node.of('session.unarchive').length, 0);
  });

  it('requires a matching acknowledgement, preserves refusals and filters the Node history', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const sessions = [
      sessionSummary('s_open', { state: 'settled', archived_at: null }),
      sessionSummary('s_done', { state: 'exited', archived_at: 123 }),
    ];
    const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
      features: ['session.archive'],
      onCommand(c, fake) {
        if (c.type === 'sessions.query') {
          fake.send(event({ type: 'sessions.result', request_id: c.request_id, sessions }));
          return;
        }
        if (c.type !== 'session.archive' && c.type !== 'session.unarchive') return;
        if (c.session_id === 's_busy' || c.session_id === 's_missing') {
          fake.send(event({
            type: 'notice', session_id: c.session_id, request_id: c.request_id, level: 'warn',
            text: 'Refused.', key: c.session_id === 's_busy' ? 'notice.sessionArchiveBusy' : 'notice.noSuchSession',
            params: { id: c.session_id },
          }));
          return;
        }
        const archived = c.type === 'session.archive';
        const summary = sessionSummary(c.session_id, { state: 'settled', archived_at: archived ? 456 : null });
        fake.send(event({
          type: archived ? 'session.archived' : 'session.unarchived',
          session_id: c.session_id, session: summary,
          request_id: c.session_id === 's_unconfirmed' ? 'another-request' : c.request_id,
        }));
      },
    });
    t.after(() => node.close());
    const path = '/api/v1/nodes/alpha/sessions';
    const archive = await call(hub, 'POST', `${path}/s_open/archive`);
    assert.equal(archive.status, 200);
    assert.deepEqual(archive.json, { session_id: 's_open', archived_at: 456 });
    const restore = await call(hub, 'POST', `${path}/s_open/unarchive`);
    assert.equal(restore.status, 200);
    assert.deepEqual(restore.json, { session_id: 's_open', archived_at: null });
    const busy = await call(hub, 'POST', `${path}/s_busy/archive`);
    assert.equal(busy.status, 409);
    assert.equal(busy.json.error.key, 'notice.sessionArchiveBusy');
    assert.equal((await call(hub, 'POST', `${path}/s_missing/archive`)).status, 404);
    const pending = await call(hub, 'POST', `${path}/s_unconfirmed/archive`);
    assert.equal(pending.status, 202, 'another request does not confirm this one');
    assert.equal(pending.json.status, 'pending');

    for (const [archiveFilter, expected] of [
      ['unarchived', ['s_open']], ['archived', ['s_done']], ['all', ['s_open', 's_done']],
    ] as const) {
      const response = await call(hub, 'GET', `/api/v1/nodes/alpha/history?archive=${archiveFilter}`);
      assert.equal(response.status, 200);
      assert.deepEqual(response.json.sessions.map((s: { session_id: string }) => s.session_id), expected);
      assert.equal(node.of('sessions.query').at(-1)?.archive, archiveFilter);
    }
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/history?archive=other')).status, 400);
  });
});
