import { test } from "node:test";
import assert from "node:assert/strict";
import type { MetricWindow } from "./metric-window.ts";
import type { Attributed } from "./observe-rules.ts";
import { LATENCIES, albPlan, albRequests, binLabel, errPct, focusPerformance, fromAccessLogs, rowOf, toPerformance, type AlbPlan, type Bin, type Pts } from "./perf.ts";

const MIN = 60_000;
const LB = "app/acme-production/aaaa";
const target = (id: string, tg: string, o: Partial<Attributed> = {}): Attributed => ({ id, service: id, label: id, arns: [tg], groups: [{ tg, lb: LB }], ...o });
const win = (minutes: number, period = 60): MetricWindow => ({ start: 0, end: minutes * MIN, period });
// CloudWatch's answer: points by "<scope>/<key>", for the series of a plan. Latency in seconds.
const answer = (p: AlbPlan, by: Record<string, Pts>, only = p.specs) => Object.fromEntries(only.map((s) => [s.id, by[`${s.scope.replace(/^lb:.*/, "lb")}/${s.k}`] ?? []]));

const HOSTS = { "api.staging.acme.dev": "api", "jobs.staging.acme.dev": "worker" };
const row = (t: string, host: string | null, n: number, avg: number, p50: number, p90: number, p99: number) => ({
  "bin(1m)": t, ...(host ? { "request.host": host } : {}), n: String(n), avg: String(avg), p50: String(p50), p90: String(p90), p99: String(p99),
});

test("bin sizes follow the period", () => {
  assert.deepEqual([binLabel(60), binLabel(300), binLabel(3600)], ["1m", "5m", "1h"]);
});

test("access-log rows → per-service bins in ms, with 5xx joined by bin and host", () => {
  const s = fromAccessLogs(
    [row("2026-09-25 18:01:00.000", "api.staging.acme.dev", 120, 0.05, 0.03, 0.09, 0.4), row("2026-09-25 18:00:00.000", "api.staging.acme.dev", 60, 0.04, 0.02, 0.08, 0.3), row("2026-09-25 18:00:00.000", "weird.host", 5, 0.01, 0.01, 0.01, 0.01)],
    [row("2026-09-25 18:00:00.000", null, 65, 0.04, 0.02, 0.08, 0.3)],
    [{ "bin(1m)": "2026-09-25 18:00:00.000", "request.host": "api.staging.acme.dev", e: "3" }],
    HOSTS,
    { start: Date.UTC(2026, 8, 25, 18, 0), end: Date.UTC(2026, 8, 25, 18, 2), period: 60 },
  );
  assert.equal(s["api"].length, 2);
  assert.ok(s["api"][0].t < s["api"][1].t, "sorted by time");
  assert.equal(s["api"][0].e5, 3);
  assert.equal(s["api"][1].p99, 400);
  assert.deepEqual(s["weird.host"].map((b) => b.n), [5, 0], "unmapped hosts are kept as their own scope");
  assert.equal(s.all[0].e5, 3);
});

const at = (min: number) => new Date(min * MIN).toISOString().replace("T", " ").slice(0, 23);

test("access logs: two hosts of one service are one line, their requests added up and the slower one's percentile", () => {
  const s = fromAccessLogs(
    [row(at(0), "acme.com", 300, 0.1, 0.1, 0.2, 0.5), row(at(0), "www.acme.com", 100, 0.3, 0.2, 0.1, 0.9), row(at(1), "acme.com", 60, 0.1, 0.1, 0.1, 0.1)],
    [row(at(0), null, 400, 0.15, 0.12, 0.2, 0.8), row(at(1), null, 60, 0.1, 0.1, 0.1, 0.1)],
    [{ "bin(1m)": at(0), "request.host": "acme.com", e: "2" }, { "bin(1m)": at(0), "request.host": "www.acme.com", e: "1" }],
    { "acme.com": "api", "www.acme.com": "api" },
    win(2),
  );
  assert.deepEqual(s.api.map((b) => [b.t / MIN, b.n, b.e5, b.avg, b.p90, b.p99]), [[0, 400, 3, 150, 200, 900], [1, 60, 0, 100, 100, 100]]);
  assert.equal(rowOf({ id: "api", label: "api" }, s.api, 60).rps, 3.83, "460 in two minutes");
  assert.deepEqual(s.all.map((b) => b.e5), [3, 0]);
});

