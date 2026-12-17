import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { event } from '@boss/protocol';
import type { ApprovalOutcome, ControlCommand } from '@boss/protocol';
import {
  approvalSummary,
  call,
  connectNode,
  enrol,
  nodeReport,
  notice,
  sessionSummary,
  signIn,
  sleep,
  startHub,
  until,
} from './test-harness.js';
import type { FakeNode, TestHub } from './test-harness.js';

describe('Client API: starting a Session', () => {
  let hub: TestHub;
  let node: FakeNode;
  /** How the fake Daemon answers `session.create`, by Project. */
  const answer = (c: ControlCommand, fake: FakeNode) => {
    if (c.type !== 'session.create') return;
    if (c.project === 'demo') {
      fake.send(
        event({
          type: 'session.created',
          session_id: c.session_id,
          project: c.project,
          origin: 'daemon',
          cwd: '/work/demo',
          agent_session_id: null,
          observed: false,
        }),
      );
    } else if (c.project === 'missing') {
      // An info notice about the same Session is not a refusal.
      fake.send(notice(c.session_id, 'info', 'looking for it'));
      fake.send(notice(c.session_id, 'warn', 'no Project named "missing"'));
    } else if (c.project === 'other-session') {
      fake.send(notice('s_somebody_else', 'warn', 'not about this one'));
    }
  };

  before(async () => {
    hub = await startHub();
    node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { onCommand: answer, features: ['session.options'] });
  });
  after(async () => {
    await node.close();
    await hub.stop();
  });

  it('answers 201 when the Node creates the Session the Hub named', async () => {
    const res = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', { body: { project: ' demo ', prompt: 'fix it' } });
    assert.equal(res.status, 201);
    const sent = node.of('session.create').find((c) => c.session_id === res.json.session_id);
    assert.ok(sent, 'the Hub allocated the Session id it answered with');
    assert.equal(sent.project, 'demo', 'the Project is trimmed');
    assert.equal(sent.prompt, 'fix it');
    assert.equal(typeof sent.request_id, 'string');

    const sessions = await call(hub, 'GET', '/api/v1/sessions?node=alpha');
    assert.ok(sessions.json.sessions.some((s: { session_id: string }) => s.session_id === res.json.session_id));
  });

  it('passes explicit model, effort and work mode without confusing the permission preset', async () => {
    const res = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', {
      body: { project: 'demo', agent: 'codex', model: ' custom-model ', reasoning_effort: 'ultra', work_mode: 'plan', mode: 'read-only' },
    });
    assert.equal(res.status, 201);
    const sent = node.of('session.create').find((entry) => entry.session_id === res.json.session_id)!;
    assert.deepEqual([sent.model, sent.reasoning_effort, sent.work_mode, sent.mode], ['custom-model', 'ultra', 'plan', 'read-only']);
  });

  it('answers 422 with the Node\'s words when it refuses', async () => {
    const res = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', { body: { project: 'missing' } });
    assert.equal(res.status, 422);
    assert.equal(res.json.error.code, 'rejected');
    assert.equal(res.json.error.message, 'no Project named "missing"');
    assert.match(res.json.session_id, /^s_/);
  });

  it('answers 202 pending when the Node says nothing in time', async () => {
    for (const project of ['silent', 'other-session']) {
      const res = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', { body: { project } });
      assert.equal(res.status, 202, project);
      assert.equal(res.json.status, 'pending');
      assert.match(res.json.session_id, /^s_/);
    }
  });

  it('refuses a body without a Project, or with a bad prompt', async () => {
    for (const body of [{}, { project: '  ' }, { project: 7 }, { project: 'demo', prompt: 3 }, '[1]', 'not json']) {
      const res = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', { body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.json.error.code, 'bad_request');
    }
    for (const values of [{ model: false }, { model: '' }, { reasoning_effort: 3 }, { work_mode: [] }, { model: 'x\u0000y' }]) {
      assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', { body: { project: 'demo', ...values } })).status, 400);
    }
    const huge = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', { body: { project: 'demo', prompt: 'x'.repeat(70_000) } });
    assert.equal(huge.status, 413);
  });

  it('passes interrupt and kill through, with who asked', async () => {
    const interrupt = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_1/interrupt');
    assert.equal(interrupt.status, 202);
    const kill = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_1/kill');
    assert.equal(kill.status, 202);
    const sentInterrupt = await node.next('turn.interrupt');
    assert.equal(sentInterrupt.session_id, 's_1');
    assert.equal(sentInterrupt.decided_by, 'hub:operator');
    assert.equal((await node.next('session.kill')).session_id, 's_1');
  });

  it('asks the Node for its Projects', async () => {
    node.socket.on('message', function projects(raw) {
      const frame = JSON.parse(raw.toString()) as { t: string; command?: ControlCommand };
      if (frame.command?.type !== 'projects.query') return;
      node.socket.off('message', projects);
      node.send(
        event({
          type: 'projects.result',
          request_id: frame.command.request_id,
          projects: [{ name: 'demo', cwd: '/work/demo', description: null }],
        }),
      );
    });
    const res = await call(hub, 'GET', '/api/v1/nodes/alpha/projects');
    assert.equal(res.status, 200);
    assert.equal(res.json.node, 'alpha');
    assert.equal(res.json.projects[0].name, 'demo');
    assert.deepEqual(res.json.agents, [], 'a Daemon that names no agents offers no choice');
    assert.deepEqual(res.json.modes, {}, 'nor any Modes');
    assert.deepEqual(res.json.mode_defaults, {}, 'nor a managed default');
  });
});

