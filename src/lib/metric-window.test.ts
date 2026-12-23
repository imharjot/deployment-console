import { test } from "node:test";
import assert from "node:assert/strict";
import { lastMinutes, metricPeriod, metricWindow } from "./metric-window.ts";
import { MAX_RANGE_MS } from "./timerange.ts";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const at = (s: string) => Date.parse(`${s}Z`);
const iso = (w: { start: number; end: number }) => [w.start, w.end].map((t) => new Date(t).toISOString().slice(0, 16));
const NOW = at("2026-12-22T08:31:01");

test("start and end sit on bucket boundaries, and the last bucket is one CloudWatch has finished", () => {
  // 24 h at 08:31:01: the 08:25 bucket still misses its last minute (it was read 39 % low), so the window ends at 08:25.
  assert.deepEqual(iso(lastMinutes(1440, NOW)), ["2026-12-21T08:30", "2026-12-22T08:25"]);
  assert.deepEqual(iso(lastMinutes(60, NOW)), ["2026-12-22T07:31", "2026-12-22T08:29"]);
  assert.deepEqual(iso(lastMinutes(10_080, NOW)), ["2026-12-15T08:00", "2026-12-22T08:00"]);
});

test("reading again within a bucket asks for the same window; earlier buckets never move", () => {
  const a = lastMinutes(1440, at("2026-12-22T08:32:00")), b = lastMinutes(1440, at("2026-12-22T08:34:59"));
  assert.deepEqual(a, b);
  const later = lastMinutes(1440, at("2026-12-22T08:47:13"));
  assert.equal((later.end - a.end) % (a.period * 1000), 0);
});

test("the period follows the span and the age of the data", () => {
  assert.deepEqual([1, 3, 3.01, 24, 24.01, 720].map((h) => metricPeriod(h * HOUR, h * HOUR)), [60, 60, 300, 300, 3600, 3600]);
  assert.equal(metricWindow(NOW - 14 * DAY, NOW - 14 * DAY + HOUR, NOW).period, 60);
  assert.equal(metricWindow(NOW - 15 * DAY, NOW - 15 * DAY + HOUR, NOW).period, 300, "1-minute data is gone after 15 days");
  assert.equal(metricWindow(NOW - 63 * DAY, NOW - 63 * DAY + HOUR, NOW).period, 3600, "5-minute data is gone after 63 days");
});

test("a past window covers everything asked for: its last bucket is whole, never cut off", () => {
  assert.deepEqual(iso(metricWindow(at("2026-12-17T09:35:20"), at("2026-12-17T09:55:40"), NOW)), ["2026-12-17T09:35", "2026-12-17T09:56"]);
  // 26 hours in hourly buckets, ending at 11:55: the last 55 minutes are in the 11:00 bucket.
  assert.deepEqual(iso(metricWindow(at("2026-12-17T09:55:00"), at("2026-12-18T11:55:00"), NOW)), ["2026-12-17T09:00", "2026-12-18T12:00"]);
  assert.deepEqual(iso(metricWindow(at("2026-12-17T09:00:00"), at("2026-12-18T11:00:00"), NOW)), ["2026-12-17T09:00", "2026-12-18T11:00"], "an end on a boundary stays");
  // Ended two minutes ago, inside a bucket that isn't finished yet: it stops at the last finished one.
  assert.deepEqual(iso(metricWindow(NOW - 6 * HOUR, NOW - 2 * MIN, NOW)), ["2026-12-22T02:30", "2026-12-22T08:25"]);
});

test("a chart stays readable at every range", () => {
  for (const span of [5 * MIN, HOUR, 3 * HOUR, 6 * HOUR, DAY, 7 * DAY, MAX_RANGE_MS]) {
    const w = metricWindow(NOW - span, NOW, NOW);
    const points = (w.end - w.start) / (w.period * 1000);
    assert.ok(Number.isInteger(points) && points >= 1 && points <= 720, `${span / MIN} min → ${points} points`);
  }
});

test("a window shorter than a bucket, or ending in the future, still has one whole finished bucket", () => {
  assert.deepEqual(iso(metricWindow(NOW - 30_000, NOW, NOW)), ["2026-12-22T08:28", "2026-12-22T08:29"]);
  assert.deepEqual(iso(metricWindow(NOW - 5 * MIN, NOW + HOUR, NOW)), ["2026-12-22T08:26", "2026-12-22T08:29"]);
});
