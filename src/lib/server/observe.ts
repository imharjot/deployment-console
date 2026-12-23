// Env-wide observability (metrics with deploy markers, from ./changes.ts) and request performance. Everything is read
// from discovery. The rules (which series, per-minute scaling, attribution) are pure, in ../observe-rules.ts and ../perf.ts.
import "server-only";
import type { Freshness } from "../freshness.ts";
import { metricWindow, type MetricWindow } from "../metric-window.ts";
import {
  attribute, heldFrom, isLive, logTtlMs, metricTtlMs, obsSections, obsSpecs,
} from "../observe-rules.ts";
import { requestsByResource } from "../overview-table.ts";
import { albPlan, binLabel, firstBucket, fromAccessLogs, toPerformance, type Requests } from "../perf.ts";
import type { EnvInfo, EnvName, InsightsResult, Observability, OverviewRequests, Performance } from "../types.ts";
import { cached } from "./cache.ts";
import { markers } from "./changes.ts";
import { settle } from "./console.ts";
import { catalog, envInfo, servicesOf, type Catalog } from "./discovery.ts";
import { errText } from "./errors.ts";
import { readRequests, targetsOf, tglbOf, windowKey } from "./resource-metrics.ts";
import { cloudFor, type Cloud, type MetricSpec } from "./sources.ts";

const apps = (cat: Catalog) => [...cat.meta.values()].filter((m) => !m.infra && !m.hidden);
const labels = (cat: Catalog) => Object.fromEntries([...cat.meta.values()].map((m) => [m.id, m.name]));

// The cache key carries the spec list's fingerprint: positional series ids must never meet another spec list's data.
const fingerprint = (specs: MetricSpec[]) => {
  let h = 0x811c9dc5;
  for (const ch of JSON.stringify(specs.map((s) => [s.namespace, s.metric, s.dims, s.stat]))) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193);
  return (h >>> 0).toString(36);
};

// How old an answer may be before the page says so: its cache time and a slow poll. A window that has ended doesn't age.
const staleAfter = (ttl: number, w: MetricWindow) => (isLive(w) ? ttl + 2 * 60_000 : 365 * 86_400_000);

// CPU, memory and the rest of what CloudWatch says about each service, database, cache and host in a window, with the
// deployments in it.
export async function observability(envId: EnvName, window: MetricWindow): Promise<Observability & { freshness: Freshness }> {
  const env = await envInfo(envId);
  const cat = await catalog(env.id);
  const cloud = await cloudFor(env);
  const input = {
    window, cluster: env.cluster, apps: apps(cat).map((m) => ({ id: m.id, name: m.name })),
    databases: cat.databases, caches: cat.caches, hosts: cat.hosts.map((h) => ({ id: h.id, name: h.tags.Name })),
  };
  const specs = obsSpecs(input);
  const ttl = metricTtlMs(window.period);
  const [r, deploys, services] = await Promise.all([
    cached(`obs:${env.id}:${windowKey(window)}:${fingerprint(specs)}`, ttl, () => cloud.metrics(specs, window)),
    markers(env, cat, { from: window.start, to: isLive(window) ? Date.now() : window.end }), // one that finished a moment ago counts
    settle(servicesOf(env.cluster, env.region)),
  ]);
  const balanced = services.ok && services.value.some((s) => s.targetGroupArns.length);
  return {
    env: env.id, window, sections: obsSections(input, specs, r.value), ...deploys,
    resources: [
      ...input.apps.map((a) => ({ key: `service:${a.id}`, label: a.name, kind: "service" as const })),
      ...(balanced ? [{ key: "loadbalancer:alb", label: "Load balancer", kind: "loadbalancer" as const }] : []),
      ...cat.databases.map((d) => ({ key: `database:${d.id}`, label: d.id, kind: "database" as const })),
      ...cat.caches.map((c) => ({ key: `cache:${c.id}`, label: c.id, kind: "cache" as const })),
      ...input.hosts.map((h) => ({ key: `box:${h.id}`, label: h.name ?? h.id, kind: "box" as const })),
    ],
    freshness: { observedAt: r.at, staleAfterMs: staleAfter(ttl, window), source: "CloudWatch", completeness: "complete" },
  };
}

// ---------- request performance: rate, errors, latency ----------

async function insightsRun(cloud: Cloud, groups: string[], query: string, start: number, end: number): Promise<InsightsResult> {
  const id = await cloud.insightsStart(groups, { text: query }, start, end, 10_000);
  const deadline = Date.now() + 20_000;
  for (;;) {
    const r = await cloud.insightsResults(id);
    if (r.status === "Complete") return r;
    if (r.status !== "Running" && r.status !== "Scheduled") throw new Error(`Insights query ${r.status.toLowerCase()}`);
    if (Date.now() > deadline) throw new Error("Insights query still running after 20s");
    await new Promise((res) => setTimeout(res, 700));
  }
}

