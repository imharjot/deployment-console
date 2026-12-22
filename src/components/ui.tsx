"use client";
import { clsx } from "clsx";
import { Check, Copy, Eye, EyeOff, Info } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from "react";
import { useZone } from "@/lib/client/clock-zone";
import { stamp, stampBoth, timeChangesAt, timeText } from "@/lib/client/format";
import { regionLabel } from "@/lib/client/region";
import { Portal, popover, spring } from "./motion";

export const cx = clsx;

type Variant = "primary" | "secondary" | "ghost" | "danger";
// `tip` says what the button does, or why it's disabled. Disabled, it's a Tip (a tap or keyboard focus shows it too);
// enabled, a title, so the button stays the layout's own element.
export function Button({ variant = "secondary", size = "md", className, children, tip, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md"; tip?: string }) {
  const tipId = useId();
  const off = !!tip && !!p.disabled;
  const button = (
    <button
      {...p}
      title={tip && !off ? tip : p.title}
      aria-describedby={off ? tipId : p["aria-describedby"]}
      className={cx(
        // No pointer-events-none when disabled: a title still explains why on hover (Tip turns it off for its own).
        "press inline-flex select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-lg font-medium tracking-[-0.005em]",
        // Touch screens get taller targets.
        size === "sm" ? "h-7 px-2.5 text-xs pointer-coarse:h-9 pointer-coarse:px-3" : "h-9 px-3.5 text-[14px] pointer-coarse:h-10",
        // A disabled primary recedes into the surface instead of turning into a grey slab.
        variant === "primary" && "bg-primary text-primary-fg enabled:hover:bg-primary-hover disabled:bg-panel-3 disabled:text-fg-3",
        variant === "secondary" && "border border-line bg-panel text-fg shadow-card enabled:hover:border-line-strong enabled:hover:bg-panel-2 disabled:opacity-45",
        variant === "ghost" && "text-fg-2 enabled:hover:bg-panel-3 enabled:hover:text-fg disabled:opacity-45",
        variant === "danger" && "border border-down/40 bg-down/8 text-down enabled:hover:border-down/60 enabled:hover:bg-down/14 disabled:opacity-45",
        className,
      )}
    >
      {children}
    </button>
  );
  return off ? (
    <Tip text={tip} id={tipId}>
      {button}
    </Tip>
  ) : (
    button
  );
}

// A short explanation for something that can't take focus itself (a disabled button, a chip): shown on hover, on
// keyboard focus (the wrapper is a tab stop) and on a tap, where a title never shows. Disabled controls inside let the
// pointer through to the wrapper.
export function Tip({ text, children, id, className }: { text?: ReactNode; children: ReactNode; id?: string; className?: string }) {
  const own = useId();
  const tipId = id ?? own;
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const touch = useRef(false);
  // Above the trigger when there's room, else below; kept inside the window.
  useLayoutEffect(() => {
    const b = box.current?.getBoundingClientRect();
    const t = tip.current;
    if (!open || !b || !t) return;
    const above = b.top - t.offsetHeight - 6;
    t.style.left = `${Math.min(Math.max(8, b.left + b.width / 2 - t.offsetWidth / 2), innerWidth - 8 - t.offsetWidth)}px`;
    t.style.top = `${above >= 8 ? above : b.bottom + 6}px`;
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const close = () => setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    addEventListener("pointerdown", away, true);
    addEventListener("scroll", close, true);
    addEventListener("keydown", esc);
    return () => {
      removeEventListener("pointerdown", away, true);
      removeEventListener("scroll", close, true);
      removeEventListener("keydown", esc);
    };
  }, [open]);
  useEffect(() => () => clearTimeout(timer.current), []);
  if (!text) return children;
  const show = (next: boolean, wait = 0) => {
    clearTimeout(timer.current);
    if (wait) timer.current = setTimeout(() => setOpen(next), wait);
    else setOpen(next);
  };
  return (
    <span
      ref={box}
      tabIndex={0}
      aria-describedby={tipId}
      onPointerDown={(e) => (touch.current = e.pointerType !== "mouse")}
      onPointerEnter={(e) => e.pointerType === "mouse" && show(true, 300)}
      onPointerLeave={(e) => e.pointerType === "mouse" && show(false)}
      onClick={() => touch.current && setOpen((o) => !o)}
      onFocus={(e) => e.target.matches(":focus-visible") && show(true)}
      onBlur={() => show(false)}
      className={cx("inline-flex rounded-lg [&_:disabled]:pointer-events-none has-[:disabled]:cursor-not-allowed", className)}
    >
      {children}
      <span id={tipId} hidden>
        {text}
      </span>
      <Portal>
        <AnimatePresence>
          {open && (
            <motion.span
              ref={tip}
              aria-hidden
              {...popover}
              className="pointer-events-none fixed left-0 top-0 z-[110] w-max max-w-[min(20rem,calc(100vw-16px))] rounded-lg border border-line bg-panel px-2.5 py-1.5 text-[12.5px] leading-snug text-fg-2 shadow-float"
            >
              {text}
            </motion.span>
          )}
        </AnimatePresence>
      </Portal>
    </span>
  );
}

// What a page or a section is, one tap or hover away instead of a paragraph above the data.
export function InfoTip({ text, label = "About this page" }: { text: ReactNode; label?: string }) {
  return (
    <Tip text={text} className="flex-none rounded-full p-1 text-fg-3 hover:text-fg-2 pointer-coarse:-m-1.5 pointer-coarse:p-3">
      <Info role="img" aria-label={label} className="size-4" strokeWidth={1.75} />
    </Tip>
  );
}

// An on/off setting that applies at once. Without a visible label, give it an aria-label.
export function Switch({ checked, onChange, label, disabled, className, ...aria }: { checked: boolean; onChange(next: boolean): void; label?: ReactNode; disabled?: boolean; className?: string; "aria-label"?: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)} {...aria} className={cx("inline-flex items-center gap-2 text-[14px] font-medium disabled:opacity-50 pointer-coarse:min-h-10", className)}>
      <span className={cx("relative h-5 w-9 flex-none rounded-full border transition-colors duration-200", checked ? "border-accent bg-accent" : "border-line-strong bg-panel-3")}>
        <motion.span className="absolute left-0.5 top-0.5 size-3.5 rounded-full bg-white shadow" initial={false} animate={{ x: checked ? 16 : 0 }} transition={{ duration: 0.18, ease: "easeOut" }} />
      </span>
      {label}
    </button>
  );
}

