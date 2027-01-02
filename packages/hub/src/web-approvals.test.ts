import { webcrypto } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { english, translator } from '@boss/i18n';
import { parseHTML } from 'linkedom';
import { Marked } from 'marked';
import markedCjkFriendly from 'marked-cjk-friendly';
import ts from 'typescript';

const { createMarkdownRenderer } = await import(new URL('../web/markdown.js', import.meta.url).href);
const { createIcons } = await import(new URL('../web/icons.js', import.meta.url).href);
const parser = new Marked({ gfm: true, breaks: true }, markedCjkFriendly());
const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);
const source = ts.createSourceFile('app.js', readFileSync(new URL('../web/app.js', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

/** Exercise the shipped DOM, response handlers and refreshes with a clock and fake API. */
function page(language = 'en') {
  logic.setTranslator(translator(language));
  const { document, window } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  const $ = (id: string): any => document.getElementById(id);
  let focused: any = document.body;
  Object.defineProperty(document, 'activeElement', { get: () => focused });
  // eslint-disable-next-line @typescript-eslint/no-this-alias -- The DOM fixture records the element that received focus.
  window.HTMLElement.prototype.focus = function () { focused = this; };
  Object.defineProperty(document, 'hidden', { value: false, writable: true });
  const clock = { now: 1_000 };
  const timers: Array<() => Promise<void>> = [];
  const intervals: Array<{ callback: () => void; delay: number }> = [];
  const names = [
    'newSubmissionId', 'el', 'clear', 'agentBody', 'setResult', 'setApprovals', 'finishApproval', 'renderApprovals', 'buildCard',
    'dismissCard', 'tickCard', 'tick', 'markTaskRead', 'applyReadReceipt', 'pollNodeUpdates', 'questionField', 'withCode', 'onFrame', 'knownSession',
    'waitingItems', 'visibleWaiting', 'rememberSessionProjects', 'applyPlanEvent', 'respondToPlan', 'renderNodes', 'nodeButton', 'waitingBadge', 'listInterns', 'internEntries', 'refreshAll', 'refreshLists', 'takeLists', 'takeSessions', 'takeNodes',
    'internsKnown', 'sayEmpty', 'scheduleRefresh', 'start', 'onKey', 'renderPinned', 'pinState', 'freshenPins',
  ];
  const functions = source.statements.filter((statement) => ts.isFunctionDeclaration(statement) && names.includes(statement.name!.text));
  assert.equal(functions.length, names.length);
  const variables = ['state', 'keyOf', 'enc', 'cardId', 'RESOLVED_CARD_MS'];
  const declarations = source.statements.flatMap((statement) => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
    .filter((declaration) => variables.includes(declaration.name.getText(source)));
  assert.equal(declarations.length, variables.length);
  const announcements: string[] = [];
  const opened: unknown[][] = [];
  const context: any = {
    crypto: webcrypto,
    ...logic, document, $, Date: { now: () => clock.now },
    icon: createIcons(document),
    Element: window.Element,
    markdown: createMarkdownRenderer((value: string) => parser.lexer(value), document),
    location: { hash: '' }, history: { replaceState() {} }, fileLayerOpen: () => false,
    restoreOverviewScope() {}, overviewState: () => ({}),
    CSS: { escape: (value: string) => value },
    announce: (text: string) => announcements.push(text),
    follow: () => {}, reveal: () => {},
    nodeOnline: (node: string) => view.state.nodes.some((entry: any) => entry.name === node && entry.online),
    openTask: (...args: unknown[]) => opened.push(args),
    renderNavigation: () => {},
    workspaceTabs: null,
    addToFeed: () => {},
    onTaskEvent: () => {},
    renderSessions() {}, renderTaskHead() {}, scheduleOverview() {},
    loadHistory: async () => {},
    loadOverview: async () => {},
    loadChannels: async () => {},
    noteHealth: () => {}, hq: { health: async () => ({ body: null }) },
    todos: { load: async () => {}, schedule: () => {} }, loadPins: async () => {},
    notifications: { load: async () => {} },
    connect: () => {},
    startSound: () => {},
    refreshAges: () => {}, refreshRowWords: () => {},
    followHash: () => {},
    syncShells: () => {},
    newProjects: { state: { node: null } }, loadAgentStates: async () => {},
    matchMedia: () => ({ matches: false }),
    setTimeout: (callback: () => Promise<void>) => timers.push(callback),
    setInterval: (callback: () => void, delay: number) => intervals.push({ callback, delay }),
    api: () => assert.fail('unexpected API call'),
    renderAll: () => { view.rememberSessionProjects(view.state.sessions); view.renderNodes(); view.renderApprovals(); },
  };
  const view = runInNewContext(`
    ${declarations.map((declaration) => `const ${declaration.getText(source)};`).join('\n')}
    ${functions.map((statement) => statement.getText(source)).join('\n')}
    ({ state, keyOf, ${names.join(', ')} });
  `, context);
  view.state.nodes = [{ name: 'alpha', online: true }];
  view.state.mine = 'hub:operator';
  const show = (approvals: any[]) => { view.setApprovals(approvals); context.renderAll(); };
  const card = (approval: any) => view.state.cards.get(view.keyOf(approval));
  const decided = (approval: any, outcome = 'allow_once', decidedBy: string | null = 'hub:operator') => view.onFrame({
    t: 'event', node: approval.node, hub_epoch: 'epoch', seq: 1,
    event: { type: 'approval.decided', session_id: approval.session_id, approval_id: approval.approval_id, outcome, decided_by: decidedBy },
  });
  const click = async (approval: any, label: string) => {
    const button: any = [...card(approval).root.querySelectorAll('button')].find((node: any) => node.textContent === label);
    assert.ok(button, `button ${label} exists`);
    button.click();
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const snapshot = (approvals: any[]) => {
    context.api = async (_method: string, path: string) => ({ status: 200, body:
      path.endsWith('/nodes') ? { nodes: view.state.nodes }
        : path.includes('/inventory') ? { nodes: [{ approvals, sessions: [] }] }
          : path.endsWith('/approvals') ? { approvals }
            : { sessions: [], version: 'test' },
    });
  };
  return { view, context, document, Event: window.Event, $, clock, timers, intervals, announcements, opened, show, card, decided, click, snapshot };
}

function approval(id = 'a1', extra: Record<string, unknown> = {}): any {
  return {
    node: 'alpha', approval_id: id, session_id: 's1', project: 'app', origin: 'daemon',
    kind: 'approval', tool_name: 'Bash', tool_input: { command: 'pnpm test' },
    suggestions: [], session_scope: true, requested_at: 0, expires_at: null, reminders_sent: 0, stale: false,
    ...extra,
  };
}

it('keeps other projects out of the waiting list, including recently answered requests', () => {
  const h = page();
  h.view.state.nodes.push({ name: 'beta', online: true });
  const answered = approval('done');
  const held = approval('held', { project: 'tools', session_id: 's2', stale: true });
  const elsewhere = approval('other', { node: 'beta' });
  h.view.state.sessions = [
    { node: 'alpha', session_id: 's1', project: 'app', repository: 'core' },
    { node: 'alpha', session_id: 's2', project: 'tools', repository: 'core' },
    { node: 'beta', session_id: 's1', project: 'app', repository: 'another' },
  ];
  h.view.state.selected = 'alpha';
  h.show([answered, held, elsewhere]);
  assert.equal(h.$('approvals').children.length, 2);
  assert.equal(h.$('waiting-count').textContent, '1');
  assert.equal(h.$('waiting-held').textContent, '1');
  h.decided(answered);
  assert.ok(h.card(answered).root.parentElement === h.$('approvals'));
  h.view.state.project = 'tools';
  h.context.renderAll();
  assert.ok(h.$('approvals').children.length === 1 && h.$('approvals').firstElementChild === h.card(held).root);
  assert.equal(h.$('waiting-count').textContent, '');
  assert.equal(h.$('waiting-held').textContent, '1');
  h.view.state.selected = null;
  h.view.state.project = null;
  h.view.state.repository = 'another';
  h.context.renderAll();
  assert.ok(h.$('approvals').children.length === 1 && h.$('approvals').firstElementChild === h.card(elsewhere).root);
  assert.equal(h.$('waiting-count').textContent, '1');
  assert.equal(h.$('waiting-held').textContent, '');
});

describe('unread results in Waiting on you', () => {
  function unread(node = 'alpha', id = '1'): any {
    return {
      node, session_id: 's1', project: 'app', title: 'Review the changes', origin: 'daemon',
      state: 'parked', runtime_state: 'settled', unread_result: id, parked_on: [], stale: false,
      last_turn: { result_id: id, at: 1, outcome: 'completed', text: 'Changes are ready.' },
    };
  }

  it('scopes unread results to their Node and project and opens the right result without acknowledging it', async () => {
    const h = page();
    h.view.state.nodes.push({ name: 'beta', online: true });
    h.view.state.selected = 'alpha';
    h.view.state.project = 'app';
    h.view.state.sessions = [unread(), unread('beta')];
    const request = approval('question', { kind: 'clarification', requested_at: 100 });
    h.show([request]);
    const results = h.view.waitingItems().filter((item: any) => item.kind === 'unread');
    assert.equal(h.$('waiting-global-count').textContent, '3');
    assert.equal(h.document.title, '(3) Boss Agent');
    assert.equal(h.$('favicon').getAttribute('href'), '/favicon-lit.svg');
    assert.equal(h.$('waiting-count').textContent, '2');
    assert.equal(h.$('approvals').children.length, 2);
    assert.equal(h.$('waiting-empty').hidden, true);
    assert.ok(h.$('approvals').firstElementChild === h.card(request).root, 'an answer takes priority over reading');
    assert.ok(h.$('approvals').lastElementChild === h.card(results[0]).root);
    h.view.state.selected = null;
    h.view.state.project = null;
    h.context.renderAll();
    assert.notEqual(h.card(results[0]), h.card(results[1]), 'result identities are scoped to their Node');
    h.view.state.announcing = true;
    h.context.renderAll();
    assert.equal(h.announcements.length, 0, 'refreshing the same results does not announce them again');
    await h.click(results[1], english.t('web.card.viewSession'));
    assert.deepEqual(h.opened, [['beta', 's1']]);
    assert.equal(h.$('waiting-global-count').textContent, '3', 'opening is not a read receipt');
    assert.equal(h.view.state.sessions[1].unread_result, '1');
    h.view.state.task = { node: 'beta', session_id: 's1' };
    h.$('task').hidden = false;
    h.context.renderAll();
    assert.ok(h.card(results[1]).root.parentElement === h.$('approvals'), 'reading is not a request above the input');
  });

  it('clears only the acknowledged result and keeps a newer result and real requests waiting', () => {
    const h = page();
    h.view.state.nodes.push({ name: 'beta', online: true });
    h.view.state.sessions = [unread(), unread('beta')];
    const request = approval('approval', { session_id: 's2' });
    h.show([request]);
    const old = h.view.waitingItems().find((item: any) => item.kind === 'unread' && item.node === 'alpha');
    const oldRoot = h.card(old).root;
    h.view.state.announcing = true;
    h.view.state.sessions[0] = unread('alpha', '2');
    h.context.renderAll();
    assert.equal(oldRoot.isConnected, false);
    assert.equal(h.announcements.length, 1, 'a new result gets its own reminder');
    const receipt = (node: string, result_id: string) => h.view.onFrame({
      t: 'session.read', node, session_id: 's1', result_id, hub_epoch: 'epoch', seq: 2,
    });
    receipt('alpha', '1');
    assert.equal(h.$('waiting-global-count').textContent, '3', 'a late receipt cannot clear a newer completion');
    receipt('beta', '1');
    assert.equal(h.$('waiting-global-count').textContent, '2');
    receipt('alpha', '2');
    assert.equal(h.$('waiting-global-count').textContent, '1');
    assert.equal(h.view.state.cards.size, 1);
    assert.equal(h.card(request).done, false, 'reading a result never answers an approval');
    h.show([]);
    assert.equal(h.$('waiting-empty').hidden, false);
    assert.equal(h.$('favicon').getAttribute('href'), '/favicon.svg');
  });

  it('retains offline results, removes archived results and avoids duplicating a pending plan', () => {
    const h = page();
    const session = unread();
    session.stale = true;
    h.view.state.sessions = [session];
    h.context.renderAll();
    const item = h.view.waitingItems()[0];
    assert.equal(h.$('waiting-held').textContent, '1');
    assert.equal(h.card(item).primary.disabled, true);
    session.stale = false;
    h.context.renderAll();
    assert.equal(h.$('waiting-count').textContent, '1');
    assert.equal(h.card(item).primary.disabled, false);
    assert.equal(h.card(item).root.querySelector('.result').textContent, '');
    session.archived_at = 100;
    h.context.renderAll();
    assert.equal(h.view.state.cards.size, 0);
    session.archived_at = null;
    session.plan_confirmation = {
      plan_id: 'plan-12345678', state: 'pending', requested_at: 1, preview: '# Plan',
      capabilities: { execute: true, feedback: true },
    };
    h.context.renderAll();
    assert.equal(h.$('waiting-count').textContent, '1');
    assert.equal(h.view.state.cards.size, 1);
    const plan = h.view.waitingItems()[0];
    assert.equal(plan.kind, 'plan');
    h.view.applyReadReceipt('alpha', 's1', '1');
    assert.equal(h.$('waiting-count').textContent, '1');
    assert.equal(h.card(plan).done, false, 'reading the plan still leaves its confirmation waiting');
  });
});

describe('requests above an open task\'s box', () => {
  it('docks the open task\'s own requests, keeps the rest and its plan on the overview, and answers them as there', async () => {
    const { view, context, $, show, card, click } = page();
    $('app').hidden = false;
    view.state.task = { node: 'alpha', session_id: 's1' };
    $('task').hidden = false;
    $('waiting').hidden = true;
    view.state.sessions = [{
      node: 'alpha', session_id: 's1', state: 'settled', parked_on: [],
      plan_confirmation: { plan_id: 'plan-1', state: 'pending', requested_at: 1, preview: '# Plan', capabilities: { execute: true, feedback: true } },
    }];
    const mine = approval('a1');
    const other = approval('a2', { session_id: 's2' });
    show([mine, other]);
    assert.ok(card(mine).root.parentElement === $('task-requests'));
    assert.ok(card(other).root.parentElement === $('approvals'));
    assert.ok(view.state.cards.get(view.keyOf({ node: 'alpha', approval_id: 'plan-1' })).root.parentElement === $('approvals'), 'a plan is answered in the box itself');
    assert.equal($('task-requests-panel').hidden, false);
    assert.equal($('task-requests-count').textContent, '1 pending');
    assert.equal($('waiting-global-count').textContent, '3', 'Waiting on you still counts everything');

    // j and k move through the docked cards, and a allows once, as on the overview.
    const key = (name: string, target: any) => {
      let prevented = false;
      view.onKey({ key: name, target, defaultPrevented: false, ctrlKey: false, metaKey: false, altKey: false, preventDefault: () => { prevented = true; } });
      return prevented;
    };
    assert.equal(key('j', $('task-lines')), true);
    assert.ok(context.document.activeElement === card(mine).root);
    const requests: any[] = [];
    context.api = async (...args: any[]) => { requests.push(args); return { status: 200, body: { outcome: 'allow_once', decided_by: 'hub:operator' } }; };
    assert.equal(key('a', card(mine).root), true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.match(requests[0][1], /\/approvals\/a1\/decide$/);
    assert.equal(card(mine).root.className, 'card done');
    assert.ok(card(mine).root.parentElement === $('task-requests'), 'answered where it was asked');
    assert.equal($('task-requests-count').textContent, '');

    const dismiss: any = [...card(mine).root.querySelectorAll('button')].find((node: any) => node.textContent === english.t('web.card.dismiss'));
    dismiss.focus();
    await click(mine, english.t('web.card.dismiss'));
    assert.ok(context.document.activeElement === $('task-text'), 'focus returns to the box to write in');
    assert.equal($('task-requests-panel').hidden, true);

    // Leaving the task returns its requests to Waiting on you.
    const later = approval('a3');
    show([later, other]);
    assert.ok(card(later).root.parentElement === $('task-requests'));
    view.state.task = null;
    $('task').hidden = true;
    view.renderApprovals();
    assert.ok(card(later).root.parentElement === $('approvals'));
    assert.equal($('task-requests-panel').hidden, true);
  });
});

describe('resolved approval cards', () => {
  it('compacts only after confirmation, updates counts immediately and removes at 30 seconds', async () => {
    const { view, context, $, clock, show, card, click } = page();
    const request = approval();
    show([request]);
    assert.equal($('waiting-global-count').textContent, '1');
    const root = card(request).root;
    let reply!: (result: any) => void;
    context.api = () => new Promise((resolve) => { reply = resolve; });
    await click(request, english.t('web.card.allowOnce'));
    clock.now += 60_000;
    view.tick();
    assert.equal(card(request).done, false, 'a slow send remains visible');
    assert.ok(root.querySelector('pre'));
    reply({ status: 200, body: { outcome: 'allow_once', decided_by: 'hub:operator' } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(card(request).root, root, 'the result keeps the card identity');
    assert.equal(root.className, 'card done');
    assert.match(root.querySelector('.result').textContent, /Approved once/);
    assert.ok(root.querySelector('pre, details, input, fieldset, .answer') === null);
    assert.equal(root.querySelectorAll('button').length, 2);
    assert.equal($('waiting-count').textContent, '');
    assert.equal($('waiting-global-count').textContent, '');
    assert.equal($('waiting-empty').hidden, false);
    assert.equal($('favicon').getAttribute('href'), '/favicon.svg');
    assert.equal(view.state.approvals.length, 0);
    clock.now += 29_999;
    view.tick();
    assert.equal(root.isConnected, true);
    clock.now++;
    view.tick();
    assert.equal(root.isConnected, false);
    assert.equal(view.state.cards.size, 0);
  });

  it('keeps unconfirmed, failed, offline and expired requests instead of auto-dismissing them', async () => {
    for (const status of [202, 503, 500, 422, 409, 0]) {
      const { view, context, clock, show, card, click, decided } = page();
      const request = approval();
      show([request]);
      context.api = async () => ({ status, body: { error: { message: 'try again' } } });
      await click(request, english.t('web.card.allowOnce'));
      clock.now += 60_000;
      view.tick();
      assert.equal(card(request).done, false, `HTTP ${status} has no verdict`);
      assert.equal(card(request).primary.disabled, status === 202);
      decided(request);
      assert.equal(card(request).done, true, 'a later Node verdict can finish it');
    }
    const { view, clock, show, card } = page();
    const offline = approval('offline', { stale: true });
    const expired = approval('expired', { expires_at: 500 });
    show([offline, expired]);
    clock.now += 60_000;
    view.tick();
    assert.equal(card(offline).done, false);
    assert.equal(card(expired).done, false);
    assert.equal(view.state.cards.size, 2);
  });

  it('uses the same result lifecycle for permission decisions, cancellation, questions and forms', async () => {
    const cases = [
      ['approval', 'allowSession', 'allow_session'], ['approval', 'deny', 'deny'], ['approval', 'cancel', 'cancelled'],
      ['clarification', 'submit', 'answer'], ['clarification', 'skip', 'answer'],
      ['elicitation', 'submit', 'answer'], ['elicitation', 'decline', 'deny'],
    ];
    for (const [kind, label, outcome] of cases) {
      const { view, context, clock, show, card, click } = page();
      const request = approval('a1', { kind, questions: [{ header: 'Choice', question: 'Which?', options: [], multiSelect: false, freeText: 'choice', required: true }] });
      show([request]);
      const input = card(request).root.querySelector('input.other');
      if (input) input.value = 'yes';
      context.api = async (_method: string, path: string) => {
        assert.equal(path.endsWith('/cancel'), label === 'cancel');
        return { status: 200, body: { outcome, decided_by: 'hub:operator' } };
      };
      await click(request, english.t(`web.card.${label}` as any));
      assert.equal(card(request).done, true, `${kind} ${label} is resolved`);
      assert.ok(card(request).root.querySelector('fieldset, input, .answer') === null);
      clock.now += 30_000;
      view.tick();
      assert.equal(view.state.cards.size, 0);
    }
  });

  it('shows another surface’s outcome and never restarts its deadline on replay', async () => {
    const { view, context, $, clock, show, card, click, decided } = page();
    const request = approval();
    show([request]);
    context.api = async () => ({ status: 409, body: { error: { code: 'already_resolved' }, outcome: 'deny', decided_by: 'im:42' } });
    await click(request, english.t('web.card.allowOnce'));
    const root = card(request).root;
    assert.match(root.querySelector('.result').textContent, /Already resolved: Rejected, on another surface/);
    assert.equal($('waiting-count').textContent, '');
    clock.now += 20_000;
    decided(request, 'deny', 'im:42');
    clock.now += 10_000;
    view.tick();
    assert.equal(root.isConnected, false);
    decided(request, 'deny', 'im:42');
    assert.equal(view.state.cards.size, 0);
  });

  it('ignores a late HTTP success, error or unconfirmed reply after a stream verdict', async () => {
    for (const status of [200, 202, 503, 0]) {
      const { view, context, clock, show, card, click, decided } = page();
      const request = approval();
      show([request]);
      let reply!: (result: any) => void;
      context.api = () => new Promise((resolve) => { reply = resolve; });
      await click(request, english.t('web.card.allowOnce'));
      decided(request, 'deny', 'im:42');
      const root = card(request).root;
      const result = root.querySelector('.result').textContent;
      clock.now += status === 200 ? 20_000 : 30_000;
      view.tick();
      reply({ status, body: { outcome: 'allow_once', decided_by: 'hub:operator' } });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(root.querySelector('.result').textContent, result);
      clock.now += 10_000;
      view.tick();
      assert.equal(root.isConnected, false, 'neither late replies nor replay reset the deadline');
      assert.equal(view.state.cards.size, 0);
    }
  });

  it('filters stale inventories and polls, including verdicts arriving before their card', async () => {
    const { view, $, clock, timers, announcements, show, card, decided, snapshot } = page();
    const request = approval();
    const otherNode = approval('a1', { node: 'beta' });
    const next = approval('a2');
    decided(request);
    snapshot([request, otherNode, next]);
    await view.refreshAll();
    assert.equal(card(request), undefined);
    assert.ok(card(otherNode), 'identity includes the Node');
    assert.ok(card(next), 'new requests in the same Session remain open');
    assert.equal($('waiting-count').textContent, '2');
    decided(next);
    clock.now += 30_000;
    view.tick();
    while (timers.length) await timers.shift()!();
    assert.equal(card(next), undefined);
    assert.equal(view.state.cards.size, 1);
    assert.equal(announcements.length, 0, 'retired requests do not announce themselves again');
    show([request, otherNode, next]);
    assert.equal(view.state.cards.size, 1);
  });

  it('remembers a confirmed HTTP result even if an inventory already removed its card', async () => {
    const { view, context, show, card, click, snapshot } = page();
    const request = approval();
    show([request]);
    let reply!: (result: any) => void;
    context.api = () => new Promise((resolve) => { reply = resolve; });
    await click(request, english.t('web.card.allowOnce'));
    show([]);
    reply({ status: 200, body: { outcome: 'allow_once', decided_by: 'hub:operator' } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    snapshot([request]);
    await view.refreshAll();
    assert.equal(card(request), undefined, 'a stale snapshot cannot undo the HTTP verdict');
    assert.equal(view.state.approvals.length, 0);
  });

  it('keeps independent deadlines when several requests finish in succession', () => {
    const { view, $, clock, show, card, decided } = page();
    const first = approval('a1');
    const second = approval('a2');
    const pending = approval('a3');
    show([first, second, pending]);
    decided(first);
    clock.now += 10_000;
    decided(second);
    assert.equal($('waiting-count').textContent, '1');
    assert.ok($('approvals').firstElementChild === card(pending).root);
    clock.now += 20_000;
    view.tick();
    assert.equal(card(first), undefined);
    assert.equal(card(second).done, true);
    assert.equal(card(pending).done, false);
    clock.now += 10_000;
    view.tick();
    assert.equal(card(second), undefined);
    assert.equal(view.state.cards.size, 1);
    assert.equal($('waiting-count').textContent, '1');
  });

  it('offers history and early dismissal while preserving other drafts and their focus', async () => {
    const { view, $, clock, opened, show, card, decided, click, document } = page();
    const request = approval();
    const question = approval('a2', { kind: 'clarification', questions: [{ header: 'Choice', options: [], multiSelect: false }] });
    show([request, question]);
    const questionRoot = card(question).root;
    const input = questionRoot.querySelector('input.other');
    input.value = 'unfinished answer';
    input.focus();
    decided(request);
    assert.ok($('approvals').firstElementChild === questionRoot);
    assert.ok(document.activeElement === input);
    await click(request, english.t('web.card.viewSession'));
    assert.deepEqual(opened, [['alpha', 's1']]);
    await click(request, english.t('web.card.dismiss'));
    assert.equal(card(request), undefined);
    assert.ok(document.activeElement === input);
    decided(question, 'answer');
    const another = approval('a3', { kind: 'clarification', questions: [{ header: 'Next', options: [] }] });
    show([another]);
    const nextInput = card(another).root.querySelector('input.other');
    nextInput.value = 'keep this draft';
    nextInput.focus();
    clock.now += 30_000;
    view.tick();
    assert.ok(document.activeElement === nextInput);
    assert.equal(nextInput.value, 'keep this draft');
    assert.equal(card(another).done, false);
  });

  it('moves focus only out of the removed row, to an open card or the waiting heading', () => {
    for (const hasOther of [true, false]) {
      const { view, $, document, clock, show, card, decided } = page();
      const request = approval();
      const other = approval('a2');
      show(hasOther ? [request, other] : [request]);
      card(request).primary.focus();
      decided(request);
      assert.ok(document.activeElement === card(request).root, 'collapsing preserves focus within the result');
      clock.now += 30_000;
      view.tick();
      assert.ok(document.activeElement === (hasOther ? card(other).root : $('waiting-title')));
    }
  });

  it('clears overdue rows on foregrounding even if background intervals were suspended', async () => {
    const { view, $, document, Event, clock, intervals, show, card, decided, snapshot } = page();
    const request = approval();
    show([request]);
    snapshot([request]);
    view.start();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(intervals.map(({ delay }) => delay), [1_000], 'no per-card timers are added');
    decided(request);
    (document as any).hidden = true;
    clock.now += 60_000;
    document.dispatchEvent(new Event('visibilitychange'));
    assert.ok(card(request));
    (document as any).hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    assert.equal(card(request), undefined);
    assert.equal($('approvals').children.length, 0);
  });
});


describe('Markdown in Waiting on you', () => {
  it('formats plan snapshots and keeps incomplete fences and hostile markup safe', () => {
    const h = page();
    h.view.state.sessions = [{ node: 'alpha', session_id: 's-plan', plan_confirmation: {
      plan_id: 'plan-markdown', state: 'pending', requested_at: 1, capabilities: { execute: true, feedback: true },
      preview: '## 计划\n\n**注意：**保留中文格式\n\n- 父项\n  - 子项\n\n| 列 |\n| --- |\n| 值 |\n\n<img src=x onerror=alert(1)>\n\n```sh\necho "**literal**"',
    } }];
    h.view.renderApprovals();
    const root = h.$('approvals');
    assert.equal(root.querySelector('h2').textContent, '计划');
    assert.equal(root.querySelector('strong').textContent, '注意：');
    assert.equal(root.querySelector('ul ul li').textContent, '子项');
    assert.equal(root.querySelector('td').textContent, '值');
    assert.equal(root.querySelector('pre code').textContent, 'echo "**literal**"');
    assert.ok(root.querySelector('img, script') === null);
    assert.equal(root.querySelectorAll('button').length, 3);
  });

  it('formats approval descriptions without interpreting the command, path or full input', () => {
    const h = page();
    const command = 'printf "**literal** <img src=x> $HOME"';
    const request = approval('md-approval', { tool_input: { command, description: '**注意：**只清理构建目录' } });
    const write = approval('md-write', { tool_name: 'Write', tool_input: { file_path: '/work/**literal**.md', content: '# literal\n<img src=x>' } });
    h.show([request, write]);
    assert.equal(h.card(request).root.querySelector('.card-body strong').textContent, '注意：');
    assert.equal(h.card(request).root.querySelector('pre').textContent, command);
    assert.deepEqual(JSON.parse(h.card(request).root.querySelector('details pre').textContent), request.tool_input);
    assert.ok(h.card(write).root.querySelector('strong, h1, img') === null);
    assert.ok(h.card(write).root.textContent.includes('/work/**literal**.md'));
  });

  it('formats question, form and option prose while submitting the exact option label', async () => {
    const h = page();
    const label = '**literal choice**';
    const question = { header: 'Choice', question: '## 请选择\n\n> **重点**', multiSelect: false,
      options: [{ label, description: '**推荐**\n\n[文档](https://example.com)\n\n- [x] 只读状态' }] };
    const request = approval('md-question', { kind: 'clarification', questions: [question] });
    const form = approval('md-form', { kind: 'elicitation', tool_input: { server: 'booker', message: '## 表单\n\n**表单说明**\n\n- 第一项' }, questions: [question] });
    h.show([request, form]);
    const root = h.card(request).root;
    assert.equal(root.querySelector('.question-body h2').textContent, '请选择');
    assert.equal(root.querySelector('.desc strong').textContent, '推荐');
    const choice = root.querySelector('input[type=radio]');
    assert.equal(choice.value, label);
    assert.equal(root.querySelector('label').textContent, label);
    const description = h.document.getElementById(choice.getAttribute('aria-describedby'))!;
    assert.ok(description.querySelector('a')?.closest('label') === null);
    assert.equal(description.querySelector('input')?.disabled, true);
    assert.equal(h.card(form).root.querySelector('.card-body strong').textContent, '表单说明');
    assert.equal(h.card(form).root.querySelector('.card-body li').textContent, '第一项');
    choice.checked = true;
    let sent: any;
    h.context.api = async (_method: string, _path: string, body: any) => { sent = body; return { status: 202, body: {} }; };
    await h.click(request, english.t('web.card.submit'));
    assert.deepEqual(Array.from(sent.answers[0]), [label]);
  });
});

describe('plan confirmations in Waiting on you', () => {
  function showPlan(h: ReturnType<typeof page>) {
    const session = { node: 'beta', session_id: 's-plan', origin: 'terminal', state: 'settled', parked_on: [], stale: false,
      plan_confirmation: { plan_id: 'plan-12345678', turn_id: 't1', requested_at: 1, preview: '# A plan', state: 'pending', capabilities: { execute: true, feedback: true } } };
    h.view.state.nodes.push({ name: 'beta', online: true });
    h.view.state.sessions = [session];
    h.view.state.selected = 'beta';
    h.context.renderAll();
    return session;
  }

  it('keeps an out-of-scope plan in the global count and sends Execute only once while delivery is unconfirmed', async () => {
    const h = page();
    const session = showPlan(h);
    h.view.state.selected = 'alpha';
    h.context.renderAll();
    assert.equal(h.$('approvals').children.length, 0);
    assert.equal(h.$('waiting-empty').hidden, false);
    assert.equal(h.$('waiting-global-count').textContent, '1');
    h.view.state.selected = 'beta';
    h.context.renderAll();
    assert.equal(h.$('waiting-count').textContent, '1');
    assert.equal(h.document.title, '(1) Boss Agent');
    assert.match(h.$('approvals').textContent, /Plan ready for review/);
    assert.equal(h.$('waiting-empty').hidden, true);
    const requests: any[] = [];
    let answer!: (value: any) => void;
    h.context.api = (...args: any[]) => new Promise((done) => { requests.push(args); answer = done; });
    const first = h.view.respondToPlan(session, 'execute');
    await h.view.respondToPlan(session, 'execute');
    assert.equal(requests.length, 1);
    assert.match(requests[0][1], /nodes\/beta\/sessions\/s-plan\/plan$/);
    assert.equal(requests[0][2].plan_id, 'plan-12345678');
    answer({ status: 202, body: {} });
    await first;
    await h.view.respondToPlan(session, 'execute');
    assert.equal(requests.length, 1);
    h.view.onFrame({ t: 'event', node: 'beta', hub_epoch: 'epoch', seq: 2, event: { type: 'plan.resolved', session_id: 's-plan', plan_id: 'plan-12345678', outcome: 'executed' } });
    assert.equal(h.$('waiting-count').textContent, '');
    assert.match(h.$('approvals').textContent, /Plan execution started/);
  });

  it('clears a continued version on every surface and navigates to its original Session', async () => {
    const h = page();
    const session = showPlan(h);
    h.context.api = async () => ({ status: 200, body: { plan: { type: 'plan.updated', session_id: 's-plan', plan: { ...session.plan_confirmation, state: 'editing', capabilities: { execute: false, feedback: true } } } } });
    await h.view.respondToPlan(session, 'continue_planning');
    assert.equal(h.$('waiting-count').textContent, '');
    assert.equal(session.plan_confirmation.state, 'editing');
    assert.deepEqual(h.opened, [['beta', 's-plan']]);
    assert.ok(h.$('task-text') === h.document.activeElement);
  });
});

it('retains the selected skill and identity on an unconfirmed plan revision retry', async () => {
  const h = page();
  const session = { node: 'alpha', session_id: 's-plan', plan_confirmation: {
    plan_id: 'plan-12345678', state: 'pending', capabilities: { feedback: true, execute: true },
  } };
  const sent: any[] = [];
  h.context.api = async (...args: any[]) => { sent.push(args); return { status: 0, body: {} }; };
  const skill = { id: '/project/review/SKILL.md' };
  await h.view.respondToPlan(session, 'revise', '$review the plan', skill);
  await h.view.respondToPlan(session, 'revise', '$review the plan', skill);
  assert.equal(sent.length, 2); assert.equal(sent[0][3], sent[1][3]);
  assert.equal(sent[0][2].skill.id, skill.id);
});
