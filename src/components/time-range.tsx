"use client";
// The console's one time-range control, for logs, metrics, activity and boards. A button that says what is shown opens
// the presets, a from and to (typed or picked in the browser's own date field), steps to the window before, after or
// around this one, and the local/UTC switch that every time in the console follows. A popover on larger screens, a
// bottom sheet on phones, like Select. The rules (limits, labels, steps, the URL form) are in src/lib/timerange.ts.
import { ChevronDown, ChevronLeft, ChevronRight, Clock, TriangleAlert, ZoomOut } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useSearchParams } from "next/navigation";
import { startTransition, useCallback, useId, useLayoutEffect, useMemo, useOptimistic, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { setZone, useZone, type Zone } from "@/lib/client/clock-zone";
import { zone as zoneName } from "@/lib/client/format";
import { writeSearch, type UrlWrite } from "@/lib/client/url-state";
import { RANGE_PRESETS, fromInput, rangeLabel, rangeProblem, rangeToParams, readRange, resolveRange, sameRange, shiftRange, toInput, widenRange, type TimeRange } from "@/lib/timerange";
import { Modal, Portal, popover, usePhone } from "./motion";
import { SELECT_FIELD } from "./select";
import { Button, Segmented, Tip, cx } from "./ui";

// The page's range, held in the URL (?range=6h, or ?from= and ?to=), so a link opens the same window. The fallback is
// what a page without one shows; it is never written. A link's range that can't be used (too long, in the future) gives
// the fallback and the reason, for the picker's `problem`: the range is always one the page can load.
export function useTimeRange(fallback: TimeRange): [range: TimeRange, set: (r: TimeRange, o?: UrlWrite) => void, problem?: string] {
  // As text, so the range keeps its identity between renders whatever the caller passes.
  const base = JSON.stringify(fallback);
  const read = readRange(useSearchParams(), fallback);
  const [json, show] = useOptimistic(JSON.stringify(read));
  const set = useCallback(
    (r: TimeRange, o?: UrlWrite) =>
      startTransition(() => {
        show(JSON.stringify({ range: r }));
        const p = new URLSearchParams();
        rangeToParams(p, sameRange(r, JSON.parse(base) as TimeRange) ? undefined : r);
        writeSearch({ range: p.get("range"), from: p.get("from"), to: p.get("to"), minutes: null }, o);
      }),
    [base, show],
  );
  const { range, problem } = useMemo(() => JSON.parse(json) as typeof read, [json]);
  return [range, set, problem];
}

export interface LiveControl {
  on: boolean; // following new data as it arrives; the range is not in use
  onChange(on: boolean): void;
}

interface PickerProps {
  value: TimeRange;
  onChange(r: TimeRange): void;
  problem?: string; // why the link's range isn't the one shown, from useTimeRange
  live?: LiveControl; // adds "Live" above the presets (logs)
  presets?: readonly number[]; // minutes, from RANGE_PRESETS; all of them by default
  className?: string;
}

export function TimeRangePicker({ value, onChange, problem, live, presets, className }: PickerProps) {
  const phone = usePhone();
  const zone = useZone();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const label = live?.on ? "Live" : `${rangeLabel(value, zone === "utc")}${value.kind === "between" ? ` ${zoneName(value.from, zone)}` : ""}`;

  const close = useCallback((refocus = true) => {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  }, []);

  // The popover stays under its trigger, right edges aligned, inside the window; above it when there's more room there.
  useLayoutEffect(() => {
    if (!open || phone) return;
    const place = () => {
      const t = trigger.current?.getBoundingClientRect(), p = panel.current;
      if (!t || !p) return;
      const below = innerHeight - t.bottom - 12, above = t.top - 12;
      const up = below < Math.min(p.scrollHeight, 420) && above > below;
      p.style.left = `${Math.max(8, Math.min(t.right - p.offsetWidth, innerWidth - 8 - p.offsetWidth))}px`;
      p.style.top = up ? "" : `${t.bottom + 4}px`;
      p.style.bottom = up ? `${innerHeight - t.top + 4}px` : "";
      p.style.maxHeight = `${up ? above : below}px`;
    };
    place();
    (panel.current?.querySelector<HTMLElement>("[data-autofocus]") ?? panel.current?.querySelector("button"))?.focus({ preventScroll: true });
    const away = (e: PointerEvent) => {
      const at = e.target as Node;
      if (!trigger.current?.contains(at) && !panel.current?.contains(at)) close(false);
    };
    addEventListener("pointerdown", away, true);
    addEventListener("scroll", place, true);
    addEventListener("resize", place);
    return () => {
      removeEventListener("pointerdown", away, true);
      removeEventListener("scroll", place, true);
      removeEventListener("resize", place);
    };
  }, [open, phone, close]);

  // Esc closes this layer only; Tab past either end closes it and goes on from the trigger, where the popover belongs.
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "Tab") {
      const items = [...e.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input, [tabindex='0']")];
      if (document.activeElement !== (e.shiftKey ? items[0] : items[items.length - 1])) return;
      if (e.shiftKey) e.preventDefault(); // back to the trigger itself, not to what comes before it
      close();
    }
  };

  const body = <RangePanel value={value} onChange={onChange} problem={problem} live={live} presets={presets} phone={phone} onDone={() => close()} />;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={`Time range: ${label}${problem ? ". The link's range can't be used" : ""}`}
        onClick={() => (open ? close() : setOpen(true))}
        className={cx(
          "press inline-flex h-9 min-w-0 max-w-full items-center gap-2 rounded-lg border border-line bg-panel px-3 text-[14px] font-medium text-fg shadow-card hover:border-line-strong hover:bg-panel-2 pointer-coarse:h-10",
          className,
        )}
      >
        {live?.on ? <span className="dot" style={{ "--dot": "var(--accent)" } as React.CSSProperties} aria-hidden /> : problem ? <TriangleAlert className="size-4 flex-none text-degraded" strokeWidth={1.75} aria-hidden /> : <Clock className="size-4 flex-none text-fg-3" strokeWidth={1.75} aria-hidden />}
        <span className="truncate tabular-nums">{label}</span>
        <ChevronDown className={cx("size-4 flex-none text-fg-3 transition-transform duration-200", open && "rotate-180")} aria-hidden />
      </button>
      {phone ? (
        <AnimatePresence>
          {open && (
            <Modal onClose={() => close()} aria-label="Time range">
              <div id={id} className="min-h-0 overflow-y-auto overscroll-contain px-4 pb-4 pt-1">{body}</div>
            </Modal>
          )}
        </AnimatePresence>
      ) : (
        <Portal>
          <AnimatePresence>
            {open && (
              <motion.div
                ref={panel}
                id={id}
                role="dialog"
                aria-label="Time range"
                {...popover}
                onKeyDown={onKey}
                className="fixed z-[100] w-[21rem] max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-xl border border-line bg-panel p-3 shadow-float"
              >
                {body}
              </motion.div>
            )}
          </AnimatePresence>
        </Portal>
      )}
    </>
  );
}

