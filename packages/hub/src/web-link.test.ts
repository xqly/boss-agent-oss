import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import ts from 'typescript';
import { AUTH_LATE, CLOSE_UNAUTHORISED, HQ_HEADER } from './wire.js';
const { backoff, createLink, createPageFreshness, createReader } = await import(new URL('../web/logic.js', import.meta.url).href);

const webFile = (name: string) => readFileSync(new URL(`../web/${name}`, import.meta.url), 'utf8');

/** Time that passes only when told to, a timer at a time, with everything it started done before the next. */
function clock() {
  let now = 1_000;
  let last = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  return {
    now: () => now,
    setTimeout: (run: () => void, ms = 0) => { timers.set(++last, { at: now + ms, run }); return last; },
    clearTimeout: (id: number) => { timers.delete(id); },
    async pass(ms: number) {
      const end = now + ms;
      for (;;) {
        await settled();
        const [id, due] = [...timers].filter(([, timer]) => timer.at <= end).sort(([a, x], [b, y]) => x.at - y.at || a - b)[0] ?? [];
        if (!due) break;
        timers.delete(id!);
        now = due.at;
        due.run();
      }
      now = end;
    },
  };
}

/** One connection of the page's to HQ, as HQ sees it. */
class Socket extends EventTarget {
  readonly sent: any[] = [];
  closed = false;
  send(text: string) { this.sent.push(JSON.parse(text)); }
  /** The page lets go. A dead connection never says that it closed. */
  close() { this.closed = true; }
  opens() { this.dispatchEvent(new Event('open')); }
  says(frame: object) { this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(frame) })); }
  drops(code = 1006, reason = '') { this.closed = true; this.dispatchEvent(Object.assign(new Event('close'), { code, reason })); }
  get pinged() { return this.sent.filter((frame) => frame.t === 'ping').map((frame) => frame.id); }
}

