// Pure rules behind the Metrics page (src/lib/server/observe.ts): which CloudWatch series each chart asks for, how Sum
// buckets become per-minute values, how load balancer traffic is attributed to services, and the steps
// between releases. No AWS calls here, so every rule is unit-tested.
import { ec2Specs, ecsSpecs, elasticacheSpecs, perMinuteScale, rdsSpecs, withMaximum, type ChartMetricSpec } from "./metric-specs.ts";
import type { MetricWindow } from "./metric-window.ts";
import type { ObsChart, ObsSeries, RawService, ReleaseStep } from "./types.ts";

// ---------- caching ----------

const MIN = 60_000;

// How long an answer from CloudWatch is kept: half a bucket, from 1 to 5 minutes. A window is part of its cache key and
// ends at the last finished bucket, so this only bounds how late a number that arrived afterwards shows up.
export const metricTtlMs = (periodSec: number) => Math.min(5 * MIN, Math.max(MIN, periodSec * 500));

// Request performance from access logs scans every line of the window, billed by the GB: a window that follows the clock is
// read again no more often than every hundredth of its length (at least a minute).
export const logTtlMs = (w: MetricWindow) => Math.max(MIN, Math.round((w.end - w.start) / 100));

// Does the window end at the newest finished bucket, so it moves on with the clock? One that ended earlier can't go stale.
export const isLive = (w: MetricWindow, now = Date.now()) => now - w.end < w.period * 1000 + 2 * MIN;

// The first bucket of a window a log group can still answer for: what was written before it has expired, or the group
// didn't exist yet, so nothing there is not zero. undefined: unknown, because the group couldn't be read and the window
// is older than the shortest retention there is, a day.
export function heldFrom(w: MetricWindow, group: { createdAt?: number; retentionDays?: number } | undefined, now = Date.now()): number | undefined {
  const DAY = 86_400_000, step = w.period * 1000;
  if (!group) return w.start >= now - DAY - step ? w.start : undefined;
  const since = Math.max(group.createdAt ?? 0, group.retentionDays ? now - group.retentionDays * DAY : 0);
  return Math.max(w.start, Math.floor(since / step) * step);
}

// ---------- numbers ----------

// Three significant digits below 100 (a quiet service's 0.04 req/min must not round to 0, F09), whole numbers above.
export function sig3(v: number): number {
  if (!Number.isFinite(v) || v === 0) return Number.isFinite(v) ? 0 : v;
  return Math.abs(v) >= 100 ? Math.round(v) : Number(v.toPrecision(3));
}

// Sum of several series over the union of their timestamps (a missing point counts as 0).
export function sumSeries(list: [number, number][][]): [number, number][] {
  const m = new Map<number, number>();
  for (const s of list) for (const [t, v] of s) m.set(t, (m.get(t) ?? 0) + v);
  return [...m.entries()].sort((a, b) => a[0] - b[0]);
}

// A count CloudWatch published only for the buckets in which something happened: zero for the others, on the window's own
// buckets, up to `until` (by default the newest point). What comes after may simply not have arrived, so it stays empty.
export function zeroFill(points: [number, number][], w: MetricWindow, until = points.at(-1)?.[0]): [number, number][] {
  if (until === undefined) return [];
  const had = new Map(points);
  const out: [number, number][] = [];
  for (let t = w.start; t < w.end && t <= until; t += w.period * 1000) out.push([t, had.get(t) ?? 0]);
  return out;
}

// ---------- load balancer attribution (R22) ----------

export const tgDim = (arn: string) => arn.split(":").pop() ?? arn; // "targetgroup/<name>/<id>"
export const lbDim = (arn: string | undefined) => arn?.split(":loadbalancer/")[1]; // "app/<name>/<id>"
export const lbName = (dim: string) => dim.split("/")[1] ?? dim;

// What requests are measured for: one container and port of a service. Usually the service itself; a service whose
// containers are behind different target groups (an API and a sidecar) is several, because one of them holding requests
// open would otherwise read as the other being slow.
export interface RequestTarget {
  id: string;
  service: string; // ECS service name
  label: string;
  arns: string[]; // its target groups: more than one when two of them send to the same container and port
}

export function requestTargets(services: (Pick<RawService, "name" | "targetGroupArns" | "servedBy"> & { label: string })[]): RequestTarget[] {
  const out: (RequestTarget & { of: string })[] = [];
  for (const s of services) {
    const mine = new Map<string, { name: string; port?: number; arns: string[] }>();
    for (const arn of new Set(s.targetGroupArns)) {
      const by = s.servedBy?.[arn];
      const key = by ? `${by.container}:${by.port}` : arn;
      const t = mine.get(key) ?? { name: by?.container ?? tgDim(arn).split("/")[1] ?? arn, ...(by ? { port: by.port } : {}), arns: [] };
      t.arns.push(arn);
      mine.set(key, t);
    }
    const list = [...mine].sort(([a], [b]) => a.localeCompare(b));
    for (const [key, t] of list) {
      const ports = list.filter(([, x]) => x.name === t.name).length > 1 && t.port ? `:${t.port}` : "";
      out.push({
        id: list.length > 1 ? `${s.name}/${key}` : s.name, service: s.name, label: list.length > 1 ? `${t.name}${ports}` : s.label, arns: t.arns,
        of: s.label,
      });
    }
  }
  const taken = (label: string) => out.filter((t) => t.label === label).length > 1;
  return out.map(({ of, ...t }) => ({ ...t, label: taken(t.label) && of !== t.label ? `${of} · ${t.label}` : t.label }));
}

