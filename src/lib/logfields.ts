// Where a field's value is read from a log line, and how paths are grouped. The filter in the browser and the one Logs
// Insights runs are built from these same patterns (logquery.ts, logplan.ts), and so are the facet counts, so a click on
// a facet selects exactly the lines it counted.
import { possibleUnits, TIMED_NAME } from "./duration.ts";
import { escapeRegex, forBrowser, glob, untilKey } from "./logregex.ts";

const ALIASES: Record<string, string[]> = {
  status: ["statusCode", "status", "httpStatus", "code"],
  httpstatus: ["statusCode", "status", "httpStatus"],
  path: ["url", "uri", "path"],
  url: ["url", "uri", "path"],
  method: ["method"],
  duration: ["responseTime", "took", "duration", "durationMs", "totalDuration", "elapsed"],
  responsetime: ["responseTime", "took", "duration"],
  msg: ["msg", "message"],
  message: ["msg", "message"],
  host: ["host", "hostname"],
  requestid: ["reqId", "requestId", "request_id"],
};
const TIMED_RE = new RegExp(TIMED_NAME, "i");
// Fields whose bare numbers may need a unit: comparing them also needs the name that was found.
export const maybeTimed = (key: string) => fieldNames(key).some((n) => TIMED_RE.test(n)) || possibleUnits(fieldNames(key)).length > 0;

const lastPart = (key: string) => key.slice(key.lastIndexOf(".") + 1);
export const isPathKey = (key: string) => /^(?:path|url|uri)$/i.test(lastPart(key));
export const isMessageKey = (key: string) => /^(?:msg|message)$/i.test(lastPart(key));

const VALUE = String.raw`(?:"([^"\\]*+(?:\\[^\n][^"\\]*+)*+)"|(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)|(true|false|null))`;
const WS = " *"; // between a key, its colon and its value
const quoted = (name: string) => String.raw`"${escapeRegex(name)}"${WS}:`;

// The names a key is read under, best first. A dotted key is taken literally: someone who writes a path means that path.
export function fieldNames(key: string): string[] {
  const names = key.includes(".") ? [key] : [...(ALIASES[key.toLowerCase()] ?? []), key];
  return names.filter((n, i) => names.findIndex((x) => x.toLowerCase() === n.toLowerCase()) === i);
}

// A field's patterns, best name first: JSON `"key": value` (string, number, true/false/null), then logfmt `key=value`.
// A dotted key (user.id) is that very name, or the id directly inside a user object. Case-insensitive; the value is the
// first group that matched. With `named`, group 1 is the name itself and the value follows.
export function fieldPatterns(key: string, named = false): string[] {
  const parts = key.split(".").filter(Boolean);
  const name = (n: string) => (named ? `(${escapeRegex(n)})` : escapeRegex(n));
  const out = fieldNames(key).flatMap((n) => [
    String.raw`"${name(n)}"${WS}:${WS}${VALUE}`,
    String.raw`(?:^|[ \t\r\n])${name(n)}=(?:"([^"\\]*+(?:\\[^\n][^"\\]*+)*+)"|([^ \t\r\n"][^ \t\r\n]*))`,
  ]);
  if (parts.length > 1) {
    const last = parts.length - 1;
    const way = parts.slice(1).map((p, i) => (i + 1 < last ? `${untilKey(quoted(p))}${WS}\\{` : "")).join("");
    const end = named ? untilKey(quoted(parts[last])).replace(/"([^"]*)"([^"]*)$/, '"($1)"$2') : untilKey(quoted(parts[last]));
    out.push(`${quoted(parts[0])}${WS}\\{${way}${end}${WS}${VALUE}`);
  }
  return out;
}

const extractors = new Map<string, RegExp[]>();
function extractorsFor(key: string, named: boolean): RegExp[] {
  const id = named ? `${key}:` : key;
  let r = extractors.get(id);
  if (!r) extractors.set(id, (r = fieldPatterns(key, named).map((p) => new RegExp(forBrowser(p), "i"))));
  return r;
}
// A field's raw value (JSON escapes left as written), or undefined when the line doesn't have it.
export function extract(msg: string, key: string): string | undefined {
  for (const re of extractorsFor(key, false)) {
    const m = re.exec(msg);
    if (m) return m[1] ?? m[2] ?? m[3];
  }
  return undefined;
}
// The same, with the name that was found: `duration` may be responseTime on one line and took on the next.
export function extractNamed(msg: string, key: string): { name: string; value: string } | undefined {
  for (const re of extractorsFor(key, true)) {
    const m = re.exec(msg);
    if (m) return { name: m[1], value: m[2] ?? m[3] ?? m[4] };
  }
  return undefined;
}

// ---------- paths ----------

// The parts of a path that differ per request, in the order they are replaced. Each part's length is bounded so that no text
// fits two of them: 24 digits are an id, never a number, and pathPattern() can say "exactly the paths grouped here".
const PATH_PARTS: readonly { mark: string; re: string; whole: boolean }[] = [
  { mark: ":uuid", re: "[0-9a-f]{8}-[0-9a-f-]{27,}", whole: false },
  { mark: ":id", re: "[0-9a-f]{24,}", whole: true },
  { mark: ":n", re: String.raw`\d{1,23}`, whole: true },
  { mark: ":lot", re: String.raw`[a-z]{2,}-\d{1,20}`, whole: true },
];
const GROUPERS = PATH_PARTS.map((p) => ({ re: new RegExp(p.whole ? `/${p.re}(?=/|$)` : p.re, "gi"), to: p.whole ? `/${p.mark}` : p.mark }));
// "/orders/123?page=2" → "/orders/:n": the requests of one route, whatever their ids and query string.
export const groupPath = (p: string) => GROUPERS.reduce((s, g) => s.replace(g.re, g.to), p.split("?")[0]);

// The pattern (anchored, case-insensitive) of the raw values a path term selects: the path as typed, with any query
// string, where :n, :id, :uuid and :lot stand for what groupPath() put them in for. `star` lets * stand for anything.
export function pathPattern(want: string, star: boolean): string {
  const piece = (text: string) =>
    text.split(/(:uuid|(?<=\/):(?:id|n|lot)(?=\/|$))/i).map((part, i) => {
      const mark = i % 2 ? PATH_PARTS.find((p) => p.mark === part.toLowerCase()) : undefined;
      return mark ? `(?:${mark.re}|${mark.mark})` : escapeRegex(part);
    }).join("");
  const query = want.includes("?") ? "" : String.raw`(?:\?[^\n]*)?`;
  return `^${glob(star ? want.split("*").map(piece) : [piece(want)], false)}${query}$`;
}

// ---------- facets ----------

// Top values of a few common fields, for the facet sidebar. Sampled from the newest lines to stay cheap.
export const FACET_FIELDS = ["status", "method", "path"] as const;
export type FacetField = (typeof FACET_FIELDS)[number];

// The status facet lists HTTP codes only: apps log their own `status` / `code` fields ("active", "P2002"), which
// still match a `status:` query but are not response codes.
export function facetValue(msg: string, field: FacetField): string | undefined {
  const v = extract(msg, field);
  if (!v) return undefined;
  if (field === "status") return /^[1-5]\d\d$/.test(v) ? v : undefined;
  return (field === "path" ? groupPath(v) : v.toUpperCase()) || undefined;
}

// The filter term for a facet row: `:=` takes the value as it is (no wildcards, no text fallback), so the term selects
// the lines that were counted and no others.
export const facetTerm = (field: string, value: string) => `${field}:=${/^[\w./:-]+$/.test(value) ? value : `"${value.replace(/["\\]/g, "\\$&")}"`}`;
