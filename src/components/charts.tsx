"use client";
// Charts. Geometry and number rules live in src/lib/chart-scale.ts (pure, tested): the x axis is time, lines break at
// gaps, the y axis starts at 0 with 1-2-2.5-5 ticks, and neutral series are never drawn in red or amber. An
// averaged line has its highest samples as a thin line of the same colour, so a short peak is never averaged away.
import { memo, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent, type ReactNode } from "react";
import {
  asOf, bucketAt, isBucketUnit, isCountUnit, nearestIndex, niceScale, pointAt, rateDisplay, timePath, withUnit, xOf, yFloor, yOf, zoomWindow, type Frame,
  type HoverStore, type Point,
} from "@/lib/chart-scale";
import { stamp, stampShort, stampSpan } from "@/lib/client/format";
import { bucketText } from "@/lib/metric-specs";
import type { MetricSeries, ObsChart, ObsSeries, Observability } from "@/lib/types";
import { InfoTip, Time, cx } from "./ui";

function pathOf(values: number[], w: number, h: number, max: number, pad = 2) {
  if (values.length < 2) return { line: "", area: "" };
  const step = w / (values.length - 1);
  const y = (v: number) => h - pad - (Math.min(v, max) / (max || 1)) * (h - pad * 2);
  let line = "";
  values.forEach((v, i) => (line += `${i ? "L" : "M"}${(i * step).toFixed(1)},${y(v).toFixed(1)}`));
  return { line, area: `${line}L${w},${h}L0,${h}Z` };
}

