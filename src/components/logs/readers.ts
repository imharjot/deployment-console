// The two readers behind the log view: LiveReader follows new lines, RangeReader reads a fixed window. Both hold their lines
// in a LogStore and describe them with the same state, so the view draws them the same way. Plain classes without React and
// with the requests passed in, so node --test can run them.
import { binFor } from "../../lib/logplan.ts";
import { countLines, emptyBins } from "../../lib/log-range.ts";
import { LogStore, type QueryState } from "../../lib/logstore.ts";
import type { LogHistogram, LogPage, LogPending, LogProblem, LogRetention, LogWindow } from "../../lib/types.ts";

// What is known about lines older than the ones loaded: there are none, more can be loaded, they are being loaded, the
// browser's buffer is full, the ones in between were let go (trimmed after hours of Live, or cleared), or nothing, because
// the lines on screen are those of the filter before.
export type Older = "none" | "more" | "busy" | "full" | "trimmed" | "cleared" | "unread";

export interface FeedState {
  store: LogStore; // the lines; its content changes without a new object, `version` says when
  version: number;
  phase: "loading" | "ready" | "failed"; // failed: there is nothing to show
  error?: string; // why there is nothing, or why what is shown has stopped growing
  older: Older;
  olderError?: string;
  covered?: LogWindow;
  window?: LogWindow; // a range's fixed moments
  matched?: number;
  problems: LogProblem[];
  quiet: LogPage["quiet"]; // sources without a line: over a whole range, or in what Live has covered
  kept?: LogRetention[]; // a range: services whose log group no longer has its beginning
  note?: string;
  gaps: LogWindow[]; // live: moments that were not read
  everyMs?: number; // live: the pace, when it is slower than usual
  pending?: LogPending; // a query CloudWatch is still working on
  scannedBytes?: number; // what the range's queries read
  histogram?: LogHistogram;
  histogramError?: string;
}

export type Params = Record<string, string>;
export interface Requests {
  tail(params: Params, signal: AbortSignal): Promise<LogPage>;
  older(params: Params, signal: AbortSignal, onPending?: (p: LogPending) => void): Promise<LogPage>; // waits while CloudWatch works
  range(params: Params, signal: AbortSignal, onPending: (p: LogPending) => void): Promise<LogPage>;
  histogram(params: Params, signal: AbortSignal): Promise<LogHistogram>;
}

// CloudWatch takes about a second per thousand lines. The first page fills a screen several times over and is there at once;
// the page behind it is asked for right after, so there is something to scroll and to filter.
const FIRST_LINES = 300, FILL_LINES = 2_000, MORE_LINES = 5_000;
export const POLL_MS = 2_000;
const MAX_BACKOFF_MS = 15_000;

const isAbort = (e: unknown) => (e as { name?: string })?.name === "AbortError";
const said = (e: unknown) => (e instanceof Error ? e.message : String(e));
const NEW_STATE = { version: 0, phase: "loading", older: "none", problems: [], quiet: [], gaps: [] } as const;

abstract class Reader {
  state: FeedState;
  private listeners = new Set<() => void>();
  protected abort = new AbortController();
  protected readonly scope: Params;
  protected readonly ask: Requests;

  constructor(scope: Params, ask: Requests) {
    this.scope = scope;
    this.ask = ask;
    this.state = { ...NEW_STATE, problems: [], quiet: [], gaps: [], store: new LogStore() };
  }

  subscribe = (f: () => void) => {
    this.listeners.add(f);
    return () => void this.listeners.delete(f);
  };
  protected set(patch: Partial<FeedState>) {
    this.state = { ...this.state, ...patch, version: this.state.version + 1 };
    for (const f of this.listeners) f();
  }

  // What is missing, by who said it. The pages of history name what they lack up to the last one, and stop when it could be read
  // after all; what the polls (or the count of a range) say next is no news about that.
  private said: Record<"pages" | "others", LogProblem[]> = { pages: [], others: [] };
  protected problemsAfter(from: "pages" | "others", list: LogProblem[]): LogProblem[] {
    this.said = { ...this.said, [from]: list };
    return merged(this.said.pages, this.said.others);
  }

  // The sources none of whose lines came, over all pages so far: a page speaks only of the stretch it covers. Said only once
  // it is known to be true.
  protected silent: LogPage["quiet"] = [];
  protected abstract silenceIsKnown(older: Older): boolean;
  protected quietAfter(page: Pick<LogPage, "quiet" | "sources">, older: Older, first = false): LogPage["quiet"] {
    const name = (s: { service?: string; container?: string }) => `${s.service}/${s.container ?? ""}`;
    const { services, containers } = this.state.store;
    const wrote = new Set([...page.sources.map(name), ...(first ? [] : services.map((service, i) => name({ service, container: containers[i] })))]);
    const by = new Map([...(first ? [] : this.silent), ...page.quiet].map((q) => [name(q), q]));
    this.silent = [...by].flatMap(([k, q]) => (wrote.has(k) ? [] : [q]));
    return this.silenceIsKnown(older) ? this.silent : [];
  }

