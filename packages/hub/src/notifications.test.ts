import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { call, signIn, startHub } from './test-harness.js';
import type { TestHub } from './test-harness.js';

type Surface = 'activity' | 'push';
interface View { groups: Array<{ id: string; categories: Array<{ id: string; locked: boolean } & Record<Surface, boolean | null>> }> }

const offIn = (view: View, surface: Surface = 'push') =>
  view.groups.flatMap((group) => group.categories).filter((category) => category[surface] === false).map((category) => category.id);

describe('Client API: notification categories', () => {
  let hub: TestHub;
  before(async () => {
    hub = await startHub();
  });
  after(async () => {
    await hub.stop();
  });

  it('keeps each User\'s choice their own, and two switches never undo each other', async () => {
    const bob = signIn(hub.store, 'bob').token;
    const admin = signIn(hub.store, 'admin', 'admin').token;

    const fresh = await call(hub, 'GET', '/api/v1/notifications');
    assert.equal(fresh.status, 200);
    assert.deepEqual([offIn(fresh.json as View), offIn(fresh.json as View, 'activity')], [['progress'], []], 'everything starts on but progress, for the channels');

    // Two devices switching different rows: the second keeps the first.
    assert.equal((await call(hub, 'PUT', '/api/v1/notifications/output', { body: { on: false } })).status, 200);
    const second = await call(hub, 'PUT', '/api/v1/notifications/agent_turn', { body: { on: false } });
    assert.deepEqual(offIn(second.json as View), ['progress', 'output', 'agent_turn']);
    assert.deepEqual(hub.store.notificationsOff(hub.user.id), ['progress', 'output', 'agent_turn']);

    // Activity is a choice of its own: hiding a category there leaves the channels alone.
    const hidden = await call(hub, 'PUT', '/api/v1/notifications/output', { body: { on: false, surface: 'activity' } });
    assert.deepEqual([offIn(hidden.json as View), offIn(hidden.json as View, 'activity')], [['progress', 'output', 'agent_turn'], ['output']]);
    assert.deepEqual(hub.store.notificationsOff(hub.user.id, 'activity'), ['output']);

    assert.deepEqual(offIn((await call(hub, 'GET', '/api/v1/notifications', { token: bob })).json as View), ['progress'], 'another User is untouched');
    assert.equal((await call(hub, 'GET', '/api/v1/notifications', { token: admin })).json.error.code, 'users_only');
  });

  it('refuses to switch off a request the agent waits on, or a category it does not know', async () => {
    for (const surface of [undefined, 'activity']) {
      const locked = await call(hub, 'PUT', '/api/v1/notifications/approval', { body: { on: false, ...(surface ? { surface } : {}) } });
      assert.equal(locked.status, 409);
      assert.equal(locked.json.error.code, 'category_locked');
    }
    const unknown = await call(hub, 'PUT', '/api/v1/notifications/everything', { body: { on: false } });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error.code, 'unknown_category');
    assert.equal((await call(hub, 'PUT', '/api/v1/notifications/output', { body: { on: 'no' } })).status, 400);
    assert.equal((await call(hub, 'PUT', '/api/v1/notifications/output', { body: { on: false, surface: 'phone' } })).status, 400);
    assert.equal((await call(hub, 'PUT', '/api/v1/notifications/leader', { body: { on: false } })).json.error.code, 'category_not_on_surface');
    const approval = (await call(hub, 'GET', '/api/v1/notifications')).json as View;
    assert.deepEqual(approval.groups[0]!.categories[0], { id: 'approval', locked: true, activity: true, push: true });
  });
});
