import { mock, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { LogHistogram, LogLine, LogPage } from "../../lib/types.ts";
import { LogStore } from "../../lib/logstore.ts";
import { asNdjson, asText } from "./export.ts";
import { countsOf, LiveReader, RangeReader, type Params, type Requests } from "./readers.ts";

const T = Date.parse("2026-12-21T14:00:00Z");
const line = (s: number, msg = `m${s}`): LogLine => [T + s * 1000, 0, msg];
const page = (lines: LogLine[], o: Partial<LogPage> = {}): LogPage => ({
  lines, sources: [{ service: "api", group: "g", stream: "s" }], window: { from: T, to: T + 60_000 }, covered: { from: lines[0]?.[0] ?? T, to: T + 60_000 },
  complete: !o.older, older: null, cursor: null, problems: [], quiet: [], ...o,
});
const never = () => new Promise<never>(() => {});
const ask = (o: Partial<Requests>): Requests => ({ tail: never, older: never, range: never, histogram: never, ...o });
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
// Stops a reader when its test ends, however it ends: one that goes on polling would keep the test run alive.
const live = (t: TestContext, r: LiveReader) => {
  t.after(() => r.stop());
  return r;
};
const texts = (r: { state: { store: LogStore } }) => r.state.store.msg.join(" ");

test("Live: first page, then what is new; an error keeps the lines and is retried", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const answers = [page([line(1), line(2)], { cursor: "a", older: "o" }), page([line(2), line(3)], { cursor: "b" }), new Error("busy"), page([line(4)], { cursor: "c", gap: { from: T, to: T + 1 } })];
  const asked: Params[] = [];
  const r = live(t, new LiveReader({ env: "e", services: "api" }, ask({ tail: async (p) => (asked.push(p), take(answers)) })));
  r.start();
  await settle();
  assert.equal(r.state.phase, "ready");
  assert.equal(r.state.older, "busy", "the page behind it is on its way");
  mock.timers.tick(2_000);
  await settle();
  assert.equal(texts(r), "m1 m2 m3", "the overlap isn't added twice");
  assert.equal(asked[1].cursor, "a");
  mock.timers.tick(2_000);
  await settle();
  assert.equal(r.state.error, "busy");
  assert.equal(texts(r), "m1 m2 m3");
  mock.timers.tick(4_000);
  await settle();
  assert.equal(r.state.error, undefined);
  assert.deepEqual(r.state.gaps, [{ from: T, to: T + 1 }]);
  r.stop();
  mock.timers.reset();
});

test("Live goes on from its cursor after a look at a range, with the lines it had", async (t) => {
  const asked: Params[] = [];
  let n = 0;
  const r = live(t, new LiveReader({ env: "e", services: "api" }, ask({ tail: async (p) => (asked.push(p), page([line(++n)], { cursor: `c${n}` })) })));
  r.start();
  await settle();
  r.stop();
  r.start();
  await settle();
  r.stop();
  assert.equal(asked[1].cursor, "c1");
  assert.equal(texts(r), "m1 m2");
});

test("cleared Live offers no older lines: the ones in between would be missing; restore reads again", async (t) => {
  const r = live(t, new LiveReader({ env: "e", services: "api" }, ask({ tail: async () => page([line(1)], { cursor: "c", older: "o" }) })));
  r.start();
  await settle();
  r.clear();
  assert.equal(r.state.older, "cleared");
  assert.equal(r.state.store.size, 0);
  r.restore();
  await settle();
  assert.equal(texts(r), "m1");
  assert.equal(r.state.older, "busy");
});