const minute = (ms: number) => Math.floor(ms / 60_000) * 60_000;
// A range as the two fields' text, and the time it was read at, which decides the steps that make sense. "The last N"
// starts from whole minutes, which are easier to edit.
function draftOf(r: TimeRange, z: Zone) {
  const now = Date.now();
  const { start, end } = resolveRange(r, now);
  const whole = r.kind === "last" ? minute : (ms: number) => ms;
  return { from: toInput(whole(start), z === "utc"), to: toInput(whole(end), z === "utc"), now };
}

// The control's content: mounted while it is open, so its fields start from the range on screen.
function RangePanel({ value, onChange, problem: linkProblem, live, presets, phone, onDone }: PickerProps & { phone: boolean; onDone(): void }) {
  const zone = useZone();
  const utc = zone === "utc";
  const id = useId();
  const [draft, setDraft] = useState(() => draftOf(value, zone));
  const [problem, setProblem] = useState<string>();
  const wider = widenRange(value, draft.now);
  const follows = !live?.on;

  const pick = (r: TimeRange, done: boolean) => {
    if (live?.on) live.onChange(false);
    onChange(r);
    setDraft(draftOf(r, zone));
    setProblem(undefined);
    if (done) onDone();
  };
  const problemOf = (d: typeof draft) => rangeProblem(fromInput(d.from, utc), fromInput(d.to, utc));
  // While typing, only a finished pair is judged; Apply judges whatever is there.
  const edit = (d: typeof draft) => {
    setDraft(d);
    setProblem(d.from && d.to ? problemOf(d) : undefined);
  };
  const apply = (e: FormEvent) => {
    e.preventDefault();
    const p = problemOf(draft);
    if (p) setProblem(p);
    else pick({ kind: "between", from: fromInput(draft.from, utc), to: fromInput(draft.to, utc) }, true);
  };
  // The fields keep naming the same moments when the zone changes.
  const switchZone = (z: Zone) => {
    const move = (v: string) => {
      const t = fromInput(v, utc);
      return Number.isFinite(t) ? toInput(t, z === "utc") : v;
    };
    setDraft({ ...draft, from: move(draft.from), to: move(draft.to) });
    setZone(z);
  };
  // Arrow keys move between the presets, which read as one grid.
  const grid = useRef<HTMLDivElement>(null);
  const onArrow = (e: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 4, ArrowUp: -4 }[e.key];
    if (!step) return;
    const items = [...(grid.current?.querySelectorAll("button") ?? [])];
    e.preventDefault();
    items[items.indexOf(e.target as HTMLButtonElement) + step]?.focus();
  };

  const cell = (on: boolean) =>
    cx(
      "press rounded-lg border text-center font-medium tabular-nums",
      phone ? "h-11 text-[16px]" : "h-8 text-[13.5px]",
      on ? "border-accent/50 bg-accent-soft text-accent" : "border-line bg-panel text-fg-2 hover:border-line-strong hover:text-fg",
    );
  const field = cx(SELECT_FIELD, "[color-scheme:inherit] tabular-nums aria-invalid:border-down/60", phone && "h-11");
  return (
    <div className="space-y-3">
      {linkProblem && <p role="alert" className="text-[13px] leading-snug text-degraded">The link&apos;s time range can&apos;t be used. {linkProblem}</p>}
      {live && (
        <button type="button" aria-pressed={live.on} data-autofocus={live.on || undefined} onClick={() => (live.onChange(true), onDone())} className={cx(cell(live.on), "w-full")}>
          Live
        </button>
      )}
      <div ref={grid} role="group" aria-label="Recent" onKeyDown={onArrow} className="grid grid-cols-4 gap-1.5">
        {RANGE_PRESETS.filter((p) => !presets || presets.includes(p.minutes)).map((p) => {
          const on = follows && value.kind === "last" && value.minutes === p.minutes;
          return (
            <button key={p.minutes} type="button" aria-pressed={on} data-autofocus={on || undefined} aria-label={p.label} title={p.label} onClick={() => pick({ kind: "last", minutes: p.minutes }, true)} className={cell(on)}>
              {p.short}
            </button>
          );
        })}
      </div>
      {follows && (
        <div className="grid grid-cols-3 gap-1.5">
          <Step phone={phone} onClick={() => pick(shiftRange(value, -1), false)}><ChevronLeft className="size-3.5" aria-hidden /> Earlier</Step>
          <Step phone={phone} off={value.kind === "last" || value.to >= draft.now ? "This window already ends now" : undefined} onClick={() => pick(shiftRange(value, 1), false)}>Later <ChevronRight className="size-3.5" aria-hidden /></Step>
          <Step phone={phone} off={wider ? undefined : "This is the longest range"} onClick={() => wider && pick(wider, false)}><ZoomOut className="size-3.5" aria-hidden /> Wider</Step>
        </div>
      )}
      <form onSubmit={apply} noValidate className="space-y-2 border-t border-line pt-3">
        {(["from", "to"] as const).map((k) => (
          <label key={k} className="flex items-center gap-2 text-[13.5px] text-fg-2">
            <span className="w-10 flex-none">{k === "from" ? "From" : "To"}</span>
            <input type="datetime-local" step={1} value={draft[k]} onChange={(e) => edit({ ...draft, [k]: e.target.value })} aria-invalid={!!problem} aria-describedby={problem ? `${id}-problem` : undefined} className={field} />
          </label>
        ))}
        {problem && <p id={`${id}-problem`} role="alert" className="pl-12 text-[13px] text-down">{problem}</p>}
        <div className="flex items-center justify-between gap-2 pt-1">
          <Segmented<Zone> id={`${id}-zone`} size="sm" value={zone} onChange={switchZone} options={[{ value: "local", label: `Local (${zoneName(draft.now, "local")})` }, { value: "utc", label: "UTC" }]} />
          <Button type="submit" variant="primary" size={phone ? "md" : "sm"}>Apply</Button>
        </div>
      </form>
    </div>
  );
}

function Step({ phone, off, onClick, children }: { phone: boolean; off?: string; onClick(): void; children: React.ReactNode }) {
  const button = (
    <Button type="button" variant="ghost" size={phone ? "md" : "sm"} disabled={!!off} onClick={onClick} className="w-full">
      {children}
    </Button>
  );
  return off ? <Tip text={off} className="w-full">{button}</Tip> : button;
}
