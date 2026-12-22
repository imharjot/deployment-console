// Client-side log buffer for the viewer: parallel arrays, so React never holds lines in state. One store holds one result
// (the live tail, or one search); a new search gets a new store or reset(), never the last one's leftovers.
//
// Bounded twice: by lines (default 200k) and by bytes (64 MB, 16 MB on devices reporting ≤ 4 GB of memory). Old lines drop
// in batches so a busy service can stream for hours without growing: 200k lines of 2 KB JSON would otherwise be 800 MB.
// A line is kept whole, however long (CloudWatch's limit is 1 MB), so a filter sees what a range search sees; whoever
// draws it cuts it.
//
// Every line has an id that never changes and is never reused: select, scroll to and key rows by it, not by position,
// because positions move when older or late lines arrive. Readers overlap on purpose, so a line that is already held is
// recognised by its stream, time, text and how many times that repeats, and is not added twice.
import { continuesLine, LEVELS, levelOf, passesMin, type Level } from "./loglevel.ts";
import type { Compiled } from "./logquery.ts";
import type { LogLine } from "./types.ts";

export { prettyLine } from "./logpretty.ts";
export { LEVELS, levelOf, type Level };

export interface QueryState {
  q: Compiled | null;
  minLevel: Level;
  range: [number, number] | null; // time window from the histogram brush
  mode: "filter" | "highlight";
}
const NO_QUERY: QueryState = { q: null, minLevel: 0, range: null, mode: "filter" };

// What a line costs in memory, roughly: UTF-16 text plus its slots in the parallel arrays.
export const lineBytes = (m: string) => m.length * 2 + 40;
export function defaultMaxBytes(): number {
  const mem = typeof navigator === "undefined" ? undefined : (navigator as { deviceMemory?: number }).deviceMemory;
  return typeof mem === "number" && mem <= 4 ? 16 * 1024 * 1024 : 64 * 1024 * 1024;
}

// Where a page's lines come from: LogLine[1] is an index into a list of these. A bare name is a stream without a service.
export type LineSource = string | { stream: string; service?: string };

// A line that continues another (a stack frame) belongs to the one before it only when both were written together.
const CONTINUES_MS = 1000;
// After clear(), how far back a reader may still look: its overlap (30 s, for lines that arrive late) with room to spare.
const LOOK_BACK_MS = 60_000;
const HIDDEN = 0, MATCH = 1, CARRIED = 2;