export function IconButton({ label, className, children, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button
      {...p}
      aria-label={label}
      title={label}
      className={cx("press grid size-8 flex-none place-items-center rounded-lg text-fg-3 pointer-coarse:size-10 enabled:hover:bg-panel-3 enabled:hover:text-fg disabled:opacity-40", className)}
    >
      {children}
    </button>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded-[5px] border border-line bg-panel-2 px-1.5 py-px font-mono text-[11px] text-fg-3">{children}</kbd>;
}

export function Chip({ children, tone, className, mono }: { children: ReactNode; tone?: "ok" | "warn" | "bad" | "muted" | "accent"; className?: string; mono?: boolean }) {
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1 rounded-md border px-1.5 py-px text-[12px] leading-4",
        mono && "max-w-full font-mono [overflow-wrap:anywhere]", // ids and IAM actions can be wider than a phone
        !tone && "border-line bg-panel-2 text-fg-2",
        tone === "ok" && "border-up/25 bg-up/8 text-up",
        tone === "warn" && "border-degraded/25 bg-degraded/8 text-degraded",
        tone === "bad" && "border-down/25 bg-down/8 text-down",
        tone === "muted" && "border-line bg-transparent text-fg-3",
        tone === "accent" && "border-accent/30 bg-accent-soft text-accent",
        className,
      )}
    >
      {children}
    </span>
  );
}

