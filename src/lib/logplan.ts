// A log query as CloudWatch Logs Insights clauses. The browser filters loaded lines with logquery.ts; a time range is
// read by Insights with the clauses built here from the same tree and the same patterns, so both select the same lines.
// What can't be said exactly in Insights is refused with a sentence, never approximated.
import { CADDY_LINE, CLEAN, DURATION_PATTERN, DURATION_UNITS, possibleUnits, SLOG_LINE, TIMED_NAME } from "./duration.ts";
import { fieldNames, fieldPatterns, maybeTimed } from "./logfields.ts";
import { LEVEL_PATTERNS, passesMin, rawValuesFor, type Level } from "./loglevel.ts";
import { colouredPattern, compare, valuePattern, wantedLevel, wantedNumber, type Node } from "./logquery.ts";
import { escapeRegex, forBrowser, PlanError, toInsights, wildcard } from "./logregex.ts";

export { PlanError };

export interface LogPlan {
  // `parse` / `fields` commands the filter needs, in order.
  pre: string[];
  // A boolean expression, or undefined when every line matches.
  filter?: string;
  // What the reader should tell the person about the result, when the live view would show more around the same matches.
  note?: string;
}

// CloudWatch refuses a query of more than 10,000 characters; the reader adds its own window, services and limit.
const MAX_CHARS = 9000;

// The live view shows a stack trace with the line it belongs to. Insights sees each line alone, so a trace's lines, which
// declare no level, are not in a result chosen by level.
export const LEVEL_NOTE = "Chosen by level: the lines of a stack trace have none of their own. Open an error and choose Lines around it to read its trace.";

// How a service: term is said in Insights: the server knows each service's log group and stream prefix.
export type ServiceClause = (match: (service: string) => boolean) => string;

// Insights has no constants: `1 = 1` is refused and `filter true` silently matches nothing.
export const ALWAYS = "ispresent(@message)";
export const NEVER = "not ispresent(@message)";

const parse = (field: string, pattern: string) => `parse ${field} /${toInsights(pattern, "i")}/`;
const like = (field: string, pattern: string, flags = "i") => `${field} like /${toInsights(pattern, flags)}/`;
const str = (v: string) => `"${v}"`;
// Multiplying by a unit; below a millisecond by dividing, which stays exact.
const times = (ms: number) => (ms === 1 ? "" : ms > 1 ? `* ${ms}` : `/ ${Math.round(1 / ms)}`);
// A number as Insights reads it: never 1e-7.
const num = (n: number) => (/e/.test(String(n)) ? n.toFixed(12).replace(/\.?0+$/, "") : String(n));

// Names the capture groups of a shared pattern in turn: (a)|(b) → (?<xa>a)|(?<xb>b).
function named(pattern: string, name: string): { pattern: string; groups: string[] } {
  const groups: string[] = [];
  const out = pattern.replace(/\\[\s\S]|\[(?:\\[\s\S]|[^\]\\])*\]|\((?!\?)/g, (m) => {
    if (m !== "(") return m;
    groups.push(`${name}${"abcdefgh"[groups.length]}`);
    return `(?<${groups[groups.length - 1]}>`;
  });
  return { pattern: out, groups };
}

// The first value present. Insights' coalesce takes at most 10 arguments, so longer lists nest.
function coalesce(names: string[]): string {
  if (names.length <= 10) return `coalesce(${names.join(", ")})`;
  const groups: string[] = [];
  for (let i = 0; i < names.length; i += 10) groups.push(coalesce(names.slice(i, i + 10)));
  return coalesce(groups);
}

// The commands that put a line's raw level in `lvraw` (lower case), read in the same order as rawLevel().
export function levelCommands(): string[] {
  const parts = Object.values(LEVEL_PATTERNS).map((p, i) => named(p, `lv${i}`));
  return [...parts.map((p) => parse("@message", p.pattern)), `fields tolower(${coalesce(parts.flatMap((p) => p.groups))}) as lvraw`];
}
export const levelFilter = (accept: (l: Level) => boolean) => `lvraw in [${rawValuesFor(accept).map(str).join(", ")}]`;
// passesMin() for Insights; undefined when every line passes. Down to info a line without a level stays, so what is left
// out is named instead of what is kept.
function minLevelFilter(min: Level): string | undefined {
  if (min <= 1) return undefined;
  return passesMin(0, min) ? `not (${levelFilter((l) => l !== 0 && l < min)})` : levelFilter((l) => l >= min);
}

// Whether a term asks for a level, so that a line which declares none is left out. -level:info keeps such lines.
function asksLevel(n: Node, not = false): boolean {
  if (n.t === "and" || n.t === "or") return asksLevel(n.a, not) || asksLevel(n.b, not);
  if (n.t === "not") return asksLevel(n.a, !not);
  return n.t === "field" && n.key === "level" && !not;
}

// A field ready to compare: the fields that hold its bare number and its milliseconds, and for each unit a bare number can be
// in, the field that says so. `named` units come from the field's own name.
interface Num {
  bare: string;
  ms: string;
  units: { when: string; ms: number; named: boolean }[];
}

