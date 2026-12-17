import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { event, type ProjectSummary } from '@boss/protocol';
import {
  call,
  connectNode,
  enrol,
  nodeReport,
  sessionSummary,
  signIn,
  until,
  type FakeNode,
  type TestHub,
  startHub,
} from './test-harness.js';
import { groupProjects, sanitiseReport } from './node-status.js';
import type { HubSession } from './state.js';

const FEATURES = ['node.query', 'inventory.exited'];

function project(name: string, repository: string | null, overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return { name, cwd: `/work/${name}`, description: null, agent: 'claude', repository, branch: 'main', ...overrides };
}

describe('Projects, Sessions and Nodes across the fleet', () => {
  let hub: TestHub;
  let alpha: FakeNode;
  let beta: FakeNode;

  before(async () => {
    hub = await startHub();
    alpha = await connectNode(hub, 'alpha', enrol(hub.store, 'alpha'), {
      features: FEATURES,
      report: nodeReport('alpha-host'),
      projects: [project('boss-agent', 'github.com/acme/boss-agent'), project('notes', null)],
      inventory: {
        sessions: [
          sessionSummary('s_alpha_work', { project: 'boss-agent', state: 'working', repository: 'github.com/acme/boss-agent' }),
          sessionSummary('s_alpha_loose', { project: '(scratch)', origin: 'terminal', state: 'settled', repository: null }),
          sessionSummary('s_alpha_gone', {
            project: 'boss-agent',
            origin: 'terminal',
            state: 'exited',
            repository: 'github.com/acme/boss-agent',
            exit: { reason: 'vanished', detail: 'pid 7', at: Date.now() },
          }),
        ],
      },
    });
    beta = await connectNode(hub, 'beta', enrol(hub.store, 'beta'), {
      features: FEATURES,
      report: nodeReport('beta-host'),
      // The same work under another name on another machine.
      projects: [project('boss-laptop', 'github.com/acme/boss-agent', { branch: 'feat/fleet-status' })],
      inventory: {
        sessions: [
          sessionSummary('s_beta_crash', {
            project: 'boss-laptop',
            state: 'settled',
            residency: 'cold',
            repository: 'github.com/acme/boss-agent',
            last_turn: { at: 1, outcome: 'failed', text: null, duration_ms: 1, cost_usd: null },
            exit: { reason: 'crashed', detail: 'exit 1', at: 2 },
          }),
        ],
      },
    });
    // What a Node says about itself is kept once it has said it.
    await until(() => hub.store.nodeStatus('alpha')?.report !== null && hub.store.nodeStatus('beta')?.projects != null, 'the Nodes\' reports');
  });
  after(async () => {
    await alpha.close();
    await beta.close();
    await hub.stop();
  });

  it('asks a Node that names the feature for the Sessions that ended today', () => {
    assert.equal(alpha.of('inventory.query')[0]?.include_exited, true);
  });

  it('groups one Repository\'s Projects across Nodes, with the Sessions working in it', async () => {
    const res = await call(hub, 'GET', '/api/v1/projects');
    assert.equal(res.status, 200);
    const project = res.json.groups.find((g: { repository: string | null }) => g.repository === 'github.com/acme/boss-agent');
    assert.deepEqual(project.nodes, ['alpha', 'beta']);
    assert.equal(project.name, 'boss-agent', 'named for the Repository when its Projects disagree');
    assert.deepEqual(
      project.projects.map((p: { node: string; name: string; branch: string; stale: boolean }) => [p.node, p.name, p.branch, p.stale]),
      [
        ['alpha', 'boss-agent', 'main', false],
        ['beta', 'boss-laptop', 'feat/fleet-status', false],
      ],
    );
    assert.deepEqual(project.sessions.states, { working: 1, settled: 1, exited: 1 });
    assert.deepEqual(project.sessions.details, { crashed: 1, vanished: 1 });

    const notes = res.json.groups.find((g: { name: string }) => g.name === 'notes');
    assert.equal(notes.repository, null, 'a Project with no Repository stands alone');
    assert.deepEqual(res.json.unfiled, [{ node: 'alpha', sessions: { total: 1, states: { settled: 1 }, details: {}, stale: 0 } }]);
  });

  it('says each Session\'s status, and lists the ended ones only when asked', async () => {
    const live = await call(hub, 'GET', '/api/v1/sessions');
    const ids = live.json.sessions.map((s: { session_id: string }) => s.session_id);
    assert.equal(ids.includes('s_alpha_gone'), false);
    const crash = live.json.sessions.find((s: { session_id: string }) => s.session_id === 's_beta_crash');
    assert.deepEqual([crash.state, crash.detail, crash.stale], ['settled', 'crashed', false]);

    const ended = await call(hub, 'GET', '/api/v1/sessions?state=exited');
    assert.deepEqual(ended.json.sessions.map((s: { session_id: string; detail: string }) => [s.session_id, s.detail]), [['s_alpha_gone', 'vanished']]);
    const inRepository = await call(hub, 'GET', '/api/v1/sessions?repository=github.com/acme/boss-agent&include=exited');
    assert.equal(inRepository.json.sessions.length, 3);
    assert.equal((await call(hub, 'GET', '/api/v1/sessions?state=idle')).status, 400);
  });

  it('follows a Session the Node reports ending', async () => {
    alpha.send(event({ type: 'session.exited', session_id: 's_alpha_work', reason: 'killed', detail: null }));
    await until(() => hub.server.state.session('alpha', 's_alpha_work')?.state === 'exited', 'the kill');
    const res = await call(hub, 'GET', '/api/v1/sessions?node=alpha&state=exited');
    assert.deepEqual(res.json.sessions.map((s: { session_id: string }) => s.session_id).sort(), ['s_alpha_gone', 's_alpha_work']);
  });

  it('shows an offline Node as it last was, marked stale', async () => {
    await beta.close();
    await until(() => !hub.server.registry.isOnline('beta'), 'beta to go');
    const status = await call(hub, 'GET', '/api/v1/nodes/beta/status');
    assert.deepEqual([status.json.online, status.json.stale, status.json.error, status.json.report.host.hostname], [false, true, 'offline', 'beta-host']);
    assert.equal(status.json.version, 'fake', 'the version it last ran');

    const projects = await call(hub, 'GET', '/api/v1/projects');
    const project = projects.json.groups.find((g: { repository: string | null }) => g.repository === 'github.com/acme/boss-agent');
    const laptop = project.projects.find((p: { node: string }) => p.node === 'beta');
    assert.deepEqual([laptop.online, laptop.stale], [false, true]);
    assert.deepEqual(projects.json.errors, [{ node: 'beta', error: 'offline' }]);

    const sessions = await call(hub, 'GET', '/api/v1/sessions?node=beta');
    assert.equal(sessions.json.sessions[0].stale, true);
  });

  it('never shows the Admin what a Node reports', async () => {
    const admin = signIn(hub.store, 'admin', 'admin').token;
    const res = await call(hub, 'GET', '/api/v1/users', { token: admin });
    const operator = res.json.users.find((u: { username: string }) => u.username === 'operator');
    for (const node of operator.nodes) assert.deepEqual(Object.keys(node).sort(), ['last_seen_at', 'name', 'online']);
  });

  it('forgets what a Node said when the Node is removed', async () => {
    assert.ok(hub.store.nodeStatus('beta'));
    hub.store.removeNode('beta');
    assert.equal(hub.store.nodeStatus('beta'), null);
  });
});

