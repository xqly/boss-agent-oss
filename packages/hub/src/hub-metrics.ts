import { describeError, readSystemReport, systemReadings, type Logger, type SystemReport } from '@boss/protocol';
import { METRIC_INTERVAL_MS, metricSample } from './metrics.js';
import type { HubStore } from './store.js';

export interface HubMetricsOptions {
  store: HubStore;
  logger: Logger;
  version: string;
  startedAt: number;
  now?: () => number;
  read?: () => SystemReport;
}

/** Sampling is independent of browser traffic. No timer or write survives stop(). */
export class HubMetrics {
  private timer: NodeJS.Timeout | null = null;
  private lastPruned = -Infinity;
  private readonly now: () => number;
  private readonly read: () => SystemReport;
  private report: SystemReport | null = null;
  private reportAt: number | null = null;
  private failed = false;

  constructor(private readonly options: HubMetricsOptions) {
    this.now = options.now ?? Date.now;
    // Separate CPU counter baseline from other readers in the same process.
    const system = { ...systemReadings };
    this.read = options.read ?? (() => readSystemReport({
      version: options.version, startedAt: options.startedAt, now: this.now, system,
    }));
  }

  get current(): { report: SystemReport | null; report_at: number | null; collection_failed: boolean } {
    return { report: this.report, report_at: this.reportAt, collection_failed: this.failed };
  }

  start(): void {
    if (this.timer) return;
    this.sample();
    this.timer = setInterval(() => this.sample(), METRIC_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Synchronous readings cannot overlap; failures keep the last known report. */
  sample(): void {
    const now = this.now();
    try {
      if (now - this.lastPruned >= 60 * METRIC_INTERVAL_MS) {
        this.options.store.pruneMetrics(now);
        this.lastPruned = now;
      }
      const report = this.read();
      this.options.store.saveHubMetric(metricSample(report, now));
      this.report = report;
      this.reportAt = now;
      this.failed = false;
    } catch (error) {
      this.failed = true;
      this.options.logger.warn('could not sample Hub resources', { error: describeError(error) });
    }
  }
}