describe('the page\'s stream', () => {
  function page({ pings = true } = {}) {
    const time = clock();
    const sockets: Socket[] = [];
    const frames: any[] = [];
    const seen = { hidden: false, ended: 0 };
    const link = createLink({
      open: () => { const socket = new Socket(); sockets.push(socket); return socket; },
      auth: () => ({ t: 'auth', token: 'bau_page' }), frame: (said: object) => frames.push(said),
      ended: () => { seen.ended++; }, hidden: () => seen.hidden,
      now: time.now, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout,
    });
    const hello = (socket: Socket) => {
      socket.opens();
      assert.deepEqual(socket.sent[0], { t: 'auth', token: 'bau_page' });
      socket.says({ t: 'hello', ...(pings ? { pings: true } : {}) });
    };
    link.start();
    hello(sockets[0]!);
    return { time, link, sockets, frames, seen, hello };
  }

  it('finds within a minute that its connection died with nobody told, and takes another', async () => {
    const { time, link, sockets, frames, hello } = page();
    assert.equal(link.state.live, true);
    await time.pass(27_000);
    assert.deepEqual(sockets[0]!.pinged, [1]);
    sockets[0]!.says({ t: 'pong', id: 1 });
    const heardAt = time.now();
    // From here on nothing gets through, and no close comes.
    await time.pass(29_000);
    assert.equal(sockets.length, 2, 'another is opened beside the one that does not answer');
    assert.equal(link.state.live, false);
    assert.equal(link.state.heardAt, heardAt, 'what the page shows is as old as this');
    hello(sockets[1]!);
    assert.equal(link.state.live, true);
    assert.ok(sockets[0]!.closed);
    sockets[0]!.says({ t: 'event', seq: 9 });
    sockets[0]!.drops();
    sockets[1]!.says({ t: 'event', seq: 1 });
    assert.deepEqual(frames.map(({ t, seq }) => seq ?? t), ['hello', 'hello', 1], 'only one connection is listened to');
    await time.pass(20_000);
    assert.equal(sockets.length, 2);
  });

  it('keeps a connection that was fine when the page comes back, and loses nothing of it', async () => {
    const { time, link, sockets, frames } = page();
    link.check();
    await time.pass(0);
    assert.equal(sockets.length, 2, 'the next one is not waited for');
    // Kept for the page by a sleeping phone: this proves nothing.
    sockets[0]!.says({ t: 'pong', id: 0 });
    sockets[0]!.says({ t: 'event', seq: 1 });
    assert.equal(link.state.live, false);
    sockets[0]!.says({ t: 'pong', id: 1 });
    assert.equal(link.state.live, true);
    assert.ok(sockets[1]!.closed);
    assert.deepEqual(frames.map(({ t }) => t), ['hello', 'event']);
    await time.pass(20_000);
    assert.equal(sockets.length, 2);
  });

  it('gives a frame once that came over the old connection and is sent again over the new one', async () => {
    for (const closes of [false, true]) {
      const { time, link, sockets, frames, hello } = page();
      sockets[0]!.says({ t: 'event', seq: 3 });
      link.check();
      await time.pass(0);
      sockets[0]!.says({ t: 'event', seq: 4 });
      // A phone that wakes hands over what it had kept, and then that the connection is gone.
      if (closes) sockets[0]!.drops();
      hello(sockets[1]!);
      for (const seq of [4, 5]) sockets[1]!.says({ t: 'event', seq });
      assert.deepEqual(frames.filter(({ t }) => t === 'event').map(({ seq }) => seq), [3, 4, 5]);
      // HQ lost track: it sends its newest again, numbered as they were or, after a restart, from the start.
      sockets[1]!.says({ t: 'resync', seq: 5 });
      for (const seq of [2, 3]) sockets[1]!.says({ t: 'event', seq });
      assert.deepEqual(frames.filter(({ t }) => t === 'event').map(({ seq }) => seq), [3, 4, 5, 2, 3]);
    }
  });

  it('comes back with one connection, however many reasons there are to try', async () => {
    const { time, link, sockets, hello } = page();
    sockets[0]!.drops();
    link.check();
    await time.pass(5_000);
    // The try of before the phone had a network again is as stuck as what it was to replace.
    link.check();
    assert.equal(sockets.length, 3);
    assert.ok(sockets[1]!.closed);
    hello(sockets[2]!);
    await time.pass(20_000);
    assert.equal(sockets.length, 3, 'the retry that was waiting does not open another');
  });

  it('goes on trying every few seconds while the page shows, and less often while it does not', async () => {
    const { time, sockets, seen } = page();
    sockets[0]!.drops();
    await time.pass(60_000);
    // A second, then two, four, five..., each try given ten seconds.
    assert.equal(sockets.length, 6);
    for (const socket of sockets.slice(1, -1)) assert.ok(socket.closed);
    seen.hidden = true;
    const before = sockets.length;
    await time.pass(80_000);
    assert.ok(sockets.length <= before + 3, String(sockets.length - before));
  });

  it('asks nothing of an HQ from before pings, and does not take its silence for a dead connection', async () => {
    const { time, link, sockets, hello } = page({ pings: false });
    await time.pass(600_000);
    assert.equal(sockets.length, 1);
    assert.deepEqual(sockets[0]!.pinged, []);
    link.check();
    assert.equal(sockets.length, 2, 'coming back into view, it can only take a new one');
    assert.ok(sockets[0]!.closed);
    hello(sockets[1]!);
    assert.equal(link.state.live, true);
  });

  it('stops for good when HQ says the sign-in is over', async () => {
    const { time, link, sockets, seen } = page();
    // The phone slept before the sign-in had left it: that says nothing about the sign-in.
    sockets[0]!.drops(CLOSE_UNAUTHORISED, AUTH_LATE);
    assert.equal(seen.ended, 0);
    await time.pass(1_000);
    sockets[1]!.drops(CLOSE_UNAUTHORISED, 'signed out');
    assert.equal(seen.ended, 1);
    link.check();
    await time.pass(60_000);
    assert.equal(sockets.length, 2);
  });
});

