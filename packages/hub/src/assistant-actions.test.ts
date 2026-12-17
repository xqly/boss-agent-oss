import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { event } from '@boss/protocol';
import type { ControlCommand, FileResult, ProjectSummary } from '@boss/protocol';
import { assistantAccess } from './assistant-access.js';
import { CardWatcher } from './assistant-watch.js';
import {
  assistantIdle as idle, call, connectNode, enrol, says as say, ScriptedModel, signIn, silent, startHub, toolResults as results, toolUse as use, until,
} from './test-harness.js';
import type { TestHub } from './test-harness.js';

/**
 * Cards of changes (ADR-0036) against a real HQ and a fake Leader, with a scripted model
 * in DeepSeek's place. What is guarded: nothing changes until the Operator confirms, a
 * confirmed card runs each change once as the Operator's own account, a secret never
 * reaches the model or hub.db, and the Secretary hears each result once.
 */

const PROJECTS: ProjectSummary[] = [{ name: 'web', cwd: '/work/web', description: null, agent: 'claude' }];

/** A Leader's files: path → what it holds, and the path a link there resolves to. */
const FILES = new Map<string, { text: string; real?: string }>([
  ['/work/web/README.md', { text: 'Run pnpm test. Deploy key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz and badge bal_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG' }],
  ['/work/web/key-link', { text: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----', real: '/home/op/.ssh/id_ed25519' }],
]);

function answerFiles(c: Extract<ControlCommand, { type: 'files.query' }>): FileResult {
  const operation = c.operation;
  if (operation.op === 'list') {
    return { op: 'list', path: '/work/web', parent: '/work', truncated: false, entries: [
      { name: 'README.md', path: '/work/web/README.md', kind: 'file', size: 120 },
      { name: '.env', path: '/work/web/.env', kind: 'file', size: 30 },
    ] };
  }
  const file = FILES.get(operation.path);
  if (!file) return { op: 'error', error: 'unsupported' };
  const bytes = Buffer.from(file.text);
  const info = { path: file.real ?? operation.path, name: operation.path.split('/').at(-1)!, size: bytes.length, modified_at: 1, revision: 'r1', kind: 'text' as const, mime: 'text/plain', language: null };
  if (operation.op === 'stat') return { op: 'stat', file: info };
  const slice = bytes.subarray(operation.offset, operation.offset + operation.length);
  return { op: 'read', revision: 'r1', offset: operation.offset, bytes: slice.length, data: slice.toString('base64') };
}

describe('cards of changes (ADR-0036)', () => {
  let hub: TestHub;
  let model: ScriptedModel;
  const sent: ControlCommand[] = [];

  before(async () => {
    model = new ScriptedModel();
    hub = await startHub({ assistantClient: model });
    await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
      projects: PROJECTS,
      features: ['project.add', 'project.remove', 'directory.create', 'files.preview', 'durable.execution'],
      onCommand: (c, node) => {
        sent.push(c);
        if (c.type === 'project.add') {
          node.send(event({ type: 'project.added', request_id: c.request_id, project: { name: c.cwd.split('/').at(-1)!, cwd: c.cwd, description: null, agent: 'claude' }, created: true }));
        }
        if (c.type === 'directory.create') {
          node.send(event({ type: 'notice', session_id: null, level: 'error', text: 'that folder cannot be made', request_id: c.request_id, key: 'notice.directoryCreateFailed', params: { path: `${c.parent}/${c.name}` } }));
        }
        if (c.type === 'files.query') node.send(event({ type: 'files.result', request_id: c.request_id, result: answerFiles(c) }));
      },
    });
  });
  after(() => hub.stop());

  const changes = () => sent.filter((c) => !c.type.endsWith('.query'));

  it('changes nothing until the Operator confirms, then runs each change once as their account, and the Secretary hears what it did', async () => {
    model.script.push(
      () => [use('a1', 'propose_actions', {
        summary: 'Add the docs folder', request: 'add ~/docs as a project',
        actions: [{ type: 'project.add', node: 'alpha', folder: '/work/docs' }],
      })],
      () => say('Proposed card #1.'),
    );
    const before = changes().length;
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'add ~/docs as a project' } });
    const view = await idle(hub);
    assert.equal(changes().length, before, 'a proposal changes nothing');
    const card = (view.cards as any[]).find((c) => c.state === 'open' && c.kind === 'actions');
    assert.equal(card.actions[0].label_key, 'web.assistant.action.projectAdd');

    const requests = model.requests.length;
    const confirmed = await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/confirm`, { headers: { 'idempotency-key': 'confirm-1' } });
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(confirmed.json.status, 'done');
    assert.deepEqual(confirmed.json.actions[0].result, { project: 'docs', folder: '/work/docs', agent: 'claude' });
    const added = changes().filter((c): c is Extract<ControlCommand, { type: 'project.add' }> => c.type === 'project.add');
    assert.deepEqual(added.map((c) => c.cwd), ['/work/docs']);

    // The Secretary answers on its own, once, having read what the change did.
    await idle(hub);
    assert.equal(model.requests.length, requests + 1);
    assert.match(JSON.stringify(model.requests.at(-1)!.messages), /The Operator confirmed card #\d+\. 1\) project\.add: done/);

    // The same key answers what the first confirmation did; another runs nothing.
    const replayed = await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/confirm`, { headers: { 'idempotency-key': 'confirm-1' } });
    assert.equal(replayed.json.status, 'done');
    assert.equal((await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/confirm`)).status, 409);
    assert.equal(changes().filter((c) => c.type === 'project.add').length, 1);
    await idle(hub);
    assert.equal(model.requests.length, requests + 1, 'a replay wakes no one');
  });

  it('stops at the first change that fails and runs none after it', async () => {
    model.script.push(
      () => [use('b1', 'propose_actions', {
        summary: 'Folder then project', request: 'make it',
        actions: [{ type: 'folder.create', node: 'alpha', folder: '/work', name: 'blocked' }, { type: 'project.add', node: 'alpha', folder: '/work/blocked' }],
      })],
      () => say('ok'),
    );
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'make a folder and add it' } });
    const card = ((await idle(hub)).cards as any[]).find((c) => c.state === 'open' && c.body.summary === 'Folder then project');
    const before = changes().filter((c) => c.type === 'project.add').length;
    const confirmed = await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/confirm`);
    assert.equal(confirmed.json.status, 'failed');
    assert.deepEqual(confirmed.json.actions.map((a: any) => a.status), ['failed', 'skipped']);
    assert.equal(confirmed.json.actions[0].key, 'notice.directoryCreateFailed');
    assert.equal(changes().filter((c) => c.type === 'project.add').length, before);
    await idle(hub);
  });

  it('refuses another User\'s Leader when proposed and when confirmed', async () => {
    const bob = signIn(hub.store, 'bob');
    enrol(hub.store, 'beta', bob.user.id);
    model.script.push(
      () => [use('c1', 'propose_actions', { summary: 'x', request: 'x', actions: [{ type: 'leader.remove', node: 'beta' }] })],
      () => say('ok'),
    );
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'remove beta' } });
    await idle(hub);
    assert.match(results(model).get('c1')!, /^Error: action 1 \(leader\.remove\): there is no Node named beta/);
    // A card naming it anyway, as a stale or forged one would, runs nothing.
    const forged = hub.store.addAssistantCard(hub.user.id, { kind: 'actions', body: { summary: 'x', request: 'x', actions: [{ type: 'leader.remove', node: 'beta' }] }, todoId: null });
    const refused = await call(hub, 'POST', `/api/v1/assistant/cards/${forged.id}/confirm`);
    assert.equal(refused.status, 404);
    assert.ok(hub.store.node('beta'), 'bob\'s Leader is still there');
    assert.equal(hub.store.assistantCard(hub.user.id, forged.id)?.state, 'open');
    assert.equal((await call(hub, 'POST', `/api/v1/assistant/cards/${forged.id}/dismiss`)).status, 204);
  });

  it('confirms a card that shows a secret on the page alone, shows the badge once, and keeps it from hub.db and the model', async () => {
    model.script.push(
      () => [use('d1', 'propose_actions', { summary: 'New Leader', request: 'add leader gamma', actions: [{ type: 'leader.add', name: 'gamma' }] })],
      () => say('Proposed; confirm it on the page.'),
    );
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'add leader gamma' } });
    const card = ((await idle(hub)).cards as any[]).find((c) => c.state === 'open' && c.body.summary === 'New Leader');
    assert.equal(card.page_only, true);
    assert.match(results(model).get('d1')!, /on the page only/);

    const chat = assistantAccess({
      store: hub.store, registry: hub.server.registry, state: hub.server.state, assistant: hub.server.assistant, logger: silent,
      createWaitMs: 300, todoChanged: () => {}, call: (id, c) => hub.server.call(id, c),
    }, hub.user.id, 'hub:operator');
    assert.deepEqual(await chat.confirm(card.id), { ok: false, code: 'page_only' });
    assert.equal(chat.card(card.number)?.page_only, true);
    assert.equal(hub.store.node('gamma'), null);

    const confirmed = await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/confirm`, { headers: { 'idempotency-key': 'badge-1' } });
    assert.equal(confirmed.status, 200, confirmed.text);
    const token = confirmed.json.secret.token as string;
    assert.match(token, /^bal_/);
    assert.equal(confirmed.json.secret.node, 'gamma');
    assert.ok(hub.store.node('gamma'));
    await idle(hub);

    const stored = JSON.stringify(hub.store.assistantCard(hub.user.id, card.id));
    const window = JSON.stringify(hub.store.assistantEntries(hub.user.id, { limit: 5000 }));
    assert.ok(!stored.includes(token) && !window.includes(token), 'hub.db never holds the badge');
    assert.ok(!JSON.stringify(model.requests).includes(token), 'the model never reads the badge');
    const replayed = await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/confirm`, { headers: { 'idempotency-key': 'badge-1' } });
    assert.equal(replayed.json.secret, undefined, 'a badge is shown once');
  });

  it('withholds secret files, a link to one included, and masks token-shaped text', async () => {
    model.script.push(
      () => [
        use('e1', 'read_files', { node: 'alpha', path: '~/.ssh/id_rsa' }),
        use('e2', 'read_files', { node: 'alpha', path: '/work/web/key-link' }),
        use('e3', 'read_files', { node: 'alpha', path: '/work/web/README.md' }),
        use('e4', 'read_files', { node: 'alpha', path: '/work/web' }),
      ],
      () => say('ok'),
    );
    const queried = sent.filter((c) => c.type === 'files.query').length;
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'what does the readme say' } });
    await idle(hub);
    const answered = results(model);
    assert.match(answered.get('e1')!, /withheld/);
    assert.match(answered.get('e2')!, /withheld/);
    assert.ok(!answered.get('e2')!.includes('PRIVATE KEY'));
    assert.match(answered.get('e3')!, /Run pnpm test/);
    assert.ok(!answered.get('e3')!.includes('sk-ant-api03') && !answered.get('e3')!.includes('bal_abcdef'), answered.get('e3'));
    assert.match(answered.get('e4')!, /"name":".env","kind":"file","withheld":true/);
    // The secret path was never even asked for.
    const paths = sent.filter((c) => c.type === 'files.query').slice(queried).map((c) => JSON.stringify((c as Extract<ControlCommand, { type: 'files.query' }>).operation));
    assert.ok(paths.every((p) => !p.includes('.ssh/id_rsa')));
  });

  it('answers a waking event left by a stopped HQ once, and only once', async () => {
    const requests = model.requests.length;
    hub.store.addAssistantEntry(hub.user.id, { kind: 'event', turn: null, body: { type: 'card.settled', card: 99, kind: 'actions', ok: true, results: [] }, surface: 'page', submission: 'card:x:settled', wake: true });
    hub.server.assistant.resume();
    hub.server.assistant.resume();
    await idle(hub);
    assert.equal(model.requests.length, requests + 1);
    assert.match(JSON.stringify(model.requests.at(-1)!.messages), /Card #99 finished/);
    // The same key stores nothing twice.
    hub.store.addAssistantEntry(hub.user.id, { kind: 'event', turn: null, body: { type: 'card.settled', card: 99, kind: 'actions', ok: true, results: [] }, surface: 'page', submission: 'card:x:settled', wake: true });
    hub.server.assistant.resume();
    await idle(hub);
    assert.equal(model.requests.length, requests + 1);
  });
});

