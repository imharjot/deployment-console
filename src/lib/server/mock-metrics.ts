// CloudWatch metrics of the simulated account. Every minute has one value that follows from the metric's name and the
// clock; a bucket adds its minutes up (Sum), averages them, or takes their highest or lowest, so the same hour reads the
// same at any bucket size. Error counts exist only for the minutes that had errors, and the last two minutes aren't
// published yet, as on AWS.
import type { MetricWindow } from "../metric-window.ts";
import { h32, strHash } from "./mock-logs.ts";
import type { MetricSpec } from "./sources.ts";

const MIN = 60_000;
const PUBLISH_MS = 50_000; // a minute's numbers arrive this long after it ends

const rnd = (s: string) => h32(strHash(s));
type PerMinute = (minute: number) => number; // minutes since the epoch

// A slow and a quick wave plus noise around 1.
function curve(name: string): PerMinute {
  const seed = strHash(name), phase = rnd(name) * 6;
  return (m) => Math.max(0, 1 + Math.sin(m / 17 + phase) * 0.25 + Math.sin(m / 3) * 0.08 + (h32(seed ^ m) - 0.5) * 0.2);
}

// `n` things in one minute of every `every` minutes (which one, and how many, by hash).
function nowAndThen(name: string, every: number, n: number): PerMinute {
  const seed = strHash(name);
  return (m) => {
    const block = Math.floor(m / every);
    return m - block * every === Math.floor(h32(seed ^ block) * every) ? 1 + Math.floor(h32(seed ^ (block * 3 + 1)) * n) : 0;
  };
}
// A burst of `length` minutes in every `every`, `n` things a minute or so.
function burst(name: string, every: number, length: number, n: number): PerMinute {
  const seed = strHash(name);
  return (m) => {
    const block = Math.floor(m / every);
    const at = m - block * every - Math.floor(h32(seed ^ block) * (every - length));
    return at >= 0 && at < length ? Math.max(1, Math.round(n * (0.6 + h32(seed ^ m) * 0.8))) : 0;
  };
}
const scaled = (f: PerMinute, by: number): PerMinute => (m) => Math.round(f(m) * by);
const plus = (...f: PerMinute[]): PerMinute => (m) => f.reduce((a, x) => a + x(m), 0);

// The production load balancer: one traffic curve, each target group a fixed share of it, so the parts sum to the whole.
const share = (tg: string) => 0.12 + rnd(tg) * 0.26;
const traffic = curve("alb-requests");
const requests = (tgs: string[]): PerMinute => {
  const all = tgs.reduce((a, tg) => a + share(tg), 0);
  return (m) => 1800 * all * traffic(m);
};
const targetErrors = (tgs: string[]) => plus(...tgs.map((tg) => plus(nowAndThen(`5xx/${tg}`, 45, 3), burst(`5xx/${tg}`, 720, 6, 8))));
// What the load balancer answers itself: single 502s, a burst of them twice a day (a task crashing), 503s once a day
// (a deployment with no healthy target for a few minutes) and a rare timeout. 500 never happens, so it has no data.
const ELB_ERRORS: Record<string, PerMinute> = {
  "500": () => 0,
  "502": plus(nowAndThen("elb502", 30, 2), burst("elb502", 720, 4, 9)), "503": burst("elb503", 1440, 5, 18), "504": nowAndThen("elb504", 360, 2)
};

const PER_MINUTE: Record<string, number> = { NetworkIn: 38e6, NetworkOut: 52e6, ActiveConnectionCount: 1400, Evictions: 8 };
const GAUGE: Record<string, number> = {
  FreeStorageSpace: 12e9, DatabaseConnections: 18, CPUCreditBalance: 180, ReadLatency: 0.0012, WriteLatency: 0.0021, ReadIOPS: 45, WriteIOPS: 30,
  FreeableMemory: 9.5e9, HealthyHostCount: 1, UnHealthyHostCount: 0,
};
const PERCENTILE: Record<string, number> = { p50: 0.62, p90: 1.9, p95: 2.6, p99: 4.2 };