// A degraded answer (no load balancer found, a failed query): returned to the caller, never cached as data.
class Unavailable extends Error {
  perf: Performance;
  constructor(perf: Performance) {
    super(perf.note ?? "request performance unavailable");
    this.perf = perf;
  }
}

const SOURCE: Record<Performance["source"], string> = {
  alb: "CloudWatch (load balancer)", "access-logs": "Logs Insights (access logs)", none: "none",
};

// `keepMs`: how long the answer may be used, when that is longer than its window's own time.
export async function performance(envId: EnvName, window: MetricWindow, keepMs = 0): Promise<Performance & { freshness: Freshness }> {
  const env = await envInfo(envId);
  try {
    const r = await measure(env, window, keepMs);
    const { at, ttl, partial, ...perf } = r;
    return {
      ...perf,
      freshness: {
        observedAt: at, staleAfterMs: staleAfter(ttl, window), source: SOURCE[perf.source],
        completeness: perf.source === "none" ? "unknown" : partial ? "partial" : "complete", ...(partial ? { notes: [partial] } : {}),
      },
    };
  } catch (e) {
    if (!(e instanceof Unavailable)) throw e;
    return { ...e.perf, freshness: { observedAt: Date.now(), staleAfterMs: 60_000, source: "none", completeness: "unknown", error: e.perf.note } };
  }
}

const EVERY_MS = 5 * 60_000;

// The last hour's requests per service, for the Overview. It is the landing page, so its price must not grow with who has
// it open or how often it asks: the window moves every 5 minutes (with 2 for CloudWatch to finish it), and each window is
// read once per environment. A failed read isn't kept.
export async function overviewRequests(envId: EnvName): Promise<OverviewRequests> {
  const now = Date.now();
  const end = Math.floor((now - 2 * 60_000) / EVERY_MS) * EVERY_MS;
  const p = await performance(envId, metricWindow(end - 60 * 60_000, end, now), EVERY_MS);
  return {
    env: p.env, window: p.window, source: p.source, latencyOf: p.latencyOf, ...(p.note ? { note: p.note } : {}),
    resources: requestsByResource(p), freshness: { ...p.freshness, staleAfterMs: EVERY_MS + 2 * 60_000 },
  };
}

const EMPTY: Requests = { bins: {}, latency: {} };

// `partial`: why the numbers don't cover the whole window.
async function measure(env: EnvInfo, window: MetricWindow, keepMs: number): Promise<Performance & { at: number; ttl: number; partial?: string }> {
  const cloud = await cloudFor(env);
  const cat = await catalog(env.id);
  const nothing = (note: string) => toPerformance({ env: env.id, window, source: "none", targets: [], requests: EMPTY, note });
  const raw = await settle(servicesOf(env.cluster, env.region));
  if (!raw.ok) throw new Unavailable(nothing(`ECS services unreadable: ${raw.error}`));
  const targets = targetsOf(cat, raw.value);
  // A service has the colour it has in the CPU chart, which lists the services in this order; further targets come after.
  const order = apps(cat).map((m) => m.id);
  const coloured = <T extends { service?: string }>(list: T[]) => {
    const seen = new Set<string>();
    let next = order.length;
    return list.map(({ service, ...t }) => {
      const own = service === undefined || seen.has(service) ? -1 : order.indexOf(service);
      if (service !== undefined) seen.add(service);
      return { ...t, ...(service === undefined ? {} : { resource: `service:${service}` }), hue: own < 0 ? next++ : own };
    });
  };

  // Behind a load balancer: it measures every request. Each target on its own load balancer; the total is every distinct
  // load balancer as a whole, added up.
  if (targets.length) {
    const tglb = await settle(tglbOf(env, targets.flatMap((t) => t.arns)));
    const a = attribute(targets, tglb.ok ? tglb.value : {});
    const plan = albPlan(a.targets, a.lbs);
    const ttl = Math.max(keepMs, metricTtlMs(window.period));
    const r = await cached(`perf:${env.id}:${windowKey(window)}:${fingerprint(plan.specs)}`, ttl, () => readRequests(cloud, plan, window));
    const unknown = a.targets.filter((t) => t.groups.some((g) => !g.lb));
    const notes = [
      a.lbs.length > 1 ? `Measured by ${a.lbs.length} load balancers. Percentiles of all requests are the slowest one's.` : "",
      tglb.ok ? "" : `Load balancer lookup failed: ${tglb.error}.`,
      unknown.length ? `${unknown.map((t) => t.label).join(", ")}: load balancer unknown, so only requests per task are shown.` : "",
    ].filter(Boolean).join(" ");
    const perf = toPerformance({
      env: env.id, window, source: "alb", targets: coloured(a.targets.map(({ id, label, service }) => ({ id, label, service }))),
      requests: r.value, ...(notes ? { note: notes } : {}),
    });
    return { ...perf, at: r.at, ttl };
  }

  // No load balancer: derive the same numbers from the reverse proxy's JSON access log (Caddy format).
  const none = (note: string) => ({ ...nothing(note), at: Date.now(), ttl: 60_000 });
  const proxy = cat.ingress?.startsWith("service:") ? cat.meta.get(cat.ingress.slice(8)) : undefined;
  if (!proxy?.logs) return none("no load balancer and no reverse proxy with CloudWatch logs in this environment");
  if (!/caddy/i.test(proxy.id) && !/caddy/i.test(proxy.ecrRepo ?? "") && !proxy.proxy)
    return none("request metrics need a load balancer or Caddy JSON access logs");
  const ttl = Math.max(keepMs, logTtlMs(window));
  // One scan serves a window that follows the clock until it is due again, so the key names its length, not its end; the
  // answer carries the window it was read for. A window kept for as long as it is asked for is its own key.
  const key = isLive(window) && !keepMs ? `last:${window.end - window.start}:${window.period}` : windowKey(window);
  try {
    const r = await cached(
      `perf-logs:${env.id}:${key}`, ttl, () => accessLogs(cloud, cat, { group: proxy.logs![0].group, prefix: proxy.logs![0].prefix }, window),
    );
    const { kept, since } = r.value;
    if (since !== undefined && since >= r.value.window.end)
      return none(`${proxy.name} has nothing left of this window: ${kept}`);
    if (!r.value.requests.bins.all?.length)
      return none(`no access-log lines from ${proxy.name} in this window. Caddy writes them with log { format json }`);
    const perf = toPerformance({
      env: env.id, window: r.value.window, source: "access-logs",
      targets: coloured(r.value.hosts.map((id) => ({ id, label: labels(cat)[id] ?? id, ...(cat.meta.has(id) ? { service: id } : {}) }))),
      requests: r.value.requests, note: `From the access log of ${proxy.name}, which has no 4xx count here.`,
    });
    return { ...perf, ...(since === undefined ? {} : { since, partial: kept }), at: r.at, ttl };
  } catch (e) {
    throw new Unavailable(nothing(`access-log query failed: ${errText(e)}`));
  }
}