export function planQuery(node: Node | null | undefined, minLevel: Level, service: ServiceClause): LogPlan {
  const pre: string[] = [];
  const values = new Map<string, string>();
  const numbers = new Map<string, Num>();
  let level = false;
  // Each pattern is parsed once however many fields read it (duration and took share one): Insights can't compile a query
  // that parses the same pattern twice.
  const parsed = new Map<string, string[]>();
  const groupsOf = (pattern: string): string[] => {
    let g = parsed.get(pattern);
    if (!g) {
      const p = named(pattern, `p${parsed.size}`);
      pre.push(parse("@message", p.pattern));
      parsed.set(pattern, (g = p.groups));
    }
    return g;
  };
  const needLevel = () => {
    if (!level) pre.push(...levelCommands());
    level = true;
  };

  // The commands that read one field: every pattern in order, the first match wins.
  const valueOf = (key: string) => {
    let f = values.get(key);
    if (!f) {
      f = `f${values.size}v`;
      pre.push(`fields ${coalesce(fieldPatterns(key).flatMap(groupsOf))} as ${f}`);
      values.set(key, f);
    }
    return f;
  };
  // The same for a comparison, after the rules of unitOf() in duration.ts.
  const numberOf = (key: string): Num => {
    let f = numbers.get(key);
    if (f) return f;
    const id = `n${numbers.size}`;
    let value = `${id}v`;
    const units: Num["units"] = [];
    if (maybeTimed(key)) {
      const parts = fieldPatterns(key, true).map(groupsOf);
      const name = `${id}k`;
      pre.push(`fields ${coalesce(parts.flatMap((g) => g.slice(1)))} as ${value}, ${coalesce(parts.map((g) => g[0]))} as ${name}`);
      const conditions = possibleUnits(fieldNames(key)).map((u) => ({ is: like(name, u.name, ""), ms: u.ms, named: true }));
      const timed = like(name, TIMED_NAME), caddy = like("@message", CADDY_LINE, "");
      conditions.push({ is: `${timed} and ${caddy}`, ms: 1000, named: false });
      const slog = `${like("@message", SLOG_LINE, "")} and ${like(value, "^-?\\d+$", "")}`;
      conditions.push({ is: `${timed} and not (${caddy}) and ${slog}`, ms: 1 / 1_000_000, named: false });
      units.push(...conditions.map((c, i) => ({ when: `${id}u${i}`, ms: c.ms, named: c.named })));
      pre.push(`fields ${conditions.map((c, i) => `(${c.is}) as ${id}u${i}`).join(", ")}`);
    } else value = valueOf(key);
    const d = named(DURATION_PATTERN, `${id}d`);
    const [bare, ...amounts] = d.groups;
    const sum = amounts.map((a, i) => `coalesce(${a}, 0) ${times(DURATION_UNITS[i][1])}`.trimEnd());
    pre.push(parse(value, d.pattern), `fields ${CLEAN(sum.join(" + "))} as ${id}m, ${coalesce(amounts)} as ${id}a`);
    f = { bare, ms: `(ispresent(${id}a) and ${id}m`, units };
    numbers.set(key, f);
    return f;
  };

  // comparable() of duration.ts, said as conditions: the unit a bare number is in decides what is compared.
  const comparison = (key: string, op: string, v: string): string => {
    const want = wantedNumber(key, v), test = `${op} ${num(want.n)}`;
    const { bare, ms, units } = numberOf(key);
    const scaled = units.filter((u) => want.unit || !u.named);
    const cases = scaled.map((u) => `(${u.when} and ${CLEAN(`${bare} ${times(u.ms)}`)} ${test})`);
    cases.push(`(${[...scaled.map((u) => `not ${u.when}`), `${bare} ${test}`].join(" and ")})`);
    return `((ispresent(${bare}) and (${cases.join(" or ")})) or ${ms} ${test}))`;
  };

  const text = (v: string, phrase: boolean) =>
    like("@message", !phrase && v.includes("*") ? wildcard(v, true) : (colouredPattern(v) ?? escapeRegex(v)));

  const field = (n: Extract<Node, { t: "field" }>): string => {
    if (n.key === "level") {
      needLevel();
      const want = wantedLevel(n.v);
      return levelFilter((l) => l !== 0 && (n.hi === undefined ? compare(l, n.op, want) : l >= want && l <= wantedLevel(n.hi)));
    }
    if (n.key === "service") {
      const re = n.v.includes("*") ? new RegExp(forBrowser(wildcard(n.v)), "i") : null;
      return service((s) => (re ? re.test(s) : s.toLowerCase() === n.v.toLowerCase()));
    }
    if (n.key === "stream" || n.key === "task") return like("@logStream", n.v.includes("*") ? wildcard(n.v) : escapeRegex(n.v));
    if (n.hi !== undefined) return `(${comparison(n.key, ">=", n.v)} and ${comparison(n.key, "<=", n.hi)})`;
    if (n.op !== "=") return comparison(n.key, n.op, n.v);
    const f = valueOf(n.key);
    // Never `=`: Insights compares "10.0" and "10" as equal numbers even when both are text.
    const same = `(ispresent(${f}) and ${like(f, valuePattern(n))})`;
    return n.literal === undefined ? same : `(${same} or (not ispresent(${f}) and ${text(n.literal, false)}))`;
  };

  const expr = (n: Node): string => {
    switch (n.t) {
      case "and":
      case "or":
        return `(${expr(n.a)} ${n.t} ${expr(n.b)})`;
      case "not":
        return `not (${expr(n.a)})`;
      case "re":
        return like("@message", n.re.source, n.re.flags);
      case "text":
        return text(n.v, n.phrase);
      case "field":
        return field(n);
    }
  };

  const parts: string[] = [];
  const min = minLevelFilter(minLevel);
  if (min) {
    needLevel();
    parts.push(min);
  }
  if (node) parts.push(expr(node));
  if (pre.join("").length + parts.join("").length > MAX_CHARS) {
    throw new PlanError(
      "This filter is too long to run over a time range: CloudWatch takes 10,000 characters. Compare fewer fields at once, or search for text.",
    );
  }
  const byLevel = (minLevel > 0 && !passesMin(0, minLevel)) || (!!node && asksLevel(node));
  return { pre, ...(parts.length ? { filter: parts.join(" and ") } : {}), ...(byLevel ? { note: LEVEL_NOTE } : {}) };
}

