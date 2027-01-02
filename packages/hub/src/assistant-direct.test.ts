import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { event } from '@boss/protocol';
import type { ControlCommand, SessionSummary } from '@boss/protocol';
import {
  approvalSummary, assistantIdle as idle, call, connectNode, enrol, says as say, ScriptedModel, sessionSummary, startHub,
  toolResults as results, toolUse as use,
} from './test-harness.js';
import type { TestHub } from './test-harness.js';

/**
 * The Secretary running HQ itself (ADR-0039), against a real HQ and a fake Leader, with a
 * scripted model in DeepSeek's place. What is guarded: it changes at once only what the
 * Boss's own words ask for, and only what the page changes in one tap; each change runs
 * on its own and is kept as a record; and it reads the Interns list as the page shows it,
 * so a result the Boss has not read is never taken for a request waiting on them.
 */

const now = Date.now();
const LIVE: SessionSummary[] = [
  sessionSummary('s_term1', { project: 'web', origin: 'terminal', state: 'settled', agent: 'claude' }),
  sessionSummary('s_term2', { project: 'web', origin: 'terminal', state: 'settled', agent: 'claude' }),
  sessionSummary('s_boss', { project: 'web', state: 'settled', agent: 'codex' }),
  sessionSummary('s_report', {
    project: 'api', state: 'settled', agent: 'codex',
    last_turn: { result_id: '41', at: now, outcome: 'completed', text: 'Shipped the fix.', duration_ms: null, cost_usd: null },
  }),
  sessionSummary('s_asks', { project: 'api', state: 'parked', parked_on: ['a_1'], agent: 'claude' }),
];
/** A terminal task that ended a day ago: only the Leader's history still lists it. */
const ENDED = sessionSummary('s_old', { project: 'web', origin: 'terminal', state: 'exited', agent: 'claude', last_activity_at: now - 30 * 60 * 60_000 });

