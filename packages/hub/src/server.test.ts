import assert from 'node:assert/strict';
import { appendFileSync, cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { HubStore } from './store.js';
import { generateToken } from './tokens.js';
import { CLOSE_SUPERSEDED, CLOSE_UNAUTHORISED, HQ_HEADER } from './wire.js';
import {
  approvalSummary,
  call,
  connectNode,
  enrol,
  rawGet,
  refusedUpgrade,
  sessionSummary,
  sleep,
  TIMING,
  startHub,
  until,
  WEB_ROOT,
  withTimeout,
} from './test-harness.js';
import type { TestHub } from './test-harness.js';

describe('Hub server: authentication and scope', () => {
  let hub: TestHub;
  let nodeToken: string;

  before(async () => {
    hub = await startHub();
    nodeToken = enrol(hub.store, 'alpha');
  });
  after(async () => {
    await hub.stop();
  });

  it('answers /health without a token', async () => {
    const res = await call(hub, 'GET', '/api/v1/health', { token: null });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.version, 'test-version');
    assert.equal(res.json.api, 1);
    assert.equal(typeof res.json.now, 'number');
  });

  it('refuses the API with no token, or a wrong one', async () => {
    for (const token of [null, generateToken('user'), 'nonsense']) {
      const res = await call(hub, 'GET', '/api/v1/nodes', { token });
      assert.equal(res.status, 401, `token ${String(token)}`);
      assert.equal(res.json.error.code, 'unauthorised');
    }
  });

  it('refuses a Node token on the Client API as the wrong scope', async () => {
    const res = await call(hub, 'GET', '/api/v1/nodes', { token: nodeToken });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'wrong_scope');
  });

  it('answers whoami for a Node token, and only for one', async () => {
    const ok = await call(hub, 'GET', '/node/v1/whoami', { token: nodeToken });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { node: 'alpha', online: false });

    const signedIn = await call(hub, 'GET', '/node/v1/whoami');
    assert.equal(signedIn.status, 403);
    assert.equal(signedIn.json.error.code, 'wrong_scope');

    const unknown = await call(hub, 'GET', '/node/v1/whoami', { token: generateToken('node') });
    assert.equal(unknown.status, 401);
    const none = await call(hub, 'GET', '/node/v1/whoami', { token: null });
    assert.equal(none.status, 401);
  });

  it('refuses the Node link upgrade without a Node token', async () => {
    assert.equal(await refusedUpgrade(`${hub.wsBase}/node/v1`, { token: hub.token }), 403);
    assert.equal(await refusedUpgrade(`${hub.wsBase}/node/v1`), 401);
    assert.equal(await refusedUpgrade(`${hub.wsBase}/node/v1`, { token: generateToken('node') }), 401);
    assert.equal(await refusedUpgrade(`${hub.wsBase}/elsewhere`, { token: nodeToken }), 404);
  });

  // Without its mark the page takes HQ's answer for a proxy's, and has one connection less to read over.
  it('marks every API response as HQ\'s own and no-store, errors included', async () => {
    for (const [path, token] of [
      ['/api/v1/health', null],
      ['/api/v1/nodes', undefined],
      ['/api/v1/nodes', null],
      ['/api/v1/nope', undefined],
    ] as const) {
      const res = await call(hub, 'GET', path, { token });
      assert.equal(res.headers.get('cache-control'), 'no-store', `${path} with ${String(token)}`);
      assert.ok(res.headers.has(HQ_HEADER));
      assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
    }
  });
});