describe('A Node too old to report', () => {
  let hub: TestHub;
  let old: FakeNode;
  before(async () => {
    hub = await startHub();
    old = await connectNode(hub, 'old', enrol(hub.store, 'old'));
  });
  after(async () => {
    await old.close();
    await hub.stop();
  });

  it('is never asked for a report, nor for the Sessions that ended', async () => {
    const status = await call(hub, 'GET', '/api/v1/nodes/old/status');
    assert.deepEqual([status.json.online, status.json.report], [true, null]);
    assert.equal(old.of('node.query').length, 0);
    assert.equal(old.of('inventory.query')[0]?.include_exited, undefined);
  });
});

describe('groupProjects', () => {
  it('displays folder names without merging Projects with different configured ids', () => {
    const overview = groupProjects(
      [{ node: 'a', online: true, reported_at: 1, projects: [
        { ...project('home-codex', null), cwd: '/home/op/boss-agent' },
        { ...project('other-configured-id', null), cwd: '/another/boss-agent' },
      ] }],
      [session('a', 'home-codex', null, 'working')],
    );
    assert.deepEqual(overview.groups.map((group) => group.name), ['boss-agent', 'boss-agent']);
    assert.deepEqual(overview.groups.flatMap((group) => group.projects.map((member) => member.name)).sort(), ['home-codex', 'other-configured-id']);
    assert.equal(overview.groups[0]?.sessions.total, 1);
  });

  const session = (node: string, project: string, repository: string | null, state: HubSession['state'] = 'working'): HubSession =>
    ({ ...sessionSummary(`s_${node}_${project}`, { project, repository, state }), node, detail: null, waiting_on: [], stale: false }) as HubSession;

  it('makes a group of a Repository that only a terminal Session is in', () => {
    const overview = groupProjects([], [session('alpha', '(lib)', 'github.com/acme/lib')]);
    assert.deepEqual(
      overview.groups.map((g) => [g.repository, g.name, g.nodes, g.projects.length]),
      [['github.com/acme/lib', 'lib', ['alpha'], 0]],
    );
  });

  it('puts what is waiting on the Operator first', () => {
    const overview = groupProjects(
      [{ node: 'a', online: true, reported_at: 1, projects: [project('x', null), project('y', null)] }],
      [session('a', 'x', null, 'working'), session('a', 'y', null, 'parked')],
    );
    assert.deepEqual(overview.groups.map((g) => g.name), ['y', 'x']);
  });
});