describe('reading from HQ', () => {
  /** An answer of HQ's own, which it marks; a proxy's has no mark. */
  const hqs = (body: unknown = { ok: true }, status = 200) => Response.json(body, { status, headers: { [HQ_HEADER]: '1' } });

  /** HQ behind the browser's two connections; what is asked over one that is dead is never answered. */
  function hq(answer: (path: string, way: string) => Response | Promise<Response> = () => hqs()) {
    const time = clock();
    const dead = new Set<string>();
    const asked: string[] = [];
    const reader = createReader((path: string, { credentials, signal }: { credentials: string; signal?: AbortSignal }) => {
      asked.push(`${credentials} ${path}`);
      if (!dead.has(credentials)) return Promise.resolve(answer(path, credentials));
      return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    }, { silent: () => asked.push('no answer'), now: time.now, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout });
    return { time, dead, asked, reader };
  }
  const HEALTH = '/api/v1/health';

  it('reads on over another connection when the browser\'s own died with nobody told', async () => {
    const { time, dead, asked, reader } = hq((path) => hqs({ path }));
    dead.add('same-origin');
    reader.doubt();
    const history = reader.read('/history');
    const change = reader.send('/prompt', { method: 'POST' });
    await time.pass(1_000);
    assert.deepEqual(await history, { status: 200, body: { path: '/history' } });
    assert.equal((await change).status, 200, 'a request that changes something goes where there is an answer');
    assert.deepEqual(asked, ['same-origin /history', `same-origin ${HEALTH}`, `omit ${HEALTH}`, 'omit /history', 'omit /prompt']);
    await reader.read('/next');
    assert.equal(asked.at(-1), 'omit /next', 'and so does everything after it');
  });

  it('finds out by itself, with nothing having cast doubt', async () => {
    const { time, dead, reader } = hq();
    dead.add('same-origin');
    const list = reader.read('/sessions');
    await time.pass(10_500);
    assert.deepEqual(await list, { status: 200, body: { ok: true } });
  });

  // Asking a Leader twice would have it do the work twice.
  it('never repeats a read that is only slow, whichever connection is the quicker', async () => {
    let done!: (response: Response) => void;
    const late = (ms: number) => new Promise<Response>((resolve) => { page.time.setTimeout(() => resolve(hqs()), ms); });
    const page = hq((path, way) => (path === HEALTH ? late(way === 'omit' ? 20 : 200) : new Promise((resolve) => { done = resolve; })));
    page.reader.doubt();
    const agents = page.reader.read('/agents?refresh=1', {}, { slow: true });
    await page.time.pass(60_000);
    done(hqs({ agents: [] }));
    assert.deepEqual(await agents, { status: 200, body: { agents: [] } });
    assert.ok(page.asked.length > 3, 'it did ask whether the connection works');
    assert.equal(page.asked.filter((line) => !line.endsWith(HEALTH)).length, 1);
  });

  // Without HTTP/2 each request has a connection of its own, and one can be dead beside others that work.
  it('asks again for what HQ must have answered long ago', async () => {
    let histories = 0;
    const { time, asked, reader } = hq((path) => (path === '/history' && ++histories === 1 ? new Promise(() => {}) : hqs()));
    const history = reader.read('/history');
    await time.pass(8_000);
    assert.equal(histories, 1, 'until then its Leader may be slow');
    await time.pass(12_000);
    assert.deepEqual(asked.filter((line) => line.endsWith('/history')), ['same-origin /history', 'same-origin /history']);
    assert.equal((await history).status, 200);
  });

  it('asks again over a connection that failed it, once that one works', async () => {
    let fails = true;
    const { time, dead, asked, reader } = hq((path) => (path === '/history' && fails ? Promise.reject(new TypeError('reset')) : hqs()));
    dead.add('omit');
    const history = reader.read('/history');
    await time.pass(1_000);
    fails = false;
    await time.pass(10_000);
    assert.equal(asked.filter((line) => line === 'same-origin /history').length, 2);
    assert.equal((await history).status, 200);
  });

  // The rest of the page takes 200 for the whole answer, and would wait for ever for what is not there.
  it('takes an answer that was cut short for none', async () => {
    const cut = () => new Response(new ReadableStream({ start(body) { body.enqueue(new TextEncoder().encode('{"sessions":[')); body.error(new TypeError('cut')); } }), { headers: { [HQ_HEADER]: '1' } });
    const { time, reader } = hq(cut);
    const list = reader.read('/sessions');
    await time.pass(100);
    assert.deepEqual(await list, { status: 0, body: null });
  });

  it('does not end a question that has only just been asked, however often the connection comes into doubt', async () => {
    const { time, dead, reader } = hq();
    dead.add('same-origin');
    reader.doubt();
    const health = reader.health();
    await time.pass(0);
    reader.doubt();
    await time.pass(1_000);
    assert.equal((await health).status, 200);
  });

  it('gives up in the time it was given, and says so', async () => {
    const { time, dead, asked, reader } = hq();
    dead.add('same-origin').add('omit');
    const me = reader.read('/me', {}, { within: 10_000 });
    await time.pass(10_000);
    assert.deepEqual(await me, { status: 0, body: null, late: true });
    await time.pass(10_000);
    assert.equal(asked.at(-1), 'no answer', 'the page learns that its connections are dead before what waits for them does');
  });

  // HQ's own refusal ends the sign-in: words not sent yet and all.
  it('does not take a proxy\'s refusal, for want of its cookie, for HQ\'s', async () => {
    const refusal = () => Response.json({ error: 'sign in to the proxy' }, { status: 401 });
    // One that lets anybody ask for HQ's health, as the app's own check of an address does.
    const { time, dead, asked, reader } = hq((path, way) => (way === 'omit' && path !== HEALTH ? refusal() : hqs()));
    dead.add('same-origin');
    reader.doubt();
    const health = reader.health();
    await time.pass(1_000);
    assert.equal((await health).status, 200);
    dead.clear();
    assert.equal((await reader.send('/prompt', { method: 'POST' })).status, 200);
    assert.deepEqual(asked.slice(-2), ['omit /prompt', 'same-origin /prompt'], 'HQ never saw the first');
    assert.equal((await reader.read('/me')).status, 200);
    dead.add('same-origin');
    reader.doubt();
    void reader.read('/sessions');
    await time.pass(5_000);
    assert.equal(asked.slice(asked.indexOf('omit /prompt') + 1).filter((line) => line.startsWith('omit')).length, 0, 'and nothing more goes that way');
  });

  it('sends what changes something once, also when HQ refuses it', async () => {
    const { time, dead, asked, reader } = hq((path) => (path === HEALTH ? hqs() : hqs({ error: { code: 'unauthorised' } }, 401)));
    dead.add('same-origin');
    reader.doubt();
    const signIn = reader.send('/signin', { method: 'POST' });
    await time.pass(1_000);
    assert.deepEqual(asked.filter((line) => !line.endsWith(HEALTH)), ['omit /signin']);
    assert.equal((await signIn).status, 401);
  });
});

