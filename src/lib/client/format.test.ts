import { test } from "node:test";
import assert from "node:assert/strict";
import { renderChild, srcUrl } from "../render-tsx.ts";
import { ago, agoChangesAt, asOf, clock, dayKey, dayLabel, loadedAs, stamp, timeChangesAt, timeText, zone } from "./format.ts";

test("relative times count whole minutes, never seconds, and say when they next change", () => {
  const t = Date.parse("2026-10-28T10:00:00Z");
  assert.equal(ago(t, t + 59_000), "just now");
  assert.equal(ago(t, t + 60_000), "1m ago");
  assert.equal(ago(t, t + 3_599_000), "59m ago");
  assert.equal(ago(t, t + 3_600_000), "1h ago");
  assert.equal(ago(t, t + 86_400_000), "1d ago");
  assert.equal(ago(t, t - 5_000), "just now", "a clock slightly behind the server's");
  assert.equal(ago(undefined), "—");
  assert.equal(agoChangesAt(t, t + 19_000), t + 60_000, "just now → 1m ago");
  assert.equal(agoChangesAt(t, t + 61_000), t + 120_000);
  assert.equal(agoChangesAt(t, t + 3_599_999), t + 3_600_000, "59m → 1h");
  assert.equal(agoChangesAt(t, t + 5_400_000), t + 7_200_000, "hourly from an hour on");
  assert.equal(agoChangesAt(t, t + 90_000_000), t + 172_800_000, "daily from a day on");
  assert.equal(agoChangesAt(new Date(t).toISOString(), t), t + 60_000);
  assert.equal(agoChangesAt(undefined, t), undefined);
  for (const age of [0, 19_000, 61_000, 3_599_999, 5_400_000, 90_000_000]) {
    const next = agoChangesAt(t, t + age)!;
    assert.notEqual(ago(t, next), ago(t, next - 1), `the label changes at ${next - t} ms`);
  }
});

const NOW = Date.UTC(2026, 11, 22, 8, 32, 51, 195);
const HOUR = 3_600_000;

test("a time is relative for a day, then the moment itself, day first and on a 24-hour clock", () => {
  assert.equal(timeText(NOW - 5 * 60_000, NOW, "utc"), "5m ago");
  assert.equal(timeText(NOW - 23 * HOUR, NOW, "utc"), "23h ago");
  assert.equal(timeText(NOW - 24 * HOUR, NOW, "utc"), "21 Dec 08:32");
  assert.equal(timeText(Date.UTC(2026, 11, 20, 0, 5), NOW, "utc"), "20 Dec 00:05", "midnight is 00, not 24");
  assert.equal(timeText(Date.UTC(2025, 11, 21, 14, 2), NOW, "utc"), "21 Dec 2025 14:02", "another year is named");
  assert.equal(timeText(NOW + 20_000, NOW, "utc"), "just now", "a clock slightly behind the server's");
  assert.equal(timeText(NOW + 2 * HOUR, NOW, "utc"), "22 Dec 10:32", "a time to come is never 'just now'");
  for (const v of [undefined, 0, "nonsense"]) assert.equal(timeText(v, NOW), "—");
  for (const at of [NOW, NOW - 90_000, NOW - 5 * HOUR, NOW - 23.5 * HOUR, NOW + 2 * HOUR]) {
    const next = timeChangesAt(at, NOW)!;
    assert.notEqual(timeText(at, next, "utc"), timeText(at, next - 1, "utc"));
  }
  assert.equal(timeChangesAt(NOW - 25 * HOUR, NOW), undefined, "a fixed moment never changes");
});

test("every format follows the chosen zone and names it", () => {
  const year = new Date().getUTCFullYear();
  const at = Date.UTC(year, 5, 1, 14, 2, 11, 7);
  assert.equal(stamp(at, "utc"), "01 Jun 14:02:11 UTC");
  assert.equal(clock(at, "utc"), "14:02:11.007");
  assert.equal(zone(at, "utc"), "UTC");
  assert.equal(asOf(NOW - HOUR, NOW, "utc"), "07:32 UTC");
  assert.equal(asOf(NOW - 26 * HOUR, NOW, "utc"), "21 Dec 06:32 UTC");
  assert.equal(stamp(undefined), "—");
});

test("days are grouped by the chosen zone's calendar", () => {
  assert.equal(dayLabel(NOW - HOUR, NOW, "utc"), "Today");
  assert.equal(dayLabel(NOW - 12 * HOUR, NOW, "utc"), "Yesterday");
  assert.equal(dayLabel(NOW - 60 * HOUR, NOW, "utc"), "Sat 19 Dec");
  assert.notEqual(dayKey(Date.UTC(2025, 11, 22), "utc"), dayKey(Date.UTC(2026, 11, 22), "utc"));
});

test("a failed poll keeps what was loaded; only a first load that failed is an error", () => {
  const none = (d: unknown[]) => !d.length;
  assert.equal(loadedAs({}, none), "loading");
  assert.equal(loadedAs({ error: new Error("HTTP 502") }, none), "error");
  assert.equal(loadedAs({ data: [1], error: new Error("HTTP 502") }, none), "data");
  assert.equal(loadedAs({ data: [], error: new Error("HTTP 502") }, none), "empty");
  assert.equal(loadedAs({ data: [1] }, none), "data");
});

// In a viewer's zone (India, UTC+5:30), rendered as the browser would.
test("one component shows every time: its tooltip gives local time and UTC; kept data stays under a banner", () => {
  const o = renderChild(`
process.env.TZ = "Asia/Kolkata";
const { createElement: h } = await import("react");
const { renderToString } = await import("react-dom/server");
const f = await import(${srcUrl("lib/client/format.ts")});
const { Time } = await import(${srcUrl("components/ui.tsx")});
const { Loaded } = await import(${srcUrl("components/loaded.tsx")});
const at = ${NOW};
const show = (swr) => renderToString(h(Loaded, { swr: { mutate() {}, ...swr }, source: "ECS events", title: "Couldn't load events", empty: "nothing yet", loading: "wait" }, (d) => "rows: " + d.join(",")));
console.log(JSON.stringify({
  local: f.stamp(at, "local"), both: f.stampBoth(at), text: f.timeText(at - 30 * 3600_000, at, "local"),
  day: [f.dayKey(Date.UTC(2026, 11, 21, 20), "local"), f.dayKey(Date.UTC(2026, 11, 21, 20), "utc")],
  time: renderToString(h(Time, { at })),
  loading: show({}), error: show({ error: new Error("HTTP 502") }), kept: show({ data: [1, 2], error: new Error("HTTP 502") }), empty: show({ data: [] }),
}));`);
  assert.match(o.local, /^22 Dec( 2026)? 14:02:51 \S+$/);
  assert.match(o.both, /^22 Dec( 2026)? 14:02:51 \S+ · 22 Dec( 2026)? 08:32:51 UTC$/);
  assert.equal(o.text, "21 Dec 08:02");
  assert.notEqual(o.day[0], o.day[1], "20:00 UTC is already the next day in India");
  assert.match(o.time, /<time[^>]*dateTime="2026-12-22T08:32:51.195Z"/i);
  assert.equal(o.loading, "wait");
  assert.match(o.error, /Couldn&#x27;t load events[\s\S]*HTTP 502[\s\S]*Try again/);
  assert.match(o.kept, /rows: 1,2/);
  assert.doesNotMatch(o.kept, /Couldn/);
  assert.match(o.empty, /nothing yet/);
});
