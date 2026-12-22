// The one definition of a log line's level. The browser's buffer, the range reader, the histogram and the Insights
// presets all go through here, so "error" means the same thing in every view.
//
// A line's level is what the line itself declares: a JSON line's own level field (never one of an object inside it),
// a logfmt level field, a level word where loggers print one (the start of the line, after a timestamp, or in brackets),
// or an error's own first line (`TypeError: …`, `Traceback …`). The word "error" inside a message is not a level:
// `{"level":30,"msg":"0 errors"}` is info, and a plain sentence that mentions an error has no level.
//
// The rest of a stack trace declares nothing. A buffer that holds every line knows which line it continues and shows it
// with that line (logstore.ts); a range query can't know the line before, so it selects by declared level only.
import { ANSI, forBrowser, JSON_REST, stripAnsi, untilKey } from "./logregex.ts";

export const LEVELS = ["", "trace", "debug", "info", "warn", "error", "fatal"] as const;
export type Level = 0 | 1 | 2 | 3 | 4 | 5 | 6;

// Names loggers use, lower case. The numbers are pino's and bunyan's tens.
const NAMES: Record<string, Level> = {
  trace: 1, trc: 1, verbose: 1, silly: 1,
  debug: 2, dbg: 2, dbug: 2,
  info: 3, information: 3, informational: 3, inf: 3, notice: 3, log: 3,
  warn: 4, warning: 4, wrn: 4,
  error: 5, err: 5, severe: 5, exception: 5, traceback: 5,
  fatal: 6, ftl: 6, panic: 6, critical: 6, crit: 6, alert: 6, emergency: 6, emerg: 6, dpanic: 6,
};

// The patterns are shared with Logs Insights (see logregex.ts for what that asks of them). Each captures the raw level
// value. A level word printed at the start of a line; `exception` and `traceback` only count as an error's first line.
const WORDS = Object.keys(NAMES).filter((n) => n !== "exception" && n !== "traceback").join("|");
const END = "(?![A-Za-z0-9_])";
const VALUE = String.raw`([A-Za-z]+|\d{1,2})${END}`;
const LEVEL_KEY = String.raw`(?:"(?:level|severity|log\.level|loglevel|levelname|lvl|@l)"|"log"[ \t]*:[ \t]*\{[ \t]*"level")[ \t]*:`;
// What may stand before a JSON line: a time, or what a collector puts there ("app-1 | ", "api: ", "host app[12]: ").
const JSON_START = String.raw`(?:[^{"a-su-y]*+|[^{"\n]{0,200}[|:\]>](?:${ANSI})*[^{"a-su-y]{0,60}+)\{`;
const LOGFMT_KEY = `(?:${ANSI})*(?:level|lvl|severity|loglevel)(?:${ANSI})*=`;
// A logfmt word, with its quoted values. It starts with a character that isn't a space: with empty words, a browser tries
// each way to split a deep indent.
const WORD = String.raw`(?=[^ \t\r\n])[^ \t\r\n"]*+(?:"[^"\\]*+(?:\\[^\n][^"\\]*+)*+"[^ \t\r\n"]*+)*+`;
// What loggers print before the level: times, a pid, [thread], a time zone, "- module.name -", colours and brackets.
const GAP = String.raw`[ \t\r\n()<>|\[\]]*(?:${ANSI}[ \t\r\n()<>|\[\]]*)*`;
const THREAD = String.raw`\[(?![ \t]*(?:${WORDS})[^A-Za-z0-9_])[^\]\n]{1,80}\]`;
const PRINTED = String.raw`(?:\d+[:./,T-][\dTZ:.,/+-]*(?:[AP]M)?|\d{9,}|\d+(?=[ \t]+-)|${THREAD}|[AP]M|UTC|GMT)`;
const MODULE = String.raw`(?:[ \t]+-[ \t]+(?!(?:${WORDS})[ \t])[\w.$]{1,80}(?=[ \t]+-))?(?:[ \t]+-)?`;
const HEAD = String.raw`^${GAP}(?:${PRINTED}${MODULE}(?=[ \t\r\n()<>|\[\]\x1b])${GAP}){0,8}`;
const THROWN = String.raw`(Traceback) \(most recent|(?:Uncaught )?(?:[A-Za-z_$][\w.$]*)?(Error|Exception)(?: \[\w+\])?(?:[:\r\n]|$)|(Exception) in thread`;
// In this order: a level printed before a JSON object ("ERROR: {…}") says more about the line than one inside it.
export const LEVEL_PATTERNS = {
  // level=error · lvl=warn · severity=ERROR, outside quoted values
  logfmt: String.raw`^[ \t]*+(?!\{)(?:(?!${LOGFMT_KEY})${WORD}[ \t]++)*+${LOGFMT_KEY}(?:${ANSI})*"?${VALUE}`,
  // ERROR: … · [warn] … · 2026-01-02T03:04:05Z ERROR … · 2026/01/02 03:04:05 [error] … · … [main] - app.jobs - ERROR - …
  // TypeError: … · java.lang.NullPointerException: … · Traceback (most recent call last): …
  printed: String.raw`${HEAD}(?:(${WORDS})(?:[\])>:|, \t\r\n\x1b]|$)|${THROWN})`,
  // {"level":50} · {"level":"error"} · {"severity":"ERROR"} · {"log.level":"warn"} · {"@l":"Error"} · {"log":{"level":"warn"}}
  // Read from the front; past an object nested too deep to skip, from the end: the level after which only the line's own
  // object is still open.
  json: String.raw`^${JSON_START}(?:${untilKey(LEVEL_KEY)}[ \t]*"?${VALUE}|[^]*?${LEVEL_KEY}[ \t]*"?${VALUE}"?${JSON_REST}\}[ \t\r\n]*$)`,
} as const;