  protected abstract olderParams(): Params;
  protected olderCursor: string | null = null;

  // The page before the lines held. The lines on screen stay whatever happens to it.
  async loadOlder(limit = MORE_LINES) {
    const before: Older = this.state.older;
    if (before !== "more" || !this.olderCursor) return;
    const { signal } = this.abort;
    this.set({ older: "busy", olderError: undefined });
    try {
      const page = await this.ask.older({ ...this.olderParams(), cursor: this.olderCursor, limit: String(limit) }, signal);
      // A live view was cleared or trimmed while the page was on its way: what lies between would be missing.
      const now: Older = this.state.older;
      if (signal.aborted || now !== "busy") return;
      const { store } = this.state;
      store.prepend(page.lines, page.sources);
      // The buffer takes what fits. The rest of the page would be skipped for good, so older lines end here.
      const full = page.lines.length > 0 && !store.ts.includes(page.lines[0][0]);
      this.olderCursor = page.older;
      const covered = { from: full ? store.ts[0] : page.covered.from, to: this.state.covered?.to ?? page.covered.to };
      const older = full ? "full" : page.older ? "more" : "none";
      this.set({ older, covered, quiet: this.quietAfter(page, older), problems: this.problemsAfter("pages", page.problems), ...(page.matched !== undefined ? { matched: page.matched } : {}) });
    } catch (e) {
      if (!signal.aborted && !isAbort(e)) this.set({ older: "more", olderError: said(e) });
    }
  }
}

// Problems by source, the latest word of each.
function merged(a: LogProblem[], b: LogProblem[]): LogProblem[] {
  const by = new Map([...a, ...b].map((p) => [`${p.service}/${p.container ?? ""}`, p]));
  return [...by.values()];
}
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export class LiveReader extends Reader {
  private cursor: string | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private asking = false;
  private failures = 0;

  protected olderParams() {
    return this.scope;
  }
  protected silenceIsKnown() {
    return true; // it is shown with the time since when
  }

  // Follows until stop(). Started again, it goes on where it was: the server says which moments it couldn't catch up on.
  start() {
    if (this.running) return;
    this.running = true;
    if (this.abort.signal.aborted) this.abort = new AbortController();
    if (this.state.older === "busy") this.set({ older: "more" });
    void this.tick();
  }
  stop() {
    this.running = false;
    clearTimeout(this.timer);
    this.abort.abort();
    this.asking = false;
  }

  // What of the lines held is shown. Live is filtered here, line by line as they arrive.
  filter(q: Partial<QueryState>) {
    this.state.store.setQuery(q);
    this.set({});
  }

  // Empties the view and keeps following; restore() reads the newest lines again.
  clear() {
    this.state.store.clear();
    this.silent = [];
    this.set({ older: "cleared", covered: undefined, gaps: [], quiet: [], problems: this.problemsAfter("pages", []) });
  }
  restore() {
    const on = this.running;
    this.stop();
    this.cursor = this.olderCursor = null;
    this.state.store.reset();
    this.set({ ...NEW_STATE, problems: [], quiet: [], gaps: [], error: undefined, covered: undefined });
    if (on) this.start();
  }

  // Asks at once instead of at the next turn: after an error, or when the page is looked at again.
  retry() {
    if (!this.running || this.asking) return;
    clearTimeout(this.timer);
    void this.tick();
  }

  private async tick() {
    const { signal } = this.abort;
    const first = this.cursor === null;
    this.asking = true;
    let wait = POLL_MS;
    try {
      const page = await this.ask.tail({ ...this.scope, limit: String(first ? FIRST_LINES : 10_000), ...(this.cursor ? { cursor: this.cursor } : {}) }, signal);
      if (signal.aborted) return;
      this.cursor = page.cursor;
      this.failures = 0;
      if (page.more) wait = 0;
      this.take(page, first);
    } catch (e) {
      if (signal.aborted || isAbort(e)) return;
      this.failures++;
      wait = Math.min(POLL_MS * 2 ** this.failures, MAX_BACKOFF_MS);
      this.set({ phase: first ? "failed" : this.state.phase, error: said(e) });
    }
    this.asking = false;
    if (this.running) this.timer = setTimeout(() => void this.tick(), wait);
  }

  private take(page: LogPage, first: boolean) {
    const { store, quiet, everyMs, problems, error, phase } = this.state;
    const { added, trimmed } = store.append(page.lines, page.sources);
    if (first) {
      this.olderCursor = page.older;
      this.problemsAfter("others", []);
      this.set({
        phase: "ready", error: undefined, problems: this.problemsAfter("pages", page.problems), quiet: this.quietAfter(page, "more", true), note: page.note, covered: page.covered, everyMs: page.everyMs,
        older: page.older ? "more" : "none",
      });
      return void this.loadOlder(FILL_LINES);
    }
    const patch: Partial<FeedState> = { problems: this.problemsAfter("others", page.problems), everyMs: page.everyMs, quiet: this.quietAfter(page, this.state.older) };
    if (page.gap) patch.gaps = [...this.state.gaps, page.gap].slice(-5);
    if (trimmed) {
      this.olderCursor = null;
      patch.older = "trimmed";
      patch.problems = this.problemsAfter("pages", []);
      patch.covered = { from: store.ts[0], to: page.covered.to };
    }
    // Nothing new: the view isn't drawn again.
    const same = !added && !page.gap && !error && phase === "ready" && sameJson([problems, everyMs, quiet], [patch.problems, patch.everyMs, patch.quiet]);
    if (!same) this.set({ ...patch, phase: "ready", error: undefined });
  }
}