describe('Client API: per-conversation options on older Nodes', () => {
  it('rejects every nonempty override before sending a command, while allowing an unchanged default conversation', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const node = await connectNode(hub, 'legacy', enrol(hub.store, 'legacy'));
    t.after(() => node.close());
    for (const values of [{ model: 'some-model' }, { reasoning_effort: 'high' }, { work_mode: 'plan' }]) {
      const result = await call(hub, 'POST', '/api/v1/nodes/legacy/sessions', { body: { project: 'demo', ...values } });
      assert.equal(result.status, 409);
      assert.equal(result.json.error.key, 'web.newTask.optionsUnsupported');
    }
    assert.equal(node.of('session.create').length, 0);
    const discovery = await call(hub, 'GET', '/api/v1/nodes/legacy/agent-options?agent=codex&cwd=%2Fwork');
    assert.equal(discovery.status, 409);
    assert.equal(node.of('agent.options.query').length, 0);
    const defaults = await call(hub, 'POST', '/api/v1/nodes/legacy/sessions', { body: { project: 'demo', model: null, reasoning_effort: null, work_mode: null } });
    assert.equal(defaults.status, 202);
    assert.equal(node.of('session.create').length, 1);
  });
});

describe('Client API: folders on the selected Node', () => {
  let hub: TestHub;
  let alpha: FakeNode;
  let beta: FakeNode;
  let legacy: FakeNode;
  const answer = (c: ControlCommand, fake: FakeNode) => {
    if (c.type === 'directories.query') {
      if (c.path === '/silent') return;
      const path = c.path ?? `/${fake.name}/home`;
      fake.send(event({
        type: 'directories.result', request_id: c.request_id,
        path, parent: path === '/' ? null : '/', directories: [{ name: '项目 with spaces', path: `${path}/项目 with spaces` }],
        truncated: false, error: path === '/missing' ? 'unavailable' : null,
        agent: 'claude', agents: ['claude', 'codex'], modes: { claude: ['acceptEdits', 'auto'], codex: ['read-only'] },
        mode_defaults: { claude: 'auto' },
      }));
    } else if (c.type === 'session.create' && c.cwd) {
      fake.send(event({
        type: 'session.created', session_id: c.session_id, project: c.cwd, cwd: c.cwd,
        origin: 'daemon', agent_session_id: null, observed: false, agent: c.agent ?? 'claude', mode: c.mode ?? null,
      }));
    }
  };
  before(async () => {
    hub = await startHub();
    const options = { features: ['directories.query', 'session.cwd'], onCommand: answer };
    alpha = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), options);
    beta = await connectNode(hub, 'beta', enrol(hub.store, 'beta'), options);
    legacy = await connectNode(hub, 'legacy', enrol(hub.store, 'legacy'));
  });
  after(async () => {
    await Promise.all([alpha.close(), beta.close(), legacy.close()]);
    await hub.stop();
  });

  it('starts at each Node’s own home, and forwards a path unchanged to only the selected Node', async () => {
    const home = await call(hub, 'GET', '/api/v1/nodes/alpha/directories');
    assert.equal(home.status, 200);
    assert.equal(home.json.path, '/alpha/home');
    assert.equal(alpha.of('directories.query').at(-1)?.path, null);
    const other = await call(hub, 'GET', '/api/v1/nodes/beta/directories');
    assert.equal(other.json.path, '/beta/home');
    const before = beta.of('directories.query').length;
    const path = '/alpha/项目 with spaces';
    const selected = await call(hub, 'GET', `/api/v1/nodes/alpha/directories?path=${encodeURIComponent(path)}`);
    assert.equal(selected.status, 200);
    assert.equal(selected.json.path, path);
    assert.equal(alpha.of('directories.query').at(-1)?.path, path);
    assert.equal(beta.of('directories.query').length, before);
    assert.deepEqual(selected.json.agents, ['claude', 'codex']);
    assert.deepEqual(selected.json.modes, { claude: ['acceptEdits', 'auto'], codex: ['read-only'] });
    assert.deepEqual(selected.json.mode_defaults, { claude: 'auto' });
  });

  it('creates with a directory, agent and Mode instead of requiring a configured Project', async () => {
    const cwd = '/alpha/项目 with spaces';
    const res = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', { body: { cwd, agent: 'codex', mode: 'read-only' } });
    assert.equal(res.status, 201);
    const sent = alpha.of('session.create').find((c) => c.session_id === res.json.session_id);
    assert.ok(sent);
    assert.equal(sent.project, null);
    assert.equal(sent.cwd, cwd);
    assert.equal(sent.prompt, null);
    assert.equal(sent.agent, 'codex');
    assert.equal(sent.mode, 'read-only');
    assert.equal(beta.of('session.create').length, 0);
  });

  it('returns a localized folder error and keeps timeouts distinct', async () => {
    const missing = await call(hub, 'GET', '/api/v1/nodes/alpha/directories?path=/missing');
    assert.equal(missing.status, 422);
    assert.equal(missing.json.error.code, 'directory_unavailable');
    assert.equal(missing.json.error.key, 'notice.directoryUnavailable');
    assert.deepEqual(missing.json.error.params, { path: '/missing' });
    const silent = await call(hub, 'GET', '/api/v1/nodes/alpha/directories?path=/silent');
    assert.equal(silent.status, 504);
  });

  it('refuses ambiguous selectors and malformed folder parameters before sending a command', async () => {
    const before = alpha.of('session.create').length;
    for (const body of [{ cwd: '' }, { cwd: '  ' }, { cwd: 7 }, { cwd: '/x\0' }, { cwd: '/x', project: 'demo' }, { project: null }]) {
      const res = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', { body });
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.equal(alpha.of('session.create').length, before);
    for (const path of ['', '\0']) {
      const res = await call(hub, 'GET', `/api/v1/nodes/alpha/directories?path=${encodeURIComponent(path)}`);
      assert.equal(res.status, 400);
    }
  });

  it('refuses old Nodes explicitly instead of falling back to a configured Project', async () => {
    const browse = await call(hub, 'GET', '/api/v1/nodes/legacy/directories');
    assert.equal(browse.status, 409);
    assert.equal(browse.json.error.code, 'directory_browsing_unsupported');
    const create = await call(hub, 'POST', '/api/v1/nodes/legacy/sessions', { body: { cwd: '/somewhere' } });
    assert.equal(create.status, 409);
    assert.equal(legacy.of('directories.query').length, 0);
    assert.equal(legacy.of('session.create').length, 0);
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/unknown/directories')).status, 404);
  });

  it('does not browse or queue a creation for an offline Node', async () => {
    await beta.close();
    const browse = await call(hub, 'GET', '/api/v1/nodes/beta/directories');
    assert.equal(browse.status, 503);
    const create = await call(hub, 'POST', '/api/v1/nodes/beta/sessions', { body: { cwd: '/work' } });
    assert.equal(create.status, 503);
  });
});