test("access logs: any number of made-up host names is a few lines, and none of their requests is lost", () => {
  const rows = [row(at(0), "acme.com", 5, 0.1, 0.1, 0.1, 0.1), ...Array.from({ length: 500 }, (_, i) => row(at(0), `x${i}.example`, i ? 1 : 50, 0.1, 0.1, 0.1, 0.1))];
  const s = fromAccessLogs(rows, [row(at(0), null, 554, 0.1, 0.1, 0.1, 0.1)], [], { "acme.com": "api" }, win(1));
  assert.equal(Object.keys(s).length, 11, "the service, 8 hosts, the rest, and everything");
  assert.deepEqual([s.api[0].n, s["x0.example"][0].n, s["Other hosts"][0].n], [5, 50, 492]);
});

test("access logs: minutes without a request are zero, so the rate is the window's; a log with no lines has nothing to say", () => {
  const rows = [row(at(3), "api.staging.acme.dev", 6, 0.1, 0.1, 0.1, 0.1)];
  const s = fromAccessLogs(rows, rows, [], HOSTS, win(10));
  assert.deepEqual(s.api.map((b) => b.n), [0, 0, 0, 6, 0, 0, 0, 0, 0, 0]);
  assert.equal(s.api[0].p99, undefined, "no request, no latency");
  assert.equal(rowOf({ id: "api", label: "api" }, s.api, 60).rps, 0.01);
  assert.deepEqual(fromAccessLogs([], [], [], HOSTS, win(10)), {});
});

test("a burst of 502s and 504s shows as errors although no target counted any", () => {
  const p = albPlan([target("api", "targetgroup/api/1")], [LB]);
  const w = win(10);
  const r = albRequests(p, w, answer(p, {
    "lb/req": Array.from({ length: 10 }, (_, i): [number, number] => [i * MIN, 340]), "tg:targetgroup/api/1/req": Array.from({ length: 10 }, (_, i): [number, number] => [i * MIN, 340]),
    "lb/502": [[3 * MIN, 9], [4 * MIN, 8]], "lb/504": [[5 * MIN, 2]], "lb/503": [[6 * MIN, 10]], "lb/elb5": [[3 * MIN, 9], [4 * MIN, 8], [5 * MIN, 2], [6 * MIN, 11]], "lb/elb4": [[1 * MIN, 5]],
  }));
  const perf = toPerformance({ env: "production", window: w, source: "alb", targets: [{ id: "api", label: "Storefront API", resource: "service:api" }], requests: r });
  assert.equal(perf.total.errors5xx, 30, "17 crashed, 2 timed out, 10 refused and one other");
  assert.equal(perf.total.elb5xx, 30);
  assert.equal(perf.total.errPct, 0.88, "only the refused ones are missing from the request count");
  assert.equal(perf.targets[0].errors5xx, 0, "the service itself answered none");
  assert.deepEqual(perf.errors.series.map((s) => [s.label.slice(0, 5), s.window![0].value]), [["502 ·", 17], ["503 ·", 10], ["504 ·", 2], ["Other", 1]], "a code that never happened has no line");
  assert.equal(perf.errors.unit, "/1 min");
  assert.deepEqual(perf.errors.series[0].points.slice(2, 6).map((x) => x[1]), [0, 9, 8, 0], "zero where nothing was published");
  assert.equal(perf.total.errors4xx, 5);
});

test("4xx share: the ones the load balancer refused itself are requests too, so it never passes 100 %", () => {
  const p = albPlan([target("api", "targetgroup/api/1")], [LB]);
  const r = albRequests(p, win(1), answer(p, { "lb/req": [[0, 38]], "lb/e4": [[0, 5]], "lb/elb4": [[0, 64]], "tg:targetgroup/api/1/req": [[0, 38]], "tg:targetgroup/api/1/e4": [[0, 5]] }));
  const perf = toPerformance({ env: "production", window: win(1), source: "alb", targets: [{ id: "api", label: "API", resource: "service:api" }], requests: r });
  assert.deepEqual([perf.total.errors4xx, perf.total.err4xxPct], [69, 67.6], "69 of 102, not of 38");
  assert.deepEqual([perf.targets[0].errors4xx, perf.targets[0].err4xxPct], [5, 13.2]);
  assert.equal(focusPerformance(perf, "service:api")!.total.err4xxPct, 13.2);
});

