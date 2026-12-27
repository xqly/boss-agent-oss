import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import ts from 'typescript';
import { english } from '@boss/i18n';

const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);
logic.setTranslator(english);

const old = 'a'.repeat(40);
const target = 'b'.repeat(40);
const build = { commit: old, dirty: false };
const job = (stage: string, extra: Record<string, unknown> = {}) => ({
  update_id: '2c9b3a1e-7d4f-4b8a-9c1d-5e6f7a8b9c0d', from_commit: old, target_commit: target, stage, error_key: null,
  requested_by: 'boss', shared_node: false, created_at: 1, updated_at: 1, ...extra,
});
const check = (extra: Record<string, unknown> = {}) => ({
  build, branch: 'main', target: { commit: target, subject: 'merge <b>bold</b> words' }, behind: 2, current: false, shared_node: true, checked_at: 1,
  commits: [{ commit: target, subject: 'merge <b>bold</b> words' }, { commit: 'c'.repeat(40), subject: 'fix the first thing' }], ...extra,
});

async function settle() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

/** Timers run by hand. A request's own 10 s limit is told apart from the reader's schedule. */
function clock() {
  let now = 1_000_000;
  let next = 1;
  const pending = new Map<number, { at: number; ms: number; run: () => void }>();
  const scheduled = () => [...pending.entries()].filter(([, timer]) => timer.ms !== 10_000).sort(([, a], [, b]) => a.at - b.at);
  return {
    now: () => now,
    setTimeout: (run: () => void, ms: number) => { const id = next++; pending.set(id, { at: now + ms, ms, run }); return id; },
    clearTimeout: (id: number) => { pending.delete(id); },
    delays: () => scheduled().map(([, timer]) => timer.ms),
    pending: () => pending.size,
    advance: (ms: number) => { now += ms; },
    async fire(ms?: number) {
      const due = scheduled().find(([, timer]) => ms === undefined || timer.ms === ms);
      assert.ok(due, `a timer${ms === undefined ? '' : ` of ${ms} ms`} is waiting`);
      const [id, timer] = due;
      pending.delete(id);
      now = Math.max(now, timer.at);
      timer.run();
      await settle();
    },
  };
}

function reader() {
  const timers = clock();
  const routes = new Map<string, (body?: unknown) => any>();
  const sent: Array<{ method: string; path: string; body: unknown }> = [];
  let reloads = 0;
  let renders = 0;
  const updates = logic.createHubUpdateReader(
    async (method: string, path: string, body?: unknown) => {
      sent.push({ method, path, body });
      return routes.get(`${method} ${path}`)?.(body) ?? { status: 0, body: null };
    },
    () => { renders++; },
    { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, now: timers.now, reload: () => { reloads++; } },
  );
  return {
    updates, timers, sent,
    answer: (route: string, status: number, body: unknown = null) => routes.set(route, () => ({ status, body })),
    handle: (route: string, handler: () => any) => routes.set(route, handler),
    reloads: () => reloads,
    renders: () => renders,
  };
}

