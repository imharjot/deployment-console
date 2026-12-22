import { test } from "node:test";
import assert from "node:assert/strict";
import { parseQuery } from "./logquery.ts";
import { LogStore, defaultMaxBytes, lineBytes, levelOf, type Level } from "./logstore.ts";
import type { LogLine } from "./types.ts";

const lines = (from: number, n: number, text = "req"): LogLine[] =>
  Array.from({ length: n }, (_, i) => [from + i, 0, `${text} ${from + i}`]);

const filter = (s: LogStore, query: string, minLevel: Level = 0) => {
  const r = parseQuery(query);
  assert.ok(r.ok, query);
  s.setQuery({ q: r.q, minLevel });
};
const shown = (s: LogStore) => Array.from({ length: s.visibleCount }, (_, r) => s.msg[s.lineAt(r)]);

test("level sniffing: pino numbers, Go text, plain", () => {
  assert.equal(levelOf('{"level":50,"msg":"boom"}'), 5);
  assert.equal(levelOf('{"level":30,"msg":"ok"}'), 3);
  assert.equal(levelOf("time=2026 level=WARN msg=slow"), 4);
  assert.equal(levelOf('{"level":"error","msg":"x"}'), 5);
  assert.equal(levelOf("panic: runtime error"), 6);
  assert.equal(levelOf("GET /health 200"), 0);
});

test("bounded: trims in batches and tracks dropped lines", () => {
  const s = new LogStore(1000);
  s.append(lines(0, 1000), ["a"]);
  assert.equal(s.size, 1000);
  s.append(lines(1000, 100), ["a"]); // 1100 = capacity*1.1, not over yet
  assert.equal(s.size, 1100);
  const r = s.append(lines(1100, 1), ["a"]);
  assert.equal(r.trimmed, 101);
  assert.equal(s.size, 1000);
  assert.equal(s.dropped, 101);
  assert.equal(s.msg[0], "req 101");
});

test("filter index stays correct across appends and trims", () => {
  const s = new LogStore(100);
  s.append(lines(0, 100), ["a"]);
  filter(s, '"req 9"');
  assert.equal(s.visibleCount, 11); // 9, 90..99
  s.append([[100, 0, "req 900"]], ["a"]);
  assert.equal(s.visibleCount, 12);
  s.append(lines(101, 20, "other"), ["a"]); // triggers trim of 21
  assert.ok(s.visibleCount <= 12);
  for (let r = 0; r < s.visibleCount; r++) assert.ok(s.msg[s.lineAt(r)].includes("req 9"));
  filter(s, "");
  assert.equal(s.visibleCount, s.size);
});

test("min level filter", () => {
  const s = new LogStore();
  s.append([[1, 0, '{"level":30}'], [2, 0, '{"level":50}'], [3, 0, "plain"]], ["a"]);
  filter(s, "", 4);
  assert.equal(s.visibleCount, 1);
});

test("a page that overlaps the newest lines is merged into time order, filters included", () => {
  const s = new LogStore();
  // stream a flushed up to t=20; stream b's lines for t=11..13 arrive a poll later
  s.append([[10, 0, "a err 10"], [15, 0, "a ok 15"], [20, 0, "a err 20"]], ["a"]);
  filter(s, "err");
  assert.deepEqual(shown(s), ["a err 10", "a err 20"]);
  s.append([[11, 0, "b err 11"], [13, 0, "b ok 13"], [21, 0, "b err 21"]], ["b"]);
  assert.deepEqual(s.ts, [10, 11, 13, 15, 20, 21]);
  assert.deepEqual(s.streams, ["a", "b"]);
  assert.deepEqual(s.stream, [0, 1, 1, 0, 0, 1]);
  assert.deepEqual(shown(s), ["a err 10", "b err 11", "a err 20", "b err 21"]);
  s.append([[12, 0, "c err 12"]], ["c"]);
  assert.deepEqual(s.ts, [10, 11, 12, 13, 15, 20, 21]);
  assert.deepEqual(shown(s), ["a err 10", "b err 11", "c err 12", "a err 20", "b err 21"]);
});

test("stream ids are stable across pages", () => {
  const s = new LogStore();
  s.append([[1, 0, "x"], [2, 1, "y"]], ["task-a", "task-b"]);
  s.append([[3, 0, "z"]], ["task-b"]);
  assert.deepEqual(s.stream, [0, 1, 1]);
  assert.deepEqual(s.streams, ["task-a", "task-b"]);
});

