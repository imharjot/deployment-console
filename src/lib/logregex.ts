// Regular expressions that mean the same in the browser and in Logs Insights. Insights runs Java's engine, which reads a
// few things differently, and silently: `$` also matches before a last line break, `.` stops at more characters, `\s` and
// `\b` know other alphabets, `[` inside a class opens a second one. toInsights() rewrites each of those exactly and refuses the
// rest. One more trap: Java recurses for every turn of `(?:a|b)*`, so on a long line such a loop overflows its stack and
// the query never finishes. Shared patterns therefore write loops over groups possessively (`*+`), which Java runs flat;
// browsers don't know that syntax, so forBrowser() drops the plus. That is only safe where giving a turn back can never help
// the match, so a possessive loop must stop at a character its body can't start with, or behind a look-ahead.

// Something Insights can't run exactly. The message is shown to the person who typed the query.
export class PlanError extends Error {}

export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Pieces of a pattern with anything on the same line between them: what `*` means in a filter term. Each gap but the last
// ends where the next piece first appears, because a later place can't help; with plain `.*` gaps, a long line that doesn't
// match is tried with every combination of places. `open`: the pieces may appear anywhere, else they span the whole text.
export function glob(pieces: string[], open: boolean): string {
  const last = pieces.length - 1;
  const used = pieces.map((p, i) => ({ p, end: !open && i === last })).filter((x, i) => x.p || (!open && (i === 0 || x.end)));
  return used.map(({ p, end }, i) => (i === 0 ? p : end ? String.raw`[^\n]*${p}` : String.raw`(?:(?!${p})[^\n])*+${p}`)).join("");
}
export function wildcard(v: string, open = false): string {
  const body = glob(v.split("*").map(escapeRegex), open);
  return open ? body : `^${body}$`;
}

export const forBrowser = (pattern: string) => pattern.replace(/([*+?}])\+/g, "$1");

// Terminal colours. Loggers that think they write to a terminal wrap the level and the keys in them.
export const ANSI = String.raw`\x1b\[[0-9;]*m`;
const ANSI_RE = new RegExp(ANSI, "g");
export const stripAnsi = (s: string) => (s.includes("\x1b") ? s.replace(ANSI_RE, "") : s);

// JSON read with a pattern: a string, and an object or array whose own objects and arrays are skipped whole. No pattern can
// follow any depth, and each level costs 76 of the 10,000 characters a query may have.
const S = String.raw`"[^"\\]*+(?:\\[^\n][^"\\]*+)*+"`;
const PLAIN = String.raw`[^"{}\[\]]*+`;
const nest = (depth: number): string => String.raw`[{\[]${PLAIN}(?:${depth ? `(?:${S}|${nest(depth - 1)})` : S}${PLAIN})*+[}\]]`;
const NESTED = nest(3); // four deep
// The rest of an object, up to the bracket that closes it. Used once in a query, so it can afford to go six deep.
export const JSON_REST = String.raw`${PLAIN}(?:(?:${S}|${nest(5)})${PLAIN})*+`;
// From just inside an object to its own key `key` (a pattern for `"name"[ws]*:`), never to one of a nested object.
export const untilKey = (key: string) => String.raw`${PLAIN}(?:(?!${key})(?:${S}|${NESTED})${PLAIN})*+${key}`;

const SPACES = String.raw` \t\n\x0b\f\r\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff`;
const LINE_ENDS = String.raw`\n\r\u2028\u2029`;
const LOOK_BEHIND = "Look-behind ((?<=…), (?<!…)) can't be used over a time range: CloudWatch reads it differently. It works on live lines.";
// The Unicode properties both engines know by one name: the short general categories, and scripts.
const CATEGORY = /^\\[pP]\{(?:gc=|General_Category=)?(L[Cultmo]?|M[nce]?|N[dlo]?|P[cdseifo]?|S[mcko]?|Z[slp]?|C[cfo]?)\}$/;
const SCRIPT = /^\\[pP]\{(?:sc|Script)=(\w+)\}$/;
// One step through a browser pattern: an escape, a group's opening, a count, a class's opening, or a character.
const TOKEN = new RegExp(
  String.raw`\\(?:u\{[0-9a-f]+\}|u[0-9a-f]{4}|x[0-9a-f]{2}|c[a-z]|p\{[^}]*\}|k<[^>]*>|\d+|[^])`
    + String.raw`|\(\?<[=!]|\(\?<[^>]*>|\(\?[a-z-]+:|\{\d+(?:,\d*)?\}|\[\^?\]?|[^]`,
  "giu",
);

