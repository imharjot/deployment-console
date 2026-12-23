import { test } from "node:test";
import assert from "node:assert/strict";
import type { MetricWindow } from "./metric-window.ts";
import {
  attribute, cacheSpecs, focusSections, heldFrom, inSync, isLive, logTtlMs, metricTtlMs, obsChart, obsSections, obsSpecs, readable, releaseStep, requestTargets, sig3, sumSeries, windowOf, zeroFill,
  type ObsInput,
} from "./observe-rules.ts";

const MIN = 60_000;
const ARN = (kind: string, name: string, id: string) => `arn:aws:elasticloadbalancing:us-east-1:123456789012:${kind}/${name}/${id}`;
const ALB_A = ARN("loadbalancer/app", "acme-production", "aaaa");
const ALB_B = ARN("loadbalancer/app", "acme-partners", "bbbb");
const TG = { api: ARN("targetgroup", "acme-prod-api", "t1"), console: ARN("targetgroup", "deploy-Targe-Q0V", "t2"), mcp: ARN("targetgroup", "acme-m-Targe-PGN", "t3") };
const hours = (n: number, period = 300): MetricWindow => ({ start: 0, end: n * 60 * MIN, period });

test("an answer from CloudWatch is kept for half a bucket, 1 to 5 minutes; a scan of logs for a hundredth of its window", () => {
  assert.deepEqual([60, 300, 3600].map(metricTtlMs), [MIN, 2.5 * MIN, 5 * MIN]);
  assert.deepEqual([hours(1, 60), hours(6), hours(168, 3600)].map(logTtlMs), [MIN, 3.6 * MIN, 100.8 * MIN]);
});

test("a window follows the clock only while it ends at the newest finished bucket", () => {
  const w = { start: 0, end: 60 * MIN, period: 60 };
  assert.ok(isLive(w, 62 * MIN));
  assert.ok(!isLive(w, 70 * MIN), "it ended ten minutes ago: it doesn't move, and doesn't go stale");
});

test("requests are measured per container: a sidecar behind its own target group is named, not merged or left as a generated name", () => {
  const t = requestTargets([
    { name: "api", label: "Storefront API", targetGroupArns: [TG.api], servedBy: { [TG.api]: { container: "app", port: 3000 } } },
    { name: "console", label: "Console", targetGroupArns: [TG.console, TG.mcp], servedBy: { [TG.console]: { container: "console", port: 3000 }, [TG.mcp]: { container: "data-mcp", port: 8080 } } },
  ]);
  assert.deepEqual(t.map((x) => [x.id, x.service, x.label, x.arns.length]), [["api", "api", "Storefront API", 1], ["console/console:3000", "console", "console", 1], ["console/data-mcp:8080", "console", "data-mcp", 1]]);
});

test("two target groups for one container and port are one target; ports and services tell equal names apart", () => {
  const by = (container: string, port: number) => ({ container, port });
  assert.deepEqual(requestTargets([{ name: "api", label: "API", targetGroupArns: [TG.api, TG.mcp], servedBy: { [TG.api]: by("app", 80), [TG.mcp]: by("app", 80) } }]).map((t) => [t.label, t.arns.length]), [["API", 2]]);
  assert.deepEqual(requestTargets([{ name: "api", label: "API", targetGroupArns: [TG.api, TG.mcp], servedBy: { [TG.api]: by("app", 80), [TG.mcp]: by("app", 81) } }]).map((t) => t.label), ["app:80", "app:81"]);
  const two = (name: string, a: string, b: string) => ({ name, label: name, targetGroupArns: [a, b], servedBy: { [a]: by("app", 80), [b]: by("proxy", 81) } });
  assert.deepEqual(requestTargets([two("one", "a:targetgroup/a/1", "a:targetgroup/b/1"), two("two", "a:targetgroup/c/1", "a:targetgroup/d/1")]).map((t) => t.label), ["one · app", "one · proxy", "two · app", "two · proxy"]);
  assert.deepEqual(requestTargets([{ name: "api", label: "API", targetGroupArns: [TG.api, TG.mcp] }]).map((t) => t.label), ["acme-m-Targe-PGN", "acme-prod-api"], "containers unknown: the target group's name");
});

