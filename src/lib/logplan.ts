// A log query as CloudWatch Logs Insights clauses. The browser filters loaded lines with logquery.ts; a time range is
// read by Insights with the clauses built here from the same tree and the same patterns, so both select the same lines.
// What can't be said exactly in Insights is refused with a sentence, never approximated.
import { LEVEL_PATTERNS, rawValuesFor, type Level } from "./loglevel.ts";
import { fieldPatterns, wantedLevel, wantedNumber, type Node } from "./logquery.ts";

export interface LogPlan {
  // `parse` / `fields` commands the filter needs, in order.
  pre: string[];
  // A boolean expression, or undefined when every line matches.
  filter?: string;
}

// How a service: term is said in Insights: the server knows each service's log group and stream prefix.
export type ServiceClause = (match: (service: string) => boolean) => string;

export class PlanError extends Error {}

// Insights has no constants: `1 = 1` is refused and `filter true` silently matches nothing.
export const ALWAYS = "ispresent(@message)";
export const NEVER = "not ispresent(@message)";

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Inside an Insights /regex/ literal a slash must be escaped; one that already is stays as it is.
const slashes = (p: string) => p.replace(/\\[\s\S]|\//g, (m) => (m === "/" ? "\\/" : m));
const like = (field: string, pattern: string, flags = "i") => `${field} like /${flags ? `(?${flags})` : ""}${slashes(pattern)}/`;
const str = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const wild = (v: string) => v.split("*").map(escRe).join(".*");

// Names the capture groups of a shared pattern in turn: (a)|(b) → (?<x0>a)|(?<x1>b).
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
  const parts = [LEVEL_PATTERNS.json, LEVEL_PATTERNS.logfmt, LEVEL_PATTERNS.prefix].map((p, i) => named(p, `lv${i}`));
  return [...parts.map((p) => `parse @message /(?i)${slashes(p.pattern)}/`), `fields tolower(${coalesce(parts.flatMap((p) => p.groups))}) as lvraw`];
}
export const levelFilter = (accept: (l: Level) => boolean) => `lvraw in [${rawValuesFor(accept).map(str).join(", ")}]`;

const OPS: Record<string, (a: number, b: number) => boolean> = { "=": (a, b) => a === b, ">": (a, b) => a > b, ">=": (a, b) => a >= b, "<": (a, b) => a < b, "<=": (a, b) => a <= b };

// Flags both engines understand; the rest either don't change what matches (g, u, d) or can't be honoured.
function regexClause(re: RegExp): string {
  if (/\(\?<?[=!]/.test(re.source)) throw new PlanError("Look-around ((?=…), (?!…), (?<=…)) can't be used over a time range: CloudWatch doesn't support it. It works on live lines.");
  if (/\\[1-9]|\\k</.test(re.source)) throw new PlanError("Back-references (\\1) can't be used over a time range: CloudWatch doesn't support them. They work on live lines.");
  if (re.sticky) throw new PlanError("The y flag can't be used over a time range.");
  return like("@message", re.source, [...re.flags].filter((f) => "ims".includes(f)).join(""));
}

export function planQuery(node: Node | null | undefined, minLevel: Level, service: ServiceClause): LogPlan {
  const pre: string[] = [];
  const fields = new Map<string, { value: string; num: string; unit: string }>();
  let level = false;
  const needLevel = () => {
    if (!level) pre.push(...levelCommands());
    level = true;
  };

  // The commands that read one field: every pattern in order, the first match wins; then its number and unit.
  const fieldOf = (key: string) => {
    let f = fields.get(key);
    if (!f) {
      const id = `f${fields.size}`;
      const parts = fieldPatterns(key).map((p, i) => named(p, `${id}x${i}`));
      for (const p of parts) pre.push(`parse @message /(?i)${slashes(p.pattern)}/`);
      f = { value: `${id}v`, num: `${id}n`, unit: `${id}u` };
      pre.push(`fields ${coalesce(parts.flatMap((p) => p.groups))} as ${f.value}`);
      pre.push(`parse ${f.value} /(?i)^\\s*(?<${f.num}>-?\\d+(?:\\.\\d+)?)(?<${f.unit}>ms|s|m)?\\s*$/`);
      fields.set(key, f);
    }
    return f;
  };
  // Durations compare in milliseconds, like the browser: 2s = 2000.
  const compare = (f: { num: string; unit: string }, op: string, v: number) =>
    `((ispresent(${f.num}) and (not ispresent(${f.unit}) or ${f.unit} = "" or tolower(${f.unit}) = "ms") and ${f.num} ${op} ${v})` +
    ` or (tolower(${f.unit}) = "s" and ${f.num} * 1000 ${op} ${v}) or (tolower(${f.unit}) = "m" and ${f.num} * 60000 ${op} ${v}))`;

  const field = (n: Extract<Node, { t: "field" }>): string => {
    if (n.key === "level") {
      needLevel();
      const want = wantedLevel(n.v);
      return levelFilter((l) => l !== 0 && (n.hi === undefined ? OPS[n.op](l, want) : l >= want && l <= wantedLevel(n.hi)));
    }
    if (n.key === "service") {
      const re = n.v.includes("*") ? new RegExp(`^${wild(n.v)}$`, "i") : null;
      return service((s) => (re ? re.test(s) : s.toLowerCase() === n.v.toLowerCase()));
    }
    if (n.key === "stream" || n.key === "task") return like("@logStream", n.v.includes("*") ? `^${wild(n.v)}$` : escRe(n.v));
    const f = fieldOf(n.key);
    if (n.hi !== undefined) return `(${compare(f, ">=", wantedNumber(n.key, n.v))} and ${compare(f, "<=", wantedNumber(n.key, n.hi))})`;
    if (n.op !== "=") return compare(f, n.op, wantedNumber(n.key, n.v));
    const v = Number(n.v);
    if (n.v.includes("*")) return `(ispresent(${f.value}) and ${like(f.value, `^${wild(n.v)}$`)})`;
    const text = `(ispresent(${f.value}) and tolower(${f.value}) = ${str(n.v.toLowerCase())})`;
    return n.v.trim() !== "" && Number.isFinite(v) ? `(${compare(f, "=", v)} or ${text})` : text;
  };

  const expr = (n: Node): string => {
    switch (n.t) {
      case "and":
      case "or":
        return `(${expr(n.a)} ${n.t} ${expr(n.b)})`;
      case "not":
        return `not (${expr(n.a)})`;
      case "re":
        return regexClause(n.re);
      case "text":
        return like("@message", !n.phrase && n.v.includes("*") ? wild(n.v) : escRe(n.v));
      case "field":
        return field(n);
    }
  };

  const parts: string[] = [];
  if (minLevel) {
    needLevel();
    parts.push(levelFilter((l) => l >= minLevel));
  }
  if (node) parts.push(expr(node));
  return { pre, ...(parts.length ? { filter: parts.join(" and ") } : {}) };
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
// pointer (@ptr) is a base64 protobuf message whose field 2 is the line's position in the stream. AWS documents the
// pointer as opaque, so this is only ever a tie-breaker: anything unexpected yields undefined and the given order stays.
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