// `since`: the first bucket the log still has, when that is after the window's start, and `kept`, why.
interface AccessLogs { window: MetricWindow; since?: number; kept?: string; requests: Requests; hosts: string[] }

async function accessLogs(
  cloud: Cloud, cat: Catalog, logs: { group: string; prefix?: string }, window: MetricWindow,
): Promise<AccessLogs> {
  // A bucket without a line is zero only where the log still has its lines.
  const group = await settle(cloud.logGroup(logs.group));
  const { retentionDays: days, createdAt = 0 } = group.ok ? group.value : {};
  const from = heldFrom(window, group.ok ? group.value : undefined);
  const kept = !group.ok ? "how long the access log is kept couldn't be read, so the numbers start at its first line"
    : days && createdAt < Date.now() - days * 86_400_000 ? `the access log keeps ${days} day${days === 1 ? "" : "s"}`
    : "the access log didn't exist before";
  const cut = (since: number) => (since > window.start ? { since, kept } : {});
  if (from !== undefined && from >= window.end) return { window, ...cut(from), requests: EMPTY, hosts: [] };
  const bin = binLabel(window.period);
  // Whole, finished bins, like the load balancer's. Insights includes the last second it is given, a window doesn't.
  const [start, end] = [from ?? window.start, window.end - 1];
  const stream = logs.prefix ? ` and @logStream like /^${logs.prefix.replace(/[/.]/g, "\\$&")}/` : "";
  const base = `filter logger like /http\\.log\\.access/${stream}`;
  const stats = `stats count(*) as n, avg(duration) as avg, ${[50, 90, 95, 99].map((p) => `pct(duration, ${p}) as p${p}`).join(", ")}`;
  const g = [logs.group];
  const allQuery = () => insightsRun(cloud, g, `${base} | ${stats} by bin(${bin})`, start, end);
  // One host answering (the usual small setup): its rows ARE the total, so the separate "all" scan is skipped.
  const [byHost, errs, early] = await Promise.all([
    insightsRun(cloud, g, `${base} | ${stats} by bin(${bin}), request.host`, start, end),
    insightsRun(cloud, g, `${base} and status >= 500 | stats count(*) as e by bin(${bin}), request.host`, start, end),
    cat.routes.length > 1 ? allQuery() : Promise.resolve(null),
  ]);
  const hosts = new Set(byHost.rows.map((r) => r["request.host"]));
  const all = early ?? (hosts.size <= 1 ? {
    ...byHost, rows: byHost.rows.map(({ "request.host": _h, ...rest }) => (void _h, rest)),
  } : await allQuery());
  const since = from ?? firstBucket(all.rows, window);
  const bins = fromAccessLogs(
    byHost.rows, all.rows, errs.rows, Object.fromEntries(cat.routes.map((r) => [r.host, r.service])), { ...window, start: since },
  );
  return { window, ...cut(since), requests: { bins, latency: {} }, hosts: Object.keys(bins).filter((k) => k !== "all").sort() };
}
