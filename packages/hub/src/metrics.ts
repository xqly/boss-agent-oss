import type { NodeReport, SystemReport } from '@boss/protocol';

export const METRIC_INTERVAL_MS = 60_000;
export const METRIC_RETENTION_MS = 7 * 24 * 60 * METRIC_INTERVAL_MS;
export const METRIC_GAP_MS = METRIC_INTERVAL_MS * 1.5;
export const METRIC_RANGES = {
  '1h': { duration: 60 * METRIC_INTERVAL_MS, bucket: METRIC_INTERVAL_MS },
  '24h': { duration: 24 * 60 * METRIC_INTERVAL_MS, bucket: 5 * METRIC_INTERVAL_MS },
  '7d': { duration: METRIC_RETENTION_MS, bucket: 30 * METRIC_INTERVAL_MS },
} as const;
export type MetricRange = keyof typeof METRIC_RANGES;

/** Numeric readings only. Receipt time, on the Hub's clock, orders the history. */
export interface MetricSample {
  received_at: number;
  sampled_at: number;
  cpu_usage: number | null;
  cpu_sample_ms: number | null;
  memory_total: number | null;
  memory_available: number | null;
  disk_total: number | null;
  disk_free: number | null;
}

export interface MetricValue {
  mean: number;
  peak: number;
}

export interface MetricPoint {
  at: number;
  until: number;
  sampled_at: number;
  samples: number;
  break_before: boolean;
  cpu: MetricValue | null;
  memory: MetricValue | null;
  disk: MetricValue | null;
}

export interface MetricHistory {
  range: MetricRange;
  from: number;
  to: number;
  sample_interval_ms: number;
  interval_ms: number;
  points: MetricPoint[];
}

function nonnegative(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function usedFraction(total: number | null, available: number | null): number | null {
  return total !== null && total > 0 && available !== null && available >= 0 && available <= total
    ? (total - available) / total : null;
}

export function metricSample(report: Pick<NodeReport | SystemReport, 'sampled_at' | 'resources'>, receivedAt: number): MetricSample {
  const { cpu, memory, disk } = report.resources;
  const usage = nonnegative(cpu?.usage);
  const period = nonnegative(cpu?.sample_ms);
  return {
    received_at: receivedAt,
    sampled_at: Number.isFinite(report.sampled_at) ? report.sampled_at : receivedAt,
    // A reading averaged over an outage cannot describe the minute of its return.
    cpu_usage: usage !== null && usage <= 1 && period !== null && period > 0 && period <= METRIC_GAP_MS ? usage : null,
    cpu_sample_ms: period,
    memory_total: nonnegative(memory?.total),
    memory_available: nonnegative(memory?.available),
    disk_total: nonnegative(disk?.total),
    disk_free: nonnegative(disk?.free),
  };
}

/** Split at missing minutes and unavailable readings, even inside an aggregate bucket. */
export function metricHistory(samples: MetricSample[], range: MetricRange, now: number): MetricHistory {
  const { duration, bucket } = METRIC_RANGES[range];
  const points: MetricPoint[] = [];
  let previous: MetricSample | undefined;
  for (const sample of samples) {
    if (sample.received_at < now - duration || sample.received_at > now) continue;
    const values = {
      cpu: sample.cpu_usage,
      memory: usedFraction(sample.memory_total, sample.memory_available),
      disk: usedFraction(sample.disk_total, sample.disk_free),
    };
    const last = points.at(-1);
    const gap = previous !== undefined && sample.received_at - previous.received_at > METRIC_GAP_MS;
    const sameAvailability = last && (['cpu', 'memory', 'disk'] as const).every((key) => (last[key] === null) === (values[key] === null));
    if (last && !gap && sameAvailability && Math.floor(last.at / bucket) === Math.floor(sample.received_at / bucket)) {
      for (const key of ['cpu', 'memory', 'disk'] as const) {
        const value = values[key];
        const aggregate = last[key];
        if (aggregate && value !== null) {
          aggregate.mean = (aggregate.mean * last.samples + value) / (last.samples + 1);
          aggregate.peak = Math.max(aggregate.peak, value);
        }
      }
      last.samples++;
      last.until = sample.received_at;
      last.sampled_at = sample.sampled_at;
    } else {
      const value = (number: number | null): MetricValue | null => number === null ? null : { mean: number, peak: number };
      points.push({
        at: sample.received_at, until: sample.received_at, sampled_at: sample.sampled_at, samples: 1,
        break_before: gap,
        cpu: value(values.cpu), memory: value(values.memory), disk: value(values.disk),
      });
    }
    previous = sample;
  }
  return { range, from: now - duration, to: now, sample_interval_ms: METRIC_INTERVAL_MS, interval_ms: bucket, points };
}