test("prepend respects capacity", () => {
  const s = new LogStore(10);
  s.append(lines(100, 8), ["a"]);
  const took = s.prepend(lines(0, 5), ["a"]);
  assert.equal(took, 2);
  assert.equal(s.msg[0], "req 3");
});

// CPU time, so a busy machine doesn't decide the result.
const cpuMs = (work: () => void) => {
  const from = process.cpuUsage();
  work();
  const used = process.cpuUsage(from);
  return (used.user + used.system) / 1000;
};
test("100k lines are added, filtered and read again fast", () => {
  const s = new LogStore();
  const rest = (i: number) => `"req":{"method":"GET","url":"/api/v2/orders/${i}"},"res":{"statusCode":200},"msg":"request completed"}`;
  const page = Array.from({ length: 100_000 }, (_, i): LogLine => [i, 0, `{"level":${i % 50 ? 30 : 50},${rest(i)}`]);
  const add = cpuMs(() => s.append(page, ["a"]));
  assert.ok(add < 400, `append took ${add} ms`);
  const find = cpuMs(() => filter(s, "level:error"));
  assert.ok(find < 150, `filter took ${find} ms`);
  const again = cpuMs(() => assert.equal(s.append(page.slice(-5000), ["a"]).added, 0));
  assert.ok(again < 150, `an overlapping read took ${again} ms`);
});

test("a filter shows its matches, also among lines that arrive later; without one every line is shown", () => {
  const s = new LogStore();
  s.append([[1, 0, '{"level":30,"msg":"ok"}'], [2, 0, '{"level":50,"msg":"boom"}'], [3, 0, '{"level":30,"msg":"ok"}'], [4, 0, '{"level":50,"msg":"boom 2"}']], ["a"]);
  filter(s, "level:error");
  assert.equal(s.visibleCount, 2);
  s.append([[5, 0, '{"level":50,"msg":"boom 3"}']], ["a"]);
  assert.equal(s.visibleCount, 3);
  s.setQuery({ q: null });
  assert.equal(s.visibleCount, 5);
});

test("histogram buckets by level and facets count values", () => {
  const s = new LogStore();
  s.append([[0, 0, '{"level":50,"status":500}'], [50, 0, '{"level":40,"status":200}'], [100, 0, '{"level":30,"status":200}']], ["a"]);
  const h = s.histogram(2)!;
  assert.deepEqual([h.err, h.warn, h.other], [[1, 0], [0, 1], [0, 1]]);
  const f = s.facets((m) => /"status":(\d+)/.exec(m)?.[1]);
  assert.deepEqual(f, [{ value: "200", count: 2 }, { value: "500", count: 1 }]);
  assert.deepEqual(s.levelCounts().slice(3), [1, 1, 1, 0]);
});

test("a byte budget beside the line cap — big lines trim from the front, in batches", () => {
  const big = "x".repeat(10_000); // ~20 KB each
  const s = new LogStore(200_000, 1_000_000);
  s.append(Array.from({ length: 80 }, (_, i) => [i, 0, `${big}${i}`] as [number, number, string]), ["a"]);
  assert.ok(s.bytes <= 1_100_000, `held ${s.bytes}`);
  assert.ok(s.size < 80 && s.dropped > 0 && s.bytes <= 1_000_000);
  assert.equal(s.msg[s.size - 1], `${big}79`, "the newest lines stay");
  assert.equal(s.bytes, s.msg.reduce((a, m) => a + lineBytes(m), 0), "the running total matches the lines held");
  // Small lines: the line cap still applies first.
  const t = new LogStore(1000, 1_000_000);
  t.append(lines(0, 1200), ["a"]);
  assert.equal(t.size, 1000);
  s.clear();
  assert.equal(s.bytes, 0);
});

test("prepend respects both limits, keeping the newest end of the older page", () => {
  const s = new LogStore(1000, 50_000);
  s.append([[100, 0, "x".repeat(10_000)]], ["a"]); // ~20 KB of 50
  const took = s.prepend(Array.from({ length: 5 }, (_, i) => [i, 0, "y".repeat(5_000) + i] as [number, number, string]), ["a"]);
  assert.equal(took, 2, "only two ~10 KB lines fit in what is left");
  assert.deepEqual(s.ts, [3, 4, 100]);
  assert.ok(s.bytes <= 50_000);
});

