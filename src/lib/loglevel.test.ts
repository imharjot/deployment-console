import assert from "node:assert/strict";
import { test } from "node:test";
import { LEVEL_PATTERNS, levelFromValue, levelOf, rawValuesFor } from "./loglevel.ts";

test("a declared level field wins, whatever the message says", () => {
  const cases: [string, number][] = [
    ['{"level":50,"msg":"boom"}', 5],
    ['{"level":"error","message":"boom"}', 5],
    ['{"level":30,"msg":"finished with 0 errors"}', 3],
    ['{"level":"info","message":"error rate is fine","error":null}', 3],
    ['{"time":"2026-01-02T03:04:05Z","level":"WARN","msg":"error while retrying"}', 4],
    ['{"severity":"CRITICAL","message":"x"}', 6],
    ['{"@timestamp":"2026-01-02","log.level":"debug"}', 2],
    ['time=2026-01-02T03:04:05Z level=ERROR msg="webhook failed"', 5],
    ['level=info msg="no error here"', 3],
  ];
  for (const [line, want] of cases) assert.equal(levelOf(line), want, line);
});

test("a level field anywhere in a long line counts, not only in its first characters", () => {
  assert.equal(levelOf(`{"msg":"${"x".repeat(5000)}","level":"error"}`), 5);
});

test("plain text: only a level printed where loggers print one", () => {
  const cases: [string, number][] = [
    ["ERROR: connection refused", 5],
    ["[warn] disk is 91% full", 4],
    ["2026-01-02T03:04:05.678Z ERROR worker crashed", 5],
    ["2026/01/02 03:04:05 [error] 31#31: upstream timed out", 5],
    ["2026-01-02 03:04:05,123 INFO started", 3],
    ["panic: runtime error: index out of range", 6],
    ["Completed with 0 errors", 0],
    ["see the error page", 0],
    ["    at handleError (/app/dist/error.js:10:5)", 0],
    ["✓ Ready in 0ms", 0],
  ];
  for (const [line, want] of cases) assert.equal(levelOf(line), want, line);
});

test("raw values map to levels, and back to every value a filter must accept", () => {
  assert.equal(levelFromValue("Warning"), 4);
  assert.equal(levelFromValue("35"), 3);
  assert.equal(levelFromValue("toString"), 0);
  const err = rawValuesFor((l) => l >= 5);
  for (const v of ["error", "fatal", "critical", "50", "60"]) assert.ok(err.includes(v), v);
  for (const v of ["warn", "40", "info"]) assert.ok(!err.includes(v), v);
});

test("the patterns stay inside what Logs Insights (RE2) also accepts", () => {
  for (const p of Object.values(LEVEL_PATTERNS)) assert.doesNotMatch(p, /\(\?[=!<]|\\[1-9]/, "no look-around or back-references");
});