describe('watching a Hub update from its page', () => {
  it('does not send a queued request after the page closes', async () => {
    const r = reader();
    r.updates.open();
    r.updates.close();
    await settle();
    assert.equal(r.sent.length, 0);
    assert.equal(r.timers.pending(), 0);
  });

  it('keeps asking through the restart, backing off, then reloads once the Hub serves the target', async () => {
    const r = reader();
    r.answer('GET /api/v1/hub/update', 200, { build, supported: true, reason_key: null, update: job('installing') });
    r.updates.open();
    await settle();
    assert.equal(r.updates.state.watched, job('installing').update_id);
    assert.deepEqual(r.timers.delays(), [1_500]);
    r.answer('GET /api/v1/hub/update', 502, null);
    const delays: number[] = [];
    for (let i = 0; i < 5; i++) {
      await r.timers.fire();
      delays.push(...r.timers.delays());
    }
    assert.deepEqual(delays, [1_000, 2_000, 4_000, 5_000, 5_000], 'quick at first, then every 5 s at most');
    assert.ok(r.updates.state.unreachableSince !== null);
    assert.equal(r.updates.state.notBack, false);
    r.timers.advance(120_000);
    r.answer('GET /api/v1/hub/update', 0, null);
    await r.timers.fire();
    assert.equal(r.updates.state.notBack, true, 'two minutes without the Hub is worth saying');
    r.answer('GET /api/v1/hub/update', 200, { build: { commit: target, dirty: false }, supported: true, reason_key: null, update: job('succeeded') });
    r.answer('GET /api/v1/health', 200, { ok: true, build: { commit: old, dirty: false } });
    await r.timers.fire();
    assert.equal(r.updates.state.unreachableSince, null);
    assert.equal(r.reloads(), 0, 'not while the old build still answers');
    r.answer('GET /api/v1/health', 200, { ok: true, build: { commit: target, dirty: false } });
    await r.timers.fire();
    assert.equal(r.reloads(), 1);
    await r.updates.refresh();
    await settle();
    assert.equal(r.reloads(), 1, 'once');
  });

  it('never reloads for a job it did not watch run, and stops asking about a finished one', async () => {
    const r = reader();
    r.answer('GET /api/v1/hub/update', 200, { build: { commit: target, dirty: false }, supported: true, reason_key: null, update: job('succeeded') });
    r.updates.open();
    await settle();
    assert.equal(r.reloads(), 0);
    assert.deepEqual(r.timers.delays(), []);
    assert.equal(r.updates.state.phase, 'idle');
  });

  it('checks, confirms exactly the checked commit, and withdraws a confirmation left unanswered', async () => {
    const r = reader();
    r.answer('GET /api/v1/hub/update', 200, { build, supported: true, reason_key: null, update: null });
    r.updates.open();
    await settle();
    r.answer('POST /api/v1/hub/update/check', 200, { check: check() });
    await r.updates.check();
    assert.equal(r.updates.state.phase, 'confirm');
    assert.deepEqual(r.timers.delays(), [60_000]);
    r.updates.keep();
    assert.equal(r.updates.state.phase, 'idle');
    await r.updates.check();
    r.answer('POST /api/v1/hub/update', 202, { update: job('preparing') });
    await r.updates.confirm();
    assert.deepEqual(r.sent.filter(({ method, path }) => method === 'POST' && path === '/api/v1/hub/update').map(({ body }) => body), [{ commit: target }]);
    assert.equal(r.updates.state.phase, 'watching');
    assert.equal(r.updates.state.watched, job('preparing').update_id);
    assert.ok(r.timers.delays().includes(1_500));

    const idle = reader();
    idle.answer('GET /api/v1/hub/update', 200, { build, supported: true, reason_key: null, update: null });
    idle.updates.open();
    await settle();
    idle.answer('POST /api/v1/hub/update/check', 200, { check: check() });
    await idle.updates.check();
    await idle.timers.fire(60_000);
    assert.deepEqual([idle.updates.state.phase, idle.updates.state.check], ['idle', null]);
  });

  it('says when the Hub is current, shows a refusal, and watches an update someone else started', async () => {
    const r = reader();
    r.answer('GET /api/v1/hub/update', 200, { build, supported: true, reason_key: null, update: null });
    r.updates.open();
    await settle();
    r.answer('POST /api/v1/hub/update/check', 200, { check: check({ current: true, behind: 0, commits: [] }) });
    await r.updates.check();
    assert.deepEqual([r.updates.state.phase, r.updates.state.current], ['idle', true]);
    r.answer('POST /api/v1/hub/update/check', 409, { error: { code: 'hub_update_refused', key: 'hubUpdate.dirty', message: 'x' } });
    await r.updates.check();
    assert.equal(logic.errorText(r.updates.state.error.status, r.updates.state.error.body), english.t('hubUpdate.dirty'));
    r.answer('POST /api/v1/hub/update/check', 409, { update: job('checking'), error: { code: 'update_running', key: 'hubUpdate.running', message: 'x' } });
    await r.updates.check();
    assert.deepEqual([r.updates.state.phase, r.updates.state.watched], ['watching', job('checking').update_id]);
  });

  it('hides itself when an older Hub serves this page’s newer files', async () => {
    const r = reader();
    r.answer('GET /api/v1/hub/update', 404, { error: { code: 'not_found', message: 'no such endpoint' } });
    r.updates.open();
    await settle();
    assert.equal(r.updates.state.hidden, true);
    assert.deepEqual(r.timers.delays(), []);
  });

  for (const action of ['poll', 'check', 'confirm']) {
    it(`withdraws controls and all timers when permission is revoked during ${action}`, async () => {
      const r = reader();
      r.answer('GET /api/v1/hub/update', 200, { build, supported: true, reason_key: null, update: null });
      r.answer('POST /api/v1/hub/update/check', 200, { check: check() });
      r.updates.open();
      await settle();
      const denied = { error: { code: 'update_forbidden', message: 'denied' } };
      if (action === 'check') {
        r.answer('POST /api/v1/hub/update/check', 403, denied);
        await r.updates.check();
      } else {
        await r.updates.check();
        if (action === 'confirm') {
          r.answer('POST /api/v1/hub/update', 403, denied);
          await r.updates.confirm();
        } else {
          r.answer('GET /api/v1/hub/update', 403, denied);
          await r.updates.refresh();
        }
      }
      assert.equal(r.updates.state.open, false);
      assert.equal(r.updates.state.phase, 'idle');
      assert.equal(r.updates.state.check, null);
      assert.equal(r.updates.state.status, null);
      assert.equal(r.updates.state.error.status, 403);
      assert.equal(r.timers.pending(), 0);
      const sent = r.sent.length;
      await r.updates.check();
      await r.updates.confirm();
      assert.equal(r.sent.length, sent, 'no action may be sent after the refusal');
    });
  }

  for (const action of ['check', 'confirm']) {
    it(`ignores a ${action} reply from before leaving and returning to the page`, async () => {
      const r = reader();
      r.answer('GET /api/v1/hub/update', 200, { build, supported: true, reason_key: null, update: null });
      r.answer('POST /api/v1/hub/update/check', 200, { check: check() });
      r.updates.open();
      await settle();
      let reply!: (value: any) => void;
      const deferred = new Promise((resolve) => { reply = resolve; });
      let pending: Promise<void>;
      if (action === 'confirm') {
        await r.updates.check();
        r.handle('POST /api/v1/hub/update', () => deferred);
        pending = r.updates.confirm();
      } else {
        r.handle('POST /api/v1/hub/update/check', () => deferred);
        pending = r.updates.check();
      }
      await settle();
      r.updates.close();
      assert.equal(r.timers.pending(), 0, 'closing also releases the request timeout');
      assert.equal(r.updates.state.check, null);
      r.updates.open();
      await settle();
      reply(action === 'confirm' ? { status: 202, body: { update: job('preparing') } } : { status: 200, body: { check: check() } });
      await pending;
      await settle();
      assert.equal(r.updates.state.phase, 'idle');
      assert.equal(r.updates.state.check, null);
      assert.equal(r.updates.state.watched, null);
      assert.equal(r.timers.pending(), 0);
    });
  }

  it('ignores a health reply from a previous visit instead of reloading the reopened page', async () => {
    const r = reader();
    r.answer('GET /api/v1/hub/update', 200, { build, supported: true, reason_key: null, update: job('restarting') });
    r.updates.open();
    await settle();
    let reply!: (value: any) => void;
    r.handle('GET /api/v1/health', () => new Promise((resolve) => { reply = resolve; }));
    r.answer('GET /api/v1/hub/update', 200, { build, supported: true, reason_key: null, update: job('succeeded') });
    await r.timers.fire();
    assert.equal(r.updates.state.phase, 'reloading');
    r.updates.close();
    r.updates.open();
    await settle();
    reply({ status: 200, body: { build: { commit: target, dirty: false } } });
    await settle();
    assert.equal(r.reloads(), 0);
    assert.equal(r.timers.pending(), 0);
  });
});

