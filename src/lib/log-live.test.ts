import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveFeed, OVERLAP_MS } from "./log-live.ts";
import type { Event } from "./logpaging.ts";

const T = Date.UTC(2026, 0, 1);
let n = 0;
const ev = (ts: number, msg = `m${++n}`, stream = "ecs/api/1", id = `${ts}/${stream}/${msg}/${++n}`): Event => ({ id, ts, msg, stream });
const texts = (l: Event[]) => l.map((e) => e.msg);

test("each viewer gets every line once, late ones included, whatever the reads overlap", () => {
  const f = new LiveFeed("a", T);
  const one = ev(T + 100, "one"), two = ev(T + 200, "two"), late = ev(T + 150, "late", "ecs/api/2");
  f.add([one, two], T + 2_000, true);
  const first = f.after(0, 100);
  assert.deepEqual(texts(first.events), ["one", "two"]);
  f.add([one, late, two], T + 4_000, true);
  assert.deepEqual(texts(f.after(first.seq, 100).events), ["late"]);
  assert.deepEqual(texts(f.after(0, 100).events), ["one", "two", "late"], "someone who joined earlier gets all of them");
  assert.deepEqual(f.after(f.last, 100), { events: [], seq: f.last, more: false });
});

test("a read looks back over the last one; a silent service further, a clock that runs ahead not less", () => {
  const f = new LiveFeed("a", T);
  assert.equal(f.window(T).from, f.from, "never before the feed began");
  f.add([ev(T + 60_000)], T + 60_000, true);
  assert.equal(f.window(T + 62_000).from, T + 60_000 - OVERLAP_MS);
  f.add([], T + 300_000, true);
  assert.equal(f.window(T + 302_000).from, T + 60_000 - OVERLAP_MS, "from its last line");
  f.add([], T + 3_600_000, true);
  assert.equal(f.window(T + 3_602_000).from, T + 3_600_000 - 600_000 - OVERLAP_MS, "ten minutes at most");
  f.add([ev(T + 3_900_000)], T + 3_604_000, true);
  assert.equal(f.window(T + 3_606_000).from, T + 3_604_000 - OVERLAP_MS);
});

test("a read that was cut short gives its lines, and the next one reads the same window again", () => {
  const f = new LiveFeed("a", T);
  f.add([], T + 100_000, true);
  const from = f.window(T + 102_000).from;
  f.add([ev(T + 101_000, "seen")], T + 102_000, false);
  assert.equal(f.window(T + 104_000).from, from);
  assert.deepEqual(texts(f.after(0, 10).events), ["seen"]);
});

test("the second of two identical lines brings the first along, so that copies can be counted within a page", () => {
  const f = new LiveFeed("a", T);
  f.add([ev(T, "same", "s", "1")], T + 1_000, true);
  const { seq } = f.after(0, 10);
  f.add([ev(T, "same", "s", "1"), ev(T, "same", "s", "2"), ev(T, "same", "s", "3")], T + 2_000, true);
  assert.deepEqual(texts(f.after(seq, 10).events), ["same", "same", "same"]);
  assert.deepEqual(texts(f.after(0, 10).events), ["same", "same", "same"]);
});

test("a page never ends inside a millisecond, and says when more is waiting", () => {
  const f = new LiveFeed("a", T);
  f.add([ev(T, "a"), ev(T + 1, "b"), ev(T + 1, "c"), ev(T + 1, "d"), ev(T + 2, "e")], T + 1_000, true);
  const p = f.after(0, 2);
  assert.deepEqual([texts(p.events), p.more], [["a", "b", "c", "d"], true]);
  assert.deepEqual([texts(f.after(p.seq, 2).events), f.after(p.seq, 2).more], [["e"], false]);
});

test("the buffer is bounded; a viewer who is too far behind is told apart, and by time only what is complete counts", () => {
  const f = new LiveFeed("a", T);
  f.add(Array.from({ length: 25_000 }, (_, i) => ev(T + i, "x".repeat(50))), T + 25_000, true);
  assert.ok(!f.has(1) && f.has(f.last) && f.has(f.last - 19_999));
  assert.ok(!f.has(f.last + 1), "a number it never gave");
  assert.equal(f.from, T + 5_000);
  assert.equal(f.since(T + 24_990).length, 10);
  const big = new LiveFeed("b", T);
  big.add(Array.from({ length: 40 }, (_, i) => ev(T + i, "x".repeat(500_000))), T + 1_000, true);
  assert.ok(big.after(0, 100).events.length < 10);
});

// Two tasks hand over their lines every 5 s, half a period apart; the feed is read every 2 s and one viewer follows it.
function follow({ rate, size, ahead = 0 }: { rate: number; size: number; ahead?: number }) {
  const all: (Event & { arrives: number })[] = [];
  const pad = "x".repeat(size);
  for (let t = -5_000; t < 60_000; t += 1000 / rate) {
    for (const task of [0, 1]) {
      const at = Math.floor(t), phase = task * 2_500;
      const arrives = T + Math.ceil((at - phase) / 5_000) * 5_000 + phase + 300;
      all.push({ id: `${all.length}`, ts: T + at + task * ahead, msg: `${all.length} ${pad}`, stream: `ecs/a/${task}`, arrives });
    }
  }
  const f = new LiveFeed("a", T), had = new Map<string, number>();
  let seq = 0, missed = 0, back = 0;
  for (let now = T + 2_000; now <= T + 60_000; now += 2_000) {
    const w = f.window(now);
    if (now > T + 45_000) back = Math.max(back, now - w.from);
    f.add(all.filter((e) => e.arrives <= now && e.ts >= w.from && e.ts <= w.to), now, true);
    if (!f.has(seq)) missed++;
    const p = f.after(seq, 50_000);
    for (const e of p.events) had.set(e.id, (had.get(e.id) ?? 0) + 1);
    seq = p.seq;
  }
  const due = all.filter((e) => e.arrives > T && e.arrives <= T + 60_000);
  return { lost: due.filter((e) => !had.has(e.id)).length, twice: [...had.values()].filter((k) => k > 1).length, missed, back };
}

test("a full buffer, late lines and a clock that runs ahead lose nothing and bring nothing twice", () => {
  const none = { lost: 0, twice: 0, missed: 0 };
  const light = follow({ rate: 2, size: 100 });
  assert.deepEqual({ ...light, back: 0 }, { ...none, back: 0 });
  assert.ok(light.back > OVERLAP_MS);
  // More than the buffer holds of 30 seconds: the reads look back less far, or each would fetch all of it again.
  for (const o of [{ rate: 100, size: 5_000 }, { rate: 100, size: 1_000, ahead: 30_000 }]) {
    const heavy = follow(o);
    assert.deepEqual({ ...heavy, back: 0 }, { ...none, back: 0 });
    assert.ok(heavy.back < 20_000, `${heavy.back}`);
  }
});
