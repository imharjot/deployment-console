// The commands of a CloudWatch Logs Insights query a person typed. They are separated by bars, on one line or on many, and a
// bar inside quotes, a regular expression or a comment separates nothing. `where` is the console's own command: what follows
// it is in the filter language of the Logs page (logquery.ts), up to the next bar or the end of its line.
import { barIn } from "./logquery.ts";

export interface InsightsCommand {
  word: string; // "stats", in lower case
  at: number; // where it begins, right behind the bar before it
  start: number; // where its word begins, behind spaces and comments
  end: number; // the next bar, or the end
}

export const INSIGHTS_COMMANDS: ReadonlySet<string> = new Set([
  "anomaly", "dedup", "diff", "display", "fields", "filter", "filterindex", "join", "limit",
  "lookup", "parse", "pattern", "sort", "source", "stats", "unmask", "unnest", "where",
]);

const QUOTED = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`[^`\n]*`/y;
const REGEX = /\/(?:[^/\\\n]|\\.)+\/[a-z]*/y;
// Behind one of these a slash opens a regular expression; anywhere else it divides.
const BEFORE_REGEX = /(?:\blike|=~|\bparse(?:\s+\S+)?|[[(,])\s*$/i;
const WHERE = /where\b/iy;
const WORD = /[A-Za-z]\w*/y;

export function commandsIn(text: string): InsightsCommand[] {
  const out: InsightsCommand[] = [];
  const matchAt = (re: RegExp, i: number) => ((re.lastIndex = i), re.exec(text)?.[0]);
  let at = 0, start = -1; // -1 until the command's word is reached
  const close = (end: number) => {
    const word = start < 0 ? undefined : matchAt(WORD, start);
    if (word) out.push({ word: word.toLowerCase(), at, start, end });
    start = -1;
  };
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    if (c === "|") {
      close(i);
      at = ++i;
    } else if (c === "#") {
      const eol = text.indexOf("\n", i);
      i = eol < 0 ? text.length : eol;
    } else if (/\s/.test(c)) {
      i++;
      // On a line of its own, where needs no bar.
      if (c === "\n" && start >= 0 && /^[ \t]*where\b/i.test(text.slice(i, i + 40))) {
        close(i);
        at = i;
      }
    } else if (start < 0 && matchAt(WHERE, i)) {
      const eol = text.indexOf("\n", i), line = text.slice(i, eol < 0 ? text.length : eol);
      const bar = barIn(line);
      start = i;
      i += bar < 0 ? line.length : bar;
      close(i);
      at = i;
    } else {
      if (start < 0) start = i;
      i += (matchAt(QUOTED, i) ?? (c === "/" && BEFORE_REGEX.test(text.slice(Math.max(at, i - 200), i)) ? matchAt(REGEX, i) : undefined) ?? c).length;
    }
  }
  close(text.length);
  return out;
}
