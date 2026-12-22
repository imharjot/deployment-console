// The one definition of a log line's level. The browser's buffer, the range reader, the histogram and the Insights
// presets all go through here, so "error" means the same thing in every view.
//
// A line's level is what the line itself declares: a JSON or logfmt level field, else a level word where loggers print
// one (the start of the line, after a timestamp, or in brackets). The word "error" inside a message is not a level:
// `{"level":30,"msg":"0 errors"}` is info, and a plain sentence that mentions an error has no level.

export const LEVELS = ["", "trace", "debug", "info", "warn", "error", "fatal"] as const;
export type Level = 0 | 1 | 2 | 3 | 4 | 5 | 6;

// Names loggers use, lower case. The numbers are pino's and bunyan's tens.
const NAMES: Record<string, Level> = {
  trace: 1, verbose: 1, silly: 1,
  debug: 2, dbg: 2,
  info: 3, information: 3, informational: 3, inf: 3, notice: 3, log: 3,
  warn: 4, warning: 4, wrn: 4,
  error: 5, err: 5, severe: 5,
  fatal: 6, panic: 6, critical: 6, crit: 6, alert: 6, emergency: 6, emerg: 6, dpanic: 6,
};

// The patterns are shared with Logs Insights (RE2), so they use only what both engines read the same way: no
// look-around, no back-references. Each captures the raw level value.
const WORDS = "trace|verbose|debug|info|information|notice|warn|warning|error|err|severe|fatal|panic|critical|crit|alert|emergency|emerg";
export const LEVEL_PATTERNS = {
  // {"level":50} · {"level":"error"} · {"severity":"ERROR"} · {"log.level":"warn"} · {"@l":"Error"}
  json: String.raw`"(?:level|severity|log\.level|loglevel|levelname|lvl|@l)"\s*:\s*"?([A-Za-z]+|\d{1,2})\b`,
  // level=error · lvl=warn · severity=ERROR
  logfmt: String.raw`(?:^|\s)(?:level|lvl|severity|loglevel)="?([A-Za-z]+|\d{1,2})\b`,
  // ERROR: … · [warn] … · 2026-01-02T03:04:05Z ERROR … · 2026/01/02 03:04:05 [error] …
  prefix: String.raw`^[\s\[(<]*(?:\d[\dTZ:.,/+ \-]*[\])]*\s*[\[(<]*)?(${WORDS})(?:[\])>:|,]|\s|$)`,
} as const;

const JSON_RE = new RegExp(LEVEL_PATTERNS.json, "i");
const LOGFMT_RE = new RegExp(LEVEL_PATTERNS.logfmt, "i");
const PREFIX_RE = new RegExp(LEVEL_PATTERNS.prefix, "i");

// A raw level value ("50", "ERROR", "warning") → its level; 0 when it isn't one.
export function levelFromValue(raw: string | undefined | null): Level {
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) {
    const v = Number(raw);
    return v >= 60 ? 6 : v >= 50 ? 5 : v >= 40 ? 4 : v >= 30 ? 3 : v >= 20 ? 2 : v >= 10 ? 1 : 0;
  }
  return Object.hasOwn(NAMES, raw.toLowerCase()) ? NAMES[raw.toLowerCase()] : 0;
}

// The raw value a line declares, in this order: JSON field, logfmt field, printed prefix.
export function rawLevel(msg: string): string | undefined {
  return JSON_RE.exec(msg)?.[1] ?? LOGFMT_RE.exec(msg)?.[1] ?? PREFIX_RE.exec(msg)?.[1];
}

export const levelOf = (msg: string): Level => levelFromValue(rawLevel(msg));

// Every raw value (lower case) of the levels a test accepts: what an Insights filter compares the extracted value to.
export function rawValuesFor(accept: (l: Level) => boolean): string[] {
  const out = Object.entries(NAMES).filter(([, l]) => accept(l)).map(([n]) => n);
  for (let n = 10; n <= 99; n++) if (accept(levelFromValue(String(n)))) out.push(String(n));
  return out;
}