test("a small first page is on screen at once; the ones before it follow by themselves", async (t) => {
  let give!: (p: LogPage) => void;
  const asked: Params[] = [];
  const r = live(t, new LiveReader({ env: "e", services: "api" }, ask({
    tail: async (p) => (asked.push(p), page([line(5)], { cursor: "c", older: "o" })), older: (p) => (asked.push(p), new Promise((done) => (give = done))),
  })));
  r.start();
  await settle();
  assert.equal(texts(r), "m5");
  assert.ok(Number(asked[0].limit) < Number(asked[1].limit));
  give(page([line(4)], { older: "o2" }));
  await settle();
  assert.equal(texts(r), "m4 m5");
  assert.equal(r.state.older, "more", "and only once");
  r.stop();
});

test("an older page that arrives after the view was cleared is dropped", async (t) => {
  let give!: (p: LogPage) => void;
  const r = live(t, new LiveReader({ env: "e", services: "api" }, ask({ tail: async () => page([line(5)], { cursor: "c", older: "o" }), older: () => new Promise((done) => (give = done)) })));
  r.start();
  await settle();
  r.clear();
  give(page([line(4)]));
  await settle();
  assert.equal(texts(r), "");
  assert.equal(r.state.older, "cleared");
  r.stop();
});

test("a range: older pages join in front, with the same filter", async () => {
  const asked: Params[] = [];
  const hist: LogHistogram = { window: { from: T, to: T + 60_000 }, binMs: 1000, bins: [], matched: 7, problems: [] };
  const r = new RangeReader({ env: "e", services: "api" }, ask({
    range: async (p) => (asked.push(p), page([line(5), line(6)], { older: "o1" })), histogram: async () => hist,
    older: async (p) => (asked.push(p), page([line(3), line(4)], { covered: { from: T, to: T + 5_000 } })),
  }));
  await r.run({ key: "r", window: { from: T, to: T + 60_000 }, filter: { q: "m", level: "error" } });
  assert.equal(r.state.matched, 7);
  await r.loadOlder();
  assert.equal(texts(r), "m3 m4 m5 m6");
  assert.equal(r.state.older, "none");
  assert.equal(r.state.covered?.from, T);
  assert.deepEqual([asked[1].q, asked[1].level, asked[1].cursor], ["m", "error", "o1"]);
});

test("a range whose every line is loaded is counted here, without a second query", async () => {
  let queries = 0;
  const r = new RangeReader({ env: "e", services: "api" }, ask({ range: async () => page([line(1, "ERROR x"), line(1), line(2)]), histogram: async () => (queries++, never()) }));
  await r.run({ key: "r", window: { from: T, to: T + 60_000 }, filter: {} });
  assert.equal(queries, 0);
  assert.equal(r.state.matched, 3);
  assert.equal(r.state.histogram!.bins.flatMap(([, c]) => c).reduce((a, b) => a + b), 3);
  assert.equal(r.state.histogram!.bins.find(([t]) => t === T + 1000)![1][5], 1);
});

test("a new filter keeps the lines until its own arrive; other moments start from nothing; a late answer is dropped", async () => {
  const answer: ((p: LogPage) => void)[] = [];
  const r = new RangeReader({ env: "e", services: "api" }, ask({ range: () => new Promise((done) => answer.push(done)) }));
  const window = { from: T, to: T + 60_000 };
  void r.run({ key: "r", window, filter: {} });
  answer[0](page([line(1)]));
  await settle();
  void r.run({ key: "r", window, filter: { q: "x" } });
  assert.equal(texts(r), "m1");
  assert.equal(r.state.phase, "loading");
  void r.run({ key: "30s", window: { from: T, to: T + 30_000 }, filter: { q: "x" } });
  assert.equal(r.state.store.size, 0);
  answer[1](page([line(9)]));
  await settle();
  assert.equal(r.state.store.size, 0, "the answer to the filter before");
  answer[2](page([line(2)]));
  await settle();
  assert.equal(texts(r), "m2");
});

