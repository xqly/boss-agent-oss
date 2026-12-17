import assert from 'node:assert/strict';
import { after, before, describe, it, type TestContext } from 'node:test';
import { event, type ControlCommand, type ProjectSummary } from '@boss/protocol';
import { call, connectNode, enrol, sessionSummary, signIn, startHub, until, type FakeNode, type TestHub } from './test-harness.js';

describe('Client API: adding projects', () => {
  let hub: TestHub;
  let alpha: FakeNode;
  let beta: FakeNode;
  let legacy: FakeNode;
  const projects: ProjectSummary[] = [];
  const answer = (c: ControlCommand, fake: FakeNode) => {
    if (c.type === 'projects.query') {
      fake.send(event({ type: 'projects.result', request_id: c.request_id, projects, agents: ['codex'], modes: { codex: ['auto'] }, mode_defaults: {} }));
    }
    if (c.type !== 'project.add') return;
    if (c.cwd === '/silent') {
      fake.send(event({ type: 'project.added', request_id: 'someone-else', project: { name: 'wrong', cwd: '/wrong', description: null }, created: true }));
      return;
    }
    const refusal = c.cwd === '/missing' ? 'notice.directoryUnavailable'
      : c.cwd === '/changed' ? 'notice.projectConfigChanged'
      : c.cwd === '/readonly' ? 'notice.projectSaveFailed' : null;
    if (refusal) {
      fake.send(event({ type: 'notice', request_id: c.request_id, session_id: null, level: 'warn', text: 'Cannot save this project', key: refusal, params: { path: c.cwd } }));
      return;
    }
    let project = projects.find((p) => p.cwd === c.cwd);
    const created = !project;
    if (!project) {
      project = { name: 'configured-project-id', cwd: c.cwd, agent: 'codex', description: null };
      projects.push(project);
    }
    fake.send(event({ type: 'project.added', request_id: c.request_id, project, created }));
  };
  before(async () => {
    hub = await startHub();
    alpha = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), { features: ['project.add', 'session.options'], onCommand: answer });
    beta = await connectNode(hub, 'beta', enrol(hub.store, 'beta'), { features: ['project.add'] });
    legacy = await connectNode(hub, 'legacy', enrol(hub.store, 'legacy'), { projects: [] });
  });
  after(async () => {
    await Promise.all([alpha.close(), beta.close(), legacy.close()]);
    await hub.stop();
  });

  it('saves on the addressed Node, updates its cached projects and keeps the reply out of Activity', async () => {
    const result = await call(hub, 'POST', '/api/v1/nodes/alpha/projects', { body: { cwd: '/work/项目 with spaces' } });
    assert.equal(result.status, 201);
    assert.equal(result.json.project.cwd, '/work/项目 with spaces');
    assert.equal(beta.of('project.add').length, 0);
    assert.equal(JSON.parse(hub.store.nodeStatus('alpha')!.projects!).at(-1).cwd, result.json.project.cwd);
    const listed = await call(hub, 'GET', '/api/v1/nodes/alpha/projects');
    assert.equal(listed.json.projects[0].name, result.json.project.name);
    assert.equal(listed.json.project_add, true);
    assert.equal(listed.json.session_options, true);
    assert.deepEqual(listed.json.agents, ['codex']);
    assert.deepEqual(listed.json.mode_defaults, {});
    const feed = await call(hub, 'GET', '/api/v1/events');
    assert.ok(!feed.json.events.some((frame: any) => frame.event?.type === 'project.added'));
    const again = await call(hub, 'POST', '/api/v1/nodes/alpha/projects', { body: { cwd: '/work/项目 with spaces' } });
    assert.equal(again.status, 200);
    assert.deepEqual(again.json.project, result.json.project);
    assert.equal(projects.length, 1);
  });

  it('reports localized directory, config conflict and save errors separately', async () => {
    for (const [cwd, status, code, key] of [
      ['/missing', 422, 'directory_unavailable', 'notice.directoryUnavailable'],
      ['/changed', 409, 'project_config_changed', 'notice.projectConfigChanged'],
      ['/readonly', 500, 'project_save_failed', 'notice.projectSaveFailed'],
    ] as const) {
      const result = await call(hub, 'POST', '/api/v1/nodes/alpha/projects', { body: { cwd } });
      assert.equal(result.status, status);
      assert.equal(result.json.error.code, code);
      assert.equal(result.json.error.key, key);
      assert.deepEqual(result.json.error.params, { path: cwd });
    }
  });

  it('validates inputs and ownership before sending any command', async () => {
    const count = alpha.of('project.add').length;
    for (const body of [{}, { cwd: '' }, { cwd: '  ' }, { cwd: 7 }, { cwd: '/x\0' }]) {
      assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/projects', { body })).status, 400);
    }
    const other = signIn(hub.store, 'someone-else');
    const admin = signIn(hub.store, 'admin', 'admin');
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/projects', { token: other.token, body: { cwd: '/work' } })).status, 404);
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/unknown/projects', { body: { cwd: '/work' } })).status, 404);
    assert.equal((await call(hub, 'POST', '/api/v1/nodes/alpha/projects', { token: admin.token, body: { cwd: '/work' } })).status, 403);
    assert.equal(alpha.of('project.add').length, count);
  });

  it('requires the add capability, and never queues an offline Node mutation', async () => {
    const old = await call(hub, 'POST', '/api/v1/nodes/legacy/projects', { body: { cwd: '/work' } });
    assert.equal(old.status, 409);
    assert.equal(old.json.error.key, 'web.projects.addUnsupported');
    assert.equal(legacy.of('project.add').length, 0);
    const listed = await call(hub, 'GET', '/api/v1/nodes/legacy/projects');
    assert.equal(listed.json.project_add, false);
    assert.equal(listed.json.session_options, false);
    await beta.close();
    const offline = await call(hub, 'POST', '/api/v1/nodes/beta/projects', { body: { cwd: '/work' } });
    assert.equal(offline.status, 503);
    assert.equal(beta.of('project.add').length, 0);
  });

  it('does not mistake an unrelated reply for confirmation, and a retry can safely query the list', async () => {
    const result = await call(hub, 'POST', '/api/v1/nodes/alpha/projects', { body: { cwd: '/silent' } });
    assert.equal(result.status, 504);
    assert.equal(result.json.error.code, 'node_timeout');
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/alpha/projects')).status, 200);
  });
});

