import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { event } from '@boss/protocol';
import { createUser } from './accounts.js';
import { CLOSE_FORBIDDEN, CLOSE_UNAUTHORISED } from './wire.js';
import {
  FakeNode,
  StreamClient,
  approvalSummary,
  call,
  connectNode,
  enrol,
  sessionSummary,
  signIn,
  sleep,
  startHub,
  until,
  withTimeout,
} from './test-harness.js';
import type { TestHub } from './test-harness.js';

/**
 * Users own Nodes (ADR-0012). The lines that must hold: a User sees and steers only
 * their own Nodes, over the API and the stream alike, and another User's Node is
 * indistinguishable from none; the Admin manages accounts and sees no Session, prompt
 * or Approval of anyone's; and ending a sign-in ends its stream.
 */

describe('Signing in over the API', () => {
  let hub: TestHub;

  before(async () => {
    hub = await startHub();
    await createUser(hub.store, { username: 'ann', role: 'user', password: 'ann-password' });
  });
  after(async () => {
    await hub.stop();
  });

  it('signs in with a username and password, and the token works', async () => {
    const res = await call(hub, 'POST', '/api/v1/signin', { token: null, body: { username: 'ann', password: 'ann-password' } });
    assert.equal(res.status, 200);
    assert.match(res.json.token, /^bau_/);
    assert.equal(res.json.user.username, 'ann');
    assert.equal(res.json.user.role, 'user');
    assert.deepEqual(res.json.user.permissions, { update: false });
    assert.equal(res.json.user.password_hash, undefined);
    assert.equal(typeof res.json.expires_at, 'number');

    const me = await call(hub, 'GET', '/api/v1/me', { token: res.json.token });
    assert.equal(me.status, 200);
    assert.deepEqual(me.json, { user: res.json.user, decided_by: 'hub:ann' });
  });

  it('answers a wrong password and an unknown User with the same 401', async () => {
    const wrong = await call(hub, 'POST', '/api/v1/signin', { token: null, body: { username: 'ann', password: 'not-it-at-all' } });
    const unknown = await call(hub, 'POST', '/api/v1/signin', { token: null, body: { username: 'zed', password: 'ann-password' } });
    assert.equal(wrong.status, 401);
    assert.deepEqual(wrong.json, unknown.json);
    assert.equal(wrong.json.error.code, 'wrong_password');
  });

  it('refuses a malformed sign-in', async () => {
    const res = await call(hub, 'POST', '/api/v1/signin', { token: null, body: { username: 'ann' } });
    assert.equal(res.status, 400);
    assert.equal((await call(hub, 'GET', '/api/v1/signin', { token: null })).status, 405);
  });

  it('locks a username out with 429 after five failures', async () => {
    await createUser(hub.store, { username: 'locked', role: 'user', password: 'right-password' });
    for (let i = 0; i < 5; i++) {
      await call(hub, 'POST', '/api/v1/signin', { token: null, body: { username: 'locked', password: `guess-${i}-x` } });
    }
    const res = await call(hub, 'POST', '/api/v1/signin', { token: null, body: { username: 'locked', password: 'right-password' } });
    assert.equal(res.status, 429);
    assert.equal(res.json.error.code, 'too_many_attempts');
    assert.equal(res.headers.get('retry-after'), '900');
  });

  it('signs out: the token stops working at once', async () => {
    const { token } = signIn(hub.store, 'ann');
    assert.equal((await call(hub, 'POST', '/api/v1/signout', { token })).status, 204);
    const after = await call(hub, 'GET', '/api/v1/me', { token });
    assert.equal(after.status, 401);
    assert.equal(after.json.error.code, 'unauthorised');
  });

  it('changes a password, and the other sign-ins end', async () => {
    const here = signIn(hub.store, 'ann').token;
    const there = signIn(hub.store, 'ann').token;
    const wrong = await call(hub, 'POST', '/api/v1/me/password', { token: here, body: { current: 'nope-nope', password: 'brand-new-pw' } });
    assert.equal(wrong.status, 403);
    const weak = await call(hub, 'POST', '/api/v1/me/password', { token: here, body: { current: 'ann-password', password: 'short' } });
    assert.equal(weak.status, 400);
    assert.equal(weak.json.error.code, 'weak_password');
    const ok = await call(hub, 'POST', '/api/v1/me/password', { token: here, body: { current: 'ann-password', password: 'brand-new-pw' } });
    assert.equal(ok.status, 204);
    assert.equal((await call(hub, 'GET', '/api/v1/me', { token: here })).status, 200);
    assert.equal((await call(hub, 'GET', '/api/v1/me', { token: there })).status, 401);
  });
});