test("a filter reads a very long line to its end, as a range search does", () => {
  const s = new LogStore();
  const long: LogLine = [1, 0, `{"level":30,"payload":"${"x".repeat(300_000)}","status":500,"msg":"needle at the end"}`];
  s.append([long], ["a"]);
  assert.equal(s.append([long, [2, 0, "next"]], ["a"]).added, 1, "and it is recognised again");
  for (const [q, n] of [["needle", 1], ["status:500", 1], ["status:=500", 1], ["/needle/", 1], ["-needle", 1], ["more characters", 0]] as const) {
    filter(s, q);
    assert.deepEqual(shown(s).map((m) => m === "next"), Array(n).fill(q === "-needle"), q);
  }
});

test("devices with little memory hold less", () => {
  assert.equal(defaultMaxBytes(), 64 * 1024 * 1024, "no navigator.deviceMemory: the larger budget");
  const nav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { deviceMemory: 4 }, configurable: true });
  try {
    assert.equal(defaultMaxBytes(), 16 * 1024 * 1024);
  } finally {
    if (nav) Object.defineProperty(globalThis, "navigator", nav);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
});

test("readers overlap: a line already held is not added again, and every copy of a repeated line is kept", () => {
  const s = new LogStore();
  s.append([[1, 0, "a"], [2, 0, "twin"], [2, 0, "twin"], [3, 0, "b"]], ["x"]);
  const r = s.append([[2, 0, "twin"], [2, 0, "twin"], [2, 1, "twin"], [3, 0, "b"], [4, 0, "c"]], ["x", "y"]);
  assert.equal(r.added, 2, "the same text from another stream is another line");
  assert.deepEqual(s.msg, ["a", "twin", "twin", "twin", "b", "c"]);
  assert.equal(s.append([[2, 0, "twin"], [2, 0, "twin"], [2, 0, "twin"]], ["x"]).added, 1, "a third copy is new");
  assert.equal(s.prepend([[0, 0, "0"], [1, 0, "a"]], ["x"]), 1);
  assert.deepEqual(s.ts, [0, 1, 2, 2, 2, 2, 3, 4]);
  const twins = s.msg.flatMap((m, i) => (m === "twin" && s.streams[s.stream[i]] === "x" ? [s.copyOf(i)] : []));
  assert.deepEqual(twins, [0, 1, 2]);
});

test("a page out of order is put in order", () => {
  const s = new LogStore();
  s.append([[300, 0, "c"], [100, 0, "a"], [200, 0, "b"]], ["x"]);
  assert.deepEqual(s.msg, ["a", "b", "c"]);
});

test("an id stays with its line through late lines, older pages, trims and reset", () => {
  const s = new LogStore(10);
  s.append(lines(100, 8), ["a"]);
  const id = s.id[5];
  assert.equal(s.msg[s.indexOf(id)], "req 105");
  s.append([[102, 0, "late"]], ["a"]);
  s.prepend([[1, 0, "older"]], ["a"]);
  assert.equal(s.msg[s.indexOf(id)], "req 105");
  assert.equal(new Set(s.id).size, s.size);
  s.append(lines(200, 6), ["a"]);
  assert.ok(s.dropped > 0);
  assert.equal(s.msg[s.indexOf(id)], "req 105");
  const used = new Set(s.id);
  s.reset();
  assert.equal(s.indexOf(id), -1);
  s.append(lines(0, 5), ["b"]);
  assert.ok(s.id.every((x) => !used.has(x)), "a selection from the last result can't land on a new line");
  assert.deepEqual(s.streams, ["b"]);
});

test("rows of the filtered view: where a line is shown, and where its time is", () => {
  const s = new LogStore();
  s.append(lines(100, 20), ["a"]);
  filter(s, "/[02468]$/");
  const id = s.id[10]; // req 110
  assert.equal(s.rowOf(id), 5);
  assert.equal(s.rowOf(s.id[11]), -1, "filtered out");
  assert.equal(s.prepend(lines(90, 10), ["a"]), 10);
  assert.equal(s.rowOf(id), 10, "five of the ten older lines are shown above it");
  assert.equal(s.lineAt(s.rowAtTime(111)), s.indexOf(id) + 2);
  assert.equal(s.rowAtTime(9999), s.visibleCount - 1);
});