/** boot.js in a page that has just opened, before app.js. */
function opening({ reloads = 0 } = {}) {
  const time = clock();
  const opened = time.now();
  const { document, Event: DomEvent } = parseHTML(webFile('index.html'));
  const seen = { hidden: false, reloaded: 0, asked: 0, health: async (_way: string): Promise<unknown> => ({ ok: true }) };
  Object.defineProperty(document, 'hidden', { get: () => seen.hidden });
  document.getElementById('boot')!.dataset.words = JSON.stringify({ en: { connecting: 'connecting', slow: 'slow', timedOut: 'timedOut', unreachable: 'unreachable', down: 'down', updating: 'updating' } });
  const kept = new Map<string, string>(reloads ? [['boss.hub.reloads', String(reloads)]] : []);
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value), removeItem: (key: string) => kept.delete(key) };
  const context: any = {
    document, sessionStorage: storage, localStorage: { getItem: () => null }, navigator: { onLine: true }, URL, AbortSignal: {},
    location: { host: 'hub.example.com', hash: '', reload: () => { seen.reloaded++; } },
    performance: { now: () => time.now() - opened, getEntriesByType: () => [] }, matchMedia: () => ({ matches: false }), addEventListener() {},
    fetch: (_path: string, { credentials }: { credentials: string }) => { seen.asked++; return seen.health(credentials); },
    setTimeout: time.setTimeout, clearTimeout: time.clearTimeout, setInterval() {}, clearInterval() {},
  };
  runInNewContext(`'use strict';${webFile('boot.js').replaceAll('import.meta.url', '"https://hub.example.com/boot.js"')}`, context);
  return {
    time, seen, boot: context.bossBoot, reloads: () => kept.get('boss.hub.reloads'),
    says: () => document.getElementById('boot-state')!.textContent,
    offers: () => !document.getElementById('boot-actions')!.hidden,
    /** app.js, or a module it needs, did not come. */
    appFails: () => document.querySelector('script[src$="/app.js"]')!.dispatchEvent(new DomEvent('error')),
    look(there: boolean) { seen.hidden = !there; document.dispatchEvent(new DomEvent('visibilitychange')); },
  };
}

