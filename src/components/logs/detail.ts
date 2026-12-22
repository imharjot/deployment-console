// One line taken apart for its detail view: its fields with the filter terms that find or exclude them, and the id that ties
// the lines of one request together. Every term offered is run on the line itself first, so a click never leads to nothing.
import { jsonText, LongNumber, parseJson } from "../../lib/logjson.ts";
import { andTerms, facetTerm, parseQuery } from "../../lib/logquery.ts";
import { levelFromValue, levelOf, LEVELS } from "../../lib/loglevel.ts";
import { stripAnsi } from "../../lib/logregex.ts";

export interface Field {
  key: string; // dotted for a value inside an object: "req.url"
  value: string;
  term?: string; // finds the lines with this value; put "-" before it to exclude them. Absent when no filter can say it.
}

const MAX_FIELDS = 200;
const MAX_JSON = 1_048_576; // CloudWatch's longest line
const MAX_TERM = 300;

// A line's JSON object, also behind what a collector prints before it ("app-1 | {…}").
function objectOf(msg: string): Record<string, unknown> | null {
  const at = msg.indexOf("{");
  if (at < 0 || at > 200 || msg.length > MAX_JSON) return null;
  try {
    const o: unknown = parseJson(msg.slice(at));
    return typeof o === "object" && o !== null && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function flatten(o: Record<string, unknown>, before: string, out: [string, string][]) {
  for (const [k, v] of Object.entries(o)) {
    if (out.length >= MAX_FIELDS) return;
    const key = before ? `${before}.${k}` : k;
    const nested = typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof LongNumber) && Object.keys(v).length > 0;
    if (nested) flatten(v as Record<string, unknown>, key, out);
    else out.push([key, typeof v === "string" ? v : jsonText(v)]);
  }
}

const LOGFMT = /(?:^|\s)([A-Za-z_][\w.-]*)=(?:"((?:[^"\\]|\\.)*)"|([^\s"]+))/g;

// The term for one value: the field alone, else the value as text. Tried on the line, because a filter reads fields with
// patterns and can't reach every depth.
function termFor(key: string, value: string, msg: string): string | undefined {
  if (!value || value.length > MAX_TERM || /[\r\n]/.test(value)) return undefined;
  const level = /^(?:level|severity|lvl|levelname|loglevel)$/i.test(key) ? levelFromValue(value) : 0;
  const quoted = JSON.stringify(value);
  const candidates = [...(level ? [`level:${LEVELS[level]}`] : []), facetTerm(key, value), ...(value.length > 2 ? [quoted] : [])];
  return candidates.find((t) => {
    const p = parseQuery(t);
    return p.ok && p.q?.test({ msg, level: levelOf(msg), stream: "" });
  });
}

export function fieldsOf(msg: string): Field[] {
  const found: [string, string][] = [];
  const o = objectOf(msg);
  if (o) flatten(o, "", found);
  else for (const m of stripAnsi(msg).matchAll(LOGFMT)) if (found.length < MAX_FIELDS) found.push([m[1], m[2] ?? m[3]]);
  return found.map(([key, value]) => {
    const term = termFor(key, value, msg);
    return { key, value, ...(term ? { term } : {}) };
  });
}

// Best first: what a gateway or a tracer hands from service to service, then a service's own request number.
const REQUEST_IDS = ["traceid", "xrayid", "correlationid", "xcorrelationid", "xrequestid", "requestid", "reqid", "req.id", "request.id", "trace.id"];

// The id shared by all lines of one request, with the filter that finds them. Services name the field differently, so a
// long id is searched as text; a short one ("12") would match anything and stays with its field. All zeros is what a tracer
// writes when nothing is traced: every such line has it.
export function requestOf(fields: readonly Field[]): { key: string; value: string; term: string } | null {
  for (const id of REQUEST_IDS) {
    const f = fields.find((x) => {
      const key = x.key.toLowerCase().replace(/[_-]/g, "");
      return !/^(?:null|[0-]*)$/.test(x.value) && (key === id || (!id.includes(".") && key.endsWith(`.${id}`)));
    });
    if (!f || f.value.length > MAX_TERM) continue;
    const term = f.value.length >= 8 ? JSON.stringify(f.value) : f.term;
    if (term) return { key: f.key, value: f.value, term };
  }
  return null;
}

// What a term asks for, however it is written.
const meaning = (q: string) => {
  const p = parseQuery(q);
  return p.ok ? JSON.stringify(p.q?.node, (_, v: unknown) => (v instanceof RegExp ? String(v) : v)) : undefined;
};

// A filter with one more condition. One it already has isn't added again, and one that says the opposite ("only these" after
// "leave these out") makes room for it: together they would find nothing. What stands inside an OR is no condition yet.
export function addTerm(q: string, term: string): string {
  const base = q.trim();
  if (!base) return term;
  if (!parseQuery(base).ok) return `${base} ${term}`;
  const parts = andTerms(base), meanings = parts.map(meaning);
  if (meanings.includes(meaning(term))) return base;
  const opposite = meanings.indexOf(meaning(term[0] === "-" ? term.slice(1) : `-${term}`));
  if (opposite >= 0) return parts.with(opposite, term).join(" ");
  return `${parts.length > 1 ? base : parts[0]} ${term}`;
}
