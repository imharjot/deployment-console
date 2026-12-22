// The newest lines of one place (a log group and stream prefix), shared by everyone who follows it: one read of
// CloudWatch feeds all of them, so the cost follows the services, not the viewers. Pure: the reads and the clock are the
// caller's (server/logs.ts).
//
// Lines arrive up to seconds after their own time and out of order between tasks, so each read looks back over the last
// one and known lines are told apart by CloudWatch's event id. Lines are numbered in the order they were found; a viewer's
// cursor is the last number it was given. A new task's stream is simply more lines under the same prefix.
import type { Event } from "./logpaging.ts";
import type { LogWindow } from "./types.ts";

export const OVERLAP_MS = 30_000; // how far a read looks back; the browser's store expects less than 60 s
const SHORT_OVERLAP_MS = 12_000; // when those 30 s are more than the buffer holds: every read would fetch them all again
const LATE_MS = 10 * 60_000; // a place that has been silent is looked at this far back: its next lines can come late
export const AHEAD_MS = 5 * 60_000; // a host's clock can run ahead
const MAX_LINES = 20_000;
const MAX_BYTES = 8 * 1024 * 1024;

interface Entry extends Event {
  seq: number;
  copies: number; // identical lines (stream, time, text) found before it
}

const size = (e: Event) => e.msg.length * 2 + 200;
const same = (e: Event) => `${e.ts} ${e.stream} ${e.msg}`;

export class LiveFeed {
  readonly id: string;
  from: number; // every line from this moment on is still held, up to `read`: whether a viewer can go on by time
  private readonly start: number; // where the first read begins
  read: number; // when the last complete read began
  private fullAt = -Infinity; // the last read after which a line younger than the overlap was let go
  private lastSeen = -Infinity; // the newest line, as of the last complete read
  private newest = -Infinity;
  private seq = 0;
  private entries: Entry[] = [];
  private bytes = 0;
  private seen = new Map<string, number>(); // event id → time, as far back as a read can look
  private copies = new Map<string, number>();

  constructor(id: string, now: number) {
    this.id = id;
    this.read = now;
    this.from = this.start = now - 2 * OVERLAP_MS;
  }

  // What to read next. Never from the last line alone: a clock that runs ahead would hide what comes after it. Nor from what
  // the buffer let go: older lines than those can still arrive.
  window(now: number): LogWindow {
    return { from: this.back(now - this.fullAt < 2 * OVERLAP_MS ? SHORT_OVERLAP_MS : OVERLAP_MS), to: now + AHEAD_MS };
  }
  private back(overlap: number) {
    return Math.max(this.start, Math.min(this.read, Math.max(this.lastSeen, this.read - LATE_MS)) - overlap);
  }

  // The lines of a read that began at `began`. An unfinished read (`whole` false) still gives its lines; the next one
  // looks at the same window again.
  add(events: readonly Event[], began: number, whole: boolean) {
    const from = this.back(OVERLAP_MS); // ids are kept for the longer overlap: a later read can go back to it
    for (const e of events) {
      if (this.seen.has(e.id)) continue;
      this.seen.set(e.id, e.ts);
      const k = same(e), copies = this.copies.get(k) ?? 0;
      this.copies.set(k, copies + 1);
      this.entries.push({ ...e, seq: ++this.seq, copies });
      this.bytes += size(e);
      this.newest = Math.max(this.newest, e.ts);
    }
    if (whole) {
      this.read = began;
      this.lastSeen = this.newest;
    }
    let drop = 0;
    for (; this.entries.length - drop > MAX_LINES || this.bytes > MAX_BYTES; drop++) {
      const e = this.entries[drop];
      this.bytes -= size(e);
      this.from = Math.max(this.from, e.ts + 1);
      if (e.ts > began - OVERLAP_MS) this.fullAt = began;
      this.copies.delete(same(e));
    }
    if (drop) this.entries.splice(0, drop);
    for (const [id, ts] of this.seen) if (ts < from) this.seen.delete(id);
  }

  // The number of the newest line, and the oldest one still held.
  get last() {
    return this.seq;
  }
  has(seq: number) {
    return seq >= (this.entries[0]?.seq ?? this.seq + 1) - 1 && seq <= this.seq;
  }

  // At most about `limit` lines after a number, whole milliseconds only.
  after(seq: number, limit: number): { events: Event[]; seq: number; more: boolean } {
    const start = this.entries.length ? Math.max(0, seq + 1 - this.entries[0].seq) : 0;
    let end = Math.min(this.entries.length, start + limit);
    while (end > start && end < this.entries.length && this.entries[end].ts === this.entries[end - 1].ts) end++;
    return { events: withCopies(this.entries.slice(start, end)), seq: this.entries[end - 1]?.seq ?? this.seq, more: end < this.entries.length };
  }

  // Every line from a moment on.
  since(ts: number): Event[] {
    return withCopies(this.entries.filter((e) => e.ts >= ts));
  }
}

// A reader counts the copies of a line within one page, so a page that brings the second copy brings the first again.
function withCopies(list: Entry[]): Event[] {
  if (!list.some((e) => e.copies)) return list;
  const given = new Map<string, number>();
  return list.flatMap((e) => {
    const k = same(e), n = given.get(k) ?? 0;
    const out = Array.from({ length: Math.max(0, e.copies + 1 - n) }, () => e);
    given.set(k, n + out.length);
    return out;
  });
}
