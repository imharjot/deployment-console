// CloudWatch series of one resource, for its panel, a dashboard chart and the metrics.get operation, and the window every
// metrics route takes. The specs are the Metrics page's own (../metric-specs.ts, ../perf.ts), so a number is the same
// wherever it is shown.
import "server-only";
import { bucketText, ecsSpecs, perMinuteScale, type ChartMetricSpec } from "../metric-specs.ts";
import { metricWindow, type MetricWindow } from "../metric-window.ts";
import {
  attribute, cacheSpecs, databaseSpecs, hostSpecs, metricTtlMs, readable, requestTargets, shownPoints, sig3, type ObsSpec, type RequestTarget,
} from "../observe-rules.ts";
import { LATENCIES, albPlan, albRequests, elbErrors, type AlbPlan, type Bin } from "../perf.ts";
import { last, resolveRange } from "../timerange.ts";
import type { EnvInfo, MetricSeries, RawService } from "../types.ts";
import { askedRange } from "./asked-range.ts";
import { cached } from "./cache.ts";
import { catalog, envInfo, servicesOf, type Catalog } from "./discovery.ts";
import { HttpError } from "./errors.ts";
import { cloudFor, type Cloud } from "./sources.ts";

// The window a request asks for, `fallback` minutes without one. Whole buckets on the clock, so it can be a cache key.
export function metricRange(q: URLSearchParams, fallback: number): MetricWindow {
  const now = Date.now();
  const { start, end } = askedRange(q, now) ?? resolveRange(last(fallback), now);
  return metricWindow(start, end, now);
}

export const windowKey = (w: MetricWindow) => `${w.start}:${w.end}:${w.period}`;

// Target group ARN → load balancer ARN (cached 10 min, ARNs don't move; the same key as console.ts, so one lookup).
export async function tglbOf(env: EnvInfo, arns: string[]): Promise<Record<string, string>> {
  const c = await cloudFor(env);
  const sorted = [...new Set(arns)].sort();
  return (await cached(`tglb:${env.region}:${sorted.join(",")}`, 10 * 60_000, () => c.targetGroupLbs(sorted))).value;
}

// What requests are measured for in an environment: every visible service's containers behind a load balancer.
export const targetsOf = (cat: Catalog, services: RawService[]): RequestTarget[] =>
  requestTargets(services.filter((s) => !cat.meta.get(s.name)?.hidden).map((s) => ({ ...s, label: cat.meta.get(s.name)?.name ?? s.name })));

// One answer of CloudWatch for the buckets, and one more in which the window is a single bucket: the only right way to a
// percentile of the whole window.
export async function readRequests(cloud: Cloud, plan: AlbPlan, w: MetricWindow) {
  const whole = { ...w, period: (w.end - w.start) / 1000 };
  const [data, windowData] = await Promise.all([cloud.metrics(plan.specs, w), cloud.metrics(plan.latency, whole)]);
  return albRequests(plan, w, data, windowData);
}

// The first of several (nodes, containers) has the plain id, the others a number: dashboards save the id.
const nth = (id: string, i: number) => (i ? `${id}.${i + 1}` : id);

const LATENCY_LABEL = { avg: "Average latency", p50: "Latency p50", p90: "Latency p90", p95: "Latency p95", p99: "Latency p99" } as const;

function requestSeries(bins: Bin[], w: MetricWindow, i: number, of?: string): MetricSeries[] {
  const label = (x: string) => (of ? `${x} · ${of}` : x);
  const s = (id: string, name: string, unit: string, f: (b: Bin) => number | undefined): MetricSeries => ({
    id: nth(id, i), label: label(name), unit, window: w,
    points: bins.flatMap((b): [number, number][] => { const v = f(b); return v === undefined ? [] : [[b.t, v]]; }),
  });
  const per = `/${bucketText(w.period)}`;
  const whole = bins.some((b) => b.elb);
  return [
    s("rps", "Requests per second", "rps", (b) => sig3(b.n / w.period)),
    ...LATENCIES.map((k) => s(k, LATENCY_LABEL[k], "ms", (b) => b[k])),
    s("t5xx", "Target 5xx", per, (b) => Math.round(b.e5)),
    ...(whole ? [
      s("e5xx", "Load balancer 5xx", per, (b) => Math.round(elbErrors(b))), s(
        "e502", "Load balancer 502 (service crashed or closed)", per, (b) => b.elb?.["502"],
      ),
      s(
        "e503", "Load balancer 503 (no healthy target)", per, (b) => b.elb?.["503"],
      ), s("e504", "Load balancer 504 (service timed out)", per, (b) => b.elb?.["504"]),
    ] : []),
    ...(bins.some((b) => b.e4 !== undefined) ? [s("t4xx", "Target 4xx", per, (b) => Math.round(b.e4 ?? 0))] : []),
    ...(whole ? [s("e4xx", "Load balancer 4xx (malformed or abandoned requests)", per, (b) => b.elb4)] : []),
  ];
}