describe('the card watcher (ADR-0036)', () => {
  it('settles a change that finishes later once, however often it looks', async () => {
    const model = new ScriptedModel();
    const hub = await startHub({ assistantClient: model });
    try {
      enrol(hub.store, 'alpha');
      const card = hub.store.addAssistantCard(hub.user.id, { kind: 'actions', body: { summary: 'u', request: 'u', actions: [{ type: 'leader.update', node: 'alpha' }] }, todoId: null });
      const outcome = { status: 'running', surface: 'page', actions: [{ type: 'leader.update', status: 'running', watch: { kind: 'leader.update', node: 'alpha', update_id: 'up1' } }] };
      assert.ok(hub.store.takeAssistantCard(hub.user.id, card.id, ['actions'], outcome, null));
      let stage = 'downloading';
      const deps = { ...hub.server.cardDeps(), call: async () => ({ status: 200, body: { update: { update_id: 'up1', stage } } }) };
      const watcher = new CardWatcher(deps, 10);
      await watcher.check();
      assert.equal(hub.store.assistantCard(hub.user.id, card.id)?.state, 'running');
      stage = 'succeeded';
      await Promise.all([watcher.check(), watcher.check()]);
      await watcher.check();
      watcher.stop();
      const settled = hub.store.assistantCard(hub.user.id, card.id)!;
      assert.equal(settled.state, 'done');
      assert.equal(JSON.parse(settled.outcome!).actions[0].status, 'done');
      const events = hub.store.assistantEntries(hub.user.id, { limit: 50 }).filter((e) => e.kind === 'event' && JSON.parse(e.body).type === 'card.settled');
      assert.equal(events.length, 1);
      assert.equal(events[0]!.wake, 1);
      await until(() => !hub.store.hasUnansweredAssistantMessage(hub.user.id), 'the Secretary to take the result');
    } finally {
      await hub.stop();
    }
  });
});
