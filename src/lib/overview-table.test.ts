import assert from "node:assert/strict";
import { test } from "node:test";
import { byAttention, factsOf, infraOrder, mainAction, needsLook, percentOf, requestsByResource, savedView, versionOf } from "./overview-table.ts";
import type { ActionSpec, Performance, PerfRow, ResourceView, State } from "./types.ts";

const view = (name: string, state: State = "UP", more: Partial<ResourceView> = {}): ResourceView => ({
  key: `service:${name}`, kind: "service", env: "production", id: name, name, subtitle: name, state, reasons: [], checkedAt: 1, stats: [], properties: [],
  actions: [], tabs: ["overview"], ...more,
});

test("what is wrong comes first, supporting services after the apps, then the name", () => {
  const alarm = { signals: [{ source: "alarm" as const, text: "alarm cpu-high" }] };
  const list = [
    view("web"), view("caddy", "UP", { infra: true }), view("old", "STOPPED"), view("api", "UP", alarm), view("billing", "DEGRADED"),
    view("jobs", "DOWN"), view("blog"), view("search", "UNKNOWN"), view("mail", "DEPLOYING"),
  ];
  assert.deepEqual(byAttention(list).map((r) => r.name), ["jobs", "billing", "api", "search", "mail", "blog", "web", "caddy", "old"]);
  assert.equal(list[0].name, "web", "the overview's own list stays as it is");
  assert.ok(needsLook(view("api", "UP", alarm)), "up, with an alarm firing");
  assert.ok(!needsLook(view("mail", "DEPLOYING")) && !needsLook(view("old", "STOPPED")) && !needsLook(view("web")));
});

test("hosts, databases, caches, the load balancer, after whichever of them needs a look", () => {
  const of = (kind: ResourceView["kind"], name: string, state: State = "UP") => view(name, state, { kind, key: `${kind}:${name}` });
  const list = [of("loadbalancer", "alb"), of("cache", "valkey"), of("database", "pg", "STOPPED"), of("database", "aurora"), of("box", "host-1"), of("cache", "redis", "DOWN")];
  assert.deepEqual(infraOrder(list).map((r) => r.name), ["redis", "host-1", "aurora", "pg", "valkey", "alb"]);
});

test("a row offers Restart; Start when it is stopped; and says why when neither can be done", () => {
  const spec = (name: ActionSpec["name"], enabled: boolean, why?: string): ActionSpec => ({ name, label: name, enabled, ...(why ? { why } : {}) });
  const name = (actions: ActionSpec[]) => mainAction({ actions })?.name;
  assert.equal(name([spec("restart", true), spec("start", false), spec("stop", true)]), "restart");
  assert.equal(name([spec("restart", false, "stopped"), spec("start", true)]), "start");
  assert.equal(mainAction({ actions: [spec("restart", false, "a change is running"), spec("start", false)] })?.why, "a change is running");
  assert.equal(name([spec("boxStart", false), spec("boxStop", true)]), "boxStop");
  assert.equal(name([spec("boxStart", true), spec("boxStop", false)]), "boxStart");
  assert.equal(mainAction({ actions: [spec("boxStart", false, "protected"), spec("boxStop", false, "protected")] })?.why, "protected");
  assert.equal(name([]), undefined, "the console's own service");
});

test("the version is the commit, else the revision", () => {
  assert.deepEqual(versionOf(view("api", "UP", { sha: "13cf63ecf5a440", stats: [{ label: "rev", value: "123" }] })), { text: "13cf63e", rev: "123" });
  assert.deepEqual(versionOf(view("api", "UP", { stats: [{ label: "rev", value: "123" }] })), { text: "rev 123", rev: "123" });
  assert.equal(versionOf(view("api", "UNKNOWN")), undefined);
  assert.equal(versionOf(view("api", "UP", { stats: [{ label: "rev", value: "—" }] })), undefined);
});

test("only the percentage of a gauge fits a column", () => {
  const trends = [{ label: "CPU", value: "19%", points: [] }, { label: "Memory", value: "56% of 384 MiB", points: [] }];
  assert.equal(percentOf(view("api", "UP", { trends }), "Memory"), "56%");
  assert.equal(percentOf(view("api"), "CPU"), undefined);
});

test("each service gets its own requests, several targets of one added up, the load balancer the total", () => {
  const row = (id: string, more: Partial<PerfRow>): PerfRow => ({
    id, label: id, requests: 0, rps: null, peakRps: null, errors5xx: 0, errPct: null, avg: null, p50: null, p90: null, p95: null, p99: null, ...more,
  });
  const chart = { id: "c", title: "", unit: "", stepSec: 60, series: [] };
  const p: Performance = {
    env: "production", window: { start: 0, end: 3_600_000, period: 60 }, source: "alb", latencyOf: "window",
    total: row("all", { requests: 4000, rps: 1.11, errors5xx: 40, elb5xx: 37, errPct: 1, p99: 900 }),
    targets: [
      row("api", { resource: "service:api", requests: 3000, rps: 0.833, errors5xx: 3, errPct: 0.1, p99: 300 }),
      row("api:8443", { resource: "service:api", requests: 1000, rps: 0.278, errors5xx: 1, errPct: 0.1, p99: 900 }),
      row("unmapped.example.com", { requests: 5, rps: 0.001 }),
    ],
    requests: chart, latency: { avg: chart, p50: chart, p90: chart, p95: chart, p99: chart }, errors: chart,
  };
  const out = requestsByResource(p);
  assert.deepEqual(Object.keys(out).sort(), ["loadbalancer:alb", "service:api"]);
  assert.deepEqual(out["service:api"], { perMin: 66.6, errPct: 0.1, errors: 4, p99: 900 });
  assert.deepEqual(out["loadbalancer:alb"], { perMin: 66.6, errPct: 1, errors: 40, p99: 900, elb5xx: 37 }, "with the errors no service's row has");
  assert.deepEqual(Object.keys(requestsByResource({ ...p, source: "access-logs" })), ["service:api"], "a proxy's log is not a load balancer");
  assert.deepEqual(requestsByResource({ ...p, source: "none" }), {});
});

test("the load balancer's rate of this moment gives way to the hour's beside it", () => {
  const alb = view("alb", "UP", { kind: "loadbalancer", stats: [{ label: "healthy targets", value: "5/5" }, { label: "rps", value: "27.4" }] });
  assert.equal(factsOf(alb, true), "5/5 healthy targets");
  assert.equal(factsOf(alb, false), "5/5 healthy targets · 27.4 rps", "the only rate there is, when the hour isn't measured");
  assert.equal(factsOf({ ...alb, stats: [{ label: "req/min", value: "0.4" }] }, true), "");
  assert.equal(factsOf(view("pg", "UP", { kind: "database", stats: [{ label: "", value: "db.t4g.small" }] }), true), "db.t4g.small");
});

test("the Overview opens on the services table; the grid it replaced means the table, a chosen map stays", () => {
  assert.equal(savedView(null), "table");
  assert.equal(savedView("grid"), "table");
  assert.equal(savedView("map"), "map");
});
