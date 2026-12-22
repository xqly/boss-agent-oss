import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { PRICING_PAGES } from '@boss/assistant';
import { AssistantAccounts, startOf } from './assistant-account.js';
import { AssistantKeys } from './assistant-keys.js';
import { AssistantPrices } from './assistant-prices.js';
import { HubStore } from './store.js';
import { assistantIdle, call, signIn, silent, startHub } from './test-harness.js';

/**
 * Each account's Secretary on its own DeepSeek key (ADR-0049), against a stand-in for
 * every DeepSeek address, so no test reaches it. What is guarded: one account's turns
 * never run on another's key, no answer and no request carries a key it should not, the
 * shared key moves once and only to an HQ's only User, and what was used is priced.
 */

const OPERATOR_KEY = `sk-${'a1'.repeat(16)}`;
const BEA_KEY = `sk-${'b2'.repeat(16)}`;
/** A secret the Operator pastes into a message, which neither HQ nor DeepSeek is to keep. */
const PASTED = `sk-${'c3'.repeat(16)}`;

const PRICES = `
| 模型 | 模型 | 模型 | deepseek-flash(1) | deepseek-v4-pro |
| 价格(2) | 百万tokens输入 / （缓存命中） | 空闲时段 | 0.02元 | 0.15元 |
| 价格(2) | 百万tokens输入 / （缓存命中） | 高峰时段 | 0.04元 | 0.30元 |
| 价格(2) | 百万tokens输入 / （缓存未命中） | 空闲时段 | 1元 | 4.5元 |
| 价格(2) | 百万tokens输入 / （缓存未命中） | 高峰时段 | 2元 | 9.0元 |
| 价格(2) | 百万tokens输出 | 空闲时段 | 4元 | 13.5元 |
| 价格(2) | 百万tokens输出 | 高峰时段 | 8元 | 27.0元 |

(2) 空闲时段价格为高峰时段价格的一半。北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、14:00 - 18:00 为高峰时段。
`;

/** One short reply, streamed as DeepSeek streams one, with what it used. */
function reply(model: string): string {
  const frame = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  return frame('message_start', { message: { id: 'msg_1', model, usage: { input_tokens: 500, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 0, output_tokens: 0 } } }) +
    frame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
    frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Done.' } }) +
    frame('content_block_stop', { index: 0 }) +
    frame('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 40 } }) +
    frame('message_stop', {});
}

/** DeepSeek, as far as HQ talks to it, knowing `keys`; every Messages request is kept in `requests`. */
function deepseek(keys: Set<string>) {
  const requests: Array<{ key: string | null; model: string; body: string }> = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    if (url === 'https://api.deepseek.com/anthropic/v1/messages') {
      const body = String(init?.body ?? '');
      const model = (JSON.parse(body) as { model: string }).model;
      requests.push({ key: headers.get('x-api-key'), model, body });
      if (!keys.has(headers.get('x-api-key') ?? '')) return Response.json({ error: { message: 'Authentication Fails' } }, { status: 401 });
      return new Response(reply(model), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (url === PRICING_PAGES.CNY) return new Response(PRICES);
    if (url === PRICING_PAGES.USD) return new Response('no table here');
    const known = keys.has((headers.get('authorization') ?? '').replace(/^Bearer /, ''));
    if (!known) return Response.json({ error: { message: 'Authentication Fails, Your api key: ****ffff is invalid', type: 'authentication_error' } }, { status: 401 });
    if (url === 'https://api.deepseek.com/user/balance') return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '12.50', granted_balance: '0.00', topped_up_balance: '12.50' }] });
    if (url === 'https://api.deepseek.com/models') {
      return Response.json({ object: 'list', data: ['deepseek-flash', 'deepseek-v4-pro'].map((id) => ({ id, object: 'model', api_capabilities: { anthropic_messages: {} } })) });
    }
    return new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

