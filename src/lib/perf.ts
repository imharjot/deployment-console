// Request performance (rate, errors, latency) from either source, as one shape.
//  - behind a load balancer: CloudWatch. Requests, target 4xx and 5xx and latency per target group; the errors the load
//    balancer answers itself (a crashed target is a 502 no target ever counts) only for the load balancer as a whole.
//  - behind Caddy (no load balancer): its JSON access logs via Logs Insights (duration, status, request.host).
// Every number describes the whole window: totals are added up from the buckets, percentiles are asked for once more with
// the window as the bucket, because percentiles of buckets can't be combined.
import { bucketText } from "./metric-specs.ts";
import type { MetricWindow } from "./metric-window.ts";
import { sig3, sumSeries, zeroFill, type Attributed } from "./observe-rules.ts";
import type { ElbError, LatencyKey, ObsChart, ObsSeries, PerfRow, Performance } from "./types.ts";

export type Pts = [number, number][];
export const LATENCIES: readonly LatencyKey[] = ["avg", "p50", "p90", "p95", "p99"];

// What each error of the load balancer means for the service behind it, as the chart's legend names it.
const ELB_ERROR: Record<ElbError, string> = {
  "500": "500 · load balancer error",
  "502": "502 · service closed the connection or crashed",
  "503": "503 · no healthy target",
  "504": "504 · service timed out",
  other: "Other 5xx from the load balancer",
};
const CODES = Object.keys(ELB_ERROR) as ElbError[];

export interface Bin extends Partial<Record<LatencyKey, number>> { // latency in ms
  t: number;
  n: number; // requests that reached a target
  e5: number; // 5xx answers of targets
  e4?: number; // 4xx answers of targets; absent = not measured
  elb?: Partial<Record<ElbError, number>>; // 5xx answers of the load balancer itself; whole load balancer only
  elb4?: number;
}

export const binLabel = (periodSec: number) => (periodSec >= 3600 ? "1h" : periodSec >= 300 ? "5m" : "1m");

const ms = (v?: number) => (v === undefined || !Number.isFinite(v) ? undefined : Math.round(v * 1000 * 10) / 10); // seconds → ms

// ---------- access logs ----------

// Insights row timestamps look like "2026-09-25 18:35:00.000" (UTC).
const insightsTime = (s: string) => Date.parse(`${s.trim().replace(" ", "T")}Z`);
const num = (v: string | undefined) => (v === undefined || v === "" ? undefined : Number(v));

// The bucket of the oldest row; the window's start without rows.
export const firstBucket = (rows: Record<string, string>[], w: MetricWindow) =>
  (rows.length ? rows.reduce((a, r) => Math.min(a, insightsTime(r[`bin(${binLabel(w.period)})`])), Infinity) : w.start);

// Hosts no service is known for are lines of their own, the busiest of them: a scanner can send any number of names.
const HOSTS_SHOWN = 8;

// Rows from: stats count(*) as n, avg(duration) as avg, pct(duration, 50) as p50, … by bin(X)[, request.host]
// plus a separate "status >= 500 | stats count(*) as e by bin(X)[, request.host]". Durations are seconds. They become the
// series a load balancer has: a service with several hosts is one line, like one with several target groups, and a bucket
// without a line had no request. The query is over, so that holds to the end of the window. No rows at all: {}.
export function fromAccessLogs(
  byHost: Record<string, string>[],
  all: Record<string, string>[],
  errs: Record<string, string>[],
  hostToService: Record<string, string>,
  w: MetricWindow,
): Record<string, Bin[]> {
  if (!all.length) return {};
  const bin = `bin(${binLabel(w.period)})`;
  const seriesOf = (rows: Record<string, string>[], errors: Record<string, string>[]): AlbSeries => {
    const pts = (list: Record<string, string>[], k: string) => list.flatMap((r): Pts => {
      const v = num(r[k]);
      return v === undefined ? [] : [[insightsTime(r[bin]), v]];
    });
    return { req: pts(rows, "n"), e5: sumSeries([pts(errors, "e")]), ...Object.fromEntries(LATENCIES.map((k) => [k, pts(rows, k)])) };
  };
  const binsFrom = (parts: AlbSeries[]) => binsOf(merge(parts), w, w.end - w.period * 1000);
  const byHostName = (rows: Record<string, string>[]) => {
    const m = new Map<string, Record<string, string>[]>();
    for (const r of rows) {
      const host = r["request.host"] ?? "other";
      (m.get(host) ?? m.set(host, []).get(host)!).push(r);
    }
    return m;
  };
  const errsOf = byHostName(errs), serviceOf = new Map(Object.entries(hostToService));
  const busiest = [...byHostName(byHost)].map(([host, rows]) => ({ host, series: seriesOf(rows, errsOf.get(host) ?? []) }))
    .map((h) => ({ ...h, n: h.series.req!.reduce((a, p) => a + p[1], 0) })).sort((a, b) => b.n - a.n);
  const services = new Map<string, AlbSeries[]>();
  let unmapped = 0;
  for (const { host, series } of busiest) {
    const id = serviceOf.get(host) ?? (unmapped++ < HOSTS_SHOWN ? host : "Other hosts");
    (services.get(id) ?? services.set(id, []).get(id)!).push(series);
  }
  return Object.fromEntries([...[...services].map(([id, parts]) => [id, binsFrom(parts)] as const), ["all", binsFrom([seriesOf(all, errs)])]]);
}

