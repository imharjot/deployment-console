// Every resource the console lists has metrics, the same ones in its panel, on a dashboard and on the Metrics page, for any
// window up to 30 days; a window that can't be used is refused, not swapped for another. Runs on the simulated account, in a
// child process ("server-only" resolves under the react-server condition).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const url = (f: string) => JSON.stringify(new URL(f, import.meta.url).href);
const scenario = `
const { overview } = await import(${url("./console.ts")});
const { performance } = await import(${url("./observe.ts")});
const { metricRange, resourceMetrics } = await import(${url("./resource-metrics.ts")});
const { lastMinutes, metricWindow } = await import(${url("../metric-window.ts")});
const run = (p) => p.then((v) => v, (e) => ({ status: e.status, error: e.message }));
const out = { kinds: [], ranges: [] };
for (const env of ["production", "staging"]) {
  const o = await overview(env, { light: true });
  for (const r of [...o.services, ...o.infra]) {
    const s = await run(resourceMetrics(env, r.key, lastMinutes(360)));
    out.kinds.push({ env, key: r.key, kind: r.kind, ids: Array.isArray(s) ? s.filter((x) => x.points.length).map((x) => x.id) : s, peaks: Array.isArray(s) && s.filter((x) => x.peak).length });
  }
}
out.unknown = [];
for (const key of ["service:nope", "database:nope", "cache:nope", "box:i-nope", "loadbalancer:other", "queue:x"]) out.unknown.push([key, (await run(resourceMetrics("production", key, lastMinutes(60)))).status]);
const avg = (s) => s.points.reduce((a, p) => a + p[1], 0) / s.points.length;
out.connections = [];
for (const minutes of [60, 1440, 10080]) out.connections.push(avg((await resourceMetrics("production", "loadbalancer:alb", lastMinutes(minutes))).find((s) => s.id === "conn")));
// The same past day on the page and in the panel.
const day = metricWindow(Date.now() - 50 * 3600_000, Date.now() - 26 * 3600_000);
const page = await performance("production", day);
const total = (list, id) => list.find((s) => s.id === id).points.reduce((a, p) => a + p[1], 0);
const lb = await resourceMetrics("production", "loadbalancer:alb", day), api = await resourceMetrics("production", "service:api", day);
const client = page.clientErrors.series.find((s) => s.id === "elb-4xx");
out.same = { page: [page.total.errors5xx, page.total.elb5xx, page.targets.find((t) => t.id === "api").errors5xx, page.total.errors4xx], panel: [total(lb, "t5xx") + total(lb, "e5xx"), total(lb, "e5xx"), total(api, "t5xx"), total(lb, "t4xx") + total(lb, "e4xx")], own4xx: [client && total([client], "elb-4xx"), total(lb, "e4xx")], window: [page.window, lb[0].window] };
const month = await performance("production", lastMinutes(43200));
out.month = { points: month.requests.series[0].points.length, period: month.window.period, requests: month.total.requests, p99: month.total.p99 };
for (const q of ["", "range=6h", "minutes=43200", "range=30d", "minutes=999999", "range=soon", "from=2026-01-01T00:00:00Z", "from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z", "from=" + new Date(Date.now() - 40 * 86400_000).toISOString() + "&to=" + new Date().toISOString()]) {
  try { const w = metricRange(new URLSearchParams(q), 60); out.ranges.push([q, Math.round((w.end - w.start) / 60_000), w.period]); } catch (e) { out.ranges.push([q.split("=")[0], e.status, e.message]); }
}
process.stdout.write("\\n" + JSON.stringify(out));
process.exit(0);
`;

test("every listed resource has metrics, and they are the page's", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "resource-metrics-"));
  try {
    const env = { ...process.env, CONSOLE_SOURCE: "mock", CONSOLE_DATA_DIR: dir, CONSOLE_SQLITE_PATH: path.join(dir, "console.db"), DATABASE_URL: "", CONSOLE_CONFIG: "", AUTH_MODE: "dev" };
    const text = execFileSync(process.execPath, ["--conditions=react-server", "--no-warnings", "--input-type=module", "-e", scenario], { encoding: "utf8", env, timeout: 120_000 });
    const out = JSON.parse(text.trim().split("\n").pop()!);
    const kinds = out.kinds as { env: string; key: string; kind: string; ids: string[]; peaks: number }[];
    assert.deepEqual([...new Set(kinds.map((k) => k.kind))].sort(), ["box", "cache", "database", "loadbalancer", "service"]);
    for (const k of kinds) assert.ok(Array.isArray(k.ids) && k.ids.length >= 2, `${k.env} ${k.key}: ${JSON.stringify(k.ids)}`);
    const of = (key: string) => kinds.find((k) => k.env === "production" && k.key.startsWith(key))!;
    for (const id of ["cpu", "mem", "rps", "p99", "t5xx", "t4xx"]) assert.ok(of("service:api").ids.includes(id), `service ${id}`);
    for (const id of ["rps", "p50", "p90", "p99", "t5xx", "e5xx", "e502", "conn"]) assert.ok(of("loadbalancer:").ids.includes(id), `load balancer ${id}`);
    for (const id of ["cpu", "conn", "free", "memory", "readlat", "writelat", "readiops"]) assert.ok(of("database:").ids.includes(id), `database ${id}`);
    for (const id of ["cpu", "engine", "mem", "conn"]) assert.ok(of("cache:").ids.includes(id), `cache ${id}`);
    assert.ok(kinds.filter((k) => k.kind !== "loadbalancer").every((k) => k.peaks > 0), "averages come with their highest samples");

    assert.deepEqual(out.unknown, [["service:nope", 404], ["database:nope", 404], ["cache:nope", 404], ["box:i-nope", 404], ["loadbalancer:other", 404], ["queue:x", 400]]);
    const [hour, dayLong, week] = out.connections as number[];
    assert.ok(Math.abs(dayLong / hour - 1) < 0.4 && Math.abs(week / hour - 1) < 0.4, `connections don't grow with the range: ${out.connections}`);

    assert.deepEqual(out.same.page, out.same.panel);
    assert.ok(out.same.own4xx[1] > 0 && out.same.own4xx[0] === out.same.own4xx[1], `the load balancer's own 4xx: ${out.same.own4xx}`);
    assert.ok(out.same.page[1] > 0, "the simulated load balancer answered errors itself that day");
    assert.deepEqual(out.same.window[0], out.same.window[1]);
    assert.deepEqual([out.month.points, out.month.period], [720, 3600]);
    assert.ok(out.month.requests > 1e6 && out.month.p99 > 0);

    const ranges = out.ranges as [string, number, unknown][];
    assert.deepEqual(ranges.slice(0, 4).map((r) => r[2]), [60, 300, 3600, 3600]);
    // Whole finished buckets: up to two short of the hour, as the last minutes aren't final yet.
    for (const [i, asked] of [60, 360, 43_200, 43_200].entries()) assert.ok(Math.abs(ranges[i][1] - asked) <= Math.max(2, Number(ranges[i][2]) / 60), String(ranges[i]));
    assert.ok(ranges.slice(4).every((r) => r[1] === 400), JSON.stringify(ranges.slice(4)));
    assert.match(String(ranges.at(-1)![2]), /30 days/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
