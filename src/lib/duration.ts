// One reading of a duration, for what is typed in the filter bar and for what a line carries: 250ms, 2s, 1m30.5s, 350µs,
// 45ns, 1h, or a bare number. A bare number says nothing about its unit, so the unit comes from the field's own name
// (responseTime, elapsed_ms, uptime_seconds), else from the logger that wrote the line. Everything is compared in
// milliseconds. Logs Insights runs the same patterns (logplan.ts), so they use only what both engines read alike.

const NUM = String.raw`\d+(?:\.\d+)?`;
// Go prints a duration as hours, minutes, seconds in that order, or as one smaller unit. Units of a value, largest first.
export const DURATION_UNITS = [["h", 3_600_000], ["m", 60_000], ["s", 1000], ["ms", 1], ["[uµμ]s", 1 / 1000], ["ns", 1 / 1_000_000]] as const;
// Group 1 is a bare number; groups 2 to 7 are the amounts of DURATION_UNITS.
export const DURATION_PATTERN = String.raw`^(?:(-?${NUM}(?:e[+-]?\d+)?)|${DURATION_UNITS.map(([u]) => `(?:(${NUM})${u})?`).join("")})$`;
const DURATION_RE = new RegExp(DURATION_PATTERN, "i");

// Whole nanoseconds: what is smaller is noise from multiplying decimals (1.005 * 1000 is 1004.9999999999999), not a
// difference. CLEAN says the same to Insights.
const clean = (ms: number) => Math.floor(ms * 1_000_000 + 0.5) / 1_000_000;
export const CLEAN = (ms: string) => `floor((${ms}) * 1000000 + 0.5) / 1000000`;

// The value in milliseconds when it names a unit, the plain number when it doesn't; undefined when it is neither.
export function parseDuration(v: string): { n: number; unit: boolean } | undefined {
  const m = DURATION_RE.exec(v);
  if (!m) return undefined;
  if (m[1] !== undefined) return { n: Number(m[1]), unit: false };
  let ms = 0, any = false;
  for (let i = 0; i < DURATION_UNITS.length; i++) {
    if (m[i + 2] === undefined) continue;
    any = true;
    ms += Number(m[i + 2]) * DURATION_UNITS[i][1];
  }
  return any ? { n: clean(ms), unit: true } : undefined;
}

// Units a field name states itself. Case matters: durationNs is a unit, columns is not.
const NAMED_UNITS: readonly { name: string; ms: number }[] = [
  { name: String.raw`(?:^ns|_ns|Ns|[nN]anos|[nN]anoseconds)$`, ms: 1 / 1_000_000 },
  { name: String.raw`(?:^us|_us|Us|[mM]icros|[mM]icroseconds)$`, ms: 1 / 1000 },
  { name: String.raw`(?:^ms|_ms|Ms|[mM]illis|[mM]illiseconds|^[rR]esponseTime)$`, ms: 1 },
  { name: String.raw`(?:_s|_secs?|Secs?|^seconds|_seconds|Seconds)$`, ms: 1000 },
];
// The units a field's name could state, whatever case it was typed in. Only "status" ends like one and is common.
export const possibleUnits = (names: string[]) =>
  NAMED_UNITS.filter((u) => u.ms !== 1 && names.some((n) => !/status$/i.test(n) && new RegExp(u.name, "i").test(n)));
const NAMED_RE = NAMED_UNITS.map((u) => ({ re: new RegExp(u.name), ms: u.ms }));

// Fields that hold a time without naming a unit. Their bare numbers are read by the shape of the line.
export const TIMED_NAME = String.raw`(?:took|elapsed|latency|duration)$`;
const TIMED_RE = new RegExp(TIMED_NAME, "i");

// Which logger wrote the line, by what only it writes. Go's slog JSON handler starts every line with an RFC 3339 time and an
// upper-case level and writes a time.Duration as whole nanoseconds; Caddy's access log writes seconds. Everything else
// is milliseconds, the most common choice and what the filter bar documents.
export const SLOG_LINE = String.raw`^[ \t]*\{"time":"\d{4}-\d\d-\d\dT[0-9:.,Z+-]+","level":"(?:DEBUG|INFO|WARN|ERROR)(?:[+-]\d+)?"`;
export const CADDY_LINE = String.raw`"logger"[ \t]*:[ \t]*"http\.log\.access`;
const SLOG_RE = new RegExp(SLOG_LINE), CADDY_RE = new RegExp(CADDY_LINE);

// How many milliseconds one of a field's bare numbers is worth, and whether the name itself says so. undefined: not a time.
export function unitOf(name: string, bare: string, line: string): { ms: number; named: boolean } | undefined {
  const own = NAMED_RE.find((u) => u.re.test(name));
  if (own) return { ms: own.ms, named: true };
  if (!TIMED_RE.test(name)) return undefined;
  if (CADDY_RE.test(line)) return { ms: 1000, named: false };
  return { ms: /^-?\d+$/.test(bare) && SLOG_RE.test(line) ? 1 / 1_000_000 : 1, named: false };
}

// A field's value as the number a comparison uses. A typed value without a unit is in the field's own unit when its name
// states one (uptime_seconds:>60), else in milliseconds (duration:>1000).
export function comparable(name: string, value: string, line: string, wantedHasUnit: boolean): number | undefined {
  const d = parseDuration(value);
  if (!d || d.unit) return d?.n;
  const u = unitOf(name, value, line);
  return !u || (u.named && !wantedHasUnit) ? d.n : clean(d.n * u.ms);
}

const short = (n: number) => String(Number(n.toFixed(n < 10 ? 2 : 1)));
// 0.045 → "45µs", 12.5 → "12.5ms", 1949 → "1.95s", 90500 → "1m30.5s": for a line's summary, always with its unit.
export function formatDuration(ms: number): string {
  const a = Math.abs(ms);
  if (a === 0) return "0ms";
  if (a < 0.001) return `${short(ms * 1e6)}ns`;
  if (a < 1) return `${short(ms * 1000)}µs`;
  if (a < 1000) return `${short(ms)}ms`;
  if (a < 60_000) return `${short(ms / 1000)}s`;
  const s = Math.round(a / 100) / 10;
  return `${ms < 0 ? "-" : ""}${Math.floor(s / 60)}m${short(s % 60)}s`;
}

// How long something took, in whole seconds, as people say it: "45s", "2m 14s", "1h 5m".
export function duration(ms: number) {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}
