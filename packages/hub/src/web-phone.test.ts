import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { english } from '@boss/i18n';

const { leaderLines, phoneGroups, projectLines, setTranslator } = await import(new URL('../web/logic.js', import.meta.url).href);
const { createLayers } = await import(new URL('../web/layers.js', import.meta.url).href);
setTranslator(english);

const NOW = 1_900_000_000_000;
const DAY = 86_400_000;

const session = (id: string, more: Record<string, unknown> = {}): any => ({
  node: 'node-a', session_id: id, project: 'app', cwd: '/srv/app', runtime_state: 'settled', state: 'settled', detail: null,
  created_at: NOW - 60_000, last_activity_at: NOW - 60_000, last_turn: { at: NOW - 60_000, text: 'Done.' }, unread_result: null,
  parked_on: [], waiting_on: [], background: null, ...more,
});
const request = (id: string, more: Record<string, unknown> = {}): any => ({
  node: 'node-a', approval_id: `ap_${id}`, session_id: id, project: 'app', cwd: '/srv/app', kind: 'approval', tool_name: 'Bash', tool_input: { command: 'ls' },
  requested_at: NOW - 30_000, expires_at: NOW + 600_000, ...more,
});
/** The groups as `{name: ['s_1', …]}`. `pinned` are the ids of node-a's, in order. */
const listed = (sessions: any[], requests: any[] = [], others: any[] = [], pinned: string[] = []) => {
  const known = (node: string, id: string) => [...sessions, ...others].find((entry) => entry.node === node && entry.session_id === id);
  const pins = new Map(pinned.map((id) => [`node-a\u0000${id}`, known('node-a', id)]));
  return Object.fromEntries(phoneGroups(sessions, requests, { now: NOW, known, pins })
    .map((group: any) => [group.name, group.rows.map((row: any) => row.session.session_id)]));
};

describe("a phone's list of Interns", () => {
  it('gives every request that waits on the Boss a row, whatever the page knows of its Intern', () => {
    const sessions = [session('s_1', { runtime_state: 'parked' }), session('s_2', { runtime_state: 'working' }), session('s_4', { unread_result: 'r_4' })];
    const side = session('s_3', { side_of: 's_2' });
    const requests = [
      request('s_1', { requested_at: NOW - 40_000 }),
      // A side chat's is its Intern's, and an Intern with both is listed once.
      request('s_3', { requested_at: NOW - 20_000 }),
      // Its Leader has not named these Sessions yet; one of them has the id of another Leader's.
      request('s_9', { kind: 'question', questions: [{ question: 'Which one?' }], requested_at: NOW - 10_000 }),
      request('s_4', { node: 'node-b', requested_at: NOW - 5_000 }),
      // No longer answerable: it stands after those that are, and still stands.
      request('s_5', { stale: true, requested_at: NOW - 1_000 }),
    ];
    const groups = phoneGroups(sessions, requests, { now: NOW, known: (node: string, id: string) => [...sessions, side].find((entry) => entry.node === node && entry.session_id === id) });
    const [waiting] = groups;
    assert.equal(waiting.name, 'waiting');
    assert.deepEqual(waiting.rows.map((row: any) => [row.session.node, row.session.session_id]),
      [['node-b', 's_4'], ['node-a', 's_9'], ['node-a', 's_2'], ['node-a', 's_1'], ['node-a', 's_5']]);
    assert.deepEqual(waiting.rows.flatMap((row: any) => row.requests.map((entry: any) => entry.approval_id)).sort(), requests.map((entry) => entry.approval_id).sort());
    // The other Leader's request is not this Leader's Intern's.
    assert.deepEqual(groups.slice(1).map((group: any) => [group.name, group.rows.length]), [['unread', 1]]);
  });

  it('puts each Intern with what it needs of the Boss', () => {
    assert.deepEqual(listed([
      session('s_plan', { plan_confirmation: { state: 'pending', requested_at: NOW - 1_000 } }),
      session('s_recovery', { recovery: { status: 'needs_confirmation' } }),
      // Parked, with its request not in the page's list: it still waits on the Boss.
      session('s_parked', { runtime_state: 'parked', parked_on: ['ap_gone'] }),
      session('s_report', { unread_result: 'r_1', last_activity_at: NOW - 9 * DAY }),
      session('s_working', { runtime_state: 'working', last_activity_at: NOW - 9 * DAY }),
      session('s_background', { background: { known: true, tasks: 1, scheduled: 0 } }),
      session('s_scheduled', { background: { known: true, tasks: 0, scheduled: 1 } }),
      session('s_idle'),
      session('s_quiet', { last_activity_at: NOW - 3 * DAY }),
      session('s_gone', { runtime_state: 'exited' }),
    ]), {
      waiting: ['s_plan', 's_parked', 's_recovery'],
      unread: ['s_report'],
      working: ['s_background', 's_working'],
      idle: ['s_idle', 's_scheduled'],
      quiet: ['s_quiet'],
      exited: ['s_gone'],
    });
  });

  it('keeps what waits on the Boss before the pinned ones, whether it is pinned or not', () => {
    const sessions = [
      session('s_idle'), session('s_gone', { runtime_state: 'exited' }), session('s_report', { unread_result: 'r_1' }), session('s_working', { runtime_state: 'working' }),
      session('s_asked', { runtime_state: 'parked' }), session('s_plan', { plan_confirmation: { state: 'pending', requested_at: NOW - 9_000 } }), session('s_host'),
    ];
    const side = session('s_side', { side_of: 's_host' });
    assert.deepEqual(listed(sessions, [request('s_asked'), request('s_side', { requested_at: NOW - 20_000 })], [side], ['s_host', 's_plan', 's_report', 's_asked', 's_gone']), {
      waiting: ['s_plan', 's_host', 's_asked'],
      pinned: ['s_report', 's_gone'],
      working: ['s_working'],
      idle: ['s_idle'],
    });
  });
});