describe('Client API: creating a folder on the selected Node', () => {
  let hub: TestHub;
  let alpha: FakeNode;
  let beta: FakeNode;
  let legacy: FakeNode;
  const made = new Set<string>();
  const answer = (c: ControlCommand, fake: FakeNode) => {
    if (c.type === 'directories.query') {
      const path = c.path ?? '/home';
      fake.send(event({
        type: 'directories.result', request_id: c.request_id, path, parent: '/', directories: [], truncated: false, error: null,
        agent: 'claude', agents: ['claude'], modes: { claude: ['acceptEdits', 'auto'] },
        mode_defaults: { claude: 'auto' },
      }));
    }
    if (c.type !== 'directory.create') return;
    if (c.name === 'silent') {
      fake.send(event({ type: 'directory.created', request_id: 'someone-else', path: '/elsewhere', created: true }));
      return;
    }
    const refusal = c.parent === '/missing' ? 'notice.directoryUnavailable'
      : c.name === 'a/b' ? 'notice.directoryNameInvalid'
      : c.name === 'locked' ? 'notice.directoryCreateFailed'
      : c.name === 'broken' ? 'notice.commandFailed' : null;
    if (refusal) {
      fake.send(event({ type: 'notice', request_id: c.request_id, session_id: null, level: refusal === 'notice.commandFailed' ? 'error' : 'warn', text: 'Refused', key: refusal, params: { path: c.parent, name: c.name } }));
      return;
    }
    const path = `${c.parent}/${c.name}`;
    const created = !made.has(path);
    made.add(path);
    fake.send(event({ type: 'directory.created', request_id: c.request_id, path, created }));
  };
  before(async () => {
    hub = await startHub();
    const options = { features: ['directories.query', 'directory.create'], onCommand: answer };
    alpha = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), options);
    beta = await connectNode(hub, 'beta', enrol(hub.store, 'beta'), options);
    legacy = await connectNode(hub, 'legacy', enrol(hub.store, 'legacy'), { features: ['directories.query'], onCommand: answer });
  });
  after(async () => {
    await Promise.all([alpha.close(), beta.close(), legacy.close()]);
    await hub.stop();
  });

  it('says in the listing whether the Node can create folders', async () => {
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/directories')).json.directory_create, true);
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/legacy/directories')).json.directory_create, false);
  });

  it('forwards the parent and name to only the selected Node, then answers an existing folder with 200', async () => {
    const first = await call(hub, 'POST', '/api/v1/nodes/alpha/directories', { body: { parent: '/work', name: '新 project' } });
    assert.equal(first.status, 201);
    assert.deepEqual(first.json, { node: 'alpha', path: '/work/新 project', created: true });
    const sent = alpha.of('directory.create').at(-1);
    assert.equal(sent?.parent, '/work');
    assert.equal(sent?.name, '新 project');
    assert.equal(beta.of('directory.create').length, 0);
    const again = await call(hub, 'POST', '/api/v1/nodes/alpha/directories', { body: { parent: '/work', name: '新 project' } });
    assert.equal(again.status, 200);
    assert.equal(again.json.created, false);
    const feed = await call(hub, 'GET', '/api/v1/events');
    assert.ok(!feed.json.events.some((frame: any) => frame.event?.type === 'directory.created'));
  });

  it('returns the Node’s localized refusal, and keeps unrelated replies and timeouts distinct', async () => {
    for (const [body, status, code, key] of [
      [{ parent: '/missing', name: 'x' }, 422, 'directory_unavailable', 'notice.directoryUnavailable'],
      [{ parent: '/work', name: 'a/b' }, 422, 'directory_name_invalid', 'notice.directoryNameInvalid'],
      [{ parent: '/work', name: 'locked' }, 422, 'directory_create_failed', 'notice.directoryCreateFailed'],
      [{ parent: '/work', name: 'broken' }, 500, 'directory_create_failed', 'notice.commandFailed'],
    ] as const) {
      const res = await call(hub, 'POST', '/api/v1/nodes/alpha/directories', { body });
      assert.equal(res.status, status, JSON.stringify(body));
      assert.equal(res.json.error.code, code);
      assert.equal(res.json.error.key, key);
    }
    const silent = await call(hub, 'POST', '/api/v1/nodes/alpha/directories', { body: { parent: '/work', name: 'silent' } });
    assert.equal(silent.status, 504);
  });

  it('refuses malformed bodies, other Users, admins and unknown Nodes without sending a command', async () => {
    const before = alpha.of('directory.create').length;
    for (const body of [{}, { parent: '/work' }, { name: 'x' }, { parent: '', name: 'x' }, { parent: '  ', name: 'x' }, { parent: '/work', name: '' },
      { parent: 7, name: 'x' }, { parent: '/work', name: 7 }, { parent: '/w\0', name: 'x' }, { parent: '/work', name: 'x\0' }]) {
      const res = await call(hub, 'POST', '/api/v1/nodes/alpha/directories', { body });
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    const other = signIn(hub.store, 'someone-else');
    const admin = signIn(hub.store, 'admin', 'admin');
    const body = { parent: '/work', name: 'x' };
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/directories', { body, token: other.token })).status, 404);
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/directories', { body, token: admin.token })).status, 403);
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/unknown/directories', { body })).status, 404);
    assert.equal((await call(hub, 'PUT', '/api/v1/nodes/alpha/directories', { body })).status, 405);
    assert.equal(alpha.of('directory.create').length, before);
  });

  it('refuses older and offline Nodes instead of queuing a folder', async () => {
    const old = await call(hub, 'POST', '/api/v1/nodes/legacy/directories', { body: { parent: '/work', name: 'x' } });
    assert.equal(old.status, 409);
    assert.equal(old.json.error.code, 'directory_create_unsupported');
    assert.equal(old.json.error.key, 'web.directory.createUnsupported');
    assert.equal(legacy.of('directory.create').length, 0);
    await beta.close();
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/beta/directories', { body: { parent: '/work', name: 'x' } })).status, 503);
    assert.equal(beta.of('directory.create').length, 0);
  });
});

