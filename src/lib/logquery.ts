// Log query language — Railway-style (`@attr:value`, AND / OR / -, "phrases", parentheses, > >= < <= and a..b)
// plus /regex/flags and * wildcards. Compiled once into a predicate that runs on the raw line: fields are pulled out
// with regexes (logfields.ts), never JSON.parse per line, so 200k lines filter in ~100ms.
//
//   level:error          level:>=warn         status:>=500        status:500..599     duration:>1.5s
//   path:/api/v2/orders*  method:POST          service:worker      "slow query"        /timeout|ECONNRESET/i
//   user.id:42           -health  NOT redis   (Prisma OR Kafka) level:error           status:=200 (that value only)
//
// What developers paste is text, not syntax: /api/users, http://host/x, handler(ctx) and localhost:5432 find the lines
// that contain them. key:value reads the field, and on a line without that field looks for the text "key:value".
//
// A query also runs in CloudWatch Logs Insights over days of logs: logplan.ts turns the same tree and the same patterns
// into an Insights filter, so both show the same lines. Whatever is added here must be added there.
import { comparable, parseDuration } from "./duration.ts";
import { extract, extractNamed, isMessageKey, isPathKey, maybeTimed, pathPattern } from "./logfields.ts";
import { levelFromValue, type Level } from "./loglevel.ts";
import { ANSI, escapeRegex, forBrowser, wildcard } from "./logregex.ts";

export { FACET_FIELDS, facetTerm, facetValue, type FacetField } from "./logfields.ts";

export interface LineCtx {
  msg: string;
  level: Level;
  stream: string;
  service?: string; // which service wrote it; without one, service: falls back to the stream name
}

export type Node =
  | { t: "and" | "or"; a: Node; b: Node }
  | { t: "not"; a: Node }
  | { t: "text"; v: string; phrase: boolean }
  | { t: "re"; re: RegExp }
  // `hi` ends a range; `exact` (typed as :=) takes v as it is; `literal` is the text a line without the field may contain.
  | { t: "field"; key: string; op: "=" | ">" | ">=" | "<" | "<="; v: string; hi?: string; exact?: boolean; literal?: string };

export interface Compiled {
  test(l: LineCtx): boolean;
  // Where the positive terms match in a displayed text, [start, end) in order and never overlapping. Every term keeps its
  // own flags, and slicing by these positions leaves the text exactly as it was.
  matchRanges(text: string): [number, number][];
  fields: string[];
  node?: Node; // the parsed query, for logplan.ts
}

// `hint` is advice about a query that works but may not mean what was typed.
export type ParseResult = { ok: true; q: Compiled | null; hint?: string } | { ok: false; error: string; at: number };

// ---------- tokenizer ----------
type Tok = { k: "word" | "phrase" | "re" | "lp" | "rp" | "and" | "or" | "not" | "neg"; v: string; flags?: string; at: number };

// A regex literal at `from`: the first unescaped slash must end the token, with nothing but valid flags after it.
// Anything else that starts with a slash is a path: /health, /api/users, /api/gigs.
function regexAt(src: string, from: number): { body: string; flags: string; end: number } | null {
  const m = /^\/((?:\\[^]|[^/\\])+)\/([a-z]*)(?=[\s)]|$)/.exec(src.slice(from));
  if (!m || !/^[dgimsuy]*$/.test(m[2]) || new Set(m[2]).size !== m[2].length) return null;
  return { body: m[1], flags: m[2], end: from + m[0].length };
}