describe('Hub server: the web page', () => {
  let hub: TestHub;

  before(async () => {
    hub = await startHub();
  });
  after(async () => {
    await hub.stop();
  });

  it('serves index.html at / with the security headers', async () => {
    const res = await call(hub, 'GET', '/', { token: null });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
    assert.match(res.text, /<title>Boss Agent<\/title>/);
    const csp = res.headers.get('content-security-policy') ?? '';
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    // It frames the Hub's own Shell document and nothing else (ADR-0024).
    assert.match(csp, /frame-src 'self'/);
    assert.doesNotMatch(csp, /unsafe-inline/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  });

  // A restored page that was kept reads the new catalogs and shows the keys they dropped.
  it('lets no browser keep the page, its scripts or its catalogs', async () => {
    for (const path of ['/', '/app.js', '/i18n.js', '/locales/index.json', '/locales/en.json']) {
      const res = await call(hub, 'GET', path, { token: null });
      assert.equal(res.headers.get('cache-control'), 'no-store', path);
    }
  });

  // Kept for good under the wrong version, a file would stay wrong on a phone until its storage is cleared.
  it('lets a browser keep a file for good only under the version it is of', async () => {
    const root = mkdtempSync(join(tmpdir(), 'boss-web-'));
    cpSync(WEB_ROOT, root, { recursive: true });
    const own = await startHub({ webRoot: root });
    try {
      const page = async () => (await call(own, 'GET', '/', { token: null })).text;
      const named = [...(await page()).matchAll(/"(\/v\/[0-9a-f]{16}\/[^"]+)"/g)].map((match) => match[1]!);
      assert.ok(named.some((path) => path.endsWith('/app.js')) && named.some((path) => path.endsWith('/app.css')));
      for (const path of named) {
        const res = await call(own, 'GET', path, { token: null });
        assert.equal(res.status, 200, path);
        assert.match(res.headers.get('cache-control') ?? '', /immutable/, path);
      }
      const old = named.find((path) => path.endsWith('/app.css'))!;
      appendFileSync(join(root, 'app.css'), '/* changed */');
      const res = await call(own, 'GET', old, { token: null });
      assert.match(res.text, /\/\* changed \*\/$/);
      assert.equal(res.headers.get('cache-control'), 'no-store', 'the file as it is now, under a version it is not of');
      assert.ok(!(await page()).includes(old));
    } finally {
      await own.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  // A checkout fast-forward changes the page without a restart. A page a phone keeps open
  // learns that it is old only if the version moves with the files, and is written into it.
  it('writes into the page the version health reports, which moves with a page file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'boss-web-'));
    cpSync(WEB_ROOT, root, { recursive: true });
    const own = await startHub({ webRoot: root });
    try {
      const stamp = async () => /<meta name="boss-page" content="([0-9a-f]{16})" \/>/.exec((await call(own, 'GET', '/', { token: null })).text)?.[1];
      const health = async () => (await call(own, 'GET', '/api/v1/health', { token: null })).json.page as string;
      const first = await health();
      assert.match(first, /^[0-9a-f]{16}$/);
      assert.equal(await stamp(), first);
      assert.equal(await health(), first, 'nothing changed, nothing moves');
      writeFileSync(join(root, 'app.js'), `${readFileSync(join(root, 'app.js'), 'utf8')}\n// changed\n`);
      const second = await health();
      assert.notEqual(second, first);
      assert.equal(await stamp(), second);
    } finally {
      await own.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves the Shell document with a policy of its own, framed only by the page', async () => {
    const res = await call(hub, 'GET', '/shell.html', { token: null });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
    const csp = res.headers.get('content-security-policy') ?? '';
    // xterm.js fills <style> elements by text; only this document lets it.
    assert.match(csp, /style-src 'self' 'unsafe-inline'/);
    assert.equal(csp.match(/unsafe-inline/g)?.length, 1);
    assert.match(csp, /script-src 'self';/);
    assert.match(csp, /connect-src 'none'/);
    assert.match(csp, /frame-ancestors 'self'/);
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    // Every other file keeps the page's own headers.
    const script = await call(hub, 'GET', '/shell-frame.js', { token: null });
    assert.doesNotMatch(script.headers.get('content-security-policy') ?? '', /unsafe-inline/);
    assert.equal(script.headers.get('x-frame-options'), 'DENY');
  });

  it('serves the page\'s scripts, stylesheet and icons', async () => {
    for (const [path, type] of [
      ['/index.html', /^text\/html/],
      ['/app.js', /^text\/javascript/],
      ['/logic.js', /^text\/javascript/],
      ['/enrol.js', /^text\/javascript/],
      ['/markdown.js', /^text\/javascript/],
      ['/icons.js', /^text\/javascript/],
      ['/marked.js', /^text\/javascript/],
      ['/marked-cjk.js', /^text\/javascript/],
      ['/status.js', /^text\/javascript/],
      ['/sound.js', /^text\/javascript/],
      ['/shells.js', /^text\/javascript/],
      ['/shell-frame.js', /^text\/javascript/],
      ['/shell-bridge.js', /^text\/javascript/],
      ['/shell-touch.js', /^text\/javascript/],
      ['/shell-typing.js', /^text\/javascript/],
      ['/shell-frame.css', /^text\/css/],
      ['/shell-marks.woff2', /^font\/woff2/],
      ['/xterm.js', /^text\/javascript/],
      ['/xterm.css', /^text\/css/],
      ['/app.css', /^text\/css/],
      ['/favicon.svg', /^image\/svg\+xml/],
      ['/favicon-lit.svg', /^image\/svg\+xml/],
    ] as const) {
      const res = await call(hub, 'GET', path, { token: null });
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get('content-type') ?? '', type, path);
      assert.ok(res.text.length > 0, path);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
    }
  });

  it('serves every module the page\'s own scripts import', async () => {
    // A module left off the list breaks the whole page, as the import fails in the browser.
    const web = new URL('../web/', import.meta.url);
    const imported = new Set<string>();
    for (const file of readdirSync(web).filter((name) => name.endsWith('.js'))) {
      const text = readFileSync(new URL(file, web), 'utf8');
      for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*)['"]\.\/([\w.-]+\.js)['"]/g)) imported.add(match[1]!);
    }
    assert.ok(imported.has('assistant.js') && imported.has('todos.js'));
    for (const file of imported) {
      const res = await call(hub, 'GET', `/${file}`, { token: null });
      assert.equal(res.status, 200, file);
    }
  });

  it('serves the translator and the catalogs it names', async () => {
    const script = await call(hub, 'GET', '/i18n.js', { token: null });
    assert.equal(script.status, 200);
    assert.match(script.headers.get('content-type') ?? '', /^text\/javascript/);
    assert.match(script.text, /export function createTranslator/);
    const index = await call(hub, 'GET', '/locales/index.json', { token: null });
    assert.equal(index.status, 200);
    assert.equal(index.json.default, 'en');
    assert.equal(index.json.languages[0], 'en');
    for (const tag of index.json.languages as string[]) {
      const catalog = await call(hub, 'GET', `/locales/${tag}.json`, { token: null });
      assert.equal(catalog.status, 200, tag);
      assert.equal(typeof catalog.json.web, 'object', tag);
    }
    for (const path of ['/locales/xx.json', '/locales/../hub.json', '/locales/%2e%2e%2fpackage.json', '/locales/en', '/locales/EN.json', '/locales/']) {
      const res = await rawGet(hub.port, path);
      assert.equal(res.status, 404, path);
    }
  });

  it('serves nothing that is not on its list', async () => {
    for (const path of ['/../hub.json', '/%2e%2e/hub.json', '/web/app.js', '/index.html.bak', '/package.json', '/app.js/', '/APP.JS', '/node_modules/marked/package.json', '/marked.js.map']) {
      const res = await rawGet(hub.port, path);
      assert.equal(res.status, 404, path);
      assert.equal(res.body, 'not found\n', path);
    }
    const post = await call(hub, 'POST', '/', { token: null, body: {} });
    assert.equal(post.status, 404);
  });
});

describe('Hub server: an offline Node', () => {
  let hub: TestHub;
  let token: string;

  before(async () => {
    hub = await startHub();
    token = enrol(hub.store, 'beta');
  });
  after(async () => {
    await hub.stop();
  });

  it('refuses commands for it at once, and does not queue them', async () => {
    const create = await call(hub, 'POST', '/api/v1/nodes/beta/sessions', { body: { project: 'demo', prompt: 'hi' } });
    assert.equal(create.status, 503);
    assert.equal(create.json.error.code, 'node_offline');

    const decide = await call(hub, 'POST', '/api/v1/nodes/beta/approvals/abcd1234/decide', {
      body: { decision: 'allow_once', session_id: 's_x' },
    });
    assert.equal(decide.status, 503);
    assert.equal(decide.json.error.code, 'node_offline');

    const kill = await call(hub, 'POST', '/api/v1/nodes/beta/sessions/s_x/kill');
    assert.equal(kill.status, 503);
    const projects = await call(hub, 'GET', '/api/v1/nodes/beta/projects');
    assert.equal(projects.status, 503);

    const inventory = await call(hub, 'GET', '/api/v1/nodes/beta/inventory');
    assert.equal(inventory.status, 200);
    assert.equal(inventory.json.online, false);
    assert.equal(inventory.json.error, 'offline');

    const node = await connectNode(hub, 'beta', token);
    try {
      await sleep(150);
      // What the Hub asks every connecting Node, and no node.query: this one names no
      // features, as a Node older than them does not.
      assert.deepEqual(
        node.commands.map((c) => c.type),
        ['inventory.query', 'projects.query'],
        'nothing refused while it was away may arrive now',
      );
    } finally {
      await node.close();
    }
  });
});

describe('Hub server: the Node registry', () => {
  let hub: TestHub;

  before(async () => {
    hub = await startHub();
  });
  after(async () => {
    await hub.stop();
  });

  it('shows a connected Node online, with its version and pending count', async () => {
    const token = enrol(hub.store, 'gamma');
    const node = await connectNode(hub, 'gamma', token, {
      inventory: { sessions: [sessionSummary('s_1')], approvals: [approvalSummary('a1', 's_1')] },
    });
    try {
      const res = await call(hub, 'GET', '/api/v1/nodes');
      const gamma = res.json.nodes.find((n: { name: string }) => n.name === 'gamma');
      assert.equal(gamma.online, true);
      assert.equal(gamma.version, 'fake');
      assert.equal(gamma.pending, 1);
      assert.equal(typeof gamma.connected_at, 'number');

      const whoami = await call(hub, 'GET', '/node/v1/whoami', { token });
      assert.deepEqual(whoami.json, { node: 'gamma', online: true });
    } finally {
      await node.close();
    }
    await until(() => !hub.server.registry.isOnline('gamma'), 'gamma to go offline');
    const approvals = await call(hub, 'GET', '/api/v1/approvals?node=gamma');
    assert.equal(approvals.json.approvals.length, 1);
    assert.equal(approvals.json.approvals[0].stale, true, 'an Approval on an offline Node is stale');
  });

  it('closes the older connection with 4001 when the same Node connects again', async () => {
    const token = enrol(hub.store, 'delta');
    const first = await connectNode(hub, 'delta', token);
    const second = await connectNode(hub, 'delta', token);
    try {
      const closed = await withTimeout(first.closed, 'the first connection to close');
      assert.equal(closed.code, CLOSE_SUPERSEDED);
      assert.equal(second.open, true);
      assert.equal(hub.server.registry.isOnline('delta'), true, 'the older socket closing does not take the Node offline');
      const res = await call(hub, 'GET', '/api/v1/nodes');
      assert.equal(res.json.nodes.filter((n: { name: string }) => n.name === 'delta').length, 1);
    } finally {
      await first.close();
      await second.close();
    }
  });

  it('cuts a removed Node off with 4401 at the next sweep, and forgets it', async () => {
    const token = enrol(hub.store, 'epsilon');
    const node = await connectNode(hub, 'epsilon', token, {
      inventory: { sessions: [sessionSummary('s_1')], approvals: [approvalSummary('a1', 's_1')] },
    });
    try {
      assert.equal(hub.server.state.approvals('epsilon').length, 1);
      hub.store.removeNode('epsilon');
      const closed = await withTimeout(node.closed, 'the sweep to close the removed Node');
      assert.equal(closed.code, CLOSE_UNAUTHORISED);
      await until(() => !hub.server.registry.isOnline('epsilon'), 'epsilon to go offline');
      assert.equal(hub.server.state.approvals('epsilon').length, 0);
      assert.equal(hub.server.state.sessions('epsilon').length, 0);
      assert.equal(await refusedUpgrade(`${hub.wsBase}/node/v1`, { token }), 401);
    } finally {
      await node.close();
    }
  });

  it('closes a Node that says hello in another link version', async () => {
    const token = enrol(hub.store, 'zeta');
    const node = new WebSocket(`${hub.wsBase}/node/v1`, { headers: { Authorization: `Bearer ${token}` } });
    const closed = new Promise<number>((done) => node.once('close', (code) => done(code)));
    node.once('open', () => node.send(JSON.stringify({ t: 'hello', proto: 99, boss_version: 'future', gap: false })));
    assert.equal(await withTimeout(closed, 'the Hub to refuse link version 99'), 4400);
    assert.equal(hub.server.registry.isOnline('zeta'), false);
  });

  it('ignores an inventory.result that answers nobody', async () => {
    const token = enrol(hub.store, 'eta');
    const node = await connectNode(hub, 'eta', token, { inventory: { sessions: [sessionSummary('s_1')] } });
    try {
      const before = hub.server.feed.seq;
      node.send({ type: 'inventory.result', ts: Date.now(), request_id: 'r_nobody', sessions: [], approvals: [] });
      await sleep(50);
      assert.equal(hub.server.feed.seq, before, 'a stray answer never enters the feed');
      assert.equal(hub.server.state.sessions('eta').length, 1, 'nor replaces the picture');
    } finally {
      await node.close();
    }
  });
});

describe('Hub server: stopping', () => {
  it('waits for its Nodes to finish closing, so the store outlives them', async () => {
    const store = new HubStore(':memory:');
    const hub = await startHub({ store });
    const node = await connectNode(hub, 'alpha', enrol(store, 'alpha'));
    const stoppedAt = Date.now();
    await hub.stop();
    // The Node's close handler has run, and recorded when it was last seen.
    assert.equal(hub.server.registry.isOnline('alpha'), false);
    assert.ok((store.node('alpha')?.last_seen_at ?? 0) >= stoppedAt);
    store.close();
    assert.equal((await node.closed).code, 1001);
  });

  it('cuts off a Node that never answers the close', async () => {
    const store = new HubStore(':memory:');
    const hub = await startHub({ store });
    const node = await connectNode(hub, 'alpha', enrol(store, 'alpha'));
    node.socket.pause();
    const started = Date.now();
    await withTimeout(hub.stop(), 'the Hub to stop');
    assert.ok(Date.now() - started >= TIMING.closeGraceMs - 50);
    assert.equal(hub.server.registry.isOnline('alpha'), false);
    store.close();
    node.socket.resume();
    await node.closed;
  });
});
