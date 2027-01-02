import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { translator } from '@boss/i18n';
import { parseHTML } from 'linkedom';
import ts from 'typescript';

const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);
const source = ts.createSourceFile('app.js', readFileSync(new URL('../web/app.js', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const now = Date.UTC(2026, 10, 3, 12);

/** Exercise the shipped table and summary handlers with an isolated clock and API. */
function page(language = 'en') {
  const words = translator(language);
  logic.setTranslator(words);
  const { document, window } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  document.documentElement.lang = language;
  const $ = (id: string): any => document.getElementById(id);
  Object.defineProperty($('sessions'), 'tBodies', { get: () => $('sessions').querySelectorAll('tbody') });
  let focused: any = document.body;
  Object.defineProperty(document, 'activeElement', { get: () => focused });
  // eslint-disable-next-line @typescript-eslint/no-this-alias -- The DOM fixture records the element that received focus.
  window.HTMLElement.prototype.focus = function () { focused = this; };
  const clock = { now };
  class ClockDate extends Date { static override now() { return clock.now; } }
  const timers: Array<{ callback: () => void; delay: number }> = [];
  // linkedom has no layout engine: supply measured widths and browser callbacks.
  // Actual text wrapping and geometry are checked separately in a real browser.
  // `table` is the width with every row's buttons showing, `folded` with them behind ⋯.
  const dimensions = { available: 1_024, table: 900, folded: 700 };
  const frames: Array<() => void> = [];
  let resized!: (entries: Array<{ contentRect: { width: number } }>) => void;
  Object.defineProperty($('sessions').parentElement, 'clientWidth', { get: () => dimensions.available });
  Object.defineProperty($('sessions'), 'scrollWidth', {
    get: () => $('sessions').classList.contains('compact-actions') ? dimensions.folded : dimensions.table,
  });
  const flushLayout = () => { for (const callback of frames.splice(0)) callback(); };
  const resize = (width: number) => {
    dimensions.available = width;
    resized([{ contentRect: { width } }]);
  };
  const opened: unknown[][] = [];
  const announcements: string[] = [];
  const copied: string[] = [];
  const names = [
    'el', 'clear', 'setResult', 'copyButton', 'debugIdValue', 'sessionFacts', 'pullRequestFacts', 'backgroundFacts', 'renderSessionState', 'statusCell', 'renderSessions', 'refreshAges',
    'confirmRow', 'killQuestion', 'askKill', 'settleKill', 'showQuestion', 'inQuestion', 'steer', 'taskLink', 'archiveButton', 'archiveHeld', 'archiveOutcomeText',
    'taskSession', 'renderTaskHead', 'taskSendable', 'attachmentsAvailable', 'renderSendButton', 'watchTableFit',
    'columnCount', 'moreButton', 'actionsRow', 'actionsOpen', 'rowControl', 'inPlace', 'internsKnown', 'sayEmpty',
    'waitingItems', 'knownSession', 'refreshRowWords', 'pinState', 'pinButton', 'pinFailed',
  ];
  const bindings = ['state', 'keyOf', 'domKey', 'enc', 'taskHash', 'visibleSession', 'timeOf', 'scheduleSessionLayout', 'listScope',
    'PULL_REQUEST_REPOSITORY', 'PULL_REQUEST_STATES', 'PULL_REQUEST_ERRORS'];
  const functions = source.statements.filter((statement) => ts.isFunctionDeclaration(statement) && names.includes(statement.name!.text));
  const declarations = source.statements.flatMap((statement) => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
    .filter((declaration) => bindings.includes(declaration.name.getText(source)));
  assert.equal(functions.length, names.length);
  assert.equal(declarations.length, bindings.length);
  const context: any = {
    sessionSettingsEditor: { render() {}, selection: () => ({}) }, renderCrumbs() {},
    // Nothing is searched for here (web-search.test.ts).
    renderSearch() {}, watchFoundEnd() {},
    ...logic, document, $, Date: ClockDate,
    navigator: { clipboard: { writeText: async (text: string) => { copied.push(text); } } },
    icon: () => document.createElement('span'),
    CSS: { escape: (value: string) => value.replaceAll('"', '\\"') },
    nodeOnline: (node: string) => view.state.nodes.some((entry: any) => entry.name === node && entry.online),
    openTask: (...args: unknown[]) => opened.push(args),
    changeArchive: () => assert.fail('unexpected archive action'),
    api: () => assert.fail('unexpected API request'),
    setTimeout: (callback: () => void, delay: number) => timers.push({ callback, delay }),
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    ResizeObserver: class {
      constructor(callback: typeof resized) { resized = callback; }
      observe(element: any) { assert.ok(element === $('sessions').parentElement); }
    },
    announce: (message: string) => announcements.push(message),
    addToFeed: () => {}, reveal: () => {},
  };
  const view = runInNewContext(`
    ${declarations.map((declaration) => `const ${declaration.getText(source)};`).join('\n')}
    ${functions.map((statement) => statement.getText(source)).join('\n')}
    ({ ${[...bindings, ...names].join(', ')} });
  `, context);
  view.state.nodes = [{ name: 'edge-box', online: true }, { name: 'other', online: true }];
  const rows = (): any[] => [...$('sessions').querySelectorAll('tbody > tr:not(.confirm-row)')];
  const row = (id = 's_gardens') => rows().find((element) => element.dataset.key === `edge-box/${id}`);
  const confirmation = () => $('sessions').querySelector('.confirm-row');
  const open = (session: any) => {
    view.state.sessions = [session];
    view.state.task = { node: session.node, session_id: session.session_id, session, entries: [] };
    view.renderSessions();
    view.renderTaskHead();
  };
  const fact = (root: any, name: string) => root.querySelector(`.fact-${name} dd`)?.textContent ?? null;
  const unfolded = () => $('sessions').querySelector('.actions-row');
  return { view, context, document, window, $, words, clock, timers, opened, announcements, copied, rows, row, confirmation, unfolded, open, fact,
    dimensions, frames, flushLayout, resize };
}

function session(extra: Record<string, unknown> = {}): any {
  return {
    node: 'edge-box', session_id: 's_gardens', project: 'old-project-id', cwd: '/root/GardenKit',
    title: '血糖报警规则', agent: 'claude', mode: 'plan', origin: 'daemon', state: 'working',
    residency: 'warm', created_at: now - 86_400_000, last_activity_at: now - 14_400_000,
    ...extra,
  };
}

describe('Compact Session table and conversation summary', () => {
  it('labels unread results while preserving settled-session actions and previews', () => {
    const h = page();
    const unread = session({ state: 'parked', runtime_state: 'settled', unread_result: '12', residency: 'cold',
      last_turn: { result_id: '12', at: now - 1_000, outcome: 'completed', text: 'Result to read', duration_ms: 10, cost_usd: null } });
    h.view.state.sessions = [unread];
    h.view.renderSessions();
    assert.ok(h.row().textContent.includes(h.words.t('web.sessions.unreadResult')));
    assert.ok(h.row().textContent.includes('Result to read'));
    assert.equal(logic.sessionActions(unread).stop, false);
    assert.equal(logic.canArchive(unread), true);
    assert.equal(logic.showsSession(unread, 'parked'), true);
    assert.equal(logic.showsSession(unread, 'settled'), false);
  });

  it('keeps its header and columns, folding row actions into ⋯ only while the table overflows', () => {
    const { $, words, document, window, dimensions, open, row, confirmation, unfolded, flushLayout, resize } = page('zh-CN');
    const title = '修复后台任务状态导致会话名称被挤压的问题';
    dimensions.table = 1_200;
    open(session({ title, state: 'settled', background: { known: true, tasks: 2, scheduled: 0 } }));
    flushLayout();
    // Measured with the buttons showing: 1,200 does not fit 1,024, so they fold, though 700 would.
    assert.equal($('sessions').classList.contains('compact-actions'), true);
    assert.equal($('sessions').classList.contains('stacked'), false);
    assert.equal(row().children.length, $('sessions').querySelectorAll('thead th').length);
    assert.equal(row().querySelector('.label').textContent, title);
    assert.ok(row().querySelector('.label').title.includes(title));
    assert.equal(row().querySelector('.session-badge').textContent, words.t('web.background.running', { count: 2 }));
    assert.equal(row().querySelector('.session-badge').title,
      `${words.t('common.state.settled')} · ${words.t('web.background.active', { tasks: 2, scheduled: 0 })}`, 'the rest of its state is on hover');
    // At rest there is nothing to stop: Archive and Kill, behind one ⋯.
    assert.ok(row().querySelector('[data-role=stop]') === null);
    const more = row().querySelector('[data-role=more]');
    assert.equal(more.getAttribute('aria-expanded'), 'false');
    more.click();
    assert.equal(row().querySelector('[data-role=more]').getAttribute('aria-expanded'), 'true');
    assert.ok(document.activeElement === row().querySelector('[data-role=more]'));
    assert.deepEqual([...unfolded().querySelectorAll('button')].map((button: any) => button.dataset.role), ['archive', 'kill']);
    unfolded().querySelector('[data-role=kill]').click();
    assert.equal(unfolded(), null, 'the question replaces the opened actions');
    const keep = confirmation().querySelector('[data-role=keep]');
    assert.ok(document.activeElement === keep);
    resize(1_400);
    flushLayout();
    assert.equal($('sessions').classList.contains('compact-actions'), false);
    assert.ok(document.activeElement === keep);
    resize(600);
    flushLayout();
    assert.equal($('sessions').classList.contains('compact-actions'), true);
    assert.ok(confirmation().querySelector('[data-role=keep]') === keep);
    keep.click();
    assert.equal(confirmation(), null);
    // Kept: back to the Kill it came from, in the actions it was opened from.
    assert.ok(document.activeElement === unfolded().querySelector('[data-role=kill]'));
    unfolded().dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true }), { key: 'Escape' }));
    assert.equal(unfolded(), null);
    assert.ok(document.activeElement === row().querySelector('[data-role=more]'));
  });

  it('asks before a Kill opened from ⋯ and sends one request only once it is confirmed', () => {
    const { context, open, row, confirmation, unfolded } = page();
    const requests: unknown[][] = [];
    context.api = (...args: unknown[]) => { requests.push(args); return new Promise(() => {}); };
    open(session({ controls: { interrupt: true, kill: true } }));
    $click(row().querySelector('[data-role=more]'));
    $click(unfolded().querySelector('[data-role=kill]'));
    assert.equal(requests.length, 0, 'opening the actions and asking send nothing');
    $click(confirmation().querySelector('[data-role=confirm]'));
    assert.equal(requests.length, 1);
    assert.equal(requests[0]![1], '/api/v1/nodes/edge-box/sessions/s_gardens/kill');
    function $click(element: any) { element.click(); }
  });

  it('remeasures changed rows and batches updates without reacting to height-only resizes', () => {
    const { view, $, open, dimensions, frames, flushLayout, resize } = page();
    open(session());
    resize(1_024);
    flushLayout();
    assert.equal($('sessions').classList.contains('compact-actions'), false);
    dimensions.table = 1_400;
    view.state.sessions[0].background = { known: true, tasks: 99, scheduled: 22 };
    view.renderSessions();
    view.renderSessions();
    assert.equal(frames.length, 1);
    flushLayout();
    assert.equal($('sessions').classList.contains('compact-actions'), true);
    resize(1_024);
    assert.equal(frames.length, 0, 'a changed height at the same width must not loop');
    dimensions.table = 800;
    view.state.nodes = view.state.nodes.slice(0, 1);
    view.renderSessions();
    flushLayout();
    assert.equal($('sessions').classList.contains('one-node'), true);
    assert.equal($('sessions').classList.contains('compact-actions'), false);
  });

  it('remeasures after hidden or empty views become visible', () => {
    const { view, $, open, dimensions, flushLayout, resize } = page();
    open(session());
    resize(0);
    dimensions.table = 1_500;
    view.renderSessions();
    flushLayout();
    assert.equal($('sessions').classList.contains('compact-actions'), false, 'hidden views have no useful width');
    resize(1_024);
    flushLayout();
    assert.equal($('sessions').classList.contains('compact-actions'), true);
    view.state.sessions = [];
    view.renderSessions();
    flushLayout();
    assert.equal($('sessions').hidden, true);
    dimensions.table = 800;
    open(session());
    flushLayout();
    assert.equal($('sessions').hidden, false);
    assert.equal($('sessions').classList.contains('compact-actions'), false);
  });

  it('moves a working task\'s last activity on with the stream, in its row and Properties, without a redraw', () => {
    const { view, $, open, row, clock, fact } = page();
    open(session({ last_activity_at: now - 300_000 }));
    const drawn = row();
    assert.equal(drawn.querySelector('.session-age').textContent, '5m ago');
    // Mid-Turn progress asks for no list: only the stream says the agent is still at it.
    clock.now = now + 3_000;
    assert.equal(logic.noteActivity(view.state.sessions, 'edge-box', { type: 'turn.delta', ts: now + 1_000, session_id: 's_gardens', turn_id: 't_1', text: 'Hel' }), true);
    view.refreshAges();
    assert.equal(row(), drawn);
    assert.equal(drawn.querySelector('.session-age').textContent, '2s ago');
    assert.equal(fact($('task-meta'), 'active'), '2s ago');
    clock.now = now + 4_000;
    view.refreshAges();
    assert.equal(drawn.querySelector('.session-age').textContent, '3s ago');
  });

  it('keeps long names and paths literal and retains an id before the native title is known', () => {
    const { $, open, row, fact } = page();
    const title = '<img src=x onerror=alert(1)> — ' + '很长的任务标题'.repeat(30);
    const cwd = '/work/项目 with spaces/' + 'long-folder/'.repeat(30);
    open(session({ title, cwd }));
    assert.equal(row().querySelector('.project .line').textContent, 'long-folder');
    assert.equal(row().querySelector('.project').title, cwd);
    assert.equal(row().querySelector('.session .label').textContent, title);
    assert.ok(row().querySelector('img') === null);
    const summary = $('task-title').closest('.session-summary');
    assert.equal(summary.querySelector('.session-title').textContent, title);
    assert.equal(fact(summary, 'directory'), cwd);
    assert.ok(summary.querySelector('img') === null);
    open(session({ title: null }));
    assert.equal($('task-title').textContent, 'Unnamed-garden');
    assert.equal(row().querySelector('.project .line').textContent, 'GardenKit');
    assert.equal(row().querySelector('.session .label').textContent, 'Unnamed-garden');
    // A Session reported without a folder falls back to its configured Project, as every label does.
    open(session({ cwd: '' }));
    assert.equal(row().querySelector('.project .line').textContent, 'old-project-id');
    assert.doesNotMatch(row().textContent, /undefined|null/);
  });

  it('lists the pull requests a task names as links rebuilt from their parts, with their state and why states are missing', () => {
    const { view, $, open } = page();
    open(session());
    assert.ok($('task-meta').querySelector('.fact-github') === null, 'no row before the Node names any');
    view.state.task.pullRequests = { error: 'gh_auth', list: [
      { repository: 'acme/boss-agent', number: 154, title: '<img src=x onerror=alert(1)>', state: 'merged' },
      { repository: 'acme/app', number: 7 },
      { repository: 'javascript:alert(1)//x', number: 1, title: 'not a link' },
    ] };
    view.renderTaskHead();
    const row = $('task-meta').querySelector('.fact-github');
    const links = [...row.querySelectorAll('a')];
    assert.deepEqual(links.map((link: any) => [link.getAttribute('href'), link.getAttribute('target'), link.getAttribute('rel')]), [
      ['https://github.com/acme/boss-agent/pull/154', '_blank', 'noopener noreferrer'],
      ['https://github.com/acme/app/pull/7', '_blank', 'noopener noreferrer'],
    ]);
    assert.ok(row.querySelector('img') === null);
    assert.equal(links[0].querySelector('.pull-request-title').textContent, '<img src=x onerror=alert(1)>');
    assert.deepEqual([...row.querySelectorAll('.pull-request-state')].map((badge: any) => badge.className.includes('badge-waiting')), [true], 'a badge only once GitHub answered');
    assert.match(row.querySelector('.result.error').textContent, /edge-box/);
    assert.doesNotMatch(row.textContent, /undefined|null|NaN/);
    view.state.task.pullRequests = { error: null, list: [] };
    view.renderTaskHead();
    assert.ok($('task-meta').querySelector('.fact-github') === null);
  });

  it('lists the agent\'s background work in Properties as its own words, and asks an older Node for an update', () => {
    const { view, $, open } = page();
    const markup = '<img src=x onerror=alert(1)>';
    open(session({ state: 'settled', background: { tasks: 22, scheduled: 1, known: true, observed_at: now, details: { at: now,
      tasks: [{ id: 'b1', kind: 'shell', description: markup, detail: `${markup} && sleep 600`, started_at: now - 120_000 }, { id: 'd1', kind: 'other', label: 'dream', description: 'dreaming' }],
      scheduled: [{ id: 'c1', schedule: '*/10 * * * *', recurring: true, prompt: markup }],
      omitted: { tasks: 20, scheduled: 0 } } } }));
    const tasks = $('task-meta').querySelector('.fact-background');
    assert.deepEqual([...tasks.querySelectorAll('tbody tr:not(.background-more)')].map((row: any) => [...row.querySelectorAll('td')].map((cell: any) => cell.textContent)), [
      [markup, 'Command', `${markup} && sleep 600`, '2m ago'],
      ['dreaming', 'dream', '', ''],
    ]);
    assert.equal(tasks.querySelector('.background-more').textContent, '20 more');
    assert.equal($('task-meta').querySelector('.fact-scheduled td.what').textContent, markup);
    assert.ok($('task-meta').querySelector('img') === null);
    assert.doesNotMatch($('task-meta').textContent, /undefined|null|NaN/);
    assert.equal($('task-state').getAttribute('role'), 'button', 'the state leads to the list');
    // A Node that sends counts alone: one line that it needs updating, still reached from the state.
    open({ ...view.state.task.session, background: { tasks: 2, scheduled: 0, known: true, observed_at: now } });
    view.state.task.backgroundDetails = false;
    view.renderTaskHead();
    assert.equal($('task-meta').querySelector('.fact-background dd').textContent, 'Update this Leader to see its background tasks.');
    assert.ok($('task-meta').querySelector('table') === null);
    // An updated Node whose list has not come yet has nothing to show, and nothing to tap.
    view.state.task.backgroundDetails = true;
    view.renderTaskHead();
    assert.ok($('task-meta').querySelector('.fact-background') === null);
    assert.equal($('task-state').getAttribute('role'), null);
  });

  it('distinguishes work mode from permissions and reported models from configured models', () => {
    const { $, open, row, fact } = page();
    const current = session({ agent: 'codex', work_mode: 'plan', mode: 'read-only', configured_model: 'custom-model', reasoning_effort: 'high' });
    open(current);
    assert.equal(row().querySelector('.runs-on').textContent, 'Codex · Plan · Read Only');
    assert.doesNotMatch(row().textContent, /custom-model|High/);
    assert.equal(fact($('task-meta'), 'work-mode'), 'Plan');
    assert.equal(fact($('task-meta'), 'permissions'), 'Read Only');
    assert.equal(fact($('task-meta'), 'model'), 'custom-model (configured)');
    assert.equal(fact($('task-meta'), 'effort'), 'High');
    open({ ...current, model: 'reported-model' });
    assert.equal(fact($('task-meta'), 'model'), 'reported-model');
    open(session({ agent: null, mode: null, configured_model: null, reasoning_effort: null, last_activity_at: undefined }));
    assert.equal(fact($('task-meta'), 'agent'), null);
    assert.equal(fact($('task-meta'), 'permissions'), null);
    assert.equal(fact($('task-meta'), 'model'), null);
    assert.equal(fact($('task-meta'), 'active'), null);
    assert.ok(row().querySelector('.session-age') === null);
    assert.doesNotMatch(row().textContent, /undefined|null|NaN/);
    assert.doesNotMatch($('task-meta').textContent, /undefined|null|NaN/);
  });

  it('retains offline, failure, waiting and cold state explanations and control availability', () => {
    const { view, $, open, row } = page();
    open(session({ state: 'parked', waiting_on: ['approval'] }));
    assert.equal(row().querySelector('.session-badge').textContent, 'awaiting your call');
    assert.match(row().querySelector('.session-badge').title, /awaiting your call.*approval/);
    assert.equal(row().querySelector('[data-role=stop]').disabled, false);
    const failed = session({ state: 'settled', detail: 'failed', residency: 'cold' });
    open(failed);
    for (const badge of [row().querySelector('.session-badge'), $('task-state')]) {
      assert.match(badge.textContent, /failed/);
      assert.ok(badge.classList.contains('badge-error'));
      assert.ok(badge.classList.contains('badge-cold'));
    }
    assert.ok(row().querySelector('[data-role=stop]') === null, 'nothing runs in a Session at rest');
    assert.equal($('task-stop').hidden, true);
    view.state.nodes[0].online = false;
    open(session());
    for (const badge of [row().querySelector('.session-badge'), $('task-state')]) {
      assert.match(badge.textContent, /offline.*working/i);
      assert.ok(badge.classList.contains('badge-neutral'));
    }
    assert.equal(row().querySelector('[data-role=kill]').disabled, true);
    assert.equal($('task-files').disabled, true);
    assert.equal($('task-text').disabled, true);
    assert.match($('task-note').textContent, /offline/);
  });

  it('turns Send into Stop while the agent works and nothing is written, and back on typing', () => {
    const { view, $, context } = page();
    let stopped = 0;
    context.api = async (_method: string, path: string) => { assert.match(path, /\/interrupt$/); stopped++; return { status: 202, body: {} }; };
    open(session({ state: 'working', controls: { interrupt: true, kill: true, prompt: true } }));
    function open(item: any) {
      view.state.sessions = [item];
      view.state.task = { node: item.node, session_id: item.session_id, session: item, entries: [] };
      view.renderTaskHead();
    }
    assert.equal($('task-text').value, '');
    assert.equal($('task-send').dataset.action, 'stop');
    assert.equal($('task-send-label').textContent, 'Halt');
    assert.equal($('task-send').disabled, false);
    $('task-text').value = 'one more thing';
    view.renderSendButton();
    assert.equal($('task-send').dataset.action, 'send');
    assert.equal($('task-send-label').textContent, 'Send');
    assert.equal($('task-send').disabled, false);
    $('task-text').value = '';
    open(session({ state: 'settled', controls: { interrupt: true, kill: true, prompt: true } }));
    assert.equal($('task-send').dataset.action, 'send', 'nothing to stop on a Session at rest');
    view.state.nodes[0].online = false;
    open(session({ state: 'working', controls: { interrupt: true, kill: true, prompt: true } }));
    assert.equal($('task-send').dataset.action, 'send', 'nothing can be stopped on an offline Node');
    assert.equal($('task-send').disabled, true);
    assert.equal(stopped, 0);
  });

  it('keeps parked work first and ended work last, and preserves Node, Project, Repository and Show filters', () => {
    const { view, $, rows } = page();
    view.state.sessions = [
      session({ session_id: 'old' }),
      session({ session_id: 'recent', last_activity_at: now, project: 'other-project', repository: 'other-repo' }),
      session({ session_id: 'parked', state: 'parked', last_activity_at: 1 }),
      session({ session_id: 'other-node', node: 'other', last_activity_at: 2 }),
      session({ session_id: 'archived', state: 'settled', archived_at: now }),
      session({ session_id: 'ended', state: 'exited', last_activity_at: now }),
    ];
    const ids = () => rows().map((element) => element.dataset.key.split('/')[1]);
    view.renderSessions();
    assert.deepEqual(ids(), ['parked', 'recent', 'old', 'other-node', 'ended']);
    view.state.selected = 'edge-box';
    view.state.project = 'old-project-id';
    view.renderSessions();
    assert.deepEqual(ids(), ['parked', 'old', 'ended']);
    view.state.project = null;
    view.state.repository = 'other-repo';
    view.renderSessions();
    assert.deepEqual(ids(), ['recent']);
    view.state.repository = null;
    view.state.states = 'exited';
    view.renderSessions();
    assert.deepEqual(ids(), ['ended']);
    assert.ok(rows()[0].querySelector('[data-role=kill]') === null);
    view.state.states = 'archived';
    view.renderSessions();
    assert.deepEqual(ids(), ['archived']);
    assert.ok(rows()[0].querySelector('[data-role=unarchive]'));
    view.state.states = 'settled';
    view.renderSessions();
    assert.equal($('sessions-none').hidden, false);
    assert.equal($('sessions-empty').hidden, true);
    assert.equal($('sessions').hidden, true);
  });

  it('lists each task once, the Hub\'s current row over a Node\'s answer, with what only the Node still has', () => {
    const { view, rows, row } = page();
    view.state.sessions = [
      session({ session_id: 'live', state: 'working', last_activity_at: now, controls: { interrupt: true, kill: true } }),
      // Beyond a Node's capped answer, but on duty: it must stay.
      session({ session_id: 'resting', state: 'settled', residency: 'cold', last_activity_at: now - 864_000_000 }),
    ];
    view.state.history = [
      session({ session_id: 'live', state: 'settled', last_activity_at: now - 60_000 }),
      session({ session_id: 'done', state: 'exited', last_activity_at: now - 1_000,
        last_turn: { text: 'Shipped the fix', at: now - 1_000, outcome: 'completed', duration_ms: 100, cost_usd: null } }),
    ];
    view.renderSessions();
    assert.deepEqual(rows().map((element) => element.dataset.key.split('/')[1]), ['live', 'resting', 'done']);
    assert.ok(row('live').querySelector('[data-role=stop]'), 'the Hub says it is working');
    assert.ok(row('done').querySelector('[data-role=archive]'));
    assert.equal(row('done').querySelector('.last').textContent, 'Shipped the fix');
    view.state.states = 'archived';
    view.state.history = [
      session({ session_id: 'first', state: 'exited', archived_at: now - 5_000, last_activity_at: now }),
      session({ session_id: 'second', state: 'settled', archived_at: now - 1_000, last_activity_at: now - 9_000 }),
    ];
    view.renderSessions();
    assert.deepEqual(rows().map((element) => element.dataset.key.split('/')[1]), ['second', 'first'], 'most recently archived first');
  });

  it('says under each name what the intern asks, says or last did, and puts what waits before the rest of its state', () => {
    const { view, open, row, clock } = page();
    const last_turn = { text: '**Rules** saved', at: now - 1_000, outcome: 'completed', duration_ms: 100, cost_usd: null };
    const line = () => row().querySelector('.last').textContent;
    const badge = () => row().querySelector('.session-badge').textContent;
    open(session({ state: 'settled', last_turn }));
    assert.equal(line(), 'Rules saved');
    // At work, its newest words, which the stream has before the list does; they come into the row as it stands.
    open(session({ state: 'working', last_turn }));
    assert.equal(badge(), 'working');
    const drawn = row();
    view.state.feed.items.push({ node: 'edge-box', session: 's_gardens', line: 1, spoken: true, body: 'Reading `rules.ts`' });
    view.refreshRowWords();
    assert.ok(row() === drawn);
    assert.equal(line(), 'Reading rules.ts');
    // A request, a side chat's too, is what its row says for as long as it can be answered.
    view.state.sessions.push(session({ session_id: 's_side', side_of: 's_gardens', state: 'parked' }));
    view.state.approvals = [{ node: 'edge-box', session_id: 's_side', approval_id: 'a1', kind: 'approval', tool_name: 'Bash',
      tool_input: { command: 'pnpm test' }, requested_at: now, expires_at: now + 60_000 }];
    view.renderSessions();
    assert.match(line(), /pnpm test/);
    assert.equal(badge(), 'awaiting your call');
    clock.now = now + 60_001;
    view.renderSessions();
    assert.equal(badge(), 'working', 'nobody waits for an answer any more');
  });

  it('restores focused controls during refresh and safely cancels or expires a termination', () => {
    const { view, document, open, row, confirmation, timers, opened } = page();
    open(session());
    row().querySelector('[data-role=open]').click();
    assert.deepEqual(opened, [['edge-box', 's_gardens']]);
    row().querySelector('[data-role=stop]').focus();
    view.renderSessions();
    assert.ok(document.activeElement === row().querySelector('[data-role=stop]'));
    row().querySelector('[data-role=kill]').click();
    assert.ok(document.activeElement === confirmation().querySelector('[data-role=keep]'));
    view.renderSessions();
    assert.ok(document.activeElement === confirmation().querySelector('[data-role=keep]'));
    confirmation().querySelector('[data-role=keep]').click();
    assert.equal(confirmation(), null);
    assert.ok(document.activeElement === row().querySelector('[data-role=kill]'));
    row().querySelector('[data-role=kill]').click();
    assert.equal(timers[1]!.delay, 15_000);
    timers[1]!.callback();
    assert.equal(confirmation(), null);
    assert.ok(document.activeElement === row().querySelector('[data-role=kill]'));
  });

  it('sends the existing stop and termination requests and shows pending and refused results', async () => {
    for (const action of ['stop', 'kill']) {
      const { context, open, row, confirmation, announcements } = page();
      open(session());
      const requests: any[] = [];
      let answer!: (result: unknown) => void;
      context.api = (...args: any[]) => new Promise((resolve) => { requests.push(args); answer = resolve; });
      row().querySelector(`[data-role=${action}]`).click();
      if (action === 'kill') {
        assert.equal(requests.length, 0, 'confirmation alone sends no request');
        confirmation().querySelector('[data-role=confirm]').click();
      }
      assert.equal(requests.length, 1);
      assert.equal(requests[0][0], 'POST');
      assert.equal(requests[0][1], `/api/v1/nodes/edge-box/sessions/s_gardens/${action === 'stop' ? 'interrupt' : 'kill'}`);
      assert.equal(row().querySelector('[data-role=stop]').disabled, true);
      assert.equal(row().querySelector('[data-role=kill]').disabled, true);
      assert.match(row().querySelector('.last').textContent, /Halting|Letting go/);
      answer(action === 'stop' ? { status: 202, body: {} } : { status: 409, body: { error: { message: 'Try again' } } });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(row().querySelector('[data-role=stop]').disabled, false);
      assert.match(row().querySelector('.last').textContent, action === 'stop' ? /Halt sent/ : /Try again/);
      assert.equal(announcements.length, 1);
    }
  });
});