describe('Two Users, one Hub', () => {
  let hub: TestHub;
  let bob: { token: string; id: string };
  let annNode: FakeNode;
  let bobNode: FakeNode;

  before(async () => {
    hub = await startHub();
    const b = signIn(hub.store, 'bob');
    bob = { token: b.token, id: b.user.id };
    // `operator` is the harness's default User; call it ann's side here.
    annNode = await connectNode(hub, 'ann-box', enrol(hub.store, 'ann-box'), {
      inventory: { sessions: [sessionSummary('s_ann')], approvals: [approvalSummary('a_ann', 's_ann')] },
    });
    bobNode = await connectNode(hub, 'bob-box', enrol(hub.store, 'bob-box', bob.id), {
      inventory: { sessions: [sessionSummary('s_bob')], approvals: [approvalSummary('a_bob', 's_bob')] },
    });
  });
  after(async () => {
    await annNode.close();
    await bobNode.close();
    await hub.stop();
  });

  it('lists each User only their own Nodes, Sessions and Approvals', async () => {
    const annNodes = await call(hub, 'GET', '/api/v1/nodes');
    assert.deepEqual(annNodes.json.nodes.map((n: { name: string }) => n.name), ['ann-box']);
    const bobNodes = await call(hub, 'GET', '/api/v1/nodes', { token: bob.token });
    assert.deepEqual(bobNodes.json.nodes.map((n: { name: string }) => n.name), ['bob-box']);

    const inventory = await call(hub, 'GET', '/api/v1/inventory', { token: bob.token });
    assert.deepEqual(inventory.json.nodes.map((n: { node: string }) => n.node), ['bob-box']);
    const sessions = await call(hub, 'GET', '/api/v1/sessions', { token: bob.token });
    assert.deepEqual(sessions.json.sessions.map((s: { session_id: string }) => s.session_id), ['s_bob']);
    const approvals = await call(hub, 'GET', '/api/v1/approvals', { token: bob.token });
    assert.deepEqual(approvals.json.approvals.map((a: { approval_id: string }) => a.approval_id), ['a_bob']);
    const asked = await call(hub, 'GET', '/api/v1/approvals?node=ann-box', { token: bob.token });
    assert.deepEqual(asked.json.approvals, []);
  });

  it('answers another User\'s Node exactly as a Node that does not exist', async () => {
    for (const path of ['/api/v1/nodes/ann-box/inventory', '/api/v1/nodes/ann-box/projects', '/api/v1/nodes/ann-box/directories', '/api/v1/nodes/ann-box/history']) {
      const theirs = await call(hub, 'GET', path, { token: bob.token });
      const none = await call(hub, 'GET', path.replace('ann-box', 'no-such-box'), { token: bob.token });
      assert.equal(theirs.status, 404, path);
      assert.equal(theirs.json.error.code, 'unknown_node');
      assert.equal(theirs.json.error.message.replace('ann-box', 'X'), none.json.error.message.replace('no-such-box', 'X'));
    }
    const decide = await call(hub, 'POST', '/api/v1/nodes/ann-box/approvals/a_ann/decide', { token: bob.token, body: { decision: 'allow_once' } });
    assert.equal(decide.status, 404);
    const removed = await call(hub, 'DELETE', '/api/v1/nodes/ann-box', { token: bob.token });
    assert.equal(removed.status, 404);
    await sleep(50);
    assert.deepEqual(annNode.of('approval.decide'), []);
    assert.ok(hub.store.node('ann-box'));
  });

  it('streams each User only their own Nodes\' events, live and replayed', async () => {
    const annStream = await StreamClient.open(hub, { query: '?since=0' });
    const bobStream = await StreamClient.open(hub, { token: bob.token, query: '?since=0' });
    await annStream.find((f) => f.t === 'hello');
    await bobStream.find((f) => f.t === 'hello');
    annNode.send(event({ type: 'turn.output', session_id: 's_ann', turn_id: 't', text: 'ann only' }));
    bobNode.send(event({ type: 'turn.output', session_id: 's_bob', turn_id: 't', text: 'bob only' }));
    await annStream.find((f) => f.t === 'event' && f.event.text === 'ann only');
    await bobStream.find((f) => f.t === 'event' && f.event.text === 'bob only');
    await sleep(50);
    const nodesSeen = (s: StreamClient) => new Set(s.frames.filter((f) => f.node).map((f) => f.node));
    assert.deepEqual([...nodesSeen(annStream)], ['ann-box']);
    assert.deepEqual([...nodesSeen(bobStream)], ['bob-box']);

    const replay = await call(hub, 'GET', '/api/v1/events?since=0', { token: bob.token });
    assert.ok(replay.json.events.length > 0);
    assert.ok(replay.json.events.every((f: { node: string }) => f.node === 'bob-box'));
    await annStream.close();
    await bobStream.close();
  });

  it('decides as the User who asked', async () => {
    const node = bobNode;
    const decided = node.next('approval.decide');
    void call(hub, 'POST', '/api/v1/nodes/bob-box/approvals/a_bob/decide', { token: bob.token, body: { decision: 'deny' } });
    assert.equal((await decided).decided_by, 'hub:bob');
  });

  it('keeps each User\'s phones to themselves', async () => {
    const mine = await call(hub, 'POST', '/api/v1/devices', { token: bob.token, body: { platform: 'fcm', token: 'bob-phone' } });
    assert.equal(mine.status, 201);
    const annList = await call(hub, 'GET', '/api/v1/devices');
    assert.deepEqual(annList.json.devices, []);
    const gone = await call(hub, 'DELETE', `/api/v1/devices/${mine.json.device.id}`);
    assert.equal(gone.status, 404);
    // Naming bob's phone gets ann no one else's name on her decisions.
    const interrupted = annNode.next('turn.interrupt');
    await call(hub, 'POST', '/api/v1/nodes/ann-box/sessions/s_ann/interrupt', { headers: { 'X-Boss-Device': mine.json.device.id } });
    assert.equal((await interrupted).decided_by, 'hub:operator');
  });
});