test("quiet buckets are zero to the end of the window, except the newest ones, which may not have arrived", () => {
  const p = albPlan([target("api", "targetgroup/api/1"), target("idle", "targetgroup/idle/2")], [LB]);
  const data = answer(p, { "lb/req": [[2 * MIN, 600]], "tg:targetgroup/api/1/req": [[2 * MIN, 600]], "tg:targetgroup/api/1/e5": [[4 * MIN, 12]] });
  const until = (now: number) => albRequests(p, win(10), data, {}, now * MIN);
  assert.deepEqual(until(11.5).bins.api.map((b) => [b.t / MIN, b.n, b.e5]), [[0, 0, 0], [1, 0, 0], [2, 600, 0], [3, 0, 0], [4, 0, 12], [5, 0, 0]], "minutes over for 5 minutes");
  assert.equal(until(6).bins.api.length, 5, "but never short of the newest data");
  const r = until(60);
  assert.equal(r.bins.api.length, 10);
  assert.ok(r.bins.idle.every((b) => b.n === 0) && r.bins.idle.length === 10, "a target nobody called has none, not no data");
  assert.equal(rowOf({ id: "api", label: "api" }, r.bins.api, 60).rps, 1, "600 in 10 minutes, not in the 5 before it went quiet");
  const none = albRequests(p, win(10), answer(p, {}));
  assert.deepEqual(none.bins.api, [], "no answer at all is no data, not zero");
});

test("percentiles of the window are CloudWatch's own for the window, not made from the buckets", () => {
  const p = albPlan([target("api", "targetgroup/api/1")], [LB]);
  const w = win(3);
  const r = albRequests(p, w, answer(p, { "lb/req": [[0, 10], [MIN, 1000], [2 * MIN, 10]], "lb/p99": [[0, 14.6], [MIN, 0.1], [2 * MIN, 9]] }), answer(p, { "lb/p99": [[0, 0.4786]], "lb/avg": [[0, 0.05]] }, p.latency));
  const perf = toPerformance({ env: "production", window: w, source: "alb", targets: [], requests: r });
  assert.equal(perf.total.p99, 478.6);
  assert.equal(perf.total.avg, 50);
  assert.equal(perf.total.requests, 1020, "the whole window, not its last minutes");
  assert.equal(perf.total.rps, 5.67);
  assert.equal(perf.total.peakRps, 16.7);
  assert.deepEqual(p.latency.map((s) => s.stat).slice(0, 5), ["Average", "p50", "p90", "p95", "p99"]);
});

test("one latency line per target, so one that holds requests open doesn't stand for all", () => {
  const p = albPlan([target("api", "targetgroup/api/1"), target("console/mcp:8080", "targetgroup/mcp/2", { service: "console", label: "mcp" })], [LB]);
  const one: Pts = [[0, 100]];
  const by = { "lb/req": [[0, 200]] as Pts, "tg:targetgroup/api/1/req": one, "tg:targetgroup/mcp/2/req": one, "tg:targetgroup/api/1/p99": [[0, 0.117]] as Pts, "tg:targetgroup/mcp/2/p99": [[0, 14.92]] as Pts };
  const r = albRequests(p, win(1), answer(p, by), answer(p, by, p.latency));
  const perf = toPerformance({ env: "production", window: win(1), source: "alb", targets: [{ id: "api", label: "API", resource: "service:api" }, { id: "console/mcp:8080", label: "mcp", resource: "service:console" }], requests: r });
  assert.deepEqual(perf.latency.p99.series.map((s) => [s.label, s.points[0][1], s.window]), [["API", 117, [{ label: "p99", value: 117 }]], ["mcp", 14920, [{ label: "p99", value: 14920 }]]]);
  assert.deepEqual(perf.requests.series.map((s) => s.label), ["API", "mcp", "Total"]);
  assert.deepEqual(Object.keys(perf.latency), [...LATENCIES]);
});

test("a service's own requests: its rows and lines only, and never the load balancer's errors as its own", () => {
  const p = albPlan([target("api", "targetgroup/api/1"), target("worker", "targetgroup/worker/2")], [LB]);
  const r = albRequests(p, win(1), answer(p, { "lb/req": [[0, 300]], "lb/elb5": [[0, 7]], "lb/502": [[0, 7]], "tg:targetgroup/api/1/req": [[0, 100]], "tg:targetgroup/api/1/e5": [[0, 1]], "tg:targetgroup/worker/2/req": [[0, 200]] }));
  const perf = toPerformance({ env: "production", window: win(1), source: "alb", targets: ["api", "worker"].map((id) => ({ id, label: id, resource: `service:${id}` })), requests: r });
  const api = focusPerformance(perf, "service:api")!;
  assert.deepEqual([api.total.requests, api.total.errors5xx, api.total.errPct, api.total.elb5xx], [100, 1, 1, undefined]);
  assert.deepEqual([api.requests, api.errors, api.latency.p99].map((c) => c.series.map((s) => s.label)), [["api"], ["api"], ["api"]]);
  assert.equal(focusPerformance(perf, "service:other"), undefined);
});

