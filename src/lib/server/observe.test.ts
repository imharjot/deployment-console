// Request performance reads whole, finished buckets whichever source measures it: a load balancer's metrics (production)
// or the reverse proxy's access log (staging). Runs on the simulated account, in a child process ("server-only" resolves
// under the react-server condition).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const scenario = `
const { mock } = await import("node:test");
const { lastMinutes } = await import(${JSON.stringify(new URL("../metric-window.ts", import.meta.url).href)});
const { performance } = await import(${JSON.stringify(new URL("./observe.ts", import.meta.url).href)});
// 43 seconds into a minute that is itself inside a 5-minute bucket.
mock.timers.enable({ apis: ["Date"], now: Math.floor(Date.now() / 300_000) * 300_000 + 2 * 60_000 + 43_000 });
const out = { now: Date.now(), runs: [] };
const real = setInterval(() => mock.timers.tick(200), 20); // the simulated query takes 900 ms of this clock
for (const [env, minutes] of [["staging", 60], ["staging", 360], ["production", 60]]) {
  const p = await performance(env, lastMinutes(minutes));
  out.runs.push({ env, source: p.source, stepMs: p.window.period * 1000, times: p.requests.series.find((s) => s.id === "total").points.map(([t]) => t) });
}
clearInterval(real);
process.stdout.write("\\n" + JSON.stringify(out));
process.exit(0);
`;

function inChild<T>(body: string): T {
  const dir = mkdtempSync(path.join(tmpdir(), "observe-"));
  try {
    const env = { ...process.env, CONSOLE_SOURCE: "mock", CONSOLE_DATA_DIR: dir, CONSOLE_SQLITE_PATH: path.join(dir, "console.db"), DATABASE_URL: "", CONSOLE_CONFIG: "", AUTH_MODE: "dev" };
    const text = execFileSync(process.execPath, ["--conditions=react-server", "--no-warnings", "--input-type=module", "-e", body], { encoding: "utf8", env, timeout: 120_000 });
    return JSON.parse(text.trim().split("\n").pop()!) as T;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("request rates end at the last finished bucket, from access logs as from the load balancer", () => {
  const out = inChild<{ now: number; runs: { env: string; source: string; stepMs: number; times: number[] }[] }>(scenario);
  assert.deepEqual(out.runs.map((r) => [r.env, r.source, r.stepMs]), [["staging", "access-logs", 60_000], ["staging", "access-logs", 300_000], ["production", "alb", 60_000]]);
  for (const r of out.runs) {
    const what = `${r.env} ${r.stepMs}`;
    assert.ok(r.times.length > 50, what);
    assert.ok(r.times.every((t) => t % r.stepMs === 0), `${what}: on the clock`);
    assert.ok(r.times.at(-1)! + r.stepMs <= out.now, `${what}: the last bucket was over when it was read`);
  }
});

// The landing page asks for these numbers every minute in every open tab: one read has to serve them all.
const landing = `
const { mock } = await import("node:test");
const { mockCloud } = await import(${JSON.stringify(new URL("./mock.ts", import.meta.url).href)});
const base = mockCloud();
const reads = { series: 0, calls: 0, queries: 0 };
let refuse = false;
globalThis.__consoleCloud = Promise.resolve({
  ...base,
  metrics: async (specs, w) => {
    if (refuse) throw new Error("Throttling: rate exceeded");
    if (specs.some((s) => s.namespace === "AWS/ApplicationELB")) { reads.calls++; reads.series += specs.length; }
    return base.metrics(specs, w);
  },
  insightsStart: (...a) => { reads.queries++; return base.insightsStart(...a); },
});
const { overviewRequests } = await import(${JSON.stringify(new URL("./observe.ts", import.meta.url).href)});
mock.timers.enable({ apis: ["Date"], now: Math.floor(Date.now() / 300_000) * 300_000 + 2 * 60_000 });
const real = setInterval(() => mock.timers.tick(100), 20);
const out = [];
const ask = async (env) => { const r = await overviewRequests(env); out.push({ env, at: Date.now(), end: r.window.end, minutes: (r.window.end - r.window.start) / 60_000, source: r.source, stale: r.freshness.staleAfterMs, keys: Object.keys(r.resources), reads: { ...reads } }); };
await Promise.all([ask("production"), ask("production"), ask("production")]);
for (let i = 0; i < 4; i++) { mock.timers.tick(60_000); await ask("production"); }
mock.timers.tick(60_000);
await ask("production"); // the next 5 minutes
await ask("staging");
mock.timers.tick(60_000);
await ask("staging");
mock.timers.tick(300_000);
refuse = true;
const failed = await overviewRequests("production").then(() => "answered", (e) => e.message);
refuse = false;
mock.timers.tick(3_000);
await ask("production");
clearInterval(real);
process.stdout.write("\\n" + JSON.stringify({ out, failed }));
process.exit(0);
`;

test("the Overview's requests are read once per environment and 5 minutes, however many ask", () => {
  const { out, failed } = inChild<{ failed: string; out: { env: string; end: number; at: number; minutes: number; source: string; stale: number; keys: string[]; reads: { series: number; calls: number; queries: number } }[] }>(landing);
  const [first, ...rest] = out.filter((o) => o.env === "production");
  assert.equal(first.source, "alb");
  assert.equal(first.minutes, 60);
  assert.ok(first.keys.includes("loadbalancer:alb") && first.keys.includes("service:api"));
  assert.equal(first.reads.calls, 2, "the minutes, and the percentiles of the whole hour");
  assert.equal(first.reads.series, 71, "19 for the load balancer and 13 for each of the 4 services behind it");
  assert.deepEqual(rest.slice(0, 6).map((o) => o.reads.calls), [2, 2, 2, 2, 2, 2], "three tabs, then every minute");
  assert.equal(rest[6].reads.calls, 4, "the next window");
  assert.ok(out.every((o) => o.end % 300_000 === 0 && o.at - o.end < 8 * 60_000));
  const staging = out.filter((o) => o.env === "staging");
  assert.equal(staging[0].source, "access-logs");
  assert.equal(staging[1].reads.queries, staging[0].reads.queries, "log scans are billed by the GB");
  assert.match(failed, /Throttling/);
  assert.equal(rest.at(-1)!.reads.calls, 6, "a failed read isn't kept as the answer");
});

// A log group that keeps less than the window: what has expired is unknown, not zero, and the answer says so.
const expired = `
const { mock } = await import("node:test");
const { mockCloud } = await import(${JSON.stringify(new URL("./mock.ts", import.meta.url).href)});
const { metricWindow } = await import(${JSON.stringify(new URL("../metric-window.ts", import.meta.url).href)});
const base = mockCloud();
let group = () => ({ retentionDays: 1 }), oldest = 0;
globalThis.__consoleCloud = Promise.resolve({
  ...base, logGroup: async () => group(), insightsStart: (groups, q, start, ...rest) => base.insightsStart(groups, q, Math.max(start, oldest), ...rest),
});
const { performance, observability } = await import(${JSON.stringify(new URL("./observe.ts", import.meta.url).href)});
mock.timers.enable({ apis: ["Date"], now: Math.floor(Date.now() / 3600_000) * 3600_000 + 20 * 60_000 });
const real = setInterval(() => mock.timers.tick(200), 20);
const H = 3600_000, now = Date.now(), out = {};
const ask = async (name, from, to) => {
  const p = await performance("staging", metricWindow(now - from * H, now - to * H, now));
  const points = p.requests.series.find((s) => s.id === "total")?.points ?? [];
  out[name] = {
    window: p.window, since: p.since, first: points[0]?.[0], points: points.length, source: p.source, note: p.note, completeness: p.freshness.completeness, notes: p.freshness.notes,
    requests: p.total.requests, rps: p.total.rps, hues: Object.fromEntries(p.requests.series.filter((s) => s.resource).map((s) => [s.resource, s.hue])),
  };
};
await ask("days", 48, 0);
await ask("within", 24, 0);
await ask("gone", 60, 36);
group = () => { throw new Error("AccessDenied: logs:DescribeLogGroups"); };
oldest = now - 6 * H;
await ask("unknown", 47, 0);
await ask("unknownHour", 1, 0);
const o = await observability("staging", metricWindow(now - H, now, now));
out.cpu = o.sections[0].charts[0].series.map((s) => s.resource);
clearInterval(real);
process.stdout.write("\\n" + JSON.stringify(out));
process.exit(0);
`;

test("an access log that has expired inside the window says from when it counts, and a service keeps its CPU line's colour", () => {
  type Answer = {
    window: { start: number; end: number }; since?: number; first?: number; points: number; source: string; note?: string; completeness: string; notes?: string[]; requests: number; rps: number;
    hues: Record<string, number>;
  };
  const { cpu, ...out } = inChild<{ cpu: string[] } & Record<"days" | "within" | "gone" | "unknown" | "unknownHour", Answer>>(expired);
  const { days, within, gone, unknown, unknownHour } = out;
  assert.equal(days.since, days.window.end - 24 * 3600_000, "a day, from the bucket it begins in");
  assert.equal(days.first, days.since, "nothing is drawn, not even zero, for what has expired");
  assert.deepEqual([days.completeness, days.notes], ["partial", ["the access log keeps 1 day"]]);
  assert.ok(Math.abs(days.rps / (days.requests / (days.points * 3600)) - 1) < 0.01, "a rate over the days there are");
  assert.deepEqual([within.since, within.completeness, within.points], [undefined, "complete", (within.window.end - within.window.start) / 300_000]);
  assert.equal(gone.source, "none");
  assert.match(gone.note!, /nothing left of this window: the access log keeps 1 day/);
  assert.deepEqual([unknown.since, unknown.first, unknown.completeness], [unknown.window.end - 6 * 3600_000, unknown.since, "partial"], "from its first line");
  assert.deepEqual([unknownHour.since, unknownHour.completeness], [undefined, "complete"], "nothing is kept for less than a day");
  const both = Object.keys(days.hues).filter((r) => cpu.includes(r));
  assert.ok(both.length > 1);
  assert.deepEqual(both.map((r) => days.hues[r]), both.map((r) => cpu.indexOf(r)));
});
