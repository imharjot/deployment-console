import { test } from "node:test";
import assert from "node:assert/strict";
import { readAround, type ReadPage } from "./log-around.ts";

// A stream like CloudWatch's: positions as tokens, and every page after the first cut short or empty with more behind it.
function stream(lines: { ts: number; msg: string }[], calls: Parameters<ReadPage>[0][] = []): ReadPage {
  return async (o) => {
    calls.push(o);
    const n = calls.length % 3 === 0 ? 0 : Math.max(1, Math.ceil(o.limit / 2));
    let lo: number, hi: number;
    if (o.token) {
      const at = Number(o.token.split("/")[1]);
      [lo, hi] = o.token[0] === "f" ? [at, Math.min(lines.length, at + n)] : [Math.max(0, at - n), at];
    } else if (o.fromHead) {
      lo = lines.findIndex((l) => l.ts >= (o.start ?? 0));
      if (lo < 0) lo = lines.length;
      hi = Math.min(lines.length, lo + n);
    } else {
      hi = lines.filter((l) => l.ts < (o.end ?? Infinity)).length;
      lo = Math.max(0, hi - n);
    }
    // Only at the end of the stream does the token come back as it was; an empty page in the middle still moves it.
    const atEnd = o.token && lo === hi && (o.token[0] === "f" ? hi === lines.length : lo === 0);
    const token = (d: "f" | "b", at: number) => (atEnd ? o.token! : `${d}/${at}/${calls.length}`);
    return { events: lines.slice(lo, hi), forward: token("f", hi), backward: token("b", lo) };
  };
}
const LINES = Array.from({ length: 400 }, (_, i) => ({ ts: 1000 + Math.floor(i / 4), msg: `line ${i}` })); // four lines a millisecond

test("short pages in the middle of a stream don't cut the context", async () => {
  const r = await readAround(stream(LINES), 1050, 20);
  assert.deepEqual(r.before.map((l) => l.msg), LINES.slice(180, 200).map((l) => l.msg));
  assert.deepEqual(r.after.map((l) => l.msg), LINES.slice(200, 221).map((l) => l.msg));
});

test("`after` starts with every line of the millisecond, so the exact one can be picked by its text", async () => {
  const r = await readAround(stream(LINES), 1050, 20);
  assert.ok(r.before.every((l) => l.ts < 1050));
  assert.deepEqual(r.after.filter((l) => l.ts === 1050).map((l) => l.msg), ["line 200", "line 201", "line 202", "line 203"]);
});

test("the tokens continue where the context stops, in both directions", async () => {
  const read = stream(LINES);
  const r = await readAround(read, 1050, 20);
  assert.match(r.backward, /^b\/180\//);
  assert.match(r.forward, /^f\/221\//);
});

test("the start and the end of the stream: what is there, without asking forever", async () => {
  const calls: Parameters<ReadPage>[0][] = [];
  const r = await readAround(stream(LINES.slice(0, 10), calls), 1000, 50);
  assert.deepEqual([r.before.length, r.after.length], [0, 10]);
  assert.ok(calls.length <= 16);
});

test("a stack trace longer than the lines asked for is read to its last line", async () => {
  const lines = [{ ts: 900, msg: "before" }, ...Array.from({ length: 700 }, (_, i) => ({ ts: 1000, msg: `at ${i}` })), { ts: 1001, msg: "after" }];
  const r = await readAround(stream(lines), 1000, 1);
  assert.deepEqual(r.after.filter((l) => l.ts === 1000).map((l) => l.msg), lines.slice(1, 701).map((l) => l.msg));
});