// `stop`: a character that ends the filter where it stands outside quotes and regular expressions.
function tokenize(src: string, stop?: string): { toks: Tok[]; end: number } {
  const out: Tok[] = [];
  let i = 0;
  let groups = 0; // open ( … ); a ) without one is text, as in a pasted handler(ctx, req)
  const readQuoted = (): string => {
    let s = "";
    i++; // opening "
    while (i < src.length && src[i] !== '"') {
      if (src[i] === "\\" && i + 1 < src.length) {
        s += src[i + 1];
        i += 2;
      } else s += src[i++];
    }
    if (src[i] !== '"') throw Object.assign(new Error("unclosed quote"), { at: i });
    i++;
    return s;
  };
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === stop) break;
    const at = i;
    const re = c === "/" ? regexAt(src, i) : null;
    if (c === "(") {
      out.push({ k: "lp", v: c, at });
      groups++;
      i++;
    } else if (c === ")" && groups) {
      out.push({ k: "rp", v: c, at });
      groups--;
      i++;
    } else if (c === '"') {
      out.push({ k: "phrase", v: readQuoted(), at });
    } else if (re) {
      out.push({ k: "re", v: re.body, flags: re.flags, at });
      i = re.end;
    } else if (c === "-" && i + 1 < src.length && !/\s/.test(src[i + 1])) {
      out.push({ k: "neg", v: "-", at });
      i++;
    } else {
      // A word runs to whitespace or the ) that closes a group; its own parentheses belong to it, and a quoted value
      // may follow "key:".
      let w = "";
      let open = 0;
      while (i < src.length && !/\s/.test(src[i]) && src[i] !== stop) {
        if (src[i] === "(") {
          if (/^(?:AND|OR|NOT)$/.test(w)) break;
          open++;
        } else if (src[i] === ")") {
          if (open) open--;
          else if (groups) break;
        } else if (src[i] === '"' && /:[<>=]*$/.test(w)) {
          w += JSON.stringify(readQuoted()); // keep quoting so the field parser knows it was a phrase
          continue;
        }
        w += src[i++];
      }
      if (w === "AND") out.push({ k: "and", v: w, at });
      else if (w === "OR") out.push({ k: "or", v: w, at });
      else if (w === "NOT") out.push({ k: "not", v: w, at });
      else out.push({ k: "word", v: w, at });
    }
  }
  return { toks: out, end: i };
}

// Where the first | that is neither quoted nor part of a regular expression stands: the end of a filter that has a command
// of Logs Insights behind it. -1 when there is none.
export function barIn(src: string): number {
  try {
    const { end } = tokenize(src, "|");
    return end < src.length ? end : -1;
  } catch {
    return -1; // an unclosed quote runs to the end
  }
}

// The conditions of a filter that must all hold, each as it was typed: "a (b OR c) NOT d" has three. Alternatives are one
// condition, and come in parentheses so that another one can stand beside them.
export function andTerms(src: string): string[] {
  const parts: { at: number; end?: number }[] = [];
  let depth = 0, inside = false;
  for (const t of tokenize(src).toks) {
    if (!depth && t.k === "or") return [`(${src.trim()})`];
    if (!inside && parts.length) parts[parts.length - 1].end ??= t.at;
    if (!depth && t.k === "and") continue;
    if (!inside) parts.push({ at: t.at });
    if (t.k === "lp") depth++;
    if (t.k === "rp") depth--;
    inside = depth > 0 || t.k === "neg" || t.k === "not";
  }
  return parts.map((p) => src.slice(p.at, p.end).trim());
}

// "error or warn" looks for the word "or", which is right for a pasted sentence and surprising for a filter: say so.
function hintFor(toks: Tok[]): string | undefined {
  const w = toks.find((t, i) => i > 0 && i < toks.length - 1 && t.k === "word" && /^(?:and|or)$/i.test(t.v));
  return w && `"${w.v}" is searched as a word. Write ${w.v.toUpperCase()} in capitals to combine terms.`;
}

// ---------- parser ----------
const FIELD_RE = /^@?([A-Za-z_][\w.-]*):(>=|<=|>|<|=)?(.*)$/;

// Whole characters, as CloudWatch counts them: without the u flag `.` is half an emoji. That flag also refuses harmless
// escapes such as \\- so a pattern that only works without it still runs.
function unicodeRegex(body: string, flags: string): RegExp {
  try {
    return new RegExp(body, flags.includes("u") ? flags : `${flags}u`);
  } catch {
    return new RegExp(body, flags);
  }
}