/** The browser's history as Chromium keeps it: `back()` and an address from outside are heard later, and a step pushed drops those ahead of it. */
function phone(address = '', { active = true, saved = null as any } = {}) {
  const steps: Array<{ state: any; address: string }> = saved?.steps ?? [{ state: null, address }];
  let at = saved?.at ?? 0;
  const layers: { value?: any } = {};
  const followed: string[] = [];
  const told: boolean[] = [];
  const hashOf = (text: string) => (text.includes('#') ? text.slice(text.indexOf('#')) : '');
  const wait: Array<() => void> = [];
  const location = { get hash() { return hashOf(steps[at]!.address); } };
  const heard = () => { if (!layers.value.arrived()) followed.push(location.hash); };
  const go = (by: number) => wait.push(() => {
    if (at + by < 0 || at + by >= steps.length) return;
    const before = location.hash;
    at += by;
    heard();
    if (location.hash !== before) heard();
  });
  const history = {
    get state() { return steps[at]!.state; },
    pushState: (state: any, _title: string, next?: string) => { steps.splice(at + 1, Infinity, { state: structuredClone(state), address: next ?? steps[at]!.address }); at++; },
    replaceState: (state: any, _title: string, next?: string) => { steps[at] = { state: structuredClone(state), address: next ?? steps[at]!.address }; },
    back: () => go(-1),
    go,
  };
  layers.value = createLayers({
    history, location, active: () => active, tell: (can: boolean) => told.push(can),
    list: () => ({ state: { view: 'list' }, address: '/' }), isList: (hash: string) => hash === '',
  });
  layers.value.start();
  return {
    layers: layers.value, history: layers.value.history, followed, steps,
    get hash() { return location.hash; },
    get can() { return told.at(-1); },
    /** Whatever the browser and the page still have to do. */
    async settle() {
      for (let turns = 0; turns < 4; turns++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        while (wait.length) wait.shift()!();
      }
    },
    async back() { followed.length = 0; go(-1); await this.settle(); },
    async outside(next: string) { followed.length = 0; steps.splice(at + 1, Infinity, { state: null, address: next }); at++; heard(); heard(); await this.settle(); },
    reload: () => phone('', { active, saved: { steps, at } }),
  };
}

