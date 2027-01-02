import { webcrypto } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { english } from '@boss/i18n';
import { parseHTML } from 'linkedom';
import ts from 'typescript';

const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);
const boxes: any = await import(new URL('../web/boxes.js', import.meta.url).href);
const choices: any = await import(new URL('../web/choices.js', import.meta.url).href);
const agents: any = await import(new URL('../web/agents.js', import.meta.url).href);
const { createAttachmentTray } = await import(new URL('../web/attachments.js', import.meta.url).href);
logic.setTranslator(english);
const source = ts.createSourceFile('app.js', readFileSync(new URL('../web/app.js', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const project = (name: string, cwd: string) => ({ name, cwd, agent: 'codex', description: null });
const info = (node: string, projects: any[], canAdd = true) => ({ status: 200, body: {
  node, projects, agents: ['claude', 'codex'],
  modes: { codex: ['auto'], claude: ['acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'] },
  mode_defaults: { claude: 'auto' }, project_add: canAdd, session_options: true,
} });

describe('web project selection state', () => {
  it('clears the old Node immediately and ignores delayed A → B → A responses', async () => {
    const replies: Array<(result: any) => void> = [];
    const reader = logic.createProjectReader(() => new Promise((done) => replies.push(done)));
    const a = reader.open('a');
    const b = reader.open('b');
    const latest = reader.open('a');
    assert.equal(reader.state.selected, null);
    assert.equal(reader.state.loading, true);
    replies[2]!(info('a', [project('current', '/work/current')]));
    await latest;
    replies[0]!(info('a', [project('old', '/work/old')]));
    replies[1]!(info('b', [project('wrong', '/work/wrong')]));
    await Promise.all([a, b]);
    assert.equal(reader.state.selected.name, 'current');
    assert.equal(reader.state.node, 'a');
    const next = reader.open('b');
    assert.equal(reader.state.selected, null);
    assert.equal(reader.state.projects.length, 0);
    replies[3]!({ status: 503, body: { error: { code: 'node_offline' } } });
    await next;
    assert.equal(reader.state.selected, null);
    assert.equal(reader.state.error.status, 503);
  });

  it('auto-selects a single project, requires a choice among several, and preserves an explicit choice on refresh', async () => {
    let answer = info('a', [project('one', '/one')]);
    const reader = logic.createProjectReader(async () => answer);
    await reader.open('a');
    assert.equal(reader.state.selected.name, 'one');
    answer = info('b', [project('one', '/one'), project('two', '/two')]);
    await reader.open('b');
    assert.equal(reader.state.selected, null);
    reader.choose('two');
    await reader.open('b');
    assert.equal(reader.state.selected.name, 'two');
    answer = info('b', []);
    await reader.open('b');
    assert.equal(reader.state.selected, null);
    assert.equal(reader.state.projects.length, 0);
  });
});

/** Exercise the real forms and handlers, using only fake API responses. */
function page(realOverview = false, realAgents = false) {
  const { document, Event } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  let focused: any = null;
  Object.defineProperty(document, 'activeElement', { get: () => focused });
  const focusable = (element: any) => { element.focus = () => { focused = element; }; return element; };
  for (const element of document.querySelectorAll('*')) focusable(element);
  const create = document.createElement.bind(document);
  document.createElement = ((name: string) => focusable(create(name))) as typeof document.createElement;
  // linkedom exposes a getter only; model the browser's select.value setter.
  for (const select of document.querySelectorAll('select')) Object.defineProperty(select, 'value', {
    get() { return select.querySelector('option[selected]')?.getAttribute('value') ?? ''; },
    set(value) { for (const option of select.querySelectorAll('option')) option.toggleAttribute('selected', option.getAttribute('value') === value); },
  });
  const $ = (id: string): any => document.getElementById(id);
  // linkedom's tables have no tBodies.
  Object.defineProperty($('projects-table'), 'tBodies', { get: () => $('projects-table').querySelectorAll('tbody') });
  const storage = new Map();
  const requests: any[] = [];
  const names = [
    'newSubmissionId', 'el', 'clear', 'setResult', 'leaderOptions', 'renderNewTaskNodes', 'loadNewTaskNode', 'newTaskSelection', 'renderNewProjects', 'updateNewTaskStart',
    'newAttachmentsAvailable', 'addNewAttachments', 'renderNewAttachments',
    'openAddProject', 'renderProjectNodes', 'loadProjectNode', 'renderProjectDirectories', 'projectFolder', 'renderProjectSave', 'cancelAddProject', 'saveProject',
    'renderDirectoryCreate', 'openDirectoryCreate', 'cancelDirectoryCreate', 'resetDirectoryCreate', 'directoryNameKey', 'createProjectDirectory',
    'renderAgents', 'newTaskAgent', 'renderModes', 'renderPermissionModes', 'syncNewOptions', 'saveNewOptions', 'chooseNewModel', 'renderNewOptions',
    'renderNewModels', 'renderNewModelHint', 'renderNewEfforts', 'renderModeHint', 'startTask', 'newDraftKey', 'newPromptChanged', 'clearNewPrompt',
    'renderProjects', 'onPhone', 'projectTableRow', 'projectWay', 'projectOpener', 'showRepository', 'removeProjectReason', 'removeProjectButton', 'projectKey', 'canRemoveProject',
    'askRemoveProject', 'settleProject', 'removeProject', 'projectRemovalText',
    'knowledgeKey', 'knowledgeState', 'knowledgeToggle', 'knowledgeRow', 'askInitialize', 'initializeKnowledge', 'editKnowledge', 'saveKnowledge',
    'confirmation', 'showQuestion', 'inQuestion', 'chips', 'moreButton', 'actionsRow', 'actionsOpen', 'rowControl', 'columnCount', 'inPlace',
    'selectNode', 'overviewState', 'overviewHash', 'overviewAddress', ...(realOverview ? ['loadOverview'] : []),
    ...(realAgents ? ['loadAgentStates'] : []),
  ];
  const functions = source.statements.filter((statement) => ts.isFunctionDeclaration(statement) && names.includes(statement.name!.text));
  assert.equal(functions.length, names.length);
  const bindings = source.statements.filter((statement) => ts.isExpressionStatement(statement)
    && /^\$\('new-(work-mode|model|model-id|agent|effort)'\)\.addEventListener/.test(statement.getText(source)));
  assert.equal(bindings.length, 7);
  const variables = ['OPTIONS_KEY', 'DRAFT_KEY', 'state', 'newProjects', 'addProjectInfo', 'directories', 'agentOptions', 'newOptionsKeys', 'newOptionsDraft', 'newModelChosen', 'newModelOther', 'newAgentFolder', 'projectNodeRequest', 'renderedProjectListing', 'directoryCreateRequest', 'knowledgePath', 'hasProfile', 'timeOf'];
  const declarations = source.statements.flatMap((statement) => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
    .filter((declaration) => variables.includes(declaration.name.getText(source)));
  assert.equal(declarations.length, variables.length);
  const drafts = new Map();
  const context: any = {
    crypto: webcrypto,
    ...logic, ...boxes, ...choices, document, $, enc: encodeURIComponent,
    localStorage: { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
    sessionStorage: { getItem: (key: string) => drafts.get(key) ?? null, setItem: (key: string, value: string) => drafts.set(key, value), removeItem: (key: string) => drafts.delete(key) },
    location: { hash: '#projects', pathname: '/', search: '' },
    history: { replaceState: (state: unknown, _title: string, address?: string) => {
      context.historyState = state;
      if (address !== undefined) context.location.hash = address.startsWith('#') ? address : '';
    } },
    announce: (message: string) => { context.announcement = message; },
    setTimeout: (callback: () => void) => { context.timers.push(callback); return context.timers.length; },
    timers: [],
    renderNodes: () => { context.sidebar = logic.projectsOnNode(context.view.state.overview, 'alpha'); },
    renderScope() {}, renderApprovals() {}, renderSessions() {}, scheduleFeed() {}, renderAll() {}, scheduleProjectLayout() {},
    mainPlace: { away() {}, back() {} }, reveal() {},
    icon: () => document.createElement('span'),
    openProject: (...args: any[]) => { context.openedProject = args; },
    nodeOnline: (node: string) => context.view.state.nodes.some((entry: any) => entry.name === node && entry.online),
    openPanel: () => { $('projects').hidden = false; $('overview').hidden = true; },
    showOverview: () => { $('projects').hidden = true; $('overview').hidden = false; },
    loadOverview: async () => {},
    openTask: (...args: any[]) => { context.openedTask = args; },
    api: (...args: any[]) => {
      requests.push(args);
      if (args[1].includes('/agent-options')) return Promise.resolve(context.optionsReply ?? { status: 200, body: { options: {
        models: [], work_modes: ['plan'], reasoning_efforts: ['high'], default_model: 'custom-model', default_reasoning_effort: 'high',
      }, error: false } });
      return context.answer(...args);
    },
    answer: () => assert.fail('unexpected API request'),
    // What each Leader says of its agents (ADR-0050): unknown here, so every agent is offered.
    agentStates: new Map(), loadAgentStates: async () => {}, agentUnusable: () => null, agentUsable: () => true, agentOffered: () => true,
    ...(realAgents ? agents : {}),
  };
  const view = runInNewContext(`
    ${functions.map((statement) => statement.getText(source)).join('\n')}
    ${declarations.map((declaration) => `let ${declaration.getText(source)};`).join('\n')}
    ${bindings.map((statement) => statement.getText(source)).join('\n')}
    ({ ${[...names, ...variables].join(', ')} });
  `, context);
  context.view = view;
  view.state.me = { id: 'user-1' };
  view.state.nodes = [{ name: 'alpha', online: true }, { name: 'beta', online: true }];
  $('projects').hidden = true;
  return { view, context, $, document, requests, storage, drafts, Event };
}

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

describe('web project forms', () => {
  it('shows managed Claude as Auto and selects Edit automatically for a known unsupported model', async () => {
    const { view, context, $, document, requests } = page();
    context.optionsReply = { status: 200, body: { options: {
      models: [
        { id: 'deep', label: 'Deep', reasoning_efforts: [], default_reasoning_effort: null, supports_auto_mode: true },
        { id: 'quick', label: 'Quick', reasoning_efforts: [], default_reasoning_effort: null, supports_auto_mode: false },
      ],
      work_modes: [], reasoning_efforts: [], default_model: 'deep', default_reasoning_effort: null,
    }, error: false } };
    context.answer = async (method: string) => method === 'POST'
      ? { status: 201, body: { session_id: 's_new' } }
      : info('alpha', [{ ...project('work', '/work'), agent: 'claude' }]);
    view.renderNewTaskNodes();
    $('new-node').value = 'alpha';
    await view.loadNewTaskNode();
    await flush();
    const labels = () => [...$('new-mode').options].map((option: any) => option.textContent);
    assert.equal($('new-mode').value, 'auto');
    assert.equal($('new-mode-hint').hidden, true, 'nothing to say while the model can run Auto');
    assert.ok(!labels().includes('Agent default'));
    assert.ok(!labels().includes('Manual'));
    $('new-model').value = 'quick';
    $('new-model').dispatchEvent(new document.defaultView.Event('change'));
    assert.equal($('new-mode').value, 'acceptEdits');
    assert.equal($('new-mode-hint').hidden, false);
    assert.equal($('new-mode-hint').textContent, english.t('web.newTask.autoUnsupported'));
    await view.startTask({ preventDefault() {} });
    assert.equal(requests.find((request) => request[0] === 'POST')[2].mode, 'acceptEdits');
  });

  it('offers, remembers and submits all Codex work modes when the Node lists only Plan', async () => {
    for (const mode of ['', 'default', 'plan']) {
      const { view, context, $, document, requests, storage } = page();
      const preference = `${view.OPTIONS_KEY}.${JSON.stringify(['user-1', 'alpha', 'codex'])}`;
      storage.set(preference, JSON.stringify({ work_mode: 'default' }));
      context.answer = async (method: string) => method === 'POST'
        ? { status: 201, body: { session_id: 's_new' } }
        : info('alpha', [project('work', '/work')]);
      view.renderNewTaskNodes();
      $('new-node').value = 'alpha';
      await view.loadNewTaskNode();
      await flush();
      const work = $('new-work-mode');
      assert.equal($('new-work-mode-field').hidden, false);
      assert.deepEqual([...work.options].map((option: any) => [option.value, option.textContent]), [
        ['', 'Agent default'], ['default', 'Default'], ['plan', 'Plan'],
      ]);
      assert.equal(work.value, 'default', 'discovery preserves an explicitly remembered Default');
      work.value = mode;
      work.dispatchEvent(new document.defaultView.Event('change'));
      await view.agentOptions.refresh();
      assert.equal(work.value, mode, 'refresh preserves both inherited and explicit choices');
      assert.equal(JSON.parse(storage.get(preference)).work_mode, mode);
      await view.startTask({ preventDefault() {} });
      const sent = requests.find((request) => request[0] === 'POST');
      assert.equal(sent[2].work_mode, mode || null);
      assert.equal(sent[2].mode, null, 'work mode does not override permissions');
      assert.equal(sent[2].prompt, null, 'empty creation spends no model tokens');
    }
  });

  for (const agent of ['codex', 'claude']) it(`keeps all ${agent} models available after saved choices and accepts custom IDs`, async () => {
    const form = page();
    const { view, context, $, document, storage, requests } = form;
    const ids = agent === 'claude' ? ['default', 'opus', 'sonnet', 'haiku'] : ['native-large', 'native-small', 'native-fast'];
    const models = ids.map((id, index) => ({
      id, label: `Label ${id}`, reasoning_efforts: index === 0 ? ['high'] : ['low'], default_reasoning_effort: null,
      ...(agent === 'claude' ? { resolved_model: `resolved-${id}` } : {}),
    }));
    const options = { models, work_modes: [], reasoning_efforts: ['low', 'high'], default_model: ids[0], default_reasoning_effort: null };
    context.optionsReply = { status: 200, body: { options, error: false } };
    context.answer = async (method: string) => method === 'POST'
      ? { status: 201, body: { session_id: 's_new' } }
      : info('alpha', [{ ...project('work', '/work'), agent }]);
    const key = `${view.OPTIONS_KEY}.${JSON.stringify(['user-1', 'alpha', agent, 'work'])}`;
    storage.set(key, JSON.stringify({ model: ids[0] }));
    storage.set(`${view.OPTIONS_KEY}.${JSON.stringify(['user-1', 'alpha', agent])}`, JSON.stringify({ reasoning_effort: 'high' }));
    view.renderNewTaskNodes();
    $('new-node').value = 'alpha';
    await view.loadNewTaskNode();
    await flush();
    const choose = (id: string, value: string, event = 'change') => {
      $(id).value = value;
      $(id).dispatchEvent(new document.defaultView.Event(event));
    };
    const menu = () => [...$('new-model').options].map((option: any) => option.value);
    const saved = () => JSON.parse(storage.get(key));
    assert.equal($('new-model').tagName, 'SELECT', 'a saved model must not filter browser suggestions');
    assert.deepEqual(menu(), ['', ...ids, logic.OTHER_MODEL]);
    assert.equal($('new-model').options[0].textContent, `Agent default (${ids[0]})`);
    assert.equal($('new-model').value, ids[0]);
    assert.equal($('new-effort').value, 'high');
    assert.equal($('new-model-id-field').hidden, true);
    assert.equal($('new-model').options[1].textContent,
      agent === 'claude' ? `Label ${ids[0]} · resolved-${ids[0]}` : `Label ${ids[0]}`);

    choose('new-model', ids[1]!);
    assert.deepEqual(menu(), ['', ...ids, logic.OTHER_MODEL]);
    assert.equal(saved().model, ids[1]);
    assert.equal($('new-effort').value, '', 'changing model clears an incompatible effort');
    assert.deepEqual([...$('new-effort').options].map((option: any) => option.value), ['', 'low']);
    await view.agentOptions.refresh();
    assert.equal($('new-model').value, ids[1]);
    assert.deepEqual(menu(), ['', ...ids, logic.OTHER_MODEL], 'refresh keeps the full menu');
    await view.startTask({ preventDefault() {} });
    assert.equal(requests.find((request) => request[0] === 'POST')[2].model, ids[1]);
    requests.length = 0;

    choose('new-model', logic.OTHER_MODEL);
    assert.equal($('new-model-id-field').hidden, false);
    assert.ok(document.activeElement === $('new-model-id'));
    assert.equal($('new-model-id').value, ids[1]);
    choose('new-model-id', ' gateway/custom ', 'input');
    choose('new-model-id', ' gateway/custom ');
    await view.agentOptions.refresh();
    assert.equal($('new-model').value, logic.OTHER_MODEL);
    assert.equal($('new-model-id-field').hidden, false, 'metadata refresh preserves custom entry');
    assert.match($('new-model-hint').textContent, /not in this Leader's catalog/);
    await view.startTask({ preventDefault() {} });
    assert.equal(requests.find((request) => request[0] === 'POST')[2].model, 'gateway/custom');
    requests.length = 0;

    // Switching away and back reopens the saved preference for this agent.
    choose('new-agent', agent === 'codex' ? 'claude' : 'codex');
    await flush();
    assert.equal($('new-model').value, '', 'another agent does not inherit this choice');
    choose('new-agent', agent);
    await flush();
    assert.deepEqual(menu(), ['', ...ids, 'gateway/custom', logic.OTHER_MODEL]);
    assert.equal($('new-model').value, 'gateway/custom');
    assert.equal($('new-model-id-field').hidden, true);
    assert.equal(saved().model, 'gateway/custom');

    context.optionsReply = { status: 503, body: {} };
    await view.agentOptions.refresh();
    assert.deepEqual(menu(), ['', 'gateway/custom', logic.OTHER_MODEL], 'a failed catalog retains custom access');
    assert.equal($('new-model').value, 'gateway/custom');
    choose('new-model', logic.OTHER_MODEL);
    choose('new-model-id', 'second/custom', 'input');
    await view.startTask({ preventDefault() {} });
    assert.equal(requests.find((request) => request[0] === 'POST')[2].model, 'second/custom');
    requests.length = 0;

    choose('new-model', '');
    assert.equal($('new-model-id-field').hidden, true);
    assert.equal(saved().model, '');
    await view.startTask({ preventDefault() {} });
    assert.equal(requests.find((request) => request[0] === 'POST')[2].model, null, 'Agent default sends no override');
  });

  it('starts from the Project’s model, else the Leader’s, else the one last chosen in that Project', async () => {
    const { view, context, $, document, requests } = page();
    context.answer = async (method: string) => method === 'POST'
      ? { status: 201, body: { session_id: 's_new' } }
      : info('alpha', [project('one', '/one'), project('two', '/two')]);
    view.renderNewTaskNodes();
    $('new-node').value = 'alpha';
    await view.loadNewTaskNode();
    /** Opens the form on a Project of a Leader that says who names the default model; an older one does not. */
    const open = async (name: string, source?: string) => {
      context.optionsReply = { status: 200, body: { error: false, options: {
        models: [
          { id: 'deep', label: 'Deep', reasoning_efforts: ['high'], default_reasoning_effort: null },
          { id: 'quick', label: 'Quick', reasoning_efforts: [], default_reasoning_effort: null },
        ],
        work_modes: [], reasoning_efforts: ['high'], default_model: 'deep', default_reasoning_effort: null,
        ...(source ? { default_model_source: source } : {}),
      } } };
      view.agentOptions.close();
      view.newProjects.choose(name);
      await flush();
      return [$('new-model').value, $('new-model').options[0].textContent];
    };
    const choose = (id: string, value: string) => {
      $(id).value = value;
      $(id).dispatchEvent(new document.defaultView.Event('change'));
    };
    const created = async () => {
      requests.length = 0;
      await view.startTask({ preventDefault() {} });
      return requests.find((request) => request[0] === 'POST')[2].model;
    };

    assert.deepEqual(await open('one', 'agent'), ['', 'Agent default (deep)']);
    choose('new-effort', 'high');
    choose('new-model', 'quick');
    assert.equal(await created(), 'quick');
    assert.equal($('new-model').value, 'quick', 'the last choice stands where nothing is configured');
    assert.equal((await open('two', 'agent'))[0], '', 'another Project does not inherit it');
    assert.equal($('new-effort').value, 'high', 'a model without efforts in one Project clears none in another');

    assert.deepEqual(await open('one', 'leader'), ['', 'Leader default (deep)']);
    assert.deepEqual(await open('one', 'project'), ['', 'Project default (deep)']);
    assert.equal(await created(), null, 'the Leader applies its configuration itself');
    choose('new-model', 'quick');
    await view.agentOptions.refresh();
    assert.equal(await created(), 'quick', 'a model chosen for this conversation stands');
    assert.equal($('new-model').value, '', 'the next conversation starts from the configured one again');
    await open('two', 'agent');
    assert.equal((await open('one'))[0], 'quick', 'a Leader that does not say keeps the last choice');
  });

  it('says that no agent can run on a Leader, and offers one once it is installed from Leader management', async () => {
    const { view, context, $ } = page(false, true);
    let installed: string[] = [];
    context.answer = async (_method: string, path: string) => path.endsWith('/agents')
      ? { status: 200, body: { state: { agents: ['claude', 'codex'].map((kind) => ({
        kind, source: installed.includes(kind) ? 'boss' : null, available: installed.includes(kind), error: null, enabled: true, below_minimum: false,
      })) } } }
      : info('alpha', [project('work', '/work')]);
    let now = 1_000_000;
    context.Date = { now: () => now };
    view.renderNewTaskNodes();
    $('new-node').value = 'alpha';
    await view.loadNewTaskNode();
    await flush();
    assert.equal($('new-no-agent').hidden, false);
    assert.equal($('new-no-agent-open').getAttribute('href'), '#agents=alpha');
    installed = ['claude'];
    now += 5_000;
    await view.loadAgentStates('alpha');
    assert.equal($('new-no-agent').hidden, true);
    assert.equal($('new-agent').value, 'claude', 'the Project names Codex, which is still missing');
  });

  it('binds creation to the sidebar project, preserves drafts and restores choices outside it', async () => {
    const { view, context, $, requests } = page();
    context.answer = async (method: string, path: string) => method === 'POST'
      ? { status: 201, body: { session_id: 's_new' } }
      : path.includes('/beta/')
      ? info('beta', [project('beta-id', '/beta/demo'), project('other', '/beta/other')])
      : info('alpha', [project('alpha-id', '/alpha/demo'), project('alpha-other', '/alpha/other')]);
    $('new-prompt').value = 'Keep my draft';
    view.state.selected = 'beta';
    view.state.project = 'beta-id';
    view.renderNewTaskNodes();
    assert.equal($('new-project-field').hidden, true);
    assert.equal($('new-project-path').hidden, true);
    assert.equal($('new-project').disabled, true, 'the hidden required control does not participate in form validation');
    assert.equal($('new-start').disabled, true, 'the project must finish loading before creation');
    await flush();
    assert.equal($('new-node').value, 'beta');
    assert.equal($('new-project').value, 'beta-id');
    assert.equal($('new-project-path').hidden, true, 'the loaded path stays hidden in a project workspace');
    assert.equal($('new-prompt').value, 'Keep my draft');
    view.newProjects.choose('other');
    view.renderNewTaskNodes();
    await flush();
    assert.equal($('new-project').value, 'beta-id', 'a reader selection cannot change the workspace target');
    view.state.project = 'other';
    view.renderNewTaskNodes();
    await flush();
    assert.equal($('new-project').value, 'other', 'switching sidebar projects updates the target on the same Node');
    assert.equal($('new-prompt').value, 'Keep my draft');
    view.state.selected = 'alpha';
    view.state.project = 'alpha-id';
    view.renderNewTaskNodes();
    await flush();
    assert.equal($('new-node').value, 'alpha');
    assert.equal($('new-project').value, 'alpha-id');
    assert.equal($('new-prompt').value, 'Keep my draft');
    view.state.nodes[0].online = false;
    view.renderNewTaskNodes();
    assert.equal($('new-node').value, 'alpha', 'an offline scope never silently switches creation to another Node');
    assert.equal($('new-start').disabled, true);
    view.state.nodes[0].online = true;
    view.renderNewTaskNodes();
    assert.equal($('new-start').disabled, false);
    // The send key submits with no button: an empty prompt starts no intern (ADR-0040).
    $('new-prompt').value = ' \n ';
    await view.startTask({ preventDefault() {}, submitter: null });
    assert.equal(requests.some((request) => request[0] === 'POST'), false);
    $('new-prompt').value = 'Keep my draft';
    await view.startTask({ preventDefault() {} });
    const sent = requests.find((request) => request[0] === 'POST');
    assert.equal(sent[1], '/api/v1/nodes/alpha/sessions');
    assert.equal(sent[2].project, 'alpha-id');
    assert.equal(sent[2].prompt, 'Keep my draft');

    $('new-prompt').value = 'Another draft';
    view.state.project = null;
    view.renderNewTaskNodes();
    await flush();
    assert.equal($('new-node-field').hidden, true);
    assert.equal($('new-project-field').hidden, false, 'the Node workspace offers a project choice again');
    assert.equal($('new-project').disabled, false);
    assert.equal($('new-project-path').hidden, false);
    view.newProjects.choose('alpha-other');
    view.renderNewTaskNodes();
    await flush();
    assert.equal($('new-project').value, 'alpha-other', 'background renders preserve unscoped form choices');
    assert.equal($('new-project-path').textContent, '/alpha/other');
    view.state.selected = null;
    view.renderNewTaskNodes();
    assert.equal($('new-node-field').hidden, false);
    assert.equal($('new-project-field').hidden, false);
    assert.equal($('new-project-path').hidden, false);
    assert.equal($('new-prompt').value, 'Another draft');
  });

  it('blocks creation when the workspace project is missing instead of using the only remaining project', async () => {
    const { view, context, $, requests } = page();
    let projects = [project('other', '/beta/other')];
    context.answer = async (method: string) => method === 'POST'
      ? { status: 201, body: { session_id: 's_new' } }
      : info('beta', projects);
    view.state.selected = 'beta';
    view.state.project = 'beta-id';
    view.renderNewTaskNodes();
    await flush();
    assert.equal($('new-start').disabled, true);
    await view.startTask({ preventDefault() {} });
    assert.ok(!requests.some((request) => request[0] === 'POST'));

    projects = [project('beta-id', '/beta/demo'), ...projects];
    const loading = view.loadNewTaskNode();
    assert.equal($('new-start').disabled, true);
    await loading;
    await flush();
    assert.equal($('new-start').disabled, false);
    await view.startTask({ preventDefault() {} });
    const sent = requests.find((request) => request[0] === 'POST');
    assert.equal(sent[1], '/api/v1/nodes/beta/sessions');
    assert.equal(sent[2].project, 'beta-id');
    assert.equal(sent[2].prompt, null);
  });

  it('creates in a Node’s workspace on that Node without asking, and asks again across all Nodes', async () => {
    const { view, context, $, requests } = page(true);
    let betaReachable = true;
    context.answer = async (method: string, path: string) => {
      if (method === 'POST') return { status: 201, body: { session_id: 's_new' } };
      if (path === '/api/v1/projects') return { status: 200, body: overview() };
      if (path.includes('/beta/')) return betaReachable ? info('beta', [project('beta-id', '/beta/work')]) : { status: 503, body: { error: { code: 'node_offline' } } };
      return info('alpha', [project('alpha-id', '/alpha/work')]);
    };
    view.renderNewTaskNodes();
    assert.equal($('new-node-field').hidden, false, 'across all Nodes the form asks which Node');
    $('new-node').value = 'alpha';
    await view.loadNewTaskNode();
    await flush();
    $('new-prompt').value = 'A draft';
    view.state.selected = 'beta';
    view.renderNewTaskNodes();
    await flush();
    assert.equal($('new-node-field').hidden, true, 'a Node’s workspace does not offer other Nodes');
    assert.equal($('new-node').value, 'beta', 'the workspace’s Node replaces an earlier choice');
    assert.equal($('new-project').value, 'beta-id');
    assert.equal($('new-nowhere').hidden, true);
    assert.equal($('new-prompt').value, 'A draft');
    await view.startTask({ preventDefault() {} });
    assert.equal(requests.find((request) => request[0] === 'POST')[1], '/api/v1/nodes/beta/sessions');
    requests.length = 0;

    view.state.nodes[1].online = false;
    view.renderNewTaskNodes();
    assert.equal($('new-node-field').hidden, true);
    assert.equal($('new-node').value, 'beta', 'an offline workspace Node is never swapped for another');
    assert.equal($('new-start').disabled, true);
    assert.equal($('new-nowhere').hidden, false);
    assert.match($('new-nowhere').textContent, /beta is offline/);
    betaReachable = false;
    await view.loadNewTaskNode();
    assert.match($('new-project-result').textContent, /offline/);
    betaReachable = true;
    view.state.nodes[1].online = true;
    await view.loadOverview();
    await flush();
    assert.equal($('new-project').value, 'beta-id', 'reconnecting reloads the workspace Node’s projects');
    assert.equal($('new-nowhere').hidden, true);
    assert.equal($('new-start').disabled, false);

    view.state.selected = null;
    view.renderNewTaskNodes();
    assert.equal($('new-node-field').hidden, false);
    assert.equal($('new-node').value, 'beta', 'leaving the workspace keeps its Node as the choice');
    assert.ok(!requests.some((request) => request[0] === 'POST'));
  });

  it('loads only the selected Node’s projects, displays folder names and creates using the project identifier', async () => {
    const { view, context, $, requests } = page();
    context.answer = async (method: string, path: string) => {
      if (method === 'POST') return { status: 201, body: { session_id: 's_new' } };
      return path.includes('/alpha/') ? info('alpha', [project('id-one', '/a/demo'), project('id-two', '/b/demo')])
        : info('beta', [project('beta-id', '/beta/work')]);
    };
    view.renderNewTaskNodes();
    assert.equal($('new-start').disabled, true);
    assert.equal(requests.length, 0);
    $('new-node').value = 'alpha';
    await view.loadNewTaskNode();
    assert.equal($('new-project').value, '');
    assert.match($('new-project').textContent, /demo · \/a\/demo/);
    assert.match($('new-project').textContent, /demo · \/b\/demo/);
    view.newProjects.choose('id-two');
    await flush();
    assert.equal($('new-project-path').textContent, '/b/demo');
    assert.equal($('new-agent').value, 'codex');
    assert.equal($('new-start').disabled, false);
    $('new-prompt').value = 'A draft';
    $('new-node').value = 'beta';
    const changing = view.loadNewTaskNode();
    assert.equal($('new-start').disabled, true);
    await changing;
    await flush();
    assert.equal($('new-project').value, 'beta-id');
    assert.equal($('new-prompt').value, 'A draft');
    await view.startTask({ preventDefault() {} });
    const sent = requests.find((request) => request[0] === 'POST');
    assert.equal(sent[1], '/api/v1/nodes/beta/sessions');
    assert.equal(sent[2].project, 'beta-id');
    assert.equal(sent[2].cwd, undefined);
    assert.equal(sent[2].prompt, 'A draft');
    assert.deepEqual(context.openedTask, ['beta', 's_new']);
  });

  it('adds once in Project management, updates the matching conversation draft and stays in management', async () => {
    const { view, context, $, requests } = page();
    const projects = [project('existing', '/work/existing')];
    let finish: (value: any) => void = () => assert.fail('no pending save');
    context.answer = (method: string, path: string) => {
      if (method === 'POST') return new Promise((done) => { finish = done; });
      if (path.includes('/directories')) return Promise.resolve({ status: 200, body: { node: 'alpha', path: '/work/new', parent: '/work', directories: [], truncated: false } });
      return Promise.resolve(info('alpha', projects));
    };
    $('new-node').append(view.el('option', { value: 'alpha' }, 'alpha'));
    $('new-node').value = 'alpha';
    await view.loadNewTaskNode();
    $('new-prompt').value = 'Keep this prompt';
    view.state.selected = 'alpha';
    view.openAddProject();
    await flush();
    assert.equal($('project-node').value, 'alpha');
    assert.equal($('project-save').disabled, false, 'the listed folder is the one to add');
    $('project-directory-path').value = '/a/path/being/typed';
    view.renderProjectDirectories();
    assert.equal($('project-directory-path').value, '/a/path/being/typed', 'background renders preserve a path being typed');
    assert.equal($('project-save').disabled, true, 'a typed path is added only once opened');
    await view.saveProject({ preventDefault() {} });
    assert.equal(requests.filter((request) => request[0] === 'POST').length, 0);
    $('project-directory-path').value = '/work/new';
    view.renderProjectSave();
    assert.equal($('project-save').disabled, false);
    const saving = view.saveProject({ preventDefault() {} });
    await view.saveProject({ preventDefault() {} });
    assert.equal(requests.filter((request) => request[0] === 'POST').length, 1);
    assert.equal($('project-save').disabled, true);
    const added = project('saved-id', '/work/new');
    projects.push(added);
    finish({ status: 201, body: { node: 'alpha', project: added } });
    await saving;
    assert.equal($('new-project').value, 'saved-id');
    assert.equal($('new-node').value, 'alpha');
    assert.equal($('new-prompt').value, 'Keep this prompt');
    assert.equal($('project-add-panel').hidden, false);
    assert.equal($('projects').hidden, false);
    assert.equal($('overview').hidden, true);
    view.cancelAddProject();
    assert.equal($('project-add-panel').hidden, true);
    assert.equal($('projects').hidden, false);
    assert.equal($('overview').hidden, true);
    assert.equal(view.directories.state.node, null);
    context.showOverview();
    assert.equal($('new-project').value, 'saved-id');
    assert.equal($('new-prompt').value, 'Keep this prompt');
    assert.equal($('overview').hidden, false);
  });

  it('explains empty lists, disables adding on older Nodes, and leaves a refused folder ready for retry', async () => {
    const { view, context, $, requests } = page();
    context.answer = async () => info('alpha', [], false);
    $('new-node').append(view.el('option', { value: 'alpha' }, 'alpha'));
    $('new-node').value = 'alpha';
    await view.loadNewTaskNode();
    assert.match($('new-project-result').textContent, /Add a project/);
    view.state.selected = 'alpha';
    view.openAddProject();
    await flush();
    assert.match($('project-directory-result').textContent, /Update Boss Agent/);
    assert.equal($('project-save').disabled, true);
    assert.ok(!requests.some((request) => request[1].includes('/directories')));
    context.answer = async (method: string, path: string) => method === 'POST'
      ? { status: 500, body: { error: { key: 'notice.projectSaveFailed', message: 'Failed' } } }
      : path.includes('/directories') ? { status: 200, body: { node: 'alpha', path: '/work/new', parent: '/work', directories: [], truncated: false } }
        : info('alpha', []);
    await view.loadProjectNode();
    await flush();
    await view.saveProject({ preventDefault() {} });
    assert.equal(view.directories.state.selected.path, '/work/new');
    assert.equal($('project-save').disabled, false);
    assert.match($('project-add-result').textContent, /Could not save/);
    assert.equal(view.newProjects.state.projects.length, 0);
  });
});

/** A folder listing as the Hub answers it, at the path the page asked for. */
const listing = (node: string, path: string | null, canCreate = true) => ({ status: 200, body: {
  node, path: path ?? '/work', parent: '/', directories: [], truncated: false, directory_create: canCreate,
} });
const askedPath = (path: string) => {
  const query = path.split('?path=')[1];
  return query === undefined ? null : decodeURIComponent(query);
};
const key = (name: string) => {
  const event = { key: name, isComposing: false, prevented: false, preventDefault() { event.prevented = true; } };
  return event;
};

describe('web new folder in Project management', () => {
  it('creates a folder in the browsed one and opens it, leaving adding it to Add project', async () => {
    const { view, context, $, document, requests } = page();
    let finish: (value: any) => void = () => assert.fail('no pending create');
    context.answer = (method: string, path: string) => {
      if (method === 'POST') return new Promise((done) => { finish = done; });
      if (path.includes('/directories')) return Promise.resolve(listing('alpha', askedPath(path)));
      return Promise.resolve(info('alpha', []));
    };
    view.state.selected = 'alpha';
    view.openAddProject();
    await flush();
    assert.equal(view.directories.state.listing.path, '/work');
    assert.equal($('project-directory-new').disabled, false);
    assert.equal($('project-directory-create-unsupported').hidden, true);
    assert.equal($('project-directory-create').hidden, true);
    view.openDirectoryCreate();
    assert.equal($('project-directory-create').hidden, false);
    assert.equal($('project-directory-new').getAttribute('aria-expanded'), 'true');
    assert.ok(document.activeElement === $('project-directory-name'));
    assert.equal($('project-directory-create-go').disabled, true, 'an empty name cannot be sent');
    $('project-directory-name').value = '  新 project  ';
    view.renderDirectoryCreate();
    assert.equal($('project-directory-create-go').disabled, false);
    const enter = key('Enter');
    view.directoryNameKey(enter);
    assert.equal(enter.prevented, true, 'Enter does not submit the Add-project form');
    view.directoryNameKey(key('Enter'));
    await view.createProjectDirectory();
    const posts = requests.filter((request) => request[0] === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0][1], '/api/v1/nodes/alpha/directories');
    assert.deepEqual({ ...posts[0][2] }, { parent: '/work', name: '新 project' });
    assert.match($('project-directory-create-result').textContent, /Creating folder/);
    assert.equal($('project-directory-name').disabled, true);
    assert.equal($('project-directory-new').disabled, true);
    finish({ status: 201, body: { node: 'alpha', path: '/work/新 project', created: true } });
    await flush();
    assert.equal(view.directories.state.listing.path, '/work/新 project');
    assert.equal($('project-directory-path').value, '/work/新 project');
    assert.equal($('project-directory-create').hidden, true);
    assert.equal($('project-directory-name').value, '');
    assert.equal($('project-directory-create-result').textContent, 'Created folder: /work/新 project');
    assert.ok(document.activeElement === $('project-save'));
    assert.equal($('project-save').disabled, false);
    assert.ok(!requests.some((request) => request[0] === 'POST' && request[1].endsWith('/projects')), 'nothing is registered');
  });

  it('explains older Nodes, keeps a refused name, opens an existing folder and closes with Escape', async () => {
    const { view, context, $, document, requests } = page();
    let canCreate = false;
    let reply: any = null;
    context.answer = async (method: string, path: string) => {
      if (method === 'POST') return reply;
      if (path.includes('/directories')) return listing('alpha', askedPath(path), canCreate);
      return info('alpha', []);
    };
    view.state.selected = 'alpha';
    view.openAddProject();
    await flush();
    assert.equal($('project-directory-new').disabled, true);
    assert.equal($('project-directory-create-unsupported').hidden, false);
    assert.match($('project-directory-new').title, /Update Boss Agent/);
    view.openDirectoryCreate();
    assert.equal($('project-directory-create').hidden, true, 'an older Node offers no row');
    canCreate = true;
    await view.directories.browse('/work');
    assert.equal($('project-directory-new').disabled, false);
    assert.equal($('project-directory-create-unsupported').hidden, true);
    view.openDirectoryCreate();
    $('project-directory-name').value = 'a/b';
    view.renderDirectoryCreate();
    reply = { status: 422, body: { error: { code: 'directory_name_invalid', message: 'Invalid', key: 'notice.directoryNameInvalid', params: { name: 'a/b' } } } };
    await view.createProjectDirectory();
    assert.match($('project-directory-create-result').textContent, /"a\/b" is not a valid folder name/);
    assert.equal($('project-directory-name').value, 'a/b', 'the name stays for a retry');
    assert.equal($('project-directory-create').hidden, false);
    assert.ok(document.activeElement === $('project-directory-name'));
    assert.equal(view.directories.state.listing.path, '/work');
    $('project-directory-name').value = 'existing';
    reply = { status: 200, body: { node: 'alpha', path: '/work/existing', created: false } };
    await view.createProjectDirectory();
    await flush();
    assert.equal($('project-directory-create-result').textContent, 'This folder already exists: /work/existing');
    assert.equal(view.directories.state.listing.path, '/work/existing');
    view.openDirectoryCreate();
    $('project-directory-name').value = 'abandoned';
    const escape = key('Escape');
    view.directoryNameKey(escape);
    assert.equal(escape.prevented, true);
    assert.equal($('project-directory-create').hidden, true);
    assert.equal($('project-directory-name').value, '');
    assert.ok(document.activeElement === $('project-directory-new'));
    assert.equal(requests.filter((request) => request[0] === 'POST').length, 2);
  });

  it('ignores a create reply after switching Nodes or closing the panel', async () => {
    const { view, context, $, requests } = page();
    const pending: Array<(value: any) => void> = [];
    context.answer = (method: string, path: string) => {
      if (method === 'POST') return new Promise((done) => pending.push(done));
      const node = path.split('/')[4]!;
      if (path.includes('/directories')) return Promise.resolve(listing(node, askedPath(path) ?? `/${node}`));
      return Promise.resolve(info(node, []));
    };
    for (const node of ['alpha', 'beta']) $('project-node').append(view.el('option', { value: node }, node));
    view.state.selected = 'alpha';
    view.openAddProject();
    await flush();
    view.openDirectoryCreate();
    $('project-directory-name').value = 'late';
    void view.createProjectDirectory();
    $('project-node').value = 'beta';
    await view.loadProjectNode();
    await flush();
    assert.equal(view.directories.state.listing.path, '/beta');
    assert.equal($('project-directory-create').hidden, true);
    assert.equal($('project-directory-name').disabled, false);
    pending[0]!({ status: 201, body: { node: 'alpha', path: '/alpha/late', created: true } });
    await flush();
    assert.equal(view.directories.state.listing.path, '/beta', 'the old Node’s folder is not opened');
    assert.equal($('project-directory-create-result').textContent, '');
    view.openDirectoryCreate();
    $('project-directory-name').value = 'closing';
    void view.createProjectDirectory();
    view.cancelAddProject();
    pending[1]!({ status: 201, body: { node: 'beta', path: '/beta/closing', created: true } });
    await flush();
    assert.equal(view.directories.state.node, null);
    assert.equal($('project-directory-create-result').textContent, '');
    assert.equal(requests.filter((request) => request[0] === 'GET' && request[1].includes('closing')).length, 0);
  });
});

const member = (node = 'alpha', name = 'configured/项目 id', cwd = '/alpha/demo') => ({
  ...project(name, cwd), node, online: true, stale: false, project_remove: true,
});
const overview = (...projects: any[]) => ({
  groups: projects.length ? [{ name: 'demo', repository: 'example/demo', projects, sessions: { total: 0, states: {}, details: {}, stale: 0 } }] : [],
  errors: [], unfiled: [],
});

describe('web project removal', () => {
  it('confirms the exact Node and path, focuses Keep, cancels without a request, and explains unavailable actions', () => {
    const { view, $, document, requests, context } = page();
    const current = member();
    view.state.overview = overview(current, { ...member('beta', current.name, '/beta/demo'), project_remove: false });
    view.renderProjects();
    const remove = $('projects-table').querySelector('button[data-role="remove-project"]');
    assert.match(remove.getAttribute('aria-label'), /alpha.*\/alpha\/demo/);
    remove.click();
    const question = $('projects-table').querySelector('.confirm-row');
    assert.match(question.textContent, /alpha/);
    assert.match(question.textContent, /\/alpha\/demo/);
    assert.ok(document.activeElement === question.querySelector('.keep'));
    question.querySelector('.keep').click();
    assert.equal(view.state.confirmProject, null);
    assert.ok($('projects-table').querySelector('.confirm-row') === null);
    assert.equal(requests.length, 0);
    assert.equal(document.activeElement.dataset.role, 'remove-project');
    assert.match($('projects-table').textContent, /Update Boss Agent/);
    view.state.nodes[0].online = false;
    view.renderProjects();
    assert.equal($('projects-table').querySelector('button[data-role="remove-project"]').disabled, true);
    assert.match($('projects-table').textContent, /Reconnect this Leader/);
    view.askRemoveProject(current);
    assert.equal(view.state.confirmProject, null);
    view.state.nodes[0].online = true;
    view.askRemoveProject(current);
    context.timers.at(-1)();
    assert.equal(view.state.confirmProject, null, 'an untouched confirmation expires');
  });

  it('waits for one confirmed deletion, refreshes all lists, clears its scope and retains the prompt and Sessions', async () => {
    const { view, $, context, requests } = page(true);
    const current = member();
    const other = member('beta', current.name, '/beta/demo');
    let projects = [current];
    let groups = overview(current, other);
    let finish!: (value: any) => void;
    context.answer = (method: string, path: string) => {
      if (method === 'DELETE') return new Promise((done) => { finish = done; });
      return Promise.resolve(path === '/api/v1/projects' ? { status: 200, body: groups } : info('alpha', projects));
    };
    view.state.overview = groups;
    view.state.selected = 'alpha';
    view.state.project = current.name;
    view.renderNewTaskNodes();
    await flush();
    $('new-prompt').value = 'Keep my draft';
    const sessions = [{ node: 'alpha', project: current.name, cwd: current.cwd, session_id: 's_keep' }];
    view.state.sessions = sessions;
    view.state.history = [...sessions];
    view.renderProjects();
    view.askRemoveProject(current);
    $('projects-table').querySelector('.confirm-row [data-role="confirm"]').click();
    await view.removeProject(current);
    assert.equal(requests.filter((r) => r[0] === 'DELETE').length, 1);
    assert.equal(requests.find((r) => r[0] === 'DELETE')[1], `/api/v1/nodes/alpha/projects/${encodeURIComponent(current.name)}`);
    assert.equal(view.state.overview.groups[0].projects.length, 2, 'the row stays until confirmed');
    assert.equal($('projects-table').querySelector('button[data-role="remove-project"]').disabled, true);
    projects = [];
    groups = overview(other);
    finish({ status: 204, body: null });
    await flush();
    assert.equal(view.state.removingProjects.size, 0);
    assert.equal(view.state.overview.groups[0].projects[0].node, 'beta');
    assert.equal(context.sidebar.length, 0);
    assert.equal(view.state.project, null);
    assert.equal(view.state.selected, 'alpha');
    assert.equal(context.historyState.bossScope.project, null);
    assert.equal(context.location.hash, '#projects');
    assert.equal(view.newProjects.state.selected, null);
    assert.equal($('new-start').disabled, true);
    assert.match($('new-project-result').textContent, /Add a project/);
    assert.equal($('new-prompt').value, 'Keep my draft');
    assert.equal(view.state.sessions, sessions);
    assert.equal(view.state.history[0].session_id, 's_keep');
    assert.match($('project-remove-result').textContent, /Deleted project.*alpha/);
    assert.equal(context.announcement, $('project-remove-result').textContent);
  });

  it('leaves failed and timed-out deletes available for retry without hiding the registration', async () => {
    for (const status of [500, 504]) {
      const { view, $, context } = page();
      const current = member();
      view.state.overview = overview(current);
      view.state.selected = 'alpha';
      view.state.project = current.name;
      context.answer = async () => ({ status, body: { error: { key: 'notice.projectSaveFailed' } } });
      await view.removeProject(current);
      assert.equal(view.state.overview.groups[0].projects.length, 1);
      assert.equal(view.state.project, current.name);
      assert.equal($('projects-table').querySelector('button[data-role="remove-project"]').disabled, false);
      const said = $('projects-table').querySelector('tr[data-key] .error').textContent;
      assert.match(said, /Could not save changes/);
      if (status === 504) assert.match(said, /Refresh the project list before retrying/);
    }
  });

  it('deletes only the chosen Leader’s registration from a Repository’s one row', async () => {
    const { view, $, context, requests } = page();
    view.state.overview = overview(member(), member('beta', 'beta-id', '/beta/demo'));
    context.answer = async () => ({ status: 204, body: null });
    view.renderProjects();
    const rows = $('projects-table').tBodies[0].querySelectorAll('tr');
    assert.equal(rows.length, 1, 'one row for the Repository');
    const deletes = [...rows[0].querySelectorAll('button[data-role="remove-project"]')];
    assert.deepEqual(deletes.map((button: any) => button.textContent), ['Delete from alpha', 'Delete from beta']);
    deletes[1].click();
    const question = $('projects-table').querySelector('.confirm-row').textContent;
    assert.match(question, /beta/);
    assert.match(question, /\/beta\/demo/);
    $('projects-table').querySelector('.confirm-row [data-role="confirm"]').click();
    await flush();
    const sent = requests.filter((request) => request[0] === 'DELETE');
    assert.equal(sent.length, 1);
    assert.equal(sent[0][1], '/api/v1/nodes/beta/projects/beta-id');
  });

  it('ignores project and overview replies started before a confirmed deletion', async () => {
    const { view, context, $ } = page(true);
    const current = member();
    view.state.overview = overview(current);
    let finishOverview!: (value: any) => void;
    let finishProjects!: (value: any) => void;
    context.answer = (_method: string, path: string) => new Promise((done) => {
      if (path === '/api/v1/projects') finishOverview = done;
      else finishProjects = done;
    });
    const oldOverview = view.loadOverview(true);
    const oldProjects = view.newProjects.open('alpha');
    context.answer = async (method: string, path: string) => method === 'DELETE' ? { status: 204, body: null }
      : path === '/api/v1/projects' ? { status: 200, body: overview() } : info('alpha', []);
    await view.removeProject(current);
    finishOverview({ status: 200, body: overview(current) });
    finishProjects(info('alpha', [current]));
    await Promise.all([oldOverview, oldProjects]);
    await flush();
    assert.equal(view.state.overview.groups.length, 0);
    assert.equal(view.newProjects.state.projects.length, 0);
    assert.equal(view.newProjects.state.selected, null);
    assert.ok($('projects-table').tBodies[0].querySelector('button') === null);
  });
});

it('keeps a selected skill and the creation identity when a response is lost', async () => {
  const { view, context, $, requests } = page();
  let outcome = 0;
  context.answer = async (method: string) => method === 'POST'
    ? { status: outcome, body: outcome === 201 ? { session_id: 'new-skill' } : {} }
    : info('alpha', [project('work', '/work')]);
  view.renderNewTaskNodes(); $('new-node').value = 'alpha'; await view.loadNewTaskNode(); await flush();
  view.state.newSkills = { selection: () => ({ id: '/work/review/SKILL.md' }), setContext() {}, reset() {} };
  $('new-prompt').value = '$review changes';
  await view.startTask({ preventDefault() {} });
  assert.equal($('new-prompt').value, '$review changes');
  outcome = 201; await view.startTask({ preventDefault() {} });
  const sends = requests.filter((request) => request[0] === 'POST');
  assert.equal(sends.length, 2); assert.equal(sends[0][3], sends[1][3]);
  assert.equal(sends[0][2].skill.id, '/work/review/SKILL.md');
  assert.equal($('new-prompt').value, '');
});

// Files chosen for one Leader and created on another would be refused there as missing.
it('creates a conversation with the files chosen, sent again to a Leader chosen since, and gives them back when refused', async () => {
  const { view, context, $, document, requests } = page();
  let outcome = 422;
  const takesFiles = (reply: any) => ({ ...reply, body: { ...reply.body, session_attachments: true } });
  context.answer = async (method: string, path: string) => method === 'POST'
    ? { status: outcome, body: outcome === 201 ? { session_id: 's_new' } : { error: { code: 'rejected', message: 'No' } } }
    : takesFiles(info(path.includes('/beta/') ? 'beta' : 'alpha', [project('work', '/work')]));
  const uploads: string[] = [];
  view.state.newAttachments = createAttachmentTray({
    list: $('new-attachments'), t: english.t, icon: () => document.createElement('span'), changed: () => view.updateNewTaskStart(),
    upload: async (_file: unknown, node: string) => { uploads.push(node); return { ok: true, attachment: { id: `a_${node}`, name: 'shot.png' } }; },
    url: { createObjectURL: () => 'blob:shot', revokeObjectURL() {} },
  });
  view.renderNewTaskNodes(); $('new-node').value = 'alpha'; await view.loadNewTaskNode(); await flush();
  assert.equal($('new-attach').hidden, false);
  view.addNewAttachments([{ name: 'shot.png', size: 9, type: 'image/png' }]);
  await flush();
  $('new-node').value = 'beta'; await view.loadNewTaskNode(); await flush();
  assert.deepEqual(uploads, ['alpha', 'beta']);
  // The send key with no words sends the files alone.
  await view.startTask({ preventDefault() {}, submitter: null });
  const sent = requests.filter((request) => request[0] === 'POST');
  assert.equal(sent[0][1], '/api/v1/nodes/beta/sessions');
  assert.deepEqual([sent[0][2].prompt, sent[0][2].attachments], [null, ['a_beta']]);
  assert.deepEqual(view.state.newAttachments.items.map((item: any) => item.info.id), ['a_beta']);
  outcome = 201;
  await view.startTask({ preventDefault() {} });
  assert.equal(view.state.newAttachments.items.length, 0);
  assert.deepEqual(context.openedTask, ['beta', 's_new']);
});

describe('web Project management table', () => {
  it('opens the interns a row counts: a Repository’s across Leaders, a lone Project’s own view', () => {
    const { view, $, context } = page();
    const none = { total: 0, states: {}, details: {}, stale: 0 };
    view.state.overview = { groups: [
      { name: 'demo', repository: 'example/demo', projects: [member()], sessions: none },
      { name: 'solo', repository: null, projects: [member('beta', 'solo-id', '/beta/solo')], sessions: none },
    ], errors: [], unfiled: [] };
    view.state.selected = 'alpha';
    view.renderProjects();
    const [repository, project] = [...$('projects-table').querySelectorAll('[data-role="open"]')];
    repository.click();
    assert.equal(view.state.repository, 'example/demo');
    assert.equal(view.state.selected, null, 'no one Leader hides the rest of the Repository');
    project.click();
    assert.deepEqual([...context.openedProject], ['beta', 'solo-id']);
  });
});

describe('web Project knowledge', () => {
  it('saves an edited profile to the Project it was opened on, through a redraw of the list', async () => {
    const { view, $, requests, context, Event } = page();
    context.answer = async () => ({ status: 200, body: { knowledge: { state: 'ready' } } });
    const none = { total: 0, states: {}, details: {}, stale: 0 };
    const groups = () => ({ groups: [
      { name: 'first', repository: null, projects: [member('alpha', 'first-id', '/alpha/first')], sessions: none, knowledge: null },
      { name: 'second', repository: null, projects: [member('beta', 'second-id', '/beta/second')], sessions: none,
        knowledge: { scope: 'beta/second-id', text: 'Old words.', state: 'ready', error: null, edited_at: null, updated_at: 1 } },
    ], errors: [], unfiled: [] });
    view.state.overview = groups();
    view.renderProjects();
    $('projects-table').querySelectorAll('button[data-role="knowledge-edit"]')[1].click();
    const box = $('projects-table').querySelector('[data-role="knowledge-text"]');
    assert.equal(box.value, 'Old words.');
    box.value = 'New words.';
    box.dispatchEvent(new Event('input'));
    view.state.overview = groups();
    view.renderProjects();
    assert.equal($('projects-table').querySelector('[data-role="knowledge-text"]').value, 'New words.', 'a reload keeps the words being written');
    await view.saveKnowledge({ preventDefault() {} });
    const saved = requests.filter((request) => request[0] === 'PUT');
    assert.equal(saved.length, 1);
    assert.equal(saved[0][1], '/api/v1/nodes/beta/projects/second-id/knowledge');
    assert.equal(saved[0][2].text, 'New words.');
  });

  it('asks before an initialization replaces edited knowledge, and sends nothing until it is confirmed', async () => {
    const { view, $, requests, context } = page();
    context.answer = () => Promise.resolve({ status: 202, body: { knowledge: { state: 'running' } } });
    const current = member();
    const shown = overview(current);
    (shown.groups[0] as any).knowledge = { scope: 'example/demo', text: 'Written by me.', state: 'ready', error: null, edited_at: 5, updated_at: 5 };
    view.state.overview = shown;
    view.renderProjects();
    const init = $('projects-table').querySelector('button[data-role="knowledge-init"]');
    init.click();
    assert.equal(requests.length, 0, 'no request before the question is answered');
    const question = $('projects-table').querySelector('.confirm-row');
    assert.ok(question, 'a question before replacing the edited words');
    question.querySelector('.keep').click();
    assert.equal(requests.length, 0);
    $('projects-table').querySelector('button[data-role="knowledge-init"]').click();
    $('projects-table').querySelector('.confirm-row [data-role="confirm"]').click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, 1);
    assert.equal(requests[0][0], 'POST');
    assert.equal(requests[0][1], `/api/v1/nodes/alpha/projects/${encodeURIComponent(current.name)}/knowledge`);
  });
});