describe('Client API: agent, mode, and finished tasks', () => {
  let hub: TestHub;
  let node: FakeNode;
  /** A fake Daemon with one finished task, `s_done`, and one Session it will not steer, `s_term`. */
  const answer = (c: ControlCommand, fake: FakeNode) => {
    // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- This fake answers only the commands exercised by this suite.
    switch (c.type) {
      case 'session.create':
        if (c.agent === 'gemini') fake.send(notice(c.session_id, 'warn', 'No agent named "gemini" on this Node'));
        else fake.send(event({ type: 'session.created', session_id: c.session_id, project: c.project ?? c.cwd ?? '', origin: 'daemon', cwd: c.cwd ?? '/work/demo', agent_session_id: null, observed: false, agent: c.agent ?? 'claude', mode: c.mode ?? null }));
        return;
      case 'prompt.submit':
        if (c.session_id === 's_term') {
          fake.send(notice(c.session_id, 'warn', 'That Session was started in a terminal'));
        } else if (c.session_id === 's_done') {
          fake.send(event({ type: 'session.created', session_id: 's_done', project: 'demo', origin: 'daemon', cwd: '/work/demo', agent_session_id: 'agent-1', observed: false, resumed: true, agent: 'codex', mode: 'read-only' }));
          fake.send(notice('s_done', 'info', 'Queued behind 1 earlier message(s)'));
          fake.send(event({ type: 'turn.started', session_id: 's_done', turn_id: 't_1' }));
        }
        return;
      case 'sessions.query':
        fake.send(event({ type: 'sessions.result', request_id: c.request_id, sessions: [sessionSummary('s_done', { state: 'exited', residency: 'cold', agent: 'codex', mode: 'read-only' })] }));
        return;
      case 'history.query': {
        const known = c.session_id === 's_done' || c.session_id === 's_busy';
        const busy = c.session_id === 's_busy';
        fake.send(
          event({
            type: 'history.result',
            request_id: c.request_id,
            session_id: c.session_id,
            session: known ? sessionSummary(c.session_id, busy ? { state: 'working', residency: 'warm' } : { state: 'exited', residency: 'cold' }) : null,
            entries: known ? [{ kind: 'prompt', at: 1, turn_id: 't_0', text: 'fix it' }] : [],
            truncated: false,
            ...(busy ? { activity: { turn_id: 't_0', count: 12, steps: [{ at: 2, tool_name: 'Bash', tool_input: { command: 'git status' } }] } } : {}),
          }),
        );
        return;
      }
    }
  };

  before(async () => {
    hub = await startHub();
    node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { onCommand: answer });
  });
  after(async () => {
    await node.close();
    await hub.stop();
  });

  it('starts a task on the agent and in the mode asked for', async () => {
    const res = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', { body: { project: 'demo', agent: 'codex', mode: 'full-access' } });
    assert.equal(res.status, 201);
    const sent = node.of('session.create').find((c) => c.session_id === res.json.session_id);
    assert.equal(sent?.agent, 'codex');
    assert.equal(sent?.mode, 'full-access');
    const sessions = await call(hub, 'GET', '/api/v1/sessions?node=alpha');
    const shown = sessions.json.sessions.find((s: { session_id: string }) => s.session_id === res.json.session_id);
    assert.deepEqual([shown.agent, shown.mode], ['codex', 'full-access']);
  });

  it('leaves agent and mode to the Node when not asked', async () => {
    const res = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions', { body: { project: 'demo' } });
    const sent = node.of('session.create').find((c) => c.session_id === res.json.session_id);
    assert.equal(sent?.agent, null);
    assert.equal(sent?.mode, null);
  });

  it('lists the Node\'s tasks, finished ones too', async () => {
    const res = await call(hub, 'GET', '/api/v1/nodes/alpha/history?limit=20');
    assert.equal(res.status, 200);
    assert.equal(res.json.sessions[0].session_id, 's_done');
    assert.equal(res.json.sessions[0].state, 'exited');
    assert.equal(node.of('sessions.query').at(-1)?.limit, 20);
  });

  it('tells a task\'s history, and 404s one the Node never had', async () => {
    const res = await call(hub, 'GET', '/api/v1/nodes/alpha/sessions/s_done/history');
    assert.equal(res.status, 200);
    assert.equal(res.json.session.session_id, 's_done');
    assert.equal(res.json.entries[0].text, 'fix it');
    const missing = await call(hub, 'GET', '/api/v1/nodes/alpha/sessions/s_never/history');
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error.code, 'unknown_session');
  });

  it('passes on what a Turn in progress is doing, and nothing for a Node that keeps none', async () => {
    const busy = await call(hub, 'GET', '/api/v1/nodes/alpha/sessions/s_busy/history');
    assert.equal(busy.status, 200);
    assert.deepEqual(busy.json.activity, { turn_id: 't_0', count: 12, steps: [{ at: 2, tool_name: 'Bash', tool_input: { command: 'git status' } }] });
    const done = await call(hub, 'GET', '/api/v1/nodes/alpha/sessions/s_done/history');
    assert.equal('activity' in done.json, false);
  });

  it('sends a prompt into a finished task and answers when its Turn starts', async () => {
    const res = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_done/prompt', { body: { text: 'and the tests' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.turn_id, 't_1');
    assert.equal(node.of('prompt.submit').at(-1)?.text, 'and the tests');
    const sessions = await call(hub, 'GET', '/api/v1/sessions?node=alpha');
    const reopened = sessions.json.sessions.find((s: { session_id: string }) => s.session_id === 's_done');
    assert.ok(reopened, 'the reopened task is back in the Hub\'s picture');
    assert.equal(reopened.state, 'working');
  });

  it('answers 422 with the Node\'s words when it will not take the prompt', async () => {
    const res = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_term/prompt', { body: { text: 'hi' } });
    assert.equal(res.status, 422);
    assert.match(res.json.error.message, /terminal/);
  });

  it('answers 202 when the Node says nothing in time, and 400 for no text', async () => {
    const silent = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_quiet/prompt', { body: { text: 'hi' } });
    assert.equal(silent.status, 202);
    for (const body of [{}, { text: '  ' }, { text: 4 }]) {
      const res = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_done/prompt', { body });
      assert.equal(res.status, 400, JSON.stringify(body));
    }
  });
});