test("each target group is measured on its OWN load balancer", () => {
  const t = requestTargets([{ name: "api", label: "API", targetGroupArns: [TG.api] }, { name: "partners", label: "Partners", targetGroupArns: [TG.mcp] }, { name: "lost", label: "Lost", targetGroupArns: [TG.console] }]);
  const a = attribute(t, { [TG.api]: ALB_A, [TG.mcp]: ALB_B });
  assert.deepEqual(a.lbs, ["app/acme-partners/bbbb", "app/acme-production/aaaa"]);
  assert.deepEqual(a.targets.map((x) => x.groups), [[{ tg: "targetgroup/acme-prod-api/t1", lb: "app/acme-production/aaaa" }], [{ tg: "targetgroup/acme-m-Targe-PGN/t3", lb: "app/acme-partners/bbbb" }], [{ tg: "targetgroup/deploy-Targe-Q0V/t2" }]]);
});

test("a count published only when something happened is zero in between, never past the newest point", () => {
  const w = { start: 0, end: 10 * MIN, period: 60 };
  assert.deepEqual(zeroFill([[2 * MIN, 5]], w), [[0, 0], [MIN, 0], [2 * MIN, 5]]);
  assert.deepEqual(zeroFill([[2 * MIN, 5]], w, 4 * MIN).length, 5);
  assert.deepEqual(zeroFill([], w), []);
});

const input = (o: Partial<ObsInput> = {}): ObsInput => ({ window: hours(6), cluster: "acme-production", apps: [], databases: [], caches: [], hosts: [], ...o });

test("a CPU at 100 % for a minute shows beside its average, in the same line's legend", () => {
  const o = input({ apps: [{ id: "api", name: "Storefront API" }] });
  const specs = obsSpecs(o);
  const [avg, max] = specs.filter((s) => s.chart === "cpu");
  assert.deepEqual([avg.stat, max.stat, max.peakOf], ["Average", "Maximum", avg.id]);
  const cpu = obsChart("cpu", specs, { [avg.id]: [[0, 13], [5 * MIN, 11]], [max.id]: [[0, 100], [5 * MIN, 30]] }, o.window);
  assert.equal(cpu.series.length, 1, "one line per service, not two");
  assert.deepEqual(cpu.series[0].peak, [[0, 100], [5 * MIN, 30]]);
  assert.deepEqual(cpu.series[0].window, [{ label: "avg", value: 12 }, { label: "max", value: 100 }]);
  assert.equal(cpu.series[0].resource, "service:api");
});

test("what is only worrying when it runs out shows its lowest value", () => {
  assert.deepEqual(windowOf("Minimum", [[0, 12], [1, 3], [2, 9]]), [{ label: "lowest", value: 3 }]);
  assert.deepEqual(windowOf("Average", []), []);
});

test("Sum buckets are per minute at every bucket size, and evictions that stopped read zero, not their last value", () => {
  for (const period of [60, 300, 3600]) {
    const specs = readable([{ chart: "cacheevict", label: "Evictions", namespace: "AWS/ElastiCache", metric: "Evictions", dims: {}, stat: "Sum", unit: "/min", resource: "cache:x" }], period);
    const w = { start: 0, end: 4 * period * 1000, period };
    const s = obsChart("cacheevict", specs, { m0: [[0, 7 * (period / 60)], [2 * period * 1000, 0]] }, w).series[0];
    assert.deepEqual(s.points.map((p) => p[1]), [7, 0, 0], `${period} s`);
  }
});

