// The window and bucket size of a CloudWatch metric read (pure). Buckets sit on the clock (…:00, …:05, 14:00), so a
// value never changes because the page was read a minute later, and the window ends at the last bucket CloudWatch has
// finished: a half-published bucket would draw a drop that didn't happen.
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export interface MetricWindow {
  start: number; // ms, on a bucket boundary
  end: number; // ms, on a bucket boundary; exclusive: the last bucket is [end - period, end)
  period: number; // seconds
}

// How long after a minute is over its numbers are final. Measured on a load balancer: a minute's request count kept
// growing for up to 50 s after the minute ended.
const SETTLE_MS = 90 * SEC;

// The bucket size for a window. Wider windows get wider buckets, so a month is about 720 points a series, and so do old
// ones: CloudWatch keeps 1-minute data for 15 days and 5-minute data for 63.
export function metricPeriod(spanMs: number, ageMs: number): number {
  if (spanMs <= 3 * HOUR && ageMs < 15 * DAY) return 60;
  if (spanMs <= DAY && ageMs < 63 * DAY) return 300;
  return 3600;
}

// The whole buckets that cover start to end: the start is rounded down and the end up, so what happened just before the
// end is never cut off, but the window stops at the last bucket CloudWatch has finished. At least one bucket. Two reads
// within the same bucket ask for the same window, so it can be a cache key.
export function metricWindow(start: number, end: number, now = Date.now()): MetricWindow {
  const period = metricPeriod(end - start, now - start);
  const step = period * SEC;
  const floor = (t: number) => Math.floor(t / step) * step;
  const to = Math.min(Math.ceil(end / step) * step, floor(now - SETTLE_MS));
  return { start: Math.min(floor(start), to - step), end: to, period };
}

// The last N minutes.
export const lastMinutes = (minutes: number, now = Date.now()): MetricWindow => metricWindow(now - minutes * MIN, now, now);
