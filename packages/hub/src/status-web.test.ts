import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { english } from '@boss/i18n';
import { parseHTML } from 'linkedom';

const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);
const statusView: any = await import(new URL('../web/status.js', import.meta.url).href);
logic.setTranslator(english);

function timers() {
  let callback = () => {};
  let active = 0;
  let interval = 0;
  return {
    set(run: () => void, ms: number) { callback = run; interval = ms; active++; return 1; },
    clear() { active--; },
    get active() { return active; },
    get interval() { return interval; },
    tick() { callback(); },
  };
}

async function settle() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

const overview = (names = ['alpha', 'beta']) => ({ status: 200, body: { nodes: names.map((name) => ({ name })), hub: { version: 'test' }, now: 1 } });
const history = (node: string | null = 'alpha', range = '24h') => ({ status: 200, body: { node, range, from: 1, to: 2, points: [] } });

describe('system status polling', () => {
  it('defaults to 24 hours, polls every minute and stops on leaving or signing out', async () => {
    const clock = timers();
    let calls = 0;
    const reader = logic.createStatusReader(
      async () => { calls++; return overview(); },
      async (node: string, range: string) => history(node, range), () => {}, clock,
    );
    reader.open();
    reader.open();
    await settle();
    assert.equal(calls, 1);
    assert.equal(clock.active, 1);
    assert.equal(clock.interval, 60_000);
    assert.equal(reader.state.target, 'alpha');
    assert.equal(reader.state.history.range, '24h');
    clock.tick();
    await settle();
    assert.equal(calls, 2);
    reader.close();
    reader.close();
    assert.equal(clock.active, 0);
    clock.tick();
    await settle();
    assert.equal(calls, 2);
    reader.open();
    await settle();
    assert.equal(clock.active, 1);
    reader.close();
  });

  it('ignores a delayed chart after switching machines or time ranges', async () => {
    const clock = timers();
    const replies: Array<(value: unknown) => void> = [];
    const requests: Array<[string, string]> = [];
    const reader = logic.createStatusReader(
      async () => overview(),
      (node: string, range: string) => {
        requests.push([node, range]);
        return new Promise((done) => replies.push(done));
      }, () => {}, clock,
    );
    reader.open();
    await settle();
    reader.select('beta', '1h');
    reader.select('alpha', '7d');
    assert.deepEqual(requests, [['alpha', '24h'], ['beta', '1h'], ['alpha', '7d']]);
    replies[2]!(history('alpha', '7d'));
    await settle();
    replies[0]!(history('alpha', '24h'));
    replies[1]!(history('beta', '1h'));
    await settle();
    assert.equal(reader.state.history.node, 'alpha');
    assert.equal(reader.state.history.range, '7d');
    assert.equal(reader.state.historyLoading, false);
    reader.close();
  });

  it('keeps the original window after failed refreshes, and clears a chart on lost access', async () => {
    let status = 200;
    let historyStatus = 200;
    const reader = logic.createStatusReader(
      async () => status === 200 ? overview() : { status, body: {} },
      async () => historyStatus === 200 ? history() : { status: historyStatus, body: {} }, () => {}, timers(),
    );
    reader.open();
    await settle();
    const original = reader.state.history;
    const info = reader.state.info;
    status = 503;
    await reader.refresh();
    assert.equal(reader.state.info, info);
    assert.equal(reader.state.history, original);
    assert.equal(reader.state.error.status, 503);
    status = 200;
    historyStatus = 504;
    await reader.refresh();
    assert.equal(reader.state.history, original);
    assert.equal(reader.state.historyError.status, 504);
    historyStatus = 404;
    await reader.refresh();
    assert.equal(reader.state.history, null);
    reader.close();
  });

  it('invalidates pending requests on close and will not overwrite a reopened view', async () => {
    const replies: Array<(value: unknown) => void> = [];
    const reader = logic.createStatusReader(
      () => new Promise((done) => replies.push(done)),
      async () => history(), () => {}, timers(),
    );
    reader.open();
    reader.close();
    reader.open();
    replies[1]!(overview(['beta']));
    await settle();
    replies[0]!(overview(['alpha']));
    await settle();
    assert.equal(reader.state.target, 'beta');
    assert.deepEqual(reader.state.info.nodes, [{ name: 'beta' }]);
    reader.close();
  });

  it('resets a removed selection, supports empty fleets, and requests Hub history only as Admin', async () => {
    let names = ['alpha', 'beta'];
    const requests: Array<[string | null, string, boolean]> = [];
    const reader = logic.createStatusReader(
      async () => overview(names),
      async (node: string | null, range: string, admin: boolean) => {
        requests.push([node, range, admin]);
        return history(node, range);
      }, () => {}, timers(),
    );
    reader.open();
    await settle();
    names = ['beta'];
    await reader.refresh();
    assert.equal(reader.state.target, 'beta');
    names = [];
    await reader.refresh();
    assert.equal(reader.state.target, null);
    assert.equal(reader.state.history, null);
    const count = requests.length;
    await reader.refresh();
    assert.equal(requests.length, count, 'an empty fleet requests no machine history');
    reader.close();
    reader.open(true);
    await settle();
    assert.deepEqual(requests.at(-1), [null, '24h', true]);
    reader.close();
  });

  it('does not overlap periodic overview requests or retry while a chart is pending', async () => {
    const clock = timers();
    let resolveOverview: (value: unknown) => void = () => {};
    let calls = 0;
    const reader = logic.createStatusReader(
      () => { calls++; return new Promise((done) => { resolveOverview = done; }); },
      () => new Promise(() => {}), () => {}, clock,
    );
    reader.open();
    clock.tick();
    void reader.refresh();
    assert.equal(calls, 1);
    resolveOverview(overview());
    await settle();
    clock.tick();
    assert.equal(calls, 1);
    reader.close();
    assert.equal(reader.state.historyLoading, false);
  });
});

