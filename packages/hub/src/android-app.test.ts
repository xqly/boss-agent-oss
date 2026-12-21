import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AndroidApp, githubRepository } from './android-app.js';
import type { AndroidOffer, AndroidPackage } from './android-app.js';
import { call, silent, startHub } from './test-harness.js';

/** The commit HQ runs, one in its history, and one built after it. */
const HQ = 'a'.repeat(40);
const OLDER = 'b'.repeat(40);
const NEWER = 'c'.repeat(40);
const inHistory = async (ancestor: string, descendant: string) => descendant === HQ && (ancestor === HQ || ancestor === OLDER);

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const LIST = 'https://api.github.com/repos/acme/boss-agent/releases?per_page=100';

interface Published {
  code: number;
  commit: string;
  apk: Buffer;
  draft?: boolean;
  /** The package its description names, when that is not the one uploaded. */
  described?: Buffer;
}

/** GitHub, as far as HQ asks it: the list of Releases, with an ETag, and each Release's two files. */
function github(releases: Published[]) {
  const asked: string[] = [];
  const files = new Map<string, Buffer | string>();
  const list = releases.map((release) => {
    const tag = `android-0.${release.code}`;
    const apk = `https://github.com/acme/boss-agent/releases/download/${tag}/boss-0.${release.code}.apk`;
    const json = `https://github.com/acme/boss-agent/releases/download/${tag}/boss-android.json`;
    const described = release.described ?? release.apk;
    files.set(apk, release.apk);
    files.set(json, JSON.stringify({ code: release.code, name: `0.${release.code}`, commit: release.commit, sha256: sha256(described), size: described.length, content: 'f'.repeat(64) }));
    return {
      tag_name: tag, draft: release.draft ?? false, prerelease: false,
      assets: [{ name: `boss-0.${release.code}.apk`, browser_download_url: apk }, { name: 'boss-android.json', browser_download_url: json }],
    };
  });
  const etag = `"${sha256(Buffer.from(JSON.stringify(list)))}"`;
  const answer = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    asked.push(url);
    if (url === LIST) {
      if (new Headers(init?.headers).get('if-none-match') === etag) return new Response(null, { status: 304 });
      return new Response(JSON.stringify(list), { status: 200, headers: { etag } });
    }
    const file = files.get(url);
    return file === undefined ? new Response('not found', { status: 404 }) : new Response(file, { status: 200 });
  }) as typeof globalThis.fetch;
  return { fetch: answer, asked };
}

function app(dir: string, fetch: typeof globalThis.fetch): AndroidApp {
  return new AndroidApp({ dir, build: { commit: HQ, dirty: false }, logger: silent, repository: async () => 'acme/boss-agent', isAncestor: inHistory, fetch });
}

const scratch = () => mkdtempSync(join(tmpdir(), 'boss-android-'));

describe('the Android app HQ offers', () => {
  it('offers the newest release built from HQ\'s own code, and asks GitHub again with its ETag', async (t) => {
    const dir = scratch();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ours = Buffer.from('the release HQ can offer');
    const remote = github([
      { code: 50, commit: NEWER, apk: Buffer.from('built after HQ') },
      { code: 47, commit: OLDER, apk: Buffer.from('a draft'), draft: true },
      { code: 45, commit: OLDER, apk: ours },
      { code: 40, commit: OLDER, apk: Buffer.from('older') },
    ]);
    const android = app(dir, remote.fetch);
    await android.check(true);
    const offered = android.offer();
    assert.equal(offered?.code, 45);
    assert.equal(offered?.name, '0.45');
    assert.deepEqual(readFileSync(offered!.path), ours);
    assert.deepEqual(readdirSync(dir).sort(), ['android.json', 'boss-0.45.apk']);
    await android.check();
    assert.equal(android.offer()?.code, 45);
    assert.equal(remote.asked.filter((url) => url.endsWith('/boss-0.45.apk')).length, 1, 'downloaded once');
  });

  it('keeps what it offers when a newer package is not the one its release describes', async (t) => {
    const dir = scratch();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const first = github([{ code: 45, commit: OLDER, apk: Buffer.from('good') }]);
    let remote = first;
    const android = app(dir, ((input, init) => remote.fetch(input, init)) as typeof fetch);
    await android.check(true);
    assert.equal(android.offer()?.code, 45);
    remote = github([
      { code: 46, commit: HQ, apk: Buffer.from('damaged on the way'), described: Buffer.from('what was built') },
      { code: 45, commit: OLDER, apk: Buffer.from('good') },
    ]);
    await android.check();
    assert.equal(android.offer()?.code, 45);
    assert.deepEqual(readFileSync(android.offer()!.path), Buffer.from('good'));
    assert.deepEqual(readdirSync(dir).sort(), ['android.json', 'boss-0.45.apk']);
  });

  it('offers what it kept after a restart without GitHub, unless the file changed', async (t) => {
    const dir = scratch();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    await app(dir, github([{ code: 45, commit: OLDER, apk: Buffer.from('kept') }]).fetch).check(true);
    const unreachable = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
    const restarted = app(dir, unreachable);
    await restarted.check(true);
    assert.equal(restarted.offer()?.code, 45);
    writeFileSync(join(dir, 'boss-0.45.apk'), 'kepT');
    const again = app(dir, unreachable);
    await again.check(true);
    assert.equal(again.offer(), null);
  });

  it('reads the GitHub remotes Git writes, and no other host', () => {
    assert.equal(githubRepository('https://github.com/acme/boss-agent.git\n'), 'acme/boss-agent');
    assert.equal(githubRepository('https://x-access-token:secret@github.com/acme/boss-agent'), 'acme/boss-agent');
    assert.equal(githubRepository('git@github.com:acme/boss-agent.git'), 'acme/boss-agent');
    assert.equal(githubRepository('ssh://git@github.com/acme/boss-agent.git'), 'acme/boss-agent');
    assert.equal(githubRepository('https://gitlab.example.com/acme/boss-agent.git'), null);
    assert.equal(githubRepository('https://github.com/acme/../boss-agent'), null);
  });
});

describe('Hub server: the Android app\'s package', () => {
  it('serves the package it offers to anyone, and health says which, not where', async (t) => {
    const dir = scratch();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bytes = Buffer.from('an Android package');
    const path = join(dir, 'boss-0.45.apk');
    writeFileSync(path, bytes);
    const offered: AndroidPackage = { code: 45, name: '0.45', commit: OLDER, sha256: sha256(bytes), size: bytes.length, path };
    const android: AndroidOffer = { offer: () => offered, start: () => {}, stop: () => {} };
    const hub = await startHub({ android });
    t.after(() => hub.stop());

    const res = await fetch(`${hub.base}/api/v1/android/app.apk`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/vnd.android.package-archive');
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="boss-0.45.apk"');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
    const head = await fetch(`${hub.base}/api/v1/android/app.apk`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(bytes.length));

    const health = await call(hub, 'GET', '/api/v1/health', { token: null });
    assert.deepEqual(health.json.android, { code: 45, name: '0.45', sha256: sha256(bytes), size: bytes.length });
    assert.equal(health.text.includes(dir), false);
  });

  it('has no package to serve when it offers none', async (t) => {
    const hub = await startHub();
    t.after(() => hub.stop());
    const res = await call(hub, 'GET', '/api/v1/android/app.apk', { token: null });
    assert.equal(res.status, 404);
    assert.equal((await call(hub, 'GET', '/api/v1/health', { token: null })).json.android, undefined);
  });
});