// ---------- histogram ----------

const STEPS: readonly [ms: number, text: string][] = [
  [1_000, "1s"], [5_000, "5s"], [10_000, "10s"], [30_000, "30s"], [60_000, "1m"], [300_000, "5m"], [600_000, "10m"], [1_800_000, "30m"],
  [3_600_000, "1h"], [10_800_000, "3h"], [21_600_000, "6h"], [43_200_000, "12h"], [86_400_000, "1d"],
];
// The bar width for a window: the smallest step that needs at most `max` bars.
export function binFor(rangeMs: number, max = 120): { ms: number; text: string } {
  const [ms, text] = STEPS.find(([s]) => rangeMs / s <= max) ?? STEPS[STEPS.length - 1];
  return { ms, text };
}

// ---------- order ----------

// Insights returns lines that share a millisecond in no particular order, which would shuffle a stack trace. Its line
// pointer (@ptr) is a base64 protobuf message whose field 2 is the line's position among those CloudWatch received together.
// AWS documents the pointer as opaque, so this is only ever a tie-breaker: anything unexpected yields undefined and the given
// order stays.
export function ptrOffset(ptr: string | undefined): bigint | undefined {
  if (!ptr) return undefined;
  let b: Uint8Array;
  try {
    b = Uint8Array.from(atob(ptr), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
  let i = 0;
  const varint = (): bigint | undefined => {
    let r = BigInt(0), shift = BigInt(0);
    while (i < b.length && shift < BigInt(70)) {
      const x = b[i++];
      r |= BigInt(x & 127) << shift;
      if (x < 128) return r;
      shift += BigInt(7);
    }
    return undefined;
  };
  while (i < b.length) {
    const key = varint();
    if (key === undefined) return undefined;
    const no = Number(key >> BigInt(3)), wire = Number(key & BigInt(7));
    if (wire === 0) {
      const v = varint();
      if (no === 2 || v === undefined) return v;
    } else if (wire === 2) {
      const n = varint();
      if (n === undefined) return undefined;
      i += Number(n);
    } else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else return undefined;
  }
  return undefined;
}

type Row = Record<string, string>;

// Which of two rows of one stream and millisecond was written first (negative: a). Positions only compare within what
// CloudWatch received together, so the time it did decides first, where the query asked for it.
export function byWriting(a: Row, b: Row): number {
  const x = a["@ingestionTime"], y = b["@ingestionTime"];
  if (x && y && x !== y) return x < y ? -1 : 1;
  const i = ptrOffset(a["@ptr"]), j = ptrOffset(b["@ptr"]);
  return i === undefined || j === undefined || i === j ? 0 : i < j ? -1 : 1;
}

// Whether rows run from the oldest line to the newest; the usual order is the other way round.
export const oldestFirst = (rows: readonly Row[]) => (rows[0]?.["@timestamp"] ?? "") < (rows.at(-1)?.["@timestamp"] ?? "");

// The answer to a query someone wrote, with the lines of each stream that share a millisecond in the order they were written,
// in the direction of the rest. Rows that aren't lines stay as they are.
export function inWrittenOrder(rows: Row[]): Row[] {
  if (!rows.every((r) => r["@timestamp"] && r["@message"] !== undefined)) return rows;
  const ties = new Map<string, number[]>(); // where the rows of one stream and millisecond stand
  rows.forEach((r, i) => {
    const k = `${r["@timestamp"]}|${r["@log"] ?? ""}|${r["@logStream"] ?? ""}`, had = ties.get(k);
    if (had) had.push(i);
    else ties.set(k, [i]);
  });
  const s = oldestFirst(rows) ? 1 : -1, out = [...rows];
  for (const at of ties.values()) {
    if (at.length > 1) at.map((i) => rows[i]).sort((a, b) => s * byWriting(a, b)).forEach((r, k) => (out[at[k]] = r));
  }
  return out;
}