describe('each account\'s own Secretary key (ADR-0049)', () => {
  it('runs each account on its own key and model, masks a pasted secret, and hands no key back', async () => {
    const { fetch, requests } = deepseek(new Set([OPERATOR_KEY, BEA_KEY]));
    const hub = await startHub({ deepseek: { fetch } });
    try {
      const bea = signIn(hub.store, 'bea');
      await hub.server.assistantPrices.refresh();

      // Without its key an account's window asks for one, and runs nothing.
      const before = (await call(hub, 'GET', '/api/v1/assistant')).json;
      assert.equal(before.available, false);
      assert.equal(before.setup, 'key');
      assert.equal((await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: 'hello' } })).status, 409);

      // A key DeepSeek refuses is not kept.
      const refused = await call(hub, 'PUT', '/api/v1/assistant/key', { body: { key: `sk-${'f'.repeat(32)}` } });
      assert.equal(refused.status, 422);
      assert.equal(refused.json.error.key, 'web.secretary.keyRefused');
      assert.equal((await call(hub, 'GET', '/api/v1/assistant/key')).json.key, null);

      assert.equal((await call(hub, 'PUT', '/api/v1/assistant/key', { body: { key: ` ${OPERATOR_KEY}\n` } })).status, 200);
      assert.equal((await call(hub, 'PUT', '/api/v1/assistant/key', { token: bea.token, body: { key: BEA_KEY } })).status, 200);
      // Bea runs on Pro; a model her key does not list is refused.
      assert.equal((await call(hub, 'PUT', '/api/v1/settings/assistant', { token: bea.token, body: { model: 'deepseek-elsewhere' } })).status, 409);
      assert.equal((await call(hub, 'PUT', '/api/v1/settings/assistant', { token: bea.token, body: { model: 'deepseek-v4-pro' } })).status, 200);

      // What the page reads names the key by its ends alone, and the Secretary, reading from inside HQ, reaches none of it.
      const read = [
        await call(hub, 'GET', '/api/v1/assistant/key'),
        await call(hub, 'GET', '/api/v1/settings/assistant?tz=Asia/Shanghai'),
        await call(hub, 'GET', '/api/v1/assistant'),
        await call(hub, 'GET', '/api/v1/assistant/key', { token: bea.token }),
      ];
      for (const answer of read) assert.ok(![OPERATOR_KEY, BEA_KEY].some((key) => answer.text.includes(key)), `a key in ${answer.text}`);
      assert.equal(read[0]!.json.key.tail, `sk-…${OPERATOR_KEY.slice(-4)}`);
      assert.deepEqual(read[1]!.json.balance, { status: 'ok', available: true, balances: [{ currency: 'CNY', total: '12.50' }] });
      assert.equal((await hub.server.call(hub.user.id, { method: 'GET', path: '/api/v1/assistant/key' })).status, 403);

      await call(hub, 'POST', '/api/v1/assistant/messages', { body: { text: `connect the bot with ${PASTED}` } });
      await call(hub, 'POST', '/api/v1/assistant/messages', { token: bea.token, body: { text: 'hello' } });
      await assistantIdle(hub);
      await assistantIdle(hub, bea.token);
      assert.deepEqual(requests.map((sent) => `${sent.key} ${sent.model}`).sort(), [`${OPERATOR_KEY} deepseek-flash`, `${BEA_KEY} deepseek-v4-pro`].sort());
      assert.ok(requests.every((sent) => !sent.body.includes(PASTED)), 'a pasted secret reached DeepSeek');
      const window = await call(hub, 'GET', '/api/v1/assistant');
      assert.equal(window.text.includes(PASTED), false, 'a pasted secret was kept');

      // Each account's usage is its own, and priced.
      const usage = (await call(hub, 'GET', '/api/v1/settings/assistant?tz=Asia/Shanghai')).json.usage;
      assert.equal(usage.today.turns, 1);
      assert.deepEqual([usage.today.hit, usage.today.miss, usage.today.output], [4_000, 500, 40]);
      assert.equal(usage.today.costs[0].unpriced, 0);
      assert.ok(usage.today.costs[0].amount > 0);

      // Removing a key stops that account's Secretary, on the page and in its chat app, and no other's.
      assert.equal((await call(hub, 'DELETE', '/api/v1/assistant/key')).status, 204);
      assert.equal(hub.server.assistant.available(hub.user.id), false);
      assert.equal(hub.server.assistant.available(bea.user.id), true);
      assert.equal((await call(hub, 'GET', '/api/v1/assistant')).json.setup, 'key');
    } finally {
      await hub.stop();
    }
  });

  it('moves the shared key once, to an HQ\'s only User, and leaves the old file where it was', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-shared-key-'));
    const shared = join(dir, 'deepseek.key');
    writeFileSync(shared, `${OPERATOR_KEY}\n`, { mode: 0o600 });
    const users = [{ id: 'u_admin', role: 'admin' }, { id: 'u_ann', role: 'user' }];

    const keys = new AssistantKeys(join(dir, 'assistant-keys'));
    assert.deepEqual(keys.moveShared(shared, users), { moved: 'u_ann' });
    assert.equal(keys.read('u_ann'), OPERATOR_KEY);
    assert.equal(keys.read('u_admin'), null);
    assert.equal(statSync(join(dir, 'assistant-keys', 'u_ann.key')).mode & 0o777, 0o600);
    assert.equal(readFileSync(shared, 'utf8').trim(), OPERATOR_KEY, 'an older HQ put back still has its key');
    // Removed on the page, it does not come back at the next start.
    keys.remove('u_ann');
    assert.equal(keys.moveShared(shared, users), null);
    assert.equal(keys.read('u_ann'), null);

    // With two Users, whose key it was is not known: nobody gets it.
    const two = new AssistantKeys(join(dir, 'two'));
    assert.deepEqual(two.moveShared(shared, [...users, { id: 'u_bob', role: 'user' }]), { moved: null });
    assert.equal(two.read('u_ann'), null);
  });

  it('prices what was used before HQ had prices once it reads them, and counts days where the page is', async () => {
    const store = new HubStore(':memory:');
    const user = store.addUser({ username: 'ann', role: 'user', passwordHash: 'x' });
    const { fetch } = deepseek(new Set());
    const prices = new AssistantPrices({ store, logger: silent, enabled: true, fetch });
    const accounts = new AssistantAccounts({
      store, keys: new AssistantKeys(mkdtempSync(join(tmpdir(), 'boss-keys-'))), prices, logger: silent, fetch,
      config: { baseUrl: 'https://api.deepseek.com/anthropic', model: 'deepseek-flash' },
    });
    // Saturday 2026-12-26 at 10:00 in Beijing: off-peak, before any price was read.
    accounts.record(user.id, 'u_t1', 'deepseek-flash', { input_tokens: 1_000, cache_read_input_tokens: 9_000, output_tokens: 100 }, Date.UTC(2026, 11, 26, 2, 0));
    assert.deepEqual(store.assistantUsageSince(user.id, 0).costs, [{ currency: 'CNY', amount: 0, unpriced: 1 }]);
    await prices.refresh();
    const [cost] = store.assistantUsageSince(user.id, 0).costs;
    assert.equal(cost!.unpriced, 0);
    assert.ok(Math.abs(cost!.amount - (9_000 * 0.02 + 1_000 * 1 + 100 * 4) / 1e6) < 1e-12);

    assert.equal(startOf(Date.UTC(2026, 11, 22, 3, 0), 'Asia/Shanghai', 'day'), Date.UTC(2026, 11, 21, 16, 0));
    assert.equal(startOf(Date.UTC(2026, 11, 22, 3, 0), 'Asia/Shanghai', 'month'), Date.UTC(2026, 10, 30, 16, 0));
    store.close();
  });
});
