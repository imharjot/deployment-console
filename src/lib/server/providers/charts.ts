// The recent CloudWatch series a resource's panel draws: the last six hours, five minutes a point, from the same metric
// specs as the Metrics page. A failed read leaves the panel without charts, never fails it.
import "server-only";
import { metricQueries, metricSeries } from "../../inventory/ecs-map.ts";
import type { ResourceDetail } from "../../inventory/types.ts";
import { perMinuteScale, type ChartMetricSpec } from "../../metric-specs.ts";
import { lastMinutes, type MetricWindow } from "../../metric-window.ts";
import type { Cloud } from "../sources.ts";
import { softly } from "./serverless-util.ts";
import type { ProviderContext } from "./types.ts";

const MINUTES = 360;

function everyBucket(points: [number, number][], w: MetricWindow): [number, number][] {
  const had = new Map(points);
  const out: [number, number][] = [];
  for (let t = w.start; t < w.end; t += w.period * 1000) out.push([t, had.get(t) ?? 0]);
  return out;
}

export async function charts(ctx: ProviderContext, cloud: Cloud, specs: ChartMetricSpec[], label: string): Promise<ResourceDetail["metrics"]> {
  const window = lastMinutes(MINUTES);
  const data = await softly(ctx, label)(() => cloud.metrics(metricQueries(specs), window));
  if (!data) return undefined;
  // A count in "/min" is summed over the period and published only for periods that had some: scaled to a minute, and
  // zero where nothing was published, so three errors hours ago don't read as the current value.
  const rate = (s: ChartMetricSpec) => s.stat === "Sum" && s.unit === "/min";
  const filled = Object.fromEntries(specs.map((s, i) => [`m${i}`, rate(s) ? everyBucket(data[`m${i}`] ?? [], window) : data[`m${i}`] ?? []]));
  return metricSeries(specs.map((s) => (rate(s) ? { ...s, scale: (s.scale ?? 1) * perMinuteScale(window.period) } : s)), filled);
}