// ---------- load balancers ----------

type AlbKey = LatencyKey | "req" | "e5" | "e4" | "elb5" | "elb4" | "500" | "502" | "503" | "504";
type AlbSeries = Partial<Record<AlbKey, Pts>>; // latency in seconds, as both sources report it
export interface AlbSpec {
  id: string;
  scope: string; // "lb:<LoadBalancer dimension>" or "tg:<TargetGroup dimension>"
  k: AlbKey;
  namespace: string;
  metric: string;
  dims: Record<string, string>;
  stat: "Sum" | "Average" | "p50" | "p90" | "p95" | "p99";
}
export interface AlbPlan {
  specs: AlbSpec[];
  latency: AlbSpec[]; // the ones to ask for again with the whole window as the bucket
  targets: Attributed[];
  lbs: string[];
}

// Every series the requests of some targets need. Each target group on its OWN load balancer; one whose load balancer
// couldn't be found has only requests per target. `whole` = also the load balancers as a whole.
export function albPlan(targets: Attributed[], lbs: string[], whole = true): AlbPlan {
  const specs: AlbSpec[] = [];
  const add = (scope: string, k: AlbKey, metric: string, dims: Record<string, string>, stat: AlbSpec["stat"] = "Sum") =>
    specs.push({ id: `q${specs.length}`, scope, k, namespace: "AWS/ApplicationELB", metric, dims, stat });
  const requests = (scope: string, dims: Record<string, string>) => {
    add(scope, "req", "RequestCount", dims);
    add(scope, "e5", "HTTPCode_Target_5XX_Count", dims);
    add(scope, "e4", "HTTPCode_Target_4XX_Count", dims);
    for (const k of LATENCIES) add(scope, k, "TargetResponseTime", dims, k === "avg" ? "Average" : k);
  };
  for (const LoadBalancer of whole ? lbs : []) {
    requests(`lb:${LoadBalancer}`, { LoadBalancer });
    for (const c of ["500", "502", "503", "504"] as const) add(`lb:${LoadBalancer}`, c, `HTTPCode_ELB_${c}_Count`, { LoadBalancer });
    add(`lb:${LoadBalancer}`, "elb5", "HTTPCode_ELB_5XX_Count", { LoadBalancer });
    add(`lb:${LoadBalancer}`, "elb4", "HTTPCode_ELB_4XX_Count", { LoadBalancer });
  }
  for (const g of targets.flatMap((t) => t.groups)) {
    if (g.lb) requests(`tg:${g.tg}`, { LoadBalancer: g.lb, TargetGroup: g.tg });
    else add(`tg:${g.tg}`, "req", "RequestCountPerTarget", { TargetGroup: g.tg });
  }
  return { specs, latency: specs.filter((s) => (LATENCIES as readonly string[]).includes(s.k)), targets, lbs };
}

// Several target groups, load balancers or hosts as one: counts add up, the average is weighted by requests, and a percentile,
// which can't be combined, is the slowest one's.
function merge(list: AlbSeries[]): AlbSeries {
  if (list.length === 1) return list[0];
  const out: AlbSeries = {};
  const keys = new Set(list.flatMap((s) => Object.keys(s) as AlbKey[]));
  for (const k of keys) {
    const parts = list.map((s) => s[k] ?? []);
    if (k === "avg") continue;
    if (!(LATENCIES as readonly string[]).includes(k)) out[k] = sumSeries(parts);
    else {
      const m = new Map<number, number>();
      for (const [t, v] of parts.flat()) m.set(t, Math.max(m.get(t) ?? -Infinity, v));
      out[k] = [...m].sort((a, b) => a[0] - b[0]);
    }
  }
  const sum = new Map<number, number>(), weight = new Map<number, number>();
  for (const s of list) {
    const n = new Map(s.req);
    for (const [t, v] of s.avg ?? []) {
      sum.set(t, (sum.get(t) ?? 0) + v * (n.get(t) ?? 0));
      weight.set(t, (weight.get(t) ?? 0) + (n.get(t) ?? 0));
    }
  }
  out.avg = [...sum].filter(([t]) => weight.get(t)! > 0).map(([t, v]): [number, number] => [t, v / weight.get(t)!]).sort((a, b) => a[0] - b[0]);
  return out;
}

