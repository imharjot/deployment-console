"use client";
// Metrics of one environment, or of one resource in it (?r=service:api): its requests first (rate, latency, errors), then
// services, database and cache. Range, resource and percentile are in the address, so a link shows the same thing. A
// request's key names environment and range, and nothing is kept from another key: numbers never stand under a name that
// isn't theirs, they load again.
import { Rocket, RotateCcw, TerminalSquare, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import useSWR from "swr";
import { MultiChart, type Deploy, type Zoom } from "@/components/charts";
import { Loaded } from "@/components/loaded";
import { Select } from "@/components/select";
import { TimeRangePicker, useTimeRange } from "@/components/time-range";
import { Button, Chip, Empty, Segmented, Skeleton, Time, TimeAgo, cx } from "@/components/ui";
import { createHoverStore, fmtNumber, withUnit, type HoverStore } from "@/lib/chart-scale";
import { useZone } from "@/lib/client/clock-zone";
import { trackedJson, useEnv, useEnvInUrl, useEnvInfo } from "@/lib/client/env";
import { shortSha, stamp } from "@/lib/client/format";
import { useUrlState } from "@/lib/client/url-state";
import { logsHref, rangeQuery } from "@/lib/metric-links";
import { bucketText } from "@/lib/metric-specs";
import { focusSections } from "@/lib/observe-rules";
import { focusPerformance } from "@/lib/perf";
import { last, rangeLabel } from "@/lib/timerange";
import type { LatencyKey, Observability, PerfRow, Performance } from "@/lib/types";
import { Page, PageHeader, SectionTitle } from "../_components/page-frame";
import { ScrollX } from "../_components/scroll-x";

const SIX_HOURS = last(360);
const EMPTY: Deploy[] = [];
const PERCENTILES: { value: LatencyKey; label: string }[] = [
  { value: "avg", label: "avg" }, { value: "p50", label: "p50" }, { value: "p90", label: "p90" }, { value: "p95", label: "p95" },
  { value: "p99", label: "p99" },
];
const LOAD_BALANCER = "loadbalancer:alb";
const LINK =
  "press inline-flex h-9 items-center gap-1.5 rounded-lg px-2 text-[14px] font-medium text-accent hover:bg-accent-soft pointer-coarse:h-10";

export default function MetricsPage() {
  const { env } = useEnv();
  useEnvInUrl();
  const envLabel = useEnvInfo(env)?.label ?? env;
  const utc = useZone() === "utc";
  const [range, setRange, problem] = useTimeRange(SIX_HOURS);
  const [focus, setFocus] = useUrlState("r", "");
  // One crosshair for every chart; moving it re-renders only crosshairs and legends (F50).
  const [hover] = useState<HoverStore>(createHoverStore);
  const query = `env=${encodeURIComponent(env)}&${rangeQuery(range)}`;
  // A window that has ended doesn't change; one that ends now is asked for again every minute.
  const refreshInterval = useCallback(() => (range.kind === "last" || range.to > Date.now() - 120_000 ? 60_000 : 0), [range]);
  const url = env ? `/api/observability?${query}` : null;
  const swr = useSWR<Observability>(url, trackedJson, { refreshInterval });
  const perfUrl = env ? `/api/performance?${query}` : null;
  const perf = useSWR<Performance>(perfUrl, trackedJson, { refreshInterval });
  const data = swr.data;
  const resources = data?.resources ?? [];
  const chosen = resources.find((r) => r.key === focus);
  const gone = !!focus && !!data && !chosen;
  const zoom = useCallback<Zoom>((from, to) => setRange({ kind: "between", from, to }, { push: true }), [setRange]);
  const service = focus.startsWith("service:") ? focus.slice(8) : undefined;
  // One service's page marks its own deploys only: another's line beside an error spike would read as the cause.
  const all = data?.deploys ?? EMPTY;
  const deploys = useMemo(() => (service ? all.filter((d) => d.service === chosen?.label) : all), [all, service, chosen?.label]);
  const asked = !focus || focus === LOAD_BALANCER || !!service; // are requests part of what is shown?

  return (
    <Page width="wide">
      <PageHeader
        title="Metrics"
        description="From CloudWatch. Point at a chart to line them all up at the same moment, drag across one to zoom in; dotted lines are deploys."
        status={data && `${envLabel} · ${rangeLabel(
          { kind: "between", from: data.window.start, to: data.window.end }, utc,
        )} · a point per ${bucketText(data.window.period)}`}
        actions={
          <>
            <Link
              href={data ? logsHref(env, data.window, service) : `/logs?${query}${service ? `&service=${encodeURIComponent(service)}` : ""}`}
              className={LINK}
            >
              <TerminalSquare className="size-4" aria-hidden /> Logs for this window
            </Link>
            <div className="w-48">
              <Select
                aria-label="Show"
                value={focus}
                onChange={(v) => setFocus(v, { push: true })}
                options={[
                  { value: "", label: "Everything" }, ...resources.map((r) => ({ value: r.key, label: r.label })),
                  ...(focus && !chosen ? [{ value: focus, label: focus.slice(focus.indexOf(":") + 1) }] : []),
                ]}
              />
            </div>
            <TimeRangePicker value={range} onChange={setRange} problem={problem} />
          </>
        }
      />

      {gone && (
        <Empty
          title={`${focus.slice(focus.indexOf(":") + 1)} isn't in ${envLabel}`}
          hint={
            <span className="grid justify-items-center gap-3">
              The link was made for something this environment doesn&apos;t have.
              <Button size="sm" onClick={() => setFocus("")}><X className="size-3.5" /> Show everything</Button>
            </span>
          }
        />
      )}
      {!gone && (
        <>
          <Deploys deploys={deploys} note={data?.deploysNote} hover={hover} />
          {asked && (
            <section className="space-y-3">
              <Loaded
                swr={perf}
                url={perfUrl}
                source="request metrics"
                freshness={perf.data?.source === "none" ? undefined : perf.data?.freshness}
                staleAfterMs={3 * 60_000}
                title="Couldn't load requests"
                loading={<RequestsSkeleton />}
                empty={null}
              >
                {(p) => (
                  <Requests
                    all={p}
                    focus={service && focus}
                    name={chosen?.label ?? service}
                    hover={hover}
                    deploys={deploys}
                    onZoom={zoom}
                    onFocus={(key) => setFocus(key, { push: true })}
                  />
                )}
              </Loaded>
            </section>
          )}
          {focus !== LOAD_BALANCER && (
            <Loaded
              swr={swr}
              url={url}
              source="CloudWatch"
              freshness={data?.freshness}
              staleAfterMs={3 * 60_000}
              title="Couldn't load metrics"
              loading={<SectionsSkeleton />}
              empty={null}
            >
              {(d) => <Sections data={d} focus={focus} deploys={deploys} hover={hover} onZoom={zoom} />}
            </Loaded>
          )}
        </>
      )}
    </Page>
  );
}

function Sections({
  data, focus, deploys, hover, onZoom,
}: { data: Observability; focus: string; deploys: Deploy[]; hover: HoverStore; onZoom: Zoom }) {
  const sections = useMemo(() => (focus ? focusSections(data.sections, focus) : data.sections), [data, focus]);
  const span = useMemo<[number, number]>(() => [data.window.start, data.window.end], [data.window.start, data.window.end]);
  return (
    <div className="space-y-5">
      {sections.map((s) => (
        <section key={s.title} className="space-y-3">
          <SectionTitle>{s.title}</SectionTitle>
          <div className={s.charts.length > 3 ? "grid gap-4 md:grid-cols-2 xl:grid-cols-3" : "grid gap-4 lg:grid-cols-2"}>
            {s.charts.map((c) => <MultiChart key={c.id} chart={c} deploys={deploys} hover={hover} range={span} onZoom={onZoom} />)}
          </div>
        </section>
      ))}
    </div>
  );
}

// ---------- requests ----------

const SOURCE: Record<Performance["source"], string> = {
  alb: "load balancer · CloudWatch", "access-logs": "Caddy access log · Logs Insights", none: "not measured",
};
const ABOUT_ERRORS =
  "Errors your services answered, and the ones the load balancer answered for them: 502, the service closed the connection or crashed; " +
  "503, no healthy target to send to; 504, the service took too long; 500, the load balancer itself. " +
  "AWS counts the load balancer's own for the load balancer as a whole, not per service.";
const ELSEWHERE = "The load balancer's 502, 503 and 504 are counted for all services together: choose Everything to see them.";
const count = (v: number) => v.toLocaleString("en-US");
const duration = (v: number | null) => (v === null ? "—" : withUnit(v, "ms"));
const rate = (rps: number | null) => (rps === null ? "—" : `${fmtNumber(rps * 60)}/min`); // one unit, the Overview's too
const percent = (v: number | null) => (v === null ? "—" : `${fmtNumber(v)}%`);

// Everything a number on a tile covers is the window named in the page's header.
function Tile({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "bad" | "warn" }) {
  return (
    <div className="min-w-0 rounded-xl border border-line bg-panel p-3 shadow-card">
      <div className="text-[12px] text-fg-3">{label}</div>
      <div className={cx(
        "mt-1 font-display text-[26px] leading-none tabular-nums", tone === "bad" ? "text-down" : tone === "warn" ? "text-degraded" : "text-fg",
      )}>{value}</div>
      <div className="mt-1.5 text-[12px] leading-4 text-fg-3">{sub ?? "\u00a0"}</div>
    </div>
  );
}

function Requests({ all, focus, name, hover, deploys, onZoom, onFocus }: {
  all: Performance;
  focus?: string; // "service:api"
  name?: string;
  hover: HoverStore;
  deploys: Deploy[];
  onZoom: Zoom;
  onFocus(key: string): void;
}) {
  const [wanted, setPercentile] = useUrlState("p", "p99");
  const p = PERCENTILES.some((x) => x.value === wanted) ? (wanted as LatencyKey) : "p99";
  const data = useMemo(() => (focus ? focusPerformance(all, focus) : all), [all, focus]);
  const span = useMemo<[number, number]>(() => [all.window.start, all.window.end], [all.window.start, all.window.end]);
  const title = (
    <div className="flex flex-wrap items-center gap-2">
      <SectionTitle>Requests</SectionTitle>
      <Chip tone="muted">{SOURCE[all.source]}</Chip>
    </div>
  );
  if (all.source === "none" || !data)
    return (
      <>
        {title}
        <div className="rounded-xl border border-line bg-panel px-4 py-3 text-[14px] text-fg-2">
          {all.source === "none" ? all.note : `No requests to ${name} are measured: it isn't behind the load balancer.`}
        </div>
      </>
    );
  const t = data.total;
  // Which target the slowest percentile belongs to: one that holds requests open must not read as everything being slow.
  const slowest = (k: LatencyKey) => data.targets.reduce<PerfRow | undefined>((a, r) => (r[k] !== null && (!a || r[k] > a[k]!) ? r : a), undefined);
  const bucket = bucketText(all.window.period);
  const latencySub = (k: LatencyKey) => {
    const s = data.targets.length > 1 ? slowest(k) : undefined;
    if (s) return `slowest: ${s.label} ${duration(s[k])}`;
    return data.latencyOf === "worst-bucket" ? `the slowest ${bucket}` : undefined;
  };
  return (
    <>
      {title}
      <div className={cx("grid grid-cols-2 gap-3 sm:grid-cols-3", t.errors4xx === undefined ? "xl:grid-cols-5" : "xl:grid-cols-6")}>
        <Tile label="Requests" value={count(t.requests)} sub={`${rate(t.rps)} on average, ${rate(t.peakRps)} in the busiest ${bucket}`} />
        <Tile
          label="5xx errors"
          value={count(t.errors5xx)}
          sub={`${percent(t.errPct)} of requests${t.elb5xx ? ` · ${count(t.elb5xx)} from the load balancer` : ""}`}
          tone={t.errPct && t.errPct >= 1 ? "bad" : t.errPct && t.errPct > 0.1 ? "warn" : undefined}
        />
        {t.errors4xx !== undefined && <Tile label="4xx responses" value={count(t.errors4xx)} sub={`${percent(t.err4xxPct ?? null)} of requests`} />}
        <Tile label="p50 latency" value={duration(t.p50)} sub={t.avg === null ? undefined : `average ${duration(t.avg)}`} />
        <Tile label="p90 latency" value={duration(t.p90)} sub={latencySub("p90")} />
        <Tile label="p99 latency" value={duration(t.p99)} sub={latencySub("p99")} />
      </div>
      {(data.note || data.since) && (
        <p className="text-[12.5px] text-fg-3">
          {data.note}{data.since && <> The requests here start <Time at={data.since} exact />: the log has nothing from before.</>}
        </p>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        <MultiChart chart={data.requests} deploys={deploys} hover={hover} range={span} onZoom={onZoom} />
        <MultiChart
          chart={data.latency[p]}
          deploys={deploys}
          hover={hover}
          range={span}
          onZoom={onZoom}
          action={<Segmented id="latency" size="sm" value={p} onChange={setPercentile} options={PERCENTILES} />}
        />
        <MultiChart
          chart={data.errors}
          deploys={deploys}
          hover={hover}
          range={span}
          onZoom={onZoom}
          about={all.source !== "alb" ? undefined : focus ? `${name}'s own 5xx. ${ELSEWHERE}` : ABOUT_ERRORS}
        />
        {data.clientErrors && <MultiChart chart={data.clientErrors} deploys={deploys} hover={hover} range={span} onZoom={onZoom} />}
      </div>
      {data.targets.length > 1 && <Targets data={data} env={all.env} onFocus={focus ? undefined : onFocus} />}
    </>
  );
}

// One row per target, over the window: which of them the traffic, the errors and the waiting belong to.
function Targets({ data, env, onFocus }: { data: Performance; env: string; onFocus?: (key: string) => void }) {
  const cell = "whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums";
  const head = "whitespace-nowrap px-3 py-2 text-right font-medium";
  const cell4 = data.targets.some((r) => r.errors4xx !== undefined);
  return (
    // relative: the hidden heading is positioned, and would widen the page from outside this scroller.
    <div className="relative overflow-x-auto rounded-2xl border border-line bg-panel shadow-card">
      <table className="w-full text-[13px]">
        <thead className="text-fg-3">
          <tr className="border-b border-line">
            <th className="px-3 py-2 text-left font-medium">{data.source === "alb" ? "Service" : "Host"}</th>
            <th className={head}>Requests</th><th className={head}>Rate</th><th className={head}>5xx</th><th className={head}>5xx share</th>
            {cell4 && <th className={head}>4xx</th>}
            {PERCENTILES.map((x) => <th key={x.value} className={head}>{x.label}</th>)}
            <th className="px-3 py-2"><span className="sr-only">Logs</span></th>
          </tr>
        </thead>
        <tbody>
          {data.targets.map((r) => (
            <tr key={r.id} className="border-b border-line last:border-0">
              <th scope="row" className="whitespace-nowrap px-3 py-2 text-left font-medium">
                {onFocus && r.resource
                  ? <button type="button" className="press text-accent hover:underline" onClick={() => onFocus(r.resource!)}>{r.label}</button>
                  : r.label}
              </th>
              <td className={cell}>{count(r.requests)}</td>
              <td className={cell}>{rate(r.rps)}</td>
              <td className={cell}>{count(r.errors5xx)}</td>
              <td className={cx(cell, r.errPct && r.errPct >= 1 && "text-down")}>{percent(r.errPct)}</td>
              {cell4 && <td className={cell}>{r.errors4xx === undefined ? "—" : count(r.errors4xx)}</td>}
              {PERCENTILES.map((x) => <td key={x.value} className={cell}>{duration(r[x.value])}</td>)}
              <td className={cell}>{r.resource?.startsWith("service:") && <Link className="font-sans text-accent hover:underline" href={logsHref(
                env, data.window, r.resource.slice(8),
              )}>Logs</Link>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------- deploys ----------

function Deploys({ deploys, note, hover }: { deploys: Deploy[]; note?: string; hover: HoverStore }) {
  if (!deploys.length && !note) return null;
  return (
    <div className="space-y-2 text-xs">
      <div className="flex flex-wrap gap-x-3 text-fg-3">
        {deploys.length > 0 && (
          <span className="inline-flex items-center gap-1">
            <Rocket className="size-3.5" />
            {deploys.length} deploy{deploys.length === 1 ? "" : "s"} in this window{deploys.length > 8 && ", the last 8:"}
          </span>
        )}
        {note && <span>{note}</span>}
      </div>
      {/* One swipeable line on phones; wraps from sm. */}
      {deploys.length > 0 && (
        <ScrollX>
          <div className="flex gap-2 sm:flex-wrap">
            {deploys.slice(-8).reverse().map((d) => <DeployChip key={`${d.at}-${d.service}`} d={d} hover={hover} />)}
          </div>
        </ScrollX>
      )}
    </div>
  );
}

// A deploy (or rollback) in the window: points the crosshair at it. ECS-observed deploys carry no commit (F12).
function DeployChip({ d, hover }: { d: Deploy; hover: HoverStore }) {
  const rollback = d.kind === "rollback";
  const cls = cx(
    "press inline-flex flex-none items-center gap-1 whitespace-nowrap rounded-md border px-2 py-0.5 pointer-coarse:h-10 pointer-coarse:px-3",
    rollback ? "border-degraded/30 bg-degraded/8 text-degraded" : "border-line bg-panel-2 text-fg-2",
    d.url && "hover:border-line-strong hover:text-fg",
  );
  const on = () => hover.set(d.at);
  const off = () => hover.set(null);
  const body: ReactNode = (
    <>
      {rollback && <RotateCcw className="size-3" aria-label="rollback" />}
      {d.service} · {d.sha ? shortSha(d.sha) : <span className="font-medium">ECS</span>} · <TimeAgo at={d.at} />
    </>
  );
  const title = `${rollback ? "Rollback" : "Deploy"} · ${stamp(d.at)} · ${d.title}${d.source === "ecs" ? " · seen in ECS events" : ""}`;
  return d.url ? (
    <a href={d.url} target="_blank" rel="noreferrer" onMouseEnter={on} onMouseLeave={off} onFocus={on} onBlur={off} className={cls} title={title}>
      {body}
    </a>
  ) : (
    <span tabIndex={0} onMouseEnter={on} onMouseLeave={off} onFocus={on} onBlur={off} className={cls} title={title}>
      {body}
    </span>
  );
}

// ---------- placeholders: the same layout as the loaded page, so nothing jumps when the data arrives ----------

const CHART_H = "h-[266px]";
function RequestsSkeleton() {
  return (
    <div className="space-y-3">
      <Skeleton className="h-4 w-48" />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">{Array.from(
        { length: 6 }, (_, i) => <Skeleton key={i} className="h-[98px] rounded-xl" />,
      )}</div>
      <div className="grid gap-4 lg:grid-cols-2">{Array.from(
        { length: 4 }, (_, i) => <Skeleton key={i} className={cx(CHART_H, "rounded-2xl")} />,
      )}</div>
    </div>
  );
}
function SectionsSkeleton() {
  return (
    <div className="space-y-5">
      {[2, 6].map((n) => (
        <div key={n} className="space-y-3">
          <Skeleton className="h-4 w-32" />
          <div className={n > 3 ? "grid gap-4 md:grid-cols-2 xl:grid-cols-3" : "grid gap-4 lg:grid-cols-2"}>
            {Array.from({ length: n }, (_, k) => <Skeleton key={k} className={cx(CHART_H, "rounded-2xl")} />)}
          </div>
        </div>
      ))}
    </div>
  );
}