export interface Attributed extends RequestTarget {
  groups: { tg: string; lb?: string }[]; // TargetGroup and LoadBalancer dimensions; no lb = its lookup failed
}

// Each target group with the load balancer in front of IT (not the env's first one), and the distinct load balancers.
export function attribute(targets: RequestTarget[], tglb: Record<string, string>): { targets: Attributed[]; lbs: string[] } {
  const out = targets.map((t) => ({
    ...t,
    groups: t.arns.map((arn) => {
      const lb = Object.hasOwn(tglb, arn) ? lbDim(tglb[arn]) : undefined;
      return { tg: tgDim(arn), ...(lb ? { lb } : {}) };
    }),
  }));
  return { targets: out, lbs: [...new Set(out.flatMap((t) => t.groups.flatMap((g) => g.lb ?? [])))].sort() };
}

// ---------- the Metrics page (observability) ----------

export interface ObsSpec extends Omit<ChartMetricSpec, "unit"> {
  id: string;
  resource: string; // "service:api", "database:acme-db": whose series it is
  peakOf?: string; // this Maximum belongs to the average with that id
}

export interface ObsInput {
  window: MetricWindow;
  cluster: string;
  apps: { id: string; name: string }[];
  databases: { id: string }[];
  caches: { id: string; memberClusters?: string[] }[];
  hosts: { id: string; name?: string }[];
}

const CHARTS: Record<string, { title: string; unit: string }> = {
  cpu: { title: "CPU", unit: "%" },
  mem: { title: "Memory", unit: "%" },
  dbcpu: { title: "CPU", unit: "%" },
  dbconn: { title: "Connections", unit: "" },
  dblat: { title: "Latency", unit: "ms" },
  dbiops: { title: "IOPS", unit: "IOPS" },
  dbmem: { title: "Freeable memory", unit: "MiB" },
  dbdisk: { title: "Free storage", unit: "GiB" },
  cachecpu: { title: "CPU", unit: "%" },
  cacheengine: { title: "Engine CPU", unit: "%" },
  cachemem: { title: "Memory used", unit: "%" },
  cacheconn: { title: "Connections", unit: "" },
  cacheevict: { title: "Evictions", unit: "/min" },
  boxcpu: { title: "CPU", unit: "%" },
  boxcred: { title: "CPU credits", unit: "" },
  boxnet: { title: "Network", unit: "MB/min" },
};

// Every averaged gauge is asked for twice, average and maximum: the average of five minutes or an hour hides a CPU that
// was at 100 %. Sums are per CloudWatch bucket, so they are scaled to true per-minute values at every window.
export function readable(specs: (ChartMetricSpec & { resource: string })[], periodSec: number): ObsSpec[] {
  const out: ObsSpec[] = [];
  for (const { resource, ...one } of specs) {
    for (const { unit: _unit, ...s } of withMaximum([one])) { // a display unit, never sent to CloudWatch
      void _unit;
      const id = `m${out.length}`;
      out.push({
        ...s, id, resource, ...(s.stat === "Sum" ? { scale: (s.scale ?? 1) * perMinuteScale(periodSec) } : {}),
        ...(s.stat === "Maximum" ? { label: one.label, peakOf: `m${out.length - 1}` } : {}),
      });
    }
  }
  return out;
}

const cacheNodes = (c: { id: string; memberClusters?: string[] }) => (c.memberClusters?.length ? [...c.memberClusters].sort() : [c.id]);

export const databaseSpecs = (id: string, label?: string) => rdsSpecs(id, label).map((s) => ({ ...s, resource: `database:${id}` }));
// ElastiCache publishes per node, so a replication group is its member nodes.
export const cacheSpecs = (c: ObsInput["caches"][number], named: boolean) =>
  cacheNodes(c).flatMap((n, _, all) => elasticacheSpecs(
    n, named || all.length > 1 ? n : undefined,
  ).map((s) => ({ ...s, resource: `cache:${c.id}` })));
export const hostSpecs = (id: string, label?: string) => ec2Specs(id, label).map((s) => ({ ...s, resource: `box:${id}` }));

