import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { event } from '@boss/protocol';
import type { ControlCommand, ProjectSummary } from '@boss/protocol';
import { HubStore } from './store.js';
import {
  assistantIdle as idle, call, connectNode, enrol, says as say, ScriptedModel, signIn, startHub, toolResults as results, toolUse as use, until,
} from './test-harness.js';
import type { TestHub } from './test-harness.js';

/**
 * Commands and files (ADR-0038), against a real HQ and fake Leaders, with a scripted
 * model. What is guarded: a command runs only on Run, once, as the card's run; HQ never
 * asks a Leader that cannot run one; a command cut off by a restart is never run again;
 * a file the Operator sent reaches the Leader of the step it is for, and nobody else's.
 */

const PROJECTS: ProjectSummary[] = [{ name: 'web', cwd: '/work/web', description: null, agent: 'claude' }];

describe('command cards (ADR-0038)', () => {
  let hub: TestHub;
  let model: ScriptedModel;
  const sent: ControlCommand[] = [];

  before(async () => {
    model = new ScriptedModel();
    hub = await startHub({ assistantClient: model });
    await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
      projects: PROJECTS, features: ['exec', 'durable.execution', 'session.attachments'],
      onCommand: (c, node) => {
        sent.push(c);
        if (c.type === 'attachment.put') {
          node.send(event({ type: 'attachment.result', request_id: c.request_id, result: {
            status: 'stored', attachment: { id: 'a0123456789abcdef', name: c.chunk.name, path: `/home/alpha/.boss/attachments/a0123456789abcdef/${c.chunk.name}`, size: c.chunk.size, mime: 'text/plain', image: false },
          } }));
        }
        if (c.type === 'session.create') node.send(event({ type: 'session.created', session_id: c.session_id, project: c.project ?? 'web', origin: 'daemon', cwd: '/work/web', agent_session_id: null, observed: false }));
        if (c.type === 'exec.run') {
          node.send(event({ type: 'exec.result', request_id: c.request_id, result: {
            status: 'finished', exit_code: 0, signal: null, timed_out: false, output: 'Filesystem 91% /\nDEEPSEEK_API_KEY=sk-abcdefghijklmnopqrstuv\n', output_bytes: 60, truncated: false, duration_ms: 12,
          } }));
        }
      },
    });
    await connectNode(hub, 'old', enrol(hub.store, 'old'), { projects: PROJECTS, features: ['durable.execution'], onCommand: (c) => sent.push(c) });
  });
  after(() => hub.stop());

  it('runs a command only on Run, once, and the Secretary reads what it printed, masked', async () => {
    model.script.push(
      () => [use('c1', 'propose_command', { node: 'alpha', folder: '~', command: 'df -h /', why: 'disk check' })],
      () => say('Proposed a disk check.'),
    );
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'how full is the disk on alpha?' } });
    const card = ((await idle(hub)).cards as any[]).find((c) => c.kind === 'command' && c.state === 'open');
    assert.equal(sent.filter((c) => c.type === 'exec.run').length, 0, 'a proposal runs nothing');

    const requests = model.requests.length;
    const ran = await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/confirm`);
    assert.equal(ran.status, 202, ran.text);
    await until(() => hub.store.assistantCard(hub.user.id, card.id)?.state === 'done', 'the command to settle');
    const runs = sent.filter((c): c is Extract<ControlCommand, { type: 'exec.run' }> => c.type === 'exec.run');
    assert.equal(runs.length, 1);
    assert.deepEqual([runs[0]!.cwd, runs[0]!.command], ['~', 'df -h /']);
    const outcome = JSON.parse(hub.store.assistantCard(hub.user.id, card.id)!.outcome!);
    assert.equal(outcome.actions[0].result.exit_code, 0);
    assert.match(outcome.actions[0].result.output, /Filesystem 91%/);
    assert.ok(!outcome.actions[0].result.output.includes('sk-abcdef'), 'a key it printed is masked before it is kept');
    await idle(hub);
    assert.equal(model.requests.length, requests + 1);
    assert.match(JSON.stringify(model.requests.at(-1)!.messages), /Filesystem 91%/);
    assert.ok(!JSON.stringify(model.requests).includes('sk-abcdef'));
    assert.equal((await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/confirm`)).status, 409);
    assert.equal(sent.filter((c) => c.type === 'exec.run').length, 1);
  });

  it('never asks a Leader that cannot run one, and refuses a command that reads a secret', async () => {
    model.script.push(
      () => [
        use('o1', 'propose_command', { node: 'old', folder: '~', command: 'uptime', why: 'w' }),
        use('o2', 'propose_command', { node: 'alpha', folder: '~', command: 'cat ~/.ssh/id_ed25519', why: 'w' }),
        use('o3', 'propose_command', { node: 'alpha', folder: '~', command: 'claude --dangerously-skip-permissions -p hi', why: 'w' }),
      ],
      () => say('ok'),
    );
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'uptime on old' } });
    await idle(hub);
    const answered = results(model);
    assert.match(answered.get('o1')!, /^Error: old cannot run commands until it is updated/);
    assert.match(answered.get('o2')!, /^Error: .*holds secrets/);
    assert.match(answered.get('o3')!, /^Error: .*asks nobody/);
    const route = await call(hub, 'POST', '/api/v1/nodes/old/commands', { body: { cwd: '~', command: 'uptime' } });
    assert.equal(route.status, 409);
    assert.equal(route.json.error.code, 'commands_unsupported');
    assert.equal(sent.filter((c) => c.type === 'exec.run').length, 1, 'still only the first run');
  });

  it('hands a file the Operator sent to the Leader of the step it is for', async () => {
    const uploaded = await call(hub, 'POST', '/api/v1/assistant/files?name=error.log', { body: 'TypeError: x is undefined\n    at login.ts:42' });
    assert.equal(uploaded.status, 201, uploaded.text);
    const fileId = uploaded.json.file.id as string;
    const bob = signIn(hub.store, 'bob');
    model.script.push(() => say('ok'));
    assert.equal((await call(hub, 'POST', '/api/v1/assistant/messages', { token: bob.token, body: { text: 'x', files: [fileId] } })).status, 202);
    await idle(hub, bob.token);
    // Bob's message names no file of his: the operator's stays theirs.
    assert.ok(!JSON.stringify(model.requests.at(-1)!.messages).includes('error.log'));

    model.script.push(
      () => [use('f1', 'read_attachment', { file_id: fileId }), use('f2', 'propose_steps', {
        summary: 'Fix the login error', request: 'fix it',
        steps: [{ node: 'alpha', project: 'web', agent: 'claude', approach: 'direct', prompt: 'Fix the error in the attached log', files: [fileId] }],
      })],
      () => say('Proposed.'),
    );
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'fix this', files: [fileId] } });
    const view = await idle(hub);
    assert.match(JSON.stringify(model.requests.at(-2)!.messages), new RegExp(`\\[Files: error\\.log \\(${fileId}`));
    assert.match(results(model).get('f1')!, /TypeError: x is undefined/);
    const card = (view.cards as any[]).find((c) => c.kind === 'steps' && c.state === 'open');
    const steps = card.body.steps.map((s: any) => ({ ...s, mode: null }));
    const started = await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/start`, { body: { title: card.body.summary, steps } });
    assert.equal(started.status, 200, started.text);
    const chunks = sent.filter((c): c is Extract<ControlCommand, { type: 'attachment.put' }> => c.type === 'attachment.put');
    assert.ok(chunks.length > 0 && chunks.every((c) => c.chunk.name === 'error.log'));
    assert.equal(started.json.steps[0].status, 'started', JSON.stringify(started.json));
    const creates = sent.filter((c): c is Extract<ControlCommand, { type: 'session.create' }> => c.type === 'session.create');
    assert.equal(creates.length, 1);
    assert.deepEqual(creates[0]!.attachments, ['a0123456789abcdef']);
    // A Retry would send the files again: the step keeps them.
    assert.deepEqual(JSON.parse(hub.store.todoSteps(hub.user.id, started.json.todo_id)[0]!.files!), [fileId]);

    // A Leader that cannot start a task with files is sent neither the file nor the task.
    const older = hub.store.addAssistantCard(hub.user.id, { kind: 'steps', body: { summary: 'old', request: 'old', steps: [] }, todoId: null });
    const refused = await call(hub, 'POST', `/api/v1/assistant/cards/${older.id}/start`, {
      body: { title: 'old', steps: [{ node: 'old', project: 'web', agent: 'claude', approach: 'direct', mode: null, prompt: 'p', files: [fileId] }] },
    });
    assert.equal(refused.json.steps[0].key, 'web.assistant.stepFilesUnsupported');
    assert.equal(sent.filter((c) => (c.type === 'attachment.put' || c.type === 'session.create') && 'request_id' in c).length, chunks.length + 1);
  });
});

describe('a command cut off by a restart (ADR-0038)', () => {
  it('is settled as unknown and never run again', async () => {
    const store = new HubStore(':memory:');
    const model = new ScriptedModel();
    const first = await startHub({ store, assistantClient: model });
    const token = enrol(store, 'alpha');
    const card = store.addAssistantCard(first.user.id, { kind: 'command', body: { node: 'alpha', folder: '~', command: 'make deploy', why: 'w' }, todoId: null });
    assert.ok(store.takeAssistantCard(first.user.id, card.id, ['command'], { status: 'running', surface: 'page', actions: [{ type: 'command', status: 'running' }] }, null));
    await first.stop();
    const sent: ControlCommand[] = [];
    const second = await startHub({ store, assistantClient: model });
    try {
      await connectNode(second, 'alpha', token, { projects: PROJECTS, features: ['exec'], onCommand: (c) => sent.push(c) });
      const settled = store.assistantCard(second.user.id, card.id)!;
      assert.equal(settled.state, 'done');
      assert.equal(JSON.parse(settled.outcome!).actions[0].status, 'unknown');
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(sent.filter((c) => c.type === 'exec.run').length, 0);
    } finally {
      await second.stop();
      store.close();
    }
  });
});

describe('files sent to the Secretary (ADR-0038)', () => {
  it('are gone after seven days, with any folder no row names', async () => {
    const { mkdtempSync, mkdirSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { AssistantFiles, ASSISTANT_FILE_KEEP_MS } = await import('./assistant-files.js');
    const store = new HubStore(':memory:');
    try {
      const owner = store.addUser({ username: 'ann', role: 'user', passwordHash: 'x' }).id;
      const root = mkdtempSync(join(tmpdir(), 'boss-files-sweep-'));
      const files = new AssistantFiles(root, store);
      const kept = await files.save(owner, 'notes.txt', Buffer.from('keep'), Date.now());
      const old = await files.save(owner, 'old.txt', Buffer.from('go'), Date.now() - ASSISTANT_FILE_KEEP_MS - 1);
      mkdirSync(join(root, 'f_orphanfolder1'));
      assert.equal(await files.sweep(), 1);
      assert.ok(existsSync(join(root, kept.id)));
      assert.ok(!existsSync(join(root, old.id)) && store.assistantFile(owner, old.id) === null);
      assert.ok(!existsSync(join(root, 'f_orphanfolder1')));
      assert.equal((await files.read(owner, kept.id))?.bytes.toString(), 'keep');
      assert.equal(await files.read('someone-else', kept.id), null);
    } finally {
      store.close();
    }
  });
});
