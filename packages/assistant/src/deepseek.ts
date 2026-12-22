import type { Usage } from './model.js';

/**
 * DeepSeek's own account API and its published prices, beside the Messages API the
 * Secretary talks to (ADR-0049, docs/research/deepseek-anthropic-api.md): a key's
 * balance and the models it may use, both free to ask for, and the price page HQ reads
 * to put a cost on each request.
 */

export type Currency = 'CNY' | 'USD';

/** The Markdown copy of DeepSeek's price page: the Chinese one prices in yuan, the English one in dollars. */
export const PRICING_PAGES: Readonly<Record<Currency, string>> = {
  CNY: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md',
  USD: 'https://api-docs.deepseek.com/quick_start/pricing.md',
};

/** How long one read of DeepSeek's account API or price page may take. */
const READ_TIMEOUT_MS = 15_000;
/** A model id as `assistant.model` takes one. */
const MODEL_ID = /^[A-Za-z0-9._:-]{1,100}$/;

/**
 * Where DeepSeek's account API is, for a Messages address on DeepSeek; null for any other
 * address, such as a local stand-in, which has no balance or model list to read.
 */
export function deepseekRoot(baseUrl: string): string | null {
  try {
    const url = new URL(baseUrl);
    return url.protocol === 'https:' && url.hostname === 'api.deepseek.com' ? url.origin : null;
  } catch {
    return null;
  }
}

/** `key` when DeepSeek refused the key, `http` for any other answer it gave, `network` when none came. */
export class AccountError extends Error {
  constructor(readonly kind: 'key' | 'http' | 'network', message: string, readonly status: number | null = null) {
    super(message);
    this.name = 'AccountError';
  }
}

export interface Balance {
  /** Whether DeepSeek says the balance covers more requests. */
  available: boolean;
  /** Each currency the account holds, with its total as DeepSeek writes it. */
  balances: Array<{ currency: string; total: string }>;
}

export interface AccountModel {
  id: string;
  /** DeepSeek's own name for it, when it gives one. */
  name: string | null;
}

interface ReadOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

/** A key's balance, from `GET /user/balance`, which costs nothing. */
export async function readBalance(root: string, key: string, options: ReadOptions = {}): Promise<Balance> {
  const body = await getJson(`${root}/user/balance`, key, options) as { is_available?: unknown; balance_infos?: unknown };
  const infos = Array.isArray(body.balance_infos) ? body.balance_infos as Array<Record<string, unknown>> : [];
  return {
    available: body.is_available === true,
    balances: infos
      .filter((info) => typeof info.currency === 'string' && /^[A-Z]{3}$/.test(info.currency) && typeof info.total_balance === 'string' && /^-?\d+(?:\.\d+)?$/.test(info.total_balance))
      .map((info) => ({ currency: info.currency as string, total: info.total_balance as string })),
  };
}

/**
 * The models a key may use, from `GET /models`, which costs nothing: those DeepSeek marks
 * as served by its Anthropic API, which is the one the Secretary talks to. A list that
 * marks none at all is an older answer, and is taken whole.
 */
export async function readModels(root: string, key: string, options: ReadOptions = {}): Promise<AccountModel[]> {
  const body = await getJson(`${root}/models`, key, options) as { data?: unknown };
  const data = Array.isArray(body.data) ? body.data as Array<Record<string, unknown>> : [];
  const listed = data.filter((model) => typeof model.id === 'string' && MODEL_ID.test(model.id));
  const marked = listed.some((model) => model.api_capabilities !== undefined);
  return listed
    .filter((model) => !marked || hasAnthropic(model.api_capabilities))
    .map((model) => ({ id: model.id as string, name: typeof model.name === 'string' ? model.name.slice(0, 100) : null }));
}

function hasAnthropic(capabilities: unknown): boolean {
  return !!capabilities && typeof capabilities === 'object' && (capabilities as Record<string, unknown>).anthropic_messages !== undefined;
}

