import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { english } from '@boss/i18n';
import { parseHTML } from 'linkedom';
import ts from 'typescript';

const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);
const { createIcons } = await import(new URL('../web/icons.js', import.meta.url).href);
const { createWorkspaceTabs } = await import(new URL('../web/workspace-tabs.js', import.meta.url).href);
logic.setTranslator(english);
const source = ts.createSourceFile('app.js', readFileSync(new URL('../web/app.js', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const member = (node: string, name: string, cwd = `/work/${name}`) => ({ node, name, cwd, online: true, stale: false });
const overview = (...projects: any[]) => ({ groups: [{ projects }], errors: [], unfiled: [] });

/** Exercise real navigation handlers and the page DOM with isolated API replies. */
function page(extra: string[] = []) {
  const { document, window } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  let focused: any = null;
  Object.defineProperty(document, 'activeElement', { get: () => focused });
  const focusable = (node: any) => { node.focus = () => { focused = node; }; return node; };
  for (const node of document.querySelectorAll('*')) focusable(node);
  const create = document.createElement.bind(document);
  document.createElement = ((name: string) => focusable(create(name))) as typeof document.createElement;
  const $ = (id: string): any => document.getElementById(id);
  const location = { hash: '', pathname: '/', search: '' };
  const addresses: string[] = [];
  const browserHistory: any = { state: null };
  const navigate = (state: unknown, _title: string, address?: string) => {
    browserHistory.state = state;
    if (address === undefined) return;
    addresses.push(address);
    location.hash = address.startsWith('#') ? address : '';
  };
  const storage = new Map();
  const timers = new Map<number, () => void>();
  let timer = 0;
  const functions = [
    'el', 'clear', 'setResult', 'waitingItems', 'visibleWaiting', 'renderNodes', 'nodeButton', 'waitingBadge', 'listInterns', 'internEntries', 'selectNode', 'openProject', 'renderScope', 'clearOverviewScope',
    'renderNavigation', 'overviewHash', 'overviewAddress', 'overviewState', 'restoreOverviewScope', 'showOverview', 'followHash', 'showView', 'setNavigationOpen',
    'openLeader', 'syncWorkspaceTab', 'navigateWorkspaceTab', 'placeOf', 'renderPinned', 'pinState', 'pinButton', 'pinFailed', 'knownSession',
    'onNavigationKey', 'onKey', 'loadOverview', 'scheduleOverview', 'rememberSessionProjects', 'visibleActivity',
    'fileLayerOpen', 'openFiles', 'closeFiles', 'fileEntryState', 'leaveFiles', ...extra,
  ];
  const bindings = ['state', 'VIEWS', 'PANELS', 'PHONE_PAGES', 'NODE_NAME', 'TASK_HASH', 'SERVER_HASH', 'visible', 'visibleSession', 'isListHash', 'searchedElse'];
  const declarations = source.statements.flatMap((statement) => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
    .filter((declaration) => bindings.includes(declaration.name.getText(source)));
  const handlers = source.statements.filter((statement) => ts.isFunctionDeclaration(statement) && functions.includes(statement.name!.text));
  const waitingOpen = source.statements.find((statement) => ts.isExpressionStatement(statement) && statement.getText(source).startsWith("$('waiting-open').addEventListener("))!;
  assert.equal(handlers.length, functions.length);
  assert.equal(declarations.length, bindings.length);
  const context: any = {
    ...logic, document, location, $, Element: window.Element, enc: encodeURIComponent, URLSearchParams,
    icon: createIcons(document),
    CSS: { escape: (value: string) => value.replaceAll('"', '\\"') },
    history: Object.assign(browserHistory, { pushState: navigate, replaceState: navigate }),
    localStorage: { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
    matchMedia: () => ({ matches: context.narrow }), narrow: false, phoneWide: { matches: false },
    channelScan: { close() {} }, statusReader: { open() {}, close() {} }, closePanelSheet() {}, closePopover() {}, renderBarActions() {},
    hubUpdates: { close() {} }, refreshHubPermission() {}, renderHubUpdate() {},
    keyOf: (item: any) => `${item.node}\u0000${item.session_id}`,
    setTimeout: (callback: () => void) => { timers.set(++timer, callback); return timer; },
    clearTimeout: (id: number) => timers.delete(id),
    // Where a page is kept is threads.js's own (web-place.test.ts).
    mainPlace: { turn() {} }, filesPlace: { turn() {} }, reveal() {},
    renderSessions() {}, renderProjects() {}, renderNewTaskNodes() {}, scheduleFeed() {}, renderApprovals() {},
    newProjects: { state: { node: null, error: null, loading: false } },
    nodeOnline: (node: string) => context.view.state.nodes.some((entry: any) => entry.name === node && entry.online),
    loadNewTaskNode: () => {},
    historyReads: [],
    historySchedules: [],
    scheduleHistory: (delay: number) => context.historySchedules.push(delay),
    loadHistory: async () => { context.historyReads.push(context.view.state.selected); }, taskSession: () => context.view.state.task?.session,
    renderAll: () => {
      context.view.rememberSessionProjects(context.view.state.sessions);
      context.view.renderNodes();
      context.view.renderScope();
    },
    openPanel: (name: string) => context.view.showView(name),
    openServer: () => {}, serverReader: { state: {} },
    // A Leader's agents (ADR-0050): the view closes whenever another opens.
    agentsView: { close() {}, open() {}, render() {}, node: null }, openAgents: () => {}, AGENTS_HASH: /^#agents=(.+)$/,
    openTask: (node: string, session_id: string) => {
      context.view.state.task = { node, session_id };
      context.view.showView('task');
    },
    api: async () => { throw new Error('unexpected API request'); },
  };
  const view = runInNewContext(`
    ${declarations.map((declaration) => `const ${declaration.getText(source)};`).join('\n')}
    ${handlers.map((statement) => statement.getText(source)).join('\n')}
    ${waitingOpen.getText(source)}
    ({ ${[...bindings, ...functions].join(', ')} });
  `, context);
  context.view = view;
  context.workspaceTabs = createWorkspaceTabs({
    root: $('workspace-tabs'), icon: context.icon, t: logic.t, navigate: view.navigateWorkspaceTab, storage: () => context.localStorage,
  });
  view.state.me = { id: 'one', role: 'user' };
  context.workspaceTabs.setUser(view.state.me.id);
  view.state.nodes = [{ name: 'node-2', online: true }, { name: 'node-10', online: true }, { name: 'offline', online: false }];
  view.state.overview = overview(member('node-2', 'id-one', '/a/demo'), member('node-2', 'id-two', '/b/demo'), member('node-10', 'id-one'));
  $('app').hidden = false;
  view.showView('overview');
  browserHistory.state = view.overviewState();
  return { view, context, document, $, location, addresses, timers };
}

describe('files over the page they were opened from', () => {
  it('takes every file back in one step to the task under them, which stays as it was', () => {
    const { view, context, $, location } = page();
    const gone: number[] = [];
    context.history.go = (delta: number) => { gone.push(delta); };
    let opened = 0;
    const openTask = context.openTask;
    context.openTask = (...args: [string, string]) => { opened++; openTask(...args); };
    location.hash = '#task=node-2/s_1';
    context.openTask('node-2', 's_1');
    context.history.replaceState(view.overviewState(), '');
    $('task-files').focus();
    view.openFiles();
    assert.equal($('files').hidden, false);
    assert.equal($('task').hidden, false);
    context.history.pushState(view.fileEntryState(), '', '#files=node-2&path=%2Fwork%2Fa.md');
    context.history.pushState(view.fileEntryState(), '', '#files=node-2&path=%2Fwork%2Fb.md');
    view.leaveFiles();
    assert.deepEqual(gone, [-2]);
    // The browser is back on the task's own entry.
    location.hash = '#task=node-2/s_1';
    context.history.replaceState(view.overviewState(), '');
    view.followHash();
    assert.equal($('files').hidden, true);
    assert.equal($('task').hidden, false);
    assert.equal(opened, 1);
    assert.ok(context.document.activeElement === $('task-files'));
  });

  it('closes a file opened from its address onto the list, and any other page closes it too', () => {
    const { view, context, $, location } = page();
    const gone: number[] = [];
    context.history.go = (delta: number) => { gone.push(delta); };
    view.state.fileViewer = { matches: () => false, open: () => view.openFiles(), close() {}, label: () => 'a.md' };
    location.hash = '#files=node-2&path=%2Fwork%2Fa.md';
    view.followHash();
    assert.equal($('files').hidden, false);
    context.history.pushState(view.fileEntryState(), '', '#files=node-2&path=%2Fwork%2Fb.md');
    view.leaveFiles();
    assert.deepEqual(gone, []);
    assert.equal($('files').hidden, true);
    assert.equal($('overview').hidden, false);
    assert.equal(location.hash.startsWith('#files='), false);
    view.openFiles();
    view.showView('settings');
    assert.equal($('files').hidden, true);
  });
});

describe('project navigation', () => {
  it('opens all Nodes from the global waiting count when the selected project has no requests', () => {
    const { view, $, document } = page();
    view.state.sessions = [{
      node: 'node-2', session_id: 's-plan', state: 'settled', parked_on: [],
      plan_confirmation: {
        plan_id: 'plan-12345678', state: 'pending', requested_at: 1, preview: '# Plan',
        capabilities: { execute: true, feedback: true },
      },
    }];
    view.openProject('node-10', 'id-one');
    assert.equal($('waiting-count').textContent, '');
    assert.equal($('waiting-global-count').textContent, '1');
    assert.equal(document.title, '(1) Boss Agent');
    $('waiting-open').click();
    assert.equal(view.state.selected, null);
    assert.equal(view.state.project, null);
    assert.equal($('waiting-count').textContent, '1');
    assert.ok(document.activeElement === $('waiting-title'));
  });

  it('keeps Node order, separates expansion from selection and distinguishes duplicate folder names', () => {
    const { view, document, $ } = page();
    view.renderNodes();
    assert.deepEqual([...document.querySelectorAll('#nodes button[data-node]')].map((button) => button.getAttribute('data-node')), ['', 'node-10', 'node-2', 'offline']);
    const toggle = document.querySelector('[data-navigation-key="expand:node-2"]') as any;
    assert.equal($('node-projects-node-2').hidden, true);
    toggle.click();
    assert.equal($('node-projects-node-2').hidden, false);
    assert.equal(view.state.selected, null);
    assert.match($('node-projects-node-2').textContent, /\/a\/demo/);
    assert.match($('node-projects-node-2').textContent, /\/b\/demo/);
    view.renderNodes();
    assert.equal($('node-projects-node-2').hidden, false);
    const project = document.querySelector('[data-project-node="node-2"][data-project="id-two"]') as any;
    project.click();
    assert.equal(view.state.selected, 'node-2');
    assert.equal(view.state.project, 'id-two');
    assert.equal(document.querySelectorAll('#nodes [aria-current="page"]').length, 1);
    assert.equal($('overview-title').textContent, 'node-2 / demo');
  });

  it('preserves project addresses on startup, reload and task return, and clears them for a Node', () => {
    const { view, context, location, document } = page();
    const allNodes = context.history.state;
    location.hash = logic.projectHash('node-2', 'id-one');
    view.renderNodes();
    assert.equal(location.hash, '#project=node-2/id-one');
    view.followHash();
    assert.equal(view.state.project, 'id-one');
    view.showView('task');
    location.hash = '#task=node-2/s1';
    view.showOverview();
    assert.equal(location.hash, '#project=node-2/id-one');
    assert.deepEqual(context.historySchedules, [0], 'back on the list, its finished tasks are asked for again');
    (document.querySelector('button[data-node="node-10"]') as any).click();
    assert.deepEqual(context.historySchedules, [0], 'a scope change on the list asks once, by itself');
    assert.equal(location.hash, '#leader=node-10');
    assert.equal(view.state.project, null);
    assert.equal(view.state.repository, null);
    location.hash = '#project=node-2/id-two';
    view.followHash();
    assert.equal(view.state.selected, 'node-2');
    assert.equal(view.state.project, 'id-two');
    location.hash = '';
    context.history.state = allNodes;
    view.followHash();
    assert.equal(view.state.project, null);
    assert.equal(view.state.selected, null, 'Back restores the all-Nodes scope that preceded project selection');
    assert.equal(context.historyReads.at(-1), null, 'restoring a different Node scope also reloads its history');
  });

  it('keeps focus and expansion while Nodes reorder and never filters global request counts', () => {
    const { view, document, $ } = page();
    view.selectNode('node-2');
    view.state.project = 'id-one';
    view.state.approvals = [{ node: 'node-10', expires_at: null, stale: false }];
    view.renderNodes();
    const button: any = document.querySelector('button[data-project-node="node-2"][data-project="id-one"]');
    button.focus();
    view.state.nodes[0].online = false;
    view.renderNodes();
    assert.equal((document.activeElement as any).dataset.project, 'id-one');
    assert.equal($('node-projects-node-2').hidden, false);
    assert.equal($('waiting-global-count').textContent, '1');
  });

  it('lists a folded Leader\'s Interns under their Projects, and keeps the open one until another page opens', () => {
    const { view, document, $ } = page();
    const working = {
      node: 'node-2', session_id: 's_1', title: 'Fix the login', project: 'id-one', cwd: '/a/demo', origin: 'daemon', state: 'working',
      runtime_state: 'working', parked_on: [], waiting_on: [], unread_result: null, created_at: 1, last_activity_at: 1,
    };
    view.state.sessions = [working];
    view.renderNodes();
    const projectItem = (id: string) => (document.querySelector(`[data-project-node="node-2"][data-project="${id}"]`) as any).parentElement;
    const row = () => document.querySelector('button[data-intern-node="node-2"][data-intern="s_1"]') as any;
    assert.equal((document.querySelector('[data-navigation-key="expand:node-2"]') as any).getAttribute('aria-expanded'), 'false');
    assert.equal($('node-projects-node-2').hidden, false);
    assert.equal(projectItem('id-one').hidden, false);
    assert.equal(projectItem('id-two').hidden, true);
    assert.ok(projectItem('id-one').contains(row()));
    row().click();
    view.renderNodes();
    assert.equal(row().getAttribute('aria-current'), 'page');
    // Finished and read while open, it stays where it was; another page takes it away.
    view.state.sessions = [{ ...working, state: 'settled', runtime_state: 'settled' }];
    view.renderNodes();
    assert.ok(row());
    view.showOverview();
    assert.ok(!row());
    assert.equal($('node-projects-node-2').hidden, true);
  });

  // A phone's menu has no Interns under its Projects: without this, a Leader's count says only that something waits there.
  it('counts what waits in each Project of a phone\'s menu, folded or not, and marks the open one', () => {
    const { view, context, document, $ } = page();
    view.state.phone = { on: true, counts() {}, bars() {} };
    context.narrow = true;
    view.setNavigationOpen(false);
    const reported = (session_id: string, project: string, cwd: string) => ({
      node: 'node-2', session_id, project, cwd, state: 'parked', runtime_state: 'settled', parked_on: [], unread_result: `r_${session_id}`, last_turn: { at: 1 },
    });
    // An Intern may run in a folder that is no Project, whose path is then its Project's id.
    view.state.sessions = [reported('s_1', 'id-two', '/b/demo'), reported('s_2', '/srv/scratch', '/srv/scratch')];
    view.state.approvals = [{ node: 'node-2', session_id: 's_1', approval_id: 'a_1', project: 'id-two', kind: 'approval', requested_at: 1, expires_at: null, stale: false }];
    view.renderNodes();
    const rows = () => [...$('node-projects-node-2').children].filter((item: any) => !item.hidden)
      .map((item: any) => [item.querySelector('button').title, item.querySelector('.count')?.textContent]);
    assert.deepEqual(rows(), [['/b/demo', '2'], ['/srv/scratch', '1']]);
    (document.querySelector('[data-project-node="node-2"][data-project="id-two"]') as any).click();
    assert.deepEqual(rows(), [['/a/demo', undefined], ['/b/demo', '2'], ['/srv/scratch', '1']]);
    assert.equal((document.querySelector('#nodes [aria-current="page"]') as any).dataset.project, 'id-two');
    (document.querySelector('[data-navigation-key="folder:node-2/%2Fsrv%2Fscratch"]') as any).click();
    assert.deepEqual([view.state.selected, view.state.project], ['node-2', null]);
  });

  it('retains offline or failed project selections but falls back after confirmed removal', async () => {
    const { view, context, location, $ } = page();
    view.openProject('node-2', 'id-one');
    context.api = async () => ({ status: 503, body: {} });
    await view.loadOverview();
    assert.equal(view.state.project, 'id-one');
    assert.match($('node-projects-node-2').textContent, /Last reported/);
    context.api = async () => ({ status: 200, body: { ...overview(), errors: [{ node: 'node-2', error: 'offline' }] } });
    await view.loadOverview();
    assert.equal(view.state.project, 'id-one');
    context.api = async () => ({ status: 200, body: overview(member('node-2', 'id-two')) });
    await view.loadOverview();
    assert.equal(view.state.project, null);
    assert.equal(view.state.selected, 'node-2');
    assert.equal(location.hash, '#leader=node-2');
    view.openProject('missing-node', 'missing-project');
    assert.equal(view.state.selected, null);
    assert.equal(view.state.project, null);
  });

  it('ignores an older project overview after an add or a newer refresh', async () => {
    const { view, context } = page();
    const answers: Array<(reply: any) => void> = [];
    context.api = () => new Promise((done) => answers.push(done));
    const old = view.loadOverview();
    const fresh = view.loadOverview(true);
    answers[1]!({ status: 200, body: overview(member('node-2', 'new')) });
    await fresh;
    answers[0]!({ status: 200, body: overview(member('node-2', 'old')) });
    await old;
    assert.equal(logic.projectsOnNode(view.state.overview, 'node-2')[0].name, 'new');
    assert.equal(view.state.overviewLoading, false);
  });

  it('recovers the selected project in the creation form when its offline Node reconnects', async () => {
    const { view, context } = page();
    view.openProject('node-2', 'id-one');
    context.newProjects.state = { node: 'node-2', error: { status: 503 }, loading: false };
    const preferred: string[] = [];
    context.loadNewTaskNode = (project: string) => { preferred.push(project); };
    context.api = async () => ({ status: 200, body: overview(member('node-2', 'id-one')) });
    view.state.nodes[0].online = false;
    await view.loadOverview();
    assert.deepEqual(preferred, []);
    view.state.nodes[0].online = true;
    await view.loadOverview();
    assert.deepEqual(preferred, ['id-one']);
    context.newProjects.state.node = 'node-10';
    await view.loadOverview();
    assert.deepEqual(preferred, ['id-one'], 'a later explicit choice on another Node stays intact');
  });

  it('matches exact Node and project ids for Sessions and Activity, including historical metadata', () => {
    const { view } = page();
    const sessions = [
      { node: 'node-2', session_id: 'one', project: 'id-one', repository: 'same' },
      { node: 'node-2', session_id: 'two', project: 'id-two', repository: 'same' },
      { node: 'node-10', session_id: 'three', project: 'id-one', repository: 'same' },
    ];
    view.selectNode('node-2');
    view.state.project = 'id-one';
    assert.deepEqual(sessions.filter(view.visibleSession).map((session) => session.session_id), ['one']);
    view.rememberSessionProjects(sessions);
    assert.equal(view.visibleActivity({ node: 'node-2', session: 'one' }), true);
    assert.equal(view.visibleActivity({ node: 'node-2', session: 'two' }), false);
    assert.equal(view.visibleActivity({ node: 'node-2', session: 'unknown' }), false);
    assert.equal(view.visibleActivity({ node: 'node-2', session: null }), true);
    assert.equal(view.visibleActivity({ node: 'node-10', session: 'three' }), false);
    view.selectNode(null);
    view.state.repository = 'same';
    assert.equal(sessions.filter(view.visibleSession).length, 3);
  });

  it('round-trips encoded project ids and safely rejects malformed addresses', () => {
    const hash = logic.projectHash('node-2', '项目 / %');
    assert.deepEqual(logic.readProjectRoute(hash), { node: 'node-2', project: '项目 / %' });
    assert.equal(logic.readProjectRoute('#project=node-2/%xy'), null);
    assert.equal(logic.readProjectRoute('#project=node-2/one/two'), null);
  });
});

describe('workspace tab destinations', () => {
  it('opens tabs for Interns only, shows their list after the last closes and leaves management in place', () => {
    const { view, location, $ } = page();
    const strip = $('workspace-tabs');
    const names = () => [...strip.querySelectorAll('.workspace-tab-open')].map((button: any) => button.textContent);
    location.hash = '#leader=node-10';
    view.followHash();
    view.openProject('node-2', 'id-one');
    assert.deepEqual(names(), []);
    location.hash = '#task=node-2/session';
    view.followHash();
    assert.deepEqual(names(), ['session']);
    strip.querySelector('.is-active .workspace-tab-close').click();
    assert.equal(strip.hidden, true);
    assert.equal($('overview').hidden, false);
    assert.equal(location.hash, '#project=node-2/id-one');
    location.hash = '#task=node-2/session';
    view.followHash();
    location.hash = '#settings';
    view.followHash();
    strip.querySelector('.workspace-tab-close').click();
    assert.ok(!$('settings').hidden);
    assert.equal(location.hash, '#settings');
  });

  it('closes an archived Intern\'s tab without leaving the page, and keeps one a replay archives and restores', () => {
    const { view, location, $, timers } = page(['noteArchiveForTabs']);
    const strip = $('workspace-tabs');
    const names = () => [...strip.querySelectorAll('.workspace-tab-open')].map((button: any) => button.textContent);
    const open = (id: string) => { location.hash = `#task=node-2/${id}`; view.followHash(); };
    const settle = () => timers.get(view.state.tabArchivesTimer)!();
    open('s_1');
    open('s_2');
    view.noteArchiveForTabs('node-2', 's_1', true);
    settle();
    assert.deepEqual(names(), ['s_2']);
    // A connecting page is replayed both markers of an Intern reopened since.
    open('s_1');
    view.noteArchiveForTabs('node-2', 's_1', true);
    view.noteArchiveForTabs('node-2', 's_1', false);
    settle();
    assert.deepEqual(names(), ['s_2', 's_1']);
    view.state.task.session = { node: 'node-2', session_id: 's_1', state: 'settled', archived_at: 2 };
    view.syncWorkspaceTab('task');
    assert.deepEqual(names(), ['s_2']);
    assert.equal($('task').hidden, false);
    assert.equal(location.hash, '#task=node-2/s_1');
    assert.ok(!strip.querySelector('[aria-current]'));
  });
});

describe('focused views and phone navigation', () => {
  it('removes work panels and their keyboard shortcuts from every management view', () => {
    const { view, $, document } = page();
    for (const name of ['manage', 'projects', 'account', 'channels', 'notifications', 'server', 'system', 'help']) {
      view.showView(name);
      assert.equal($('waiting').hidden, true);
      assert.equal($('activity').hidden, true);
      assert.equal($('app').classList.contains('focused-view'), true);
      view.onKey({ target: document.body, key: 'j', preventDefault: () => assert.fail('hidden cards cannot receive keyboard navigation') });
    }
    view.showView('overview');
    assert.equal($('waiting').hidden, false);
    assert.equal($('activity').hidden, false);
    assert.equal($('app').classList.contains('focused-view'), false);
    // A task keeps its own requests above its box, and its facts where Activity stood.
    view.showView('task');
    assert.equal($('waiting').hidden, true);
    assert.equal($('activity').hidden, true);
    assert.equal($('app').classList.contains('focused-view'), false);
  });

  it('traps focus, closes on Escape or selection and restores the desktop navigation', () => {
    const { view, context, $, document } = page();
    context.narrow = true;
    view.renderNodes();
    view.setNavigationOpen(false);
    assert.equal($('navigation').hidden, true);
    view.setNavigationOpen(true);
    assert.ok(document.activeElement === $('navigation-close'));
    assert.equal($('main-content').inert, true);
    let prevented = false;
    view.onNavigationKey({ key: 'Tab', shiftKey: true, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.ok(document.activeElement === $('help-open'));
    view.onNavigationKey({ key: 'Escape', preventDefault() {} });
    assert.equal($('navigation').hidden, true);
    assert.equal($('main-content').inert, false);
    assert.ok(document.activeElement === $('navigation-open'));
    view.setNavigationOpen(true);
    view.openProject('node-2', 'id-one');
    assert.equal(view.state.navigationOpen, false);
    assert.equal($('navigation-backdrop').hidden, true);
    context.narrow = false;
    view.setNavigationOpen(false);
    assert.equal($('navigation').hidden, false);
    assert.equal($('navigation').hasAttribute('aria-modal'), false);
  });

  it('keeps a folded desktop workspace reachable after using the phone drawer', () => {
    const { view, context, $, document } = page();
    const sidebar = $('navigation');
    $('app').classList.add('workspace-folded');
    view.setNavigationOpen(false);
    assert.equal(sidebar.inert, true);

    context.narrow = true;
    view.setNavigationOpen(true);
    assert.equal(sidebar.hidden, false);
    assert.equal(sidebar.inert, false);
    assert.equal($('main-content').inert, true);
    assert.ok(document.activeElement === $('navigation-close'));

    context.narrow = false;
    view.setNavigationOpen(false);
    assert.equal(sidebar.inert, true);
    assert.equal($('main-content').inert, false);
    assert.ok(document.activeElement === $('workspace-toggle'));
  });
});

describe('Shell navigation', () => {
  const shellId = 'a'.repeat(32);
  function shells() {
    const r = page(['shellEntries', 'openShell', 'renderCrumbs']);
    const shown: string[] = [];
    const fake: any = {
      list: (node: string) => node === 'node-2'
        ? { status: 'ready', shells: [{ shell_id: shellId, cwd: '/home/ann/boss-agent', command: 'vim', created_at: 1, activity_at: null, attached: 1 }] }
        : node === 'node-10' ? { status: 'host_stopped', shells: [] } : null,
      show(node: string, id: string) { shown.push(`${node}/${id}`); fake.current = { node, shellId: id }; },
      visible() {}, refresh: async () => {}, current: null,
    };
    r.view.state.shellViews = fake;
    r.context.loadShellViews = async () => fake;
    r.context.newShell = async () => {};
    r.view.state.nodes = [{ name: 'node-2', online: true, shell_supported: true }, { name: 'node-10', online: true, shell_supported: true }, { name: 'offline', online: false }];
    r.view.state.expandedNodes.set('node-2', true);
    r.view.state.expandedNodes.set('node-10', true);
    return { ...r, shown, fake };
  }

  it('opens a Shell from its address and gives it the whole work column', async () => {
    const { view, $, location, shown, document } = shells();
    location.hash = `#shell=node-2/${shellId}`;
    view.followHash();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(shown, [`node-2/${shellId}`]);
    assert.equal($('shell').hidden, false);
    assert.equal($('overview').hidden, true);
    assert.equal($('waiting').hidden, true);
    assert.equal($('activity').hidden, true);
    assert.ok($('app').classList.contains('focused-view'));
    view.renderNavigation();
    assert.equal(document.querySelector(`[data-navigation-key="shell:node-2/${shellId}"]`).getAttribute('aria-current'), 'page');
    $('shell-node').textContent = 'node-2';
    $('shell-title').textContent = 'boss-agent · vim';
    view.renderCrumbs();
    assert.deepEqual([...$('crumbs').querySelectorAll('li')].map((item: any) => item.textContent.trim()), ['Workspace', 'node-2', 'boss-agent · vim']);
    // The same address again opens nothing twice.
    view.followHash();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(shown.length, 1);
  });
});
