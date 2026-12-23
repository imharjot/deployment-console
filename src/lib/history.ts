// State history per resource, in process memory, bounded to WINDOW_MS. Every read of an environment records, the
// background sync's and an open page's alike. State changes are also persisted by src/lib/server/console.ts
// (state_changes, plus the spans during which each environment was watched), and restore() rebuilds this history from
// them after a restart; historyOf() reads the same rows for a longer look back.
//
// Uptime is computed at read time over the window that ends *now* (R21), weighted by time (F66): each sample covers the
// time until the next one, at most sampleCapMs(), so one old sample can't vouch for hours and a closely watched incident
// doesn't count more than a quiet hour. Time nobody watched, or in which AWS couldn't be read, is excluded from the
// percentage. It measures operational state — parked and deploying count as good, unless a deployment leaves nothing
// running — not customer availability.
import { syncIntervalMs } from "./sync-rules.ts";
import type { State, UptimeView } from "./types.ts";

export const WINDOW_MS = 2 * 60 * 60_000;
export const HISTORY_DAYS = 14; // how long state changes and watched spans are kept
export const UPTIME_BASIS = "operational state (not customer availability)";
const BUCKETS = 60;

// How long one sample speaks for: until the next background sync is due, and a little more for the time that takes.
export const sampleCapMs = (env: Record<string, string | undefined> = process.env) => syncIntervalMs(env) + 30_000;

// [time, state, end of coverage (a span rebuilt from the database), nothing was serving].
type Sample = [t: number, s: State, until?: number, idle?: boolean];
// When the current known state began. `exact`: the console watched it change; otherwise that is when it first looked.
type Since = [s: State, t: number, exact?: boolean];
// What the newest persisted row says; the next one is written when this is no longer so.
type Stored = [s: State, serving: boolean];
// Shared on globalThis so the background sampler (instrumentation bundle) and the routes see one history.
const g = globalThis as { __consoleHistory?: Map<string, Sample[]>; __consoleHistorySince?: Map<string, Since>; __consoleHistoryStored?: Map<string, Stored> };
const series: Map<string, Sample[]> = (g.__consoleHistory ??= new Map());
const sinceOf: Map<string, Since> = (g.__consoleHistorySince ??= new Map());
const storedOf: Map<string, Stored> = (g.__consoleHistoryStored ??= new Map());

// What uptime() returns: the UptimeView plus what it is a measure of and the unobserved time inside it.
export type Uptime = UptimeView & { basis: string; gapMs: number };

// The end of the time a sample vouches for.
const coverEnd = (a: Sample[], i: number, now: number) => {
  const [t, , until] = a[i];
  const next = a[i + 1]?.[0] ?? Infinity;
  return Math.min(until ?? t + sampleCapMs(), next, now);
};

// Record a state; `serving` false: a deployment in which nothing answers. Repeats within 5s are dropped (several
// requests computing the same moment). Answers how this changes what is persisted: nothing, or a row to write.
export function record(key: string, state: State, t = Date.now(), serving = true): { exact: boolean } | undefined {
  let a = series.get(key);
  if (!a) series.set(key, (a = []));
  const last = a[a.length - 1];
  const stored = storedOf.get(key);
  const same = stored?.[0] === state && stored[1] === serving;
  if (last && same && t - last[0] < 5_000) return undefined;
  if (last && t < last[0]) return undefined; // out of order (a slow request finishing late): the newer sample stands
  const watched = !!last && t <= (last[2] ?? last[0] + sampleCapMs());
  a.push(serving ? [t, state] : [t, state, undefined, true]);
  // A read that failed says nothing about the resource: its last known state still began when it began.
  if (state !== "UNKNOWN" && sinceOf.get(key)?.[0] !== state) sinceOf.set(key, [state, t, watched]);
  storedOf.set(key, [state, serving]);
  trim(a, t);
  return same ? undefined : { exact: watched };
}

const trim = (a: Sample[], now: number) => {
  const cut = now - WINDOW_MS;
  let drop = 0;
  while (drop < a.length - 1 && coverEnd(a, drop, now) < cut) drop++;
  if (drop) a.splice(0, drop);
};

// "Good" = serving, or deliberately parked (stopped / box stopped) or rolling out — parking isn't downtime.
const GOOD = new Set<State>(["UP", "STOPPED", "BOX_STOPPED", "DEPLOYING"]);
const WORST: State[] = ["DOWN", "UNKNOWN", "DEGRADED", "DEPLOYING", "BOX_STOPPED", "STOPPED", "UP"];

function measure(a: Sample[], now: number, windowMs: number): Omit<Uptime, "since" | "seenSince"> {
  const bars: (State | null)[] = Array(BUCKETS).fill(null);
  const size = windowMs / BUCKETS;
  const start = now - windowMs;
  let covered = 0;
  let good = 0;
  let first: number | undefined;
  for (let i = 0; i < a.length; i++) {
    const from = Math.max(a[i][0], start);
    const to = coverEnd(a, i, now);
    if (to <= from) continue;
    const s = a[i][1];
    first ??= from;
    if (s !== "UNKNOWN") covered += to - from;
    if (GOOD.has(s) && !a[i][3]) good += to - from;
    // A bucket shows the worst state seen in it.
    const lo = Math.max(0, Math.floor((from - start) / size));
    const hi = Math.min(BUCKETS - 1, Math.floor((to - 1 - start) / size));
    for (let b = lo; b <= hi; b++) if (bars[b] === null || WORST.indexOf(s) < WORST.indexOf(bars[b]!)) bars[b] = s;
  }
  return {
    pct: covered > 0 ? Math.round((good / covered) * 1000) / 10 : null,
    bars, windowMs, coveredMs: covered,
    gapMs: first === undefined ? 0 : now - first - covered, // unobserved time since observation started in the window
    basis: UPTIME_BASIS,
  };
}