test("a failed range says why and shows nothing; a failed count leaves the lines", async () => {
  const bad = new RangeReader({}, ask({ range: async () => Promise.reject(new Error("no such log group")) }));
  await bad.run({ key: "r", window: { from: T, to: T + 1 }, filter: {} });
  assert.deepEqual([bad.state.phase, bad.state.error], ["failed", "no such log group"]);
  const r = new RangeReader({}, ask({ range: async () => page([line(1)], { older: "o" }), histogram: async () => Promise.reject(new Error("slow")) }));
  await r.run({ key: "r", window: { from: T, to: T + 60_000 }, filter: {} });
  assert.deepEqual([r.state.phase, r.state.histogramError, texts(r)], ["ready", "slow", "m1"]);
});

test("older lines that no longer fit end the paging instead of leaving a hole", async () => {
  const r = new RangeReader({}, ask({
    range: async () => page([line(50)], { older: "o" }), histogram: never,
    older: async () => page(Array.from({ length: 40 }, (_, i) => line(i)), { older: "o2" }),
  }));
  void r.run({ key: "r", window: { from: T, to: T + 60_000 }, filter: { q: "m" } });
  await settle();
  const small = new LogStore(10);
  small.append([line(50)], ["s"]);
  r.state = { ...r.state, store: small };
  await r.loadOlder();
  assert.equal(r.state.older, "full");
  assert.equal(r.state.covered?.from, small.ts[0]);
});

test("copied and downloaded lines: UTC time, service, stream and the line as it was written", () => {
  const s = new LogStore();
  s.append([line(1, '{"level":50,"msg":"a"}'), line(2, "b")], [{ stream: "ecs/api/1", service: "api" }]);
  assert.equal(asText(s), '2026-12-21T14:00:01.000Z api ecs/api/1  {"level":50,"msg":"a"}\n2026-12-21T14:00:02.000Z api ecs/api/1  b');
  assert.deepEqual(asNdjson(s).split("\n").map((l) => JSON.parse(l)), [
    { time: "2026-12-21T14:00:01.000Z", service: "api", stream: "ecs/api/1", level: "error", message: '{"level":50,"msg":"a"}' },
    { time: "2026-12-21T14:00:02.000Z", service: "api", stream: "ecs/api/1", message: "b" },
  ]);
  s.setQuery({ minLevel: 5 });
  assert.equal(asText(s).split("\n").length, 1, "what is filtered out isn't taken along");
});

test("counting a page fills every bar of the window", () => {
  const h = countsOf(page([line(0), line(59)]));
  assert.equal(h.bins.length, Math.floor(60_000 / h.binMs) + 1);
});

test("Live: what history couldn't read stays named until a page brings it, whatever the polls say; a poll's own problem ends with it", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const worker = { service: "worker", message: "unavailable" }, api = { service: "api", message: "throttled" };
  const polls = [page([line(5)], { cursor: "a", older: "o1", problems: [worker] }), page([line(6)], { cursor: "b" }), page([line(7)], { cursor: "c", problems: [api] }), page([line(8)], { cursor: "d" })];
  const pages = [page([line(4)], { older: "o2", problems: [worker] }), page([line(3)], { older: "o3" })];
  const r = live(t, new LiveReader({}, ask({ tail: async () => take(polls), older: async () => take(pages) })));
  const names = () => r.state.problems.map((p) => p.service);
  const poll = async () => (mock.timers.tick(2_000), await settle());
  r.start();
  await settle();
  assert.deepEqual(names(), ["worker"]);
  await poll();
  assert.deepEqual(names(), ["worker"], "the poll found nothing wrong, and history still lacks it");
  await poll();
  assert.deepEqual(names(), ["worker", "api"]);
  await r.loadOlder();
  assert.deepEqual(names(), ["api"], "a page brought it");
  await poll();
  assert.deepEqual(names(), []);
});