/** The card and the reload button, as `app.js` draws them. */
function page(user: any = { id: 'boss', role: 'admin' }) {
  const { document, window } = parseHTML('<html><body><main><section id="admin-hub" hidden></section><section id="admin-system" hidden></section><section id="system" hidden><section id="user-hub" hidden></section></section><button id="hub-reload" hidden></button></main></body></html>');
  if (user.role === 'user') document.getElementById('system')!.hidden = false;
  let focused: any = document.body;
  Object.defineProperty(document, 'activeElement', { get: () => focused });
  // eslint-disable-next-line @typescript-eslint/no-this-alias -- The DOM fixture records the element that received focus.
  window.HTMLElement.prototype.focus = function () { focused = this; };
  const source = ts.createSourceFile('app.js', readFileSync(new URL('../web/app.js', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const names = ['el', 'clear', 'confirmation', 'showQuestion', 'renderHubUpdate', 'renderHubReload', 'refreshHubPermission'];
  const functions = source.statements.filter((node) => ts.isFunctionDeclaration(node) && names.includes(node.name!.text));
  assert.equal(functions.length, names.length);
  const calls: string[] = [];
  const hubUpdates = {
    state: {
      open: true, hidden: false, status: { build, supported: true, reason_key: null, update: null } as any, check: null as any, phase: 'idle',
      error: null as any, current: false, unreachableSince: null as number | null, notBack: false, watched: null,
    },
    check: () => { calls.push('check'); },
    confirm: () => { calls.push('confirm'); },
    keep: () => { calls.push('keep'); },
    open: () => { hubUpdates.state.open = true; calls.push('open'); },
    close: () => { hubUpdates.state.open = false; calls.push('close'); },
    refresh: () => { calls.push('refresh'); },
  };
  const state = { me: user, hubPermissionRequest: 0, hubBuild: build as any };
  const pageFreshness = { state: { stale: false } };
  const context = {
    document, window, state, hubUpdates, pageFreshness, $: (id: string) => document.getElementById(id),
    api: async (): Promise<any> => ({ status: 200, body: { user } }), canUpdateHub: logic.canUpdateHub,
    t: (key: any, params?: any) => english.t(key, params), errorText: logic.errorText, formatAgo: logic.formatAgo, Date, reveal: () => {},
  };
  const api = runInNewContext(`${functions.map((node) => node.getText(source)).join('\n')}\n({ renderHubUpdate, renderHubReload, refreshHubPermission });`, context);
  const root = document.getElementById(user.role === 'admin' ? 'admin-hub' : 'user-hub')!;
  return { ...api, document, window, root, hubUpdates, pageFreshness, state, calls, context };
}

describe('the Hub update card', () => {
  it('offers the same update flow on an authorized User’s System status page', () => {
    const p = page({ id: 'ann', role: 'user', permissions: { update: true } });
    p.renderHubUpdate();
    assert.equal(p.root.hidden, false);
    assert.equal(p.document.getElementById('admin-hub')!.hidden, true);
    p.root.querySelector('[data-role="hub-update"]')!.dispatchEvent(new p.window.Event('click'));
    assert.deepEqual(p.calls, ['check']);
    p.document.getElementById('system')!.hidden = true;
    p.renderHubUpdate();
    assert.equal(p.root.hidden, true);
  });

  it('defaults a User without an explicit grant to no update controls, including on older Hubs', () => {
    for (const permissions of [undefined, { update: false }]) {
      const p = page({ id: 'ann', role: 'user', permissions });
      p.renderHubUpdate();
      assert.equal(p.root.hidden, true);
      assert.equal(p.root.children.length, 0);
    }
  });

  it('shows a translated refusal without any update or confirmation buttons after revocation', () => {
    const p = page({ id: 'ann', role: 'user', permissions: { update: true } });
    p.hubUpdates.state.error = { status: 403, body: { error: { code: 'update_forbidden', message: 'denied' } } };
    p.renderHubUpdate();
    assert.equal(p.root.querySelectorAll('button').length, 0);
    assert.equal(p.root.textContent, english.t('web.apiError.update_forbidden'));
  });

  it('rereads grants and revocations with the same signed-in account', async () => {
    const p = page({ id: 'ann', role: 'user' });
    p.hubUpdates.state.open = false;
    p.context.api = async () => ({ status: 200, body: { user: { id: 'ann', role: 'user', permissions: { update: true } } } });
    await p.refreshHubPermission();
    assert.deepEqual(p.calls, ['open']);
    assert.equal(p.root.hidden, false);
    p.context.api = async () => ({ status: 200, body: { user: { id: 'ann', role: 'user', permissions: { update: false } } } });
    await p.refreshHubPermission();
    assert.deepEqual(p.calls, ['open', 'close']);
    assert.equal(p.root.hidden, true);
  });

  it('resumes a known grant while the Hub is unreachable, and still withdraws it on a fresh revocation', async () => {
    const p = page({ id: 'ann', role: 'user', permissions: { update: true } });
    p.hubUpdates.state.open = false;
    p.context.api = async () => ({ status: 0, body: null });
    await p.refreshHubPermission();
    assert.deepEqual(p.calls, ['open']);
    assert.equal(p.hubUpdates.state.open, true);
    p.context.api = async () => ({ status: 200, body: { user: { id: 'ann', role: 'user', permissions: { update: false } } } });
    await p.refreshHubPermission();
    assert.deepEqual(p.calls, ['open', 'close']);
    assert.equal(p.root.hidden, true);
  });

  it('ignores an account reply superseded by a later visit or another account', async () => {
    const p = page({ id: 'ann', role: 'user' });
    let reply!: (value: any) => void;
    p.context.api = () => new Promise((resolve) => { reply = resolve; });
    const first = p.refreshHubPermission();
    p.context.api = async () => ({ status: 200, body: { user: { id: 'ann', role: 'user', permissions: { update: false } } } });
    await p.refreshHubPermission();
    reply({ status: 200, body: { user: { id: 'ann', role: 'user', permissions: { update: true } } } });
    await first;
    assert.equal(p.state.me.permissions.update, false);
    assert.deepEqual(p.calls, ['close']);
    p.context.api = () => new Promise((resolve) => { reply = resolve; });
    const other = p.refreshHubPermission();
    p.state.me = { id: 'bob', role: 'user' };
    reply({ status: 200, body: { user: { id: 'ann', role: 'user', permissions: { update: true } } } });
    await other;
    assert.equal(p.state.me.id, 'bob');
    assert.deepEqual(p.calls, ['close']);
  });

  it('shows the running build, and confirms with both commits, what changed and what stays behind', () => {
    const p = page();
    p.renderHubUpdate();
    assert.equal(p.root.hidden, false);
    assert.match(p.root.textContent!, /Running aaaaaaaaaaaa/);
    p.root.querySelector('[data-role="hub-update"]')!.dispatchEvent(new p.window.Event('click'));
    assert.deepEqual(p.calls, ['check']);
    Object.assign(p.hubUpdates.state, { phase: 'confirm', check: check() });
    p.renderHubUpdate();
    const confirm = p.root.querySelector('.confirm-row')!;
    assert.ok(p.document.activeElement === confirm.querySelector('[data-role="keep"]'), 'the question takes focus to its safe answer');
    p.renderHubUpdate();
    assert.ok(p.document.activeElement === p.root.querySelector('.confirm-row [data-role="keep"]'), 'a redraw keeps it there');
    assert.equal(confirm.tagName, 'DIV');
    assert.match(confirm.textContent!, /Update HQ from aaaaaaaaaaaa to bbbbbbbbbbbb\? 2 new commits:/);
    assert.equal(p.root.querySelectorAll('.hub-commits li').length, 2);
    assert.match(p.root.querySelector('.hub-commits')!.textContent!, /merge <b>bold<\/b> words/);
    assert.ok(p.root.querySelector('.hub-commits b') === null, 'a subject is text, never markup');
    assert.ok(confirm.textContent!.includes(english.t('web.hubUpdate.sharedNodeLegacy')), 'a shared checkout says what stays behind');
    assert.doesNotMatch(confirm.textContent!, /switches it to main/);
    assert.equal(p.root.querySelector('[data-role="hub-update"]')!.hasAttribute('disabled'), true, 'one question at a time');
    confirm.querySelector('[data-role="confirm"]')!.dispatchEvent(new p.window.Event('click'));
    confirm.querySelector('[data-role="keep"]')!.dispatchEvent(new p.window.Event('click'));
    assert.deepEqual(p.calls, ['check', 'confirm', 'keep']);
    Object.assign(p.hubUpdates.state, { check: check({ shared_node: false, branch: 'feature', behind: 25 }) });
    p.renderHubUpdate();
    assert.doesNotMatch(p.root.textContent!, /pnpm update:services/);
    assert.match(p.root.textContent!, /on feature\. Updating switches it to main and keeps feature/);
    assert.match(p.root.textContent!, /…and 23 more/);
    Object.assign(p.hubUpdates.state, { phase: 'idle', check: null });
    p.renderHubUpdate();
    assert.ok(p.document.activeElement === p.root.querySelector('[data-role="hub-update"]'), 'and gives it back when the question closes');
  });

  it('offers a page a reload once HQ serves other files than it came from, and not for a build alone', () => {
    const p = page();
    p.renderHubReload();
    const button = p.document.getElementById('hub-reload')!;
    assert.equal(button.hidden, true);
    p.state.hubBuild = { commit: target, dirty: false };
    p.renderHubReload();
    assert.equal(button.hidden, true, 'a restart that changed no page file');
    p.pageFreshness.state.stale = true;
    p.renderHubReload();
    assert.equal(button.hidden, false);
  });
});

/** A page's freshness, with HQ's health answered by hand. */
function freshness(own: string | null, { busy = false } = {}) {
  const store = new Map<string, string>();
  let served: { status: number; body: any } = { status: 200, body: { ok: true, page: 'v1' } };
  let reloads = 0;
  let changes = 0;
  let asked = 0;
  const reader = logic.createPageFreshness(own, async (method: string, path: string) => {
    asked++;
    assert.equal(`${method} ${path}`, 'GET /api/v1/health');
    return served;
  }, () => { changes++; }, {
    reload: () => { reloads++; },
    storage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); } },
    busy: () => busy,
  });
  return {
    reader, store,
    serve: (page: string | null, status = 200) => { served = { status, body: page === null ? { ok: true } : { ok: true, page } }; },
    setBusy: (value: boolean) => { busy = value; },
    reloads: () => reloads, changes: () => changes, asked: () => asked,
  };
}