test("F16 / F70: Database charts in MiB and GiB, a Cache section per member node, EC2 network in MB per minute", () => {
  const o = input({
    databases: [{ id: "acme-production-pg" }],
    caches: [{ id: "acme-production-valkey", memberClusters: ["acme-production-valkey-002", "acme-production-valkey-001"] }],
    hosts: [{ id: "i-0abc", name: "acme-box" }],
  });
  const specs = obsSpecs(o);
  const sections = obsSections(o, specs, Object.fromEntries(specs.map((s) => [s.id, [[0, 42]] as [number, number][]])));
  assert.deepEqual(sections.map((s) => s.title), ["Database", "Cache", "EC2 host"]);
  assert.deepEqual(sections[0].charts.map((c) => [c.id, c.unit]), [["dbcpu", "%"], ["dbconn", ""], ["dblat", "ms"], ["dbiops", "IOPS"], ["dbmem", "MiB"], ["dbdisk", "GiB"]]);
  assert.equal(20 * 1024 ** 3 * specs.find((s) => s.metric === "FreeStorageSpace")!.scale!, 20);
  assert.deepEqual(sections[1].charts[0].series.map((s) => s.label), ["acme-production-valkey-001 CPU", "acme-production-valkey-002 CPU"]);
  assert.equal(specs.find((s) => s.metric === "NetworkIn")!.scale, (1 / 1e6) * (60 / 300));
  // No display unit is ever passed to CloudWatch (it would be sent as Unit "%" and fail the query).
  assert.ok(specs.every((s) => !("unit" in s)));
  const cache = focusSections(sections, "cache:acme-production-valkey");
  assert.deepEqual(cache.map((s) => s.title), ["Cache"], "one resource: the others' sections go");
  assert.deepEqual(focusSections(sections, "cache:other"), []);
  assert.deepEqual([...new Set(cacheSpecs({ id: "single" }, false).map((s) => s.dims.CacheClusterId))], ["single"]);
});

test("sums and significant digits", () => {
  assert.deepEqual(sumSeries([[[0, 1], [60, 2]], [[60, 3], [120, 4]]]), [[0, 1], [60, 5], [120, 4]]);
  assert.deepEqual([0.04321, 12.345, 2752.8, 0, -0.5].map(sig3), [0.0432, 12.3, 2753, 0, -0.5]);
});

test("F08 / F07: a release step keeps behindBy (ahead 0, behind 3 is not in sync) and carries migrations unknown", () => {
  const s = releaseStep("staging", "production", { aheadBy: 0, behindBy: 3, commits: [] }, { changed: "unknown", why: "GitHub not connected" });
  assert.deepEqual([s.aheadBy, s.behindBy, s.migrations, s.migrationsWhy], [0, 3, "unknown", "GitHub not connected"]);
  assert.equal(inSync(s), false);
  assert.equal(inSync({ aheadBy: 0, behindBy: 0 }), true);
  assert.equal(inSync({}, true), true, "same sha");
  assert.equal(inSync({}), false, "unknown is not in sync");
  const commits = Array.from({ length: 60 }, (_, i) => ({ sha: `c${i}`, title: `t${i}`, author: "a", date: "d" }));
  const big = releaseStep("staging", "production", { aheadBy: 60, behindBy: 0, commits }, { changed: false });
  assert.deepEqual([big.commits.length, big.commits[0].sha, big.commits[49].sha], [50, "c59", "c10"], "newest 50, newest first");
});

test("a log that keeps less than the window answers from the bucket its lines begin in", () => {
  const H = 60 * MIN, DAY = 24 * H, now = 100 * DAY + 90_000 + 20 * MIN;
  const back = (days: number): MetricWindow => ({ start: Math.floor((now - days * DAY) / H) * H, end: 100 * DAY, period: 3600 });
  assert.equal(heldFrom(back(30), { retentionDays: 7 }, now), 93 * DAY, "the bucket is cut, not left out");
  assert.equal(heldFrom(back(7), { retentionDays: 7 }, now), back(7).start, "the retention itself is a whole window");
  assert.equal(heldFrom(back(30), {}, now), back(30).start, "never expires");
  assert.equal(heldFrom(back(30), { retentionDays: 90, createdAt: 98 * DAY + 5 * MIN }, now), 98 * DAY, "written to for two days");
  assert.equal(heldFrom({ start: 80 * DAY, end: 81 * DAY, period: 3600 }, { retentionDays: 7 }, now), 93 * DAY, "past the window's end: nothing is left");
  assert.equal(heldFrom(back(1), undefined, now), back(1).start, "nothing is kept for less than a day");
  assert.equal(heldFrom(back(7), undefined, now), undefined);
});