describe('the Secretary runs HQ itself (ADR-0039)', () => {
  let hub: TestHub;
  let model: ScriptedModel;
  const sent: ControlCommand[] = [];

  before(async () => {
    model = new ScriptedModel();
    hub = await startHub({ assistantClient: model });
    await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
      projects: [{ name: 'web', cwd: '/work/web', description: null, agent: 'claude' }, { name: 'api', cwd: '/work/api', description: null, agent: 'codex' }],
      features: ['session.archive', 'durable.execution', 'project.remove'],
      inventory: { sessions: LIVE, approvals: [approvalSummary('a_1', 's_asks')] },
      onCommand: (c, node) => {
        sent.push(c);
        if (c.type === 'sessions.query') node.send(event({ type: 'sessions.result', request_id: c.request_id, sessions: [...LIVE, ENDED] }));
        if (c.type === 'history.query' && c.session_id === 's_old') node.send(event({ type: 'history.result', request_id: c.request_id, session_id: 's_old', session: ENDED, entries: [], truncated: false }));
        if (c.type === 'session.archive') {
          if (c.session_id === 's_gone') {
            node.send(event({ type: 'notice', session_id: c.session_id, request_id: c.request_id, level: 'warn', text: 'No such task.', key: 'notice.noSuchSession', params: { id: c.session_id } }));
            return;
          }
          node.send(event({ type: 'session.archived', session_id: c.session_id, request_id: c.request_id, session: sessionSummary(c.session_id, { state: 'settled', archived_at: Date.now() }) }));
        }
      },
    });
  });
  after(() => hub.stop());

  const changes = () => sent.filter((c) => !c.type.endsWith('.query'));

  it('lists tasks as the page does: by origin, ended ones included, and a new report is not a request', async () => {
    model.script.push(
      () => [use('t1', 'list_tasks', { origin: 'terminal' }), use('t2', 'list_tasks', { project: 'api' })],
      () => say('Listed.'),
    );
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'which interns came from a terminal?' } });
    await idle(hub);
    const terminal = JSON.parse(results(model).get('t1')!) as { tasks: Array<{ session_id: string; origin: string }> };
    assert.deepEqual(terminal.tasks.map((task) => task.session_id).sort(), ['s_old', 's_term1', 's_term2']);
    const api = JSON.parse(results(model).get('t2')!) as { tasks: Array<{ session_id: string; state: string; new_report?: boolean; waiting?: string[] }> };
    const report = api.tasks.find((task) => task.session_id === 's_report')!;
    assert.equal(report.state, 'settled');
    assert.equal(report.new_report, true);
    const asks = api.tasks.find((task) => task.session_id === 's_asks')!;
    assert.equal(asks.state, 'parked');
    assert.deepEqual(asks.waiting, ['approval']);
  });

  it('makes at once what the Boss asked for, each change on its own, and keeps a record', async () => {
    const asked = '把来源是终端的实习生归档';
    model.script.push(
      () => [use('d1', 'do_actions', {
        summary: '归档来源是终端的实习生', asked,
        actions: [
          { type: 'task.archive', node: 'alpha', session_id: 's_term1' },
          { type: 'task.archive', node: 'alpha', session_id: 's_gone' },
          { type: 'task.archive', node: 'alpha', session_id: 's_term2' },
        ],
      })],
      () => say('Archived two; one was gone.'),
    );
    const before = changes().length;
    const requests = model.requests.length;
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: `老板说：${asked}。` } });
    const view = await idle(hub);

    // Every change was made, the one after the failure too, and nobody was asked to confirm.
    assert.deepEqual(changes().slice(before).map((c) => `${c.type} ${(c as { session_id?: string }).session_id}`),
      ['session.archive s_term1', 'session.archive s_gone', 'session.archive s_term2']);
    const answer = JSON.parse(results(model).get('d1')!) as { record: number; results: Array<{ session_id: string; status: string }> };
    assert.deepEqual(answer.results.map((result) => `${result.session_id} ${result.status}`), ['s_term1 done', 's_gone failed', 's_term2 done']);

    const record = (view.cards as any[]).find((card) => card.number === answer.record);
    assert.equal(record.kind, 'actions');
    assert.equal(record.state, 'done');
    assert.equal(record.body.direct, true);
    assert.equal(record.body.request, asked);
    assert.deepEqual(record.outcome.actions.map((result: { status: string }) => result.status), ['done', 'failed', 'done']);
    // The model already has the results: nothing wakes it for another turn.
    assert.equal(model.requests.length - requests, 2);
  });

  it('pins what the Boss asked for, an ended one too, and lists it as the page does (ADR-0059)', async () => {
    model.script.push(
      () => [use('p1', 'do_actions', {
        summary: '置顶两个实习生', asked: '把这两个实习生置顶',
        actions: [{ type: 'task.pin', node: 'alpha', session_id: 's_old' }, { type: 'task.pin', node: 'alpha', session_id: 's_boss' }],
      })],
      () => [use('p2', 'list_tasks', {})],
      () => [use('p3', 'do_actions', { summary: '取消置顶', asked: '把这两个实习生置顶', actions: [{ type: 'task.unpin', node: 'alpha', session_id: 's_old' }] })],
      () => say('Pinned.'),
    );
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: '把这两个实习生置顶' } });
    await idle(hub);
    const pinned = JSON.parse(results(model).get('p1')!) as { results: Array<{ status: string }> };
    assert.deepEqual(pinned.results.map((result) => result.status), ['done', 'done']);
    const { tasks } = JSON.parse(results(model).get('p2')!) as { tasks: Array<{ session_id: string; pinned?: boolean }> };
    assert.deepEqual(tasks.slice(0, 3).map((task) => [task.session_id, task.pinned === true]), [['s_asks', false], ['s_old', true], ['s_boss', true]]);
    assert.deepEqual((await call(hub, 'GET', '/api/v1/pins')).json.pins.map((pin: { session_id: string }) => pin.session_id), ['s_boss']);
  });

  it('marks a new report read only when asked, and it stops counting as new', async () => {
    model.script.push(
      () => [use('m1', 'do_actions', { summary: 'Mark read', asked: 'mark the api report read', actions: [{ type: 'task.read', node: 'alpha', session_id: 's_report' }] })],
      () => [use('m2', 'list_tasks', { new_report: true })],
      () => say('Marked.'),
    );
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'mark the api report read' } });
    await idle(hub);
    const marked = JSON.parse(results(model).get('m1')!) as { results: Array<{ status: string }> };
    assert.deepEqual(marked.results.map((result) => result.status), ['done']);
    const unread = JSON.parse(results(model).get('m2')!) as { tasks: Array<{ session_id: string }> };
    assert.deepEqual(unread.tasks.map((task) => task.session_id), []);
  });

  it('never makes at once what the page confirms, or what the Boss did not ask for', async () => {
    model.script.push(
      () => [
        use('r1', 'do_actions', { summary: 'Remove web', asked: 'remove the web project', actions: [{ type: 'project.remove', node: 'alpha', project: 'web' }] }),
        use('r2', 'do_actions', { summary: 'Tidy up', asked: 'archive everything that is finished', actions: [{ type: 'task.archive', node: 'alpha', session_id: 's_boss' }] }),
        use('r3', 'do_actions', { summary: 'Mode', asked: 'remove the web project', actions: [{ type: 'task.settings', node: 'alpha', session_id: 's_boss', mode: 'acceptEdits' }] }),
      ],
      () => say('Proposed instead.'),
    );
    const before = changes().length;
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'remove the web project' } });
    await idle(hub);
    const answered = results(model);
    assert.match(answered.get('r1')!, /^Error: action 1: project\.remove is never made at once/);
    assert.match(answered.get('r2')!, /^Error: asked must copy the Operator's own words/);
    assert.match(answered.get('r3')!, /^Error: action 1 \(task\.settings\): a permission Mode is the Operator's to confirm/);
    assert.deepEqual(changes().slice(before), []);
  });
});

