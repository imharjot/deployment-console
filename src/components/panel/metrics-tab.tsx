"use client";
// The Metrics tab of a resource panel: every series CloudWatch has for it, over the range in the address (the same one the
// Metrics page and the logs read).
import { ArrowRight, TerminalSquare } from "lucide-react";
import Link from "next/link";
import useSWR from "swr";
import { trackedJson } from "@/lib/client/env";
import { logsHref, metricsHref, rangeQuery } from "@/lib/metric-links";
import { last } from "@/lib/timerange";
import type { MetricSeries, ResourceView } from "@/lib/types";
import { MetricChart } from "../charts";
import { Loaded } from "../loaded";
import { TimeRangePicker, useTimeRange } from "../time-range";
import { Empty, Skeleton } from "../ui";

const HOUR = last(60);
const LINK =
  "press inline-flex h-9 items-center gap-1.5 rounded-lg px-2 text-[13px] font-medium text-accent hover:bg-accent-soft pointer-coarse:h-10";
// Left to the Metrics page, which switches between them in one chart.
const EXTRA = /^(avg|p90|p95)(\.\d+)?$/;
// A load balancer's errors by code only when there were some; their total is always there.
const CODE = /^e50\d$/;

export function MetricsTab({ r }: { r: ResourceView }) {
  const [range, setRange, problem] = useTimeRange(HOUR);
  const url = `/api/metrics?env=${encodeURIComponent(r.env)}&key=${encodeURIComponent(r.key)}&${rangeQuery(range)}`;
  // Another range is another key, so its charts never show under this one's name while they load.
  const swr = useSWR<MetricSeries[]>(url, trackedJson, { refreshInterval: range.kind === "last" ? 60_000 : 0 });
  const window = swr.data?.[0]?.window;
  const zoom = (from: number, to: number) => setRange({ kind: "between", from, to }, { push: true });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <TimeRangePicker value={range} onChange={setRange} problem={problem} />
        {window && r.kind === "service" && r.tabs.includes("logs") && (
          <Link href={logsHref(r.env, window, r.id)} className={LINK}><TerminalSquare className="size-3.5" /> Logs for this window</Link>
        )}
        <Link href={metricsHref(r.env, r.key, range)} className={LINK}>Open in Metrics <ArrowRight className="size-3.5" /></Link>
      </div>
      <Loaded
        swr={swr}
        url={url}
        source="CloudWatch"
        staleAfterMs={3 * 60_000}
        title="Couldn't load metrics"
        loading={<div className="grid gap-4 lg:grid-cols-2">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-[246px] rounded-2xl" />)}</div>}
        empty={<Empty title="No metrics" hint="CloudWatch has no series for this resource." />}
      >
        {(list) => (
          <div className="grid gap-4 lg:grid-cols-2">
            {list.filter((s) => !EXTRA.test(s.id) && (!CODE.test(s.id) || s.points.some((p) => p[1] > 0))).map((s) => (
              // Neutral grey whatever the resource's state: a CPU line in red reads as an error.
              <MetricChart key={s.id} series={s} onZoom={zoom} />
            ))}
          </div>
        )}
      </Loaded>
    </div>
  );
}
