// What the Logs page shows, as its URL says it: the services (or one log group), the filter, the level, Live or a time range,
// the open line and the advanced query. The page reads all of it from the address and nowhere else, so a link, a reload,
// Back and a saved view show the same thing, and changing one part keeps the others. Pure, so node --test checks it.
import type { LogQueryPayload } from "../../lib/dashboards.ts";
import { lineHash } from "../../lib/log-identity.ts";
import { LEVELS, type Level } from "../../lib/loglevel.ts";
import { DAY_MIN, last, MAX_RANGE_DAYS, rangeToParams, readRange, resolveRange, type TimeRange } from "../../lib/timerange.ts";

// One exact line: the n-th line (copy) with this time, stream and text. The group belongs to it because services can share a
// container name and a prefix; links from before it was in them, and the rows of an advanced query, don't have it.
export interface LineRef {
  ts: number;
  stream: string;
  group?: string;
  hash: string;
  copy: number;
}

export interface LogView {
  q: string;
  level: Level; // the least severe level shown; 0 = every line
  range: TimeRange | null; // null = Live
  problem?: string; // why the link's range isn't the one shown
  line: LineRef | null;
  query: string | null; // the advanced query's text ("" = opened, nothing written yet); null = closed
}

// Where lines come from: services of an environment ("api", "api/sidecar" for one container, or "all"), or a log group by its
// inventory key.
export type LogScope = { env: string; services: string[]; group?: undefined } | { group: string; env?: string; services?: undefined };

type Params = { get(k: string): string | null };

export const DEFAULT_RANGE = last(60);

// The levels offered as a minimum.
export const MIN_LEVELS: readonly { level: Level; label: string }[] = [
  { level: 0, label: "All" },
  { level: 3, label: "Info+" },
  { level: 4, label: "Warn+" },
  { level: 5, label: "Errors" },
];

const levelOf = (v: string | null): Level => Math.max(0, LEVELS.indexOf((v ?? "").toLowerCase() as (typeof LEVELS)[number])) as Level;

// "<ts>.<copy>.<hash>.<group>:<stream>": names come last because they can hold dots; neither can hold a colon. Without a
// group it is "<ts>.<copy>.<hash>.<stream>".
export const lineParam = (l: LineRef) => `${l.ts}.${l.copy}.${l.hash}.${l.group ? `${l.group}:` : ""}${l.stream}`;
export function parseLine(v: string | null): LineRef | null {
  const m = /^(\d{1,15})\.(\d{1,6})\.([0-9a-z]{1,16})\.(?:([^:]{1,512}):)?([^:]{1,512})$/.exec(v ?? "");
  return m ? { ts: Number(m[1]), copy: Number(m[2]), hash: m[3], ...(m[4] ? { group: m[4] } : {}), stream: m[5] } : null;
}
export const lineRef = (l: { ts: number; stream: string; group?: string; msg: string; copy: number }): LineRef =>
  ({ ts: l.ts, stream: l.stream, ...(l.group ? { group: l.group } : {}), copy: l.copy, hash: lineHash(l.msg) });
// The line as GET /api/logs/context takes it.
export const lineParams = (l: LineRef): Record<string, string> =>
  ({ stream: l.stream, ...(l.group ? { logGroup: l.group } : {}), ts: String(l.ts), hash: l.hash, copy: String(l.copy) });

const RANGE_KEYS = ["range", "from", "to", "minutes"];

export function readView(p: Params, now = Date.now()): LogView {
  const asked = RANGE_KEYS.some((k) => p.get(k));
  const { range, problem } = readRange(p, DEFAULT_RANGE, now);
  return {
    q: p.get("q") ?? "", level: levelOf(p.get("level")), range: asked ? range : null,
    ...(problem ? { problem } : {}), line: parseLine(p.get("line")), query: p.get("insights"),
  };
}

// The URL parameters a change of the view sets or removes (null), for writeSearch().
export function viewPatch(v: Partial<LogView>): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  if (v.q !== undefined) out.q = v.q.trim() ? v.q : null;
  if (v.level !== undefined) out.level = v.level ? LEVELS[v.level] : null;
  if (v.line !== undefined) out.line = v.line && lineParam(v.line);
  if (v.query !== undefined) out.insights = v.query;
  if (v.range !== undefined) {
    const p = new URLSearchParams();
    rangeToParams(p, v.range ?? undefined);
    for (const k of RANGE_KEYS) out[k] = p.get(k);
  }
  return out;
}