describe('sanitiseReport', () => {
  it('keeps validated Runtime identity without preserving arbitrary fields as update evidence', () => {
    const execution = { build: { commit: 'a'.repeat(40), dirty: false }, source: 'source', pinned: true, update_pending: false };
    assert.deepEqual(sanitiseReport({ ...nodeReport('host'), execution: { ...execution, secret: 'private', build: { ...execution.build, secret: 'private' } } })?.execution, execution);
    for (const invalid of [{ ...execution, build: { commit: 'HEAD', dirty: false } }, { ...execution, source: '' }, { ...execution, pinned: 'yes' }]) {
      assert.equal(sanitiseReport({ ...nodeReport('host'), execution: invalid })?.execution, undefined);
    }
  });

  it('keeps the interns a Leader names as holding its update, checked, and none from a Leader with nothing pending', () => {
    const execution = { build: { commit: 'a'.repeat(40), dirty: false }, source: 'source', pinned: true, update_pending: true };
    const held = sanitiseReport({ ...nodeReport('host'), execution: { ...execution, update_holders: [
      { session_id: 's1', reason: 'waiting', extra: 1 }, { session_id: 's2', reason: 'sleeping' }, { session_id: 'x'.repeat(101), reason: 'working' }, 'junk',
      ...Array.from({ length: 30 }, (_, index) => ({ session_id: 'n' + index, reason: 'working' })),
    ] } });
    assert.deepEqual(held?.execution?.update_holders?.[0], { session_id: 's1', reason: 'waiting' });
    assert.equal(held?.execution?.update_holders?.length, 1 + 16, 'at most 20 entries are read, and only valid ones kept');
    assert.equal(sanitiseReport({ ...nodeReport('host'), execution })?.execution?.update_holders, undefined, 'an older Leader names none');
    assert.equal(sanitiseReport({ ...nodeReport('host'), execution: { ...execution, update_pending: false, update_holders: [{ session_id: 's1', reason: 'working' }] } })?.execution?.update_holders, undefined);
  });

  it('keeps what it knows, checked, and nothing else', () => {
    const report = sanitiseReport({ ...nodeReport('h'), secret: 'x', host: { ...nodeReport('h').host, extra: 1 }, resources: { cpus: 'two', load: [1, 'x', 3] } });
    assert.ok(report);
    assert.equal('secret' in report, false);
    assert.equal('extra' in report.host, false);
    assert.deepEqual(report.resources, { load: null, cpus: 0, memory: null, disk: null });
    assert.equal(sanitiseReport('nope'), null);
  });

  it('bounds new hardware readings and interface addresses without accepting arbitrary process data', () => {
    const base = nodeReport('h');
    const report = sanitiseReport({
      ...base,
      host: { ...base.host, os_name: 'Example OS' },
      daemon: { ...base.daemon, pid: 12, memory: { rss: 2048, heap_used: 512, heap_total: 1024, environment: 'private' } },
      resources: { ...base.resources, cpu: { model: 'Processor', speed_mhz: 2400, usage: 0.25, sample_ms: 1000 }, swap: { total: 100, free: 50 } },
      network: [
        { name: 'eth0', address: '192.0.2.1', family: 'anything', extra: 'private' },
        { name: 'bad', address: '<script>' },
        ...Array.from({ length: 50 }, () => ({ name: 'eth1', address: '2001:db8::1' })),
      ],
    })!;
    assert.equal(report.host.os_name, 'Example OS');
    assert.deepEqual(report.daemon.memory, { rss: 2048, heap_used: 512, heap_total: 1024 });
    assert.equal(report.resources.cpu?.usage, 0.25);
    assert.deepEqual(report.resources.swap, { total: 100, free: 50 });
    assert.deepEqual(report.network?.[0], { name: 'eth0', address: '192.0.2.1', family: 'IPv4' });
    assert.ok(report.network && report.network.length <= 32);
    const invalid = sanitiseReport({ ...base, resources: { ...base.resources, cpu: { usage: 2, speed_mhz: -1, sample_ms: NaN }, swap: { total: -1, free: 0 } } })!;
    assert.deepEqual(invalid.resources.cpu, { model: null, speed_mhz: null, usage: null, sample_ms: null });
    assert.equal(invalid.resources.swap, null);
  });
});
