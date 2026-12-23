import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeLive, decodePage, decodeStream, encodeLive, encodePage, encodeStream, filterQuota, isThrottled, merge, scan, targetId, TokenBucket, type Dir, type Event, type Merged, type Part, type Position,
} from "./logpaging.ts";
import { findLine, lineHash } from "./log-identity.ts";
import type { Target } from "./log-targets.ts";

const T = Date.UTC(2026, 0, 1);
const target = (service: string, container = service): Target => ({ service, container, region: "us-east-1", group: `/acme/${service}`, prefix: `ecs/${container}/` });
const named = (name: string, message = name) => Object.assign(new Error(message), { name });

// A group's lines as CloudWatch pages them: short pages, empty ones with a token in between, the end only by a missing token.
function group(events: Event[], dir: Dir, per = 7) {
  const calls: number[] = [];
  return {
    calls,
    read: (pos: Position) => async (o: { token?: string; limit: number }) => {
      const side = events.filter((e) => (dir === "back" ? e.ts <= pos.at : e.ts >= pos.at));
      const list = dir === "back" ? side.reverse() : side;
      const [at, page] = o.token ? o.token.split("/").map(Number) : [0, 0];
      calls.push(o.limit);
      if (page % 3 === 1) return { events: [], next: `${at}/${page + 1}` };
      const got = list.slice(at, at + Math.min(o.limit, page % 3 === 2 ? 2 : per));
      return got.length ? { events: got, next: `${at + got.length}/${page + 1}` } : { events: [] };
    },
  };
}
const lines = (service: string, n: number, every: number, from = T): Event[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${service}${i}`, ts: from + Math.floor(i * every), msg: `${service} ${i}`, stream: `ecs/${service}/${i % 3}` }));

// Every page of several services, one after the other, as the browser would ask for them.
async function readAll(data: Map<Target, Event[]>, dir: Dir, limit: number) {
  let at = [...data.keys()].map((t) => ({ target: t, pos: { at: dir === "back" ? T + 1e9 : T } as Position }));
  const pages: Merged[] = [];
  for (let i = 0; i < 500 && at.length; i++) {
    const s = dir === "back" ? 1 : -1;
    let edge = -Infinity;
    const parts: Part[] = await Promise.all(at.map(async (x) => {
      const r = await scan(group(data.get(x.target)!, dir).read(x.pos), { want: Math.ceil(limit / at.length), deadline: Infinity, token: x.pos.token, enough: (ts) => s * ts <= edge });
      if (!r.ended && r.events.length) edge = Math.max(edge, s * r.events.at(-1)!.ts);
      return { target: x.target, scan: r, at: x.pos.at };
    }));
    const m = merge(parts, { dir, limit });
    pages.push(m);
    at = m.rest;
  }
  return pages;
}

test("paging back over a busy, a quiet and a bursty service gives every line exactly once, in order, all of them over the same time", async () => {
  const data = new Map([
    [target("busy"), lines("busy", 900, 11)], [target("quiet"), lines("quiet", 5, 900)], [target("burst"), lines("burst", 400, 1 / 30, T + 5_000)], [target("silent"), []],
  ]);
  for (const dir of ["back", "forward"] as const) {
    const pages = await readAll(data, dir, 60);
    const all = pages.flatMap((p) => p.lines.map(([ts, i, msg]) => `${ts} ${p.sources[i].stream} ${msg}`));
    const want = [...data.values()].flat().map((e) => `${e.ts} ${e.stream} ${e.msg}`);
    assert.equal(all.length, want.length, dir);
    assert.deepEqual([...all].sort(), want.sort());
    for (const p of pages) assert.ok(p.lines.every((l, i, a) => !i || a[i - 1][0] <= l[0]));
    // A page starts where the one before it ended: no millisecond is on two pages.
    const spans = pages.filter((p) => p.lines.length).map((p) => [p.lines[0][0], p.lines.at(-1)![0]]);
    assert.ok(spans.every(([a, b], i) => !i || (dir === "back" ? b < spans[i - 1][0] : a > spans[i - 1][1])), dir);
    assert.equal(pages.at(-1)!.edge, null);
    assert.ok(pages.length > 5);
  }
});

test("a service without a line on the page says when it wrote last", async () => {
  const quiet = target("quiet"), busy = target("busy");
  const [p] = await readAll(new Map([[busy, lines("busy", 500, 10, T + 60_000)], [quiet, lines("quiet", 2, 1000)]]), "back", 50);
  assert.deepEqual(p.quiet, [{ service: "quiet", container: "quiet", lastAt: T + 1000 }]);
  assert.ok(p.sources.every((s) => s.service === "busy"));
});

test("a short or an empty page is never the end; the deadline is, and what was found stands", async () => {
  const g = group(lines("a", 30, 5), "back");
  const all = await scan(g.read({ at: T + 1e6 }), { want: 1000, deadline: Infinity });
  assert.deepEqual([all.events.length, all.ended], [30, true]);
  const cut = await scan(async () => ({ events: [], next: "far" }), { want: 10, deadline: 0 });
  assert.deepEqual(cut, { events: [], ended: false, token: "far" });
  const t = target("a");
  const m = merge([{ target: t, scan: cut, at: T }], { dir: "back", limit: 10 });
  assert.deepEqual([m.searching, m.rest, m.quiet], [[{ service: "a", container: "a" }], [{ target: t, pos: { at: T, token: "far" } }], []], "not found yet is not the same as nothing there");
});

test("a throttled or slow read keeps its place; an expired token starts that service again; a refusal is named and the others stay", async () => {
  let n = 0;
  const flaky = await scan(async () => {
    if (n++ === 1) throw named("ThrottlingException");
    return { events: lines("a", 2, 1, T - n * 10).reverse(), ...(n < 4 ? { next: `p${n}` } : {}) };
  }, { want: 100, deadline: Date.now() + 5_000 });
  assert.deepEqual([flaky.events.length, flaky.ended, n], [6, true, 4]);
  const asked: (string | undefined)[] = [];
  const again = await scan(async ({ token }) => {
    asked.push(token);
    if (token === "old") throw named("InvalidParameterException");
    return { events: lines("a", 1, 1) };
  }, { want: 1, deadline: Infinity, token: "old" });
  assert.deepEqual([asked, again.events.length], [["old", undefined], 1]);
  const denied = await scan(async () => Promise.reject(named("AccessDeniedException", "no")), { want: 1, deadline: Infinity });
  const ok = await scan(group(lines("b", 3, 1), "back").read({ at: T + 10 }), { want: 10, deadline: Infinity });
  const m = merge([{ target: target("a"), scan: denied, at: T }, { target: target("b"), scan: ok, at: T }], { dir: "back", limit: 10, explain: (e) => (e as Error).message });
  assert.deepEqual([m.problems, m.lines.length, m.rest], [[{ service: "a", container: "a", message: "no" }], 3, [{ target: target("a"), pos: { at: T, token: undefined }, failed: true }]]);
  assert.equal(encodePage({ window: { from: 1, to: 2 }, dir: "back", rest: m.rest }), null, "it is no reason for a further page");
  assert.ok(isThrottled(named("LimitExceededException")) && !isThrottled(new Error("boom")));
});

test("a place that was behind the others catches up on later pages, and no line comes twice", () => {
  const a = target("a"), b = target("b"), T9 = T + 1_000;
  const first = merge([
    { target: a, scan: { events: lines("a", 10, 10, T + 900).reverse(), ended: false }, at: T9 },
    { target: b, scan: { events: [], ended: false, error: named("ServiceUnavailableException", "down") }, at: T9 },
  ], { dir: "back", limit: 100 });
  assert.deepEqual(first.rest.map((r) => r.pos), [{ at: T + 900 }, { at: T9, token: undefined }]);
  // The next page: b is read from the end again and stops before a has gone on.
  const second = merge([
    { target: a, scan: { events: lines("a", 3, 10, T + 870).reverse(), ended: false }, at: T + 900 },
    { target: b, scan: { events: lines("b", 5, 10, T + 950).reverse(), ended: false }, at: T9 },
  ], { dir: "back", limit: 100 });
  assert.deepEqual(second.lines.map((l) => l[2]), ["b 1", "b 2", "b 3", "b 4"]);
  assert.deepEqual(second.rest.map((r) => r.pos.at), [T + 900, T + 950], "a stays where it was");
});

test("a query's limit is one cut for all services; one millisecond with more lines than a read is passed, and said", () => {
  const t = target("a");
  const list = lines("a", 10, 1).reverse();
  const m = merge([{ target: t, scan: { events: list, ended: true }, at: T }], { dir: "back", limit: 100, stop: T });
  assert.deepEqual([m.lines.length, m.edge], [9, T], "the last millisecond may be cut: the next page reads it whole");
  const flood = merge([{ target: t, scan: { events: lines("a", 1500, 0), ended: false }, at: T }], { dir: "back", limit: 1000 });
  assert.deepEqual([flood.lines.length, flood.rest[0].pos.at, flood.problems.length], [1500, T - 1, 1]);
});

test("cursors survive the round trip, and a malformed one is a 400", () => {
  const a = target("a"), b = target("b");
  const c = decodePage(encodePage({ window: { from: 1, to: 2 }, dir: "back", insights: true, matched: 7, rest: [{ target: a, pos: { at: 5 } }, { target: b, pos: { at: 6, token: "t" } }] }));
  assert.deepEqual([c.window, c.dir, c.insights, c.matched], [{ from: 1, to: 2 }, "back", true, 7]);
  assert.deepEqual([c.at.get(targetId(a)), c.at.get(targetId(b)), c.at.get(targetId(target("c")))], [{ at: 5 }, { at: 6, token: "t" }, undefined]);
  assert.equal(encodePage({ window: { from: 1, to: 2 }, dir: "back", rest: [] }), null);
  const live = new Map([[targetId(a), { feed: "x", seq: 3, read: 9 }]]);
  assert.deepEqual(decodeLive(encodeLive(live)), live);
  const s = { target: targetId(a), stream: "ecs/a/1", dir: "forward" as const, token: "f/1" };
  assert.deepEqual(decodeStream(encodeStream(s)), s);
  const raw = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  for (const bad of ["", "%%%", raw(null), raw([]), encodeLive(live), raw({ k: "p", w: [1, "2"], d: "back", p: {} }), raw({ k: "p", w: [1, 2], d: "back", p: { x: ["1"] } }), raw({ k: "p", w: [1, 2], d: "back", p: 1 })]) {
    assert.throws(() => decodePage(bad), { status: 400 }, bad);
  }
  assert.throws(() => decodeLive(raw({ k: "l", p: { x: [1, 2, 3] } })), { status: 400 });
});

test("a line is found by its text among those of its millisecond, and the copy says which of several", () => {
  const at = (l: Event) => l;
  const list = [["a", "s1"], ["x", "s1"], ["x", "s2"], ["x", "s1"]].map(([msg, stream], i) => ({ id: `${i}`, ts: T, msg, stream }));
  const find = (msg: string, copy: number, stream = "s1") => findLine(list, at, { ts: T, stream, hash: lineHash(msg), copy });
  assert.deepEqual([find("a", 0), find("x", 0), find("x", 1), find("x", 2), find("x", 0, "s2"), find("y", 0)], [0, 1, 3, -1, 2, -1]);
  assert.notEqual(lineHash("ab"), lineHash("ba"));
});

// How often a followed service is read. Every read of a service with lines is two calls (the page, and the empty one that
// ends it), and each service has one read under way at most.
function pace(services: number, region: string, seconds = 120) {
  const b = new TokenBucket(filterQuota(region) * 0.8, 2 * filterQuota(region) * 0.8, 0);
  const due = Array.from({ length: services }, () => 0), reads = due.map(() => 0);
  for (let now = 0; now < seconds * 1000; now += 50) {
    due.forEach((at, i) => {
      if (at > now) return;
      const first = b.take(now)!, second = b.take(now + first)!;
      due[i] = Math.max(now + 2_000, now + first + second + 200); // the browser asks every 2 s
      reads[i]++;
    });
  }
  return { min: seconds / Math.max(...reads), max: seconds / Math.min(...reads) };
}

test("live pace within the FilterLogEvents quota: 2 s for a few services, slower and evenly shared for many", () => {
  const slow = [1, 5, 20].map((n) => pace(n, "eu-central-1")), fast = [1, 5, 20].map((n) => pace(n, "us-west-2"));
  const near = (x: { min: number; max: number }, s: number) => assert.ok(x.min > s * 0.8 && x.max < s * 1.25, `${JSON.stringify(x)} is not about ${s} s`);
  near(slow[0], 2);
  near(slow[1], 2.5);
  near(slow[2], 10);
  near(fast[0], 2);
  near(fast[1], 2);
  near(fast[2], 5);
});

test("the token bucket: a burst, then one call per 1/rate, and refusal past the longest wait", () => {
  const b = new TokenBucket(12, 12, 0);
  const waits = Array.from({ length: 14 }, () => b.take(0));
  assert.deepEqual(waits.slice(0, 12), Array(12).fill(0));
  assert.deepEqual(waits.slice(12), [84, 167], "reserved one after the other");
  assert.equal(b.take(0, 100), null, "a third would wait 250 ms: refused, not counted");
  assert.equal(b.take(1000), 0, "refilled after a second");
});

test("a service that hasn't answered by the deadline is waited for a little longer; one that has, not", async () => {
  const now = Date.now();
  let n = 0;
  const slow = await scan(async () => {
    if (n++ < 2) throw named("TimeoutError");
    return { events: lines("a", 1, 1), next: "more" };
  }, { want: 10, deadline: now, latest: now + 5_000 });
  assert.deepEqual([slow.events.length, slow.token, n], [1, "more", 3]);
});