describe("a phone's rows for Leaders and Projects", () => {
  const counts = (states: object, details: object = {}) => ({ total: 9, states, details, stale: 0 });
  const tones = (parts: any[]) => parts.flatMap((part) => part.parts ?? [part]).map((part) => part.tone).filter(Boolean);
  const texts = (lines: any[]) => lines.flat().map((part) => part.text);
  const hubBuild = { commit: 'b'.repeat(40), dirty: false };
  const leader = (more: object) => ({ name: 'node-a', online: true, build: hubBuild, update: null, update_supported: true, report: null, sessions: counts({}), ...more });

  it('say who waits on the Boss, whether the Leader is there, and why its update failed', () => {
    const [state, , version, ...trouble] = leaderLines(leader({
      online: false, last_seen_at: NOW - DAY, build: { commit: 'a'.repeat(40), dirty: false }, update: { stage: 'failed', error_key: 'nodeUpdate.dirty' },
      sessions: counts({ parked: 2, working: 1, exited: 4 }, { failed: 1 }),
    }), { now: NOW, hubBuild });
    assert.deepEqual(tones(state), ['offline', 'attention', 'busy', 'error']);
    assert.deepEqual([tones(version), texts(trouble)], [['error'], [english.t('nodeUpdate.dirty')]]);
    // One update that failed is behind it once the Leader runs what HQ does.
    const well = leaderLines(leader({ update: { stage: 'failed', error_key: 'nodeUpdate.dirty' } }), { now: NOW, hubBuild });
    assert.deepEqual([tones(well.flat()), texts(well).includes(english.t('nodeUpdate.dirty'))], [['online'], false]);
  });

  it('say of a Repository which of its Leaders is away, and who waits on the Boss in it', () => {
    const group = { repository: 'owner/app', sessions: counts({ parked: 1, settled: 2, exited: 3 }), last_activity_at: NOW };
    const members = ['node-a', 'node-b'].map((node) => ({ node, name: 'app', cwd: '/srv/app', repository: 'owner/app', branch: 'main' }));
    const [line] = projectLines({ group, members, nodes: ['node-a', 'node-b'] }, { now: NOW, up: (node: string) => node === 'node-a' });
    assert.match(line[0].text, new RegExp(`^node-a.*${english.t('web.newTask.offlineNode', { node: 'node-b' }).replace(/[()]/g, '\\$&')}$`));
    assert.deepEqual([tones(line), line[1].parts.map((part: any) => part.text).join('')],
      [['attention'], english.t('web.sessions.ofThem', { interns: `${english.t('web.sessions.title')} 3`, detail: `${english.t('common.state.parked')} 1` })]);
  });
});

describe('Back on a phone', () => {
  it('closes what lies over the page first, and then goes to the page before', async () => {
    const page = phone();
    assert.equal(page.can, false, 'at the whole list Back leaves the app');
    page.history.pushState({}, '', '#task=1');
    const closed: string[] = [];
    page.layers.opened('panel', () => closed.push('panel'));
    await page.back();
    assert.deepEqual([closed, page.hash, page.followed], [['panel'], '#task=1', []]);
    await page.back();
    assert.deepEqual([page.hash, page.followed.at(-1), page.can], ['', '', false]);
  });

  it('needs no press for a layer closed by its own button, nor for one a page was opened from', async () => {
    const page = phone();
    page.history.pushState({}, '', '#task=1');
    page.layers.opened('panel', () => {});
    page.layers.closed('panel');
    await page.settle();
    assert.deepEqual([page.hash, page.followed], ['#task=1', []]);
    page.layers.opened('menu', () => {});
    page.layers.closed('menu');
    page.history.pushState({}, '', '#help');
    await page.settle();
    assert.equal(page.hash, '#help');
    await page.back();
    assert.equal(page.hash, '#task=1');
    await page.back();
    assert.deepEqual([page.hash, page.can], ['', false]);
  });

  it('takes a file away before the side chat it was opened from, and one step for each', async () => {
    const page = phone();
    page.history.pushState({}, '', '#task=1');
    const closed: string[] = [];
    page.layers.opened('side', () => closed.push('side'));
    page.history.pushState({ bossFile: { depth: 1 } }, '', '#files=1');
    await page.back();
    assert.deepEqual([page.hash, page.followed.at(-1), closed], ['#task=1', '#task=1', []]);
    await page.back();
    assert.deepEqual([page.hash, closed], ['#task=1', ['side']]);
    // From a menu that closes only after the file has opened, there is no press to spare either.
    page.layers.opened('menu', () => {});
    page.history.pushState({ bossFile: { depth: 1 } }, '', '#files=2');
    page.layers.closed('menu');
    await page.settle();
    await page.back();
    assert.deepEqual([page.hash, page.followed.at(-1)], ['#task=1', '#task=1']);
    await page.back();
    assert.equal(page.hash, '');
  });

  it('leads to the list first from a conversation opened from outside, as a notification does', async () => {
    const page = phone('#task=1');
    assert.equal(page.can, true);
    await page.back();
    assert.deepEqual([page.hash, page.can], ['', false]);
    page.history.pushState({}, '', '#todos');
    let menu = true;
    page.layers.opened('menu', () => { menu = false; });
    await page.outside('#task=2');
    assert.deepEqual([page.hash, menu, page.can], ['#task=2', false, true]);
    await page.back();
    assert.equal(page.hash, '');
  });

  it('finds no layer open after a reload, and keeps the pages under it', async () => {
    const page = phone();
    page.history.pushState({}, '', '#task=1');
    page.layers.opened('panel', () => {});
    const again = page.reload();
    await again.settle();
    assert.equal(again.hash, '#task=1');
    await again.back();
    assert.deepEqual([again.hash, again.can], ['', false]);
  });

  it("puts a created conversation where its new one's page was", async () => {
    const page = phone();
    page.history.pushState({}, '', '#new');
    page.layers.finish();
    page.history.pushState({}, '', '#task=3');
    await page.back();
    assert.equal(page.hash, '');
  });
});
