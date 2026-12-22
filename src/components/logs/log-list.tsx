"use client";
// The lines, oldest to newest. Only the rows on screen exist in the page, so 100,000 lines scroll like 100. Rows have a fixed
// height, which keeps that to arithmetic. The view stays on the line it shows: when older lines arrive above it, old ones are
// let go or the filter changes, the same line stays where it was. At the end it follows new lines.
import { AnimatePresence, motion } from "motion/react";
import { ArrowDown } from "lucide-react";
import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { clock, lineDay, needsDay, stampBoth } from "@/lib/client/format";
import { useZone, type Zone } from "@/lib/client/clock-zone";
import { prettyLine, type Level, type LogStore } from "@/lib/logstore";
import { cx } from "../ui";
import { useNarrow } from "./use-media";

// Phones get a slightly larger font and row, and long lines scroll sideways inside the list (time and level pinned).
const ROW = 20, ROW_NARROW = 22;
const HEAD = 36; // the row above the oldest line
const OVERSCAN = 15;
const MAX_RENDER_CHARS = 1500; // a 1 MB log line must not become a 1 MB DOM text node

const LEVEL_TAG = ["   ", "TRC", "DBG", "INF", "WRN", "ERR", "FTL"];
const LEVEL_CLASS = ["text-fg-3", "text-fg-3", "text-fg-3", "text-[var(--deploying)]", "text-degraded", "text-down", "text-down font-semibold"];
export const levelText = (l: Level) => (l >= 5 ? "text-down" : l === 4 ? "text-degraded" : "text-fg");

export type Ranges = (text: string) => [number, number][]; // where a filter matches in a text
export interface ServiceTag {
  name: string;
  title?: string; // when the name leaves something out
  color: string;
}

export interface LogListHandle {
  focus(): void;
  reveal(id: number): void; // scrolls to a line that isn't on screen
}

// A text with the filter's matches marked. Cut by position, so the text itself is never changed.
export function Marked({ text, ranges }: { text: string; ranges?: Ranges }) {
  const found = ranges?.(text);
  if (!found?.length) return text;
  const out: ReactNode[] = [];
  let end = 0;
  for (const [a, b] of found) {
    out.push(text.slice(end, a), <mark key={a} className="hl">{text.slice(a, b)}</mark>);
    end = b;
  }
  return [...out, text.slice(end)];
}

// Selection tints are layered over the list's background so that a pinned time stays opaque.
const SELECTED = "![background:linear-gradient(var(--log-sel),var(--log-sel)),var(--log-bg)]";

interface RowProps {
  store: LogStore; i: number; id: number; top: number; height: number; narrow: boolean; pretty: boolean; day: boolean; zone: Zone; level: Level;
  selected: boolean; ranges?: Ranges; tag?: (source: number) => ServiceTag | undefined; onOpen(id: number): void;
}
const Row = memo(function Row({ store, i, id, top, height, narrow, pretty, day, zone, level, selected, ranges, tag, onOpen }: RowProps) {
  const raw = pretty ? prettyLine(store.msg[i]) : store.msg[i];
  const text = raw.length > MAX_RENDER_CHARS ? `${raw.slice(0, MAX_RENDER_CHARS)} …(+${raw.length - MAX_RENDER_CHARS} chars)` : raw;
  const from = tag?.(store.stream[i]);
  const time = clock(store.ts[i], zone);
  return (
    <div
      id={`log-${id}`}
      role="option"
      aria-selected={selected}
      className={cx("log-row flex cursor-default gap-3 bg-[var(--log-bg)] font-mono", narrow ? "pr-4 text-[13.5px]" : "px-3 text-[13px]", selected && SELECTED)}
      // Narrow rows are as wide as their text (the list scrolls sideways), so they drop size containment.
      style={narrow ? { position: "absolute", top, left: 0, minWidth: "100%", height, lineHeight: `${height}px`, contain: "layout style", overflow: "visible" } : { position: "absolute", top, left: 0, right: 0 }}
      onClick={() => !window.getSelection()?.toString() && onOpen(id)}
    >
      <span className={cx("flex flex-none select-none gap-3", narrow && "sticky left-0 z-[1] pl-3 pr-1 [background:inherit]")}>
        {/* The full time costs more to write than the rest of the row: only for the row pointed at. */}
        <span className="tabular-nums text-fg-3" onMouseEnter={(e) => (e.currentTarget.title = stampBoth(store.ts[i]))}>{day && `${lineDay(store.ts[i], zone)} `}{narrow ? time.split(".")[0] : time}</span>
        <span className={cx("w-7", LEVEL_CLASS[level])}>{LEVEL_TAG[level]}</span>
      </span>
      {from && (
        <span className={cx("flex flex-none select-none items-center gap-1.5 text-fg-2", narrow ? "w-20" : "w-28")} title={[from.title, store.streams[store.stream[i]]].filter(Boolean).join(" · ")}>
          <span className="size-1.5 flex-none rounded-full" style={{ background: from.color }} /><span className="truncate">{from.name}</span>
        </span>
      )}
      <span className={cx(narrow ? "flex-none" : "min-w-0 flex-1 truncate", levelText(level))}><Marked text={text} ranges={ranges} /></span>
    </div>
  );
});

