import { describeError } from '@boss/protocol';
import type { Logger } from '@boss/protocol';
import { AccountError, billedTokens, deepseekRoot, readBalance, readModels } from '@boss/assistant';
import type { AccountModel, Balance, Usage } from '@boss/assistant';
import { AssistantKeys } from './assistant-keys.js';
import type { KeyInfo } from './assistant-keys.js';
import type { AssistantPrices } from './assistant-prices.js';
import type { AssistantUsageTotal, HubStore } from './store.js';

/**
 * Each account's own Secretary (ADR-0049): its DeepSeek key, the model it runs on, its
 * balance and what it has used. The Admin's account has one as a User's does. A key is
 * checked with DeepSeek before it is kept; the models it may use are read when it is
 * saved and every 24 hours after; the balance is read when it is asked for. All three of
 * DeepSeek's answers cost nothing. An address that is not DeepSeek's, such as a local
 * stand-in, has none of them: a key is kept as it is, on HQ's default model.
 */

export const MODELS_REFRESH_MS = 24 * 60 * 60_000;
/** The currency a request is priced in until the account's balance has said which it uses. */
const DEFAULT_CURRENCY = 'CNY';

export interface AssistantAccountsDeps {
  store: HubStore;
  keys: AssistantKeys;
  /** HQ's Secretary: where DeepSeek is and the default model; null when it is off. */
  config: { baseUrl: string; model: string } | null;
  prices: AssistantPrices;
  logger: Logger;
  fetch?: typeof fetch;
}

/** A key HQ would not keep: 400 not a key's shape, 422 refused by DeepSeek, 502 DeepSeek not reached. */
export class AssistantKeyError extends Error {
  constructor(readonly status: number, readonly code: string, readonly key: 'web.secretary.keyMalformed' | 'web.secretary.keyRefused' | 'web.secretary.unreachable') {
    super(code);
  }
}

/** A balance as the page shows it, or why there is none to show. */
export type BalanceView = { status: 'ok'; available: boolean; balances: Balance['balances'] } | { status: 'refused' | 'unreachable' | 'none' };

export interface ModelChoice {
  /** The model the next turn runs on. */
  current: string;
  /** HQ's default, which an account that picked none runs on. */
  default: string;
  /** The model the account picked, while its key may still use it. */
  picked: string | null;
  options: AccountModel[];
}

export class AssistantAccounts {
  private timer: NodeJS.Timeout | null = null;
  private readonly root: string | null;

  constructor(private readonly deps: AssistantAccountsDeps) {
    this.root = deps.config ? deepseekRoot(deps.config.baseUrl) : null;
  }

  /** Whether HQ runs Secretaries at all, so an account has one to set up. */
  get enabled(): boolean {
    return this.deps.config !== null && this.deps.keys.available;
  }

  key(userId: string): string | null {
    return this.enabled ? this.deps.keys.read(userId) : null;
  }

  has(userId: string): boolean {
    return this.key(userId) !== null;
  }

  keyInfo(userId: string): KeyInfo | null {
    return this.enabled ? this.deps.keys.info(userId) : null;
  }

  /** Checks the key with DeepSeek, keeps it, and reads what it may use. */
  async saveKey(userId: string, raw: string): Promise<{ key: KeyInfo; balance: BalanceView }> {
    // The route refuses first, with the Secretary's own unavailable answer.
    if (!this.enabled) throw new Error('this HQ runs no Secretary');
    const key = raw.trim();
    if (!AssistantKeys.wellFormed(key)) throw new AssistantKeyError(400, 'bad_key', 'web.secretary.keyMalformed');
    let balance: BalanceView = { status: 'none' };
    if (this.root) {
      try {
        const read = await readBalance(this.root, key, this.options());
        balance = { status: 'ok', available: read.available, balances: read.balances };
      } catch (error) {
        if (error instanceof AccountError && error.kind === 'key') throw new AssistantKeyError(422, 'key_refused', 'web.secretary.keyRefused');
        throw new AssistantKeyError(502, 'deepseek_unreachable', 'web.secretary.unreachable');
      }
    }
    const info = this.deps.keys.save(userId, key);
    if (balance.status === 'ok') this.noteCurrency(userId, balance.balances);
    await this.refreshModels(userId);
    return { key: info, balance };
  }

  removeKey(userId: string): boolean {
    return this.deps.keys.remove(userId);
  }

  /** The key's balance now, read from DeepSeek. */
  async balance(userId: string): Promise<BalanceView> {
    const key = this.key(userId);
    if (!key || !this.root) return { status: 'none' };
    try {
      const read = await readBalance(this.root, key, this.options());
      this.noteCurrency(userId, read.balances);
      return { status: 'ok', available: read.available, balances: read.balances };
    } catch (error) {
      return { status: error instanceof AccountError && error.kind === 'key' ? 'refused' : 'unreachable' };
    }
  }

