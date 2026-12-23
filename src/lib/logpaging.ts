// The rules every log reader pages by (pure, the reads are injected): reading several places newest first over one common
// window, where a page has to stop so that nothing is lost or doubled, and the cursors the browser holds.
//
// Three facts about CloudWatch shape this:
// - A page can be short or empty with more behind it. Only a missing token is the end.
// - Asking again from a moment is as fast as going on from a token (measured), and a token expires. So a page is
//   continued by time, and a token is kept only for a place where nothing was found yet: it is all that says how far the
//   search got.
// - Lines share milliseconds. A page never holds part of one: the last millisecond of a read that stopped early is left
//   for the next page, which reads it again from the start.
import { lineHash } from "./log-identity.ts";
import { placeKey, sourceOf, type Place, type Target } from "./log-targets.ts";
import { HttpError, accessDeniedOf } from "./server/errors.ts";
import type { LogLine, LogPage, LogProblem, LogSource, LogWindow } from "./types.ts";

// The first moment FilterLogEvents reads newest first from (CloudWatch's rule); Logs Insights has no such limit. History has
// no other start: retention ends it.
export const OLDEST = Date.UTC(2024, 0, 1);

export interface Event {
  id: string;
  ts: number;
  msg: string;
  stream: string;
}

// ---------- reading one place ----------

export interface Scan {
  events: Event[]; // in the order read
  ended: boolean; // nothing further that way
  token?: string; // where to go on when nothing was found
  error?: unknown; // why it stopped, when not for the time or the number of lines
}

export type ReadEvents = (o: { token?: string; limit: number }) => Promise<{ events: Event[]; next?: string }>;

const nameOf = (e: unknown) => (e as { name?: string })?.name ?? "";
export const isThrottled = (e: unknown) =>
  /Throttl|LimitExceeded|TooManyRequests|Rate exceeded/i.test(`${nameOf(e)} ${(e as { message?: string })?.message ?? ""}`);