test("unseen counts only new lines that pass the filter", () => {
  const s = new LogStore();
  s.append(lines(100, 50), ["a"]);
  s.markSeen();
  filter(s, "err");
  assert.equal(s.unseen, 0);
  s.append([[200, 0, "ok"], [201, 0, "err 1"], [202, 0, "err 2"]], ["a"]);
  s.append([[201, 0, "err 1"], [150, 0, "err late"]], ["a"]);
  assert.equal(s.unseen, 3);
  s.prepend([[1, 0, "err old"]], ["a"]);
  assert.equal(s.unseen, 3, "older history is not news");
  filter(s, "");
  assert.equal(s.unseen, 4, "clearing the filter counts what arrived, not what was hidden");
  s.markSeen();
  assert.equal(s.unseen, 0);
});

test("a trace shows with the error it belongs to, marked, and counts as nothing", () => {
  const s = new LogStore();
  s.append([
    [10, 0, '{"level":30,"msg":"ok"}'], [11, 0, "ERROR: boom"], [11, 1, "    padded banner"],
    [12, 0, "    at f (/a.js:1:2)"], [12, 1, "INFO hi"], [13, 0, "    at g (/a.js:2:2)"],
    [14, 0, "INFO next"], [15, 0, "    indented"], [5000, 0, "    much later"],
  ], ["x", "y"]);
  assert.deepEqual(s.msg.map((_, i) => s.levelAt(i)), [3, 5, 0, 5, 3, 5, 3, 3, 0]);
  filter(s, "level:error");
  assert.deepEqual(shown(s), ["ERROR: boom", "    at f (/a.js:1:2)", "    at g (/a.js:2:2)"]);
  assert.deepEqual([0, 1, 2].map((r) => s.isCarried(s.lineAt(r))), [false, true, true]);
  assert.equal(s.levelCounts().reduce((a, b) => a + b), 1, "what counts are the lines a range search returns");
  assert.deepEqual(s.streamCounts(), [{ name: "x", count: 1 }]);
  filter(s, "", 4);
  assert.equal(s.visibleCount, 3);
  filter(s, "level:error boom");
  assert.deepEqual(shown(s), ["ERROR: boom"], "a frame still has to contain the text");
});

test("a late error takes over the frames already held behind it", () => {
  const s = new LogStore();
  filter(s, "level:error");
  s.append([[10, 0, "INFO before"], [12, 0, "    at f (/a.js:1:2)"], [13, 0, "    at g (/a.js:2:2)"], [14, 0, "INFO after"]], ["x"]);
  assert.equal(s.visibleCount, 0);
  s.append([[11, 0, "ERROR: boom"]], ["x"]);
  assert.deepEqual(shown(s), ["ERROR: boom", "    at f (/a.js:1:2)", "    at g (/a.js:2:2)"]);
});

test("a selected result inherits nothing: the line before may be missing", () => {
  const s = new LogStore(1000, 1e6, { selected: true });
  s.append([[1, 0, "ERROR: boom"], [2, 0, "    at f (/a.js:1:2)"]], ["x"]);
  assert.equal(s.levelAt(1), 0);
});

test("lines without a level stay under info and leave from warn up", () => {
  const s = new LogStore();
  s.append([[1, 0, "plain"], [2, 0, "DEBUG x"], [3, 0, "WARN y"]], ["a"]);
  filter(s, "", 3);
  assert.deepEqual(shown(s), ["plain", "WARN y"]);
  filter(s, "", 4);
  assert.deepEqual(shown(s), ["WARN y"]);
});

test("service: uses the service the reader named, not a guess from the stream", () => {
  const s = new LogStore();
  s.append([[1, 0, "a"], [2, 1, "b"]], [{ stream: "app/web/1", service: "api", container: "web" }, { stream: "app/web/2", service: "worker" }]);
  assert.deepEqual([s.services, s.containers], [["api", "worker"], ["web", undefined]]);
  filter(s, "service:api");
  assert.deepEqual(shown(s), ["a"]);
  assert.deepEqual(s.services, ["api", "worker"]);
});

test("clear keeps following: the overlap of the next read doesn't bring the lines back", () => {
  const s = new LogStore();
  s.append(lines(100, 5), ["a"]);
  s.clear();
  assert.equal(s.append([...lines(102, 3), [105, 0, "new"]], ["a"]).added, 1);
  assert.deepEqual(s.msg, ["new"]);
});

