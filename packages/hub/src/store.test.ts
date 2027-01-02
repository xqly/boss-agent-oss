import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { HubStore, HubStoreError } from './store.js';

/**
 * The Hub keeps accounts, enrolments, reports, recent activity and upstream state
 * across restarts. `hub add-node` and
 * the other CLI commands write it from another process while the Hub serves, so every
 * change must be visible to a fresh lookup.
 */

function withUsers(): { store: HubStore; ann: string; bob: string } {
  const store = new HubStore(':memory:');
  const ann = store.addUser({ username: 'ann', role: 'user', passwordHash: 'x' }).id;
  const bob = store.addUser({ username: 'bob', role: 'user', passwordHash: 'x' }).id;
  return { store, ann, bob };
}

describe('HubStore users', () => {

  it('refuses a taken username and one that could not be written into decided_by', () => {
    const store = new HubStore(':memory:');
    store.addUser({ username: 'ann', role: 'user', passwordHash: 'h' });
    assert.throws(() => store.addUser({ username: 'ann', role: 'user', passwordHash: 'h' }), HubStoreError);
    for (const bad of ['Ann', 'a:b', 'a@b', '', '-ann', 'x'.repeat(33)]) {
      assert.throws(() => store.addUser({ username: bad, role: 'user', passwordHash: 'h' }), HubStoreError, bad);
    }
  });
});

describe('HubStore sign-ins', () => {
  it('accepts a sign-in until it expires, and records when the User signed in', () => {
    const { store, ann } = withUsers();
    store.addSignIn('s1', ann, 1_000, 100);
    assert.equal(store.user(ann)?.last_signin_at, 100);
    assert.equal(store.signedIn('s1', 999)?.user.id, ann);
    assert.equal(store.signedIn('s1', 1_000), null);
    assert.equal(store.signedIn('nope', 500), null);
  });

  it('ends every sign-in but the one kept when the password changes', () => {
    const { store, ann, bob } = withUsers();
    store.addSignIn('a1', ann, Number.MAX_SAFE_INTEGER);
    store.addSignIn('a2', ann, Number.MAX_SAFE_INTEGER);
    store.addSignIn('b1', bob, Number.MAX_SAFE_INTEGER);
    assert.ok(store.setPassword(ann, 'new-hash', 'a1'));
    assert.equal(store.user(ann)?.password_hash, 'new-hash');
    assert.ok(store.signedIn('a1'));
    assert.equal(store.signedIn('a2'), null);
    assert.ok(store.signedIn('b1'), 'another User is untouched');
    store.setPassword(ann, 'newer');
    assert.equal(store.signedIn('a1'), null);
  });

  it('ends every sign-in when a User is disabled, and refuses them until enabled', () => {
    const { store, ann } = withUsers();
    store.addSignIn('a1', ann, Number.MAX_SAFE_INTEGER);
    assert.ok(store.setDisabled(ann, true, 50));
    assert.equal(store.user(ann)?.disabled_at, 50);
    assert.equal(store.signedIn('a1'), null);
    store.addSignIn('a2', ann, Number.MAX_SAFE_INTEGER);
    assert.equal(store.signedIn('a2'), null, 'a disabled User is not signed in whatever the token');
    store.setDisabled(ann, false);
    assert.ok(store.signedIn('a2'));
  });
});