async function getJson(url: string, key: string, options: ReadOptions): Promise<unknown> {
  const doFetch = options.fetch ?? fetch;
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(READ_TIMEOUT_MS)]) : AbortSignal.timeout(READ_TIMEOUT_MS);
  let response: Response;
  try {
    response = await doFetch(url, { headers: { authorization: `Bearer ${key}`, accept: 'application/json' }, signal });
  } catch (error) {
    throw new AccountError('network', error instanceof Error ? error.message : String(error));
  }
  const text = await response.text().catch(() => '');
  // DeepSeek answers a key it does not know with 401; a disabled one may be 403.
  if (response.status === 401 || response.status === 403) throw new AccountError('key', `DeepSeek refused the key (${response.status})`, response.status);
  if (!response.ok) throw new AccountError('http', `DeepSeek answered ${response.status}`, response.status);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AccountError('http', 'DeepSeek\'s answer was not JSON', response.status);
  }
}

/* ── Prices ───────────────────────────────────────────────────────────────── */

/** One model's prices per million tokens, each as [off-peak, peak]. */
export interface ModelPrices {
  hit: [number, number];
  miss: [number, number];
  output: [number, number];
}

/** When the peak price applies: on these weekdays (1 Monday … 7 Sunday), between these minutes of the day, in `zone`. */
export interface PeakHours {
  zone: string;
  days: number[];
  ranges: Array<[number, number]>;
}

export interface PriceTable {
  currency: Currency;
  models: Record<string, ModelPrices>;
  /** Null when the page says nothing that can be read: every request then costs the peak price. */
  peak: PeakHours | null;
}

export class PricingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PricingError';
  }
}

/** Reads the price page for `currency`. */
export async function readPricing(currency: Currency, options: ReadOptions = {}): Promise<PriceTable> {
  const doFetch = options.fetch ?? fetch;
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(READ_TIMEOUT_MS)]) : AbortSignal.timeout(READ_TIMEOUT_MS);
  let response: Response;
  try {
    response = await doFetch(PRICING_PAGES[currency], { headers: { accept: 'text/markdown, text/plain' }, signal });
  } catch (error) {
    throw new PricingError(`the price page could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new PricingError(`the price page answered ${response.status}`);
  return parsePricing(await response.text(), currency);
}

/**
 * The price table out of the price page's Markdown, which writes a merged cell again in
 * every row it spans: a row naming the models, then a row for each price and time of
 * day, `| 价格 | 百万tokens输入（缓存命中） | 空闲时段 | 0.02元 | 0.15元 |` in Chinese and
 * `| PRICING | 1M INPUT TOKENS (CACHE HIT) | OFF-PEAK | $0.003 | $0.022 |` in English.
 * A model missing any of its six prices is left out; a page with none complete throws.
 */
export function parsePricing(markdown: string, currency: Currency): PriceTable {
  const rows = markdown.split(/\r?\n/).filter((line) => line.trimStart().startsWith('|')).map(cells);
  const header = rows.find((row) => /^(?:模型|model)$/i.test(row[0] ?? '') && row.some((cell) => modelId(cell) !== null));
  if (!header) throw new PricingError('the price page names no models');
  const columns = header.flatMap((cell, index) => {
    const id = modelId(cell);
    return id ? [{ id, index }] : [];
  });
  const found = new Map<string, Array<number | undefined>>();
  for (const row of rows) {
    if (!/^(?:价格|pricing)/i.test(row[0] ?? '')) continue;
    const kind = priceKind(row[1] ?? '');
    if (kind === null) continue;
    const time = timeOfDay(row[2] ?? '');
    for (const { id, index } of columns) {
      const amount = price(row[index] ?? '', currency);
      if (amount === null) continue;
      const slots = found.get(id) ?? new Array<number | undefined>(6).fill(undefined);
      const base = KINDS.indexOf(kind) * 2;
      // A price with no time of day is the same at every hour.
      if (time === null) slots[base] = slots[base + 1] = amount;
      else slots[base + time] = amount;
      found.set(id, slots);
    }
  }
  const models: Record<string, ModelPrices> = {};
  for (const [id, slots] of found) {
    if (slots.length !== 6 || slots.some((slot) => slot === undefined || !Number.isFinite(slot) || slot < 0)) continue;
    const [hitOff, hitPeak, missOff, missPeak, outOff, outPeak] = slots as number[];
    models[id] = { hit: [hitOff!, hitPeak!], miss: [missOff!, missPeak!], output: [outOff!, outPeak!] };
  }
  if (!Object.keys(models).length) throw new PricingError('the price page gives no model all its prices');
  return { currency, models, peak: peakHours(markdown) };
}

const KINDS = ['hit', 'miss', 'output'] as const;

function cells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

function modelId(cell: string): string | null {
  const match = /^(deepseek-[a-z0-9][a-z0-9.-]*?)(?:\s*\(\d+\))?$/i.exec(cell.replace(/[`*]/g, '').trim());
  return match && MODEL_ID.test(match[1]!) ? match[1]!.toLowerCase() : null;
}

