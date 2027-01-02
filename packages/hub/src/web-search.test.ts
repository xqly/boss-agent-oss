import assert from 'node:assert/strict';
import { afterEach, beforeEach, it, mock } from 'node:test';
import { parseHTML } from 'linkedom';
import { english } from '@boss/i18n';
import { createFinder } from '@boss/protocol';

const { setTranslator } = await import(new URL('../web/logic.js', import.meta.url).href);
const { createSearch, marked, searchLines } = await import(new URL('../web/search.js', import.meta.url).href);
setTranslator(english);

/**
 * Searching the Interns on the page (ADR-0061). What is guarded: an answer to words no longer
 * looked for taking the place of the right one, a slow or absent Leader passing for one that found
 * nothing, and one account being shown what another looked for.
 */

beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
afterEach(() => mock.timers.reset());

interface Asked { node: string; text: string; archive: string; answer(...ids: string[]): Promise<void>; refuse(status: number): Promise<void> }

/** The page's search among these Leaders, each online or not, which answer when the test has them do so. */
function page(leaders: Record<string, boolean>) {
  const nodes = Object.entries(leaders).map(([name, online]) => ({ name, online }));
  const account = { id: 'u_1' };
  const kept = new Map<string, string>();
  const asked: Asked[] = [];
  const ask = (node: string, { text, archive }: { text: string; archive: string }) => new Promise((resolve) => {
    const answer = async (status: number, hits: object[]) => {
      resolve({ status, body: { hits, more: false } });
      await new Promise(setImmediate);
    };
    const hit = (id: string, at: number) => ({ session: { node, session_id: id, state: 'settled', last_activity_at: 1000 - at }, named: false, said: { kind: 'output', at: 1, text }, places: 1 });
    asked.push({ node, text, archive, answer: (...ids) => answer(200, ids.map(hit)), refuse: (status) => answer(status, []) });
  });
  const search = createSearch({
    ask, nodes: () => nodes, known: () => null, user: () => account.id, createFinder, changed: () => {},
    store: () => ({ getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value) }),
  });
  search.start({ filter: 'unarchived' });
  return {
    search, nodes, account, asked,
    type(text: string) { search.type(text); mock.timers.tick(300); },
    rows: () => search.found()?.rows.map((row: any) => row.session.session_id) ?? null,
    /** What the page says around them. */
    says: () => searchLines(search, search.found(), { place: null, show: (filter: string) => filter }),
  };
}

it('shows what was found for the words looked for now, in whatever order the answers come', async () => {
  const p = page({ 'node-a': true });
  p.type('log');
  p.type('login');
  const [first, second] = p.asked;
  await second!.answer('s_login');
  await first!.answer('s_log');
  assert.deepEqual(p.rows(), ['s_login']);
  // What was found stays until there is something to take its place.
  p.type('logout');
  assert.deepEqual(p.rows(), ['s_login']);
  await p.asked[2]!.answer();
  assert.deepEqual(p.rows(), []);
  p.search.type('');
  assert.deepEqual(p.rows(), null);
});

it('never takes a Leader that has not answered for one that found nothing', async () => {
  const p = page({ 'node-a': true, 'node-b': true, 'node-c': false, 'node-d': true });
  p.type('login');
  assert.deepEqual(p.asked.map((each) => each.node), ['node-a', 'node-b', 'node-d']);
  await p.asked[0]!.answer();
  await p.asked[2]!.refuse(409);
  assert.deepEqual([p.rows(), p.says().looking], [null, true]);
  // A slow one is not waited for, and nothing is said to be missing before it has answered.
  mock.timers.tick(1000);
  assert.deepEqual([p.rows(), p.says().looking, p.says().none], [[], true, '']);
  await p.asked[1]!.answer();
  assert.deepEqual([p.says().looking, p.says().none === ''], [false, false]);
  assert.deepEqual(p.search.found().missing, [{ name: 'node-c', why: 'offline' }, { name: 'node-d', why: 'outdated' }]);
  // One that comes back is asked then.
  p.nodes[2]!.online = true;
  p.search.refresh();
  assert.deepEqual([p.asked.length, p.asked[3]!.node, p.says().none], [4, 'node-c', '']);
  await p.asked[3]!.answer('s_back');
  assert.deepEqual(p.rows(), ['s_back']);
});

it('keeps what one account looked for from the next on the same browser', async () => {
  const p = page({ 'node-a': true });
  p.type('login');
  p.search.remember();
  const saved = structuredClone(p.search.saved());
  assert.deepEqual(p.search.recent(), ['login']);
  p.account.id = 'u_2';
  // Back may still lead to the other's step.
  p.search.take(saved);
  assert.deepEqual([p.search.on, p.search.text, p.search.recent()], [false, '', []]);
});

it('marks the words in what an agent wrote, which stays text', () => {
  const { document } = parseHTML('<html><body><p></p></body></html>');
  const wrote = '<img src=x onerror=alert(1)> Login, login-page & <b>log</b>';
  const line = document.querySelector('p')!;
  line.append(...marked(wrote, createFinder('log login'), document));
  assert.equal(line.textContent, wrote);
  assert.deepEqual([...line.children].map((part) => `${part.localName} ${part.textContent}`), ['mark Login', 'mark login', 'mark log']);
});
