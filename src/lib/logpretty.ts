// The readable one-line summary of a structured (JSON) log line: the message, the error, the request, then the other fields.
// The rule that keeps it honest: a field is left out of the rest only when it was really printed, and fields that don't
// fit are counted ("+3 fields"). Two things are left out without a sign, because nearly every line has them: the
// envelope (below), and what an error or a request holds beside its summary (stack, headers). The open line shows them.
// Plain text passes through without its terminal colours. Only called for the rows on screen, so parsing cost is
// irrelevant even on 200k-line buffers.
import { formatDuration, parseDuration, unitOf } from "./duration.ts";
import { jsonText, LongNumber, parseJson } from "./logjson.ts";
import { levelFromValue } from "./loglevel.ts";
import { stripAnsi } from "./logregex.ts";

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof LongNumber);
const isText = (v: unknown): v is string => typeof v === "string" && v !== "";

// The time, level and process a line carries for machines: the row shows the first two, the last only repeats.
const ENVELOPE = new Set(["time", "timestamp", "@timestamp", "ts", "pid", "hostname"]);
const LEVEL_KEYS = new Set(["level", "severity", "lvl", "levelname"]);
const MAX_REST = 6;

// An error as one text: a string as it is, an object as "Type: message"; undefined when it is neither.
function errorText(v: unknown): string | undefined {
  if (isText(v)) return v;
  if (!isObject(v) || !isText(v.message)) return undefined;
  return `${isText(v.type) ? v.type : isText(v.name) ? v.name : "Error"}: ${v.message}`;
}
// "GET /orders" from pino's req ({ method, url }) and Caddy's request ({ method, uri }).
const requestText = (v: unknown): string | undefined =>
  isObject(v) && isText(v.method) ? [v.method, v.url ?? v.uri].filter(isText).join(" ") : undefined;
const statusText = (v: unknown): string | undefined => (typeof v === "number" && v >= 100 && v <= 599 ? `→ ${v}` : undefined);

// A field of the rest. A time written as a bare number gets the unit it was read with, so a wrong guess can be seen.
function fieldText(key: string, v: unknown, line: string): string {
  if (typeof v === "number" || v instanceof LongNumber) {
    const d = parseDuration(String(v)), u = unitOf(key, String(v), line);
    if (d && u) return `${key}=${formatDuration(d.n * u.ms)}`;
  }
  return `${key}=${typeof v === "object" ? jsonText(v) : String(v)}`;
}

export function prettyLine(raw: string): string {
  const t = raw.trimStart();
  if (t[0] !== "{" || t.length > 20_000) return stripAnsi(raw);
  let o: Json;
  try {
    o = parseJson(t) as Json;
  } catch {
    return stripAnsi(raw);
  }
  const parts: string[] = [];
  const shown = new Set<string>();
  // Print the first of these keys that has something to print; the others stay for the rest.
  const print = (keys: string[], as: (v: unknown) => string | undefined) => {
    for (const k of keys) {
      const text = Object.hasOwn(o, k) ? as(o[k]) : undefined;
      if (text === undefined) continue;
      parts.push(text);
      shown.add(k);
      return;
    }
  };
  print(["msg", "message"], (v) => (isText(v) ? v : undefined));
  // The error comes right after the message: a long line is cut at its end.
  print(["err"], errorText);
  print(["error"], errorText);
  print(["req", "request"], requestText);
  print(["res"], (v) => (isObject(v) ? statusText(v.statusCode) : undefined));
  if (!shown.has("res")) print(["status"], statusText);
  print(["responseTime"], (v) => (typeof v === "number" ? formatDuration(v) : undefined));
  const rest = Object.keys(o).filter((k) => {
    if (shown.has(k) || ENVELOPE.has(k)) return false;
    if (k === "logger" && String(o[k]).startsWith("http.log.access")) return false; // Caddy's access log says it on every line
    if (LEVEL_KEYS.has(k)) return !levelFromValue(String(o[k]));
    return k !== "v" || typeof o[k] !== "number"; // pino's format version
  });
  parts.push(...rest.slice(0, MAX_REST).map((k) => fieldText(k, o[k], t)));
  const more = rest.length - MAX_REST;
  if (more > 0) parts.push(`+${more} ${more === 1 ? "field" : "fields"}`);
  return stripAnsi(parts.join("  ")) || raw;
}
