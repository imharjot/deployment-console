// A time range's lines and counts as Logs Insights queries, and their answers as lines and bars (pure). The same filter as
// a predicate over lines read directly: a range that ends now has its newest moments read that way, because Insights sees
// them late.
import { levelFromValue, LEVELS, levelOf, passesMin, type Level } from "./loglevel.ts";
import { byWriting, levelCommands, planQuery, PlanError, type LogPlan } from "./logplan.ts";
import { parseQuery, type Node } from "./logquery.ts";
import type { Event } from "./logpaging.ts";
import { insightsScope, serviceClause, targetOf, windowFilter, type Target } from "./log-targets.ts";
import { HttpError } from "./server/errors.ts";
import type { InsightsResult, LogWindow } from "./types.ts";

export interface LineFilter {
  node?: Node;
  min: Level;
  test: (msg: string, stream: string, service: string) => boolean;
}

// `q` in the filter language and a minimum level ("warn" or its number) → a filter; undefined when every line passes. What
// can't be read is a 400 that says what is wrong.
export function lineFilter(q: string | null | undefined, level: string | null | undefined): LineFilter | undefined {
  const parsed = parseQuery(q ?? "");
  if (!parsed.ok) throw new HttpError(400, `the filter can't be read: ${parsed.error}`);
  const name = (level ?? "").trim().toLowerCase();
  const min = !name ? 0 : /^[0-6]$/.test(name) ? Number(name) : LEVELS.indexOf(name as (typeof LEVELS)[number]);
  if (min < 0) throw new HttpError(400, `level must be one of ${LEVELS.slice(1).join(", ")}`);
  return filterOf(parsed.q?.node, min as Level, parsed.q?.test);
}

// Text taken as it is, whatever it contains.
export const literalFilter = (text: string, level?: string): LineFilter | undefined => lineFilter(`"${text.replace(/["\\]/g, "\\$&")}"`, level);

type Test = (l: { msg: string; level: Level; stream: string; service: string }) => boolean;
function filterOf(node: Node | undefined, min: Level, test?: Test): LineFilter | undefined {
  if (!node && min <= 1) return undefined;
  return {
    node, min,
    test: (msg, stream, service) => {
      const level = levelOf(msg);
      return passesMin(level, min) && (!test || test({ msg, level, stream, service }));
    },
  };
}

// The filter as Insights clauses for these places; what it can't say exactly is a 400 with the reason.
export function planOf(targets: readonly Target[], f: LineFilter | undefined): LogPlan {
  try {
    return planQuery(f?.node, f?.min ?? 0, serviceClause(targets));
  } catch (e) {
    if (e instanceof PlanError) throw new HttpError(400, e.message);
    throw e;
  }
}

const head = (targets: readonly Target[], plan: LogPlan, w: LogWindow, extra: string[] = []) => {
  const scope = insightsScope(targets);
  return [
    ...(scope ? [`filter ${scope}`] : []),
    windowFilter(w),
    ...plan.pre, ...extra, ...(plan.filter ? [`filter ${plan.filter}`] : []),
  ];
};

export const linesQuery = (targets: readonly Target[], plan: LogPlan, w: LogWindow, limit: number): string =>
  [...head(targets, plan, w), "sort @timestamp desc", `limit ${limit}`, "display @timestamp, @message, @logStream, @log, @ingestionTime"].join("\n| ");

export function countsQuery(targets: readonly Target[], plan: LogPlan, w: LogWindow, bin: string): string {
  const level = plan.pre.some((p) => p.endsWith(" as lvraw")) ? [] : levelCommands(); // a pattern may be parsed once only
  return [...head(targets, plan, w, level), `stats count(*) as n by bin(${bin}) as t, lvraw`].join("\n| ");
}

const time = (v: string | undefined) => (v ? Date.parse(`${v.replace(" ", "T")}Z`) : NaN);
const groupOf = (log: string | undefined) => (log ?? "").replace(/^\d+:/, "");

// Rows → each place's lines, newest first. Insights returns the lines of one millisecond in no order; byWriting() has it.
export function rowsToEvents(targets: readonly Target[], rows: InsightsResult["rows"]): Map<Target, Event[]> {
  const out = new Map<Target, Event[]>();
  const from = new Map<Event, Record<string, string>>();
  for (const r of rows) {
    const ts = time(r["@timestamp"]), stream = r["@logStream"] ?? "";
    const t = targetOf(targets, groupOf(r["@log"]), stream);
    if (!t || !Number.isFinite(ts)) continue;
    const e: Event = { id: r["@ptr"] ?? "", ts, msg: r["@message"] ?? "", stream };
    from.set(e, r);
    (out.get(t) ?? out.set(t, []).get(t)!).push(e);
  }
  for (const list of out.values()) {
    list.sort((a, b) => {
      if (a.ts !== b.ts) return b.ts - a.ts;
      if (a.stream !== b.stream) return a.stream < b.stream ? 1 : -1;
      return byWriting(from.get(b)!, from.get(a)!);
    });
  }
  return out;
}

// Bars over a window, one per bin of the clock, empty ones included.
export function emptyBins(w: LogWindow, binMs: number): Map<number, number[]> {
  const out = new Map<number, number[]>();
  for (let t = Math.floor(w.from / binMs) * binMs; t <= w.to; t += binMs) out.set(t, LEVELS.map(() => 0));
  return out;
}
export function countRows(bins: Map<number, number[]>, rows: InsightsResult["rows"]) {
  for (const r of rows) {
    const b = bins.get(time(r.t));
    if (b) b[levelFromValue(r.lvraw)] += Number(r.n) || 0;
  }
}
export function countLines(bins: Map<number, number[]>, binMs: number, lines: Iterable<{ ts: number; msg: string }>) {
  for (const l of lines) {
    const b = bins.get(Math.floor(l.ts / binMs) * binMs);
    if (b) b[levelOf(l.msg)]++;
  }
}