test("a line that arrives late still shows after a clear, and so does another copy of a cleared one", () => {
  const s = new LogStore();
  const from = [{ stream: "api/1", service: "api" }, { stream: "worker/1", service: "worker" }];
  s.append([[900, 0, "twin"], [1000, 0, "api line"]], from);
  s.clear();
  const next: LogLine[] = [[900, 0, "twin"], [998, 1, "ERROR arrived late"], [1000, 0, "api line"], [1001, 0, "api next"]];
  assert.equal(s.append(next, from).added, 2);
  assert.deepEqual(s.msg, ["ERROR arrived late", "api next"]);
  assert.equal(s.append([[900, 0, "twin"], [900, 0, "twin"], ...next.slice(1)], from).added, 1);
  s.clear();
  assert.equal(s.append([[900, 0, "twin"], [900, 0, "twin"], ...next.slice(1)], from).added, 0, "a second clear remembers both");
  // Long after, what was cleared is still gone.
  s.append([[200_000, 0, "later"]], from);
  assert.equal(s.append(next, from).added, 0);
  s.reset();
  assert.equal(s.append(next, from).added, 4, "another result starts from nothing");
});

test("trimmed lines stay out too, while older history can still be paged in", () => {
  const s = new LogStore(10);
  s.append(lines(0, 12), ["a"]);
  assert.equal(s.size, 10);
  assert.equal(s.append(lines(0, 13), ["a"]).added, 1);
  assert.deepEqual(s.ts, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  const t = new LogStore(20);
  t.append(lines(100, 5), ["a"]);
  t.clear();
  assert.equal(t.prepend(lines(90, 3), ["a"]), 3);
});

// Whatever arrives, in whatever pieces, the incremental view equals one computed from scratch.
test("random pages: the filtered view and inherited levels equal a fresh computation", () => {
  let seed = 3;
  const rnd = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >> 12) % n;
  const texts = ["ERROR: boom", "    at f (/a.js:1:2)", "INFO ok", "WARN slow", "plain", '{"level":50,"msg":"x"}', "  more"];
  for (let round = 0; round < 60; round++) {
    const s = new LogStore(150, 1e6);
    const queries = ["level:error", "-level:info", "boom OR ok", ""];
    s.setQuery({ q: (parseQuery(queries[round % 4]) as { q: null }).q, minLevel: (rnd(3) ? 0 : 4) as Level });
    const all = new Map<number, LogLine[]>();
    const page = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => from + k).flatMap((t) => {
      if (!all.has(t)) all.set(t, Array.from({ length: rnd(3) }, () => [t * 300, rnd(2), texts[rnd(texts.length)]] as LogLine));
      return all.get(t)!;
    });
    let lo = 500, hi = 510;
    for (let step = 0; step < 25; step++) {
      if (rnd(3)) s.append(page(Math.max(lo, hi - rnd(12)), (hi += rnd(10))), ["x", "y"]);
      else s.prepend(page((lo -= rnd(8)), lo + 10), ["x", "y"]);
      const index = shown(s), unseen = s.unseen;
      assert.ok(s.ts.every((t, i) => i === 0 || t >= s.ts[i - 1]));
      s.setQuery({});
      assert.deepEqual(index, shown(s));
      assert.equal(unseen, s.unseen);
    }
  }
});

test("streams of the same name in two log groups stay apart", () => {
  const s = new LogStore();
  s.append([[1, 0, "a"], [1, 1, "a"]], [{ stream: "main", group: "/acme/one", service: "one" }, { stream: "main", group: "/acme/two", service: "two" }]);
  assert.deepEqual([s.size, s.stream.map((i) => s.services[i]), s.groups], [2, ["one", "two"], ["/acme/one", "/acme/two"]]);
});

test("after a reset every line names the log group it came from, in whatever order the streams come back", () => {
  const s = new LogStore(), src = (n: string) => ({ stream: `ecs/app/${n}`, group: `/acme/${n}`, service: n });
  s.append([[1, 0, "a"], [2, 1, "b"]], [src("one"), src("two")]);
  s.reset();
  s.append([[3, 0, "c"], [4, 1, "d"], [5, 2, "e"]], [src("three"), src("two"), src("one")]);
  assert.deepEqual(s.stream.map((i) => s.groups[i]), s.stream.map((i) => `/acme/${s.services[i]}`));
  assert.equal(s.groups.length, s.streams.length);
});