// Gauges by the ids dashboards have saved, in the order of the specs.
const GAUGE_ID: Record<string, string> = {
  cpu: "cpu", mem: "mem", boxcpu: "cpu", boxcred: "credits", dbcpu: "cpu", dbconn: "conn", dbdisk: "free", dbmem: "memory",
  cachecpu: "cpu", cacheengine: "engine", cachemem: "mem", cacheconn: "conn", cacheevict: "evictions",
};
const BY_METRIC: Record<string, [string, string]> = {
  ReadLatency: ["readlat", "Read latency"], WriteLatency: ["writelat", "Write latency"],
  ReadIOPS: ["readiops", "Read IOPS"], WriteIOPS: ["writeiops", "Write IOPS"],
  NetworkIn: ["netin", "Network in"], NetworkOut: ["netout", "Network out"], CPUCreditBalance: ["credits", "CPU credit balance"],
};
function gaugeSeries(specs: ObsSpec[], units: Map<string, string>, data: Record<string, [number, number][]>, w: MetricWindow): MetricSeries[] {
  const peaks = new Map(specs.flatMap((s) => (s.peakOf ? [[s.peakOf, s] as const] : [])));
  const seen = new Map<string, number>();
  return specs.filter((s) => !s.peakOf).map((s) => {
    const [base, label] = BY_METRIC[s.metric] ?? [GAUGE_ID[s.chart] ?? s.chart, s.label];
    const i = seen.get(base) ?? 0;
    seen.set(base, i + 1);
    const peak = peaks.get(s.id);
    return {
      id: nth(base, i), label, unit: units.get(s.chart) ?? "", window: w, points: shownPoints(s, data, w),
      ...(peak ? { peak: shownPoints(peak, data, w) } : {}),
    };
  });
}

// Every series of one resource, by its overview key ("service:api"). Only resources this environment owns, never an
// arbitrary name from the query string.
export async function resourceMetrics(envId: string, key: string, w: MetricWindow): Promise<MetricSeries[]> {
  const env = await envInfo(envId);
  const cat = await catalog(env.id);
  const cloud = await cloudFor(env);
  const id = key.slice(key.indexOf(":") + 1);
  const missing = (what: string) => new HttpError(404, `no ${what} "${id}" in ${env.id}`);
  const keep = async <T,>(name: string, read: () => Promise<T>) => (await cached(
    `metrics:${env.id}:${name}:${windowKey(w)}`, metricTtlMs(w.period), read,
  )).value;
  const gauges = async (list: (ChartMetricSpec & { resource: string })[]) => {
    const specs = readable(list, w.period);
    return gaugeSeries(specs, new Map(list.map((s) => [s.chart, s.unit])), await keep(key, () => cloud.metrics(specs, w)), w);
  };

  switch (key.split(":")[0]) {
    case "service": {
      const services = await servicesOf(env.cluster, env.region);
      const mine = services.find((s) => s.name === id);
      if (!mine) {
        if (env.kind === "compose") throw new HttpError(404, `"${id}" runs in docker compose, which reports no metrics to CloudWatch; its host does`);
        throw missing("service");
      }
      const targets = requestTargets([{ ...mine, label: cat.meta.get(id)?.name ?? id }]);
      const requests = async () => {
        if (!targets.length) return [];
        const a = attribute(targets, await tglbOf(env, mine.targetGroupArns));
        const r = await keep(
          `${key}:requests`, () => readRequests(cloud, albPlan(a.targets.filter((t) => t.groups.every((g) => g.lb)), a.lbs, false), w),
        );
        return a.targets.flatMap((t, i) => (r.bins[t.id] ? requestSeries(r.bins[t.id], w, i, a.targets.length > 1 ? t.label : undefined) : []));
      };
      const [own, traffic] = await Promise.all([gauges(ecsSpecs(env.cluster, id).map((s) => ({ ...s, resource: key }))), requests()]);
      return [...own, ...traffic];
    }
    case "box":
      if (!cat.hosts.some((h) => h.id === id)) throw missing("host");
      return gauges(hostSpecs(id));
    case "database":
      if (!cat.databases.some((d) => d.id === id)) throw missing("database");
      return gauges(databaseSpecs(id));
    case "cache": {
      const cache = cat.caches.find((c) => c.id === id);
      if (!cache) throw missing("cache");
      return gauges(cacheSpecs(cache, false));
    }
    case "loadbalancer": {
      const targets = targetsOf(cat, await servicesOf(env.cluster, env.region));
      const a = attribute(targets, targets.length ? await tglbOf(env, targets.flatMap((t) => t.arns)) : {});
      // The overview shows an environment's load balancers as one, "alb"; it has no other.
      if (id !== "alb" || !a.lbs.length) throw missing("load balancer");
      const plan = albPlan([], a.lbs);
      const open = a.lbs.map((LoadBalancer, i) => ({
        id: `c${i}`, namespace: "AWS/ApplicationELB", metric: "ActiveConnectionCount", dims: { LoadBalancer }, stat: "Sum" as const,
        scale: perMinuteScale(w.period),
      }));
      const [r, conn] = await Promise.all([
        keep(`${key}:requests`, () => readRequests(cloud, plan, w)), keep(`${key}:connections`, () => cloud.metrics(open, w)),
      ]);
      const connections = open.map((s) => shownPoints(s, conn, w));
      return [
        ...requestSeries(r.bins.all ?? [], w, 0),
        ...connections.map((points, i): MetricSeries => ({
          id: nth("conn", i), label: open.length > 1 ? `Active connections · ${open[i].dims.LoadBalancer.split("/")[1]}` : "Active connections",
          unit: "", window: w, points,
        })),
      ];
    }
    default:
      throw new HttpError(400, "unknown resource kind");
  }
}
