// The time range shared by logs, metrics and activity: either "the last N minutes" (follows the clock) or two fixed
// moments. Pure: parsing, limits, labels and the URL form, so a link always opens the same window.

export type TimeRange = { kind: "last"; minutes: number } | { kind: "between"; from: number; to: number };

export const DAY_MIN = 1440;
export const MAX_RANGE_DAYS = 30;
export const MAX_RANGE_MS = MAX_RANGE_DAYS * DAY_MIN * 60_000;
const MIN_RANGE_MS = 1_000;

export const RANGE_PRESETS: readonly { minutes: number; short: string; label: string }[] = [
  { minutes: 5, short: "5m", label: "Last 5 minutes" },
  { minutes: 15, short: "15m", label: "Last 15 minutes" },
  { minutes: 60, short: "1h", label: "Last hour" },
  { minutes: 180, short: "3h", label: "Last 3 hours" },
  { minutes: 360, short: "6h", label: "Last 6 hours" },
  { minutes: 720, short: "12h", label: "Last 12 hours" },
  { minutes: DAY_MIN, short: "24h", label: "Last 24 hours" },
  { minutes: 3 * DAY_MIN, short: "3d", label: "Last 3 days" },
  { minutes: 7 * DAY_MIN, short: "7d", label: "Last 7 days" },
  { minutes: 14 * DAY_MIN, short: "14d", label: "Last 14 days" },
  { minutes: 30 * DAY_MIN, short: "30d", label: "Last 30 days" },
];

export const last = (minutes: number): TimeRange => ({ kind: "last", minutes });

// The two moments a range covers right now.
export function resolveRange(r: TimeRange, now = Date.now()): { start: number; end: number } {
  return r.kind === "last" ? { start: now - r.minutes * 60_000, end: now } : { start: r.from, end: r.to };
}

export const sameRange = (a: TimeRange, b: TimeRange) =>
  a.kind === "last" ? b.kind === "last" && a.minutes === b.minutes : b.kind === "between" && a.from === b.from && a.to === b.to;

// Why a range can't be used, in words for the person who typed it; undefined when it is fine.
export function rangeProblem(start: number, end: number, now = Date.now(), maxMs = MAX_RANGE_MS): string | undefined {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "Enter both a start and an end.";
  if (end - start < MIN_RANGE_MS) return "The end must be after the start.";
  if (start > now) return "The start is in the future.";
  if (end - start > maxMs + 60_000) return `The longest range is ${Math.round(maxMs / 86_400_000)} days.`;
  return undefined;
}

// "90" (minutes), "15m", "6h", "7d" → minutes. Anything else: undefined.
export function parseSpan(v: string | null | undefined): number | undefined {
  const m = /^(\d{1,5})(m|h|d)?$/.exec(v?.trim() ?? "");
  if (!m) return undefined;
  const n = Number(m[1]) * (m[2] === "d" ? DAY_MIN : m[2] === "h" ? 60 : 1);
  return n >= 1 && n <= MAX_RANGE_DAYS * DAY_MIN ? n : undefined;
}

export function spanText(minutes: number): string {
  if (minutes % DAY_MIN === 0 && minutes > DAY_MIN) return `${minutes / DAY_MIN}d`;
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

const moment = (v: string | null) => {
  if (!v) return NaN;
  return /^\d{12,14}$/.test(v) ? Number(v) : Date.parse(v);
};

// URL form: ?range=6h, or ?from=…&to=… (ISO, UTC). ?minutes= is what older links and saved queries carry.
export function rangeFromParams(p: { get(k: string): string | null }): TimeRange | undefined {
  const from = moment(p.get("from")), to = moment(p.get("to"));
  if (Number.isFinite(from) && Number.isFinite(to) && to > from) return { kind: "between", from, to };
  const minutes = parseSpan(p.get("range")) ?? parseSpan(p.get("minutes"));
  return minutes ? last(minutes) : undefined;
}

// Writes the range into the params, replacing whatever range was there. undefined clears it.
export function rangeToParams(p: URLSearchParams, r: TimeRange | undefined) {
  for (const k of ["range", "from", "to", "minutes"]) p.delete(k);
  if (!r) return;
  if (r.kind === "last") p.set("range", spanText(r.minutes));
  else {
    p.set("from", new Date(r.from).toISOString());
    p.set("to", new Date(r.to).toISOString());
  }
}

const dayFmt = (utc: boolean) => new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, ...(utc ? { timeZone: "UTC" } : {}) });
const timeOnly = (utc: boolean) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, ...(utc ? { timeZone: "UTC" } : {}) });
const dateKey = (ms: number, utc: boolean) => (utc ? new Date(ms).toISOString().slice(0, 10) : new Date(ms).toDateString());

// "Last 6 hours" · "21 Dec, 14:00 – 15:00" · "21 Dec, 22:00 – 22 Dec, 02:00"
export function rangeLabel(r: TimeRange, utc = false): string {
  if (r.kind === "last") return RANGE_PRESETS.find((x) => x.minutes === r.minutes)?.label ?? `Last ${spanText(r.minutes)}`;
  const f = dayFmt(utc);
  return `${f.format(r.from)} – ${dateKey(r.from, utc) === dateKey(r.to, utc) ? timeOnly(utc).format(r.to) : f.format(r.to)}`;
}

// <input type="datetime-local"> speaks wall-clock time without a zone: these convert both ways, in local time or UTC.
export function toInput(ms: number, utc = false): string {
  const d = new Date(utc ? ms : ms - new Date(ms).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 19);
}
export function fromInput(v: string, utc = false): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v)) return NaN;
  return Date.parse(utc ? `${v}Z` : v);
}
