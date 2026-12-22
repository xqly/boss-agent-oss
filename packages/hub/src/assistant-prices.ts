import { describeError } from '@boss/protocol';
import type { Logger } from '@boss/protocol';
import { isPeak, PRICING_PAGES, readPricing, requestCost } from '@boss/assistant';
import type { BilledTokens, Currency, PriceTable } from '@boss/assistant';
import type { HubStore } from './store.js';

/**
 * What each Secretary request cost (ADR-0049). HQ reads DeepSeek's price page itself, when
 * it starts and every 24 hours after, in yuan from the Chinese page and in dollars from
 * the English one, and keeps the last table it could read: a page it cannot read or no
 * longer understands leaves the old prices in use and a warning in HQ's log.
 *
 * A request is priced when it is recorded, at that hour's price, so a later change of
 * price leaves what was spent alone. Requests made before HQ had any prices are priced
 * when it first reads them. Public holidays are not known, so they cost the peak price.
 */

export const PRICES_REFRESH_MS = 24 * 60 * 60_000;
const CURRENCIES = Object.keys(PRICING_PAGES) as Currency[];

export interface AssistantPricesDeps {
  store: HubStore;
  logger: Logger;
  /** Whether HQ's Secretary talks to DeepSeek itself, whose prices these are. */
  enabled: boolean;
  fetch?: typeof fetch;
}

export class AssistantPrices {
  private timer: NodeJS.Timeout | null = null;
  private readonly tables = new Map<string, PriceTable>();

  constructor(private readonly deps: AssistantPricesDeps) {
    for (const currency of CURRENCIES) {
      const stored = deps.store.assistantPrices(currency);
      if (!stored) continue;
      try {
        this.tables.set(currency, JSON.parse(stored.body) as PriceTable);
      } catch { /* A table that cannot be read is read again from DeepSeek. */ }
    }
  }

  start(): void {
    if (!this.deps.enabled || this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), PRICES_REFRESH_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Reads both price pages; each that reads is kept, and prices what was waiting on it. */
  async refresh(now = Date.now()): Promise<void> {
    for (const currency of CURRENCIES) {
      try {
        const table = await readPricing(currency, this.deps.fetch ? { fetch: this.deps.fetch } : {});
        this.deps.store.setAssistantPrices(currency, JSON.stringify(table), now);
        this.tables.set(currency, table);
        this.fill(currency);
        if (!table.peak) this.deps.logger.warn('DeepSeek\'s price page no longer says when its peak hours are; every request is priced at peak', { currency });
      } catch (error) {
        this.deps.logger.warn('DeepSeek\'s prices could not be read; the last ones read stay in use', { currency, error: describeError(error) });
      }
    }
  }

  /** When the prices in `currency` were last read; null while none have been. */
  fetchedAt(currency: string): number | null {
    return this.deps.store.assistantPrices(currency)?.fetched_at ?? null;
  }

  /** What a request cost, in `currency`; null without a price for its model. */
  cost(currency: string, model: string, tokens: BilledTokens, at: number): number | null {
    const table = this.tables.get(currency);
    const prices = table?.models[model];
    if (!table || !prices) return null;
    return requestCost(tokens, prices, isPeak(at, table.peak));
  }

  private fill(currency: string): void {
    const table = this.tables.get(currency);
    if (!table) return;
    const costs: Array<{ id: number; cost: number }> = [];
    for (const row of this.deps.store.unpricedAssistantUsage(currency)) {
      const prices = table.models[row.model];
      if (prices) costs.push({ id: row.id, cost: requestCost({ hit: row.hit, miss: row.miss, output: row.output }, prices, isPeak(row.at, table.peak)) });
    }
    if (costs.length) this.deps.store.priceAssistantUsage(costs);
  }
}
