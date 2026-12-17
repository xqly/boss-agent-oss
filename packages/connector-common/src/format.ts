import { english, type BossTranslator } from '@boss/i18n';

export function formatDuration(ms: number, { t }: BossTranslator = english): string {
  if (ms < 1_000) return t('common.duration.ms', { n: ms });
  // 59.95s and up would render as "60.0s" via toFixed; let it carry instead.
  if (ms < 59_950) return t('common.duration.seconds', { n: (ms / 1_000).toFixed(1) });
  // Round once, then split, so seconds can never come out as 60 ("1m60s").
  const totalSeconds = Math.round(ms / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return t('common.duration.minutes', { m: minutes, s: seconds.toString().padStart(2, '0') });
  return t('common.duration.hours', { h: Math.floor(minutes / 60), m: (minutes % 60).toString().padStart(2, '0') });
}

export function formatAge(ms: number, i18n: BossTranslator = english): string {
  return formatDuration(ms, i18n);
}

export function formatCost(usd: number | null): string | null {
  if (usd === null || usd <= 0) return null;
  return usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`;
}

/** Shortens a single-line value for a card, keeping both ends visible. */
export function ellipsise(value: string, max: number): string {
  const single = value.replace(/\s+/g, ' ').trim();
  if (single.length <= max) return single;
  const head = Math.ceil((max - 1) * 0.7);
  const tail = max - 1 - head;
  return `${single.slice(0, head)}…${single.slice(single.length - tail)}`;
}

/** A bounded prose excerpt that keeps Markdown's newlines and indentation. */
export function prosePreview(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** "about 9m59s" is a strange thing to say. Only used where the text says "about". */
export function roundToMinute(ms: number): number {
  return Math.max(Math.round(ms / 60_000), 1) * 60_000;
}

/** A size in bytes, as a person reads one: `548 MB`, `2.0 GB`. */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 || value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** How long something has been up, from seconds: minutes, then hours, then days. */
export function formatUptime(seconds: number, i18n: BossTranslator = english): string {
  const ms = Math.max(0, seconds) * 1_000;
  if (ms < 60_000) return formatDuration(Math.round(ms / 1_000) * 1_000, i18n);
  if (ms < 24 * 3_600_000) return formatDuration(Math.round(ms / 60_000) * 60_000, i18n);
  const hours = Math.floor(ms / 3_600_000);
  return i18n.t('common.duration.days', { d: Math.floor(hours / 24), h: hours % 24 });
}
