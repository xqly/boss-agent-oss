import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { command, event, newRequestId, type ControlEvent, type InventoryResultEvent } from '@boss/protocol';
import { HubControlLink } from './control-link.js';
import {
  approvalSummary, call, connectNode, enrol, nodeReport, sessionSummary, signIn, silent, startHub, until,
  type TestHub,
} from './test-harness.js';

function bridge(hub: TestHub, userId = hub.user.id) {
  const control = new HubControlLink({
    userId, store: hub.store, registry: hub.server.registry, state: hub.server.state, feed: hub.server.feed,
    logger: silent, queryTimeoutMs: 60,
  });
  const events: ControlEvent[] = [];
  control.link.onMessage((e) => events.push(e));
  control.start();
  return { control, events };
}

async function rig(t: TestContext) {
  const hub = await startHub();
  const view = bridge(hub);
  t.after(async () => { view.control.close(); await hub.stop(); });
  return { hub, ...view };
}

function inventory(events: ControlEvent[], requestId?: string): InventoryResultEvent {
  const result = [...events].reverse().find((e): e is InventoryResultEvent => e.type === 'inventory.result' && (!requestId || e.request_id === requestId));
  assert.ok(result);
  return result;
}

describe('a User’s fleet as a Control link', () => {
  it('routes settings with qualified session and turn ids, and qualifies the nested snapshot', async (t) => {
    const { hub, control, events } = await rig(t);
    const alpha = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['session.settings'], onCommand(c, fake) {
      if (c.type === 'session.settings.update') fake.send(event({ type: 'command.ack', command_id: c.command_id }));
      if (c.type === 'session.settings.query') fake.send(event({ type: 'session.settings.result', session_id: c.session_id, request_id: c.request_id,
        settings: { session: sessionSummary(c.session_id), revision: 0, active_turn_id: 't_current', queued: 0, operation: null, modes: [], options: null } }));
    } });
    control.link.send(command({ type: 'session.settings.query', session_id: 's_same~alpha', request_id: 'settings-query' }));
    await until(() => events.some((e) => e.type === 'session.settings.result'), 'settings reply');
    const reply = events.find((e) => e.type === 'session.settings.result');
    assert.ok(reply && reply.type === 'session.settings.result');
    assert.equal(reply.settings.session.session_id, 's_same~alpha');
    assert.equal(reply.settings.active_turn_id, 't_current~alpha');
    control.link.send(command({ type: 'session.settings.update', session_id: 's_same~alpha', request_id: 'settings-edit', command_id: 'edit-once',
      expected_revision: 0, changes: { model: 'new' }, interrupt_turn_id: 't_current~alpha' }));
    await until(() => alpha.of('session.settings.update').length === 1, 'settings command');
    assert.equal(alpha.of('session.settings.update')[0]?.interrupt_turn_id, 't_current');
    assert.equal(alpha.of('session.settings.update')[0]?.session_id, 's_same');
    await until(() => events.some((e) => e.type === 'command.ack' && e.command_id === 'edit-once'), 'durable settings receipt');
    control.link.send(command({ type: 'session.settings.update', session_id: 's_same~alpha', request_id: 'wrong-node', command_id: 'wrong-node',
      expected_revision: 0, changes: { model: 'new' }, interrupt_turn_id: 't_current~beta' }));
    await until(() => events.some((e) => e.type === 'notice' && e.request_id === 'wrong-node'), 'wrong turn refusal');
    assert.equal(alpha.of('session.settings.update').length, 1);
  });

  it('requires the explicitly addressed Node API for Project removal', async (t) => {
    const { hub, control, events } = await rig(t);
    const alpha = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['project.remove'] });
    control.link.send(command({ type: 'project.remove', request_id: 'remove', project: 'alpha/app' }));
    assert.ok(events.some((e) => e.type === 'notice' && e.key === 'notice.hubFolderNodeRequired' && e.request_id === 'remove'));
    assert.equal(alpha.of('project.remove').length, 0);
  });

  it('opens and drives no Shell from chat', async (t) => {
    const { hub, control, events } = await rig(t);
    const alpha = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['shell'] });
    const shell = 'a'.repeat(32);
    control.link.send(command({ type: 'shells.query', request_id: 'list' }));
    control.link.send(command({ type: 'shell.open', request_id: 'open', shell_id: shell, cwd: null, cols: 80, rows: 24 }));
    control.link.send(command({ type: 'shell.input', attach_id: 'b'.repeat(32), data: 'bHMK' }));
    const refused = events.filter((e) => e.type === 'notice' && e.key === 'notice.hubShellsWebOnly');
    assert.deepEqual(refused.map((e) => e.type === 'notice' ? e.request_id : null), ['list', 'open', null]);
    assert.equal(alpha.commands.some((c) => c.type.startsWith('shell')), false);
  });

  it('requires the explicitly addressed Node API for creating a folder', async (t) => {
    const { hub, control, events } = await rig(t);
    const alpha = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['directory.create'] });
    control.link.send(command({ type: 'directory.create', request_id: 'mkdir', parent: '/work', name: 'app' }));
    assert.ok(events.some((e) => e.type === 'notice' && e.key === 'notice.hubFolderNodeRequired' && e.request_id === 'mkdir'));
    assert.equal(alpha.of('directory.create').length, 0);
  });

  it('keeps identical local ids separate and exposes only the User’s Nodes', async (t) => {
    const { hub, control, events } = await rig(t);
    const other = signIn(hub.store, 'other').user;
    const options = {
      inventory: { sessions: [sessionSummary('s_same', { parked_on: ['sameid'] })], approvals: [approvalSummary('sameid', 's_same')] },
      features: ['node.query'], report: nodeReport('machine'),
    };
    const a = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), options);
    const b = await connectNode(hub, 'beta', enrol(hub.store, 'beta'), options);
    const hidden = await connectNode(hub, 'hidden', enrol(hub.store, 'hidden', other.id), options);
    const requestId = newRequestId();
    control.link.send(command({ type: 'inventory.query', request_id: requestId }));
    const result = inventory(events, requestId);
    assert.deepEqual(result.nodes?.map((node) => node.name), ['alpha', 'beta']);
    assert.deepEqual(result.sessions.map((session) => [session.session_id, session.project, session.parked_on]), [
      ['s_same~alpha', 'alpha/demo', ['sameid~alpha']],
      ['s_same~beta', 'beta/demo', ['sameid~beta']],
    ]);
    assert.deepEqual(result.approvals.map((approval) => approval.approval_id), ['sameid~alpha', 'sameid~beta']);
    b.send(event({ type: 'session.titled', session_id: 's_same', project: 'demo', title: 'Beta title' }));
    hidden.send(event({ type: 'notice', session_id: null, level: 'info', text: 'private-to-other', request_id: null }));
    a.send(event({ type: 'notice', session_id: 's_same', level: 'warn', text: 'original', key: 'notice.noSuchSession', params: { id: 's_same' }, request_id: null }));
    await until(() => events.some((e) => e.type === 'session.titled'), 'the relayed title');
    await until(() => events.some((e) => e.type === 'notice' && e.source === 'alpha'), 'the source notice');
    assert.ok(events.some((e) => e.type === 'session.titled' && e.session_id === 's_same~beta' && e.project === 'beta/demo'));
    const notice = events.find((e) => e.type === 'notice' && e.source === 'alpha');
    assert.ok(notice?.type === 'notice');
    assert.equal(notice.params?.id, 's_same~alpha');
    assert.equal(JSON.stringify(events).includes('private-to-other'), false);
    await Promise.all([a.close(), b.close(), hidden.close()]);
  });

  it('merges Projects and modes, then routes a task only to the explicitly named Node', async (t) => {
    const { hub, control, events } = await rig(t);
    const options = (agent: string, modes: string[], managed: string) => ({
      onCommand(c: Parameters<typeof command>[0], node: Awaited<ReturnType<typeof connectNode>>) {
        if (c.type === 'projects.query') node.send(event({
          type: 'projects.result', request_id: c.request_id, projects: [{ name: 'app', cwd: '/app', description: null, agent }],
          agents: [agent], modes: { [agent]: modes }, mode_defaults: { [agent]: managed },
        }));
      },
    });
    const a = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), options('one', ['manual'], 'manual'));
    const b = await connectNode(hub, 'beta', enrol(hub.store, 'beta'), options('two', ['auto'], 'auto'));
    const requestId = newRequestId();
    control.link.send(command({ type: 'projects.query', request_id: requestId }));
    await until(() => events.some((e) => e.type === 'projects.result' && e.request_id === requestId));
    const projects = events.find((e) => e.type === 'projects.result' && e.request_id === requestId);
    assert.ok(projects?.type === 'projects.result');
    assert.deepEqual(projects.projects.map((project) => project.name), ['alpha/app', 'beta/app']);
    assert.deepEqual(projects.agents, ['one', 'two']);
    assert.deepEqual(projects.modes, { one: ['manual'], two: ['auto'] });
    assert.deepEqual(projects.mode_defaults, { one: 'manual', two: 'auto' });
    control.link.send(command({ type: 'session.create', session_id: 's_new', project: 'beta/app', prompt: 'do it', request_id: null, agent: 'two', mode: 'auto' }));
    await until(() => b.of('session.create').length === 1);
    assert.deepEqual({ ...b.of('session.create')[0], ts: 0 }, {
      type: 'session.create', ts: 0, session_id: 's_new', project: 'app', prompt: 'do it', request_id: null, agent: 'two', mode: 'auto',
    });
    assert.equal(a.of('session.create').length, 0);
    control.link.send(command({ type: 'session.create', session_id: 's_typo', project: 'app', prompt: 'do it', request_id: null }));
    assert.ok(events.some((e) => e.type === 'notice' && e.key === 'notice.hubProjectRequired'));
    assert.equal(a.of('session.create').length + b.of('session.create').length, 1);
  });

  it('omits an aggregate managed default when an older Node does not advertise it', async (t) => {
    const { hub, control, events } = await rig(t);
    const answer = (managed: boolean) => ({
      onCommand(c: Parameters<typeof command>[0], node: Awaited<ReturnType<typeof connectNode>>) {
        if (c.type === 'projects.query') node.send(event({
          type: 'projects.result', request_id: c.request_id,
          projects: [{ name: 'app', cwd: '/app', description: null, agent: 'claude' }],
          agents: ['claude'], modes: { claude: ['auto'] }, ...(managed ? { mode_defaults: { claude: 'auto' } } : {}),
        }));
      },
    });
    const current = await connectNode(hub, 'current', enrol(hub.store, 'current'), answer(true));
    const legacy = await connectNode(hub, 'legacy', enrol(hub.store, 'legacy'), answer(false));
    const requestId = newRequestId();
    control.link.send(command({ type: 'projects.query', request_id: requestId }));
    await until(() => events.some((entry) => entry.type === 'projects.result' && entry.request_id === requestId));
    const projects = events.find((entry) => entry.type === 'projects.result' && entry.request_id === requestId);
    assert.ok(projects?.type === 'projects.result');
    assert.deepEqual(projects.mode_defaults, {});
    await Promise.all([current.close(), legacy.close()]);
  });

  it('preserves answers and audit identity, and refuses mismatched or foreign targets', async (t) => {
    const { hub, control, events } = await rig(t);
    const options = { inventory: { sessions: [sessionSummary('s_same')], approvals: [approvalSummary('sameid', 's_same')] } };
    const a = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), options);
    const b = await connectNode(hub, 'beta', enrol(hub.store, 'beta'), options);
    const other = signIn(hub.store, 'other').user;
    const hidden = await connectNode(hub, 'hidden', enrol(hub.store, 'hidden', other.id), options);
    const decision = command({
      type: 'approval.decide', session_id: 's_same~beta', approval_id: 'sameid~beta',
      decision: 'answer', message: null, answers: [['Exact label', '自己的话']], decided_by: 'test:operator',
    });
    assert.ok(decision.type === 'approval.decide');
    control.link.send(decision);
    await until(() => b.of('approval.decide').length === 1);
    assert.deepEqual({ ...b.of('approval.decide')[0], ts: 0 }, {
      ...decision, ts: 0, session_id: 's_same', approval_id: 'sameid', decided_by: 'hub:operator:test:operator',
    });
    control.link.send({ ...decision, session_id: 's_same~alpha' });
    control.link.send({ ...decision, session_id: 's_same~hidden', approval_id: 'sameid~hidden' });
    control.link.send({ ...decision, session_id: 's_same', approval_id: 'sameid' });
    assert.ok(events.some((e) => e.type === 'notice' && e.key === 'notice.approvalGone'));
    assert.ok(events.some((e) => e.type === 'notice' && e.key === 'notice.noSuchSession'));
    assert.equal(a.of('approval.decide').length, 0);
    assert.equal(hidden.of('approval.decide').length, 0);
    assert.equal(b.of('approval.decide').length, 1);
  });

  it('marks offline state stale, refuses commands immediately, and never sends them on reconnect', async (t) => {
    const { hub, control, events } = await rig(t);
    const token = enrol(hub.store, 'alpha');
    const options = { inventory: { sessions: [sessionSummary('s_wait')], approvals: [approvalSummary('waiting', 's_wait')] } };
    const node = await connectNode(hub, 'alpha', token, options);
    await node.close();
    await until(() => !hub.server.registry.isOnline('alpha'));
    const requestId = newRequestId();
    control.link.send(command({ type: 'inventory.query', request_id: requestId }));
    const result = inventory(events, requestId);
    assert.equal(result.sessions[0]?.stale, true);
    assert.equal(result.approvals[0]?.stale, true);
    assert.equal(result.nodes?.[0]?.online, false);
    control.link.send(command({
      type: 'approval.decide', session_id: 's_wait~alpha', approval_id: 'waiting~alpha', decision: 'allow_once',
      message: null, answers: null, decided_by: 'test:operator',
    }));
    assert.ok(events.some((e) => e.type === 'notice' && e.key === 'notice.hubNodeOffline'));
    const again = await connectNode(hub, 'alpha', token);
    assert.equal(again.of('approval.decide').length, 0);
    assert.deepEqual(inventory(events).approvals, [], 'the fresh inventory removes an Approval resolved while disconnected');
  });

  it('returns responsive Projects when another connected Node does not answer', async (t) => {
    const { hub, control, events } = await rig(t);
    await connectNode(hub, 'slow', enrol(hub.store, 'slow'));
    await connectNode(hub, 'ready', enrol(hub.store, 'ready'), { projects: [{ name: 'app', cwd: '/app', description: null }] });
    const requestId = newRequestId();
    control.link.send(command({ type: 'projects.query', request_id: requestId }));
    await until(() => events.some((e) => e.type === 'projects.result' && e.request_id === requestId));
    const result = events.find((e) => e.type === 'projects.result' && e.request_id === requestId);
    assert.ok(result?.type === 'projects.result');
    assert.deepEqual(result.projects.map((project) => project.name), ['ready/app']);
    assert.ok(events.some((e) => e.type === 'notice' && e.params?.node === 'slow'));
  });

  it('stops forwarding and sending as soon as the User is disabled', async (t) => {
    const { hub, control, events } = await rig(t);
    const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'));
    hub.store.setDisabled(hub.user.id, true);
    const before = events.length;
    node.send(event({ type: 'notice', level: 'info', session_id: null, request_id: null, text: 'disabled-secret' }));
    control.link.send(command({ type: 'session.create', session_id: 's_no', project: 'alpha/app', prompt: 'no', request_id: null }));
    await until(() => events.length > before);
    assert.ok(events.some((e) => e.type === 'notice' && e.key === 'notice.hubAccessDenied'));
    assert.equal(node.of('session.create').length, 0);
    assert.equal(JSON.stringify(events).includes('disabled-secret'), false);
  });

  it('does not inherit a removed Node’s picture or connection when its name changes owner', async (t) => {
    const { hub, control } = await rig(t);
    const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { inventory: { sessions: [sessionSummary('s_private')] } });
    const other = signIn(hub.store, 'other');
    hub.store.removeNode('alpha');
    const token = enrol(hub.store, 'alpha', other.user.id);
    const otherView = bridge(hub, other.user.id);
    t.after(() => otherView.control.close());
    assert.deepEqual(inventory(otherView.events).sessions, []);
    assert.equal(inventory(otherView.events).nodes?.[0]?.online, false);
    otherView.control.link.send(command({ type: 'session.kill', session_id: 's_private~alpha' }));
    control.link.send(command({ type: 'session.kill', session_id: 's_private~alpha' }));
    assert.equal(node.of('session.kill').length, 0);
    const visible = await call(hub, 'GET', '/api/v1/sessions', { token: other.token });
    assert.equal(visible.status, 200);
    assert.deepEqual(visible.json.sessions, [], 'the page cannot inherit the old picture either');
    await connectNode(hub, 'alpha', token);
    assert.deepEqual(inventory(otherView.events).sessions, []);
  });
});