// The scope as the log API takes it.
export const scopeParams = (s: LogScope): Record<string, string> => (s.group !== undefined ? { group: s.group } : { env: s.env, services: s.services.join(",") });

// A page address for a view of these logs.
export function logsLink(s: LogScope, v: Partial<LogView>): string {
  const p = new URLSearchParams();
  if (s.env) p.set("env", s.env);
  if (s.group !== undefined) p.set("group", s.group);
  else p.set("service", s.services.join(","));
  for (const [k, x] of Object.entries(viewPatch(v))) if (x !== null) p.set(k, x);
  return `/logs?${p}`;
}

// A link to one line opens fixed moments around it, without the filter: whoever follows it sees the line where it happened,
// whenever they open it.
const LINK_BEFORE_MS = 5 * 60_000, LINK_AFTER_MS = 30_000;
export const lineLink = (s: LogScope, line: LineRef) =>
  logsLink(s, { line, range: { kind: "between", from: line.ts - LINK_BEFORE_MS, to: line.ts + LINK_AFTER_MS } });

// The level as part of the filter text, for places that keep only text (a saved query, a dashboard widget). Lines without a
// level stay down to Info, as they do on the page, so there the levels left out are named.
export function withLevel(q: string, level: Level): string {
  const base = q.trim();
  if (level <= 1) return base;
  const term = level <= 3 ? LEVELS.slice(1, level).map((l) => `-level:${l}`).join(" ") : `level:>=${LEVELS[level]}`;
  return base ? `(${base}) ${term}` : term;
}

// What "save this filter" keeps: the services as they were chosen, so that a filter for all of them (no list) is one for all of
// them, also for those that come later. undefined for a log group, which a saved filter can't name.
export function savedPayload(s: LogScope, v: Pick<LogView, "q" | "level" | "range">): LogQueryPayload | undefined {
  if (!s.services) return undefined;
  const { range } = v, long = !range ? 60 : range.kind === "last" ? range.minutes : (range.to - range.from) / 60_000;
  const minutes = Math.min(MAX_RANGE_DAYS * DAY_MIN, Math.max(1, Math.round(long)));
  return { env: s.env, ...(s.services.includes("all") ? {} : { services: s.services }), query: withLevel(v.q, v.level), minutes };
}

// The URL parameters that open a saved filter. One kept in the browser alone names no place: the services stay as they are.
export const savedPatch = (p: LogQueryPayload): Record<string, string | null> => ({
  ...(p.env ? { env: p.env } : {}), ...(p.env || p.services?.length ? { service: p.services?.join(",") || "all", group: null } : {}),
  ...viewPatch({ q: p.query, level: 0, range: last(p.minutes), line: null }),
});

// The last part of a log group's inventory key, which is its ARN: "/aws/lambda/health-checks".
export const groupName = (key: string) => /log-group:([^:]+)/.exec(key)?.[1] ?? key;

// The range that holds a line's whole request: the one chosen, or a quarter of an hour around the line when it is Live.
export function requestRange(range: TimeRange | null, ts: number, now = Date.now()): TimeRange {
  if (range) return range;
  return { kind: "between", from: ts - 15 * 60_000, to: Math.min(now, ts + 15 * 60_000) };
}

export const windowOf = (r: TimeRange, now = Date.now()) => {
  const { start, end } = resolveRange(r, now);
  return { from: start, to: end };
};

// Names without what they all begin with ("acme-orders", "acme-billing" → "orders", "billing"), for a narrow column where the
// shared part would be all there is to see.
export function shortNames(names: readonly string[]): string[] {
  if (names.length < 2) return [...names];
  let same = 0;
  while (names.every((n) => n[same] !== undefined && n[same] === names[0][same])) same++;
  const cut = names[0].slice(0, same).search(/[-_ /.][^-_ /.]*$/) + 1;
  return names.map((n) => n.slice(cut));
}