export const isTimeout = (e: unknown) => /^(Timeout|Abort)Error$/.test(nameOf(e));
// An error that asking again can't change: not allowed, no such group, or a request the group doesn't take.
const isFinal = (e: unknown) => !!accessDeniedOf(e) || /^(ResourceNotFound|InvalidParameter|InvalidOperation)Exception$/.test(nameOf(e));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Reads on until there are `want` lines over more than one millisecond, the end, the deadline, or `enough(last ts)` (other
// places stopped before that moment, so nothing past it can be shown). Out of time is not an error: what was found stands.
// A place that hasn't answered once by the deadline gets until `latest`: without it the page would say nothing about it.
export async function scan(
  read: ReadEvents, o: { want: number; deadline: number; latest?: number; token?: string; enough?: (ts: number) => boolean },
): Promise<Scan> {
  const events: Event[] = [];
  let token = o.token, answered = false;
  for (let fresh = !token; ; ) {
    try {
      const p = await read({ token, limit: Math.min(10_000, Math.max(100, o.want - events.length)) });
      events.push(...p.events);
      token = p.next;
      answered = true;
      if (!token) return { events, ended: true };
      fresh = true;
    } catch (e) {
      if (!isThrottled(e) && !isTimeout(e)) {
        // A token from an old cursor has expired: start this place again. Nothing had been found, so nothing doubles.
        if (!fresh && nameOf(e) === "InvalidParameterException") {
          token = undefined;
          fresh = true;
          continue;
        }
        return { events, ended: false, token, error: e };
      }
      if (Date.now() < (o.latest ?? o.deadline)) await sleep(250);
    }
    const last = events.at(-1);
    if (last && ((events.length >= o.want && last.ts !== events[0].ts) || o.enough?.(last.ts))) break;
    if (Date.now() >= (answered ? o.deadline : (o.latest ?? o.deadline))) break;
  }
  return { events, ended: false, token };
}

// ---------- several places as one page ----------

export type Dir = "back" | "forward";

// One place's part of a read. `at`: the moment it was read from.
export interface Part {
  target: Target;
  scan: Scan;
  at: number;
}

// Where a place goes on: from a moment (inclusive), or from a token when nothing was found so far.
export interface Position {
  at: number;
  token?: string;
}

export interface Merged {
  lines: LogLine[];
  sources: LogSource[];
  edge: number | null; // the page holds everything up to (not including) this moment; null = to the end of the window
  rest: { target: Target; pos: Position; failed?: true }[]; // failed: it can't be read, now or later
  quiet: LogPage["quiet"];
  searching: NonNullable<LogPage["searching"]>;
  problems: LogProblem[];
}

// A read that ran out of time inside one millisecond is simply asked again; with this many lines in it, it never gets past.
const ONE_MS_MAX = 1_000;

const label = (t: Target) => ({ service: t.service, ...(t.container ? { container: t.container } : {}) });

// Puts the parts together in time order, cut at the first moment where one of them stopped before its end, so every
// service covers the same time. What lies past the cut is read again by the next page. A place that failed is asked again by
// every further page: most errors pass, and one that doesn't is named on each page up to the last. `stop`: the last moment of
// a read that was cut short for all places together (a query's limit).
export function merge(parts: Part[], o: { dir: Dir; limit: number; stop?: number; explain?: (e: unknown, t: Target) => string }): Merged {
  const s = o.dir === "back" ? 1 : -1; // s * ts falls in reading order
  let edge = o.stop === undefined ? -Infinity : s * o.stop;
  const problems: LogProblem[] = [];
  const searching: Merged["searching"] = [];
  for (const { target, scan: r } of parts) {
    if (r.error !== undefined) problems.push({ ...label(target), message: o.explain?.(r.error, target) ?? String(r.error) });
    if (r.ended) continue;
    if (r.events.length) edge = Math.max(edge, s * r.events.at(-1)!.ts);
    else if (r.error === undefined) searching.push(label(target));
  }
  const all = parts.flatMap((p) => p.scan.events.map((e) => s * e.ts)).sort((a, b) => b - a);
  // More lines than asked for: stop at a millisecond that keeps to the limit, unless the first one alone is over it.
  if (all.length > o.limit && all[o.limit] > edge) edge = all[o.limit] === all[0] ? all[0] - 1 : all[o.limit];
  if (all.length >= ONE_MS_MAX && edge >= all[0]) {
    // One millisecond holds more than a whole read: show what there is and go on past it.
    edge = all[0] - 1;
    const { service } = parts.find((p) => p.scan.events.length)!.target;
    problems.push({ service, message: "one millisecond holds more lines than can be read at once; some of them are missing" });
  }

  const sources: LogSource[] = [];
  const index = new Map<string, number>();
  const lines: LogLine[] = [];
  const rest: Merged["rest"] = [];
  const quiet: Merged["quiet"] = [];
  for (const { target, scan: r, at } of parts) {
    const shown = r.events.filter((e) => s * e.ts > edge);
    if (o.dir === "back") shown.reverse();
    for (const e of shown) {
      const k = `${placeKey(target)}|${e.stream}`;
      let i = index.get(k);
      if (i === undefined) index.set(k, (i = sources.push(sourceOf(target, e.stream)) - 1));
      lines.push([e.ts, i, e.msg]);
    }
    const looking = !r.ended && !r.events.length;
    const failed = r.error !== undefined && isFinal(r.error) ? { failed: true as const } : {};
    if (looking) rest.push({ target, pos: { at, token: r.token }, ...failed });
    // Never back to before where it was read from: a place that is behind the others stops the page earlier than they did.
    else if (shown.length < r.events.length || !r.ended) rest.push({ target, pos: { at: s * Math.min(s * at, edge) }, ...failed });
    if (!shown.length && !looking) quiet.push({ ...label(target), ...(r.events.length ? { lastAt: r.events[0].ts } : {}) });
  }
  lines.sort((a, b) => a[0] - b[0]); // stable: lines of one stream keep their order within a millisecond
  return { lines, sources, edge: edge === -Infinity ? null : s * edge, rest, quiet, searching, problems };
}

// ---------- cursors ----------
// base64url JSON. The browser holds them, so they are checked field by field, and a place is named by a hash of it: one the
// request may not read matches nothing.

export const targetId = (t: Place) => lineHash(placeKey(t));

const encode = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const badCursor = () => new HttpError(400, "bad cursor");
function decode(c: string, kind: string): Record<string, unknown> {
  try {
    const o: unknown = JSON.parse(Buffer.from(c, "base64url").toString());
    if (o && typeof o === "object" && (o as { k?: unknown }).k === kind) return o as Record<string, unknown>;
  } catch {
    // any malformed cursor is the same 400
  }
  throw badCursor();
}
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const entries = (v: unknown): [string, unknown][] => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badCursor();
  return Object.entries(v);
};

// A further page: of which window, which way, by which reader, and where each place goes on.
export interface PageCursor {
  window: LogWindow;
  dir: Dir;
  insights?: boolean; // the page came from a query, so its filter still applies
  matched?: number;
  unread?: string[]; // by targetId: the places whose newest moments couldn't be read directly
  at: Map<string, Position>; // by targetId
}

