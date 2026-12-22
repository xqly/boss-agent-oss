import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { parseHTML } from 'linkedom';
import { english } from '@boss/i18n';

const { createSecretarySettings } = await import(new URL('../web/secretary-settings.js', import.meta.url).href);

type Answer = { status: number; body?: unknown };

/** The real group from index.html, with a fake Client API behind it. */
function page(answer: (method: string, path: string, body?: any) => Answer) {
  const { document, Event } = parseHTML(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  const root: any = document.getElementById('secretary-settings');
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const settings = createSecretarySettings({
    root,
    api: async (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      return answer(method, path, body);
    },
    t: english.t,
    errorText: (_status: number, body: any) => body?.error?.key ? english.t(body.error.key) : 'failed',
    // The page's own confirmation row, as far as this test presses it.
    confirm: (question: string, yes: string, onYes: () => void, onKeep: () => void) => {
      const row = document.createElement('div');
      row.className = 'confirm-row';
      row.textContent = question;
      for (const [role, label, handler] of [['confirm', yes, onYes], ['keep', 'Keep', onKeep]] as const) {
        const button = document.createElement('button');
        button.setAttribute('data-role', role);
        button.textContent = label;
        button.addEventListener('click', handler);
        row.append(button);
      }
      return row;
    },
    zone: () => 'Asia/Shanghai',
  });
  const button = (label: string): any => [...root.querySelectorAll('button')].find((node: any) => node.textContent === label);
  return { root, settings, calls, button, Event };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const empty = { turns: 0, hit: 0, miss: 0, output: 0, costs: [] };
const view = (key: boolean) => ({
  enabled: true, key,
  model: { current: 'deepseek-flash', default: 'deepseek-flash', picked: null, options: [{ id: 'deepseek-flash', name: null }, { id: 'deepseek-v4-pro', name: null }] },
  balance: key ? { status: 'ok', available: true, balances: [{ currency: 'CNY', total: '12.50' }] } : { status: 'none' },
  usage: { today: empty, month: empty, all: empty, currency: 'CNY', prices_at: null },
});

it('stays hidden while HQ runs no Secretary', async () => {
  const p = page(() => ({ status: 200, body: { enabled: false } }));
  await p.settings.load();
  assert.equal(p.root.hidden, true);
});

it('keeps a key DeepSeek refused out, and removes a saved one only once that is confirmed', async () => {
  let key: { tail: string; saved_at: number } | null = null;
  const p = page((method, path, body) => {
    if (path === '/api/v1/assistant/key' && method === 'GET') return { status: 200, body: { key } };
    if (path === '/api/v1/assistant/key' && method === 'PUT') {
      if (body.key !== 'sk-good-key-0000') return { status: 422, body: { error: { code: 'key_refused', key: 'web.secretary.keyRefused' } } };
      key = { tail: 'sk-…0000', saved_at: 1 };
      return { status: 200, body: { key } };
    }
    if (path === '/api/v1/assistant/key' && method === 'DELETE') {
      key = null;
      return { status: 204 };
    }
    return { status: 200, body: view(key !== null) };
  });
  await p.settings.load();
  assert.equal(p.root.hidden, false);
  const input = p.root.querySelector('.secret-input');
  assert.ok(input, 'without a key, the box to paste one is open');

  input.value = 'sk-wrong-key-1111';
  p.root.querySelector('.secretary-key-form').dispatchEvent(new p.Event('submit'));
  await settle();
  assert.equal(p.root.querySelector('.secretary-result').textContent, english.t('web.secretary.keyRefused'));
  assert.ok(p.root.querySelector('.secret-input'), 'the box stays open for another key');

  p.root.querySelector('.secret-input').value = '  sk-good-key-0000 ';
  p.root.querySelector('.secretary-key-form').dispatchEvent(new p.Event('submit'));
  await settle();
  await settle();
  assert.deepEqual(p.calls.find((sent) => sent.method === 'PUT' && sent.path === '/api/v1/assistant/key' && (sent.body as any).key === 'sk-good-key-0000')?.body, { key: 'sk-good-key-0000' });
  assert.ok(!p.root.querySelector('.secret-input'), 'a saved key closes the box');
  assert.match(p.root.querySelector('.secretary-key-value').textContent, /sk-…0000/);
  assert.ok(p.root.querySelector('select'), 'with a key, its model can be picked');

  p.button(english.t('web.secretary.remove')).dispatchEvent(new p.Event('click'));
  await settle();
  assert.equal(p.calls.some((sent) => sent.method === 'DELETE'), false, 'Remove only asks');
  p.root.querySelector('.confirm-row [data-role="confirm"]').dispatchEvent(new p.Event('click'));
  await settle();
  await settle();
  assert.equal(p.calls.filter((sent) => sent.method === 'DELETE').length, 1);
  assert.ok(p.root.querySelector('.secret-input'), 'with the key gone, the box to paste one is open again');
});