function statusPage() {
  const { document } = parseHTML('<!doctype html><html lang="en"><body><div id="status"></div></body></html>');
  const originalDocument = (globalThis as any).document;
  const originalCSS = (globalThis as any).CSS;
  (globalThis as any).document = document;
  (globalThis as any).CSS = { escape: (value: string) => value.replaceAll('"', '\\"') };
  let focused: any = null;
  Object.defineProperty(document, 'activeElement', { get: () => focused });
  const create = document.createElement.bind(document);
  document.createElement = ((tag: string) => {
    const node: any = create(tag);
    node.focus = () => { focused = node; };
    if (tag === 'details') Object.defineProperty(node, 'open', {
      get: () => node.hasAttribute('open'), set: (value) => node.toggleAttribute('open', value),
    });
    if (tag === 'select') Object.defineProperty(node, 'value', {
      get: () => node.querySelector('option[selected]')?.getAttribute('value') ?? '',
      set: (value) => { for (const option of node.querySelectorAll('option')) option.toggleAttribute('selected', option.getAttribute('value') === value); },
    });
    return node;
  }) as typeof document.createElement;
  const root: any = document.getElementById('status');
  const actions: any[] = [];
  const view = statusView.createStatusView(root, {
    refresh: () => actions.push(['refresh']), details: (node: string) => actions.push(['details', node]),
    channels: (kind: string) => actions.push(['channels', kind]), select: (...args: any[]) => actions.push(['select', ...args]),
  });
  return {
    document, root, view, actions,
    close() { (globalThis as any).document = originalDocument; (globalThis as any).CSS = originalCSS; },
  };
}

function statusState(): any {
  const now = 1_800_000_000_000;
  const report = {
    sampled_at: now, host: { hostname: 'node-host', platform: 'linux', release: 'kernel', arch: 'x64', uptime_s: 30 },
    daemon: { version: 'test', runtime: 'node', started_at: now - 1000 }, agents: [],
    resources: { cpu: { usage: 0 }, cpus: 4, load: [0, 0, 0], memory: { total: 100, available: 50 }, disk: { path: '/home', total: 100, free: 50 } },
  };
  const channel = { kind: 'one', name_key: 'web.channels.title', configured: true, enabled: true, running: true, starting: false, operator: 'phone', secret_set: true, error: null };
  return {
    active: true, admin: false, loading: false, error: null, target: 'alpha', range: '24h', history: null, historyLoading: false, historyError: null,
    info: {
      now, hub: { version: 'test' }, nodes: [{ name: 'alpha', online: true, report, report_at: now }],
      channels_available: true, channels: [channel],
    },
  };
}

describe('a Leader\'s update label', () => {
  // "Already matches HQ" on a Leader whose Desk still runs the old release hides why a fix is not in effect.
  it('says the Desk update is pending once the Leader itself matches HQ', () => {
    const hub = { commit: 'b'.repeat(40), dirty: false };
    const leader = (extra: Record<string, unknown> = {}) => ({ build: { ...hub }, update: null, report: { execution: { update_pending: false } }, ...extra });
    assert.equal(logic.nodeUpdateLabel(leader(), hub), 'web.updates.current');
    assert.equal(logic.nodeUpdateLabel(leader({ report: { execution: { update_pending: true } } }), hub), 'web.updates.deskPending');
    assert.equal(logic.nodeUpdateLabel(leader({ build: { commit: 'a'.repeat(40), dirty: false }, report: { execution: { update_pending: true } } }), hub), 'web.updates.update');
    assert.equal(logic.nodeUpdateLabel(leader({ update: { stage: 'restarting' } }), hub), 'web.updates.stages.restarting');
    assert.equal(logic.nodeUpdateLabel(leader({ report: null }), hub), 'web.updates.current');
  });
});