// null when nothing is left to read: a place that can't be read is no reason for a further page.
export function encodePage(c: Omit<PageCursor, "at"> & { rest: Merged["rest"] }): string | null {
  if (c.rest.every((r) => r.failed)) return null;
  const p = Object.fromEntries(c.rest.map(({ target, pos }) => [targetId(target), pos.token ? [pos.at, pos.token] : [pos.at]]));
  const w = [c.window.from, c.window.to];
  const more = { ...(c.matched === undefined ? {} : { m: c.matched }), ...(c.unread?.length ? { u: c.unread } : {}) };
  return encode({ k: "p", w, d: c.dir, ...(c.insights ? { i: 1 } : {}), ...more, p });
}

export function decodePage(c: string | null): PageCursor {
  const o = decode(c ?? "", "p");
  const w = o.w as unknown[];
  if (!Array.isArray(w) || !isNum(w[0]) || !isNum(w[1]) || (o.d !== "back" && o.d !== "forward")) throw badCursor();
  const at = new Map<string, Position>();
  for (const [id, v] of entries(o.p)) {
    if (!Array.isArray(v) || !isNum(v[0]) || (v[1] !== undefined && typeof v[1] !== "string")) throw badCursor();
    at.set(id, { at: v[0], ...(v[1] ? { token: v[1] } : {}) });
  }
  const unread = Array.isArray(o.u) ? { unread: o.u.filter((x) => typeof x === "string") } : {};
  return { window: { from: w[0], to: w[1] }, dir: o.d, insights: o.i === 1, ...(isNum(o.m) ? { matched: o.m } : {}), ...unread, at };
}

// Live: per place, which feed it was read from, the last line taken from it, and the moment up to which it was read.
export interface LivePosition {
  feed: string;
  seq: number;
  read: number;
}
export const encodeLive = (at: Map<string, LivePosition>): string =>
  encode({ k: "l", p: Object.fromEntries([...at].map(([id, v]) => [id, [v.feed, v.seq, v.read]])) });
export function decodeLive(c: string): Map<string, LivePosition> {
  const out = new Map<string, LivePosition>();
  for (const [id, v] of entries(decode(c, "l").p)) {
    if (!Array.isArray(v) || typeof v[0] !== "string" || !isNum(v[1]) || !isNum(v[2])) throw badCursor();
    out.set(id, { feed: v[0], seq: v[1], read: v[2] });
  }
  return out;
}

// The lines around one line of one stream, continued with GetLogEvents' own token.
export interface StreamCursor {
  target: string;
  stream: string;
  dir: Dir;
  token: string;
}
export const encodeStream = (c: StreamCursor): string => encode({ k: "s", t: c.target, s: c.stream, d: c.dir, n: c.token });
export function decodeStream(c: string): StreamCursor {
  const o = decode(c, "s");
  if (typeof o.t !== "string" || typeof o.s !== "string" || typeof o.n !== "string" || (o.d !== "back" && o.d !== "forward")) throw badCursor();
  return { target: o.t, stream: o.s, dir: o.d, token: o.n };
}
export const cursorKind = (c: string): unknown => {
  try {
    return (JSON.parse(Buffer.from(c, "base64url").toString()) as { k?: unknown } | null)?.k;
  } catch {
    return undefined;
  }
};

// ---------- quota ----------

// FilterLogEvents calls a second an account may make in a region (AWS's defaults; they can't be raised).
const SLOW_REGIONS = new Set(["ap-northeast-3", "ap-southeast-3", "ca-west-1", "eu-central-1", "il-central-1"]);
export const filterQuota = (region: string) => (SLOW_REGIONS.has(region) ? 5 : 10);

// A token bucket that reserves: take() returns how long to wait before the call may go (0 = now) and counts the call; a
// wait over maxWaitMs is refused (null) and not counted. Callers get their turn in the order they ask, so with one read
// at a time per service every service gets the same share.
export class TokenBucket {
  readonly rate: number;
  readonly burst: number;
  private tokens: number;
  private at: number;
  constructor(ratePerSec: number, burst = ratePerSec, now = Date.now()) {
    this.rate = ratePerSec;
    this.burst = burst;
    this.tokens = burst;
    this.at = now;
  }
  take(now = Date.now(), maxWaitMs = Infinity): number | null {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.rate);
    this.at = now;
    const wait = this.tokens >= 1 ? 0 : Math.ceil(((1 - this.tokens) / this.rate) * 1000);
    if (wait > maxWaitMs) return null;
    this.tokens -= 1;
    return wait;
  }
}