describe('Client API: the pull requests a task names', () => {
  let hub: TestHub;
  const nodes: FakeNode[] = [];
  const asked: Extract<ControlCommand, { type: 'pull_requests.query' }>[] = [];
  const answer = (c: ControlCommand, fake: FakeNode) => {
    if (c.type === 'history.query') {
      fake.send(event({ type: 'history.result', request_id: c.request_id, session_id: c.session_id, session: sessionSummary(c.session_id), entries: [], truncated: false }));
    }
    if (c.type === 'pull_requests.query') {
      asked.push(c);
      fake.send(event({ type: 'pull_requests.result', request_id: c.request_id, session_id: c.session_id, error: 'gh_auth',
        pull_requests: [{ repository: 'acme/boss-agent', number: 154, title: 'Side chats', state: 'merged' }, { repository: 'acme/app', number: 7 }] }));
    }
  };
  before(async () => {
    hub = await startHub();
    nodes.push(await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['session.pull_requests'], onCommand: answer }));
    nodes.push(await connectNode(hub, 'legacy', enrol(hub.store, 'legacy'), { onCommand: answer }));
  });
  after(async () => {
    for (const node of nodes) await node.close();
    await hub.stop();
  });

  it('relays them from a Node that lists them, and tells the page an older Node does not', async () => {
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/sessions/s_one/history')).json.pull_requests, true);
    const listed = await call(hub, 'GET', '/api/v1/nodes/alpha/sessions/s_one/pull-requests?refresh=1');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.json, { node: 'alpha', session_id: 's_one', error: 'gh_auth',
      pull_requests: [{ repository: 'acme/boss-agent', number: 154, title: 'Side chats', state: 'merged' }, { repository: 'acme/app', number: 7 }] });
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/sessions/s_one/pull-requests')).status, 200);
    assert.deepEqual(asked.map((c) => [c.session_id, c.refresh]), [['s_one', true], ['s_one', false]]);

    assert.equal((await call(hub, 'GET', '/api/v1/nodes/legacy/sessions/s_one/history')).json.pull_requests, false);
    const refused = await call(hub, 'GET', '/api/v1/nodes/legacy/sessions/s_one/pull-requests');
    assert.equal(refused.status, 409);
    assert.equal(asked.length, 2, 'an older Node is never asked');
  });
});