describe('Adding and removing Nodes', () => {
  let hub: TestHub;
  let bob: string;

  before(async () => {
    hub = await startHub();
    bob = signIn(hub.store, 'bob').token;
  });
  after(async () => {
    await hub.stop();
  });

  it('adds a Node and hands its token over once', async () => {
    const res = await call(hub, 'POST', '/api/v1/nodes', { body: { name: 'laptop' } });
    assert.equal(res.status, 201);
    assert.equal(res.json.node.name, 'laptop');
    assert.match(res.json.token, /^bal_/);
    assert.equal(hub.store.node('laptop')?.owner_id, hub.user.id);
    const node = await connectNode(hub, 'laptop', res.json.token);
    assert.equal(node.name, 'laptop');
    const listed = await call(hub, 'GET', '/api/v1/nodes');
    assert.equal(listed.json.nodes[0].online, true);
    assert.equal(JSON.stringify(listed.json).includes(res.json.token), false, 'the token is never shown again');
    await node.close();
  });

  it('refuses a bad name, and one any User has taken', async () => {
    const bad = await call(hub, 'POST', '/api/v1/nodes', { body: { name: 'My Laptop' } });
    assert.equal(bad.status, 400);
    await call(hub, 'POST', '/api/v1/nodes', { body: { name: 'taken' } });
    const again = await call(hub, 'POST', '/api/v1/nodes', { token: bob, body: { name: 'taken' } });
    assert.equal(again.status, 409);
    assert.equal(again.json.error.code, 'name_taken');
  });

  it('rotates a token: the Node is cut off, and only the new token gets back in', async () => {
    const added = await call(hub, 'POST', '/api/v1/nodes', { body: { name: 'rotor' } });
    const node = await connectNode(hub, 'rotor', added.json.token);
    const rotated = await call(hub, 'POST', '/api/v1/nodes/rotor/token');
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.json.token, added.json.token);
    assert.equal((await withTimeout(node.closed, 'the cut-off')).code, CLOSE_UNAUTHORISED);
    await assert.rejects(FakeNode.connect(hub.wsBase, added.json.token));
    const back = await connectNode(hub, 'rotor', rotated.json.token);
    await back.close();
  });

  it('removes a Node: cut off, forgotten, its name free again', async () => {
    const added = await call(hub, 'POST', '/api/v1/nodes', { body: { name: 'doomed' } });
    const node = await connectNode(hub, 'doomed', added.json.token, { inventory: { sessions: [sessionSummary('s_d')] } });
    const res = await call(hub, 'DELETE', '/api/v1/nodes/doomed');
    assert.equal(res.status, 204);
    assert.equal((await withTimeout(node.closed, 'the cut-off')).code, CLOSE_UNAUTHORISED);
    assert.equal(hub.store.node('doomed'), null);
    assert.deepEqual(hub.server.state.sessions('doomed'), []);
    const reused = await call(hub, 'POST', '/api/v1/nodes', { token: bob, body: { name: 'doomed' } });
    assert.equal(reused.status, 201);
    const history = await call(hub, 'GET', '/api/v1/events?since=0', { token: bob });
    assert.deepEqual(history.json.events, [], 'bob inherits nothing of the name\'s past');
  });
});

