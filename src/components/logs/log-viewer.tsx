"use client";
// The log view: services, filter, level and time in one row; what is covered in words and in bars; the lines, oldest to newest.
// Live and a time range are the same view over two readers (readers.ts). What it shows is `view` (view.ts), which the page
// keeps in its URL and a service's panel keeps to itself.
import { AnimatePresence } from "motion/react";
import { Braces, Eraser, Loader2, Maximize2, Minimize2, PanelLeft, RotateCw, SquareTerminal, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import useSWR from "swr";
import { getJson } from "@/lib/client/api";
import { useZone } from "@/lib/client/clock-zone";
import { asOf } from "@/lib/client/format";
import type { UrlWrite } from "@/lib/client/url-state";
import { lineHash } from "@/lib/log-identity";
import type { LogService } from "@/lib/log-services";
import { parseQuery } from "@/lib/logquery";
import { levelOf, type Level, type LogStore } from "@/lib/logstore";
import { last, rangeLabel, widenRange, type TimeRange } from "@/lib/timerange";
import type { LogContext } from "@/lib/types";
import { TimeRangePicker } from "../time-range";
import { Button, IconButton, Segmented, cx } from "../ui";
import { AdvancedQuery } from "./advanced-query";
import { coverageText, keptText, plural, quietText, widerHelps, windowText } from "./coverage";
import { addTerm } from "./detail";
import { ExportMenu } from "./export-menu";
import { Facets } from "./facets";
import { Histogram, barsOf, type Bars } from "./histogram";
import { LineDetail, type OpenLine } from "./line-detail";
import { LogList, type LogListHandle } from "./log-list";
import { QueryBar } from "./query-bar";
import type { SavedLogQuery } from "./saved-queries";
import { ServicePicker, chosenServices, colorOf } from "./service-picker";
import { openLine } from "./static-log";
import { useEscape } from "./use-escape";
import { useFeed, type Feed } from "./use-feed";
import { useNarrow, useThrottled } from "./use-media";
import { DEFAULT_RANGE, MIN_LEVELS, groupName, lineParams, lineRef, requestRange, savedPayload, scopeParams, shortNames, type LineRef, type LogScope, type LogView } from "./view";

const LINK_PAGES = 6; // how many older pages are read to bring a linked line into the list

// The position of a named line in the store, or -1.
function indexOfLine(store: LogStore, l: LineRef): number {
  let n = 0;
  for (let i = store.ts.indexOf(l.ts); i >= 0 && store.ts[i] === l.ts; i++) {
    const s = store.stream[i];
    if (store.streams[s] === l.stream && (!l.group || store.groups[s] === l.group) && lineHash(store.msg[i]) === l.hash && n++ === l.copy) return i;
  }
  return -1;
}

export function LogViewer({ scope, services, view, onView, onServices, onOpenSaved, listProblem, compact, actions, className }: {
  scope: LogScope;
  services: LogService[]; // the environment's, for the picker and for names
  view: LogView;
  onView(change: Partial<LogView>, o?: UrlWrite): void;
  onServices?(ids: string[]): void; // absent where the services are fixed
  onOpenSaved?(q: SavedLogQuery): void;
  listProblem?: ReactNode; // why the list of services is incomplete
  compact?: boolean; // in a panel: no common values, no advanced query
  actions?: ReactNode;
  className?: string;
}) {
  const zone = useZone();
  const narrow = useNarrow();
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<LogListHandle>(null);
  const input = useRef<HTMLInputElement>(null);
  const [full, setFull] = useState(false);
  const [values, setValues] = useState(false);
  const [raw, setRaw] = useState(false);
  const live = !view.range;
  const advanced = !compact && view.query !== null;

  const parsed = useMemo(() => parseQuery(view.q), [view.q]);
  const compiled = parsed.ok ? parsed.q : null;
  const broken = parsed.ok ? undefined : parsed.error; // a filter from a link that can't be read: nothing is shown as if it were its result
  const feed = useFeed(scope, view, compiled, !advanced && !broken);
  const { state } = feed;
  const { store, version } = state;
  const filtered = !!view.q || view.level > 0;

  // ---------- services ----------
  const ids = useMemo(() => (scope.services ? chosenServices(scope.services, services) : []), [scope, services]);
  const nameOf = useCallback((id: string) => services.find((s) => s.id === id)?.name ?? id, [services]);
  // Colours follow the list of services, not the choice: leaving one out doesn't repaint the others.
  // One service that writes from several containers is told apart by those.
  const places = store.containers.length;
  const tag = useMemo(() => {
    void places;
    if (ids.length < 2) {
      const names = [...new Set([...(services.find((s) => s.id === ids[0])?.containers ?? []).map((c) => c.name), ...store.containers.filter((c) => c !== undefined)])];
      if (new Set(store.containers).size < 2) return undefined;
      return (source: number) => {
        const name = store.containers[source] ?? store.services[source] ?? "";
        return { name, color: colorOf(names, name) };
      };
    }
    const order = services.length ? services.map((s) => s.id) : ids;
    const short = shortNames(ids.map(nameOf));
    const of = new Map(ids.map((id, i) => [id, { name: short[i], color: colorOf(order, id) }]));
    return (source: number) => {
      const id = store.services[source] ?? "";
      const container = store.containers[source];
      // Two services that write to one place: "a, b".
      return { ...(of.get(id) ?? { name: id, color: "var(--text-3)" }), title: [nameOf(id), container !== id && container].filter(Boolean).join(" / ") };
    };
  }, [ids, services, store, places, nameOf]);
  const slow = useThrottled(version, 1_000);
  const errors = useMemo(() => {
    void slow;
    const out = new Map<string, number>();
    for (let i = 0; i < store.size; i++) if (store.level[i] >= 5) out.set(store.services[store.stream[i]] ?? "", (out.get(store.services[store.stream[i]] ?? "") ?? 0) + 1);
    return out;
  }, [store, slow]);

  // ---------- time ----------
  const [zooms, setZooms] = useState<{ to: TimeRange | null; at: string }[]>([]); // where each look closer came from
  const now = JSON.stringify(view.range);
  const zoom = zooms.at(-1)?.at === now ? zooms.at(-1) : undefined;
  const look = (range: TimeRange) => {
    setZooms((z) => [...(z.at(-1)?.at === now ? z : []), { to: view.range, at: JSON.stringify(range) }]);
    onView({ range }, { push: true });
  };
  const back = zoom && {
    label: zoom.to ? rangeLabel(zoom.to, zone === "utc") : "Live",
    onClick: () => {
      setZooms((z) => z.slice(0, -1));
      onView({ range: zoom.to });
    },
  };
  const bars = useBars(feed, live);

  // ---------- the open line ----------
  const { line } = view;
  const at = useMemo(() => {
    void version;
    return line ? indexOfLine(store, line) : -1;
  }, [store, version, line]);
  const selected = at >= 0 ? store.id[at] : null;
  const settled = state.phase !== "loading";
  const linked = useLinkedLine(scope, line && at < 0 && settled ? line : null);
  const open: OpenLine | null = at >= 0 ? openLine(store, at) : (linked.line ?? null);
  const onOpen = useCallback(
    (id: number, moved?: boolean) => {
      const l = openLine(store, store.indexOf(id));
      onView({ line: lineRef(l) }, { push: !line && !moved });
    },
    [store, onView, line],
  );
  const close = useCallback(() => {
    onView({ line: null });
    list.current?.focus();
  }, [onView]);
  useEscape(root, !!line, close);
  useEffect(() => {
    if (selected !== null) list.current?.reveal(selected);
  }, [selected]);
  // A linked line further back than the first page: read on until it is in the list.
  const pages = useRef({ line, left: LINK_PAGES });
  const { loadOlder } = feed;
  useEffect(() => {
    if (pages.current.line !== line) pages.current = { line, left: LINK_PAGES };
    if (live || !line || at >= 0 || state.older !== "more" || filtered || line.ts > (state.covered?.from ?? 0) || !pages.current.left) return;
    pages.current.left--;
    loadOlder();
  }, [live, line, at, state.older, state.covered, filtered, loadOlder]);

  // ---------- keyboard ----------
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const t = e.target as Element | null;
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || t?.closest?.("input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      input.current?.focus();
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);
  useEscape(root, full && !line, useCallback(() => setFull(false), []));

  const addToFilter = useCallback((term: string) => onView({ q: addTerm(view.q, term) }), [onView, view.q]);
  const clearFilters = () => onView({ q: "", level: 0 });

  // ---------- the advanced query's text ----------
  // Kept while the page is open, also while the query is closed or the services change; `of` is what the URL held when it was
  // typed, so that a query a link or Back brings is shown instead.
  const [typed, setTyped] = useState<{ text: string; of: string | null }>({ text: "", of: null });
  const text = typed.of === view.query ? typed.text : view.query || typed.text;
  const closeAdvanced = () => {
    setTyped({ text, of: null });
    onView({ query: null });
  };

  const saving = savedPayload(scope, view);

  return (
    <div
      ref={root}
      className={cx(
        // No ligatures: a filter's >= must not turn into one sign.
        "flex min-h-0 flex-col overflow-hidden border border-line bg-panel [font-variant-ligatures:none]",
        full ? "fixed inset-0 z-[60] border-0 pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)]" : cx("h-full rounded-2xl", className),
      )}
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-2.5 py-2 md:px-3">
        {onServices && (
          <ServicePicker services={services} chosen={scope.services ?? []} group={scope.group && groupName(scope.group)} onChange={onServices} errors={errors} problem={listProblem} />
        )}
        {!advanced && (
          <>
            <QueryBar className="max-lg:order-last max-lg:basis-full" value={view.q} onApply={(q) => onView({ q })} live={live} inputRef={input} saving={saving} onOpenSaved={(s) => (onOpenSaved ? onOpenSaved(s) : onView({ q: s.payload.query, level: 0 }))} />
            <div className="max-md:order-last"><Segmented id={compact ? "panel-log-level" : "log-level"} value={String(view.level)} onChange={(v) => onView({ level: Number(v) as Level })} options={MIN_LEVELS.map((l) => ({ value: String(l.level), label: l.label }))} /></div>
          </>
        )}
        <TimeRangePicker
          className="ml-auto max-md:max-w-[50%]"
          value={view.range ?? DEFAULT_RANGE}
          onChange={(range) => onView({ range })}
          problem={view.problem}
          live={advanced ? undefined : { on: live, onChange: (on) => on && onView({ range: null }) }}
        />
      </div>

      {advanced ? (
        <AdvancedQuery key={JSON.stringify(scopeParams(scope))} scope={scope} range={view.range ?? DEFAULT_RANGE} q={view.q} level={view.level} text={text} onText={(t) => setTyped({ text: t, of: view.query })} onRun={() => onView({ query: text })} onClose={closeAdvanced} />
      ) : (
        <>
          <div className="flex min-h-10 items-center gap-2 border-b border-line px-3 py-1 text-[13px]">
            <Status feed={feed} live={live} services={ids.length} filtered={filtered} broken={!!broken} onClear={clearFilters} />
            <div className="-mr-1.5 ml-auto flex flex-none items-center">
              {actions}
              {live
                ? <IconButton label="Clear the lines and keep following" disabled={!store.size} onClick={feed.clear}><Eraser className="size-4" /></IconButton>
                : <IconButton label="Read this range again" disabled={!settled} onClick={feed.refresh}><RotateCw className="size-4" /></IconButton>}
              {!compact && <IconButton label="Common values" aria-pressed={values} onClick={() => setValues((v) => !v)} className={values ? "text-accent" : ""}><PanelLeft className="size-4" /></IconButton>}
              <IconButton label={raw ? "Show the lines readable" : "Show the lines as they were written"} aria-pressed={raw} onClick={() => setRaw((r) => !r)} className={raw ? "text-accent" : ""}><Braces className="size-4" /></IconButton>
              <ExportMenu store={store} name={scope.group ? groupName(scope.group) : `${scope.env}-${scope.services!.join("-")}`} />
              {!compact && <IconButton label="Advanced query" onClick={() => onView({ query: "", line: null }, { push: true })} className="max-sm:hidden"><SquareTerminal className="size-4" /></IconButton>}
              <IconButton label={full ? "Leave full screen (Esc)" : "Full screen"} onClick={() => setFull((f) => !f)} className="max-sm:hidden">{full ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}</IconButton>
            </div>
          </div>
          <Histogram
            data={bars}
            waiting={!broken && state.phase !== "failed" && (state.phase === "loading" || (!live && !state.histogram && !state.histogramError))}
            failed={state.histogramError}
            onRange={(from, to) => look({ kind: "between", from, to })}
            back={back}
            height={compact || narrow ? 36 : 52}
          />
          <Notices feed={feed} live={live} filtered={filtered} nameOf={nameOf} onRange={look} />
          <div className="relative flex min-h-0 flex-1">
            {values && <Facets store={store} version={version} onClose={() => setValues(false)} onAdd={(t) => (addToFilter(t), narrow && setValues(false))} className={narrow ? "absolute inset-y-0 left-0 z-20 w-[min(300px,86%)] shadow-float" : undefined} />}
            <LogList
              ref={list}
              store={store}
              version={version}
              pretty={!raw}
              ranges={compiled?.matchRanges}
              tag={tag}
              selected={selected}
              onOpen={onOpen}
              onReachTop={state.older === "more" && !state.olderError ? loadOlder : undefined}
              head={<Head feed={feed} live={live} onRange={() => onView({ range: last(1440) })} />}
              empty={<Nothing feed={feed} view={view} broken={broken} nameOf={nameOf} onView={onView} onClear={clearFilters} />}
            />
            <AnimatePresence>
              {line && open && (
                <LineDetail
                  key="line"
                  line={open}
                  scope={scope}
                  onTerm={addToFilter}
                  onRequest={(term) => onView({ q: term, level: 0, range: requestRange(view.range, line.ts) }, { push: true })}
                  onClose={close}
                />
              )}
            </AnimatePresence>
            {line && !open && linked.error && (
              <div className="absolute inset-x-3 top-3 z-20 flex items-center justify-between gap-3 rounded-lg border border-line bg-panel px-3 py-2 text-[13px] shadow-float">
                <span><TriangleAlert className="mr-1.5 inline size-3.5 text-degraded" />The linked line couldn&apos;t be opened: {linked.error}</span>
                <Button size="sm" onClick={close}>Close</Button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// A line that isn't among the ones loaded (a link, or it was let go meanwhile), read by its name.
function useLinkedLine(scope: LogScope, line: LineRef | null): { line?: OpenLine; error?: string } {
  const url = line && `/api/logs/context?${new URLSearchParams({ ...scopeParams(scope), ...lineParams(line), limit: "1" })}`;
  const { data, error } = useSWR<LogContext>(url, (u: string) => getJson<LogContext>(u), { revalidateOnFocus: false, revalidateIfStale: false, shouldRetryOnError: false });
  return useMemo(() => {
    if (!line) return {};
    if (error) return { error: (error as Error).message };
    if (!data) return {};
    if (data.anchor === null) return { error: "CloudWatch no longer has it." };
    const [ts, s, msg] = data.lines[data.anchor];
    const { stream, group, service } = data.sources[s];
    return { line: { ts, msg, stream, group, service, level: levelOf(msg), copy: line.copy } };
  }, [line, data, error]);
}

// Live has the bars of the lines it holds; a range has those of all its lines, which the server counted.
function useBars({ state }: Feed, live: boolean): Bars | null {
  const { store, histogram } = state;
  const tick = useThrottled(state.version, 400); // a busy service changes many times a second
  return useMemo(() => {
    void tick;
    if (!live) return histogram ? barsOf(histogram) : null;
    const h = store.histogram(100);
    if (!h) return null;
    const step = Math.max(1, (h.t1 - h.t0) / h.err.length);
    return { window: { from: h.t0, to: h.t1 }, bars: h.err.map((error, i) => ({ t: h.t0 + i * step, error, warn: h.warn[i], other: h.other[i] })) };
  }, [live, histogram, store, tick]);
}

function Status({ feed: { state, refresh }, live, services, filtered, broken, onClear }: { feed: Feed; live: boolean; services: number; filtered: boolean; broken: boolean; onClear(): void }) {
  const zone = useZone();
  if (broken) {
    return <div role="status" className="flex items-center gap-2.5 text-fg-2"><TriangleAlert className="size-3.5 flex-none text-degraded" />Nothing is read: the filter can&apos;t be used<button onClick={onClear} className="text-accent hover:underline pointer-coarse:py-1.5">Clear filters</button></div>;
  }
  const { store, phase, pending, error } = state;
  const busy = phase === "loading", hidden = store.size - store.visibleCount;
  const text = coverageText({ live, services, loaded: store.size, matched: state.matched, covered: state.covered, window: state.window, older: state.older, failed: state.problems.length, deleted: !!state.kept }, undefined, zone);
  return (
    <div role="status" className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 tabular-nums text-fg-2">
      {live && !busy && !error && <span className="dot !size-2 flex-none" data-anim="pulse" style={{ "--dot": "var(--up)" } as React.CSSProperties} />}
      {busy && <Loader2 className="size-3.5 flex-none animate-spin text-fg-3" />}
      {error && <TriangleAlert className="size-3.5 flex-none text-down" />}
      {error ? (
        <span className="text-down">{live && store.size ? `Live stopped: ${error}. Trying again; the lines so far stay.` : error}</span>
      ) : busy ? (
        <span>{pending?.queued ? `Waiting for other searches to finish, ${Math.round(pending.elapsedMs / 1000)} s…` : pending ? `CloudWatch is searching, ${Math.round(pending.elapsedMs / 1000)} s${pending.scannedRecords ? `, ${plural(pending.scannedRecords, "line")} read` : ""}…` : live ? "Reading the newest lines…" : "Reading the range…"}</span>
      ) : (
        <span>{text.join(" · ")}</span>
      )}
      {error && <button onClick={refresh} className="text-accent hover:underline">Try now</button>}
      {filtered && !busy && !error && (
        <span className="text-fg-3">
          {hidden > 0 ? `${plural(hidden, "line")} hidden by the filters` : live ? "" : "only lines that pass the filters"}{" "}
          <button onClick={onClear} className="text-accent hover:underline pointer-coarse:py-1.5">Clear filters</button>
        </span>
      )}
    </div>
  );
}

// What is missing or worth knowing, one line each: a source that failed, moments Live didn't catch, the reader's note.
function Notices({ feed: { state }, live, filtered, nameOf, onRange }: { feed: Feed; live: boolean; filtered: boolean; nameOf(id: string): string; onRange(r: TimeRange): void }) {
  const zone = useZone();
  const { problems, gaps, note, everyMs, quiet, kept, store, covered } = state;
  const row = "flex items-baseline gap-2 px-3 py-1";
  const some = problems.length > 0 || gaps.length > 0 || note || kept || everyMs || (quiet.length > 0 && store.size > 0);
  if (!some || state.phase === "failed") return null;
  return (
    <ul className="max-h-28 flex-none overflow-y-auto border-b border-line text-[13px] text-fg-2">
      {problems.map((p) => (
        <li key={`${p.service}/${p.container}`} className={cx(row, "text-degraded")}><TriangleAlert className="size-3.5 flex-none self-center" />{nameOf(p.service)}{p.container ? ` / ${p.container}` : ""} is missing: {p.message}</li>
      ))}
      {gaps.map((g) => (
        <li key={g.from} className={row}>
          <TriangleAlert className="size-3.5 flex-none self-center text-degraded" />Not read: {windowText(g, undefined, zone)}
          <button className="text-accent hover:underline" onClick={() => onRange({ kind: "between", from: g.from, to: Math.max(g.to, g.from + 1_000) })}>Read it</button>
        </li>
      ))}
      {note && <li className={row}>{note}</li>}
      {kept && keptText(kept, nameOf, undefined, zone).map((t) => <li key={t} className={row}>{t}</li>)}
      {everyMs && <li className={row}>New lines come every {Math.round(everyMs / 1000)} seconds: CloudWatch limits how often logs may be read.</li>}
      {quiet.length > 0 && store.size > 0 && <li className={cx(row, "text-fg-3")}>{quietText(quiet, nameOf, live ? { since: covered?.from } : { filtered }, undefined, zone)}</li>}
    </ul>
  );
}

// The row above the oldest line: more of them, or why there are none.
function Head({ feed: { state, loadOlder, restore }, live, onRange }: { feed: Feed; live: boolean; onRange(): void }) {
  const link = "text-accent hover:underline pointer-coarse:py-1.5";
  switch (state.older) {
    case "busy": return <><Loader2 className="size-3 animate-spin" /> reading older lines…</>;
    case "more": return <>{state.olderError && <span className="truncate text-down">{state.olderError}</span>}<button className={link} onClick={loadOlder}>{state.olderError ? "Try again" : "Load older lines"}</button></>;
    case "full": return <>the browser holds no more lines{live && <button className={link} onClick={onRange}>choose a time range</button>}</>;
    case "trimmed": return <>older lines were let go to save memory<button className={link} onClick={onRange}>choose a time range</button></>;
    case "unread": return null;
    case "cleared": return <>cleared<button className={link} onClick={restore}>show the lines again</button></>;
    default: return live ? <>the first line CloudWatch has</> : <>the start of the range</>;
  }
}

// No line on screen: why, and the next step.
function Nothing({ feed, view, broken, nameOf, onView, onClear }: { feed: Feed; view: LogView; broken?: string; nameOf(id: string): string; onView(v: Partial<LogView>): void; onClear(): void }) {
  const zone = useZone();
  const { state } = feed;
  const { store, covered, window: w, phase } = state;
  const live = !view.range, wide = view.range && widenRange(view.range), wider = wide && widerHelps(wide, state.kept, state.quiet) ? wide : undefined;
  const busy = phase === "loading";
  if (busy && !broken) return <span className="flex items-center gap-2 text-[13px] text-fg-3"><Loader2 className="size-3.5 animate-spin" />{state.pending ? "searching the whole range…" : "reading lines…"}</span>;
  const text = broken ? `This filter can't be read: ${broken}`
    : phase === "failed" ? `The logs couldn't be read. ${state.error}`
    : live && store.size ? `None of the ${plural(store.size, "line")}${covered ? ` since ${asOf(covered.from, undefined, zone)}` : ""} pass the filters. New ones that do appear here.`
    : live && state.older === "cleared" ? "Cleared. New lines appear here."
    : live ? "No lines yet. New ones appear here."
    : view.q || view.level ? `No line passes the filters in ${w ? windowText(w, undefined, zone) : "this range"}.` : `No lines in ${w ? windowText(w, undefined, zone) : "this range"}.`;
  return (
    <div className="flex max-w-md flex-col items-center gap-3 text-center text-[13.5px] text-fg-2">
      <p>{text}</p>
      {!store.size && state.quiet.length > 0 && phase === "ready" && <p className="text-[13px] text-fg-3">{quietText(state.quiet, nameOf, live ? { since: covered?.from } : { filtered: !!view.q || view.level > 0 }, undefined, zone)}</p>}
      <div className="flex flex-wrap justify-center gap-2">
        {phase === "failed" && !broken && <Button size="sm" variant="primary" onClick={feed.refresh}>Try again</Button>}
        {!broken && live && phase === "ready" && (view.q || view.level) ? <Button size="sm" variant="primary" onClick={() => onView({ range: last(1440) })}>Search the last 24 hours</Button> : null}
        {!broken && live && (state.older === "more" || state.older === "busy") && <Button size="sm" disabled={state.older === "busy"} onClick={feed.loadOlder}>{state.older === "busy" && <Loader2 className="size-3 animate-spin" />}Load older lines</Button>}
        {live && state.older === "cleared" && <Button size="sm" onClick={feed.restore}>Show the lines again</Button>}
        {!live && !broken && phase === "ready" && state.older !== "more" && wider && <Button size="sm" variant="primary" onClick={() => onView({ range: wider })}>{wider.kind === "last" ? rangeLabel(wider) : "Look twice as wide"}</Button>}
        {!live && !broken && state.older === "more" && <Button size="sm" variant="primary" onClick={feed.loadOlder}>Search further back</Button>}
        {(view.q || view.level > 0) && <Button size="sm" onClick={onClear}>Clear filters</Button>}
      </div>
    </div>
  );
}
