import assert from "node:assert/strict";
import { test } from "node:test";
import { fromInput, last, parseSpan, rangeFromParams, rangeLabel, rangeProblem, rangeToParams, resolveRange, toInput, type TimeRange } from "./timerange.ts";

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
  assert.equal(rangeLabel({ kind: "between", from: Date.UTC(2026, 11, 21, 14), to: Date.UTC(2026, 11, 21, 15) }, true), "21 Dec, 14:00 – 15:00");
  assert.equal(rangeLabel({ kind: "between", from: Date.UTC(2026, 11, 21, 22), to: Date.UTC(2026, 11, 22, 2) }, true), "21 Dec, 22:00 – 22 Dec, 02:00");
});

test("datetime inputs round-trip in local time and in UTC", () => {
  for (const utc of [true, false]) assert.equal(fromInput(toInput(NOW, utc), utc), NOW);
  assert.ok(Number.isNaN(fromInput("yesterday")));
  assert.deepEqual(resolveRange(last(60), NOW), { start: NOW - 3_600_000, end: NOW });
});
