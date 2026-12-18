import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { parseHTML } from 'linkedom';
import { english } from '@boss/i18n';
import { notificationsView } from './notifications.js';

const { createNotifications } = await import(new URL('../web/notifications.js', import.meta.url).href);

type Answer = { status: number; body?: unknown };

/** The real view from index.html, with a fake Client API behind it. */
function page(answer: (method: string, path: string, body?: any) => Answer | Promise<Answer>) {
  const { document, Event } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  const $ = (id: string): any => document.getElementById(id);
  const calls: any[] = [];
  const spoken: string[] = [];
  const notifications = createNotifications({
    elements: { groups: $('notification-groups'), result: $('notifications-result') },
    api: async (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      return answer(method, path, body);
    },
    t: english.t, errorText: (status: number) => `failed with ${status}`, announce: (text: string) => spoken.push(text),
  });
  const box = (id: string, surface = 'push'): any => $('notification-groups').querySelector(`[data-category="${id}"] td.${surface} input`);
  const flip = (id: string, on: boolean, surface = 'push') => {
    box(id, surface).checked = on;
    box(id, surface).dispatchEvent(new Event('change'));
  };
  return { $, notifications, calls, spoken, box, flip };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

it('saves a switch at once, and puts back one the Hub did not take', async () => {
  const off: Record<'activity' | 'push', string[]> = { activity: [], push: [] };
  let failing = false;
  const view = () => notificationsView(off as never);
  const p = page((method, path, body) => {
    if (method === 'GET') return { status: 200, body: view() };
    if (failing) return { status: 503, body: {} };
    const id = path.split('/').at(-1)!;
    const surface: 'activity' | 'push' = body.surface ?? 'push';
    off[surface] = body.on ? off[surface].filter((entry) => entry !== id) : [...off[surface], id];
    return { status: 200, body: view() };
  });
  await p.notifications.load();
  assert.equal(p.box('approval'), null, 'a request the agent waits on has no switch on either surface');

  p.flip('output', false);
  await settle();
  assert.deepEqual(p.calls.at(-1), { method: 'PUT', path: '/api/v1/notifications/output', body: { on: false } });
  assert.equal(p.box('output').checked, false);
  assert.equal(p.box('output', 'activity').checked, true, 'Activity keeps its own switch');
  assert.equal(p.spoken.at(-1), 'Output: not sent');

  p.flip('output', false, 'activity');
  await settle();
  assert.deepEqual(p.calls.at(-1), { method: 'PUT', path: '/api/v1/notifications/output', body: { on: false, surface: 'activity' } });
  assert.deepEqual([...p.notifications.hiddenInActivity()], ['output']);

  failing = true;
  p.flip('files', false);
  await settle();
  assert.equal(p.box('files').checked, true, 'the change was not saved');
  assert.equal(p.$('notifications-result').textContent, 'failed with 503');
});

it('never hides a request the agent waits on from Activity, whatever the Hub says', async () => {
  // A stale or hand-made answer must not take an Approval out of Activity.
  const forged = notificationsView({ activity: [], push: [] });
  for (const group of forged.groups) for (const category of group.categories) if (category.activity !== null) category.activity = false;
  const p = page(() => ({ status: 200, body: forged }));
  await p.notifications.load();
  const hidden = p.notifications.hiddenInActivity();
  assert.equal(hidden.has('output'), true);
  assert.deepEqual(['approval', 'question', 'plan'].filter((id) => hidden.has(id)), []);
});

it('keeps two quick switches, whichever answer comes back first', async () => {
  // The Hub applied `files` first, so the answer to `output` holds both, and the
  // answer to `files`, arriving last, still holds only its own.
  const replies = new Map<string, (answer: Answer) => void>();
  const p = page((method, path) => method === 'GET'
    ? { status: 200, body: notificationsView({ activity: [], push: [] }) }
    : new Promise<Answer>((resolve) => replies.set(path.split('/').at(-1)!, resolve)));
  await p.notifications.load();
  p.flip('output', false);
  p.flip('files', false);
  await settle();
  replies.get('output')!({ status: 200, body: notificationsView({ activity: [], push: ['output', 'files'] }) });
  await settle();
  replies.get('files')!({ status: 200, body: notificationsView({ activity: [], push: ['files'] }) });
  await settle();
  assert.equal(p.box('output').checked, false);
  assert.equal(p.box('files').checked, false);
});