describe('HubStore nodes', () => {

  it('lists one User\'s Nodes apart from another\'s', () => {
    const { store, ann, bob } = withUsers();
    store.addNode('laptop', ann, 'h1');
    store.addNode('desk', bob, 'h2');
    store.addNode('box', ann, 'h3');
    assert.deepEqual(store.listNodes(ann).map((row) => row.name), ['box', 'laptop']);
    assert.deepEqual(store.listNodes(bob).map((row) => row.name), ['desk']);
  });

  it('refuses a name another User already has, and an owner who cannot own one', () => {
    const { store, ann, bob } = withUsers();
    store.addNode('edge', ann, 'h1');
    assert.throws(() => store.addNode('edge', bob, 'h2'), HubStoreError);
    assert.equal(store.node('edge')?.owner_id, ann);
    const admin = store.addUser({ username: 'admin', role: 'admin', passwordHash: 'x' });
    assert.throws(() => store.addNode('adminbox', admin.id, 'h3'), /Admin owns no Nodes/);
    assert.throws(() => store.addNode('ghostbox', 'u_ghost', 'h4'), /no such User/);
  });

  it('rotates a token so the old hash stops matching', () => {
    const { store, ann } = withUsers();
    store.addNode('edge', ann, 'old');
    assert.ok(store.rotateNodeToken('edge', 'new'));
    assert.equal(store.nodeByTokenHash('old'), null);
    assert.equal(store.nodeByTokenHash('new')?.name, 'edge');
    assert.equal(store.rotateNodeToken('ghost', 'x'), false);
  });

  it('removes a Node, revoking its token', () => {
    const { store, ann } = withUsers();
    store.addNode('edge', ann, 'h1');
    assert.ok(store.removeNode('edge'));
    assert.equal(store.nodeByTokenHash('h1'), null);
    assert.equal(store.removeNode('edge'), false);
  });
});

describe('HubStore devices', () => {
  it('registers a device once per platform token, updating its label', () => {
    const { store, ann } = withUsers();
    const first = store.addDevice({ userId: ann, platform: 'apns', token: 't1', label: 'phone' }, 10);
    assert.match(first.id, /^d_[A-Za-z0-9_-]+$/);
    const again = store.addDevice({ userId: ann, platform: 'apns', token: 't1', label: 'renamed' }, 20);
    assert.equal(again.id, first.id);
    assert.equal(again.label, 'renamed');
    assert.equal(store.device(first.id)?.label, 'renamed');
    const other = store.addDevice({ userId: ann, platform: 'fcm', token: 't1', label: null });
    assert.notEqual(other.id, first.id);
    assert.deepEqual(store.listDevices(ann).map((device) => device.id), [first.id, other.id]);
    assert.ok(store.removeDevice(first.id, ann));
    assert.equal(store.device(first.id), null);
    assert.equal(store.removeDevice(first.id, ann), false);
  });

  it('keeps each User\'s devices their own, and moves a phone to whoever signs in on it next', () => {
    const { store, ann, bob } = withUsers();
    const phone = store.addDevice({ userId: ann, platform: 'apns', token: 'p', label: null });
    assert.equal(store.removeDevice(phone.id, bob), false, 'bob cannot remove ann\'s phone');
    assert.deepEqual(store.listDevices(bob), []);
    const moved = store.addDevice({ userId: bob, platform: 'apns', token: 'p', label: 'handed down' });
    assert.equal(moved.id, phone.id);
    assert.deepEqual(store.listDevices(ann), []);
    assert.deepEqual(store.listDevices(bob).map((d) => d.id), [phone.id]);
  });
});

