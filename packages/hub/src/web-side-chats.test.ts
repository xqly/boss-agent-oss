import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { parseHTML } from 'linkedom';
import { english } from '@boss/i18n';

const { createSideChats } = await import(new URL('../web/side-chats.js', import.meta.url).href);
const { createAttachmentTray } = await import(new URL('../web/attachments.js', import.meta.url).href);

/**
 * The side chat panel from index.html with a fake Client API (ADR-0040). What is guarded:
 * a refused question landing in another side chat's box, from where the next Send would
 * ask it in the wrong chat; and a second question forking a second chat while the first
 * one is still being started.
 */
function panel({ files = false } = {}) {
  const { document, Event } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  (globalThis as any).CSS ??= { escape: (value: string) => value };
  Object.defineProperty(document, 'activeElement', { get: () => document.body });
  const $ = (id: string): any => document.getElementById(id);
  const side = (id: string, at: number) => ({
    node: 'alpha', session_id: id, side_of: 's_task', created_at: at, title: id, agent: 'claude', origin: 'daemon', state: 'settled',
    controls: { prompt: true },
  });
  const task = { node: 'alpha', session_id: 's_task', sideChats: true, attachmentsSupported: files, sessionAttachments: files };
  const session = { node: 'alpha', session_id: 's_task', agent: 'claude', agent_session_id: 'a1', origin: 'daemon', state: 'settled' };
  const sessions = [side('s_a', 1), side('s_b', 2)];
  const posts: Array<{ path: string; body: any; reply: (result: any) => void }> = [];
  const stored = new Map<string, string>();
  let id = 0;
  const tray = files ? createAttachmentTray({
    list: $('task-side-attachments'), t: english.t, icon: () => document.createElement('span'),
    upload: async () => ({ ok: true, attachment: { id: 'a0000000000000001', name: 'shot.png', path: '/home/u/.boss/attachments/a0000000000000001/shot.png', size: 9, image: true } }),
    url: { createObjectURL: () => 'blob:shot', revokeObjectURL() {} },
  }) : null;
  const chats = createSideChats({
    root: $('task-side'), toggle: $('task-side-open'), count: $('task-side-count'),
    api: (method: string, path: string, body: any) => method === 'GET'
      ? Promise.resolve({ status: 200, body: { entries: [], session: { state: 'settled' } } })
      : new Promise((reply) => posts.push({ path, body, reply })),
    t: english.t, errorText: (status: number) => `failed with ${status}`,
    icon: () => document.createElement('span'),
    messageRow: (line: any) => Object.assign(document.createElement('li'), { textContent: line.text }),
    renderState() {}, agentName: (agent: string) => agent,
    context: () => ({ task, session, online: true, sessions, activity: new Map(), mine: 'hub:operator' }),
    newId: () => `k${++id}`,
    modal: { set() {}, covers: () => false },
    timeOf: () => 'now', bringBack() {},
    storage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key) },
    draftPrefix: () => 'boss.hub.draft:u1:side:',
    tray,
  });
  const box = $('task-side-text');
  const type = (text: string) => { box.value = text; box.dispatchEvent(new Event('input')); };
  const send = () => $('task-side-form').dispatchEvent(new Event('submit', { cancelable: true }));
  const paste = (chosen: unknown[]) => box.dispatchEvent(Object.assign(new Event('paste', { cancelable: true }), { clipboardData: { files: chosen } }));
  return { chats, box, type, send, paste, posts, stored, tray };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

it('puts a refused question back in the side chat it was asked in, never in the one shown since', async () => {
  const { chats, box, type, send, posts, stored } = panel();
  chats.open('s_a');
  type('Why a parser?');
  send();
  assert.equal(posts[0]!.path, '/api/v1/nodes/alpha/sessions/s_a/prompt');
  assert.equal(box.value, '');
  chats.open('s_b');
  type('Half a question for B');
  posts[0]!.reply({ status: 503, body: {} });
  await tick();
  assert.equal(box.value, 'Half a question for B');
  assert.equal(stored.get('boss.hub.draft:u1:side:alpha/s_task/s_a'), 'Why a parser?');
  chats.open('s_a');
  assert.equal(box.value, 'Why a parser?');
});

it('starts one side chat for a question, however often Send is pressed while it starts, and moves what was written meanwhile into it', async () => {
  const { chats, type, send, posts, stored } = panel();
  chats.open(null);
  type('Why not a regex?');
  send();
  type('And why not both?');
  send();
  assert.deepEqual(posts.map((post) => post.path), ['/api/v1/nodes/alpha/sessions/s_task/side']);
  posts[0]!.reply({ status: 201, body: { session_id: 's_new' } });
  await tick();
  assert.equal(stored.has('boss.hub.draft:u1:side:alpha/s_task/new'), false, 'a new side chat starts empty next time');
  assert.equal(stored.get('boss.hub.draft:u1:side:alpha/s_task/s_new'), 'And why not both?');
});

it('sends a side chat the files chosen in it, and gives refused ones back to that chat, never to the one shown since', async () => {
  const { chats, type, send, paste, posts, tray } = panel({ files: true });
  const shot = { name: 'shot.png', size: 9, type: 'image/png' };
  chats.open(null);
  paste([shot]);
  await tick();
  send();
  assert.equal(posts.length, 0, 'a new side chat starts with a question');
  type('What does this say?');
  send();
  assert.deepEqual([posts[0]!.path, posts[0]!.body], ['/api/v1/nodes/alpha/sessions/s_task/side', { prompt: 'What does this say?', attachments: ['a0000000000000001'] }]);
  posts[0]!.reply({ status: 201, body: { session_id: 's_new' } });
  await tick();
  chats.open('s_a');
  paste([shot]);
  await tick();
  send();
  assert.deepEqual(posts[1]!.body, { text: '', attachments: ['a0000000000000001'] });
  chats.open('s_b');
  posts[1]!.reply({ status: 409, body: {} });
  await tick();
  assert.equal(tray!.items.length, 0);
  chats.open('s_a');
  assert.deepEqual(tray!.items.map((item: any) => item.info?.id), ['a0000000000000001']);
});
