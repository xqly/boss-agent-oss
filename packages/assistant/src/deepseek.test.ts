import assert from 'node:assert/strict';
import { it } from 'node:test';
import { AccountError, billedTokens, isPeak, parsePricing, PricingError, readBalance, readModels, requestCost } from './deepseek.js';

// The rows HQ reads from DeepSeek's price page on 2026-12-22, as its Markdown copy writes them.
const CHINESE = `
| 模型                      | 模型        | 模型   | deepseek-flash(1) | deepseek-v4-pro |
| ----------------------- | --------- | ---- | ----------------- | --------------- |
| BASE URL (Anthropic 格式) | BASE URL (Anthropic 格式) | BASE URL (Anthropic 格式) | <https://api.deepseek.com/anthropic> | <https://api.deepseek.com/anthropic> |
| 价格(2) | 百万tokens输入 / （缓存命中） | 空闲时段 | 0.02元 | 0.15元 |
| 价格(2) | 百万tokens输入 / （缓存命中） | 高峰时段 | 0.04元 | 0.30元 |
| 价格(2) | 百万tokens输入 / （缓存未命中） | 空闲时段 | 1元 | 4.5元 |
| 价格(2) | 百万tokens输入 / （缓存未命中） | 高峰时段 | 2元 | 9.0元 |
| 价格(2) | 百万tokens输出 | 空闲时段 | 4元 | 13.5元 |
| 价格(2) | 百万tokens输出 | 高峰时段 | 8元 | 27.0元 |
| 并发限制(3) | 并发限制(3) | 并发限制(3) | 2500 | 500 |

(2) 空闲时段价格为高峰时段价格的一半。北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、14:00 - 18:00 为高峰时段；其余时段，包括周末及中国法定节假日全天均为空闲时段。
`;

const ENGLISH = `
| MODEL | MODEL | MODEL | deepseek-flash(1) | deepseek-v4-pro |
| MODEL VERSION | MODEL VERSION | MODEL VERSION | DeepSeek-V4.1-Flash-1214 | DeepSeek-V4-Pro-0813 |
| PRICING(2) | 1M INPUT TOKENS / (CACHE HIT) | OFF-PEAK | $0.003 | $0.022 |
| PRICING(2) | 1M INPUT TOKENS / (CACHE HIT) | PEAK | $0.006 | $0.044 |
| PRICING(2) | 1M INPUT TOKENS / (CACHE MISS) | OFF-PEAK | $0.15 | $0.66 |
| PRICING(2) | 1M INPUT TOKENS / (CACHE MISS) | PEAK | $0.3 | $1.32 |
| PRICING(2) | 1M OUTPUT TOKENS | OFF-PEAK | $0.6 | $1.98 |
| PRICING(2) | 1M OUTPUT TOKENS | PEAK | $1.2 | $3.96 |

(2) Off-peak rates are half of the peak rates. Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday, excluding Chinese public holidays.
`;

it('reads each model\'s six prices and the peak hours from either price page', () => {
  const yuan = parsePricing(CHINESE, 'CNY');
  assert.deepEqual(yuan.models['deepseek-flash'], { hit: [0.02, 0.04], miss: [1, 2], output: [4, 8] });
  assert.deepEqual(yuan.models['deepseek-v4-pro'], { hit: [0.15, 0.3], miss: [4.5, 9], output: [13.5, 27] });
  assert.deepEqual(yuan.peak, { zone: 'Asia/Shanghai', days: [1, 2, 3, 4, 5], ranges: [[540, 720], [840, 1080]] });

  const dollars = parsePricing(ENGLISH, 'USD');
  assert.deepEqual(dollars.models['deepseek-v4-pro'], { hit: [0.022, 0.044], miss: [0.66, 1.32], output: [1.98, 3.96] });
  assert.deepEqual(dollars.peak, { zone: 'UTC', days: [1, 2, 3, 4, 5], ranges: [[60, 240], [360, 600]] });

  // A page in the other currency, or one whose table changed shape, gives nothing to price by.
  assert.throws(() => parsePricing(ENGLISH, 'CNY'), PricingError);
  assert.throws(() => parsePricing(CHINESE.replace(/^\| 价格.*输出.*$/gm, ''), 'CNY'), PricingError);
});

it('prices a request by the hour it was made, in the page\'s own time', () => {
  const { models, peak } = parsePricing(CHINESE, 'CNY');
  // Monday 2026-12-21 in Beijing: 09:00 is peak, 08:59 and 12:00 are not; Saturday never is.
  assert.equal(isPeak(Date.UTC(2026, 11, 21, 1, 0), peak), true);
  assert.equal(isPeak(Date.UTC(2026, 11, 21, 0, 59), peak), false);
  assert.equal(isPeak(Date.UTC(2026, 11, 21, 4, 0), peak), false);
  assert.equal(isPeak(Date.UTC(2026, 11, 26, 2, 0), peak), false);
  // The English page's hours in UTC are the same hours.
  assert.equal(isPeak(Date.UTC(2026, 11, 21, 1, 0), parsePricing(ENGLISH, 'USD').peak), true);
  // Hours the page no longer states cost the peak price.
  assert.equal(isPeak(Date.UTC(2026, 11, 26, 2, 0), null), true);

  const tokens = billedTokens({ input_tokens: 208, cache_creation_input_tokens: 0, cache_read_input_tokens: 20_096, output_tokens: 58 });
  assert.deepEqual(tokens, { hit: 20_096, miss: 208, output: 58 });
  const flash = models['deepseek-flash']!;
  assert.ok(Math.abs(requestCost(tokens, flash, true) - (20_096 * 0.04 + 208 * 2 + 58 * 8) / 1e6) < 1e-12);
  assert.ok(Math.abs(requestCost(tokens, flash, false) * 2 - requestCost(tokens, flash, true)) < 1e-12);
});

it('reads a key\'s balance and models, and tells a refused key from a failure', async () => {
  const seen: Array<{ url: string; authorization: string | null }> = [];
  const answers: Record<string, () => Response> = {
    'https://api.deepseek.com/user/balance': () => Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }] }),
    'https://api.deepseek.com/models': () => Response.json({
      object: 'list',
      data: [
        { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', api_capabilities: { anthropic_messages: {} } },
        { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', api_capabilities: { anthropic_messages: {} } },
        { id: 'deepseek-embed', name: 'Embeddings', api_capabilities: { openai_embeddings: {} } },
      ],
    }),
  };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') });
    return answers[String(input)]!();
  }) as typeof globalThis.fetch;

  assert.deepEqual(await readBalance('https://api.deepseek.com', 'sk-one', { fetch }), { available: true, balances: [{ currency: 'CNY', total: '110.00' }] });
  assert.deepEqual((await readModels('https://api.deepseek.com', 'sk-one', { fetch })).map((model) => model.id), ['deepseek-flash', 'deepseek-v4-pro']);
  assert.deepEqual(seen.map((call) => call.authorization), ['Bearer sk-one', 'Bearer sk-one']);

  const refusing = (async () => Response.json({ error: { message: 'Authentication Fails, Your api key: ****0000 is invalid', type: 'authentication_error' } }, { status: 401 })) as typeof globalThis.fetch;
  await assert.rejects(readBalance('https://api.deepseek.com', 'sk-bad', { fetch: refusing }), (error: unknown) => error instanceof AccountError && error.kind === 'key');
  const down = (async () => { throw new TypeError('fetch failed'); }) as typeof globalThis.fetch;
  await assert.rejects(readBalance('https://api.deepseek.com', 'sk-one', { fetch: down }), (error: unknown) => error instanceof AccountError && error.kind === 'network');
});