describe('opening the page', () => {
  it('goes on trying until HQ answers, past a try that hangs', async () => {
    const page = opening();
    const given: unknown[] = [];
    let tries = 0;
    let answer: () => Promise<unknown> = () => new Promise(() => {});
    void page.boot.run(() => { tries++; return answer(); }).then((result: unknown) => given.push(result));
    await page.time.pass(4_999);
    assert.deepEqual([page.says(), page.offers()], ['connecting', false]);
    await page.time.pass(1);
    assert.deepEqual([page.says(), page.offers()], ['slow', true]);
    await page.time.pass(5_000);
    assert.equal(page.says(), 'timedOut');
    answer = async () => ({ failure: { status: 502 } });
    await page.time.pass(3_000);
    assert.deepEqual([tries, page.says(), page.offers()], [2, 'down', true]);
    answer = async () => ({ me: 'boss' });
    await page.time.pass(3_000);
    assert.deepEqual([tries, given], [3, [{ me: 'boss' }]]);
  });

  it('asks for nothing while nobody looks, and at once when the Boss is back', async () => {
    const page = opening();
    let tries = 0;
    void page.boot.run(async () => { tries++; return { failure: {} }; });
    await page.time.pass(100);
    page.look(false);
    await page.time.pass(600_000);
    assert.equal(tries, 1);
    page.look(true);
    await page.time.pass(0);
    assert.equal(tries, 2);
  });

  // A page that runs into the same fault each time would otherwise load itself in a loop.
  it('loads the page again when its scripts did not come, once HQ answers and later each time', async () => {
    const page = opening({ reloads: 2 });
    page.seen.health = async () => { throw new TypeError('no answer'); };
    page.appFails();
    await page.time.pass(30_000);
    assert.ok(page.seen.asked > 5);
    assert.equal(page.seen.reloaded, 0, 'the browser would put its own error in the page\'s place');
    page.seen.health = async () => ({ ok: true });
    await page.time.pass(3_000 + 11_999);
    assert.equal(page.seen.reloaded, 0);
    await page.time.pass(3_000);
    assert.equal(page.seen.reloaded, 1);
    assert.equal(page.reloads(), '3');
  });

  it('loads it again when HQ answers over either connection, whatever becomes of the other', async () => {
    const never = () => new Promise(() => {});
    // The page's own connection died with nobody told; a proxy lets nobody ask without its cookie.
    for (const [works, other] of [['omit', never], ['same-origin', never], ['same-origin', async () => ({ ok: false, status: 401 })]] as const) {
      const page = opening();
      page.seen.health = (way) => (way === works ? Promise.resolve({ ok: true }) : other());
      page.appFails();
      await page.time.pass(100);
      assert.equal(page.seen.reloaded, 1, works);
    }
  });
});