// Both sources leave out buckets in which nothing happened: they are zero, up to `until`, the newest bucket that is known
// to be complete.
function binsOf(s: AlbSeries, w: MetricWindow, until: number | undefined): Bin[] {
  if (until === undefined) return [];
  const at = (k: AlbKey) => new Map(s[k] ?? []);
  const m = Object.fromEntries((Object.keys(s) as AlbKey[]).map((k) => [k, at(k)])) as Partial<Record<AlbKey, Map<number, number>>>;
  return zeroFill([], w, until).map(([t]) => {
    const v = (k: AlbKey) => m[k]?.get(t) ?? 0;
    const b: Bin = { t, n: v("req"), e5: v("e5"), ...(m.e4 ? { e4: v("e4") } : {}) };
    for (const k of LATENCIES) {
      const x = ms(m[k]?.get(t));
      if (x !== undefined) b[k] = x;
    }
    if (m.elb5) {
      const known = { "500": v("500"), "502": v("502"), "503": v("503"), "504": v("504") };
      b.elb = { ...known, other: Math.max(0, v("elb5") - known["500"] - known["502"] - known["503"] - known["504"]) };
      b.elb4 = v("elb4");
    }
    return b;
  });
}

export interface Requests {
  bins: Record<string, Bin[]>; // "all" (when the plan had the load balancers) and each target's id
  latency: Record<string, Partial<Record<LatencyKey, number>>>; // over the whole window, ms
}

// A bucket CloudWatch says nothing of this long after it ended had no requests; a newer one may just not have arrived.
const LATE_MS = 5 * 60_000;

// CloudWatch's answer → buckets per target. `window` data is the same latency series with one bucket for the window. A
// load balancer without a single number in the window has no buckets: that is no data, not zero.
export function albRequests(
  p: AlbPlan, w: MetricWindow, data: Record<string, Pts>, windowData: Record<string, Pts> = {}, now = Date.now(),
): Requests {
  const step = w.period * 1000;
  const due = Math.floor(Math.min(w.end, now - LATE_MS) / step) * step - step; // the newest bucket that old
  const byScope = (d: Record<string, Pts>, specs: AlbSpec[]) => {
    const out = new Map<string, AlbSeries>();
    for (const s of specs) (out.get(s.scope) ?? out.set(s.scope, {}).get(s.scope)!)[s.k] = d[s.id] ?? [];
    return out;
  };
  const series = byScope(data, p.specs), whole = byScope(windowData, p.latency);
  const newest = new Map<string, number>(); // per load balancer
  for (const s of p.specs) for (const [t] of data[s.id] ?? []) {
    const lb = s.dims.LoadBalancer ?? s.scope;
    newest.set(lb, Math.max(newest.get(lb) ?? 0, t));
  }
  const requests: Requests = { bins: {}, latency: {} };
  const put = (id: string, scopes: string[], until: number | undefined) => {
    const parts = scopes.map((s) => series.get(s)).filter((s) => s !== undefined);
    if (!parts.length) return;
    requests.bins[id] = binsOf(merge(parts), w, until);
    // For the weights of a merged average the window's requests are one bucket too.
    const one = scopes.map((s): AlbSeries => ({ ...whole.get(s), req: [[w.start, (series.get(s)?.req ?? []).reduce((a, b) => a + b[1], 0)]] }));
    const at0 = one.map((s) => Object.fromEntries(Object.entries(s).map(([k, pts]) => [
      k, pts.slice(0, 1).map(([, v]) => [w.start, v]),
    ])) as AlbSeries);
    const m = merge(at0);
    requests.latency[id] = Object.fromEntries(LATENCIES.flatMap((k) => { const v = ms(m[k]?.[0]?.[1]); return v === undefined ? [] : [[k, v]]; }));
  };
  const latest = (lbs: string[]) => { const t = lbs.flatMap((l) => newest.get(l) ?? []); return t.length ? Math.max(due, ...t) : undefined; };
  put("all", p.lbs.map((l) => `lb:${l}`), latest(p.lbs));
  for (const t of p.targets) put(t.id, t.groups.map((g) => `tg:${g.tg}`), latest(t.groups.map((g) => g.lb ?? `tg:${g.tg}`)));
  return requests;
}