describe('The Admin', () => {
  let hub: TestHub;
  let admin: string;

  before(async () => {
    hub = await startHub();
    admin = signIn(hub.store, 'admin', 'admin').token;
  });
  after(async () => {
    await hub.stop();
  });

  it('lists every account with its Nodes\' names and whether they are online, and nothing more', async () => {
    const node = await connectNode(hub, 'op-box', enrol(hub.store, 'op-box'), {
      inventory: { sessions: [sessionSummary('s_secret')], approvals: [approvalSummary('a_secret', 's_secret')] },
    });
    const res = await call(hub, 'GET', '/api/v1/users', { token: admin });
    assert.equal(res.status, 200);
    const operator = res.json.users.find((u: { username: string }) => u.username === 'operator');
    assert.deepEqual(Object.keys(operator).sort(), ['created_at', 'disabled', 'id', 'last_signin_at', 'nodes', 'permissions', 'role', 'username']);
    assert.equal(operator.nodes.length, 1);
    assert.deepEqual(Object.keys(operator.nodes[0]).sort(), ['last_seen_at', 'name', 'online']);
    assert.equal(operator.nodes[0].online, true);
    assert.equal(res.text.includes('s_secret') || res.text.includes('a_secret') || res.text.includes('password_hash'), false);
    await node.close();
  });

  it('is refused every Node route, and the stream', async () => {
    for (const [method, path] of [
      ['GET', '/api/v1/nodes'],
      ['POST', '/api/v1/nodes'],
      ['GET', '/api/v1/inventory'],
      ['GET', '/api/v1/approvals'],
      ['GET', '/api/v1/sessions'],
      ['GET', '/api/v1/events'],
      ['GET', '/api/v1/devices'],
      ['GET', '/api/v1/nodes/op-box/inventory'],
    ] as const) {
      const res = await call(hub, method, path, { token: admin, ...(method === 'POST' ? { body: {} } : {}) });
      assert.equal(res.status, 403, `${method} ${path}`);
      assert.equal(res.json.error.code, 'users_only');
    }
    const stream = await StreamClient.open(hub, { token: admin });
    assert.equal((await withTimeout(stream.closed, 'the refusal')).code, CLOSE_FORBIDDEN);
  });

  it('is the only one who may manage accounts', async () => {
    const res = await call(hub, 'GET', '/api/v1/users');
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'admin_only');
  });

  it('creates a User, generating a password shown once', async () => {
    const res = await call(hub, 'POST', '/api/v1/users', { token: admin, body: { username: 'carol' } });
    assert.equal(res.status, 201);
    assert.equal(res.json.user.role, 'user');
    assert.equal(res.json.password.length, 16);
    const signedIn = await call(hub, 'POST', '/api/v1/signin', { token: null, body: { username: 'carol', password: res.json.password } });
    assert.equal(signedIn.status, 200);

    const chosen = await call(hub, 'POST', '/api/v1/users', { token: admin, body: { username: 'dave', password: 'dave-password' } });
    assert.equal(chosen.json.password, null);
    const taken = await call(hub, 'POST', '/api/v1/users', { token: admin, body: { username: 'carol' } });
    assert.equal(taken.status, 409);
    assert.equal(taken.json.error.code, 'username_taken');
    const bad = await call(hub, 'POST', '/api/v1/users', { token: admin, body: { username: 'no spaces' } });
    assert.equal(bad.status, 400);
  });

  it('resets a password: the old sign-ins end and their streams close', async () => {
    const { token } = signIn(hub.store, 'erin');
    const stream = await StreamClient.open(hub, { token });
    await stream.find((f) => f.t === 'hello');
    const res = await call(hub, 'POST', '/api/v1/users/erin/password', { token: admin });
    assert.equal(res.status, 200);
    assert.equal(res.json.password.length, 16);
    assert.equal((await withTimeout(stream.closed, 'the stream to close')).code, CLOSE_UNAUTHORISED);
    assert.equal((await call(hub, 'GET', '/api/v1/me', { token })).status, 401);
    const again = await call(hub, 'POST', '/api/v1/signin', { token: null, body: { username: 'erin', password: res.json.password } });
    assert.equal(again.status, 200);
  });

  it('disables a User — signed out, refused, their Nodes hidden — and enables them again', async () => {
    const frank = signIn(hub.store, 'frank');
    await createUser(hub.store, { username: 'frank2', role: 'user', password: 'frank-password' });
    const stream = await StreamClient.open(hub, { token: frank.token });
    await stream.find((f) => f.t === 'hello');
    assert.equal((await call(hub, 'POST', '/api/v1/users/frank/disable', { token: admin })).status, 204);
    assert.equal((await withTimeout(stream.closed, 'the stream to close')).code, CLOSE_UNAUTHORISED);
    assert.equal((await call(hub, 'GET', '/api/v1/me', { token: frank.token })).status, 401);
    const listed = await call(hub, 'GET', '/api/v1/users', { token: admin });
    assert.equal(listed.json.users.find((u: { username: string }) => u.username === 'frank').disabled, true);
    assert.equal((await call(hub, 'POST', '/api/v1/users/frank/enable', { token: admin })).status, 204);
    assert.equal((await call(hub, 'GET', '/api/v1/me', { token: frank.token })).status, 401, 'enabling brings back no old sign-in');
  });

  it('cannot reach another Admin, or anyone who does not exist', async () => {
    signIn(hub.store, 'root', 'admin');
    for (const path of ['/api/v1/users/root/disable', '/api/v1/users/root/password', '/api/v1/users/nobody/disable']) {
      const res = await call(hub, 'POST', path, { token: admin });
      assert.equal(res.status, 404, path);
      assert.equal(res.json.error.code, 'unknown_user');
    }
  });
});