test("a range: a service that a further page could read is no longer missing; the count's own problem stays", async () => {
  const worker = { service: "worker", message: "unavailable" }, api = { service: "api", message: "no" };
  const hist: LogHistogram = { window: { from: T, to: T + 60_000 }, binMs: 1000, bins: [], matched: 7, problems: [api] };
  const r = new RangeReader({}, ask({ range: async () => page([line(5)], { older: "o", problems: [worker] }), histogram: async () => hist, older: async () => page([line(3)]) }));
  await r.run({ key: "r", window: { from: T, to: T + 60_000 }, filter: { q: "m" } });
  assert.deepEqual(r.state.problems.map((p) => p.service), ["worker", "api"]);
  await r.loadOlder();
  assert.deepEqual(r.state.problems.map((p) => p.service), ["api"]);
});

function take(list: (LogPage | Error)[]): LogPage {
  const x = list.shift()!;
  if (x instanceof Error) throw x;
  return x;
}

const src = (service: string, container = service) => ({ service, container, group: `/${service}`, stream: `${container}/1` });
const silent = (service: string, container = service, lastAt?: number) => ({ service, container, ...(lastAt ? { lastAt } : {}) });

test("a range: a source is called silent only when the whole range was read and none of its lines came", async () => {
  const pages: LogPage[] = [page([line(5)], { sources: [src("api")], older: "o2", quiet: [silent("billing", "pdf"), silent("billing", "app"), silent("worker")] }), page([line(2)], { sources: [src("worker")], quiet: [silent("billing", "pdf"), silent("mail")] })];
  const r = new RangeReader({}, ask({ range: async () => page([line(9)], { sources: [src("billing", "app")], older: "o1", quiet: [silent("api"), silent("billing", "pdf"), silent("worker", "worker", T)] }), older: async () => take(pages), histogram: never }));
  void r.run({ key: "r", window: { from: T, to: T + 60_000 }, filter: { q: "m" } });
  await settle();
  assert.equal(r.state.quiet.length, 0, "nobody knows yet");
  await r.loadOlder();
  assert.equal(r.state.quiet.length, 0);
  await r.loadOlder();
  assert.deepEqual(r.state.quiet.map((q) => `${q.service}/${q.container}`), ["billing/pdf", "mail/mail"]);
});

test("Live: a source is silent until a line of it is on screen, from a poll or from an older page", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const polls = [page([line(9)], { cursor: "a", older: "o", sources: [src("api")], quiet: [silent("worker"), silent("billing", "app"), silent("billing", "pdf")] }), page([line(10)], { cursor: "b", sources: [src("billing", "app")] })];
  const r = live(t, new LiveReader({}, ask({ tail: async () => take(polls), older: async () => page([line(1)], { sources: [src("worker")], older: "o2" }) })));
  r.start();
  await settle();
  assert.deepEqual(r.state.quiet.map((q) => q.container), ["app", "pdf"], "the older page had worker's");
  mock.timers.tick(2_000);
  await settle();
  assert.deepEqual(r.state.quiet.map((q) => q.container), ["pdf"], "the other container is still silent");
});

test("a filter that fails over a range on screen leaves no counts of the lines before it, and doesn't call its first line the range's", async () => {
  const hist: LogHistogram = { window: { from: T, to: T + 60_000 }, binMs: 1000, bins: [], matched: 700, problems: [] };
  let fail = false;
  const r = new RangeReader({}, ask({ range: async () => (fail ? Promise.reject(new Error("too long")) : page([line(5)], { older: "o" })), older: never, histogram: async () => hist }));
  await r.run({ key: "r", window: { from: T, to: T + 60_000 }, filter: {} });
  assert.equal(r.state.matched, 700);
  fail = true;
  const again = r.run({ key: "r", window: { from: T, to: T + 60_000 }, filter: { q: "m" } });
  assert.deepEqual([r.state.histogram, r.state.matched, r.state.older], [undefined, undefined, "unread"]);
  await again;
  assert.deepEqual([r.state.phase, r.state.histogram, r.state.matched, r.state.older, texts(r)], ["failed", undefined, undefined, "unread", "m5"]);
});