describe('Client API: changing follow-up modes', () => {
  let hub: TestHub;
  let node: FakeNode;
  let legacy: FakeNode;
  const answer = (c: ControlCommand, fake: FakeNode) => {
    if (c.type === 'history.query') {
      fake.send(event({ type: 'history.result', request_id: c.request_id, session_id: c.session_id,
        session: sessionSummary(c.session_id, { agent: 'codex', mode: 'read-only', work_mode: 'plan' }), entries: [], truncated: false }));
    }
    if (c.type !== 'prompt.submit') return;
    // A different request's start must not acknowledge this mode change.
    fake.send(event({ type: 'turn.started', session_id: c.session_id, turn_id: 'unrelated', request_id: 'another-request' }));
    if (c.text === 'uncorrelated') return;
    if (c.text === 'reject') {
      fake.send(event({ type: 'notice', session_id: c.session_id, level: 'warn', text: 'Wait for the current Turn', request_id: c.request_id ?? null, key: 'notice.sessionModeBusy' }));
      return;
    }
    fake.send(event({ type: 'turn.started', session_id: c.session_id, turn_id: 'accepted', request_id: c.request_id,
      ...(c.mode ? { mode: c.mode } : {}), ...(c.work_mode ? { work_mode: c.work_mode } : {}) }));
  };
  before(async () => {
    hub = await startHub();
    node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['prompt.options', 'prompt.settings'], onCommand: answer });
    legacy = await connectNode(hub, 'legacy', enrol(hub.store, 'legacy'), { onCommand: answer });
    node.send(event({ type: 'session.created', session_id: 's_plan', project: 'demo', origin: 'daemon', cwd: '/work/demo',
      agent_session_id: 'native-plan', observed: false, agent: 'codex', work_mode: 'plan', mode: 'read-only' }));
  });
  after(async () => {
    await Promise.all([node.close(), legacy.close()]);
    await hub.stop();
  });

  it('sends an explicit work-mode change and only confirms its own Turn, updating the Hub picture', async () => {
    const result = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_plan/prompt', { body: { text: 'Implement', work_mode: ' default ' } });
    assert.equal(result.status, 200);
    assert.equal(result.json.turn_id, 'accepted');
    const sent = node.of('prompt.submit').at(-1)!;
    assert.equal(sent.work_mode, 'default');
    assert.equal(sent.mode, undefined, 'the existing permissions are retained');
    assert.equal(typeof sent.request_id, 'string');
    const resultSessions = await call(hub, 'GET', '/api/v1/sessions');
    const session = resultSessions.json.sessions.find((item: any) => item.session_id === 's_plan');
    assert.equal(session.work_mode, 'default');
    assert.equal(session.mode, 'read-only');
  });

  it('forwards a native permission mode and propagates a correlated refusal or unconfirmed delivery', async () => {
    const result = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_claude/prompt', { body: { text: 'Implement', mode: 'manual' } });
    assert.equal(result.status, 200);
    assert.equal(node.of('prompt.submit').at(-1)?.mode, 'manual');
    const refused = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_plan/prompt', { body: { text: 'reject', work_mode: 'default' } });
    assert.equal(refused.status, 422);
    assert.equal(refused.json.error.key, 'notice.sessionModeBusy');
    const pending = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_plan/prompt', { body: { text: 'uncorrelated', work_mode: 'default' } });
    assert.equal(pending.status, 202);
  });

  it('carries model and effort in the same prompt and refuses them on Nodes without the new capability', async () => {
    const result = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_plan/prompt', {
      body: { text: 'Continue', model: ' new-model ', reasoning_effort: 'high', mode: 'read-only' },
    });
    assert.equal(result.status, 200);
    assert.equal(node.of('prompt.submit').at(-1)?.model, 'new-model');
    assert.equal(node.of('prompt.submit').at(-1)?.reasoning_effort, 'high');
    const old = await call(hub, 'POST', '/api/v1/nodes/legacy/sessions/s_plan/prompt', { body: { text: 'Continue', model: 'new-model' } });
    assert.equal(old.status, 409);
    assert.equal(old.json.error.code, 'prompt_settings_unsupported');
  });

  it('tells an updated Node whose Runtime has yet to switch to wait for its tasks, not to update again', async () => {
    const execution = { build: { commit: 'a'.repeat(40), dirty: false }, source: 'runtime', pinned: true, update_pending: true };
    const pending = await connectNode(hub, 'pending', enrol(hub.store, 'pending'), { features: ['node.query'], report: nodeReport('pending-host', { execution }), onCommand: answer });
    try {
      await until(() => hub.server.registry.updatePending('pending'), 'the staged update');
      const waiting = await call(hub, 'POST', '/api/v1/nodes/pending/sessions/s_plan/prompt', { body: { text: 'Continue', model: 'new-model' } });
      assert.equal(waiting.status, 409);
      assert.equal(waiting.json.error.code, 'prompt_settings_unsupported');
      assert.equal(waiting.json.error.key, 'nodeUpdate.pending');
      assert.equal(pending.of('prompt.submit').length, 0);
      const old = await call(hub, 'POST', '/api/v1/nodes/legacy/sessions/s_plan/prompt', { body: { text: 'Continue', model: 'new-model' } });
      assert.equal(old.json.error.key, 'settings.unsupported');
    } finally {
      await pending.close();
    }
  });

  it('rejects malformed changes and unsupported Nodes before sending a command, retaining plain follow-ups', async () => {
    const before = node.of('prompt.submit').length;
    for (const overrides of [{ work_mode: 3 }, { work_mode: '' }, { mode: [] }, { mode: 'bad\nmode' }, { model: '' }, { reasoning_effort: 4 }]) {
      assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_plan/prompt', { body: { text: 'Implement', ...overrides } })).status, 400);
    }
    assert.equal(node.of('prompt.submit').length, before);
    const old = await call(hub, 'POST', '/api/v1/nodes/legacy/sessions/s_plan/prompt', { body: { text: 'Implement', work_mode: 'default' } });
    assert.equal(old.status, 409);
    assert.equal(old.json.error.key, 'web.task.modeUnsupported');
    assert.equal(legacy.of('prompt.submit').length, 0);
    const plain = await call(hub, 'POST', '/api/v1/nodes/legacy/sessions/s_plan/prompt', { body: { text: 'Continue planning' } });
    assert.equal(plain.status, 200);
    assert.equal(legacy.of('prompt.submit').length, 1);
  });

  it('advertises follow-up mode support in history only for upgraded Nodes', async () => {
    for (const name of ['alpha', 'legacy']) {
      const history = await call(hub, 'GET', `/api/v1/nodes/${name}/sessions/s_plan/history`);
      assert.equal(history.status, 200);
      assert.equal(history.json.prompt_options, name === 'alpha');
      assert.equal(history.json.prompt_settings, name === 'alpha');
    }
  });
});

