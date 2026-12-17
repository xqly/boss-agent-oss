import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { StreamClient, call, signIn, sleep, startHub, until } from './test-harness.js';
import type { TestHub } from './test-harness.js';

describe('Client API: Todos', () => {
  let hub: TestHub;
  before(async () => {
    hub = await startHub();
  });
  after(async () => {
    await hub.stop();
  });

  it('keeps each User\'s Todos their own, on every route and on the stream', async () => {
    const bob = signIn(hub.store, 'bob').token;
    const admin = signIn(hub.store, 'admin', 'admin').token;
    const mine = await StreamClient.open(hub);
    const theirs = await StreamClient.open(hub, { token: bob });
    await mine.find((frame) => frame.t === 'hello');
    await theirs.find((frame) => frame.t === 'hello');

    const added = await call(hub, 'POST', '/api/v1/todos', { body: { title: ' Ship\nthe  release ', notes: 'line one\r\nline two' } });
    assert.equal(added.status, 201);
    const { id } = added.json.todo;
    assert.equal(added.json.todo.title, 'Ship the release', 'a title is one line');
    assert.equal(added.json.todo.notes, 'line one\nline two');
    assert.equal(added.json.todo.done_at, null);
    assert.equal(added.json.todo.owner_id, undefined);
    await mine.find((frame) => frame.t === 'todo.changed' && frame.todo_id === id, 'the owner told of the new Todo');

    assert.deepEqual((await call(hub, 'GET', '/api/v1/todos', { token: bob })).json.todos, []);
    for (const [method, body] of [['PATCH', { done: true }], ['DELETE', undefined]] as const) {
      const res = await call(hub, method, `/api/v1/todos/${id}`, { token: bob, ...(body ? { body } : {}) });
      assert.equal(res.status, 404, `${method} of another User's Todo`);
      assert.equal(res.json.error.code, 'unknown_todo');
    }
    assert.equal((await call(hub, 'GET', '/api/v1/todos', { token: admin })).status, 403);

    const done = await call(hub, 'PATCH', `/api/v1/todos/${id}`, { body: { done: true } });
    assert.equal(done.status, 200);
    assert.equal(typeof done.json.todo.done_at, 'number');
    assert.equal(done.json.todo.title, 'Ship the release', 'what was not given is kept');
    assert.equal((await call(hub, 'DELETE', `/api/v1/todos/${id}`)).status, 204);
    assert.deepEqual((await call(hub, 'GET', '/api/v1/todos')).json.todos, []);
    await until(() => mine.frames.filter((frame) => frame.t === 'todo.changed').length === 3, 'every change told');

    await sleep(50);
    assert.deepEqual(theirs.frames.filter((frame) => frame.t === 'todo.changed'), [], 'nothing of another User\'s Todos reaches this stream');
    await mine.close();
    await theirs.close();
  });

  it('adds a Todo once however often an add whose answer was lost is retried', async () => {
    const token = signIn(hub.store, 'carol').token;
    const add = (key: string) => call(hub, 'POST', '/api/v1/todos', { token, headers: { 'Idempotency-Key': key }, body: { title: 'Renew the certificate' } });
    const first = await add('k-1');
    const retried = await add('k-1');
    assert.equal(first.status, 201);
    assert.equal(retried.status, 201);
    assert.equal(retried.json.todo.id, first.json.todo.id);
    assert.notEqual((await add('k-2')).json.todo.id, first.json.todo.id, 'a new key is a new Todo');
    assert.equal((await call(hub, 'GET', '/api/v1/todos', { token })).json.todos.length, 2);
  });
});
