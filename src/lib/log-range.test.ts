import { test } from "node:test";
import assert from "node:assert/strict";
import { countLines, countRows, countsQuery, emptyBins, lineFilter, linesQuery, literalFilter, planOf, rowsToEvents } from "./log-range.ts";
import type { Target } from "./log-targets.ts";

const T = Date.UTC(2026, 0, 1, 12);
const api: Target = { service: "api", container: "app", region: "us-east-1", group: "/ecs/api", prefix: "ecs/app/" };
const web: Target = { service: "web", container: "app", region: "us-east-1", group: "/ecs/web", prefix: "ecs/app/" };

test("a filter and a level are read as the browser reads them; what can't be read or run is a 400 that says why", () => {
  assert.equal(lineFilter("", ""), undefined);
  assert.equal(lineFilter(null, "trace"), undefined, "every line passes");
  const f = lineFilter("checkout service:api", "warn")!;
  assert.ok(f.test('{"level":50,"msg":"checkout failed"}', "ecs/app/1", "api"));
  assert.ok(!f.test('{"level":30,"msg":"checkout"}', "ecs/app/1", "api"));
  assert.ok(!f.test('{"level":50,"msg":"checkout failed"}', "ecs/app/1", "web"));
  assert.ok(lineFilter(null, "5")!.test("ERROR: x", "s", "a"));
  assert.throws(() => lineFilter("(a", null), { status: 400 });
  assert.throws(() => lineFilter("", "loud"), { status: 400, message: /level must be one of trace, debug/ });
  assert.throws(() => planOf([api], lineFilter("/(?<=a)b/", null)), { status: 400 });
  const literal = literalFilter('say "level:error" \\d')!;
  assert.ok(literal.test('they SAY "level:error" \\d now', "s", "a") && !literal.test("level:error", "s", "a"));
});

test("both queries are bounded to the services' streams and the millisecond, and parse the level once", () => {
  const f = lineFilter("timeout", "error"), w = { from: T + 5, to: T + 60_007 };
  const lines = linesQuery([api, web], planOf([api, web], f), w, 500).split("\n| ");
  assert.match(lines[0], /^filter \(@log like \/:\\\/ecs\\\/api\$\/ and @logStream like/);
  assert.equal(lines[1], `filter toMillis(@timestamp) >= ${T + 5} and toMillis(@timestamp) <= ${T + 60_007}`);
  assert.deepEqual(lines.slice(-3), ["sort @timestamp desc", "limit 500", "display @timestamp, @message, @logStream, @log, @ingestionTime"]);
  for (const level of ["error", null]) {
    const q = countsQuery([api], planOf([api], lineFilter("timeout", level)), w, "1m");
    assert.equal(q.split(" as lvraw").length, 2, String(level));
    assert.ok(q.endsWith("stats count(*) as n by bin(1m) as t, lvraw"));
  }
});

// A line's pointer, as far as its order goes: field 2 is the position in the stream.
const ptr = (n: number) => Buffer.from([16, n]).toString("base64");
const row = (at: string, msg: string, log: string, stream: string, n: number) => ({ "@timestamp": at, "@message": msg, "@log": `123456789012:${log}`, "@logStream": stream, "@ptr": ptr(n) });

test("rows go to the service whose group and stream they name, newest first, a stack trace in its own order", () => {
  const got = rowsToEvents([api, web], [
    row("2026-01-01 12:00:00.500", "  at b", "/ecs/api", "ecs/app/1", 3), row("2026-01-01 12:00:00.500", "Error: x", "/ecs/api", "ecs/app/1", 1),
    row("2026-01-01 12:00:00.500", "  at a", "/ecs/api", "ecs/app/1", 2), row("2026-01-01 12:00:00.400", "hello", "/ecs/web", "ecs/app/9", 1),
    row("2026-01-01 12:00:00.400", "not ours", "/ecs/web", "cron/1", 1), { n: "1" },
  ]);
  assert.deepEqual(got.get(api)!.map((e) => e.msg), ["  at b", "  at a", "Error: x"]);
  assert.deepEqual(got.get(web)!.map((e) => [e.ts, e.msg]), [[T + 400, "hello"]]);
  // Positions count within what CloudWatch received together, so lines that came apart are told by when they came.
  const late = (msg: string, n: number, at: string) => ({ ...row("2026-01-01 12:00:00.500", msg, "/ecs/api", "ecs/app/1", n), "@ingestionTime": `2026-01-01 12:00:${at}` });
  const apart = rowsToEvents([api], [late("third", 2, "05.578"), late("first", 28, "00.571"), late("second", 29, "00.571")]);
  assert.deepEqual(apart.get(api)!.map((e) => e.msg), ["third", "second", "first"]);
});

test("the histogram has a bar for every bin, and adds counted and directly read lines by level", () => {
  const bins = emptyBins({ from: T + 1, to: T + 180_000 }, 60_000);
  assert.deepEqual([...bins.keys()], [T, T + 60_000, T + 120_000, T + 180_000]);
  countRows(bins, [{ t: "2026-01-01 12:01:00.000", n: "3", lvraw: "error" }, { t: "2026-01-01 12:01:00.000", n: "2", lvraw: "50" }, { t: "2026-01-01 12:01:00.000", n: "4" }, { t: "2026-01-01 13:00:00.000", n: "9" }]);
  countLines(bins, 60_000, [{ ts: T + 61_000, msg: '{"level":"error"}' }, { ts: T + 130_000, msg: "WARN: x" }]);
  assert.deepEqual(bins.get(T + 60_000), [4, 0, 0, 0, 0, 6, 0]);
  assert.deepEqual(bins.get(T + 120_000), [0, 0, 0, 0, 1, 0, 0]);
});