describe('account update permissions', () => {
  it('lets only the Admin grant and revoke independent permissions without ending sign-ins', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const admin = signIn(hub.store, 'admin', 'admin').token;
    const ann = signIn(hub.store, 'ann');
    const path = (name: string) => `/api/v1/users/${name}/permissions`;
    const set = (name: string, update: boolean) => call(hub, 'PUT', path(name), { token: admin, body: { update } });
    assert.deepEqual((await call(hub, 'GET', '/api/v1/me', { token: admin })).json.user.permissions, { update: true });
    assert.equal((await call(hub, 'PUT', path('operator'), { token: null, body: { update: true } })).status, 401);
    assert.equal((await call(hub, 'PUT', path('operator'), { body: { update: true } })).status, 403);

    const granted = await set('operator', true);
    assert.equal(granted.status, 200);
    assert.deepEqual(granted.json.user.permissions, { update: true });
    assert.equal(granted.json.user.role, 'user');
    assert.equal(granted.json.user.password_hash, undefined);
    assert.equal((await set('operator', true)).status, 200, 'setting a permission is idempotent');
    assert.deepEqual((await call(hub, 'GET', '/api/v1/me', { token: ann.token })).json.user.permissions, { update: false });
    assert.equal((await set('ann', true)).status, 200);
    assert.equal((await call(hub, 'GET', '/api/v1/users')).status, 403, 'an updater still cannot manage accounts');
    assert.equal((await call(hub, 'PUT', path('ann'), { body: { update: false } })).status, 403);
    assert.equal((await set('operator', false)).status, 200);
    assert.deepEqual((await call(hub, 'GET', '/api/v1/me')).json.user.permissions, { update: false });
    assert.deepEqual((await call(hub, 'GET', '/api/v1/me', { token: ann.token })).json.user.permissions, { update: true });
    const users = (await call(hub, 'GET', '/api/v1/users', { token: admin })).json.users;
    assert.equal(users.find((user: any) => user.username === 'ann').permissions.update, true);

    await call(hub, 'POST', '/api/v1/users/ann/disable', { token: admin });
    assert.equal((await set('ann', false)).status, 200, 'disabled accounts may also be configured');
    await call(hub, 'POST', '/api/v1/users/ann/enable', { token: admin });
    assert.equal((await call(hub, 'GET', '/api/v1/me', { token: ann.token })).status, 401, 'a permission edit does not revive revoked tokens');
  });

  it('validates the update switch and never changes an Admin', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const admin = signIn(hub.store, 'admin', 'admin').token;
    const path = '/api/v1/users/operator/permissions';
    for (const body of [{}, { update: 1 }, { update: 'true' }, { update: null }, { update: true, role: 'admin' }, { other: true }]) {
      assert.equal((await call(hub, 'PUT', path, { token: admin, body })).status, 400);
    }
    assert.equal((await call(hub, 'POST', path, { token: admin, body: { update: true } })).status, 405);
    for (const username of ['admin', 'missing']) {
      const res = await call(hub, 'PUT', `/api/v1/users/${username}/permissions`, { token: admin, body: { update: false } });
      assert.deepEqual([res.status, res.json.error.code], [404, 'unknown_user']);
    }
    assert.deepEqual((await call(hub, 'GET', '/api/v1/me')).json.user.permissions, { update: false });
  });
});