/** Functions of app.js, run with `names` for everything else they use. */
function lifted(functions: string[], names: Record<string, unknown>): any {
  const source = ts.createSourceFile('app.js', webFile('app.js'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const found = source.statements.filter((statement) => ts.isFunctionDeclaration(statement) && functions.includes(statement.name!.text));
  assert.equal(found.length, functions.length);
  return runInNewContext(`${found.map((statement) => statement.getText(source)).join('\n')}\n({${functions.join(',')}})`, names);
}

describe('the sign-in and what is on screen, over a line that comes and goes', () => {
  it('asks for the password only when HQ says that the sign-in has ended', async () => {
    const open = async (answers: number[]) => {
      const login = { hidden: true };
      const seen = { login, forgotten: 0, entered: [] as string[] };
      const { begin } = lifted(['begin', 'ask'], {
        state: {}, reason: null, ENTER_LIMIT: 0, hq: { doubt() {} }, t: (key: string) => key, errorText: () => '', localise: () => '', $: (id: string) => (id === 'login' ? login : {}),
        boot: { done() {}, async run(attempt: () => Promise<any>) { for (;;) { const answer = await attempt(); if (!answer.failure) return answer; } } },
        apiRequest: async (_method: string, path: string) => (path === '/api/v1/me' ? { status: answers.shift(), body: { user: { role: 'user' } } } : { status: 200, body: {} }),
        forgetToken: () => { seen.forgotten++; }, enter: (token: string) => { seen.entered.push(token); },
      });
      await begin('bau_page');
      return seen;
    };
    // No answer, a proxy with no HQ behind it, an HQ in trouble: then it answers.
    assert.deepEqual(await open([0, 502, 500, 200]), { login: { hidden: true }, forgotten: 0, entered: ['bau_page'] });
    assert.deepEqual(await open([0, 401]), { login: { hidden: false }, forgotten: 1, entered: [] });
  });

  // A proxy answers for HQ while that restarts. Taken for HQ's, it would end the catching up with nothing read.
  it('takes what a proxy says in HQ\'s place for no answer', async () => {
    for (const [answer, status] of [[{ status: 502, body: null }, 0], [{ status: 503, body: { error: { code: 'node_offline' } } }, 503]] as const) {
      let again = 0;
      const { apiRequest } = lifted(['apiRequest'], { state: { me: {} }, hq: { read: async () => answer }, readAgain: () => { again++; }, uncertainSubmissions: new Map(), t: (key: string) => key });
      assert.equal((await apiRequest('GET', '/api/v1/sessions')).status, status);
      assert.equal(again, status === 0 ? 1 : 0);
    }
  });

  /** The page's own link, reader and catching up, over connections and a clock that do as they are told. */
  function onScreen({ reads = () => true }: { reads?: (path: string) => boolean | Promise<boolean> } = {}) {
    const time = clock();
    const sockets: Socket[] = [];
    const asked: string[] = [];
    const seen = { reloaded: 0, page: 'v1' };
    const line = { hidden: true, textContent: '' };
    const quiet: any = new Proxy({}, { get: () => () => {} });
    const state: any = {
      task: { node: 'node-a', session_id: 's_1', draft: '' }, resume: null, backlog: 0, behind: null, missed: null, misses: 0, catchUps: 0, heard: 0, unheard: 0, listsRequest: 0,
      sideChats: { reread() {}, onEvent() {}, keep: (change: () => void) => change() }, shellViews: quiet,
    };
    const read = async (path: string) => {
      asked.push(path);
      if (await reads(path)) return ++state.heard > 0;
      page.readAgain();
      return false;
    };
    const hq = createReader(async () => Response.json({ page: seen.page }, { headers: { [HQ_HEADER]: '1' } }), { now: time.now, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout });
    const freshness = createPageFreshness('v1', () => hq.health(), () => {}, { reload: () => { seen.reloaded++; } });
    const page = lifted(['connect', 'returned', 'renderLink', 'onFrame', 'scheduleCatchUp', 'catchUp', 'sayBehind', 'readAgain', 'reread', 'scheduleReread'], {
      state, hq, createLink: (options: object) => createLink({ ...options, now: time.now, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout }), backoff,
      WebSocket: class { constructor() { const socket = new Socket(); sockets.push(socket); return socket; } }, streamUrl: () => '', location: {}, document: { hidden: false },
      Date: { now: time.now }, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout, LOSS_SEEN: 2_000, FIRST_LOSS_SEEN: 5_000, CATCH_UP_LIMIT: 10_000,
      $: (id: string) => (id === 'link-line' ? line : { replaceChildren() {} }), el: () => null, t: (_key: string, { time: at }: any = {}) => String(at), momentOf: (at: number) => at,
      pageFreshness: freshness, changesHistory: () => true, assistant: { state: {}, keep: (change: () => void) => change() }, taskThread: { keep: (change: () => void) => change() },
      refreshLists: () => read('lists'), refreshAll: () => read('all'), loadTask: () => read('conversation'), todos: quiet, notifications: quiet,
      ...Object.fromEntries(['scheduleHistory', 'scheduleOverview', 'scheduleRefresh', 'scheduleFeed', 'readUnread', 'syncShells', 'addToFeed', 'loadPins'].map((name) => [name, () => {}])),
    });
    state.startedAt = time.now();
    page.connect();
    let seq = 0;
    return {
      ...page, state, time, sockets, asked, seen, freshness,
      hello(socket: Socket) { socket.opens(); socket.says({ t: 'hello', hub_epoch: 'e', seq, now: time.now(), pings: true }); },
      event: (socket: Socket, more: object = {}) => socket.says({ hub_epoch: 'e', seq: ++seq, node: 'node-a', t: 'event', event: { type: 'turn.output', session_id: 's_1' }, ...more }),
      says: () => (line.hidden ? null : line.textContent),
    };
  }

  // Whatever happened meanwhile has no frame of its own: without this the page shows old work as if it were live.
  it('reads the conversation on screen again whenever it may have missed some of it', async () => {
    for (const [what, happen] of Object.entries({
      'the connection is back': async (page: any) => { page.sockets[0].drops(); await page.time.pass(1_000); page.hello(page.sockets[1]); },
      'HQ lost track': async (page: any) => page.sockets[0].says({ t: 'resync', hub_epoch: 'e', seq: 9 }),
      'its Leader is back': async (page: any) => page.event(page.sockets[0], { t: 'node.status', online: true }),
      'its Leader sends what it kept while it was away': async (page: any) => page.event(page.sockets[0], { historical: true }),
      'the page opened long before its connection was up': async () => {},
    })) {
      const page = onScreen();
      if (what.startsWith('the page')) await page.time.pass(4_000);
      page.hello(page.sockets[0]!);
      await happen(page);
      await page.time.pass(500);
      assert.equal(page.asked.filter((path: string) => path === 'conversation').length, 1, what);
    }
  });

  it('says how old it is until what it shows has been read again, and tries that until HQ answers', async () => {
    let answers = true;
    const page = onScreen({ reads: () => answers });
    page.hello(page.sockets[0]!);
    const heard = String(page.time.now());
    await page.time.pass(1_000);
    page.sockets[0]!.drops();
    answers = false;
    await page.time.pass(4_000);
    assert.equal(page.says(), heard);
    page.hello(page.sockets.at(-1)!);
    await page.time.pass(4_000);
    assert.equal(page.state.link.state.live, true);
    assert.equal(page.says(), heard, 'the connection is there, and what is on screen is still old');
    answers = true;
    await page.time.pass(8_000);
    assert.equal(page.says(), null);
    const { length } = page.asked;
    await page.time.pass(20_000);
    assert.equal(page.asked.length, length, 'once is enough');
  });

  it('does not let a slow Leader hold that up', async () => {
    const page = onScreen({ reads: (path) => (path === 'all' ? new Promise(() => {}) : true) });
    page.hello(page.sockets[0]!);
    page.sockets[0]!.drops();
    await page.time.pass(3_500);
    page.hello(page.sockets.at(-1)!);
    page.sockets.at(-1)!.says({ t: 'resync', hub_epoch: 'e', seq: 9 });
    await page.time.pass(9_000);
    assert.notEqual(page.says(), null);
    await page.time.pass(1_500);
    assert.equal(page.says(), null);
  });

  // The stream is new, and what the browser reads over died with the old one: it finds out in its own time.
  it('says how old it is when the stream is back at once, but HQ answers nothing else', async () => {
    for (const nothing of [() => new Promise<boolean>(() => {}), () => false]) {
      const page = onScreen({ reads: nothing });
      page.hello(page.sockets[0]!);
      page.sockets[0]!.drops();
      await page.time.pass(1_000);
      page.hello(page.sockets.at(-1)!);
      await page.time.pass(500);
      assert.equal(page.says(), null, 'a moment is not worth a word');
      await page.time.pass(11_000);
      assert.notEqual(page.says(), null);
    }
  });

  // On a slow network the answer can take longer than the page waits before it doubts.
  it('says nothing more once a connection it doubted has answered', async () => {
    const page = onScreen();
    page.hello(page.sockets[0]!);
    page.returned();
    await page.time.pass(3_000);
    assert.notEqual(page.says(), null);
    page.sockets[0]!.says({ t: 'pong', id: page.sockets[0]!.pinged.at(-1) });
    assert.equal(page.says(), null);
    assert.equal(page.state.behind, null, 'the next loss is told from its own time');
    assert.deepEqual(page.asked, [], 'nothing was missed');
  });

  it('takes HQ\'s new page as the Boss comes back, whether or not the connection survived', async () => {
    for (const survived of [true, false]) {
      const page = onScreen();
      page.hello(page.sockets[0]!);
      await page.time.pass(10_000);
      page.seen.page = 'v2';
      page.returned();
      void page.freshness.check(true);
      await page.time.pass(0);
      if (survived) page.sockets[0]!.says({ t: 'pong', id: page.sockets[0]!.pinged.at(-1) });
      await page.time.pass(1_000);
      assert.equal(page.seen.reloaded, 1);
    }
  });
});