// A card's trend line: evenly spaced samples of the last hour (the sampler keeps one per tick), no axes.
export function Sparkline({
  values, color = "var(--accent)", height = 28, max,
}: { values?: number[]; color?: string; height?: number; max?: number }) {
  const id = useId();
  const w = 120;
  const data = values && values.length > 1 ? values.slice(-60) : undefined;
  const m = max ?? Math.max(10, ...(data ?? [0])) * 1.15;
  const { line, area } = useMemo(() => (data ? pathOf(data, w, height, m) : { line: "", area: "" }), [data, height, m]);
  if (!data) return <div style={{ height }} className="flex items-end"><div className="h-px w-full bg-line" /></div>;
  return (
    <svg viewBox={`0 0 ${w} ${height}`} preserveAspectRatio="none" className="w-full overflow-visible" style={{ height }} aria-hidden>
      <defs>
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor={color} stopOpacity="0.16" />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${id})`} />
      <path d={line} fill="none" stroke={color} strokeWidth="1.25" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

// Size of a chart's box, kept in state (ResizeObserver). Grid items holding one need min-w-0 (CODEX).
function useBox(initial: number, min: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: initial, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setBox({ w: Math.max(min, Math.round(e.contentRect.width)), h: Math.round(e.contentRect.height) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [min]);
  return [ref, box] as const;
}

export type Zoom = (from: number, to: number) => void;

// Dragging across a chart with a mouse or pen asks for that part of the time axis; Escape lets go of it. A finger only
// moves the crosshair, because the same gesture scrolls the page.
function useDragZoom(shown: [number, number], plot: number, onZoom?: Zoom) {
  const [sel, setSel] = useState<[number, number] | null>(null);
  const at = (e: PointerEvent<HTMLDivElement>) => {
    const x = Math.min(plot, Math.max(0, e.clientX - e.currentTarget.getBoundingClientRect().left));
    return shown[0] + (x / plot) * (shown[1] - shown[0]);
  };
  const handlers = onZoom && {
    onPointerDown(e: PointerEvent<HTMLDivElement>) {
      if (e.button !== 0 || e.pointerType === "touch") return;
      e.currentTarget.setPointerCapture(e.pointerId);
      const t = at(e);
      setSel([t, t]);
      const drop = (k: KeyboardEvent) => k.key === "Escape" && setSel(null);
      addEventListener("keydown", drop);
      addEventListener("pointerup", () => removeEventListener("keydown", drop), { once: true });
    },
    onPointerUp(e: PointerEvent<HTMLDivElement>) {
      const z = sel && zoomWindow(sel[0], at(e), shown);
      setSel(null);
      if (z) onZoom(...z);
    },
    onPointerCancel: () => setSel(null),
  };
  return { at, handlers, sel, move: (t: number) => setSel((s) => s && [s[0], t]) };
}

// The part of the plot being dragged over.
function Selection({ sel, frame }: { sel: [number, number] | null; frame: Frame }) {
  if (!sel) return null;
  const [a, b] = [xOf(Math.min(...sel), frame), xOf(Math.max(...sel), frame)];
  return <rect x={a} width={b - a} y={0} height={frame.height} fill="var(--accent)" fillOpacity={0.14} stroke="var(--accent)" strokeOpacity={0.5} />;
}

// Room right of the plot for the y-axis labels, so they never sit on the lines or the deploy markers.
const AXIS_W = 46;
const axisLabel = (x: number, y: number, text: string) => (
  <text x={x + 6} y={y} dominantBaseline="middle" className="fill-[var(--text-3)] text-[10.5px] tabular-nums">{text}</text>
);

// A tick: the unit without its "per 5 min", which the gutter has no room for.
const axisText = (v: number, unit: string) => withUnit(v, isBucketUnit(unit) ? "" : unit, true);
const PEAK_OPACITY = 0.45;

const sorted = (pts: [number, number][]): Point[] => (pts.every((p, i) => !i || pts[i - 1][0] <= p[0]) ? pts : [...pts].sort((a, b) => a[0] - b[0]));

// What a series comes to in the window: how many, for a count; from its lowest to its highest value, for the rest.
function spanOf(pts: Point[], peak: Point[] | undefined, unit: string): string | undefined {
  if (!pts.length) return undefined;
  if (isBucketUnit(unit)) return `${pts.reduce((a, p) => a + p[1], 0).toLocaleString("en-US")} in this window`;
  const low = pts.reduce((a, p) => Math.min(a, p[1]), Infinity), high = (peak?.length ? peak : pts).reduce((a, p) => Math.max(a, p[1]), -Infinity);
  return `${withUnit(low, unit)} to ${withUnit(high, unit)} in this window`;
}

// One metric of one resource (panels and dashboards). The time axis is `range`, else the window the series was read for,
// else from the first point to when the chart first rendered with data ("now"). A last point older than two steps reads
// "as of". `bare` leaves out the card, for a frame that has its own; height "fill" takes what its parent has. `compact`, for
// a frame of one row, keeps the numbers on one line and leaves out the ends of the time axis, so the line has room.
export function MetricChart({ series, color = "var(--text-2)", height = 150, range, bare, compact, onZoom }: {
  series: MetricSeries;
  color?: string;
  height?: number | "fill";
  range?: [number, number];
  bare?: boolean;
  compact?: boolean;
  onZoom?: Zoom; // dragging across the chart asks for that window
}) {
  const [ref, box] = useBox(600, 200);
  const [hover, setHover] = useState<number | null>(null);
  const [mountedAt] = useState(() => Date.now());
  const id = useId();
  const fill = height === "fill";
  const h = fill ? Math.max(36, box.h) : height;
  const w = series.window;
  const bucket = w && w.period * 1000;
  const pts = useMemo(() => sorted(series.points), [series.points]);
  const peak = useMemo(() => series.peak && sorted(series.peak), [series.peak]);
  const live = !range && !w;
  const r0 = range?.[0] ?? w?.start ?? pts[0]?.[0] ?? mountedAt - 3600_000;
  const r1 = range?.[1] ?? w?.end ?? Math.max(mountedAt, pts[pts.length - 1]?.[0] ?? 0);
  const unit = series.unit;
  const top = Math.max(0, ...(peak?.length ? peak : pts).filter((p) => p[0] >= r0 && p[0] <= r1).map((p) => p[1]).filter(Number.isFinite));
  const scale = useMemo(() => niceScale(top, { floor: yFloor(unit), whole: isBucketUnit(unit), count: h < 90 ? 2 : 4 }), [top, unit, h]);
  const pw = Math.max(120, box.w - AXIS_W); // the plot; the labels get the gutter to its right
  const frame = useMemo<Frame>(() => ({ range: [r0, r1], width: pw, height: h, max: scale.max, pad: 6 }), [r0, r1, pw, h, scale.max]);
  const { line, area } = useMemo(() => timePath(pts, frame, bucket), [pts, frame, bucket]);
  const high = useMemo(() => (peak ? timePath(peak, frame, bucket).line : ""), [peak, frame, bucket]);
  const zoom = useDragZoom([r0, r1], pw, onZoom);
  const hv = hover !== null ? pts[hover] : undefined;
  const hvPeak = hv && peak?.find((p) => p[0] === hv[0]);
  const last = pts[pts.length - 1];
  const old = asOf(pts, r1, bucket);
  const fmt = (v: number) => withUnit(v, unit);
  const under = "mt-1 text-[11.5px]";

  return (
    <div className={cx("flex min-w-0 flex-col", bare ? "h-full min-h-0" : "rounded-2xl border border-line bg-panel p-4 shadow-card")}>
      <div className={cx("flex justify-between gap-3", compact ? "mb-1 items-baseline" : "mb-3 items-start")}>
        <div className="min-w-0 truncate text-[14px] font-medium text-fg-2" title={series.label}>{series.label}</div>
        <div className={cx("flex-none text-right", compact && "flex flex-row-reverse items-baseline gap-2")}>
          <div className={cx("font-display leading-none tabular-nums", compact ? "text-[20px]" : "text-[26px]")}>
            {hv ? fmt(hv[1]) : last ? fmt(last[1]) : "—"}
          </div>
          {hv ? <div className={cx(under, "text-fg-3")}>{hvPeak ? `highest ${fmt(hvPeak[1])}` : "\u00a0"}</div>
            : last && old !== undefined ? <div className={cx(under, "text-degraded")}>as of <Time at={old} exact /></div>
            : last && <div className={cx(under, "text-fg-3")}>{spanOf(pts, peak, unit)}</div>}
        </div>
      </div>
      <div className={cx("flex min-h-0 flex-col", fill && "flex-1")}>
        <div
          ref={ref}
          className={cx("relative touch-pan-y select-none", fill && "min-h-0 flex-1 overflow-hidden", onZoom && pts.length > 0 && "cursor-crosshair")}
          style={fill ? undefined : { height: h }}
          {...zoom.handlers}
          onPointerLeave={() => setHover(null)}
          onPointerMove={(e) => {
            if (pts.length < 1) return;
            const t = zoom.at(e);
            const p = pointAt(pts, t, bucket);
            setHover(p ? pts.indexOf(p) : nearestIndex(pts, t));
            zoom.move(t);
          }}
        >
          {pts.length < 1 ? (
            <div className="grid h-full place-items-center text-xs text-fg-3">no datapoints in this window</div>
          ) : (
            <svg
              width={box.w}
              height={h}
              className="absolute inset-0 block overflow-visible"
              role="img"
              aria-label={`${series.label}: ${last ? fmt(last[1]) : "no data"}${old === undefined ? `, ${spanOf(pts, peak, unit)}` : ""}`}
            >
              <defs>
                <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
                  <stop offset="0" stopColor={color} stopOpacity="0.14" />
                  <stop offset="1" stopColor={color} stopOpacity="0" />
                </linearGradient>
              </defs>
              {scale.ticks.slice(1).map((v) => (
                <g key={v}>
                  <line x1="0" x2={pw} y1={yOf(v, frame)} y2={yOf(v, frame)} stroke="var(--border)" />
                  {axisLabel(pw, yOf(v, frame), axisText(v, unit))}
                </g>
              ))}
              <Selection sel={zoom.sel} frame={frame} />
              <path d={area} fill={`url(#${id})`} />
              {high && <path d={high} fill="none" stroke={color} strokeOpacity={PEAK_OPACITY} strokeWidth="1" strokeLinejoin="round" />}
              <path d={line} fill="none" stroke={color} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
              {hv && (
                <g>
                  <line x1={xOf(hv[0], frame)} x2={xOf(hv[0], frame)} y1="0" y2={h} stroke="var(--border-strong)" />
                  <circle cx={xOf(hv[0], frame)} cy={yOf(hv[1], frame)} r="3" fill={color} stroke="var(--panel)" strokeWidth="2" />
                </g>
              )}
            </svg>
          )}
        </div>
        {!compact && (
          <div className="mt-1.5 flex justify-between gap-2 text-[11px] text-fg-3" style={{ width: pw }}>
            <Time at={r0} exact />
            <span>{hv || old !== undefined || !live ? <Time at={hv?.[0] ?? r1} exact /> : "now"}</span>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- multi-series chart with a shared crosshair + deploy markers (metrics page) ----------

// Categorical colours, tuned per theme in globals.css (--series-1…8): the five that stay apart for colour-blind readers
// too, any pair of them. A sixth series repeats the first colours dashed.
export const SERIES_COLORS = [1, 3, 5, 6, 8].map((i) => `var(--series-${i})`);
// A series keeps its own place in the palette (`hue`) when it has one; the total of the others is neutral.
function colorOf(s: Pick<ObsSeries, "id" | "hue">, index: number) {
  if (s.id === "total") return { color: "var(--text-2)", dash: "2 3" };
  const i = s.hue ?? index;
  return { color: SERIES_COLORS[i % SERIES_COLORS.length], dash: i >= SERIES_COLORS.length ? "4 3" : undefined };
}

export type Deploy = Observability["deploys"][number];
const EMPTY_DEPLOYS: Deploy[] = [];

function useHover(store: HoverStore) {
  return useSyncExternalStore(store.subscribe, store.get, () => null);
}

// The crosshair and the dots on it: the only part of a chart that re-renders while the pointer moves (F50).
function Crosshair({ store, series, frame, bucket }: {
  store: HoverStore; series: { id: string; points: Point[]; color: string }[]; frame: Frame; bucket?: number;
}) {
  const t = useHover(store);
  if (t === null || t < frame.range[0] || t > frame.range[1]) return null;
  const x = xOf(bucket ? Math.max(frame.range[0], bucketAt(series.map((s) => s.points), t, bucket)[0]) : t, frame); // where its dots are
  return (
    <g>
      <line x1={x} x2={x} y1={0} y2={frame.height} stroke="var(--border-strong)" />
      {series.map((s) => {
        const p = pointAt(s.points, t, bucket);
        if (!p) return null;
        return <circle key={s.id} cx={xOf(p[0], frame)} cy={yOf(p[1], frame)} r={3.2} fill={s.color} stroke="var(--panel)" strokeWidth={1.5} />;
      })}
    </g>
  );
}

// The time of the values shown at the crosshair: their bucket, not where in it the pointer happens to be.
function HoverStamp({ store, series, bucket }: { store: HoverStore; series: { points: Point[] }[]; bucket?: number }) {
  const t = useHover(store);
  const text = t === null ? "\u00a0" : bucket ? stampSpan(bucketAt(series.map((s) => s.points), t, bucket)) : stampShort(t);
  // Always rendered (empty when idle) and never wrapping, so hovering never changes the card's height.
  return <div className="shrink-0 whitespace-nowrap font-mono text-[11.5px] text-fg-3">{text}</div>;
}

type Drawn = ObsSeries & { points: Point[]; color: string; dash?: string };

// What each line is, and its numbers: over the whole window, or at the crosshair (a dash where it has no data).
function Legend({
  store, series, unit, scale, bucket, off, toggle,
}: { store: HoverStore; series: Drawn[]; unit: string; scale: number; bucket?: number; off: Set<string>; toggle(id: string): void }) {
  const t = useHover(store);
  const at = (pts: Point[] | undefined) => (pts && t !== null ? pointAt(pts, t, bucket)?.[1] : undefined);
  return (
    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 pointer-coarse:gap-y-0">
      {series.map((s) => {
        const now = at(s.points), high = at(s.peak);
        const shown = t === null
          ? (s.window ?? []).map((x) => [x.label, x.count ? withUnit(x.value, "") : withUnit(x.value * scale, unit)])
          : now === undefined ? [] : [
            [high === undefined ? "" : "avg", withUnit(now, unit)], ...(high === undefined ? [] : [["max", withUnit(high, unit)]]),
          ];
        return (
          <button
            key={s.id}
            type="button"
            aria-pressed={!off.has(s.id)}
            title={off.has(s.id) ? "Show this line" : "Hide this line"}
            onClick={() => toggle(s.id)}
            className={cx(
              "press inline-flex max-w-full flex-wrap items-center gap-x-1.5 rounded text-left text-[12px]",
              "pointer-coarse:min-h-10 pointer-coarse:px-1",
              off.has(s.id) && "opacity-35",
            )}
          >
            <svg width="10" height="6" aria-hidden className="flex-none">
              <line x1="0" x2="10" y1="3" y2="3" stroke={s.color} strokeWidth="2" strokeDasharray={s.dash} />
            </svg>
            <span className="text-fg-2">{s.label}</span>
            {!shown.length && <span className="text-fg-3">—</span>}
            {shown.map(([label, v]) => (
              <span key={label} className="whitespace-nowrap font-mono tabular-nums text-fg">{label && <span className="font-sans text-fg-3">{label} </span>}{v}</span>
            ))}
          </button>
        );
      })}
    </div>
  );
}

// Memoised: a page re-render (new range, another chart's hover) never redraws the paths of this one.
export const MultiChart = memo(function MultiChart({ chart, deploys = EMPTY_DEPLOYS, hover, range, height = 170, about, action, onZoom }: {
  chart: ObsChart;
  deploys?: Deploy[];
  hover: HoverStore;
  range: [number, number];
  height?: number;
  about?: string; // what the lines mean, behind an info tip
  action?: ReactNode; // a control of this chart, beside its title
  onZoom?: Zoom; // dragging across the chart asks for that window
}) {
  const [ref, { w }] = useBox(480, 220);
  const [off, setOff] = useState<Set<string>>(() => new Set());
  const gid = useId();
  const [t0, t1] = range;
  const bucket = chart.stepSec && chart.stepSec * 1000;
  const disp = useMemo(() => {
    const d = rateDisplay(chart.unit, chart.series.map((s) => ({ ...s, points: sorted(s.points), ...(s.peak ? { peak: sorted(s.peak) } : {}) })));
    return { ...d, series: d.series.map((s, i): Drawn => ({ ...s, ...colorOf(s, i) })) };
  }, [chart]);
  const shown = useMemo(() => disp.series.filter((s) => !off.has(s.id)), [disp, off]);
  const top = useMemo(
    () => shown.flatMap((s) => (s.peak?.length ? s.peak : s.points)).filter((p) => p[0] >= t0 && p[0] <= t1 && Number.isFinite(p[1])).reduce(
      (a, p) => Math.max(a, p[1]), 0,
    ),
    [shown, t0, t1],
  );
  const scale = useMemo(
    () => niceScale(top, { floor: yFloor(disp.unit), whole: isBucketUnit(disp.unit) || isCountUnit(disp.unit) && top > 4 }), [top, disp.unit],
  );
  const pw = Math.max(120, w - AXIS_W); // the plot; the labels get the gutter to its right
  const frame = useMemo<Frame>(() => ({ range: [t0, t1], width: pw, height, max: scale.max, pad: 4 }), [t0, t1, pw, height, scale.max]);
  const paths = useMemo(
    () => shown.map((s) => ({ ...s, ...timePath(s.points, frame, bucket), high: s.peak ? timePath(s.peak, frame, bucket).line : "" })),
    [shown, frame, bucket],
  );
  const zoom = useDragZoom(range, pw, onZoom);
  const empty = !chart.series.length || chart.series.every((s) => s.points.length < 1);
  const toggle = (id: string) =>
    setOff((o) => {
      const n = new Set(o);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (empty) return;
    const t = zoom.at(e);
    hover.set(t);
    zoom.move(t);
  };
  const unitText = disp.unit !== chart.unit ? "per minute (under 1 per second)"
    : isBucketUnit(chart.unit) ? `count per ${bucketText(chart.stepSec ?? 60)}` : "";
  const peaks = chart.series.some((s) => s.peak?.length);
  const how = empty ? "" : [
    unitText, peaks ? "average, thin line: highest" : "", unitText || !chart.stepSec ? "" : `a point per ${bucketText(chart.stepSec)}`,
  ].filter(Boolean).join(" · ");

  return (
    <div className="min-w-0 rounded-2xl border border-line bg-panel p-4 shadow-card">
      <div className="mb-3 flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="text-[14px] font-medium">{chart.title}</span>
          {about && <InfoTip text={about} label={`About ${chart.title}`} />}
          <span className="min-w-0 truncate text-[12px] text-fg-3">{how}</span>
        </div>
        <div className="flex items-center gap-2">
          {!empty && <HoverStamp store={hover} series={shown} bucket={bucket} />}
          {action}
        </div>
      </div>
      <div
        ref={ref}
        className={cx("relative touch-pan-y select-none", onZoom && !empty && "cursor-crosshair")}
        {...(empty ? {} : zoom.handlers)}
        onPointerMove={move}
        onPointerLeave={() => hover.set(null)}
      >
        {empty ? (
          <div
            className="grid place-items-center px-6 text-center text-xs text-fg-3"
            style={{ height }}
          >{chart.note ?? "no datapoints in this window"}</div>
        ) : (
          <svg width={w} height={height} className="block overflow-visible">
            <defs>
              <linearGradient id={gid} x1="0" x2="0" y1="0" y2="1">
                <stop offset="0" stopColor={paths[0]?.color ?? SERIES_COLORS[0]} stopOpacity="0.14" />
                <stop offset="1" stopColor={paths[0]?.color ?? SERIES_COLORS[0]} stopOpacity="0" />
              </linearGradient>
            </defs>
            {scale.ticks.slice(1).map((v) => (
              <g key={v}>
                <line x1="0" x2={pw} y1={yOf(v, frame)} y2={yOf(v, frame)} stroke="var(--border)" />
                {axisLabel(pw, yOf(v, frame), axisText(v, disp.unit))}
              </g>
            ))}
            <Selection sel={zoom.sel} frame={frame} />
            {deploys.filter((d) => d.at >= t0 && d.at <= t1).map((d) => {
              const rollback = d.kind === "rollback";
              const c = rollback ? "var(--degraded)" : "var(--text-3)";
              return (
                <g key={`${d.at}-${d.service}`}>
                  <line
                    x1={xOf(d.at, frame)}
                    x2={xOf(d.at, frame)}
                    y1={0}
                    y2={height}
                    stroke={c}
                    strokeOpacity={rollback ? 0.7 : 0.4}
                    strokeDasharray={rollback ? "3 2" : "1 3"}
                    strokeLinecap="round"
                  />
                  <circle cx={xOf(d.at, frame)} cy={2.5} r={2.5} fill={c}>
                    <title>
                      {`${rollback ? "rollback" : "deploy"} · ${d.service} · ${d.sha ? d.sha.slice(0, 7) : "ECS"} ${d.title} · ${stamp(d.at)}`}
                    </title>
                  </circle>
                </g>
              );
            })}
            {paths.map((p) =>
              p.line ? (
                <g key={p.id}>
                  {disp.series.length === 1 && p.area && <path d={p.area} fill={`url(#${gid})`} />}
                  {p.high && <path d={p.high} fill="none" stroke={p.color} strokeOpacity={PEAK_OPACITY} strokeWidth="1" strokeLinejoin="round" />}
                  <path
                    d={p.line}
                    fill="none"
                    stroke={p.color}
                    strokeWidth="1.5"
                    strokeDasharray={p.dash}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                </g>
              ) : null,
            )}
            <Crosshair store={hover} series={paths} frame={frame} bucket={bucket} />
          </svg>
        )}
      </div>
      {!empty && <Legend store={hover} series={disp.series} unit={disp.unit} scale={disp.scale} bucket={bucket} off={off} toggle={toggle} />}
    </div>
  );
});