function parseTokens(toks: Tok[]): Node | null {
  let p = 0;
  const peek = () => toks[p];
  const fail = (msg: string, at = peek()?.at ?? -1): never => {
    throw Object.assign(new Error(msg), { at });
  };

  function primary(): Node {
    const t = toks[p++];
    if (!t) return fail("expected a term");
    if (t.k === "lp") {
      const n = orExpr();
      if (peek()?.k !== "rp") fail("missing )");
      p++;
      return n;
    }
    if (t.k === "phrase") return { t: "text", v: t.v, phrase: true };
    if (t.k === "re") {
      try {
        return { t: "re", re: unicodeRegex(t.v, t.flags ?? "") };
      } catch (e) {
        return fail(`bad regex: ${(e as Error).message}`, t.at);
      }
    }
    if (t.k === "word") {
      const m = FIELD_RE.exec(t.v);
      // http://host/x is an address, not a field called http.
      if (m && m[3] !== "" && (m[2] || !m[3].startsWith("//"))) {
        // status:(500 OR 502): a word keeps its own parentheses, so this would silently look for the value "(500".
        if (m[3].startsWith("(")) fail(`${m[1]}: takes one value. Write (${m[1]}:a OR ${m[1]}:b), or put pasted text in quotes`, t.at);
        const v: string = m[3].startsWith('"') ? JSON.parse(m[3]) : m[3];
        const key = m[1].toLowerCase();
        const range = m[2] ? null : /^(.+?)\.\.(.+)$/.exec(v);
        const ends = key === "level" ? /^[a-z0-9]+$/i.test(range?.[1] ?? "") : range && parseDuration(range[1]) && parseDuration(range[2]);
        if (range && ends) return { t: "field", key, op: ">=", v: range[1], hi: range[2] };
        if (m[2] === "=") return { t: "field", key, op: "=", v, exact: true };
        if (m[2]) return { t: "field", key, op: m[2] as ">", v };
        return { t: "field", key, op: "=", v, literal: `${m[1]}:${v}` };
      }
      return { t: "text", v: t.v, phrase: false };
    }
    return fail(`unexpected ${t.v}`, t.at);
  }
  function unary(): Node {
    const t = peek();
    if (t && (t.k === "neg" || t.k === "not")) {
      p++;
      return { t: "not", a: unary() };
    }
    return primary();
  }
  function andExpr(): Node {
    let n = unary();
    for (;;) {
      const t = peek();
      if (!t || t.k === "or" || t.k === "rp") return n;
      if (t.k === "and") p++;
      n = { t: "and", a: n, b: unary() };
    }
  }
  function orExpr(): Node {
    let n = andExpr();
    while (peek()?.k === "or") {
      p++;
      n = { t: "or", a: n, b: andExpr() };
    }
    return n;
  }
  if (!toks.length) return null;
  const n = orExpr();
  if (p < toks.length) fail(`unexpected ${toks[p].v}`, toks[p].at);
  return n;
}

// ---------- terms ----------
// "error", "warning", "50" → the level a level: term asks for (1–6 also work as plain numbers).
export function wantedLevel(v: string): number {
  const n = /^[1-6]$/.test(v) ? Number(v) : levelFromValue(v);
  if (!n) throw Object.assign(new Error(`unknown level "${v}"`), { at: -1 });
  return n;
}

// The value a comparison asks for: a number, or a duration with its unit. Anything else would silently match nothing.
export function wantedNumber(key: string, v: string): { n: number; unit: boolean } {
  const d = parseDuration(v);
  if (!d) throw Object.assign(new Error(`${key}: needs a number or a duration such as 250ms, 2s or 1m30s to compare with, not "${v}"`), { at: -1 });
  return d;
}

// A text term with spaces or key=value in it, for lines with terminal colours: a logger changes colour between words, which
// can't be seen on screen and must not hide the match. undefined when the term has no place for a colour.
export function colouredPattern(v: string): string | undefined {
  const parts = v.split(/([\s=:[\]()]+)/).filter(Boolean);
  return parts.length > 1 ? parts.map(escapeRegex).join(`(?:${ANSI})*`) : undefined;
}

// What `key:value` compares the field's value with, as one pattern both engines run: a path with or without its query
// string, any part of a message, else the whole value. Case-insensitive.
export function valuePattern(n: Extract<Node, { t: "field" }>): string {
  const star = !n.exact;
  if (isPathKey(n.key)) return pathPattern(n.v, star);
  return star ? wildcard(n.v, isMessageKey(n.key)) : `^${escapeRegex(n.v)}$`;
}

export function compare(a: number, op: string, b: number): boolean {
  return op === ">" ? a > b : op === ">=" ? a >= b : op === "<" ? a < b : op === "<=" ? a <= b : a === b;
}