describe('HubStore on disk', () => {
  it('upgrades v8 accounts with updates off, preserving sign-ins and independent grants across reopening', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-permissions-')), 'hub.db');
    const seed = new HubStore(path);
    const ann = seed.addUser({ username: 'ann', role: 'user', passwordHash: 'hash' });
    const bob = seed.addUser({ username: 'bob', role: 'user', passwordHash: 'hash' });
    const admin = seed.addUser({ username: 'admin', role: 'admin', passwordHash: 'hash' });
    seed.addNode('alpha', ann.id, 'node-hash');
    seed.addSignIn('signin', ann.id, Number.MAX_SAFE_INTEGER);
    seed.close();
    const old = new Database(path);
    old.exec('DROP TABLE session_pins; DROP TABLE assistant_usage; DROP TABLE assistant_prices; DROP TABLE assistant_settings; DROP TABLE assistant_files; DROP TABLE project_knowledge; DROP TABLE todo_links; DROP TABLE todo_steps; DROP TABLE assistant_cards; DROP TABLE assistant_entries; DROP TABLE todos; DROP TABLE session_reads; ALTER TABLE users DROP COLUMN notifications_off; ALTER TABLE users DROP COLUMN can_update; ALTER TABLE users DROP COLUMN auto_update_since; ALTER TABLE users DROP COLUMN activity_off; ALTER TABLE users DROP COLUMN agent_updates; ALTER TABLE nodes DROP COLUMN auto_update_build');
    old.pragma('user_version = 8');
    old.close();

    const upgraded = new HubStore(path);
    assert.equal(upgraded.schemaVersion, 25);
    assert.ok(upgraded.listUsers().every((user) => user.can_update === 0));
    assert.equal(upgraded.signedIn('signin')?.user.password_hash, 'hash');
    assert.equal(upgraded.nodeByTokenHash('node-hash')?.owner_id, ann.id);
    assert.equal(upgraded.setUpdatePermission(ann.id, true), true);
    // v20: nobody's Leaders follow HQ's updates until they switch it on, and the Admin has none.
    assert.deepEqual([upgraded.user(ann.id)?.auto_update_since, upgraded.node('alpha')?.auto_update_build, upgraded.usersFollowingHub()], [null, null, []]);
    assert.deepEqual([upgraded.setAutoUpdate(ann.id, true, 'c'.repeat(40)), upgraded.setAutoUpdate(ann.id, true, 'd'.repeat(40)), upgraded.setAutoUpdate(admin.id, true, 'c'.repeat(40))], ['c'.repeat(40), 'c'.repeat(40), undefined]);
    assert.equal(upgraded.setUpdatePermission(bob.id, true), true);
    assert.equal(upgraded.setUpdatePermission(admin.id, false), false);
    upgraded.setUpdatePermission(ann.id, false);
    upgraded.close();

    const reopened = new HubStore(path);
    assert.equal(reopened.signedIn('signin')?.user.can_update, 0);
    assert.equal(reopened.user(bob.id)?.can_update, 1);
    assert.equal(reopened.user(ann.id)?.role, 'user');
    reopened.close();
  });

  it('upgrades v11 Users to where a new one starts, and keeps each User\'s own choice across reopening', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-notifications-')), 'hub.db');
    const seed = new HubStore(path);
    const ann = seed.addUser({ username: 'ann', role: 'user', passwordHash: 'hash' });
    const bob = seed.addUser({ username: 'bob', role: 'user', passwordHash: 'hash' });
    const admin = seed.addUser({ username: 'admin', role: 'admin', passwordHash: 'hash' });
    seed.addSignIn('signin', ann.id, Number.MAX_SAFE_INTEGER);
    seed.addTodo(ann.id, { title: 'kept', notes: '', submission: null });
    seed.close();
    const old = new Database(path);
    old.exec('DROP TABLE session_pins; DROP TABLE assistant_usage; DROP TABLE assistant_prices; DROP TABLE assistant_settings; DROP TABLE assistant_files; DROP TABLE project_knowledge; DROP TABLE todo_links; DROP TABLE todo_steps; DROP TABLE assistant_cards; DROP TABLE assistant_entries; ALTER TABLE users DROP COLUMN notifications_off; ALTER TABLE users DROP COLUMN auto_update_since; ALTER TABLE users DROP COLUMN activity_off; ALTER TABLE users DROP COLUMN agent_updates; ALTER TABLE nodes DROP COLUMN auto_update_build');
    old.pragma('user_version = 11');
    old.close();

    const upgraded = new HubStore(path);
    assert.equal(upgraded.schemaVersion, 25);
    assert.deepEqual(upgraded.notificationsOff(ann.id), ['progress']);
    assert.equal(upgraded.signedIn('signin')?.user.id, ann.id);
    assert.deepEqual(upgraded.listTodos(ann.id).map((todo) => todo.title), ['kept']);
    assert.deepEqual(upgraded.setNotification(ann.id, 'progress', true), []);
    assert.deepEqual(upgraded.setNotification(ann.id, 'output', false), ['output']);
    assert.deepEqual(upgraded.setNotification(ann.id, 'online', false), ['output', 'online']);
    // A locked category cannot be stored as off, and the Admin has nothing to switch.
    assert.deepEqual(upgraded.setNotification(ann.id, 'approval', false), ['output', 'online']);
    assert.equal(upgraded.setNotification(admin.id, 'output', false), null);
    upgraded.close();

    const reopened = new HubStore(path);
    assert.deepEqual(reopened.notificationsOff(ann.id), ['output', 'online']);
    assert.deepEqual(reopened.notificationsOff(bob.id), ['progress']);
    assert.deepEqual(reopened.setNotification(ann.id, 'output', true), ['online']);
    // Activity's choice is its own (v21), and keeps only what Activity can show.
    assert.deepEqual(reopened.notificationsOff(ann.id, 'activity'), []);
    assert.deepEqual(reopened.setNotification(ann.id, 'output', false, 'activity'), ['output']);
    assert.deepEqual(reopened.setNotification(ann.id, 'online', false, 'activity'), ['output'], 'the greeting is never in Activity');
    assert.deepEqual(reopened.notificationsOff(ann.id), ['online']);
    reopened.close();
  });

  it('starts every User of a v23 Hub with progress off for their channels, and keeps what else they chose (ADR-0052)', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-progress-')), 'hub.db');
    const seed = new HubStore(path);
    const [ann, bob, carol, dave] = ['ann', 'bob', 'carol', 'dave'].map((username) => seed.addUser({ username, role: 'user', passwordHash: 'hash' }).id);
    assert.deepEqual([seed.notificationsOff(ann!), seed.notificationsOff(ann!, 'activity')], [['progress'], []], 'as a new User starts');
    seed.close();
    const old = new Database(path);
    const kept = old.prepare('UPDATE users SET notifications_off = ?, activity_off = ? WHERE id = ?');
    kept.run(null, null, ann);
    kept.run('["output","done","online"]', '["output"]', bob);
    kept.run('["agent_turn"]', '["agent_turn"]', carol);
    kept.run('["done","online"]', '["done"]', dave);
    old.exec('DROP TABLE session_pins');
    old.pragma('user_version = 23');
    old.close();

    const upgraded = new HubStore(path);
    const off = (id: string | undefined) => [upgraded.notificationsOff(id!), upgraded.notificationsOff(id!, 'activity')];
    assert.equal(upgraded.schemaVersion, 25);
    assert.deepEqual(off(ann), [['progress'], []]);
    // These words were output until now, so whoever hid output from Activity still sees none of them.
    assert.deepEqual(off(bob), [['progress', 'output', 'done', 'online'], ['progress', 'output']]);
    assert.deepEqual(off(carol), [['progress', 'agent_turn'], ['agent_turn']]);
    // Results came as output until now, and come with the Turn's end from here on.
    assert.deepEqual(off(dave), [['progress', 'online'], []]);
    upgraded.setNotification(ann!, 'progress', true);
    upgraded.close();
    const reopened = new HubStore(path);
    assert.deepEqual(reopened.notificationsOff(ann!), [], 'switched on, it stays on');
    reopened.close();
  });

  it('adds upstream state to a v3 Hub without changing accounts, tokens or reports', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-upgrade-')), 'hub.db');
    const seed = new HubStore(path);
    const owner = seed.addUser({ username: 'ann', role: 'user', passwordHash: 'password-hash' });
    seed.addNode('alpha', owner.id, 'node-hash');
    seed.addSignIn('signin-hash', owner.id, Number.MAX_SAFE_INTEGER);
    seed.saveNodeReport('alpha', '{"report":"retained"}');
    seed.close();
    const old = new Database(path);
    old.exec('DROP TABLE session_pins; DROP TABLE assistant_usage; DROP TABLE assistant_prices; DROP TABLE assistant_settings; DROP TABLE assistant_files; DROP TABLE project_knowledge; DROP TABLE todo_links; DROP TABLE todo_steps; DROP TABLE assistant_cards; DROP TABLE assistant_entries; DROP TABLE todos; DROP TABLE session_reads; DROP TABLE upstream_state; DROP TABLE event_feed; DROP TABLE resource_samples; DROP TABLE node_updates; DROP TABLE hub_commands; DROP TABLE execution_receipts; ALTER TABLE node_status DROP COLUMN build; ALTER TABLE users DROP COLUMN notifications_off; ALTER TABLE users DROP COLUMN can_update; ALTER TABLE users DROP COLUMN auto_update_since; ALTER TABLE users DROP COLUMN activity_off; ALTER TABLE users DROP COLUMN agent_updates; ALTER TABLE nodes DROP COLUMN auto_update_build');
    old.pragma('user_version = 3');
    old.close();
    const upgraded = new HubStore(path);
    assert.equal(upgraded.schemaVersion, 25);
    assert.equal(upgraded.user(owner.id)?.password_hash, 'password-hash');
    assert.equal(upgraded.nodeByTokenHash('node-hash')?.owner_id, owner.id);
    assert.equal(upgraded.signedIn('signin-hash')?.user.id, owner.id);
    assert.equal(upgraded.nodeStatus('alpha')?.report, '{"report":"retained"}');
    upgraded.keyValueStore(owner.id, 'test').set('cursor', '42');
    assert.equal(upgraded.keyValueStore(owner.id, 'test').get('cursor'), '42');
    upgraded.close();
  });

  it('adds activity to a v4 Hub without changing accounts, sign-ins or upstream state', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-upgrade-')), 'hub.db');
    const seed = new HubStore(path);
    const owner = seed.addUser({ username: 'ann', role: 'user', passwordHash: 'password-hash' });
    seed.addNode('alpha', owner.id, 'node-hash');
    seed.addSignIn('signin-hash', owner.id, Number.MAX_SAFE_INTEGER);
    seed.keyValueStore(owner.id, 'connector').set('operator', 'phone');
    seed.close();
    const old = new Database(path);
    old.exec('DROP TABLE session_pins; DROP TABLE assistant_usage; DROP TABLE assistant_prices; DROP TABLE assistant_settings; DROP TABLE assistant_files; DROP TABLE project_knowledge; DROP TABLE todo_links; DROP TABLE todo_steps; DROP TABLE assistant_cards; DROP TABLE assistant_entries; DROP TABLE todos; DROP TABLE session_reads; DROP TABLE event_feed; DROP TABLE resource_samples; DROP TABLE node_updates; DROP TABLE hub_commands; DROP TABLE execution_receipts; ALTER TABLE node_status DROP COLUMN build; ALTER TABLE users DROP COLUMN notifications_off; ALTER TABLE users DROP COLUMN can_update; ALTER TABLE users DROP COLUMN auto_update_since; ALTER TABLE users DROP COLUMN activity_off; ALTER TABLE users DROP COLUMN agent_updates; ALTER TABLE nodes DROP COLUMN auto_update_build');
    old.pragma('user_version = 4');
    old.close();

    const upgraded = new HubStore(path);
    try {
      assert.equal(upgraded.schemaVersion, 25);
      assert.equal(upgraded.user(owner.id)?.password_hash, 'password-hash');
      assert.equal(upgraded.nodeByTokenHash('node-hash')?.owner_id, owner.id);
      assert.equal(upgraded.signedIn('signin-hash')?.user.id, owner.id);
      assert.equal(upgraded.keyValueStore(owner.id, 'connector').get('operator'), 'phone');
      assert.deepEqual(upgraded.loadFeed(10), { seq: 0, frames: [] });
    } finally {
      upgraded.close();
    }
  });

  it('persists upstream state independently for each User and namespace', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-upstream-')), 'hub.db');
    const store = new HubStore(path);
    const ann = store.addUser({ username: 'ann', role: 'user', passwordHash: 'x' }).id;
    const bob = store.addUser({ username: 'bob', role: 'user', passwordHash: 'x' }).id;
    store.keyValueStore(ann, 'one').set('operator', 'ann-operator');
    store.keyValueStore(ann, 'two').set('operator', 'other-app');
    store.keyValueStore(bob, 'one').set('operator', 'bob-operator');
    store.close();
    const reopened = new HubStore(path);
    assert.equal(reopened.keyValueStore(ann, 'one').get('operator'), 'ann-operator');
    assert.equal(reopened.keyValueStore(ann, 'two').get('operator'), 'other-app');
    assert.equal(reopened.keyValueStore(bob, 'one').get('operator'), 'bob-operator');
    reopened.keyValueStore(ann, 'one').delete('operator');
    assert.equal(reopened.keyValueStore(ann, 'one').get('operator'), undefined);
    assert.equal(reopened.keyValueStore(bob, 'one').get('operator'), 'bob-operator');
    reopened.close();
  });

  it('keeps the database private and survives reopening', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-hqstore-'));
    const path = join(dir, 'state', 'hub.db');
    const store = new HubStore(path);
    const ann = store.addUser({ username: 'ann', role: 'user', passwordHash: 'x' }).id;
    store.addNode('edge', ann, 'h1');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'state')).mode & 0o777, 0o700);
    store.close();

    const reopened = new HubStore(path);
    assert.equal(reopened.schemaVersion, 25);
    assert.equal(reopened.node('edge')?.token_hash, 'h1');
    reopened.close();
  });

  it('starts over from a single-Operator Hub: its Nodes and devices had no owner', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-hqstore-')), 'hub.db');
    const v1 = new Database(path);
    v1.exec(`
      CREATE TABLE nodes (name TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_seen_at INTEGER);
      CREATE TABLE devices (id TEXT PRIMARY KEY, platform TEXT NOT NULL, token TEXT NOT NULL, label TEXT, created_at INTEGER NOT NULL);
      INSERT INTO nodes VALUES ('edge', 'h1', 1, NULL);
      INSERT INTO devices VALUES ('d_1', 'apns', 't', NULL, 1);
    `);
    v1.pragma('user_version = 1');
    v1.close();

    const store = new HubStore(path);
    assert.equal(store.schemaVersion, 25);
    assert.deepEqual(store.listNodes(), []);
    assert.equal(store.nodeByTokenHash('h1'), null);
    assert.equal(store.device('d_1'), null);
    assert.deepEqual(store.listUsers(), []);
    store.close();
  });

  it('sees another connection\'s writes, as hub add-node from another process would', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-hqstore-')), 'hub.db');
    const serving = new HubStore(path);
    const cli = new HubStore(path);
    const ann = cli.addUser({ username: 'ann', role: 'user', passwordHash: 'x' }).id;
    cli.addNode('late', ann, 'h9');
    assert.equal(serving.nodeByTokenHash('h9')?.name, 'late');
    cli.removeNode('late');
    assert.equal(serving.nodeByTokenHash('h9'), null);
    cli.addSignIn('s1', ann, Number.MAX_SAFE_INTEGER);
    assert.ok(serving.signedIn('s1'));
    cli.setUpdatePermission(ann, true);
    assert.equal(serving.signedIn('s1')?.user.can_update, 1);
    cli.setUpdatePermission(ann, false);
    assert.equal(serving.signedIn('s1')?.user.can_update, 0);
    cli.setDisabled(ann, true);
    assert.equal(serving.signedIn('s1'), null);
    cli.close();
    serving.close();
  });
});