it('qualifies plan versions and routes only a plan for the selected owned Node', async (t) => {
  const { hub, control, events } = await rig(t);
  const plan = { plan_id: 'plan-12345678', turn_id: 't1', requested_at: 1, preview: '# Plan', state: 'pending' as const, capabilities: { execute: true, feedback: true } };
  const node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['session.plan'], inventory: { sessions: [sessionSummary('s1', { plan_confirmation: plan })], approvals: [] } });
  t.after(() => node.close());
  control.link.send(command({ type: 'inventory.query', request_id: 'plans' }));
  assert.equal(inventory(events, 'plans').sessions[0]?.plan_confirmation?.plan_id, 'plan-12345678~alpha');
  const response = { type: 'plan.respond' as const, session_id: 's1~alpha', plan_id: 'plan-12345678~alpha', action: 'execute' as const, decided_by: 'phone', request_id: 'execute' };
  control.link.send(command(response));
  await until(() => node.of('plan.respond').length === 1, 'the routed plan response');
  assert.equal(node.of('plan.respond')[0]?.plan_id, 'plan-12345678');
  control.link.send(command({ ...response, plan_id: 'plan-12345678~other', request_id: 'wrong-node' }));
  await until(() => events.some((e) => e.type === 'notice' && e.request_id === 'wrong-node'), 'the cross-Node refusal');
  assert.equal(node.of('plan.respond').length, 1);
  node.send(event({ type: 'plan.updated', session_id: 's1', plan: { ...plan, state: 'editing' }, session: sessionSummary('s1', { plan_confirmation: { ...plan, state: 'editing' } }) }));
  await until(() => events.some((e) => e.type === 'plan.updated'), 'the qualified update');
  const update = events.find((e) => e.type === 'plan.updated');
  assert.ok(update?.type === 'plan.updated');
  assert.equal(update.plan.plan_id, 'plan-12345678~alpha');
  assert.equal(update.session?.session_id, 's1~alpha');
  assert.equal(update.session?.plan_confirmation?.plan_id, 'plan-12345678~alpha');
});
