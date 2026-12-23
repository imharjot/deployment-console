// The advanced query: ready-made Logs Insights queries, and reading what CloudWatch answers. Beside CloudWatch's own commands a
// query can have one `where` command in the page's filter language, so "an error" means what it means on the rest of the page
// and nobody has to read the patterns behind it.
import { commandsIn, INSIGHTS_COMMANDS } from "../../lib/insights-text.ts";
import { planQuery, ALWAYS, oldestFirst } from "../../lib/logplan.ts";
import type { Level } from "../../lib/loglevel.ts";
import { parseQuery, type Node } from "../../lib/logquery.ts";
import type { InsightsResult, LogLine } from "../../lib/types.ts";
import { withLevel } from "./view.ts";

type Row = Record<string, string>;

// Whether a regular expression of the filter matches `re`.
function regexHas(n: Node | undefined, re: RegExp): boolean {
  if (n?.t === "re") return re.test(n.re.source);
  if (n?.t === "and" || n?.t === "or") return regexHas(n.a, re) || regexHas(n.b, re);
  return n?.t === "not" && regexHas(n.a, re);
}
const BAR_AND_COMMAND = new RegExp(String.raw`\s\|\s*(?:${[...INSIGHTS_COMMANDS].join("|")})\b`, "i");

// The text CloudWatch gets: `where` becomes the commands that select the same lines as the filter on the page, between two
// comments that keep what was asked. Throws a sentence when that can't be said, also when it isn't clear where the filter
// ends: a command searched for as text would find nothing, and look like good news. The services are chosen outside the text,
// so a service: term finds every line here.
export function forCloudWatch(text: string): string {
  const commands = commandsIn(text), found = commands.filter((c) => c.word === "where");
  if (!found.length) return text;
  if (found.length > 1) throw new Error("A query can have one where. Put both filters behind it.");
  const [{ at, start, end }] = found;
  const filter = text.slice(start + "where".length, end).trim();
  const p = parseQuery(filter);
  if (!p.ok) throw new Error(`where: ${p.error}`);
  if (!p.q) throw new Error("where needs a filter, like: where level:>=error timeout");
  const next = commands[commands.indexOf(found[0]) + 1];
  if (text[end] === "|" && !/\s/.test(text[end - 1]) && !INSIGHTS_COMMANDS.has(next?.word))
    throw new Error('where: a | ends the filter. To search for one, put the text in quotes, like "a|b"');
  if (regexHas(p.q.node, BAR_AND_COMMAND))
    throw new Error("where: it isn't clear whether the | is part of a regular expression or ends the filter. "
      + "Put the next command on a new line, or take the space before the | out of the expression");
  const plan = planQuery(p.q.node, 0, () => ALWAYS);
  const first = commands[0] === found[0];
  const sent = [...plan.pre, ...(plan.filter ? [`filter ${plan.filter}`] : [])].map((c, i) => (first && !i ? c : `| ${c}`));
  // Comments take whole lines.
  const before = (text.slice(0, text[at - 1] === "|" ? at - 1 : at) + text.slice(at, start)).trimEnd(), after = text.slice(end);
  const replaced = [...(before ? [before] : []), `# where ${filter}`, ...sent, "# end of where"].join("\n");
  return after && after[0] !== "\n" ? `${replaced}\n${after}` : replaced + after;
}

const pipe = (...parts: string[]) => parts.join("\n| ");
const LINES = "fields @timestamp, @message, @logStream", LATEST = ["sort @timestamp desc", "limit 200"];

export interface QueryPreset {
  label: string;
  text(bin: string): string; // bin: the bar width that suits the range ("5m")
}
export const QUERY_PRESETS: readonly QueryPreset[] = [
  { label: "Latest errors", text: () => pipe(LINES, "where level:>=error", ...LATEST) },
  { label: "Errors over time", text: (bin) => pipe("where level:>=error", `stats count(*) as errors by bin(${bin})`) },
  { label: "5xx over time", text: (bin) => pipe("where status:>=500", `stats count(*) as responses by bin(${bin})`) },
  { label: "Slowest requests", text: () => pipe("fields @timestamp, req.method, req.url, responseTime", "filter ispresent(responseTime)", "sort responseTime desc", "limit 100") },
  { label: "Busiest paths", text: () => pipe("filter ispresent(req.url)", "stats count(*) as hits by req.url", "sort hits desc", "limit 25") },
];

// The page's own filter as a query to go on from.
export const queryFromFilter = (q: string, level: Level) => pipe(LINES, `where ${withLevel(q, level)}`, ...LATEST);

// CloudWatch writes times as "2026-12-21 14:00:00.000", in UTC.
export const insightsTime = (v: string | undefined): number => (v && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?$/.test(v) ? Date.parse(`${v.replace(" ", "T")}Z`) : NaN);

// The rows as log lines, oldest first; null when they are something else (counts, chosen fields), which a table shows. A row
// is a line only with both its time and its text.
export function linesOf(rows: readonly Row[]): { lines: LogLine[]; streams: string[] } | null {
  if (!rows.length || !rows.every((r) => r["@message"] !== undefined && Number.isFinite(insightsTime(r["@timestamp"])))) return null;
  const streams = [...new Set(rows.map((r) => r["@logStream"] ?? ""))];
  const lines = rows.map((r): LogLine => [insightsTime(r["@timestamp"]), streams.indexOf(r["@logStream"] ?? ""), r["@message"]]);
  // Lines of one millisecond come in the direction of the rest, which is usually newest first.
  return { lines: (oldestFirst(rows) ? lines : lines.reverse()).sort((a, b) => a[0] - b[0]), streams };
}

// How many rows there are, and out of how many lines when the query's limit left some out. Commands that make rows of their
// own, like stats, have no such total.
const OWN_ROWS = new Set(["stats", "dedup", "pattern", "anomaly", "diff", "unnest"]);
export function countText({ rows, stats }: InsightsResult, query: string): string {
  const cut = stats && stats.recordsMatched > rows.length && rows.length > 0 && !commandsIn(query).some((c) => OWN_ROWS.has(c.word));
  const n = rows.length.toLocaleString("en-US");
  return cut ? `${n} of ${stats.recordsMatched.toLocaleString("en-US")} matching lines` : `${n} row${rows.length === 1 ? "" : "s"}`;
}

export const columnsOf = (rows: readonly Row[]): string[] => [...new Set(rows.flatMap((r) => Object.keys(r)))];

const UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

// Counts per time as bars, with the times CloudWatch left out because nothing happened filled in as zero; null when the rows
// aren't one number per time.
export function seriesOf(rows: readonly Row[], window: { from: number; to: number }): { label: string; bars: { t: number; v: number }[] } | null {
  const cols = columnsOf(rows);
  const bin = cols.find((c) => /^bin\(/.test(c));
  if (!bin || cols.length !== 2) return null;
  const label = cols.find((c) => c !== bin)!;
  const m = /^bin\((\d+)(ms|s|m|h|d)\)$/.exec(bin);
  const values = new Map(rows.map((r) => [insightsTime(r[bin]), Number(r[label])]));
  if (!m || [...values].some(([t, v]) => !Number.isFinite(t) || !Number.isFinite(v))) return null;
  const step = Number(m[1]) * UNIT_MS[m[2]];
  if (!step || (window.to - window.from) / step > 1_500) return null;
  const bars: { t: number; v: number }[] = [];
  for (let t = Math.floor(window.from / step) * step; t <= window.to; t += step) bars.push({ t, v: values.get(t) ?? 0 });
  return { label, bars };
}