describe('HubStore: the Assistant\'s cards and Todo steps', () => {
  it('upgrades a v12 Hub keeping its Todos, and a removed Node drops its links but not the steps', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-assistant-')), 'hub.db');
    const seed = new HubStore(path);
    const ann = seed.addUser({ username: 'ann', role: 'user', passwordHash: 'x' }).id;
    seed.addNode('alpha', ann, 'h1');
    seed.addTodo(ann, { title: 'kept', notes: 'from before', submission: null });
    seed.close();
    const old = new Database(path);
    old.exec('DROP TABLE session_pins; DROP TABLE assistant_usage; DROP TABLE assistant_prices; DROP TABLE assistant_settings; DROP TABLE assistant_files; DROP TABLE project_knowledge; DROP TABLE todo_links; DROP TABLE todo_steps; DROP TABLE assistant_cards; DROP TABLE assistant_entries; ALTER TABLE users DROP COLUMN auto_update_since; ALTER TABLE users DROP COLUMN activity_off; ALTER TABLE users DROP COLUMN agent_updates; ALTER TABLE nodes DROP COLUMN auto_update_build');
    old.pragma('user_version = 12');
    old.close();

    const store = new HubStore(path);
    try {
      assert.equal(store.schemaVersion, 25);
      assert.deepEqual(store.listTodos(ann).map((t) => [t.title, t.notes]), [['kept', 'from before']]);

      const card = store.addAssistantCard(ann, { kind: 'steps', body: { summary: 'fix it' }, todoId: null });
      const started = store.startAssistantCard(ann, card.id, {
        title: 'fix it', notes: 'my words', submission: 'k1',
        steps: [
          { node: 'alpha', project: 'web', agent: 'claude', approach: 'plan', mode: null, prompt: 'one' },
          { node: 'alpha', project: 'api', agent: 'codex', approach: 'direct', mode: null, prompt: 'two' },
        ],
      });
      assert.ok(started.started);
      // A second Start finds the card already taken and files nothing more.
      const again = store.startAssistantCard(ann, card.id, { title: 'x', notes: '', submission: 'k2', steps: [{ node: 'alpha', project: 'web', agent: 'claude', approach: 'plan', mode: null, prompt: 'dup' }] });
      assert.equal(again.started, false);
      assert.equal(store.todoSteps(ann, started.todo.id).length, 2);
      store.linkTodoStep(started.steps[0]!, 's_one');

      store.removeNode('alpha');
      const steps = store.todoSteps(ann, started.todo.id);
      assert.deepEqual(steps.map((s) => [s.prompt, s.session_id]), [['one', null], ['two', null]]);
    } finally {
      store.close();
    }
  });

  it('upgrades a v16 Hub to cards of changes keeping every card, its Todo and its number (ADR-0036)', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-cards-v17-')), 'hub.db');
    const seed = new HubStore(path);
    const ann = seed.addUser({ username: 'ann', role: 'user', passwordHash: 'x' }).id;
    seed.addNode('alpha', ann, 'h1');
    const steps = seed.addAssistantCard(ann, { kind: 'steps', body: { summary: 'one' }, todoId: null });
    const started = seed.startAssistantCard(ann, steps.id, { title: 't', notes: '', submission: 'k1', steps: [{ node: 'alpha', project: 'web', agent: 'claude', approach: 'plan', mode: null, prompt: 'p' }] });
    assert.ok(started.started);
    seed.finishAssistantCard(ann, steps.id, { todo_id: started.todo.id, steps: [] });
    const old = seed.addAssistantCard(ann, { kind: 'follow_up', body: { node: 'alpha', session_id: 's', text: 'hi' }, todoId: null });
    const replacing = seed.addAssistantCard(ann, { kind: 'end', body: { node: 'alpha', session_id: 's' }, todoId: null, replaces: old.number });
    seed.addAssistantEntry(ann, { kind: 'operator', turn: null, body: { text: 'hello' }, surface: 'page' });
    const before = seed.assistantCards(ann, { since: 0 });
    seed.close();
    // The v16 table, with its narrower checks, and no wake column.
    const db = new Database(path);
    db.exec(`
      CREATE TABLE cards_v16 (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE, number INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('steps', 'follow_up', 'interrupt', 'end')), body TEXT NOT NULL,
        todo_id TEXT REFERENCES todos (id) ON DELETE SET NULL,
        state TEXT NOT NULL CHECK (state IN ('open', 'superseded', 'dismissed', 'starting', 'done')),
        superseded_by TEXT, outcome TEXT, submission TEXT, created_at INTEGER NOT NULL, resolved_at INTEGER, UNIQUE (owner_id, number));
      INSERT INTO cards_v16 SELECT id, owner_id, number, kind, body, todo_id, state, superseded_by, outcome, submission, created_at, resolved_at FROM assistant_cards;
      DROP TABLE assistant_cards;
      ALTER TABLE cards_v16 RENAME TO assistant_cards;
      ALTER TABLE assistant_entries DROP COLUMN wake;
      DROP TABLE session_pins; DROP TABLE assistant_usage; DROP TABLE assistant_prices; DROP TABLE assistant_settings; DROP TABLE assistant_files;
      ALTER TABLE todo_steps DROP COLUMN files;
      ALTER TABLE todo_steps DROP COLUMN options;
      ALTER TABLE users DROP COLUMN auto_update_since; ALTER TABLE users DROP COLUMN activity_off; ALTER TABLE users DROP COLUMN agent_updates;
      ALTER TABLE nodes DROP COLUMN auto_update_build;
    `);
    db.pragma('user_version = 16');
    db.close();

    const store = new HubStore(path);
    try {
      assert.equal(store.schemaVersion, 25);
      assert.deepEqual(store.assistantCards(ann, { since: 0 }), before);
      assert.equal(store.assistantCard(ann, old.id)?.superseded_by, replacing.id);
      assert.equal(store.assistantCard(ann, steps.id)?.todo_id, started.todo.id);
      assert.equal(store.todoSteps(ann, started.todo.id)[0]?.card_id, steps.id);
      assert.equal(store.assistantEntries(ann, { limit: 10 })[0]?.wake, 0);
      const fresh = new Database(path, { readonly: true });
      assert.deepEqual(fresh.pragma('foreign_key_check'), []);
      fresh.close();
      // Numbers keep counting, and a card of changes can run.
      const changes = store.addAssistantCard(ann, { kind: 'actions', body: { actions: [] }, todoId: null });
      assert.equal(changes.number, replacing.number + 1);
      assert.equal(store.takeAssistantCard(ann, changes.id, ['actions'], { status: 'running' }, null), true);
      assert.equal(store.assistantCard(ann, changes.id)?.state, 'running');
      // Deleting the Todo still clears the card's link to it.
      store.removeTodo(ann, started.todo.id);
      assert.equal(store.assistantCard(ann, steps.id)?.todo_id, null);
    } finally {
      store.close();
    }
  });

  it('replaces only the card named, and never shows one User another\'s', () => {
    const { store, ann, bob } = withUsers();
    const one = store.addAssistantCard(ann, { kind: 'steps', body: { n: 1 }, todoId: null });
    const two = store.addAssistantCard(ann, { kind: 'steps', body: { n: 2 }, todoId: null });
    const three = store.addAssistantCard(ann, { kind: 'steps', body: { n: 3 }, todoId: null, replaces: one.number });
    assert.deepEqual(store.assistantCards(ann).map((c) => [c.number, c.state]), [[2, 'open'], [3, 'open']]);
    assert.equal(store.assistantCard(ann, one.id)?.superseded_by, three.id);
    assert.equal(store.assistantCard(ann, two.id)?.state, 'open');
    assert.throws(() => store.addAssistantCard(ann, { kind: 'steps', body: {}, todoId: null, replaces: one.number }), HubStoreError);
    assert.equal(store.assistantCard(bob, two.id), null);
    assert.deepEqual(store.assistantCards(bob), []);
    assert.throws(() => store.startAssistantCard(bob, two.id, { title: 't', notes: '', submission: null, steps: [] }), HubStoreError);
  });
});