function priceKind(cell: string): 'hit' | 'miss' | 'output' | null {
  if (/未命中|cache\s*miss/i.test(cell)) return 'miss';
  if (/命中|cache\s*hit/i.test(cell)) return 'hit';
  if (/输出|output/i.test(cell)) return 'output';
  return null;
}

/** 0 off-peak, 1 peak, null for a cell that names no time of day. */
function timeOfDay(cell: string): 0 | 1 | null {
  if (/空闲|off-?\s*peak/i.test(cell)) return 0;
  if (/高峰|peak/i.test(cell)) return 1;
  return null;
}

function price(cell: string, currency: Currency): number | null {
  const match = currency === 'CNY' ? /(\d+(?:\.\d+)?)\s*元/.exec(cell) : /\$\s*(\d+(?:\.\d+)?)/.exec(cell);
  return match ? Number(match[1]) : null;
}

/**
 * The peak hours out of the note under the table: `北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、
 * 14:00 - 18:00 为高峰时段` or `Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday
 * through Friday`. Public holidays are not known here, so they cost the peak price.
 */
function peakHours(markdown: string): PeakHours | null {
  const line = markdown.split(/\r?\n/).find((text) => /高峰时段|peak hours/i.test(text) && /\d{1,2}:\d{2}/.test(text));
  if (!line) return null;
  const ranges: Array<[number, number]> = [];
  for (const match of line.matchAll(/(\d{1,2}):(\d{2})\s*[-–~至到]\s*(\d{1,2}):(\d{2})/g)) {
    const from = Number(match[1]) * 60 + Number(match[2]);
    const to = Number(match[3]) * 60 + Number(match[4]);
    if (from < to && to <= 24 * 60) ranges.push([from, to]);
  }
  const zone = /\bUTC\b/.test(line) ? 'UTC' : /北京时间|Beijing/i.test(line) ? 'Asia/Shanghai' : null;
  const days = /周一至周五|monday\s+(?:through|to)\s+friday/i.test(line) ? [1, 2, 3, 4, 5] : /每天|every\s+day/i.test(line) ? [1, 2, 3, 4, 5, 6, 7] : null;
  return ranges.length && zone && days ? { zone, days, ranges } : null;
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** Whether a request at `at` paid the peak price. With no hours known, every request did. */
export function isPeak(at: number, peak: PeakHours | null): boolean {
  if (!peak) return true;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: peak.zone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
  const weekday = WEEKDAYS.indexOf(part('weekday')) + 1;
  const minute = Number(part('hour')) * 60 + Number(part('minute'));
  return peak.days.includes(weekday) && peak.ranges.some(([from, to]) => minute >= from && minute < to);
}

/** A request's tokens as DeepSeek bills them: input it had cached, input it had not, and output, thinking included. */
export interface BilledTokens {
  hit: number;
  miss: number;
  output: number;
}

export function billedTokens(usage: Usage): BilledTokens {
  return {
    hit: usage.cache_read_input_tokens ?? 0,
    miss: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
    output: usage.output_tokens ?? 0,
  };
}

/** What a request cost, in the table's currency. */
export function requestCost(tokens: BilledTokens, prices: ModelPrices, peak: boolean): number {
  const at = peak ? 1 : 0;
  return (tokens.hit * prices.hit[at] + tokens.miss * prices.miss[at] + tokens.output * prices.output[at]) / 1_000_000;
}