// The mark: a porcelain tile with a prompt cut into it. Monochrome, so it follows the theme.
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className={cx("size-6 flex-none", className)}>
      <rect width="24" height="24" rx="7" fill="var(--primary)" />
      <path d="M7.5 9l3 3-3 3M12.5 15.5h4" fill="none" stroke="var(--primary-fg)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const fadeEdges = (el: HTMLElement) => {
  el.dataset.fadeStart = String(el.scrollLeft > 1);
  el.dataset.fadeEnd = String(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
};

// Toggles the edge fades of a sideways scroller (see the edge-fade utility) without re-rendering React. `current`
// (the active value) brings the current item into view again whenever it changes — e.g. a tab taken from the URL
// hash after hydration — not only on mount.
export function useEdgeFade<T extends HTMLElement>(current?: unknown) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => fadeEdges(el);
    el.addEventListener("scroll", update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", update);
      ro.disconnect();
    };
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Bring the current item into view (the active tab on a narrow screen).
    const cur = el.querySelector<HTMLElement>("[aria-selected=true], [aria-current=page]");
    if (cur) el.scrollLeft = Math.max(0, cur.offsetLeft - (el.clientWidth - cur.offsetWidth) / 2);
    fadeEdges(el);
  }, [current]);
  return ref;
}