// First position in a sorted array whose value is ≥ x.
function lowerBound(a: number[], x: number): number {
  let lo = 0, hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
// `a` with positions from…to replaced by `mid`. Appending, by far the most common case, doesn't copy.
function replaced<T>(a: T[], from: number, to: number, mid: T[]): T[] {
  if (from < a.length) return a.slice(0, from).concat(mid, a.slice(to));
  for (const x of mid) a.push(x);
  return a;
}

// What makes a line itself for readers that overlap; copies of one line share it.
const identity = (ts: number, stream: number, msg: string) => `${ts} ${stream} ${msg}`;

interface Fresh {
  ts: number;
  stream: number;
  msg: string;
  level: Level;
}

export class LogStore {
  id: number[] = [];
  ts: number[] = [];
  stream: number[] = [];
  msg: string[] = [];
  level: Level[] = []; // what the line itself declares; 0 when it declares nothing
  streams: string[] = [];
  services: (string | undefined)[] = []; // the service of each stream, when the reader named it
  dropped = 0; // lines trimmed from the front since creation
  // What a continuation line takes from the line it continues; -1 for a line that stands on its own.
  private carry: number[] = [];
  private shown: number[] = []; // per line, only while something filters: hidden, a match, or carried by a match
  private qs: QueryState = NO_QUERY;
  private index: number[] | null = null; // visible line indices when anything filters
  matchRows: number[] = []; // visible row numbers of query matches (for n / N navigation)
  private streamIds = new Map<string, number>();
  private newest = 0; // ids of appended lines count up, of older pages down: "arrived since" is a comparison
  private oldest = 0;
  private seenId = 0;
  private unseenCount = 0;
  private leftUntil = -Infinity; // lines up to this time stay away: they were trimmed, or cleared longer ago than a reader looks back
  private cleared = new Map<string, number>(); // the recent lines clear() removed, by identity, with their number of copies
  private clearedUntil = -Infinity; // the time of the newest of them

  readonly capacity: number;
  readonly maxBytes: number;
  private readonly selected: boolean;
  bytes = 0; // estimated memory held by the lines (lineBytes)

  // `selected`: the lines were chosen by a filter on the server, so the line before one may be missing and nothing is inherited.
  constructor(capacity = 200_000, maxBytes = defaultMaxBytes(), { selected = false }: { selected?: boolean } = {}) {
    this.capacity = capacity;
    this.maxBytes = maxBytes;
    this.selected = selected;
  }

  get size() {
    return this.msg.length;
  }

  get visibleCount() {
    return this.index ? this.index.length : this.msg.length;
  }

  get query() {
    return this.qs;
  }

  // Lines that pass the filter and arrived since markSeen(). Older pages never count.
  get unseen() {
    return this.unseenCount;
  }
  // Call while the newest line is on screen.
  markSeen() {
    this.seenId = this.newest;
    this.unseenCount = 0;
  }

  // Map a visible row number to a line index.
  lineAt(row: number) {
    return this.index ? this.index[row] : row;
  }

  // The line with this id, or -1 once it was trimmed or cleared.
  indexOf(id: number) {
    return this.id.indexOf(id);
  }
  // The row a line is shown in, or -1 when it is filtered out or gone. To keep the view still, remember the top row's id
  // before a change and scroll to this row after it.
  rowOf(id: number) {
    const i = this.indexOf(id);
    if (i < 0 || !this.index) return i;
    const row = lowerBound(this.index, i);
    return this.index[row] === i ? row : -1;
  }
  // The first row at or after a time: where to go when the remembered line itself is no longer shown.
  rowAtTime(ts: number) {
    const i = lowerBound(this.ts, ts);
    return Math.min(this.index ? lowerBound(this.index, i) : i, Math.max(0, this.visibleCount - 1));
  }
  // The position in matchRows of the next match after a row (1) or the last one before it (-1); undefined when there is none.
  matchFrom(row: number, dir: 1 | -1): number | undefined {
    const at = dir === 1 ? lowerBound(this.matchRows, row + 1) : lowerBound(this.matchRows, row) - 1;
    return at >= 0 && at < this.matchRows.length ? at : undefined;
  }

  // The level to draw a line with: its own, else that of the line it continues.
  levelAt(i: number): Level {
    return (this.level[i] || Math.max(0, this.carry[i])) as Level;
  }
  // Shown only because it continues a line that matches: a range search, which sees each line alone, doesn't return it.
  isCarried(i: number) {
    return this.index !== null && this.shown[i] === CARRIED;
  }
  // Which of several identical lines this is (same stream, millisecond and text), from 0. With those it names the line exactly.
  copyOf(i: number) {
    let n = 0;
    for (let j = i - 1; j >= 0 && this.ts[j] === this.ts[i]; j--) if (this.stream[j] === this.stream[i] && this.msg[j] === this.msg[i]) n++;
    return n;
  }

  private streamsOf(sources: LineSource[]): number[] {
    return sources.map((s) => {
      const { stream, service } = typeof s === "string" ? { stream: s, service: undefined } : s;
      let id = this.streamIds.get(stream);
      if (id === undefined) {
        id = this.streams.length;
        this.streams.push(stream);
        this.streamIds.set(stream, id);
      }
      this.services[id] ??= service;
      return id;
    });
  }

  // The lines of a page that aren't held yet, oldest first. A page counts every copy of a line in it, so it must hold a
  // whole millisecond or none of it. `gone`: lines that left the view and count as held.
  private fresh(page: LogLine[], sources: LineSource[], gone?: Map<string, number>): Fresh[] {
    const ids = this.streamsOf(sources);
    let sorted = page;
    for (let i = 1; i < page.length; i++) {
      if (page[i][0] < page[i - 1][0]) {
        sorted = [...page].sort((a, b) => a[0] - b[0]); // stable: lines of one millisecond keep their order
        break;
      }
    }
    const held = new Map<string, number>();
    const last = sorted[sorted.length - 1][0];
    for (let i = lowerBound(this.ts, sorted[0][0]); i < this.ts.length && this.ts[i] <= last; i++) {
      const k = identity(this.ts[i], this.stream[i], this.msg[i]);
      held.set(k, (held.get(k) ?? gone?.get(k) ?? 0) + 1);
    }
    const out: Fresh[] = [];
    for (const [ts, s, msg] of sorted) {
      const stream = ids[s] ?? 0;
      if (held.size || gone?.size) {
        const k = identity(ts, stream, msg), n = held.get(k) ?? gone?.get(k);
        if (n) {
          held.set(k, n - 1);
          continue;
        }
      }
      out.push({ ts, stream, msg, level: levelOf(msg) });
    }
    return out;
  }

  // Newer lines, in any overlap with what is held: known ones are skipped, late ones go where their time belongs.
  append(lines: LogLine[], sources: LineSource[]): { added: number; trimmed: number } {
    if (!lines.length) return { added: 0, trimmed: 0 };
    let add = this.fresh(lines, sources, this.cleared);
    // The overlap of the next read must not bring back what was cleared or trimmed.
    if (this.leftUntil > -Infinity) add = add.filter((l) => l.ts > this.leftUntil);
    this.place(add, false);
    // No reader looks back that far any more: a time is enough to keep the cleared lines away.
    if (this.cleared.size && this.size && this.ts[this.size - 1] - LOOK_BACK_MS > this.clearedUntil) {
      this.leftUntil = Math.max(this.leftUntil, this.clearedUntil);
      this.cleared.clear();
    }
    return { added: add.length, trimmed: this.trim() };
  }

  // Older history (scroll-up paging): as much of its newest end as fits both limits. Returns how many lines were added.
  prepend(lines: LogLine[], sources: LineSource[]): number {
    if (!lines.length) return 0;
    const add = this.fresh(lines, sources);
    let from = add.length;
    let budget = this.maxBytes - this.bytes;
    while (from > 0 && add.length - from < this.capacity - this.size && lineBytes(add[from - 1].msg) <= budget) budget -= lineBytes(add[--from].msg);
    const kept = from ? add.slice(from) : add;
    this.place(kept, true);
    return kept.length;
  }

  // Merge new lines into the buffer by time. Only the stretch they overlap is rebuilt; what is behind it just moves.
  // Within one millisecond an older page goes before the lines held, a newer one after them.
  private place(add: Fresh[], older: boolean) {
    if (!add.length) return;
    const past = (t: number) => (older ? lowerBound(this.ts, t) : lowerBound(this.ts, t + 1));
    const from = past(add[0].ts), to = past(add[add.length - 1].ts);
    let unseen = this.unseenCount - this.unseenIn(from, to);
    const id: number[] = [], ts: number[] = [], stream: number[] = [], msg: string[] = [], level: Level[] = [], carry: number[] = [];
    if (older) this.oldest -= add.length;
    let nextId = older ? this.oldest : this.newest + 1;
    let j = from;
    const keep = (until: number) => {
      for (; j < until; j++) {
        id.push(this.id[j]);
        ts.push(this.ts[j]);
        stream.push(this.stream[j]);
        msg.push(this.msg[j]);
        level.push(this.level[j]);
        carry.push(this.carry[j]);
      }
    };
    for (const l of add) {
      if (j < to) keep(past(l.ts));
      id.push(nextId++);
      ts.push(l.ts);
      stream.push(l.stream);
      msg.push(l.msg);
      level.push(l.level);
      carry.push(l.level === 0 && continuesLine(l.msg) ? 0 : -1);
      this.bytes += lineBytes(l.msg);
    }
    keep(to);
    if (!older) this.newest = nextId - 1;
    this.id = replaced(this.id, from, to, id);
    this.ts = replaced(this.ts, from, to, ts);
    this.stream = replaced(this.stream, from, to, stream);
    this.msg = replaced(this.msg, from, to, msg);
    this.level = replaced(this.level, from, to, level);
    this.carry = replaced(this.carry, from, to, carry);
    const end = this.inherit(from, from + id.length);
    // A late error can also bring out frames held behind it: they leave the old count here and enter the new one below.
    if (this.index) for (let i = from + id.length; i < end; i++) if (this.id[i] > this.seenId && this.shown[i - add.length] !== HIDDEN) unseen--;
    if (this.active()) {
      if (this.index) this.shown = replaced(this.shown, from, to, new Array<number>(id.length).fill(HIDDEN));
      this.reindex(from, end, add.length);
    }
    this.unseenCount = unseen + this.unseenIn(from, this.index ? end : from + id.length);
  }

  // Give continuation lines from…to the level of the line before them in their stream. Returns where the changes end: a line
  // that arrives late can become the start of frames already held behind it.
  private inherit(from: number, to: number): number {
    if (this.selected) return to;
    const before: number[] = []; // per stream, the last line so far
    for (let i = from - 1; i >= 0 && this.ts[i] >= this.ts[from] - CONTINUES_MS; i--) before[this.stream[i]] ??= i;
    let end = to;
    let until = this.ts[to - 1] + CONTINUES_MS;
    for (let i = from; i < this.ts.length && (i < to || this.ts[i] <= until); i++) {
      const prev = before[this.stream[i]];
      before[this.stream[i]] = i;
      if (this.carry[i] < 0) continue;
      const level = prev !== undefined && this.ts[i] - this.ts[prev] <= CONTINUES_MS ? this.levelAt(prev) : 0;
      if (level === this.carry[i]) continue;
      this.carry[i] = level;
      if (i >= to) {
        end = i + 1;
        until = this.ts[i] + CONTINUES_MS;
      }
    }
    return end;
  }

  // Judge lines from…to again after `grown` lines were added among them; the rows behind them keep their verdict and move.
  private reindex(from: number, to: number, grown: number) {
    const rows = this.index;
    const a = rows ? lowerBound(rows, from) : from, b = rows ? lowerBound(rows, to - grown) : to - grown;
    const behind = rows ? rows.slice(b) : [];
    const matchesBehind = this.matchRows.slice(lowerBound(this.matchRows, b));
    if (rows) rows.length = a;
    this.matchRows.length = lowerBound(this.matchRows, a);
    for (let i = from; i < to; i++) this.consider(i);
    const moved = rows ? rows.length - b : grown;
    if (rows) for (const i of behind) rows.push(i + grown);
    for (const r of matchesBehind) this.matchRows.push(r + moved);
  }

  private trim(): number {
    // Trim in 10% batches: an O(n) splice every ~20k lines (or ~6 MB) instead of every line.
    const overLines = this.msg.length > this.capacity * 1.1;
    const overBytes = this.bytes > this.maxBytes * 1.1;
    if (!overLines && !overBytes) return 0;
    let n = Math.max(0, this.msg.length - this.capacity);
    let held = this.bytes;
    for (let i = 0; i < n; i++) held -= lineBytes(this.msg[i]);
    while (held > this.maxBytes && n < this.msg.length) held -= lineBytes(this.msg[n++]);
    if (!n) return 0;
    this.leftUntil = Math.max(this.leftUntil, this.ts[n - 1]);
    const rows = this.index ? lowerBound(this.index, n) : n;
    if (this.index) {
      this.index = this.index.slice(rows).map((i) => i - n);
      this.shown.splice(0, n);
    }
    this.matchRows = this.matchRows.slice(lowerBound(this.matchRows, rows)).map((r) => r - rows);
    for (const a of [this.id, this.ts, this.stream, this.msg, this.level, this.carry]) a.splice(0, n);
    this.bytes = held;
    this.dropped += n;
    if (this.unseenCount) this.unseenCount = this.unseenIn(0, this.size);
    return n;
  }

  private active() {
    const q = this.qs;
    return !!(q.q || q.minLevel || q.range);
  }

  private isVisible(i: number) {
    return !this.index || this.shown[i] !== HIDDEN;
  }
  // A line the filter itself selects: what counts, charts and facets are about, the same lines a range search returns.
  private isMatch(i: number) {
    return !this.index || this.shown[i] === MATCH;
  }

  private hit(i: number, level: Level) {
    const q = this.qs.q, s = this.stream[i];
    return !q || q.test({ msg: this.msg[i], level, stream: this.streams[s] ?? "", service: this.services[s] });
  }
  private passes(i: number, level: Level) {
    const q = this.qs;
    return (!q.minLevel || passesMin(level, q.minLevel)) && (q.mode === "highlight" || this.hit(i, level));
  }

  // Place line i: visible or not, match or not. Called in time order. A line that doesn't pass on its own level but does
  // with the level it inherits is shown with the line it continues, and isn't a match.
  private consider(i: number) {
    const q = this.qs;
    const inRange = !q.range || (this.ts[i] >= q.range[0] && this.ts[i] <= q.range[1]);
    let how = HIDDEN;
    if (inRange && this.passes(i, this.level[i])) how = MATCH;
    else if (inRange && this.carry[i] > 0 && this.passes(i, this.carry[i] as Level)) how = CARRIED;
    if (this.index) {
      this.shown[i] = how;
      if (how === HIDDEN) return;
      this.index.push(i);
    }
    if (q.q && how === MATCH && (q.mode === "filter" || this.hit(i, this.level[i]))) this.matchRows.push(this.index ? this.index.length - 1 : i);
  }

  setQuery(next: Partial<QueryState>) {
    this.qs = { ...this.qs, ...next };
    this.matchRows = [];
    const needIndex = !!(this.qs.minLevel || this.qs.range || (this.qs.q && this.qs.mode === "filter"));
    this.index = needIndex ? [] : null;
    this.shown = needIndex ? new Array<number>(this.size).fill(HIDDEN) : [];
    if (this.active()) for (let i = 0; i < this.size; i++) this.consider(i);
    this.unseenCount = this.unseenIn(0, this.size);
  }

  private unseenIn(from: number, to: number) {
    let n = 0;
    if (this.seenId < this.newest) for (let i = from; i < to; i++) if (this.id[i] > this.seenId && this.isVisible(i)) n++;
    return n;
  }

  // Histogram of the matching lines: counts per bucket split into error / warn / other.
  histogram(buckets = 80): { t0: number; t1: number; err: number[]; warn: number[]; other: number[] } | null {
    const n = this.visibleCount;
    if (!n) return null;
    const t0 = this.ts[this.lineAt(0)];
    const t1 = this.ts[this.lineAt(n - 1)];
    const span = Math.max(1, t1 - t0);
    const err = new Array(buckets).fill(0), warn = new Array(buckets).fill(0), other = new Array(buckets).fill(0);
    for (let r = 0; r < n; r++) {
      const i = this.lineAt(r);
      if (!this.isMatch(i)) continue;
      const b = Math.min(buckets - 1, Math.floor(((this.ts[i] - t0) / span) * buckets));
      const l = this.level[i];
      if (l >= 5) err[b]++;
      else if (l === 4) warn[b]++;
      else other[b]++;
    }
    return { t0, t1, err, warn, other };
  }

  // Top values of a field over the newest `sample` visible lines. Terms ignore case, so spellings that differ only in case
  // are one row, under the most common one.
  facets(get: (msg: string) => string | undefined, sample = 50_000, top = 6): { value: string; count: number }[] {
    const counts = new Map<string, number>();
    const n = this.visibleCount;
    for (let r = Math.max(0, n - sample); r < n; r++) {
      const i = this.lineAt(r);
      const v = this.isMatch(i) ? get(this.msg[i]) : undefined;
      if (v !== undefined) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    const rows = new Map<string, { value: string; count: number }>();
    for (const [value, count] of [...counts].sort((a, b) => b[1] - a[1])) {
      const row = rows.get(value.toLowerCase());
      if (row) row.count += count;
      else rows.set(value.toLowerCase(), { value, count });
    }
    return [...rows.values()].sort((a, b) => b.count - a.count).slice(0, top);
  }

  levelCounts(sample = 200_000): number[] {
    const out = [0, 0, 0, 0, 0, 0, 0];
    const n = this.visibleCount;
    for (let r = Math.max(0, n - sample); r < n; r++) {
      const i = this.lineAt(r);
      if (this.isMatch(i)) out[this.level[i]]++;
    }
    return out;
  }

  streamCounts(): { name: string; count: number }[] {
    const c = new Array(this.streams.length).fill(0);
    const n = this.visibleCount;
    for (let r = 0; r < n; r++) {
      const i = this.lineAt(r);
      if (this.isMatch(i)) c[this.stream[i]]++;
    }
    return this.streams.map((name, i) => ({ name, count: c[i] })).filter((x) => x.count).sort((a, b) => b.count - a.count);
  }

  // Fresh start for another result: no lines, no streams, counters at zero. The query stays, and ids go on counting, so a
  // selection made in the old result can never land on a line of the new one.
  reset() {
    this.clear();
    this.dropped = 0;
    this.leftUntil = -Infinity;
    this.cleared.clear();
    this.clearedUntil = -Infinity;
    this.streams = [];
    this.services = [];
    this.streamIds.clear();
  }

  // Empty the view and keep following: the lines it held stay away, while one that is older but only arrives now still shows.
  clear() {
    if (this.size) {
      this.clearedUntil = Math.max(this.clearedUntil, this.ts[this.size - 1]);
      const from = this.clearedUntil - LOOK_BACK_MS;
      this.leftUntil = Math.max(this.leftUntil, from);
      for (const k of this.cleared.keys()) if (parseInt(k, 10) <= from) this.cleared.delete(k);
      for (let i = lowerBound(this.ts, from + 1); i < this.size; i++) {
        const k = identity(this.ts[i], this.stream[i], this.msg[i]);
        this.cleared.set(k, (this.cleared.get(k) ?? 0) + 1);
      }
    }
    this.dropped += this.size;
    this.bytes = 0;
    this.id = [];
    this.ts = [];
    this.stream = [];
    this.msg = [];
    this.level = [];
    this.carry = [];
    this.shown = [];
    this.matchRows = [];
    if (this.index) this.index = [];
    this.markSeen();
  }
}