describe('Stream sign-ins', () => {
  let hub: TestHub;

  before(async () => {
    hub = await startHub();
  });
  after(async () => {
    await hub.stop();
  });

  it('closes a stream whose sign-in ended, at the next ping', async () => {
    const { token } = signIn(hub.store, 'operator');
    const stream = await StreamClient.open(hub, { token });
    await stream.find((f) => f.t === 'hello');
    // Behind the API's back, as `boss hq reset-password` in another process would.
    hub.store.setPassword(hub.user.id, 'unset');
    const closed = await withTimeout(stream.closed, 'the ping to notice', 3_000);
    assert.equal(closed.code, CLOSE_UNAUTHORISED);
  });

  it('keeps the stream of the tab that changed its own password', async () => {
    await createUser(hub.store, { username: 'gina', role: 'user', password: 'gina-password' });
    const signedIn = await call(hub, 'POST', '/api/v1/signin', { token: null, body: { username: 'gina', password: 'gina-password' } });
    const token = signedIn.json.token as string;
    const other = signIn(hub.store, 'gina').token;
    const mine = await StreamClient.open(hub, { token });
    const theirs = await StreamClient.open(hub, { token: other });
    await mine.find((f) => f.t === 'hello');
    await theirs.find((f) => f.t === 'hello');
    await call(hub, 'POST', '/api/v1/me/password', { token, body: { current: 'gina-password', password: 'gina-new-pass' } });
    assert.equal((await withTimeout(theirs.closed, 'the other tab to close')).code, CLOSE_UNAUTHORISED);
    await sleep(700);
    await until(() => mine.socket.readyState === mine.socket.OPEN, 'this tab to stay open', 100);
    await mine.close();
  });
});