describe('system status presentation', () => {
  it('keeps first samples, unconfigured and deliberately disabled channels out of attention', () => {
    const page = statusPage();
    try {
      const state = statusState();
      state.info.nodes[0].report.resources.cpu.usage = null;
      state.info.channels.push({ ...state.info.channels[0], kind: 'unconfigured', configured: false, enabled: false, running: false, operator: null });
      state.info.channels.push({ ...state.info.channels[0], kind: 'disabled', enabled: false, running: false, error: 'web.status.stopped' });
      assert.deepEqual(logic.statusIssues(state.info), []);
      page.view.render(state);
      assert.equal(page.root.querySelector('.status-overview').children.length, 3);
      assert.ok(page.root.querySelector('.status-issues') === null);
      assert.match(page.root.querySelector('.status-inactive > details > summary').textContent, /\(2\)/);
      assert.equal(page.root.querySelector('.status-inactive > details').open, false);
      assert.equal(page.root.querySelector('.status-channel details').open, false);
      assert.match(page.root.lastElementChild.textContent, /Resource history/);
      assert.equal(page.root.querySelectorAll('.machines tbody td.metric').length, 3);
    } finally { page.close(); }
  });

  it('shows one reason per object and links to the affected Node or channel', () => {
    const page = statusPage();
    try {
      const state = statusState();
      state.info.nodes[0].online = false;
      state.info.nodes[0].report_at -= 300_000;
      state.info.channels[0].operator = null;
      const issues = logic.statusIssues(state.info);
      assert.deepEqual(issues.map((issue: any) => issue.kind), ['node', 'channel']);
      page.view.render(state);
      const rows = page.root.querySelectorAll('.status-issues li');
      assert.equal(rows.length, 2);
      rows[0].querySelector('button').click();
      rows[1].querySelector('button').click();
      assert.deepEqual(page.actions, [['details', 'alpha'], ['channels', 'one']]);
      const sampled = page.root.querySelector('.machines tbody tr').textContent;
      page.view.render({ ...state, error: { status: 503 } });
      assert.match(page.root.textContent, /Could not refresh/);
      assert.equal(page.root.querySelector('.machines tbody tr').textContent, sampled, 'failed refreshes retain the original sample time');
    } finally { page.close(); }
  });

  it('retains disclosure state and keyboard focus through refreshes and keeps controls usable', () => {
    const page = statusPage();
    try {
      const state = statusState();
      page.view.render(state);
      const details = page.root.querySelector('[data-status-detail="channel:one"]');
      details.open = true;
      details.querySelector('summary').focus();
      page.view.render({ ...state, loading: true });
      assert.equal(page.root.querySelector('[data-status-detail="channel:one"]').open, true);
      assert.equal((page.document.activeElement as any).dataset.statusControl, 'detail:channel:one');
      const refresh = page.root.querySelector('[data-status-control="refresh"]');
      refresh.focus();
      refresh.click();
      assert.equal(page.actions.length, 0);
      page.view.render(state);
      assert.equal((page.document.activeElement as any).dataset.statusControl, 'refresh');
      page.root.querySelector('[data-status-control="refresh"]').click();
      assert.deepEqual(page.actions, [['refresh']]);
      page.root.querySelector('[data-status-detail="channel:one"]').open = false;
      page.view.render(state);
      assert.equal(page.root.querySelector('[data-status-detail="channel:one"]').open, false);
    } finally { page.close(); }
  });

  it('renders Admin summaries and Hub diagnostics using only the Admin payload', () => {
    const page = statusPage();
    try {
      const state = statusState();
      const report = state.info.nodes[0].report;
      state.admin = true;
      state.target = null;
      state.info = { now: state.info.now, hub: { version: 'test', counts: { accounts: 3, nodes: 2, online_nodes: 1 }, report: { ...report, service: report.daemon }, report_at: state.info.now, collection_failed: true } };
      page.view.render(state);
      assert.equal(logic.statusIssues(state.info, true).length, 1);
      assert.match(page.root.querySelector('.status-overview').textContent, /Accounts/);
      assert.equal(page.root.querySelector('[data-status-detail="hub-process"]').open, false);
      assert.ok(page.root.querySelector('.status-channel') === null);
      assert.ok(page.root.querySelector('[data-status-control="machine"]') === null);
      assert.doesNotMatch(page.root.textContent, /phone|Message channels/);
    } finally { page.close(); }
  });
});