// ---------- numbers ----------

const r1 = (v: number) => Math.round(v * 10) / 10;
const total = (bins: Bin[], f: (b: Bin) => number | undefined) => bins.reduce((a, b) => a + (f(b) ?? 0), 0);
export const elbErrors = (b: Bin) => CODES.reduce((a, c) => a + (b.elb?.[c] ?? 0), 0);

// Errors as a share of everything clients sent. RequestCount already has the requests that ended in a 502 or 504 (a
// target was chosen), not those it refused itself (503 because no target was healthy, 4xx), so only these are added. A bucket with
// errors but no request count (the series are published separately) counts them as its requests. At most 100 %, and three
// digits however small: 22 errors in 800,000 requests are not 0 %.
export function errPct(errors: number, n: number, refused = 0): number | null {
  const all = Math.max(n, errors - refused) + refused;
  return all > 0 ? Math.min(100, sig3((errors / all) * 100)) : null;
}

// One target's (or everything's) numbers over the window. Without window percentiles (access logs) the worst bucket's.
export function rowOf(
  o: { id: string; label: string; resource?: string }, bins: Bin[], periodSec: number, latency?: Partial<Record<LatencyKey, number>>,
): PerfRow {
  const n = total(bins, (b) => b.n);
  const elb = bins.some((b) => b.elb) ? total(bins, elbErrors) : undefined;
  const e5 = total(bins, (b) => b.e5) + (elb ?? 0);
  const elb4 = total(bins, (b) => b.elb4), e4 = total(bins, (b) => b.e4) + elb4;
  const worst = (k: LatencyKey) => {
    const v = bins.flatMap((b) => b[k] ?? []);
    if (!v.length) return null;
    return k === "avg" ? (n ? r1(total(bins, (b) => (b.avg ?? 0) * b.n) / n) : null) : v.reduce((a, b) => Math.max(a, b));
  };
  const lat = Object.fromEntries(LATENCIES.map((k) => [k, latency ? (latency[k] ?? null) : worst(k)])) as Record<LatencyKey, number | null>;
  return {
    ...o, ...lat,
    requests: Math.round(n), rps: bins.length ? sig3(n / (bins.length * periodSec)) : null, peakRps: bins.length ? sig3(bins.reduce(
      (a, b) => Math.max(a, b.n), 0,
    ) / periodSec) : null,
    errors5xx: Math.round(e5), ...(elb === undefined ? {} : { elb5xx: Math.round(elb) }), errPct: errPct(e5, n, total(bins, (b) => b.elb?.["503"])),
    // The ones the load balancer answered itself aren't in its request count either.
    ...(bins.some((b) => b.e4 !== undefined) ? { errors4xx: Math.round(e4), err4xxPct: errPct(e4, n, elb4) } : {}),
  };
}

// The rows of one service that has several targets, as one: like merge() above.
function combine(o: { id: string; label: string; resource?: string }, rows: PerfRow[], requests: ObsSeries[]): PerfRow {
  if (rows.length === 1) return { ...rows[0], ...o };
  const sum = (f: (r: PerfRow) => number | null | undefined) => rows.reduce((a, r) => a + (f(r) ?? 0), 0);
  const n = sum((r) => r.requests), e5 = sum((r) => r.errors5xx), e4 = sum((r) => r.errors4xx);
  const worst = (k: LatencyKey) => rows.reduce<number | null>((a, r) => (r[k] === null ? a : Math.max(a ?? 0, r[k])), null);
  return {
    ...o, requests: n, rps: sig3(sum((r) => r.rps)), peakRps: sumSeries(requests.map((s) => s.points)).reduce((a, p) => Math.max(a, p[1]), 0),
    errors5xx: e5, errPct: errPct(e5, n), ...(rows.some((r) => r.errors4xx !== undefined) ? { errors4xx: e4, err4xxPct: errPct(e4, n) } : {}),
    avg: n ? r1(sum((r) => (r.avg ?? 0) * r.requests) / n) : null, p50: worst("p50"), p90: worst("p90"), p95: worst("p95"), p99: worst("p99"),
  };
}

// ---------- the page's shape ----------

const NO_ROW: PerfRow = {
  id: "all", label: "All requests", requests: 0, rps: null, peakRps: null, errors5xx: 0, errPct: null, avg: null, p50: null, p90: null, p95: null,
  p99: null,
};

