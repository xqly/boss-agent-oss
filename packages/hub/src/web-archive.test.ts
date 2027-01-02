import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { english } from '@boss/i18n';
import { parseHTML } from 'linkedom';

const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);
logic.setTranslator(english);
const source = ts.createSourceFile('app.js', readFileSync(new URL('../web/app.js', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const state = source.statements.flatMap((statement) => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
  .find((declaration) => declaration.name.getText(source) === 'state')!.initializer!.getText(source);

/** Exercise the page's actual action and response handlers without a browser or a model. */
function page(extra: string[] = []): { view: any; context: any; elements: Map<string, any>; timers: Array<() => Promise<void>> } {
  const { document } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  const elements = new Map<string, any>([...document.querySelectorAll('[id]')].map((element) => [element.id, element]));
  const timers: Array<() => Promise<void>> = [];
  const names = [
    'applyArchiveMarker', 'changeArchive', 'archiveOutcomeText', 'renderArchiveOutcome',
    'taskSession', 'renderTaskHead', 'taskSendable', 'attachmentsAvailable', 'renderSendButton', 'setResult', 'rememberSessionProjects',
    'el', 'clear', 'sessionFacts', 'pullRequestFacts', 'backgroundFacts', 'renderSessionState', 'pinState', 'pinFailed', ...extra,
  ];
  const functions = source.statements.filter((statement) => ts.isFunctionDeclaration(statement) && names.includes(statement.name!.text));
  assert.equal(functions.length, names.length, 'all exercised handlers still exist in app.js');
  const context: any = {
    sessionSettingsEditor: { render() {}, selection: () => ({}) }, renderCrumbs() {},
    ...logic, document,
    $: (id: string) => elements.get(id),
    timeOf: (at: number) => String(at),
    keyOf: (item: any) => `${item.node}\u0000${item.session_id}`,
    domKey: (item: any) => `${item.node}/${item.session_id}`,
    enc: encodeURIComponent,
    nodeOnline: (node: string) => context.view.state.nodes.some((entry: any) => entry.name === node && entry.online),
    visible: (item: any) => context.view.state.selected === null || item.node === context.view.state.selected,
    renderAll: () => context.view.renderTaskHead(),
    renderTask: () => context.view.renderTaskHead(),
    renderSessions: () => {},
    scheduleRefresh: () => {},
    syncShells: () => {},
    loadHistory: async () => {},
    loadTask: async () => {},
    announce: () => {},
    setTimeout: (callback: () => Promise<void>) => timers.push(callback),
    clearTimeout: () => {},
  };
  const view = runInNewContext(`
    const state = ${state};
    ${functions.map((statement) => statement.getText(source)).join('\n')}
    ({ state, ${names.join(', ')} });
  `, context);
  context.view = view;
  view.state.nodes = [{ name: 'alpha', online: true }];
  return { view, context, elements, timers };
}

function session(archivedAt: number | null = null): any {
  return {
    node: 'alpha', session_id: 's1', project: 'app', cwd: '/work/app', origin: 'daemon',
    state: 'settled', residency: 'cold', archived_at: archivedAt, parked_on: [],
    created_at: 1, last_activity_at: 2,
  };
}

function open(view: any): any {
  const current = session();
  view.state.sessions = [current];
  view.state.history = [{ ...current }];
  view.state.task = { node: 'alpha', session_id: 's1', session: { ...current }, entries: [] };
  return current;
}

describe('web archive interactions', () => {
  it('keeps the composer visible while local input owns a persistent terminal and offers a transfer', async () => {
    const { view, context, elements } = page();
    const current = open(view);
    current.origin = 'terminal';
    current.execution = 'persistent';
    current.controls = { interrupt: true, kill: true, prompt: false };
    current.input_control = { owner: 'terminal', generation: 3, pending: false, attention: false };
    context.api = async (_method: string, path: string, body: unknown) => {
      assert.match(path, /\/sessions\/s1\/input$/);
      assert.equal(JSON.stringify(body), JSON.stringify({ owner: 'remote', generation: 3 }));
      return { status: 200, body: { input_control: { owner: 'remote', generation: 4, pending: false, attention: false } } };
    };
    view.renderTaskHead();
    assert.equal(elements.get('task-composer').hidden, false);
    assert.equal(elements.get('task-text').disabled, true);
    const panel = elements.get('task-input-control');
    assert.match(panel.textContent, /Input: terminal/);
    panel.querySelector('button').click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(current.input_control.owner, 'remote');
    assert.equal(elements.get('task-text').disabled, false);
  });
  it('renders input and unavailable-control explanations from capabilities for either origin', () => {
    for (const origin of ['terminal', 'daemon']) {
      for (const prompt of [true, false]) {
        const { view, elements } = page();
        const current = open(view);
        current.origin = origin;
        current.controls = { interrupt: false, kill: false, prompt };
        view.renderTaskHead();
        assert.equal(elements.get('task-composer').hidden, !prompt);
        assert.equal(elements.get('task-text').disabled, !prompt);
        assert.match(elements.get('task-note').textContent, /cannot be halted remotely/);
        assert.doesNotMatch(elements.get('task-note').textContent, /terminal|started/);
        view.state.nodes[0].online = false;
        view.renderTaskHead();
        assert.equal(elements.get('task-send').disabled, true);
        assert.equal(elements.get('task-text').disabled, true);
      }
    }
  });

  it('waits for confirmation, preserves refusals, prevents double submits and restores the composer', async () => {
    const { view, context, elements } = page();
    const current = open(view);
    const requests: any[] = [];
    let answer!: (result: any) => void;
    context.api = (...args: any[]) => new Promise((done) => { requests.push(args); answer = done; });

    const pending = view.changeArchive(current, true);
    assert.equal(elements.get('task-archive').disabled, true);
    await view.changeArchive(current, true);
    assert.equal(requests.length, 1, 'another click sends no duplicate action');
    answer({ status: 202, body: { status: 'pending' } });
    await pending;
    assert.equal(current.archived_at, null);
    assert.equal(elements.get('task-composer').hidden, false);
    assert.match(view.archiveOutcomeText(view.state.archiveOutcome), /has not confirmed/);

    const refused = view.changeArchive(current, true);
    answer({ status: 409, body: { error: { key: 'notice.sessionArchiveBusy' } } });
    await refused;
    assert.equal(current.archived_at, null);
    assert.match(view.archiveOutcomeText(view.state.archiveOutcome), /finished its instruction/);

    const archive = view.changeArchive(current, true);
    answer({ status: 200, body: { archived_at: 123 } });
    await archive;
    assert.equal(current.archived_at, 123);
    assert.equal(elements.get('task-state').textContent, 'archived');
    assert.equal(elements.get('task-archive').textContent, 'Restore');
    assert.equal(elements.get('task-composer').hidden, true);

    const restore = view.changeArchive(current, false);
    answer({ status: 200, body: { archived_at: null } });
    await restore;
    assert.equal(current.archived_at, null);
    assert.equal(elements.get('task-composer').hidden, false);
    assert.equal(elements.get('task-archive').textContent, 'Archive');
    assert.ok(requests.every(([method, path]) => method === 'POST' && /\/(unarchive|archive)$/.test(path)), 'these actions never send a prompt');
  });

  it('keeps a newer restoration when an older archive response arrives afterwards', async () => {
    const { view, context } = page();
    const current = open(view);
    let answer!: (result: any) => void;
    context.api = () => new Promise((done) => { answer = done; });
    const archive = view.changeArchive(current, true);
    view.applyArchiveMarker('alpha', 's1', 123);
    view.applyArchiveMarker('alpha', 's1', null);
    answer({ status: 200, body: { archived_at: 123 } });
    await archive;
    assert.equal(current.archived_at, null);
    assert.equal(view.state.task.session.archived_at, null);
  });

  it('ignores an older current-list response after completed work has been removed', async () => {
    const { view, context, timers } = page(['scheduleRefresh', 'refreshLists', 'takeLists', 'takeSessions', 'freshenPins', 'takeNodes', 'setApprovals']);
    open(view);
    const answers: Array<(result: any) => void> = [];
    context.api = () => new Promise((done) => answers.push(done));
    view.scheduleRefresh();
    const old = timers[0]!();
    view.applyArchiveMarker('alpha', 's1', 123);
    view.scheduleRefresh();
    const newer = timers[1]!();
    answers[3]!({ status: 200, body: { approvals: [] } });
    answers[4]!({ status: 200, body: { sessions: [] } });
    answers[5]!({ status: 200, body: { nodes: [{ name: 'alpha', online: true }] } });
    await newer;
    answers[0]!({ status: 200, body: { approvals: [] } });
    answers[1]!({ status: 200, body: { sessions: [session()] } });
    answers[2]!({ status: 200, body: { nodes: [{ name: 'alpha', online: true }] } });
    await old;
    assert.equal(view.state.sessions.length, 0, 'a stale list cannot bring the completed row back');
  });

  it('asks the Nodes for the tasks the newest Show filter needs when requests complete out of order', async () => {
    const { view, context } = page(['loadHistory']);
    const requests: Array<{ path: string; done: (result: any) => void }> = [];
    context.api = (_method: string, path: string) => new Promise((done) => requests.push({ path, done }));
    view.state.states = 'exited';
    const old = view.loadHistory();
    view.state.states = 'archived';
    const newer = view.loadHistory();
    assert.match(requests[0]!.path, /archive=unarchived/);
    assert.match(requests[1]!.path, /archive=archived/);
    requests[1]!.done({ status: 200, body: { sessions: [session(123)] } });
    await newer;
    requests[0]!.done({ status: 200, body: { sessions: [session()] } });
    await old;
    assert.equal(view.state.history[0].archived_at, 123);
  });
});