describe('HubStore: Project knowledge', () => {
  it('upgrades a v13 Hub keeping its steps, and a Node-scoped entry goes with its Node while a Repository\'s stays', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'boss-knowledge-')), 'hub.db');
    const seed = new HubStore(path);
    const ann = seed.addUser({ username: 'ann', role: 'user', passwordHash: 'x' }).id;
    seed.addNode('alpha', ann, 'h1');
    const card = seed.addAssistantCard(ann, { kind: 'steps', body: {}, todoId: null });
    const started = seed.startAssistantCard(ann, card.id, { title: 't', notes: '', submission: null, steps: [{ node: 'alpha', project: 'web', agent: 'claude', approach: 'plan', mode: null, prompt: 'p' }] });
    assert.ok(started.started);
    seed.close();
    const old = new Database(path);
    old.exec('DROP TABLE project_knowledge');
    // What v17 added, so the store is a v13 one again.
    old.exec('ALTER TABLE assistant_entries DROP COLUMN wake; DROP TABLE session_pins; DROP TABLE assistant_usage; DROP TABLE assistant_prices; DROP TABLE assistant_settings; DROP TABLE assistant_files; ALTER TABLE todo_steps DROP COLUMN files; ALTER TABLE todo_steps DROP COLUMN options; ALTER TABLE users DROP COLUMN auto_update_since; ALTER TABLE users DROP COLUMN activity_off; ALTER TABLE users DROP COLUMN agent_updates; ALTER TABLE nodes DROP COLUMN auto_update_build');
    old.pragma('user_version = 13');
    old.close();

    const store = new HubStore(path);
    try {
      assert.equal(store.schemaVersion, 25);
      assert.equal(store.todoSteps(ann).length, 1);
      store.editKnowledge(ann, { scope: 'alpha/web', projectNode: 'alpha', text: 'node-scoped' });
      store.editKnowledge(ann, { scope: 'github.com/x/web', projectNode: null, text: 'shared' });
      store.removeNode('alpha');
      assert.deepEqual(store.knowledgeFor(ann).map((row) => row.scope), ['github.com/x/web']);
    } finally {
      store.close();
    }
  });
});