const PATTERNS = Object.values(LEVEL_PATTERNS).map((p) => new RegExp(forBrowser(p), "i"));

// A raw level value ("50", "ERROR", "warning") → its level; 0 when it isn't one.
export function levelFromValue(raw: string | undefined | null): Level {
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) {
    const v = Number(raw);
    return v >= 60 ? 6 : v >= 50 ? 5 : v >= 40 ? 4 : v >= 30 ? 3 : v >= 20 ? 2 : v >= 10 ? 1 : 0;
  }
  return Object.hasOwn(NAMES, raw.toLowerCase()) ? NAMES[raw.toLowerCase()] : 0;
}

// The raw value a line declares: the first pattern that finds one, in the order they are written.
export function rawLevel(msg: string): string | undefined {
  for (const re of PATTERNS) {
    const m = re.exec(msg);
    if (m) return m[1] ?? m[2] ?? m[3] ?? m[4];
  }
  return undefined;
}

export const levelOf = (msg: string): Level => levelFromValue(rawLevel(msg));

// Every raw value (lower case) of the levels a test accepts: what an Insights filter compares the extracted value to.
export function rawValuesFor(accept: (l: Level) => boolean): string[] {
  const out = Object.entries(NAMES).filter(([, l]) => accept(l)).map(([n]) => n);
  for (let n = 10; n <= 99; n++) if (accept(levelFromValue(String(n)))) out.push(String(n));
  return out;
}

// Whether a line shows when only `min` and worse is asked for. A line without a level (plain output, a banner) stays
// visible down to info, where it belongs, and leaves from warn up.
export const passesMin = (l: Level, min: Level) => (l === 0 ? min <= 3 : l >= min);

// A line that continues the one before it: an indented line, a stack frame, the brackets that close a printed object.
const CONTINUES_RE = new RegExp(
  String.raw`^(?:[ \t]+[^ \t]|at |\.{3} \d+ more|Caused by|goroutine \d+ \[|created by |[)\]}]+[,;]?[ \t]*$`
    + String.raw`|[\w./-]{1,200}\.[\w.()*[\]{}-]{1,200}\((?:0x|\{|\.{3}|\)))`,
);
export const continuesLine = (msg: string) => CONTINUES_RE.test(stripAnsi(msg));
