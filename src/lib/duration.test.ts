import assert from "node:assert/strict";
import { test } from "node:test";
import { comparable, formatDuration, parseDuration, unitOf } from "./duration.ts";

const SLOG = '{"time":"2026-01-02T03:04:05.123456789+05:30","level":"INFO","msg":"query","took":44879}';
const CADDY = '{"level":"info","ts":1700000000.1,"logger":"http.log.access.log0","msg":"handled request","duration":2.4}';
const PINO = '{"level":30,"time":1700000000000,"took":44879}';

test("every way a duration is written is one number of milliseconds", () => {
  const cases: [string, number][] = [
    ["45ns", 0.000045], ["350us", 0.35], ["350µs", 0.35], ["350μs", 0.35], ["1.5ms", 1.5], ["2s", 2000], ["2S", 2000], ["5m", 300_000],
    ["1h", 3_600_000], ["1m30.5s", 90_500], ["2h45m0s", 9_900_000], ["1.005s", 1005],
  ];
  for (const [v, ms] of cases) assert.deepEqual(parseDuration(v), { n: ms, unit: true }, v);
  const bare = [["1000", 1000], ["-4.5", -4.5], ["4.4879e-05", 0.000044879]] as const;
  for (const [v, n] of bare) assert.deepEqual(parseDuration(v), { n, unit: false }, v);
  for (const v of ["", " ", " 3ms", "soon", "2 s", "5s3m", "ms", "2x", "1.2.3"]) assert.equal(parseDuration(v), undefined, v);
});

test("a bare number takes its unit from the field's name, else from the logger that wrote the line", () => {
  assert.deepEqual(unitOf("responseTime", "12", PINO), { ms: 1, named: true });
  assert.deepEqual(unitOf("durationNs", "12", PINO), { ms: 1e-6, named: true });
  assert.deepEqual(unitOf("uptime_seconds", "12", SLOG), { ms: 1000, named: true });
  assert.deepEqual(unitOf("took", "44879", SLOG), { ms: 1e-6, named: false }, "slog writes whole nanoseconds");
  assert.deepEqual(unitOf("took", "12.5", SLOG), { ms: 1, named: false }, "a fraction is not a slog duration");
  assert.deepEqual(unitOf("took", "44879", PINO), { ms: 1, named: false }, "another logger's integer stays milliseconds");
  assert.deepEqual(unitOf("duration", "2.4", CADDY), { ms: 1000, named: false });
  for (const name of ["columns", "status", "items", "size"]) assert.equal(unitOf(name, "12", SLOG), undefined, name);
});

test("a typed number without a unit is in the field's own unit when its name states one, else milliseconds", () => {
  assert.equal(comparable("uptime_seconds", "90", PINO, false), 90);
  assert.equal(comparable("uptime_seconds", "90", PINO, true), 90_000);
  assert.equal(comparable("took", "1500000000", SLOG, false), 1500);
  assert.equal(comparable("took", "350us", SLOG, false), 0.35);
  assert.equal(comparable("took", "soon", SLOG, false), undefined);
});

test("a duration is always shown with its unit", () => {
  const shown = [0, 0.000045, 0.044879, 1.397832, 12.5, 1949, 90_500].map(formatDuration);
  assert.deepEqual(shown, ["0ms", "45ns", "44.9µs", "1.4ms", "12.5ms", "1.95s", "1m30.5s"]);
});
