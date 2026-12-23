"use client";
// How many lines when, by level: errors, warnings and the rest, over everything the view covers. Dragging over it chooses
// those moments as the time range; the way back stands beside it.
import { ArrowLeft, Loader2 } from "lucide-react";
import { useRef, useState, type PointerEvent } from "react";
import { asOf, stampShort } from "@/lib/client/format";
import { useZone } from "@/lib/client/clock-zone";
import type { LogHistogram, LogWindow } from "@/lib/types";
import { cx } from "../ui";
import { endsToday } from "./coverage";

export interface Bars {
  window: LogWindow;
  bars: { t: number; error: number; warn: number; other: number }[]; // t: where the bar starts
}

// The server counts by level; the picture has three groups, like the colours of the lines.
export const barsOf = (h: LogHistogram): Bars => ({
  window: h.window,
  bars: h.bins.map(([t, c]) => ({ t, error: c[5] + c[6], warn: c[4], other: c[0] + c[1] + c[2] + c[3] })),
});

const PARTS = [["error", "var(--down)", "errors"], ["warn", "var(--degraded)", "warnings"], ["other", "color-mix(in srgb, var(--text-3) 45%, transparent)", "others"]] as const;

export function Histogram({ data, waiting, failed, onRange, back, height }: {
  data: Bars | null; waiting: boolean; failed?: string; onRange(from: number, to: number): void; back?: { label: string; onClick(): void }; height: number;
}) {
  const zone = useZone();
  const plot = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<[number, number] | null>(null); // fractions of the width
  const [over, setOver] = useState<number | null>(null);
  const returning = back && (
    <button onClick={back.onClick} className="inline-flex min-w-0 items-center gap-1 text-accent hover:underline pointer-coarse:-my-1.5 pointer-coarse:py-1.5">
      <ArrowLeft className="size-3 flex-none" /> <span className="truncate">Back to {back.label}</span>
    </button>
  );
  if (!data?.bars.length)
    return (
      <div className="flex items-center justify-center gap-3 border-b border-line text-[12.5px] text-fg-3" style={{ height: height + 28 }}>
        {waiting ? <><Loader2 className="size-3 animate-spin" /> counting lines…</> : failed ? `The lines couldn't be counted: ${failed}` : "nothing to chart"}
        {returning}
      </div>
    );
  const { window: w, bars } = data;
  const max = Math.max(1, ...bars.map((b) => b.error + b.warn + b.other));
  const start = bars[0].t, step = bars.length > 1 ? bars[1].t - bars[0].t : w.to - w.from + 1;
  const end = start + step * bars.length;
  const at = (f: number) => Math.min(w.to, Math.max(w.from, Math.round(start + f * (end - start))));
  const fraction = (e: PointerEvent) => {
    const r = plot.current!.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  };
  const ordered = drag && ([Math.min(...drag), Math.max(...drag)] as const);
  const bar = over === null ? null : bars[over];
  return (
    <div className="relative border-b border-line px-3 pb-1 pt-2">
      <div
        ref={plot}
        role="img"
        aria-label={`Lines over time: ${bars.reduce((n, b) => n + b.error, 0)} errors, ${bars.reduce((n, b) => n + b.warn, 0)} warnings, ${bars.reduce((n, b) => n + b.other, 0)} others`}
        // pan-y: a sideways drag chooses moments, a vertical one still scrolls the page.
        className={cx("relative flex cursor-crosshair touch-pan-y items-end gap-px", waiting && "opacity-60")}
        style={{ height }}
        onPointerDown={(e) => {
          if (e.button) return;
          const f = fraction(e);
          setDrag([f, f]);
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const f = fraction(e);
          setOver(Math.min(bars.length - 1, Math.floor(f * bars.length)));
          if (drag) setDrag([drag[0], f]);
        }}
        onPointerLeave={() => setOver(null)}
        onPointerCancel={() => (setDrag(null), setOver(null))}
        onPointerUp={() => {
          setDrag(null);
          if (!ordered || (ordered[1] - ordered[0]) * plot.current!.clientWidth < 4) return;
          const from = at(ordered[0]);
          onRange(from, Math.max(from + 1_000, at(ordered[1])));
        }}
      >
        {bars.map((b, i) => (
          <div key={b.t} className="flex h-full min-w-0 flex-1 flex-col justify-end" style={{ opacity: over === null || over === i || drag ? 1 : 0.55 }}>
            {PARTS.map(([k, color]) => b[k] > 0 && <div key={k} style={{ height: `${(b[k] / max) * 100}%`, minHeight: k === "other" ? 1 : 2, background: color }} />)}
          </div>
        ))}
        {ordered && <div className="pointer-events-none absolute inset-y-0 rounded border border-accent/60 bg-accent/15" style={{ left: `${ordered[0] * 100}%`, width: `${(ordered[1] - ordered[0]) * 100}%` }} />}
      </div>
      {bar && (
        <div className="pointer-events-none absolute top-full z-30 mt-1 w-max -translate-x-1/2 rounded-lg border border-line bg-panel px-2.5 py-1.5 text-[12.5px] shadow-float" style={{ left: `clamp(6.5rem, ${((over! + 0.5) / bars.length) * 100}%, calc(100% - 6.5rem))` }}>
          <div className="tabular-nums text-fg-2">{ordered ? `${stampShort(at(ordered[0]), zone)} to ${stampShort(at(ordered[1]), zone)}` : stampShort(bar.t, zone)}</div>
          {!ordered && (
            <div className="mt-0.5 flex gap-3 text-fg-2">
              {PARTS.map(([k, color, name]) => <span key={k} className="inline-flex items-center gap-1.5"><span className="size-2 rounded-[2px]" style={{ background: color }} />{bar[k].toLocaleString()} {name}</span>)}
            </div>
          )}
        </div>
      )}
      <div className="mt-0.5 flex h-4 items-center justify-between gap-3 text-[12px] tabular-nums text-fg-3">
        <span className="flex-none">{asOf(w.from, undefined, zone)}</span>
        {returning ?? <span className="max-sm:hidden">drag over the bars to look closer</span>}
        <span className="flex-none">{endsToday(w, undefined, zone) && "today "}{asOf(w.to, undefined, zone)}</span>
      </div>
    </div>
  );
}
