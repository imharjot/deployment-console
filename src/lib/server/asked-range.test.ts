import { test } from "node:test";
import assert from "node:assert/strict";
import { askedRange } from "./asked-range.ts";

const NOW = Date.parse("2026-12-15T15:00:00Z"), HOUR = 3_600_000;
const ask = (q: string) => askedRange(new URLSearchParams(q), NOW);

test("a request's range is what it names, or nothing", () => {
  assert.equal(ask("env=production"), undefined);
  assert.deepEqual(ask("range=6h"), { start: NOW - 6 * HOUR, end: NOW });
  assert.deepEqual(ask("minutes=43200"), { start: NOW - 720 * HOUR, end: NOW });
  assert.deepEqual(ask("from=2026-12-15T10:00:00Z&to=2026-12-15T12:00:00Z"), { start: NOW - 5 * HOUR, end: NOW - 3 * HOUR });
});

test("a range nobody can answer is refused, never replaced by the default", () => {
  for (const q of ["minutes=999999", "range=90d", "range=soon", "from=2026-12-15T10:00:00Z", "from=2026-12-15T12:00:00Z&to=2026-12-15T10:00:00Z", "from=2026-10-01T00:00:00Z&to=2026-12-15T10:00:00Z"])
    assert.throws(() => ask(q), (e: { status?: number }) => e.status === 400, q);
});
