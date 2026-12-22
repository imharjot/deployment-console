import assert from "node:assert/strict";
import { test } from "node:test";
import { fromInput, last, parseSpan, rangeFromParams, rangeLabel, rangeProblem, rangeToParams, readRange, resolveRange, shiftRange, toInput, widenRange, type TimeRange } from "./timerange.ts";

const NOW = Date.UTC(2026, 11, 22, 8, 0, 0);

test("a range survives the URL", () => {
  for (const r of [last(15), last(360), last(1440), last(43_200), { kind: "between", from: NOW - 3_600_000, to: NOW } as TimeRange]) {
    const p = new URLSearchParams("env=staging&minutes=5");
    rangeToParams(p, r);
    assert.deepEqual(rangeFromParams(p), r);
    assert.equal(p.get("env"), "staging");
    assert.equal(p.get("minutes"), null, "the old form is replaced");
  }
});

test("older links with ?minutes= still open their window; nonsense is ignored", () => {
  assert.deepEqual(rangeFromParams(new URLSearchParams("minutes=360")), last(360));
  for (const s of ["range=0m", "range=99d", "range=abc", "from=x&to=y", "from=2026-12-22T09:00:00Z&to=2026-12-22T08:00:00Z", ""]) assert.equal(rangeFromParams(new URLSearchParams(s)), undefined, s);
  assert.equal(parseSpan("2h"), 120);
});

test("limits are explained in words", () => {
  assert.equal(rangeProblem(NOW - 60_000, NOW, NOW), undefined);
  assert.equal(rangeProblem(NOW - 30 * 86_400_000, NOW, NOW), undefined);
  assert.match(rangeProblem(NOW - 31 * 86_400_000, NOW, NOW)!, /30 days/);
  assert.match(rangeProblem(NOW, NOW - 1, NOW)!, /after the start/);
  assert.match(rangeProblem(NOW + 1, NOW + 60_000, NOW)!, /future/);
  assert.match(rangeProblem(NaN, NOW, NOW)!, /both/);
});

test("labels name the day once when both ends share it", () => {
  assert.equal(rangeLabel(last(360)), "Last 6 hours");
  assert.equal(rangeLabel({ kind: "between", from: Date.UTC(2026, 11, 21, 14), to: Date.UTC(2026, 11, 21, 15) }, true, NOW), "21 Dec, 14:00 – 15:00");
  assert.equal(rangeLabel({ kind: "between", from: Date.UTC(2026, 11, 21, 22), to: Date.UTC(2026, 11, 22, 2) }, true, NOW), "21 Dec, 22:00 – 22 Dec, 02:00");
});

test("a label names the year on both ends when either is in another one", () => {
  const label = (from: string, to: string, now = NOW) => rangeLabel({ kind: "between", from: Date.parse(from), to: Date.parse(to) }, true, now);
  assert.equal(label("2025-12-21T05:30Z", "2025-12-21T06:30Z"), "21 Dec 2025, 05:30 – 06:30");
  assert.equal(label("2020-01-01T00:00Z", "2026-01-01T00:00Z"), "01 Jan 2020, 00:00 – 01 Jan 2026, 00:00");
  assert.equal(label("2025-12-31T22:00Z", "2026-01-01T02:00Z", Date.UTC(2026, 0, 1, 3)), "31 Dec 2025, 22:00 – 01 Jan 2026, 02:00");
});

test("a link's range is used only when it can be shown; otherwise the page's own, with the reason", () => {
  const read = (q: string) => readRange(new URLSearchParams(q), last(60), NOW);
  assert.deepEqual(read("env=staging"), { range: last(60) }, "no range in the link: nothing to explain");
  assert.deepEqual(read("range=6h"), { range: last(360) });
  assert.deepEqual(read("from=2026-12-21T05:00:00Z&to=2026-12-21T06:00:00Z"), { range: { kind: "between", from: Date.UTC(2026, 11, 21, 5), to: Date.UTC(2026, 11, 21, 6) } });
  for (const [q, why] of [
    ["from=2020-01-01&to=2026-01-01", /30 days/],
    ["from=2027-01-01&to=2027-02-01", /future/],
    ["from=2026-12-22T07:00:00Z&to=2026-12-22T06:00:00Z", /after the start/],
    ["from=2026-12-22T07:00:00Z", /both/],
    ["range=99d", /99d/],
    ["minutes=43201", /43201/],
  ] as const) {
    const r = read(q);
    assert.deepEqual(r.range, last(60), q);
    assert.match(r.problem!, why, q);
  }
});

test("datetime inputs round-trip in local time and in UTC", () => {
  for (const utc of [true, false]) assert.equal(fromInput(toInput(NOW, utc), utc), NOW);
  assert.ok(Number.isNaN(fromInput("yesterday")));
  assert.deepEqual(resolveRange(last(60), NOW), { start: NOW - 3_600_000, end: NOW });
});

test("earlier and later move by the window's own length; later ends at now, where it follows the clock again", () => {
  const back = shiftRange(last(60), -1, NOW);
  assert.deepEqual(back, { kind: "between", from: NOW - 7_200_000, to: NOW - 3_600_000 });
  const further = shiftRange(back, -1, NOW);
  assert.deepEqual(shiftRange(further, 1, NOW), back);
  assert.deepEqual(shiftRange(back, 1, NOW), last(60));
  // The clock moves on between the two presses: a minute, or a twentieth of a longer window, still means "back to now".
  assert.deepEqual(shiftRange(back, 1, NOW + 3_000), last(60));
  assert.deepEqual(shiftRange(back, 1, NOW + 180_000), last(60));
  assert.deepEqual(shiftRange(back, 1, NOW + 600_000), { kind: "between", from: NOW - 3_600_000, to: NOW }, "read for ten minutes: the window in between comes first");
  assert.deepEqual(shiftRange(shiftRange(last(5), -1, NOW), 1, NOW + 59_000), last(5));
  const odd: TimeRange = { kind: "between", from: NOW - 100_500, to: NOW - 10_000 };
  assert.deepEqual(shiftRange(odd, 1, NOW), { kind: "between", from: NOW - 90_500, to: NOW }, "no minutes to follow: fixed, ending now");
});

test("wider is the next preset, or twice the length around the same middle, up to the limit and never past now", () => {
  assert.deepEqual(widenRange(last(60), NOW), last(180));
  assert.equal(widenRange(last(43_200), NOW), undefined);
  const day = 86_400_000;
  assert.deepEqual(widenRange({ kind: "between", from: NOW - 5 * day, to: NOW - 4 * day }, NOW), { kind: "between", from: NOW - 5.5 * day, to: NOW - 3.5 * day });
  assert.deepEqual(widenRange({ kind: "between", from: NOW - 2 * day, to: NOW }, NOW), { kind: "between", from: NOW - 4 * day, to: NOW });
  const most = widenRange({ kind: "between", from: NOW - 80 * day, to: NOW - 60 * day }, NOW)!;
  const w = resolveRange(most, NOW);
  assert.equal(w.end - w.start, 30 * day);
  assert.equal(rangeProblem(w.start, w.end, NOW), undefined);
  assert.equal(widenRange(most, NOW), undefined);
});