export function LogList({ store, version, head, empty, pretty = true, ranges, tag, selected = null, onOpen, onReachTop, ref }: {
  store: LogStore;
  version: number; // changes whenever the store's content does
  head?: ReactNode; // the row above the oldest line
  empty?: ReactNode;
  pretty?: boolean;
  ranges?: Ranges;
  tag?: (source: number) => ServiceTag | undefined;
  selected?: number | null; // the id of the open line
  onOpen(id: number, moved?: boolean): void; // moved: the open line changed with an arrow key
  onReachTop?: () => void;
  ref?: Ref<LogListHandle>;
}) {
  const box = useRef<HTMLDivElement>(null);
  const narrow = useNarrow();
  const zone = useZone();
  const rowH = narrow ? ROW_NARROW : ROW;
  const headH = head ? HEAD : 0;
  const count = store.visibleCount;
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(400);
  const [follow, setFollow] = useState(true);
  const [cursor, setCursor] = useState<number | null>(null); // where the arrow keys are while no line is open
  const anchor = useRef<{ store: LogStore; id: number; ts: number; offset: number } | null>(null); // the line at the top of the view
  const frame = useRef(0);
  const [atEnd, setAtEnd] = useState(true);

  // Reads where the view is: the line at its top, and whether the newest one is on screen.
  const look = useCallback(() => {
    const el = box.current;
    if (!el) return;
    setScrollTop(el.scrollTop);
    const row = Math.min(store.visibleCount - 1, Math.max(0, Math.floor((el.scrollTop - headH) / rowH)));
    if (row >= 0) {
      const i = store.lineAt(row);
      anchor.current = { store, id: store.id[i], ts: store.ts[i], offset: el.scrollTop - headH - row * rowH };
    }
    const end = el.scrollHeight - el.scrollTop - el.clientHeight < rowH * 2;
    setAtEnd(end);
    // A short list is always at its end: that says nothing about where someone wants to be once it is long again.
    if (el.scrollHeight > el.clientHeight + 1) setFollow(end);
  }, [store, rowH, headH]);

  const scrollToRow = useCallback((row: number, middle: boolean) => {
    const el = box.current;
    if (!el || row < 0) return;
    const y = headH + row * rowH;
    if (middle) el.scrollTop = y - el.clientHeight / 2;
    else if (y < el.scrollTop) el.scrollTop = y;
    else if (y + rowH > el.scrollTop + el.clientHeight) el.scrollTop = y + rowH - el.clientHeight;
  }, [headH, rowH]);

  useImperativeHandle(ref, () => ({
    focus: () => box.current?.focus({ preventScroll: true }),
    reveal(id) {
      const el = box.current, row = store.rowOf(id), y = headH + row * rowH;
      if (el && row >= 0 && (y < el.scrollTop || y + rowH > el.scrollTop + el.clientHeight)) scrollToRow(row, true);
    },
  }));

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setHeight(e.contentRect.height));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // After every change: at the end, stay at the end; elsewhere, keep the line at the top of the view where it was.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (follow) {
      el.scrollTop = el.scrollHeight;
      store.markSeen();
      return;
    }
    const a = anchor.current;
    if (!a || !store.visibleCount) return;
    const row = a.store === store ? store.rowOf(a.id) : -1;
    const y = headH + (row >= 0 ? row : store.rowAtTime(a.ts)) * rowH + a.offset;
    if (Math.abs(y - el.scrollTop) >= 1) el.scrollTop = y;
  }, [version, store, follow, rowH, headH, height]);

  const onScroll = () => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      look();
      if (box.current && box.current.scrollTop < rowH * 10) onReachTop?.();
    });
  };
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const current = selected ?? cursor;
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey || !count) return;
    if (e.key === "Enter" && current !== null && store.rowOf(current) >= 0) return onOpen(current);
    const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const at = current === null ? -1 : store.rowOf(current);
    const lastSeen = Math.min(count - 1, Math.floor(((box.current?.scrollTop ?? 0) + height - headH) / rowH) - 1);
    const row = at < 0 ? Math.max(0, lastSeen) : Math.min(count - 1, Math.max(0, at + step));
    const id = store.id[store.lineAt(row)];
    if (selected !== null) onOpen(id, true);
    else setCursor(id);
    scrollToRow(row, false);
  };
  const open = useCallback((id: number) => (setCursor(id), onOpen(id)), [onOpen]);

  // A changed filter shrinks the list a frame before the browser reports the new position: stay inside the content.
  const top = Math.min(scrollTop, Math.max(0, headH + count * rowH - height));
  const start = Math.max(0, Math.floor((top - headH) / rowH) - OVERSCAN);
  const end = Math.min(count, Math.ceil((top - headH + height) / rowH) + OVERSCAN);
  // The day is on every row as soon as the lines aren't all from one day, or that day isn't today.
  const day = count > 0 && needsDay(store.ts[store.lineAt(0)], store.ts[store.lineAt(count - 1)], undefined, zone);
  const rows: ReactNode[] = [];
  for (let r = start; r < end; r++) {
    const i = store.lineAt(r), id = store.id[i];
    rows.push(
      <Row key={id} store={store} i={i} id={id} top={headH + r * rowH} height={rowH} narrow={narrow} pretty={pretty} day={day} zone={zone} level={store.levelAt(i)} selected={current === id} ranges={ranges} tag={tag} onOpen={open} />,
    );
  }
  const unseen = follow || atEnd ? 0 : store.unseen;
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      <div
        ref={box}
        role="listbox"
        aria-label="Log lines"
        aria-activedescendant={current !== null ? `log-${current}` : undefined}
        tabIndex={0}
        onScroll={onScroll}
        onKeyDown={onKeyDown}
        className={cx("relative min-h-0 flex-1 overflow-y-auto bg-[var(--log-bg)] outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--accent)]", narrow ? "overflow-x-auto overscroll-x-contain" : "overflow-x-hidden")}
        style={{ overflowAnchor: "none" }}
      >
        <div style={{ height: count ? headH + count * rowH : "100%", position: "relative" }}>
          {count > 0 && head && <div className="sticky left-0 flex w-full items-center justify-center gap-2 px-3 text-[12.5px] text-fg-3" style={{ height: HEAD, maxWidth: "100vw" }}>{head}</div>}
          {rows}
          {count === 0 && <div className="grid h-full place-items-center p-4">{empty}</div>}
        </div>
      </div>
      <AnimatePresence>
        {unseen > 0 && (
          <motion.button
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 10 }}
            onClick={() => setFollow(true)}
            className="press absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-[13px] font-medium text-primary-fg shadow-float hover:bg-primary-hover pointer-coarse:py-2.5"
          >
            <ArrowDown className="size-3.5" /> {unseen.toLocaleString()} new line{unseen === 1 ? "" : "s"}
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  );
}