// \p{…}: Java knows other long names, and with the i flag it widens the letter cases in its own way.
function property(t: string, flags: string): string {
  // Without the u flag a browser reads \p as the letter p.
  if (!flags.includes("u")) return `${t[1]}\\{${t.slice(3, -1)}\\}`;
  const category = CATEGORY.exec(t)?.[1], script = SCRIPT.exec(t)?.[1];
  const cased = flags.includes("i") && (category === "Lt" || (t[1] === "P" && (category === "Lu" || category === "Ll")));
  if (cased) throw new PlanError(`${t} with the i flag can't be used over a time range: CloudWatch reads it differently. Drop the flag.`);
  if (category) return `\\${t[1]}{${category}}`;
  if (script) return `\\${t[1]}{script=${script}}`;
  throw new PlanError(
    `${t} can't be used over a time range. CloudWatch knows the short names, such as \\p{L}, \\p{Lu} and \\p{N}, and \\p{Script=Greek}.`,
  );
}

function escape(t: string, inClass: boolean, flags: string): string {
  const c = t[1];
  if (/^\\p\{/i.test(t)) return property(t, flags);
  if (/\d/.test(c) || c === "k") {
    if (t === "\\0") return "\\x00";
    throw new PlanError("Back-references (\\1) can't be used over a time range: CloudWatch reads them differently. They work on live lines.");
  }
  if (t.startsWith("\\u{")) return `\\x${t.slice(2)}`;
  if (c === "v") return "\\x0b";
  if (c === "s") return inClass ? SPACES : `[${SPACES}]`;
  if (c === "S") return inClass ? t : `[^${SPACES}]`;
  if (c === "b") return inClass ? "\\x08" : String.raw`(?:(?<=\w)(?!\w)|(?<!\w)(?=\w))`;
  if (c === "B") return String.raw`(?:(?<=\w)(?=\w)|(?<!\w)(?!\w))`;
  // Any other letter means itself in a browser, while Java gives most of them a meaning (\h, \Q, \A).
  if (/[a-z]/i.test(c) && t.length === 2 && !/[dDwWnrtf]/.test(c)) return c;
  return t;
}

// A browser regex, as the text between the slashes of an Insights `like /…/` or `parse /…/`.
export function toInsights(source: string, flags = ""): string {
  if (flags.includes("y")) throw new PlanError("The y flag can't be used over a time range.");
  let out = flags.includes("i") ? "(?iu)" : "";
  let inClass = false;
  const names = new Set<string>();
  for (const [t] of source.matchAll(TOKEN)) {
    if (t[0] === "\\") out += escape(t, inClass, flags);
    else if (inClass) {
      // `[^]` and `[]` read as one token outside a class; inside one they are ordinary characters.
      for (const c of t) {
        if (inClass && c === "]") inClass = false;
        out += inClass && (c === "[" || c === "&") ? `\\${c}` : c;
      }
    } else if (t[0] === "[") {
      if (t === "[]") out += "(?!)";
      else if (t === "[^]") out += String.raw`[\s\S]`;
      else {
        inClass = true;
        out += t;
      }
    } else if (t === ".") out += flags.includes("s") ? String.raw`[\s\S]` : `[^${LINE_ENDS}]`;
    else if (t === "^") out += flags.includes("m") ? `(?<![^${LINE_ENDS}])` : "^";
    else if (t === "$") out += flags.includes("m") ? `(?![^${LINE_ENDS}])` : "\\z";
    else if (t === "(?<=" || t === "(?<!") throw new PlanError(LOOK_BEHIND);
    // Java's group names have letters and digits only and are used once; nothing refers back to them, so any other name is
    // just a group.
    else if (t.startsWith("(?<")) {
      out += /^\(\?<[a-z][a-z0-9]*>$/i.test(t) && !names.has(t) ? t : "(";
      names.add(t);
    } else if (t.length > 3 && t.startsWith("(?")) {
      throw new PlanError(`Flags inside a pattern, ${t}…), can't be used over a time range. Put them after the closing slash.`);
    } else if (t === "{" || t === "}" || t === "]") out += `\\${t}`;
    else out += t;
  }
  // A slash ends an Insights pattern unless a backslash stands before it, even one that is itself escaped: a pattern that
  // ends in a backslash would run on into the next term, so that one is written as a code.
  return out.replace(/\\[^]|\//g, (m) => (m === "/" ? "\\/" : m)).replace(/\\\\$/, "\\x5c");
}