// Segmented control with a sliding indicator. Wider than its place (a phone), it scrolls sideways and fades at the edge
// with more to show, so no caller has to wrap it.
export function Segmented<T extends string>({ value, options, onChange, id, size = "md" }: { value: T; options: { value: T; label: ReactNode }[]; onChange: (v: T) => void; id: string; size?: "sm" | "md" }) {
  const ref = useEdgeFade<HTMLDivElement>(value);
  return (
    <div ref={ref} role="tablist" className="edge-fade no-scrollbar relative isolate inline-flex max-w-full overflow-x-auto overscroll-x-contain rounded-lg border border-line bg-panel-2 p-0.5">
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(o.value)}
            className={cx(
              "group relative flex-none rounded-md font-medium transition-colors duration-200 focus-visible:outline-offset-[-2px]",
              size === "sm" ? "px-2.5 py-1 text-xs pointer-coarse:py-[11px]" : "px-3 py-1.5 text-[14px] pointer-coarse:py-2.5",
              active ? "text-fg" : "text-fg-3 hover:text-fg-2",
            )}
          >
            {active && <motion.span layoutId={`seg-${id}`} className="absolute inset-0 -z-10 rounded-md border border-line bg-panel shadow-card dark:bg-panel-3" transition={spring} />}
            <span className="press-content inline-block whitespace-nowrap">{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}

// Underlined tabs. On narrow screens the row scrolls sideways and fades at the edge with more to show.
export function Tabs<T extends string>({ value, tabs, onChange, id }: { value: T; tabs: { value: T; label: string; badge?: ReactNode }[]; onChange: (v: T) => void; id: string }) {
  const ref = useEdgeFade<HTMLDivElement>(value);
  return (
    <div className="border-b border-line">
      <div ref={ref} role="tablist" className="edge-fade no-scrollbar -mb-px flex gap-1 overflow-x-auto overscroll-x-contain">
        {tabs.map((t) => {
          const active = t.value === value;
          return (
            <button
              key={t.value}
              role="tab"
              aria-selected={active}
              onClick={() => onChange(t.value)}
              className={cx(
                "relative flex-none rounded-md px-3 pb-2.5 pt-1 text-[14px] font-medium transition-colors duration-200 focus-visible:outline-offset-[-2px] pointer-coarse:pb-3 pointer-coarse:pt-2",
                active ? "text-fg" : "text-fg-3 hover:text-fg-2",
              )}
            >
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                {t.label}
                {t.badge}
              </span>
              {active && <motion.span layoutId={`tab-${id}`} className="absolute inset-x-3 bottom-0 h-[1.5px] rounded-full bg-accent" transition={spring} />}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx("skeleton", className)} />;
}

export function Empty({ icon, title, hint }: { icon?: ReactNode; title: string; hint?: ReactNode }) {
  return (
    <div className="grid place-items-center gap-2 py-14 text-center">
      {icon && <div className="mb-1 grid size-10 place-items-center rounded-full border border-line text-fg-3">{icon}</div>}
      <div className="text-sm font-medium text-fg-2">{title}</div>
      {hint && <div className="max-w-sm text-xs leading-relaxed text-fg-3">{hint}</div>}
    </div>
  );
}

// One shared 1s clock for every relative time on screen.
let now = Date.now();
const subs = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
function subscribe(cb: () => void) {
  subs.add(cb);
  timer ??= setInterval(() => {
    now = Date.now();
    subs.forEach((f) => f());
  }, 1000);
  return () => {
    subs.delete(cb);
    if (!subs.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}
export const useNow = () => useSyncExternalStore(subscribe, () => now, () => 0);

// A clock that only moves when asked (R21). `next(now)` names the next moment something on screen turns stale; the
// hook re-renders once then — never every second. undefined = read the time now (right after hydration). The clock
// reads 0 until then, so server and first client render agree.
export function useClockAt(next: (now: number) => number | undefined): number {
  const [t, setT] = useState(0);
  const at = next(t);
  useEffect(() => {
    const wait = at === undefined ? 0 : Math.min(Math.max(0, at - Date.now()), 2_000_000_000);
    const id = setTimeout(() => setT(Date.now()), wait);
    return () => clearTimeout(id);
  }, [at]);
  return t;
}

// The region an environment or resource lives in, shown only when the console watches more than one.
export function RegionBadge({ region, className }: { region?: string; className?: string }) {
  if (!region) return null;
  return (
    <span title={regionLabel(region)} className={cx("inline-flex flex-none items-center rounded-md border border-line px-1.5 py-px font-mono text-[11.5px] leading-4 text-fg-3", className)}>
      {region}
    </span>
  );
}

// Every time in the console: relative for a day ("3h ago"), then the moment ("21 Dec 14:02"), or always the full moment
// with `exact`. In the viewer's chosen zone; the tooltip gives local time and UTC together. Re-renders only when its
// label changes (once a minute at most); digits keep their width, so nothing around it moves.
export function Time({ at, exact, className }: { at: number | string | undefined; exact?: boolean; className?: string }) {
  const zone = useZone();
  const n = useClockAt((now) => (now && !exact ? timeChangesAt(at, now) : undefined));
  const t = typeof at === "string" ? Date.parse(at) : at;
  const known = !!t && Number.isFinite(t);
  return (
    <time suppressHydrationWarning className={cx("tabular-nums", className)} dateTime={known ? new Date(t).toISOString() : undefined} title={n && known ? stampBoth(t) : undefined}>
      {!n ? "—" : exact ? stamp(t, zone) : timeText(t, n, zone)}
    </time>
  );
}
// The name most call sites still use for the same component.
export const TimeAgo = Time;

export function copy(text: string) {
  return navigator.clipboard?.writeText(text);
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      type="button"
      size="sm"
      onClick={async () => {
        await copy(text);
        setDone(true);
        setTimeout(() => setDone(false), 1600);
      }}
    >
      {done ? <Check className="size-3.5" /> : <Copy className="size-3.5" />} {done ? "Copied" : label}
    </Button>
  );
}

// A password or secret field with a show/hide toggle. Hidden again whenever it's remounted; the toggle never submits.
export function PasswordInput({ className, ...input }: Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  const [show, setShow] = useState(false);
  return (
    <span className="relative block w-full min-w-0">
      <input {...input} type={show ? "text" : "password"} className={cx(className, "!pr-10")} />
      <button
        type="button"
        onClick={() => setShow((v) => !v)}
        disabled={input.disabled}
        aria-label={show ? "Hide" : "Show"}
        aria-pressed={show}
        title={show ? "Hide" : "Show"}
        className="absolute inset-y-0 right-0 grid w-10 place-items-center rounded-r-lg text-fg-3 transition-colors hover:text-fg disabled:opacity-40"
      >
        {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
      </button>
    </span>
  );
}