// Every series the page shows below its requests.
export function obsSpecs(o: ObsInput): ObsSpec[] {
  return readable([
    ...o.apps.flatMap((m) => ecsSpecs(o.cluster, m.id, m.name).map((s) => ({ ...s, resource: `service:${m.id}` }))),
    ...o.databases.flatMap((d) => databaseSpecs(d.id, o.databases.length > 1 ? d.id : undefined)),
    ...o.caches.flatMap((c) => cacheSpecs(c, o.caches.length > 1)),
    ...o.hosts.flatMap((h) => hostSpecs(h.id, o.hosts.length > 1 ? (h.name ?? h.id) : undefined)),
  ], o.window.period);
}

const slug = (s: string) => s.replace(/[^a-z0-9]/gi, "_").toLowerCase();
type Pts = [number, number][];

// One spec's points as shown: scaled, three significant digits, and zero where a count wasn't published.
export function shownPoints(s: Pick<ObsSpec, "id" | "stat" | "scale">, data: Record<string, Pts>, w: MetricWindow): Pts {
  const pts = (data[s.id] ?? []).map(([t, v]): [number, number] => [t, sig3(v * (s.scale ?? 1))]);
  return s.stat === "Sum" ? zeroFill(pts, w) : pts;
}

// What a line comes to over the whole window, for the legend: an average with its highest value, or the lowest value of
// what is only worrying when it runs out (free storage, memory, credits).
export function windowOf(stat: ObsSpec["stat"], points: Pts, peak: Pts = points): NonNullable<ObsSeries["window"]> {
  if (!points.length) return [];
  if (stat === "Minimum") return [{ label: "lowest", value: points.reduce((a, p) => Math.min(a, p[1]), Infinity) }];
  return [
    { label: "avg", value: sig3(points.reduce((a, p) => a + p[1], 0) / points.length) },
    { label: "max", value: (peak.length ? peak : points).reduce((a, p) => Math.max(a, p[1]), -Infinity) },
  ];
}

// One chart from the specs that belong to it.
export function obsChart(id: string, specs: ObsSpec[], data: Record<string, Pts>, w: MetricWindow): ObsChart {
  const peaks = new Map(specs.flatMap((s) => (s.peakOf ? [[s.peakOf, s] as const] : [])));
  const meta = CHARTS[id] ?? { title: id, unit: "" };
  return {
    id, title: meta.title, unit: meta.unit, stepSec: w.period,
    series: specs.filter((s) => s.chart === id && !s.peakOf).map((s): ObsSeries => {
      const points = shownPoints(s, data, w);
      const max = peaks.get(s.id);
      const peak = max ? shownPoints(max, data, w) : undefined;
      return {
        id: slug(`${id}-${s.label}`), label: s.label, resource: s.resource, points, ...(peak ? { peak } : {}), window: windowOf(s.stat, points, peak),
      };
    }),
  };
}

export function obsSections(o: ObsInput, specs: ObsSpec[], data: Record<string, Pts>): { title: string; charts: ObsChart[] }[] {
  const c = (...ids: string[]) => ids.map((id) => obsChart(id, specs, data, o.window));
  const sections: { title: string; charts: ObsChart[] }[] = [];
  if (o.apps.length) sections.push({ title: "Services", charts: c("cpu", "mem") });
  if (o.databases.length) sections.push({
    title: o.databases.length > 1 ? "Databases" : "Database", charts: c("dbcpu", "dbconn", "dblat", "dbiops", "dbmem", "dbdisk"),
  });
  if (o.caches.length) sections.push({ title: "Cache", charts: c("cachecpu", "cacheengine", "cachemem", "cacheconn", "cacheevict") });
  if (o.hosts.length) sections.push({ title: o.hosts.length > 1 ? "EC2 hosts" : "EC2 host", charts: c("boxcpu", "boxcred", "boxnet") });
  return sections;
}

// The sections of one resource; a section with nothing of it goes.
export const focusSections = (sections: { title: string; charts: ObsChart[] }[], resource: string) =>
  sections.map((s) => ({
    ...s, charts: s.charts.map((c) => ({ ...c, series: c.series.filter((x) => x.resource === resource) })).filter((c) => c.series.length),
  }))
    .filter((s) => s.charts.length);

// ---------- releases (F07, F08) ----------

// Two stages are in sync only when they run the same commit, or a comparison found nothing either way.
export const inSync = (s: Pick<ReleaseStep, "aheadBy" | "behindBy">, sameSha = false) => sameSha || (s.aheadBy === 0 && s.behindBy === 0);

export function releaseStep(
  from: string,
  to: string,
  cmp: { aheadBy: number; behindBy: number; commits: { sha: string; title: string; author: string; date: string }[] } | null | undefined,
  mig: { changed: boolean | "unknown"; why?: string },
): ReleaseStep {
  const step: ReleaseStep = { from, to, commits: [], migrations: mig.changed, ...(mig.why ? { migrationsWhy: mig.why } : {}) };
  if (cmp) {
    step.aheadBy = cmp.aheadBy;
    step.behindBy = cmp.behindBy; // a hotfix on `to` that `from` lacks: not "in sync" (F08)
    step.commits = cmp.commits.slice(-50).reverse(); // newest first
  }
  return step;
}