export interface RangeAsk {
  key: string; // the range as it was chosen: "the last hour" stays the same range while its moments move on
  window: LogWindow;
  filter: Params; // q and level as the API takes them; empty when nothing is filtered
  preview?: Partial<QueryState>; // the same filter for the lines on screen, until its own arrive
}

export class RangeReader extends Reader {
  private asked: RangeAsk | null = null;

  protected olderParams() {
    return { ...this.scope, ...this.asked!.filter };
  }
  protected silenceIsKnown(older: Older) {
    return older === "none";
  }

  stop() {
    this.abort.abort();
  }

  // Reads a window. A new filter over the same range keeps the lines on screen, filtered here, until its own arrive; another
  // range starts from nothing, because old lines under a new time would be wrong.
  async run(asked: RangeAsk) {
    this.abort.abort();
    this.abort = new AbortController();
    const { signal } = this.abort;
    const keep = this.state.store.size > 0 && this.state.phase !== "failed" && this.asked?.key === asked.key;
    this.asked = asked;
    this.olderCursor = null;
    const { filter, window } = asked;
    const between = { from: String(window.from), to: String(window.to) };
    const filtered = Object.keys(filter).length > 0;
    if (keep && asked.preview) this.state.store.setQuery(asked.preview);
    this.set(keep
      ? { phase: "loading", error: undefined, olderError: undefined, older: "unread", pending: undefined, histogram: undefined, histogramError: undefined, matched: undefined }
      : { ...NEW_STATE, store: new LogStore(), problems: [], quiet: [], gaps: [], window, error: undefined, olderError: undefined, covered: undefined, matched: undefined,
        kept: undefined, note: undefined, pending: undefined, histogram: undefined, histogramError: undefined, scannedBytes: undefined });
    try {
      const page = await this.ask.range(
        { ...this.scope, ...filter, ...between, limit: String(filtered ? MORE_LINES : FIRST_LINES) }, signal, (pending) => !signal.aborted && this.set({ pending }),
      );
      if (signal.aborted) return;
      const store = new LogStore(undefined, undefined, { selected: filtered });
      store.append(page.lines, page.sources);
      this.olderCursor = page.older;
      const older = page.older ? "more" : "none";
      const whole = !page.older && !page.searching?.length;
      this.problemsAfter("others", []);
      this.set({
        phase: "ready", store, window: page.window, covered: page.covered, matched: page.matched ?? (whole ? page.lines.length : undefined), problems: this.problemsAfter("pages", page.problems),
        quiet: this.quietAfter(page, older, true), kept: page.kept, note: page.note, older, pending: undefined, scannedBytes: page.scannedBytes,
        histogramError: undefined, histogram: whole ? countsOf(page) : undefined,
      });
      if (!filtered) void this.loadOlder(FILL_LINES);
      if (whole) return; // every line is here: counting them needs no second query, which CloudWatch would bill
    } catch (e) {
      if (!signal.aborted && !isAbort(e)) this.set({ phase: "failed", error: said(e), pending: undefined });
      return;
    }
    await this.count({ ...this.scope, ...filter, ...between }, signal);
  }

  private async count(params: Params, signal: AbortSignal) {
    try {
      const h = await this.ask.histogram(params, signal);
      if (signal.aborted) return;
      this.set({
        histogram: h, matched: this.state.matched ?? h.matched, problems: this.problemsAfter("others", h.problems),
        scannedBytes: (this.state.scannedBytes ?? 0) + (h.scannedBytes ?? 0),
      });
    } catch (e) {
      if (!signal.aborted && !isAbort(e)) this.set({ histogramError: said(e) });
    }
  }
}

// The bars of a window whose every line is in the page: the same bars the server counts.
export function countsOf(page: Pick<LogPage, "lines" | "window" | "problems">): LogHistogram {
  const { ms } = binFor(page.window.to - page.window.from);
  const bins = emptyBins(page.window, ms);
  countLines(bins, ms, page.lines.map(([ts, , msg]) => ({ ts, msg })));
  return { window: page.window, binMs: ms, bins: [...bins], matched: page.lines.length, problems: page.problems };
}
