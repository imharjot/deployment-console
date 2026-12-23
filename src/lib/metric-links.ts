// Links between the pages that show the same moment: a resource's metrics and the logs of the window a chart shows.
import type { MetricWindow } from "./metric-window.ts";
import { rangeToParams, type TimeRange } from "./timerange.ts";

// The Metrics page of an environment, narrowed to one resource ("service:api") when a key is given.
export function metricsHref(env: string, key?: string, range?: TimeRange): string {
  const p = new URLSearchParams({ env, ...(key ? { r: key } : {}) });
  if (range) rangeToParams(p, range);
  return `/metrics?${p}`;
}

// The logs of exactly the window a chart shows, of one service or of the environment.
export function logsHref(env: string, w: Pick<MetricWindow, "start" | "end">, service?: string): string {
  const p = new URLSearchParams({ env, ...(service ? { service } : {}) });
  rangeToParams(p, { kind: "between", from: w.start, to: w.end });
  return `/logs?${p}`;
}

// The parameters every metrics route takes for a range.
export function rangeQuery(range: TimeRange): string {
  const p = new URLSearchParams();
  rangeToParams(p, range);
  return p.toString();
}