  /** Reads the models the key may use; one that cannot be read keeps the last list. */
  async refreshModels(userId: string, now = Date.now()): Promise<void> {
    const key = this.key(userId);
    if (!key || !this.root) return;
    try {
      const models = await readModels(this.root, key, this.options());
      this.deps.store.setAssistantModels(userId, models, now);
    } catch (error) {
      this.deps.logger.warn('the models a Secretary key may use could not be read', { user: userId, error: describeError(error) });
    }
  }

  /** The model an account's next turn runs on, and what it may pick from. */
  models(userId: string): ModelChoice {
    const fallback = this.deps.config?.model ?? '';
    const row = this.deps.store.assistantSettings(userId);
    let options: AccountModel[];
    try {
      options = row?.models ? (JSON.parse(row.models) as AccountModel[]).filter((model) => typeof model?.id === 'string') : [];
    } catch {
      options = [];
    }
    // A model the key no longer lists is not run on; neither is one never listed.
    const picked = row?.model && options.some((model) => model.id === row.model) ? row.model : null;
    if (!options.some((model) => model.id === fallback)) options = [{ id: fallback, name: null }, ...options];
    return { current: picked ?? fallback, default: fallback, picked, options };
  }

  modelFor(userId: string): string {
    return this.models(userId).current;
  }

  /** Picks a model the key may use; null goes back to HQ's default. False when it may not use that one. */
  setModel(userId: string, model: string | null): boolean {
    if (model !== null && !this.models(userId).options.some((option) => option.id === model)) return false;
    this.deps.store.setAssistantModel(userId, model === this.deps.config?.model ? null : model);
    return true;
  }

  /** Records one model request, priced now when HQ has the price. */
  record(userId: string, turn: string, model: string, usage: Usage, at = Date.now()): void {
    const tokens = billedTokens(usage);
    if (!tokens.hit && !tokens.miss && !tokens.output) return;
    const currency = this.deps.store.assistantSettings(userId)?.currency ?? DEFAULT_CURRENCY;
    const cost = this.deps.prices.cost(currency, model, tokens, at);
    this.deps.store.addAssistantUsage({ owner_id: userId, turn, at, model, hit: tokens.hit, miss: tokens.miss, output: tokens.output, currency, cost });
  }

  /** Today, this month and all of it, as days and months fall in `zone`. */
  usage(userId: string, zone: string, now = Date.now()): { today: AssistantUsageTotal; month: AssistantUsageTotal; all: AssistantUsageTotal; currency: string; prices_at: number | null } {
    const currency = this.deps.store.assistantSettings(userId)?.currency ?? DEFAULT_CURRENCY;
    return {
      currency,
      today: this.deps.store.assistantUsageSince(userId, startOf(now, zone, 'day')),
      month: this.deps.store.assistantUsageSince(userId, startOf(now, zone, 'month')),
      all: this.deps.store.assistantUsageSince(userId, 0),
      prices_at: this.deps.prices.fetchedAt(currency),
    };
  }

  /** Reads every key's models now, so a key HQ moved or kept has its list, and again each day, as the account that owns it. */
  start(): void {
    if (!this.enabled || !this.root || this.timer) return;
    const refresh = () => void this.refreshAll().catch((error: unknown) => this.deps.logger.warn('the models Secretary keys may use could not be read', { error: describeError(error) }));
    refresh();
    this.timer = setInterval(refresh, MODELS_REFRESH_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async refreshAll(now = Date.now()): Promise<void> {
    for (const user of this.deps.store.listUsers()) {
      if (user.disabled_at === null && this.has(user.id)) await this.refreshModels(user.id, now);
    }
  }

  private noteCurrency(userId: string, balances: Balance['balances']): void {
    const currency = balances.find((balance) => balance.currency === 'CNY' || balance.currency === 'USD')?.currency;
    if (currency && currency !== this.deps.store.assistantSettings(userId)?.currency) this.deps.store.setAssistantCurrency(userId, currency);
  }

  private options(): { fetch?: typeof fetch } {
    return this.deps.fetch ? { fetch: this.deps.fetch } : {};
  }
}

/**
 * When the day or the month that `now` falls in began, in `zone`: the instant the clock
 * there read midnight. An unknown zone counts in UTC.
 */
export function startOf(now: number, zone: string, unit: 'day' | 'month'): number {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' });
  } catch {
    format = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' });
  }
  const wall = (at: number) => {
    const parts = Object.fromEntries(format.formatToParts(at).filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
    return { year: parts.year!, month: parts.month!, day: parts.day!, at: Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!) };
  };
  const today = wall(now);
  const target = Date.UTC(today.year, today.month - 1, unit === 'month' ? 1 : today.day);
  // The zone's offset at that midnight, found from its offset now and corrected once for a change of clocks between.
  let guess = target - (today.at - Math.floor(now / 1000) * 1000);
  guess = target - (wall(guess).at - guess);
  return guess;
}