function count(s: MetricSpec, tgs: string[]): PerMinute | undefined {
  const mine = s.dims.TargetGroup ? [s.dims.TargetGroup] : tgs;
  if (s.metric === "RequestCount" || s.metric === "RequestCountPerTarget") return requests(mine);
  if (s.metric === "HTTPCode_Target_5XX_Count") return targetErrors(mine);
  if (s.metric === "HTTPCode_Target_4XX_Count") return scaled(requests(mine), 0.02);
  if (s.metric === "HTTPCode_ELB_4XX_Count") return scaled(requests(tgs), 0.003);
  if (s.metric === "HTTPCode_ELB_5XX_Count") return plus(...Object.values(ELB_ERRORS));
  const code = /^HTTPCode_ELB_(\d{3})_Count$/.exec(s.metric)?.[1];
  if (code) return Object.hasOwn(ELB_ERRORS, code) ? ELB_ERRORS[code] : () => 0;
  if (s.stat !== "Sum" && !Object.hasOwn(PER_MINUTE, s.metric)) return undefined;
  const wave = curve(`${s.metric}:${Object.values(s.dims).join("/")}`);
  const base = Object.hasOwn(PER_MINUTE, s.metric) ? PER_MINUTE[s.metric] : 10;
  return (m) => base * wave(m);
}

// A gauge's average and highest sample within a minute. CPU touches 85 to 100 % for a minute every few hours, which an
// average over a longer bucket doesn't show.
function gauge(s: MetricSpec): { avg: PerMinute; max: PerMinute } {
  const key = `${s.metric}:${Object.values(s.dims).join("/")}`;
  const between = (low: number, width: number) => low + rnd(key) * width;
  const usual = () => (s.metric === "TargetResponseTime" ? between(0.045, 0.05) : s.metric.startsWith("Memory") ? between(35, 30) : between(6, 22));
  const base = Object.hasOwn(GAUGE, s.metric) ? GAUGE[s.metric] : usual();
  const wave = curve(key);
  const avg: PerMinute = (m) => base * wave(m);
  if (!/CPUUtilization$/.test(s.metric)) return { avg, max: (m) => avg(m) * (s.metric.startsWith("Memory") ? 1.05 : 1.4) };
  const spike = nowAndThen(`spike/${key}`, 200, 16);
  return { avg, max: (m) => (spike(m) ? 84 + spike(m) : Math.min(100, avg(m) * 1.5)) };
}

export function simMetrics(specs: MetricSpec[], w: MetricWindow, tgs: string[], now = Date.now()): Record<string, [number, number][]> {
  const perBucket = w.period / 60;
  const published = Math.floor((now - PUBLISH_MS) / MIN); // the first minute without data
  const out: Record<string, [number, number][]> = {};
  for (const s of specs) {
    const n = count(s, tgs);
    const g = n ? undefined : gauge(s);
    const f = n ?? (s.stat === "Maximum" ? g!.max : g!.avg);
    const pts: [number, number][] = [];
    for (let t = w.start; t < w.end; t += w.period * 1000) {
      const first = t / MIN, last = Math.min(first + perBucket, published);
      if (last <= first) break;
      let sum = 0, max = -Infinity, min = Infinity;
      for (let m = first; m < last; m++) {
        const v = f(m);
        sum += v;
        if (v > max) max = v;
        if (v < min) min = v;
      }
      if (n && !sum) continue; // nothing happened: CloudWatch has no datapoint
      const avg = (sum / (last - first)) * (Object.hasOwn(PERCENTILE, s.stat) ? PERCENTILE[s.stat] : 1);
      pts.push([t, s.stat === "Sum" ? sum : s.stat === "Maximum" ? max : s.stat === "Minimum" ? min : avg]);
    }
    out[s.id] = pts;
  }
  return out;
}