describe('Client API: removing projects', () => {
  const name = 'configured/项目 id';
  const path = `/api/v1/nodes/alpha/projects/${encodeURIComponent(name)}`;
  const repository = 'github.com/example/demo';
  async function rig(t: TestContext) {
    const hub = await startHub();
    const projects: ProjectSummary[] = [{ name, cwd: '/alpha/demo', description: null, repository }];
    let holdProjects = false;
    const pendingProjects: Array<Extract<ControlCommand, { type: 'projects.query' }>> = [];
    const alpha = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
      features: ['project.remove'],
      inventory: { sessions: [sessionSummary('s_keep', { project: name, cwd: '/alpha/demo', repository })], approvals: [] },
      onCommand(c, fake) {
        if (c.type === 'projects.query') {
          if (holdProjects) pendingProjects.push(c);
          else fake.send(event({ type: 'projects.result', request_id: c.request_id, projects }));
        }
        if (c.type !== 'project.remove') return;
        if (c.project === 'silent' || c.project === 'wrong-project') {
          fake.send(event({ type: 'project.removed', request_id: c.project === 'silent' ? 'someone-else' : c.request_id, project: 'unrelated' }));
          return;
        }
        const key = c.project === 'changed' ? 'notice.projectConfigChanged'
          : c.project === 'readonly' ? 'notice.projectSaveFailed'
          : c.project === 'no-config' ? 'notice.projectConfigUnavailable' : null;
        if (key) {
          fake.send(event({ type: 'notice', session_id: null, request_id: c.request_id, level: 'warn', text: 'Cannot save project changes', key, params: {} }));
          return;
        }
        const index = projects.findIndex((project) => project.name === c.project);
        if (index !== -1) projects.splice(index, 1);
        fake.send(event({ type: 'project.removed', request_id: c.request_id, project: c.project }));
      },
    });
    const beta = await connectNode(hub, 'beta', enrol(hub.store, 'beta'), {
      features: ['project.remove'], projects: [{ name, cwd: '/beta/demo', description: null, repository }],
    });
    const legacy = await connectNode(hub, 'legacy', enrol(hub.store, 'legacy'), { projects: [] });
    t.after(async () => { await Promise.all([alpha.close(), beta.close(), legacy.close()]); await hub.stop(); });
    return { hub, alpha, beta, legacy, projects, pendingProjects, holdProjectReplies: () => { holdProjects = true; } };
  }

  it('removes only the addressed Node registration, updates the cache, and preserves Sessions and grouping', async (t) => {
    const { hub, alpha, beta } = await rig(t);
    const listed = await call(hub, 'GET', '/api/v1/nodes/alpha/projects');
    assert.equal(listed.json.project_remove, true);
    const result = await call(hub, 'DELETE', path);
    assert.equal(result.status, 204);
    assert.equal(alpha.of('project.remove')[0]?.project, name);
    assert.equal(beta.of('project.remove').length, 0);
    assert.deepEqual(JSON.parse(hub.store.nodeStatus('alpha')!.projects!), []);
    assert.equal((await call(hub, 'DELETE', path)).status, 204, 'safe to retry an absent registration');
    const overview = await call(hub, 'GET', '/api/v1/projects');
    assert.deepEqual(overview.json.groups[0].projects.map((p: any) => [p.node, p.name, p.project_remove]), [['beta', name, true]]);
    assert.equal(overview.json.groups[0].sessions.total, 1);
    const sessions = await call(hub, 'GET', '/api/v1/sessions');
    assert.deepEqual(sessions.json.sessions.map((s: any) => s.session_id), ['s_keep']);
    const feed = await call(hub, 'GET', '/api/v1/events');
    assert.ok(!feed.json.events.some((frame: any) => frame.event?.type === 'project.removed'));
    await alpha.close();
    const offline = await call(hub, 'GET', '/api/v1/projects');
    assert.ok(!offline.json.groups.flatMap((group: any) => group.projects).some((p: any) => p.node === 'alpha'));
  });

  it('validates project identifiers, methods and ownership without sending a command', async (t) => {
    const { hub, alpha } = await rig(t);
    const other = signIn(hub.store, 'someone-else');
    const admin = signIn(hub.store, 'admin', 'admin');
    for (const id of [' ', '\0']) assert.equal((await call(hub, 'DELETE', `/api/v1/nodes/alpha/projects/${encodeURIComponent(id)}`)).status, 400);
    assert.equal((await call(hub, 'POST', path, { body: {} })).status, 405);
    assert.equal((await call(hub, 'DELETE', path, { token: other.token })).status, 404);
    assert.equal((await call(hub, 'DELETE', path, { token: admin.token })).status, 403);
    assert.equal((await call(hub, 'DELETE', '/api/v1/nodes/unknown/projects/demo')).status, 404);
    assert.equal(alpha.of('project.remove').length, 0);
  });

  it('does not let an older project query restore a confirmed removal in replies or cached offline data', async (t) => {
    const { hub, alpha, projects, holdProjectReplies, pendingProjects } = await rig(t);
    await until(() => alpha.of('projects.query').length > 0, 'the initial project query');
    await call(hub, 'GET', '/api/v1/nodes/alpha/projects');
    const oldProjects = [...projects];
    holdProjectReplies();
    const reading = call(hub, 'GET', '/api/v1/nodes/alpha/projects');
    await until(() => pendingProjects.length > 0, 'the delayed query');
    assert.equal((await call(hub, 'DELETE', path)).status, 204);
    alpha.send(event({ type: 'projects.result', request_id: pendingProjects[0]!.request_id, projects: oldProjects }));
    assert.deepEqual((await reading).json.projects, []);
    assert.deepEqual(JSON.parse(hub.store.nodeStatus('alpha')!.projects!), []);
    await alpha.close();
    const offline = await call(hub, 'GET', '/api/v1/projects');
    assert.ok(!offline.json.groups.flatMap((group: any) => group.projects).some((p: any) => p.node === 'alpha'));
  });

  it('refuses older and offline Nodes instead of queuing a mutation', async (t) => {
    const { hub, alpha, legacy } = await rig(t);
    const result = await call(hub, 'DELETE', '/api/v1/nodes/legacy/projects/demo');
    assert.equal(result.status, 409);
    assert.equal(result.json.error.code, 'project_remove_unsupported');
    assert.equal(result.json.error.key, 'web.projects.removeUnsupported');
    assert.equal(legacy.of('project.remove').length, 0);
    assert.equal((await call(hub, 'GET', '/api/v1/nodes/legacy/projects')).json.project_remove, false);
    await alpha.close();
    assert.equal((await call(hub, 'DELETE', path)).status, 503);
    assert.equal(alpha.of('project.remove').length, 0);
  });

  it('returns localized configuration conflicts and write failures without removing projects', async (t) => {
    const { hub, projects } = await rig(t);
    for (const [project, status, code, key] of [
      ['changed', 409, 'project_config_changed', 'notice.projectConfigChanged'],
      ['readonly', 500, 'project_save_failed', 'notice.projectSaveFailed'],
      ['no-config', 500, 'project_config_unavailable', 'notice.projectConfigUnavailable'],
    ] as const) {
      const result = await call(hub, 'DELETE', `/api/v1/nodes/alpha/projects/${project}`);
      assert.equal(result.status, status);
      assert.equal(result.json.error.code, code);
      assert.equal(result.json.error.key, key);
    }
    assert.equal(projects.length, 1);
  });

  it('matches both request and project, and accepts a late confirmation after timeout into the cached list', async (t) => {
    const { hub, alpha } = await rig(t);
    for (const id of ['silent', 'wrong-project']) {
      const result = await call(hub, 'DELETE', `/api/v1/nodes/alpha/projects/${id}`);
      assert.equal(result.status, 504);
      assert.equal(result.json.error.code, 'node_timeout');
    }
    await call(hub, 'GET', '/api/v1/nodes/alpha/projects');
    alpha.send(event({ type: 'project.removed', request_id: 'late-confirmation', project: name }));
    await until(() => JSON.parse(hub.store.nodeStatus('alpha')!.projects!).length === 0, 'the late removal confirmation');
    const feed = await call(hub, 'GET', '/api/v1/events');
    assert.deepEqual(JSON.parse(hub.store.nodeStatus('alpha')!.projects!), []);
    assert.ok(!feed.json.events.some((frame: any) => frame.event?.type === 'project.removed'));
  });
});