export function toPerformance(o: {
  env: string;
  window: MetricWindow;
  source: Performance["source"];
  targets: { id: string; label: string; resource?: string; hue?: number }[]; // hue: its colour elsewhere on the page
  requests: Requests;
  note?: string;
}): Performance {
  const { bins, latency } = o.requests;
  const { period } = o.window;
  const wholeWindow = o.source === "alb";
  const per = `/${bucketText(period)}`;
  const all = bins.all ?? [];
  const targets = o.targets.filter((t) => bins[t.id]?.length);
  const row = (t: { id: string; label: string; resource?: string }) => rowOf(
    t, bins[t.id] ?? [], period, wholeWindow ? (latency[t.id] ?? {}) : undefined,
  );
  const rows = targets.map(row);
  const everything = all.length ? row({ id: "all", label: "All requests" }) : NO_ROW;
  // `hue` keeps a target's colour the same in every chart, whatever else a chart leaves out.
  const hues = targets.map((t, i) => t.hue ?? i);
  const each = (f: (bins: Bin[], r: PerfRow) => Pick<ObsSeries, "points" | "window">): ObsSeries[] =>
    targets.map((t, i) => ({ id: t.id, label: t.label, ...(t.resource ? { resource: t.resource } : {}), hue: hues[i], ...f(bins[t.id], rows[i]) }));
  const rate = (list: Bin[], r: PerfRow) => ({
    points: list.map((b): [number, number] => [b.t, sig3(b.n / period)]),
    window: [{ label: "avg", value: r.rps ?? 0 }, { label: "max", value: r.peakRps ?? 0 }],
  });
  const count = (list: Bin[], f: (b: Bin) => number | undefined) => {
    const points = list.map((b): [number, number] => [b.t, Math.round(f(b) ?? 0)]);
    return { points, window: [{ label: "total", value: points.reduce((a, p) => a + p[1], 0), count: true }] };
  };
  const some = (s: ObsSeries) => s.points.some((p) => p[1] > 0);
  const elb = (
    f: (b: Bin) => number | undefined, id: string, label: string, i: number,
  ): ObsSeries => ({ id, label, hue: Math.max(-1, ...hues) + 1 + i, ...count(all, f) });
  const measuresElb = all.some((b) => b.elb), measures4xx = all.some((b) => b.e4 !== undefined);
  const chart = (
    id: string, title: string, unit: string, series: ObsSeries[], note?: string,
  ): ObsChart => ({ id, title, unit, stepSec: period, series, ...(note ? { note } : {}) });
  return {
    env: o.env, window: o.window, source: o.source, ...(o.note ? { note: o.note } : {}),
    latencyOf: wholeWindow ? "window" : "worst-bucket",
    total: everything, targets: rows,
    requests: chart("requests", "Requests", "rps", [
      ...each(rate),
      ...(all.length && targets.length !== 1 ? [{ id: "total", label: "Total", ...rate(all, everything) }] : []),
    ]),
    latency: Object.fromEntries(LATENCIES.map((k) => [k, chart(`latency-${k}`, "Latency", "ms",
      each((list, r) => ({
        points: list.flatMap((b): Pts => (b[k] === undefined ? [] : [[b.t, b[k]]])), window: r[k] === null ? [] : [{ label: k, value: r[k] }],
      })))])) as Performance["latency"],
    errors: chart("errors", "5xx errors", per, [
      ...each((list) => count(list, (b) => b.e5)),
      ...(measuresElb ? CODES.map((c, i) => elb((b) => b.elb?.[c], `elb-${c}`, ELB_ERROR[c], i)) : []),
    ].filter(some), "No 5xx errors in this window"),
    ...(measures4xx ? { clientErrors: chart("client-errors", "4xx responses", per, [
      ...each((list) => count(list, (b) => b.e4)),
      ...(measuresElb ? [elb((b) => b.elb4, "elb-4xx", "Load balancer · malformed or abandoned requests", 0)] : []),
    ].filter(some), "No 4xx responses in this window") } : {}),
  };
}

// The same section for one resource: its own targets only. The load balancer's own errors can't be told apart by service,
// so they are left out, not shared out. undefined when none of the requests are the resource's.
export function focusPerformance(p: Performance, resource: string): Performance | undefined {
  const rows = p.targets.filter((t) => t.resource === resource);
  if (!rows.length) return undefined;
  const only = (c: ObsChart): ObsChart => ({ ...c, series: c.series.filter((s) => s.resource === resource) });
  const requests = only(p.requests);
  return {
    ...p, targets: rows, requests, errors: only(p.errors), total: combine({ id: "all", label: "All requests", resource }, rows, requests.series),
    latency: Object.fromEntries(Object.entries(p.latency).map(([k, c]) => [k, only(c)])) as Performance["latency"],
    ...(p.clientErrors ? { clientErrors: only(p.clientErrors) } : {}),
  };
}