// ADR-0039: a step starts with the model and effort its card named, and a Retry starts it the same way.
describe('a step with a model and an effort', () => {
  let hub: TestHub;
  let model: ScriptedModel;
  const creates: Array<Extract<ControlCommand, { type: 'session.create' }>> = [];

  before(async () => {
    model = new ScriptedModel();
    hub = await startHub({ assistantClient: model });
    await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
      projects: [{ name: 'web', cwd: '/work/web', description: null, agent: 'claude' }],
      features: ['durable.execution', 'session.options'],
      onCommand: (c, node) => {
        if (c.type !== 'session.create') return;
        creates.push(c);
        // The first start is refused, so the step is retried.
        if (creates.length === 1) node.send(event({ type: 'command.ack', command_id: c.command_id!, error: { text: 'the Runtime is updating', key: 'nodeUpdate.maintenance' } } as never));
        else node.send(event({ type: 'session.created', session_id: c.session_id, project: 'web', origin: 'daemon', cwd: '/work/web', agent_session_id: null, observed: false }));
      },
    });
  });
  after(() => hub.stop());

  it('starts with what the card named, on Start and on Retry', async () => {
    model.script.push(
      () => [use('s1', 'propose_steps', {
        summary: 'Fix login', request: 'fix login with the big model',
        steps: [{ node: 'alpha', project: 'web', agent: 'claude', approach: 'direct', prompt: 'Fix the login page', model: 'claude-opus-5-5', reasoning_effort: 'high' }],
      })],
      () => say('Proposed.'),
    );
    await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'fix login with the big model' } });
    const view = await idle(hub);
    const card = (view.cards as any[]).find((c) => c.kind === 'steps' && c.state === 'open');
    // As the page sends the edited steps back.
    const steps = card.body.steps.map((step: Record<string, unknown>) => ({ ...step, mode: null }));
    const started = await call(hub, 'POST', `/api/v1/assistant/cards/${card.id}/start`, { body: { title: 'Fix login', notes: '', steps } });
    assert.equal(started.status, 200, started.text);
    assert.equal(started.json.steps[0].status, 'failed');
    const todo = started.json.todo_id as string;
    const stepId = started.json.steps[0].step_id as string;
    const retried = await call(hub, 'POST', `/api/v1/todos/${todo}/steps/${stepId}/start`);
    assert.equal(retried.status, 200, retried.text);
    assert.deepEqual(creates.map((c) => `${c.model} ${c.reasoning_effort}`), ['claude-opus-5-5 high', 'claude-opus-5-5 high']);
  });
});