describe('Client API: answering an Approval', () => {
  let hub: TestHub;
  let node: FakeNode;
  /** Who the fake Daemon says decided, by Approval: the asker unless named here. */
  const winners = new Map<string, string>();
  const silentOn = new Set<string>(['a_silent']);
  const staleOn = new Set<string>(['a_stale']);

  const answer = (c: ControlCommand, fake: FakeNode) => {
    if (c.type !== 'approval.decide' && c.type !== 'approval.cancel') return;
    if (silentOn.has(c.approval_id)) return;
    if (staleOn.has(c.approval_id)) {
      fake.send(notice(c.session_id, 'warn', `Approval ${c.approval_id} is no longer pending`));
      return;
    }
    const outcome: ApprovalOutcome = c.type === 'approval.cancel' ? 'cancelled' : c.decision;
    fake.send(
      event({
        type: 'approval.decided',
        session_id: c.session_id,
        approval_id: c.approval_id,
        outcome,
        decided_by: winners.get(c.approval_id) ?? c.decided_by,
        reason: null,
      }),
    );
  };

  const approvals = [
    approvalSummary('a_win', 's_1'),
    approvalSummary('a_lose', 's_1'),
    approvalSummary('a_device', 's_1'),
    approvalSummary('a_silent', 's_1'),
    approvalSummary('a_stale', 's_1'),
    approvalSummary('a_cancel', 's_1'),
    approvalSummary('a_rules', 's_1'),
    approvalSummary('a_once', 's_1', { session_scope: false }),
    approvalSummary('c_ask', 's_1', {
      kind: 'clarification',
      tool_name: 'Question',
      questions: [{ question: 'Which?', header: 'Pick', options: [{ label: 'A', description: '' }], multiSelect: false }],
    }),
  ];

  before(async () => {
    hub = await startHub();
    winners.set('a_lose', 'connector:elsewhere');
    node = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
      inventory: { sessions: [sessionSummary('s_1', { parked_on: approvals.map((a) => a.approval_id) })], approvals },
      onCommand: answer,
    });
  });
  after(async () => {
    await node.close();
    await hub.stop();
  });

  const decide = (approvalId: string, body: unknown, headers?: Record<string, string>) =>
    call(hub, 'POST', `/api/v1/nodes/alpha/approvals/${approvalId}/decide`, { body, ...(headers ? { headers } : {}) });

  it('lists what is waiting', async () => {
    const res = await call(hub, 'GET', '/api/v1/approvals');
    assert.equal(res.status, 200);
    assert.equal(res.json.approvals.length, approvals.length);
    assert.equal(res.json.approvals[0].node, 'alpha');
    assert.equal(res.json.approvals[0].stale, false);
  });

  it('answers 200 when this request settled it', async () => {
    const res = await decide('a_win', { decision: 'allow_once', message: 'go' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { outcome: 'allow_once', decided_by: 'hub:operator' });
    const sent = node.of('approval.decide').find((c) => c.approval_id === 'a_win');
    assert.equal(sent?.session_id, 's_1', 'the Session comes from the Hub\'s picture');
    assert.equal(sent?.message, 'go');
    assert.equal(sent?.answers, null);
    assert.equal(hub.server.state.approval('alpha', 'a_win'), null);
  });

  it('answers 409 when another surface got there first', async () => {
    const res = await decide('a_lose', { decision: 'deny' });
    assert.equal(res.status, 409);
    assert.equal(res.json.error.code, 'already_resolved');
    assert.equal(res.json.decided_by, 'connector:elsewhere');
    assert.equal(res.json.outcome, 'deny');
  });

  it('answers 409 from memory for an Approval it has seen resolved, without asking the Node', async () => {
    const before = node.of('approval.decide').length;
    const res = await decide('a_win', { decision: 'deny' });
    assert.equal(res.status, 409);
    assert.equal(res.json.error.code, 'already_resolved');
    assert.equal(res.json.outcome, 'allow_once');
    assert.equal(res.json.decided_by, 'hub:operator');
    await sleep(30);
    assert.equal(node.of('approval.decide').length, before);
  });

  it('answers 409 when the Node says the answer came too late', async () => {
    const res = await decide('a_stale', { decision: 'allow_once' });
    assert.equal(res.status, 409);
    assert.equal(res.json.error.code, 'already_resolved');
    assert.match(res.json.error.message, /a_stale/);
  });

  it('answers 202 when the Node does not confirm in time', async () => {
    const res = await decide('a_silent', { decision: 'deny' });
    assert.equal(res.status, 202);
    assert.equal(res.json.status, 'sent');
  });

  it('names a registered device as the one that decided', async () => {
    const device = await call(hub, 'POST', '/api/v1/devices', { body: { platform: 'fcm', token: 'push-token', label: 'phone' } });
    assert.equal(device.status, 201);
    const id = device.json.device.id as string;
    assert.equal(device.json.device.token, undefined, 'the push token is never echoed');

    const res = await decide('a_device', { decision: 'allow_session' }, { 'X-Boss-Device': id });
    assert.equal(res.status, 200);
    assert.equal(res.json.decided_by, `hub:operator@${id}`);
    assert.equal(node.of('approval.decide').find((c) => c.approval_id === 'a_device')?.decided_by, `hub:operator@${id}`);
  });

  it('treats an unregistered device as the User on the page', async () => {
    const res = await call(hub, 'POST', '/api/v1/nodes/alpha/sessions/s_1/interrupt', { headers: { 'X-Boss-Device': 'd_unknown' } });
    assert.equal(res.status, 202);
    assert.equal((await node.next('turn.interrupt')).decided_by, 'hub:operator');
  });

  it('cancels', async () => {
    const res = await call(hub, 'POST', '/api/v1/nodes/alpha/approvals/a_cancel/cancel');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { outcome: 'cancelled', decided_by: 'hub:operator' });
    const sent = await node.next('approval.cancel');
    assert.equal(sent.approval_id, 'a_cancel');
    assert.equal(sent.session_id, 's_1');
  });

  it('checks a decision against its answers, and against the kind of question', async () => {
    const before = node.of('approval.decide').length;
    const bad: [unknown, number][] = [
      [{}, 400],
      [{ decision: 'maybe' }, 400],
      [{ decision: 'allow_once', answers: [['A']] }, 400],
      [{ decision: 'allow_once', message: 5 }, 400],
      [{ decision: 'answer' }, 400],
      [{ decision: 'answer', answers: ['A'] }, 400],
      [{ decision: 'answer', answers: [[1]] }, 400],
      [{ decision: 'answer', answers: [['A']] }, 422],
    ];
    for (const [body, status] of bad) {
      const res = await decide('a_rules', body);
      assert.equal(res.status, status, JSON.stringify(body));
      assert.equal(res.json.error.code, status === 422 ? 'wrong_decision' : 'bad_request', JSON.stringify(body));
    }
    const allowQuestion = await decide('c_ask', { decision: 'allow_once' });
    assert.equal(allowQuestion.status, 422);
    assert.equal(allowQuestion.json.error.code, 'wrong_decision');
    // The agent's offer, not the Hub's: where it made none there is no session to allow for.
    const notOffered = await decide('a_once', { decision: 'allow_session' });
    assert.equal(notOffered.status, 422);
    assert.equal(notOffered.json.error.code, 'wrong_decision');
    assert.equal(node.of('approval.decide').length, before, 'nothing invalid reaches the Node');

    const answered = await decide('c_ask', { decision: 'answer', answers: [['A']] });
    assert.equal(answered.status, 200);
    assert.deepEqual(node.of('approval.decide').find((c) => c.approval_id === 'c_ask')?.answers, [['A']]);
  });

  it('answers 404 for an Approval it has never heard of, unless told its Session', async () => {
    const unknown = await decide('a_never', { decision: 'deny' });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error.code, 'unknown_approval');

    silentOn.add('a_elsewhere');
    const withSession = await decide('a_elsewhere', { decision: 'deny', session_id: 's_9' });
    assert.equal(withSession.status, 202);
    assert.equal(node.of('approval.decide').find((c) => c.approval_id === 'a_elsewhere')?.session_id, 's_9');
  });
});