export function uptime(key: string, now = Date.now()): Uptime {
  const a = series.get(key) ?? [];
  const cur = a[a.length - 1]?.[1];
  const known = sinceOf.get(key);
  let at: Pick<UptimeView, "since" | "seenSince"> = {};
  if (cur === "UNKNOWN") {
    let i = a.length - 1; // when reading it began to fail
    while (i > 0 && a[i - 1][1] === "UNKNOWN") i--;
    at = i > 0 ? { since: a[i][0] } : { seenSince: a[i][0] };
  } else if (cur && known?.[0] === cur) at = known[2] ? { since: known[1] } : { seenSince: known[1] };
  return { ...measure(a, now, WINDOW_MS), ...at };
}

// ---------- from what was persisted ----------

export type Span = [from: number, to: number];
export interface Transition {
  at: number;
  state: State;
  exact?: boolean; // the console was watching when it changed
  serving?: boolean; // false: a deployment that left nothing running
}

// Rebuilds samples from persisted transitions (sorted by time; the last one before the window included) and the
// spans during which the environment was watched (sorted, not overlapping). The state between two transitions only
// counts where a span covers it; everything else stays unobserved.
export function rebuild(transitions: Transition[], spans: Span[], now = Date.now(), windowMs = WINDOW_MS): Sample[] {
  const out: Sample[] = [];
  const start = now - windowMs;
  for (let i = 0; i < transitions.length; i++) {
    const { at, state, serving } = transitions[i];
    const end = Math.min(transitions[i + 1]?.at ?? now, now);
    for (const [f, to] of spans) {
      const from = Math.max(at, f, start);
      const until = Math.min(end, to);
      if (until > from) out.push(serving === false ? [from, state, until, true] : [from, state, until]);
    }
  }
  return out.sort((x, y) => x[0] - y[0]);
}

// When the last known state began: reads that failed in between don't end it, and a row for "nothing serves now" isn't a
// change of state. The oldest row is a first look, never a change somebody watched.
export function sinceIn(transitions: Transition[]): Since | undefined {
  const known = transitions.filter((x) => x.state !== "UNKNOWN");
  let i = known.length - 1;
  while (i > 0 && known[i - 1].state === known[i].state) i--;
  return i < 0 ? undefined : [known[i].state, known[i].at, !!known[i].exact && known[i] !== transitions[0]];
}

// Merges restored samples in front of what this process has recorded since it started (never over it), the time the
// current state began when it is older than what the process knows, and what the newest persisted row says.
export function restore(key: string, samples: Sample[], since?: Since, newest?: Transition) {
  if (newest && !storedOf.has(key)) storedOf.set(key, [newest.state, newest.serving !== false]);
  const a = series.get(key) ?? [];
  const firstOwn = a[0]?.[0] ?? Infinity;
  const older = samples
    .filter(([t]) => t < firstOwn)
    .map(([t, s, until, idle]): Sample => [t, s, until === undefined ? undefined : Math.min(until, firstOwn), idle]);
  if (older.length) series.set(key, [...older, ...a]);
  if (since) {
    const known = sinceOf.get(key);
    if (!known || (known[0] === since[0] && since[1] < known[1])) sinceOf.set(key, since);
  }
}

// A longer look back than memory holds, from the same rows: the share of the watched time that was good, and what
// changed when (newest first).
export type StateHistoryView = Omit<Uptime, "since" | "seenSince"> & { changes: Transition[] };
export function historyOf(transitions: Transition[], spans: Span[], now: number, windowMs: number): StateHistoryView {
  const start = now - windowMs;
  const changes = transitions.filter((x, i) => x.at >= start && (i === 0 || transitions[i - 1].state !== x.state));
  return { ...measure(rebuild(transitions, spans, now, windowMs), now, windowMs), changes: changes.reverse() };
}

// Extends the last span when the next observation follows within maxGapMs, else starts a new one; keeps only spans
// that end inside keepMs. Pure: console.ts persists the result per environment.
export function extendSpans(spans: Span[], at: number, maxGapMs: number, keepMs = HISTORY_DAYS * 86_400_000): Span[] {
  const out = spans.filter(([, to]) => to >= at - keepMs).map(([f, t]): Span => [f, t]);
  const last = out[out.length - 1];
  if (last && at >= last[0] && at - last[1] <= maxGapMs) last[1] = Math.max(last[1], at);
  else if (!last || at > last[1]) out.push([at, at]);
  return out;
}

export function reset() {
  series.clear();
  sinceOf.clear();
  storedOf.clear();
}
