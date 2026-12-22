import assert from "node:assert/strict";
import { test } from "node:test";
import { continuesLine, LEVEL_PATTERNS, levelFromValue, levelOf, passesMin, rawValuesFor } from "./loglevel.ts";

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

test("a JSON line's level is its own, never that of an object or a text inside it", () => {
  const cases: [string, number][] = [
    ['{"ctx":{"level":"debug","tried":[{"level":10}]},"level":"error"}', 5],
    ['{"ctx":{"level":"debug"},"msg":"no level of its own"}', 0],
    ['{"msg":"sent {\\"level\\":\\"error\\"} to the queue","level":30}', 3],
    ['{"msg":"level=error in a text"}', 0],
    ['{"log":{"level":"warn","logger":"app"},"message":"x"}', 4],
    ['2026-01-02T03:04:05Z {"level":"warn","msg":"x"}', 4],
  ];
  for (const [line, want] of cases) assert.equal(levelOf(line), want, line);
});

test("a JSON line's level is found past an object of any depth", () => {
  const nested = (d: number): string => (d ? `{"a":[1,"}"],"o":${nested(d - 1)},"level":"debug"}` : "{}");
  for (let d = 0; d <= 30; d++) {
    assert.equal(levelOf(`{"message":"failed","meta":${nested(d)},"level":"error"}`), 5, `depth ${d}`);
    assert.equal(levelOf(`{"message":"failed","meta":${nested(d)},"level":50,"tags":[{"level":10}]}\n`), 5, `depth ${d}`);
    assert.equal(levelOf(`{"message":"no level of its own","meta":${nested(d)}}`), 0, `depth ${d}`);
  }
  assert.equal(levelOf(`{"meta":${nested(20)},"level":50,"response":${nested(5)}}`), 5, "deep on both sides");
  const failed = '{"message":"status 500","error":{"config":{"headers":{"common":{"accept":{"q":["a"]}}}}},"level":"error"}';
  assert.equal(levelOf(failed), 5);
});

test("a JSON line keeps its level behind what a collector puts before it", () => {
  const cases: [string, number][] = [
    ['app-1 | {"level":"error"}', 5],
    ['app-1  | 2026-01-02T03:04:05Z {"level":"error","msg":"x"}', 5],
    ['\x1b[36mapp-1  |\x1b[0m {"level":40}', 4],
    ['backend: {"level":50,"msg":"x"}', 5],
    ['Jan  2 03:04:05 host app[12]: {"ctx":{"level":"debug"},"level":"warn"}', 4],
    ['app-1 | {"ctx":{"level":"error"}}', 0],
    // The prefix has a level of its own, or the object is only mentioned.
    ['ERROR: {"level":"info"}', 5],
    ['2026-01-02 03:04:05 WARN request failed: {"level":"info"}', 4],
    ['the rule {"severity":"critical"} was saved', 0],
  ];
  for (const [line, want] of cases) assert.equal(levelOf(line), want, line);
});

test("terminal colours don't hide a level", () => {
  assert.equal(levelOf("\x1b[31mERROR\x1b[0m payment failed"), 5);
  assert.equal(levelOf("\x1b[36mINFO\x1b[0m[0000] listening"), 3);
  assert.equal(levelOf("12:01:02 \x1b[33mlevel\x1b[0m=warn slow"), 4);
});

test("a value or a message that only mentions an error is not one", () => {
  for (const line of ["done err=<nil>", "error=null retries=0", "GET /api/error-report 200", "1 error found", 'msg="set level=debug" took=3ms'])
    assert.equal(levelOf(line), 0, line);
  assert.equal(levelOf('msg="set level=debug" level=error'), 5);
  assert.equal(levelOf("2026-01-02 - INFO - error in the last run"), 3);
  assert.equal(levelOf("[info] error in the last run"), 3);
});

test("syslog names and what common loggers print before the level", () => {
  const cases: [string, number][] = [
    ["CRITICAL disk full", 6],
    ["ALERT: failover", 6],
    ["NOTICE: hi", 3],
    ["2026-01-02 03:04:05,123 - app.jobs - ERROR - failed", 5],
    ["2026-01-02 03:04:05.123 [main] WARN c.acme.Orders - slow", 4],
    ["[Nest] 1234  - 01/02/2026, 3:04:05 PM     LOG [Orders] ready", 3],
    ["10:04AM ERR refused", 5],
    ["2026-01-02 03:04:05 UTC [123] FATAL:  no such role", 6],
  ];
  for (const [line, want] of cases) assert.equal(levelOf(line), want, line);
});

test("the first line of an uncaught error is an error", () => {
  const lines = [
    "Traceback (most recent call last):", "TypeError: x is not a function", "java.lang.NullPointerException", "ValueError: bad",
    'Exception in thread "main" x', "Error [ERR_X]: y",
  ];
  for (const line of lines) assert.equal(levelOf(line), 5, line);
});

test("the rest of a stack trace continues the line before it and declares no level", () => {
  const rest = [
    "    at f (/app/a.js:1:2)", '  File "a.py", line 3, in f', "Caused by: x.Y", "... 23 more", "goroutine 1 [running]:",
    "main.(*Server).handle(0xc000010000)", "\t/app/main.go:12 +0x1d", "}",
  ];
  for (const line of rest) {
    assert.equal(continuesLine(line), true, line);
    assert.equal(levelOf(line), 0, line);
  }
  const own = ["at-risk orders: 3", "GET /health 200", '{"level":30}', "Listening on :3000", ""];
  for (const line of own) assert.equal(continuesLine(line), false, line);
});

test("lines without a level stay visible down to info and leave from warn up", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((min) => passesMin(0, min as 0)), [true, true, true, true, false, false, false]);
  assert.equal(passesMin(3, 4), false);
  assert.equal(passesMin(4, 4), true);
});

// A line with thousands of quoted parts: a pattern that backtracks over them would take seconds.
test("a long line without a level is judged quickly", () => {
  const lines = [
    `{"items":[${'{"a":"b","c":[1,2]},'.repeat(2000)}{}]}`,
    'k="v w" '.repeat(5000), "1:1:1:1:".repeat(5000), "[a] ".repeat(5000),
  ];
  const t0 = performance.now();
  for (const l of lines) assert.equal(levelOf(l), 0);
  assert.ok(performance.now() - t0 < 500);
});

test("the patterns use nothing that Logs Insights reads differently", () => {
  // White space spelled out, no back-references, no open loop over alternatives.
  for (const p of Object.values(LEVEL_PATTERNS)) assert.doesNotMatch(p, /\\[sSbBvk1-9]|\(\?<|\(\?:[^()]*\|[^()]*\)\*(?!\+)/);
});

test("the time to read a line grows with its length, not with the ways to split it", () => {
  // The caret line of a Node stack trace is a deep indent and one character.
  const parts = [" ", "\t", " \t", "a ", '"" ', 'a="b" ', "[", "[a] ", "\x1b[31m ", "12:00 ", "{", '{"a":', "\\", '"\\"'];
  for (const line of parts.flatMap((part) => [part.repeat(2_000), `${part.repeat(2_000)}^`])) {
    const t = process.cpuUsage().user; // CPU time: a busy machine doesn't decide the result
    levelOf(line);
    assert.ok(process.cpuUsage().user - t < 250_000, JSON.stringify(line.slice(0, 12)));
  }
});