function fieldTest(n: Extract<Node, { t: "field" }>): (l: LineCtx) => boolean {
  const { key, op, v, hi } = n;
  if (key === "level") {
    const want = wantedLevel(v), most = hi === undefined ? 0 : wantedLevel(hi);
    return (l) => l.level !== 0 && compare(l.level, op, want) && (!most || l.level <= most);
  }
  if (key === "service" || key === "stream" || key === "task") {
    const re = v.includes("*") ? new RegExp(forBrowser(wildcard(v)), "i") : null;
    const lv = v.toLowerCase();
    // A service is named exactly; a stream or task by any part of its name.
    return (l) => {
      if (key === "service" && l.service !== undefined) return re ? re.test(l.service) : l.service.toLowerCase() === lv;
      return re ? re.test(l.stream) : l.stream.toLowerCase().includes(lv);
    };
  }
  if (op !== "=" || hi !== undefined) {
    const from = wantedNumber(key, v), to = hi === undefined ? undefined : wantedNumber(key, hi);
    const holds = (name: string, got: string, msg: string) => {
      const x = comparable(name, got, msg, from.unit);
      if (x === undefined || !compare(x, op, from.n)) return false;
      const y = !to || to.unit === from.unit ? x : comparable(name, got, msg, to.unit);
      return !to || y! <= to.n;
    };
    if (!maybeTimed(key)) {
      return (l) => {
        const got = extract(l.msg, key);
        return got !== undefined && holds(key, got, l.msg);
      };
    }
    return (l) => {
      const got = extractNamed(l.msg, key);
      return got !== undefined && holds(got.name, got.value, l.msg);
    };
  }
  // A value is compared as text: order ids beyond 2^53 are equal as numbers when they aren't the same.
  const re = new RegExp(forBrowser(valuePattern(n)), "iu");
  const literal = n.literal === undefined ? null : textTest(n.literal, false);
  return (l) => {
    const got = extract(l.msg, key);
    return got === undefined ? !!literal && literal(l) : re.test(got);
  };
}

function textTest(v: string, phrase: boolean): (l: LineCtx) => boolean {
  if (!phrase && v.includes("*")) {
    const pieces = v.toLowerCase().split("*").filter(Boolean);
    return (l) => l.msg.toLowerCase().split("\n").some((line) => {
      let at = 0;
      return pieces.every((p) => {
        const i = line.indexOf(p, at);
        at = i + p.length;
        return i >= 0;
      });
    });
  }
  const lv = v.toLowerCase();
  const coloured = colouredPattern(v);
  const re = coloured === undefined ? null : new RegExp(coloured, "iu");
  return (l) => l.msg.toLowerCase().includes(lv) || (re !== null && l.msg.includes("\x1b") && re.test(l.msg));
}

function build(n: Node): (l: LineCtx) => boolean {
  switch (n.t) {
    case "and": {
      const a = build(n.a), b = build(n.b);
      return (l) => a(l) && b(l);
    }
    case "or": {
      const a = build(n.a), b = build(n.b);
      return (l) => a(l) || b(l);
    }
    case "not": {
      const a = build(n.a);
      return (l) => !a(l);
    }
    case "re":
      return (l) => {
        n.re.lastIndex = 0;
        return n.re.test(l.msg);
      };
    case "text":
      return textTest(n.v, n.phrase);
    case "field":
      return fieldTest(n);
  }
}

// The positive terms as patterns to mark, and every field the query names.
function collect(n: Node, neg: boolean, marks: RegExp[], fields: string[]) {
  const mark = (body: string, flags = "giu") => !neg && body && marks.push(new RegExp(body, flags));
  const text = (v: string, star: boolean) => mark((star ? v.split("*") : [v]).filter(Boolean).map(escapeRegex).join("|"));
  switch (n.t) {
    case "and":
    case "or":
      collect(n.a, neg, marks, fields);
      collect(n.b, neg, marks, fields);
      return;
    case "not":
      collect(n.a, !neg, marks, fields);
      return;
    case "field":
      fields.push(n.key);
      if (n.op === "=" && isMessageKey(n.key)) text(n.v, !n.exact);
      else if (n.literal !== undefined) text(n.literal, true);
      return;
    case "re":
      mark(n.re.source, `${n.re.flags.replace(/[gy]/g, "")}g`);
      return;
    case "text":
      text(n.v, !n.phrase);
  }
}

// Every match of every pattern, in order, with overlapping and touching ones joined.
function rangesOf(marks: RegExp[], text: string): [number, number][] {
  const all: [number, number][] = [];
  for (const re of marks) for (const m of text.matchAll(re)) if (m[0]) all.push([m.index, m.index + m[0].length]);
  all.sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const r of all) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push(r);
  }
  return out;
}

export function parseQuery(src: string): ParseResult {
  try {
    const { toks } = tokenize(src);
    const node = parseTokens(toks);
    if (!node) return { ok: true, q: null };
    const marks: RegExp[] = [];
    const fields: string[] = [];
    collect(node, false, marks, fields);
    const hint = hintFor(toks);
    return { ok: true, q: { test: build(node), matchRanges: (text) => rangesOf(marks, text), fields, node }, ...(hint ? { hint } : {}) };
  } catch (e) {
    return { ok: false, error: (e as Error).message, at: (e as { at?: number }).at ?? -1 };
  }
}