test("two target groups for the same container add up, the average weighted by requests and the percentile the slowest", () => {
  const both = target("api", "targetgroup/api/1", { groups: [{ tg: "targetgroup/api/1", lb: LB }, { tg: "targetgroup/api/2", lb: "app/acme-partners/bbbb" }] });
  const p = albPlan([both], [LB, "app/acme-partners/bbbb"], false);
  const by = {
    "tg:targetgroup/api/1/req": [[0, 100]] as Pts, "tg:targetgroup/api/2/req": [[0, 300]] as Pts, "tg:targetgroup/api/1/avg": [[0, 0.1]] as Pts, "tg:targetgroup/api/2/avg": [[0, 0.3]] as Pts,
    "tg:targetgroup/api/1/p99": [[0, 0.5]] as Pts, "tg:targetgroup/api/2/p99": [[0, 0.9]] as Pts, "tg:targetgroup/api/1/e5": [[0, 1]] as Pts, "tg:targetgroup/api/2/e5": [[0, 2]] as Pts,
  };
  const r = albRequests(p, win(1), answer(p, by), answer(p, by, p.latency));
  assert.deepEqual(r.bins.api.map((b) => [b.n, b.avg, b.p99, b.e5]), [[400, 250, 900, 3]]);
  assert.deepEqual([r.latency.api.avg, r.latency.api.p99], [250, 900]);
  assert.ok(!r.bins.all, "the load balancers weren't asked for");
});

test("each target group is asked on its own load balancer; an unknown one has only requests per task", () => {
  const p = albPlan([target("api", "targetgroup/api/1"), target("lost", "targetgroup/lost/3", { groups: [{ tg: "targetgroup/lost/3" }] })], [LB]);
  assert.ok(p.specs.filter((s) => s.scope === "tg:targetgroup/api/1").every((s) => s.dims.LoadBalancer === LB && s.dims.TargetGroup === "targetgroup/api/1" && s.metric !== "RequestCountPerTarget"));
  assert.deepEqual(p.specs.filter((s) => s.scope === "tg:targetgroup/lost/3").map((s) => [s.metric, Object.keys(s.dims)]), [["RequestCountPerTarget", ["TargetGroup"]]]);
  assert.deepEqual(p.specs.filter((s) => s.metric.startsWith("HTTPCode_ELB")).map((s) => Object.keys(s.dims).join()), Array(6).fill("LoadBalancer"));
});

test("error share: refused requests count as sent, and it never passes 100 %", () => {
  assert.equal(errPct(13_764, 16_222, 13_764), 45.9);
  assert.equal(errPct(50, 0, 50), 100);
  assert.equal(errPct(5, 0), 100);
  assert.equal(errPct(17, 3395), 0.501, "a 502 is already in the request count");
  assert.equal(errPct(22, 821_270), 0.00268, "rare is not never");
  assert.equal(errPct(0, 0), null);
});

test("access logs: the window's percentiles are its worst bucket's, and say so; 4xx isn't measured", () => {
  const bins: Bin[] = Array.from({ length: 10 }, (_, i) => ({ t: i * MIN, n: 600, avg: i < 5 ? 100 : 50, p50: 20 + i, p90: 80, p99: i === 2 ? 900 : 300, e5: i >= 5 ? 6 : 0 }));
  const row = rowOf({ id: "all", label: "All" }, bins, 60);
  assert.deepEqual([row.requests, row.rps, row.errors5xx, row.errPct, row.avg, row.p50, row.p99, row.p95, row.errors4xx, row.err4xxPct], [6000, 10, 30, 0.5, 75, 29, 900, null, undefined, undefined]);
  const perf = toPerformance({ env: "staging", window: win(10), source: "access-logs", targets: [{ id: "api", label: "API" }], requests: { bins: { all: bins, api: bins }, latency: {} } });
  assert.equal(perf.latencyOf, "worst-bucket");
  assert.equal(perf.clientErrors, undefined);
  assert.deepEqual(perf.requests.series.map((s) => s.label), ["API"], "one target: no second line for the same total");
});

test("a quiet service's rate keeps three significant digits instead of rounding to 0", () => {
  assert.equal(rowOf({ id: "a", label: "a" }, [{ t: 0, n: 5, e5: 0 }], 60).rps, 0.0833);
});