// A phone's app keeps its page for days and has no reload of its own: unless the page
// notices that HQ serves another, the phone shows an old page while the browser shows the new.
describe('a page following the files HQ serves', () => {
  it('reloads itself, as it opens or comes back, once HQ serves another page', async () => {
    const f = freshness('v1');
    await f.reader.check(true);
    assert.equal(f.reloads(), 0);
    assert.equal(f.reader.state.stale, false);
    f.serve('v2');
    await f.reader.check(true);
    assert.equal(f.reloads(), 1);
    assert.equal(f.reader.state.stale, true);
  });

  it('only offers the reload while the page is in use', async () => {
    const f = freshness('v1');
    f.serve('v2');
    await f.reader.check(false);
    assert.equal(f.reloads(), 0);
    assert.equal(f.reader.state.stale, true);
    assert.equal(f.changes(), 1);
  });

  it('keeps what the Boss is in the middle of, and reloads on a later return', async () => {
    const f = freshness('v1', { busy: true });
    f.serve('v2');
    await f.reader.check(true);
    assert.equal(f.reloads(), 0);
    assert.equal(f.reader.state.stale, true);
    f.setBusy(false);
    await f.reader.check(true);
    assert.equal(f.reloads(), 1);
  });

  it('does not reload again when a reload brought the same page back', async () => {
    const f = freshness('v1');
    f.serve('v2');
    await f.reader.check(true);
    assert.equal(f.reloads(), 1);
    // The reload came back with the old page: something between keeps a copy.
    const again = logic.createPageFreshness('v1', async () => ({ status: 200, body: { page: 'v2' } }), () => {}, {
      reload: () => { throw new Error('reloaded in a loop'); },
      storage: { getItem: (key: string) => f.store.get(key) ?? null, setItem: (key: string, value: string) => { f.store.set(key, value); }, removeItem: (key: string) => { f.store.delete(key); } },
    });
    await again.check(true);
    assert.equal(again.state.stale, true, 'it still offers the reload');
    // A newer page still gets its own reload.
    f.serve('v3');
    await f.reader.check(true);
    assert.equal(f.reloads(), 2);
  });

  it('goes by nothing when HQ does not answer or does not say', async () => {
    const f = freshness('v1');
    f.serve(null);
    await f.reader.check(true);
    f.serve('v2', 503);
    await f.reader.check(true);
    assert.equal(f.reloads(), 0);
    assert.equal(f.reader.state.stale, false);
    const unstamped = freshness(null);
    unstamped.serve('v2');
    await unstamped.reader.check(true);
    assert.equal(unstamped.asked(), 0, 'a page with no version of its own does not ask');
  });

  // HQ is away for a moment because it is being updated, which is when it has a new page.
  it('reloads for a return that HQ gave no answer to, once it does', async () => {
    const f = freshness('v1');
    f.serve('v2', 503);
    await f.reader.check(true);
    f.serve('v2');
    await f.reader.check(false);
    assert.equal(f.reloads(), 1);
    f.serve('v3');
    await f.reader.check(false);
    assert.equal(f.reloads(), 1, 'the return is over');
  });

  it('asks once for checks that come together, and reloads if any of them was a return', async () => {
    const f = freshness('v1');
    f.serve('v2');
    await Promise.all([f.reader.check(false), f.reader.check(true), f.reader.check(false)]);
    assert.equal(f.asked(), 1);
    assert.equal(f.reloads(), 1);
  });
});
