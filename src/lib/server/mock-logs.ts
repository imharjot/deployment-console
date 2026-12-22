// CloudWatch Logs of the simulated account: 30 days of lines nobody stores. Time is cut into 10-second cells and a cell's
// lines follow from hashes of the log's name and the cell number, so any moment can be read on its own, and always reads
// the same. Reads answer the way the real API was measured to:
// - GetLogEvents and FilterLogEvents pages come short or empty with more behind them; GetLogEvents ends with a token that
//   comes back unchanged, FilterLogEvents with a page that has none.
// - A line can be listed up to 3 seconds after its own time, so a reader that never looks back loses lines.
// - DescribeLogStreams' last event is 8 to 22 minutes behind.
// - Insights returns lines of one millisecond in no particular order.
// Pure of the account's state: mock.ts says which containers write where, and since when.
import { commandsIn } from "../insights-text.ts";
import { extract } from "../logfields.ts";
import { parseQuery } from "../logquery.ts";
import { levelOf, rawLevel, type Level } from "../loglevel.ts";
import type { InsightsResult } from "../types.ts";
import type { EventsPage, FilterLogsPage, FilterLogsQuery, InsightsQuery, LogEventsQuery, SimLine, StreamInfo } from "./sources.ts";

// ---------- hashes ----------

export function h32(a: number) {
  a |= 0;
  a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
export function strHash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
export const pick = <T,>(a: readonly T[], r: number) => a[Math.floor(r * a.length) % a.length];

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// ---------- what programs write ----------

// How a program logs: each voice writes the lines a real logger does.
// api: pino (numeric levels), now and then an uncaught Node error as plain text · worker-text: Go slog, text handler ·
// worker: Go slog as JSON (level and err are strings), with goroutine traces · billing: zap JSON · billing-dev: a coloured
// development logger · pdf: Python logging with tracebacks · caddy, redis, console · lambda-node, lambda-python.
export type Voice =
  | "api" | "worker" | "worker-text" | "billing" | "billing-dev" | "pdf" | "caddy" | "redis" | "console" | "lambda-node" | "lambda-python";

const HOSTS = ["ip-10-0-1-23", "ip-10-0-2-41"];
const URLS = [
  "/api/v1/products?category=shoes&page=3", "/api/v1/products/sku/AC-88213", "/api/v1/cart", "/api/v1/orders", "/api/v1/checkout/session",
  "/api/v1/search?q=running%20shoes", "/api/v1/customers/me", "/api/v1/recommendations", "/health", "/api/v1/products/filters",
];
const QUEUES = ["order-events", "inventory-sync", "email-outbox", "search-index", "webhooks"];
const ESC = "\u001b";
const paint = (code: number, s: string) => `${ESC}[${code}m${s}${ESC}[0m`;

// toISOString, remembering the second it last wrote out: a month of lines asks for millions of them.
let second = { at: NaN, text: "" };
function isoOf(ts: number): string {
  const at = Math.floor(ts / SEC);
  if (second.at !== at) second = { at, text: new Date(at * SEC).toISOString().slice(0, 20) };
  return `${second.text}${String(ts - at * SEC).padStart(3, "0")}Z`;
}

// What each voice says about one thing that happened (r, r2: two random numbers, id: a request id made from them): a line,
// or several at the same instant (a stack trace goes to stderr line by line).
type Severity = "error" | "warn" | "debug" | "info";
interface Happened { ts: number; r: number; r2: number; lvl: Severity; id: string; iso: () => string }
const json = JSON.stringify;
const int = Math.floor;

const NODE_CRASH = [
  "/app/dist/modules/pricing/discounts.js:41", "    return items.reduce((sum, i) => sum + i.price.amount, 0);",
  "                                                  ^", "TypeError: Cannot read properties of undefined (reading 'amount')",
  "    at /app/dist/modules/pricing/discounts.js:41:51", "    at Array.reduce (<anonymous>)",
  "    at CartService.total (/app/dist/modules/cart/cart.service.js:112:18)",
  "    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)", "Node.js v22.11.0",
];
const GO_PANIC = [
  "panic: runtime error: invalid memory address or nil pointer dereference",
  "[signal SIGSEGV: segmentation violation code=0x1 addr=0x18 pc=0x7c21a4]", "goroutine 184 [running]:",
  "github.com/acme/jobs/internal/webhooks.(*Client).deliver(0x0, {0xc0002a4000, 0x1f4})", "\t/src/internal/webhooks/client.go:88 +0x1c4",
  "main.main()", "\t/src/cmd/worker/main.go:64 +0x2f8",
];
const PRISMA_ERROR = {
  type: "PrismaClientKnownRequestError", message: "Unique constraint failed on the fields: (`cart_id`,`product_id`)",
  stack: "PrismaClientKnownRequestError: Unique constraint failed\n    at Kn.handleRequestError " +
    "(/app/node_modules/@prisma/client/runtime/library.js:121:7753)\n    at CartService.addItem (/app/dist/modules/cart/cart.service.js:88:21)",
};
const ZAP_STACK = "github.com/acme/billing/invoice.(*Run).Issue\n\t/src/invoice/run.go:88\nmain.main\n\t/src/main.go:41";
const NO_SUCH_KEY = {
  errorType: "NoSuchKey", errorMessage: "The specified key does not exist.",
  stackTrace: ["NoSuchKey: The specified key does not exist.", "    at handler (file:///var/task/index.mjs:21:9)"],
};
const PY_LAMBDA_TRACE = 'Traceback (most recent call last):\n  File "/var/task/app.py", line 31, in handler\n    ses.send_email(**mail)\n' +
  "botocore.exceptions.ClientError: Throttling: Maximum sending rate exceeded.";

function api({ ts, r, r2, lvl, id }: Happened): string | string[] {
  const base = { time: ts, pid: 1, hostname: HOSTS[0], reqId: `req-${id}` };
  if (r2 < 0.0015) return NODE_CRASH;
  if (lvl === "error") return json({ level: 50, ...base, err: PRISMA_ERROR, msg: "cart add failed" });
  if (lvl === "warn") return json({ level: 40, ...base, durationMs: 800 + int(r * 2400), msg: "slow query", model: "products", op: "findMany" });
  const cron = { level: 30, time: ts, pid: 1, hostname: HOSTS[0], msg: "cron: abandoned-cart-reminders finished", processed: int(r * 400) };
  if (r < 0.03) return json(cron);
  const url = pick(URLS, r * 7.13);
  const method = url.includes("cart") && r > 0.5 ? "POST" : "GET";
  const status = r2 > 0.985 ? 404 : url.includes("orders") && r > 0.8 ? 201 : 200;
  // The common lines are written out by hand: JSON.stringify is most of the cost of a month of them.
  const head = `"time":${ts},"pid":1,"hostname":"${HOSTS[0]}","reqId":"req-${id}","req":{"method":"${method}","url":"${url}"}`;
  const took = Math.round((5 + r * 180) * 10) / 10;
  const done = `{"level":${lvl === "debug" ? 20 : 30},${head},"res":{"statusCode":${status}},"responseTime":${took},"msg":"request completed"}`;
  // A fast request logs its start and its end in the same millisecond.
  return r > 0.75 ? [`{"level":30,${head},"msg":"incoming request"}`, done] : done;
}

function worker({ r, r2, lvl, iso }: Happened): string | string[] {
  const line = (level: string, msg: string, rest: Record<string, unknown>) => json({ time: iso(), level, msg, ...rest });
  if (r2 < 0.001) return GO_PANIC;
  if (lvl === "error") {
    const err = r < 0.5 ? "dial tcp 10.20.10.14:443: connect: connection refused" : "unexpected status 503 Service Unavailable";
    return line("ERROR", "webhook delivery failed", { target: "fulfillment", order: int(r * 9e6), err });
  }
  if (lvl === "warn") {
    // The same words twice in one millisecond: two workers hit the limit together.
    const w = line("WARN", "email provider rate limited, backing off", { retry_in: `${1 + int(r * 8)}s`, attempt: 1 + int(r2 * 50) });
    return r > 0.6 ? [w, w] : w;
  }
  const what = `"queue":"${pick(QUEUES, r * 3.3)}","partition":${int(r * 12)},"records":${50 + int(r * 450)},"took":"${8 + int(r2 * 80)}ms"`;
  return `{"time":"${iso()}","level":"${lvl.toUpperCase()}","msg":"queue batch committed",${what}}`;
}

function workerText({ ts, r, r2, lvl, iso }: Happened): string {
  const line = (level: string, msg: string, rest: string) => `time=${iso()} level=${level} msg="${msg}" ${rest}`;
  if (lvl === "error") return line("ERROR", "webhook delivery failed", `target=fulfillment order=${int(r * 9e6)} err="503 Service Unavailable"`);
  if (lvl === "warn") return line("WARN", "email provider rate limited, backing off", `retry_in=${1 + int(r * 8)}s attempt=${1 + int(r2 * 5)}`);
  if (r < 0.05) return line("INFO", "admin request", `method=GET path=/admin/jobs/health status=200 took=${int(r * 90)}ms`);
  const at = `queue=${pick(QUEUES, r * 3.3)} partition=${int(r * 12)} offset=${1_800_000 + (int(ts / 97) % 900_000)}`;
  return line(lvl.toUpperCase(), "queue batch committed", `${at} records=${50 + int(r * 450)} took=${8 + int(r2 * 80)}ms`);
}

function billing({ ts, r, r2, lvl }: Happened): string {
  const line = (caller: string, msg: string, rest: Record<string, unknown>) => json({ level: lvl, ts: ts / 1000, caller, msg, ...rest });
  const rejected = { invoice: `INV-${int(r * 50000)}`, error: "tax region missing", stacktrace: ZAP_STACK };
  if (lvl === "error") return line("invoice/run.go:88", "invoice rejected", rejected);
  if (lvl === "warn") return line("stripe/client.go:131", "stripe answered slowly", { duration: `${1 + int(r * 4)}.${int(r2 * 100)}s` });
  const rest = { batch: "nightly", invoices: int(r * 2000), duration_ms: Math.round(r * 90) };
  return r < 0.4 ? line("invoice/run.go:61", "invoice batch processed", rest) : line("http/log.go:22", "request completed", rest);
}

function billingDev({ r, lvl, iso }: Happened): string {
  const colour = { error: 31, warn: 33, debug: 35, info: 32 }[lvl];
  const at = `${paint(90, iso())} ${paint(colour, lvl.toUpperCase())}`;
  if (lvl === "error") return `${at} invoice rejected ${paint(36, "error=")}"tax region missing" ${paint(36, "invoice=")}INV-${int(r * 50000)}`;
  const msg = lvl === "warn" ? "stripe answered slowly" : r < 0.4 ? "invoice batch processed" : "request completed";
  return `${at} ${msg} ${paint(36, "duration=")}${Math.round(r * 90)}ms`;
}

function pdf({ r, r2, iso }: Happened): string | string[] {
  const at = iso().slice(0, 23).replace("T", " ").replace(".", ",");
  const invoice = `INV-${int(r * 50000)}`;
  if (r2 < 0.02) {
    return [
      `${at} ERROR renderer: rendering invoice ${invoice} failed`, "Traceback (most recent call last):",
      '  File "/app/renderer/worker.py", line 57, in render',
      "    page = browser.open(url, timeout=30)", "TimeoutError: page load took longer than 30 s",
    ];
  }
  if (r2 < 0.06) return `${at} WARNING renderer: font "Inter" missing, using DejaVu Sans`;
  return `${at} INFO renderer: rendered invoice ${invoice} in ${200 + int(r2 * 900)} ms`;
}

function caddy({ ts, r, r2, lvl }: Happened): string {
  const host = r < 0.62 ? "api.staging.acme.dev" : r < 0.9 ? "jobs.staging.acme.dev" : "billing.staging.acme.dev";
  // Long-tailed latency: exponential around ~35ms, slower for the API host.
  const dur = (0.004 + -Math.log(1 - Math.min(r2, 0.999)) * (host.startsWith("api") ? 0.04 : 0.018)) * (r2 > 0.995 ? 6 : 1);
  return json({
    level: lvl === "error" ? "error" : "info", ts: ts / 1000, logger: "http.log.access.log0", msg: "handled request",
    request: { host, method: r > 0.8 ? "POST" : "GET", uri: pick(URLS, r * 3.1) },
    status: lvl === "error" ? 502 : r2 > 0.97 ? 404 : r > 0.95 ? 201 : 200, duration: Math.round(dur * 100000) / 100000,
  });
}

function redis({ ts, r }: Happened): string {
  const at = `${new Date(ts).toUTCString().slice(5, 25)}.${String(ts % 1000).padStart(3, "0")}`;
  return `1:M ${at} ${r < 0.5 ? "* 100 changes in 300 seconds. Saving..." : "* Background saving terminated with success"}`;
}

function consoleApp({ ts, r }: Happened): string {
  const url = pick(["/api/overview?env=staging", "/api/logs/tail", "/api/ci/runs"], r);
  const res = { statusCode: 200 };
  return json({ level: 30, time: ts, msg: "request completed", req: { method: "GET", url }, res, responseTime: Math.round(r * 40) });
}

// One invocation: the runtime's START, END and REPORT around what the function said.
function lambda(said: (h: Happened, req: string, failed: boolean) => string) {
  return (h: Happened): string[] => {
    const req = `${h.id.padStart(8, "0")}-4c1e-4b7a-9f02-${int(h.r2 * 1e12).toString(16).padStart(12, "0")}`;
    const ms = 12 + int(h.r * 900);
    const took = `Duration: ${ms}.${int(h.r2 * 90) + 10} ms\tBilled Duration: ${ms + 1} ms`;
    return [
      `START RequestId: ${req} Version: $LATEST`, said(h, req, h.r2 < 0.03), `END RequestId: ${req}`,
      `REPORT RequestId: ${req}\t${took}\tMemory Size: 256 MB\tMax Memory Used: ${80 + int(h.r * 60)} MB`,
    ];
  };
}

const VOICES: Record<Voice, (h: Happened) => string | string[]> = {
  api, worker, "worker-text": workerText, billing, "billing-dev": billingDev, pdf, caddy, redis, console: consoleApp,
  "lambda-node": lambda(({ r, iso }, requestId, failed) => {
    const message = failed ? NO_SUCH_KEY : { records: 1 + int(r * 10), msg: "batch handled" };
    return json({ timestamp: iso(), level: failed ? "ERROR" : "INFO", requestId, message });
  }),
  "lambda-python": lambda(({ r, iso }, req, failed) =>
    failed ? `[ERROR]\t${iso()}\t${req}\tcould not send\n${PY_LAMBDA_TRACE}` : `[INFO]\t${iso()}\t${req}\tsent ${1 + int(r * 10)} messages`),
};

function message(voice: Voice, ts: number, r: number, r2: number): string | string[] {
  const lvl = r2 < 0.012 ? "error" : r2 < 0.06 ? "warn" : r2 < 0.1 ? "debug" : "info";
  return VOICES[voice]({ ts, r, r2, lvl, id: int(r * 1e6).toString(36), iso: () => isoOf(ts) });
}

// ---------- lines ----------

// One task (or function instance) of a log group and its stream. `end` missing: still running.
export interface SimWriter { stream: string; start: number; end?: number }
// A log group with one kind of writer. Its tasks share the group's lines between them.
export interface SimGroup {
  name: string;
  account: string;
  service?: string;
  voice: Voice;
  rate: number; // things that happen per second, on average
  retentionDays: number;
  writers: SimWriter[];
}

interface Line { ts: number; msg: string; stream: string; pos: number; arrives: number }

const CELL = 10 * SEC;
const PER_CELL = 100_000; // a line's position is cell * PER_CELL + its index there, so positions sort like times
const INGEST_MAX = 3 * SEC; // a line is readable half a second to this long after its time

// Busier by day than by night, with three 10-second bursts in every half hour.
function traffic(seed: number, cell: number): number {
  const day = Math.sin((((cell * CELL) / HOUR - 9) / 24) * 2 * Math.PI);
  const block = Math.floor(cell / 180);
  const burst = Math.floor(h32(seed ^ block) * 177);
  const at = cell - block * 180;
  return (0.75 + 0.35 * day) * (at >= burst && at < burst + 3 ? 8 : 1);
}

// A group ready to be read at `now`: which tasks were alive when, and its lines cell by cell.
function reader(g: SimGroup, now: number) {
  const seed = strHash(g.name);
  const oldest = now - g.retentionDays * DAY;
  const edges = [...new Set(g.writers.flatMap((w) => [w.start, w.end ?? Infinity]))].sort((a, b) => a - b);
  const alive = edges.map((t) => g.writers.filter((w) => w.start <= t && t < (w.end ?? Infinity)));
  const at = (t: number) => {
    let lo = 0, hi = edges.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (edges[mid] <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo ? alive[lo - 1] : [];
  };
  const cell = (c: number): Line[] => {
    const out: Line[] = [];
    const from = c * CELL;
    const first = at(from), last = at(from + CELL - 1);
    if (!first.length && !last.length) return out;
    const expect = g.rate * traffic(seed, c) * (CELL / SEC);
    const n = Math.floor(expect) + (h32(seed ^ Math.imul(c, 31)) < expect % 1 ? 1 : 0);
    let i = 0;
    for (let j = 0; j < n; j++) {
      const r1 = h32(seed + c * 7 + j * 131), r2 = h32(seed ^ (c * 31 + 11 + j * 17));
      const ts = from + Math.floor(((j + r1) / n) * CELL);
      const said = message(g.voice, ts, r1, r2);
      const who = first === last ? first : at(ts);
      const w = who.length ? who[Math.floor(h32(seed + c * 13 + j * 7) * who.length)] : undefined;
      const arrives = ts + 500 + Math.floor(r2 * 997 * (INGEST_MAX - 500)) % (INGEST_MAX - 500);
      for (const msg of typeof said === "string" ? [said] : said) {
        const pos = c * PER_CELL + i++;
        if (w && ts >= oldest) out.push({ ts, msg, stream: w.stream, pos, arrives });
      }
    }
    return out;
  };
  return { oldest, cell };
}

// Lines in time order (dir 1) or newest first (dir -1), from cell `from` to cell `to`, until `visit` says stop.
// → the cell after the last one looked at.
function walk(r: ReturnType<typeof reader>, from: number, to: number, dir: 1 | -1, visit: (l: Line) => boolean | void): number {
  for (let c = from; dir === 1 ? c <= to : c >= to; c += dir) {
    const lines = r.cell(c);
    for (let i = dir === 1 ? 0 : lines.length - 1; i >= 0 && i < lines.length; i += dir) if (visit(lines[i])) return c + dir;
  }
  return to + dir;
}
const cellOf = (ts: number) => Math.floor(ts / CELL);

// ---------- the CloudWatch Logs API ----------

// CloudWatch filter pattern subset: "exact phrase", term (AND), ?term (OR group), -term, { $.field op value }.
function cwPattern(p?: string): ((m: string) => boolean) | undefined {
  if (!p?.trim()) return undefined;
  const t = p.trim();
  const json = /^\{\s*\$\.([\w.]+)\s*(=|!=|>=|<=|>|<)\s*("?)([^"}]*)\3\s*\}$/.exec(t);
  if (json) {
    const [, key, op, , raw] = json;
    const leaf = key.split(".").pop()!;
    return (m) => {
      const v = new RegExp(`"${leaf}"\\s*:\\s*"?([^",}]*)`).exec(m)?.[1];
      if (v === undefined) return false;
      const a = Number(v), b = Number(raw.trim());
      if (op === "=" || op === "!=") return (Number.isFinite(a) && Number.isFinite(b) ? a === b : v === raw.trim()) === (op === "=");
      return Number.isFinite(a) && (op === ">" ? a > b : op === ">=" ? a >= b : op === "<" ? a < b : a <= b);
    };
  }
  const terms = [...t.matchAll(/(-|\?)?"((?:[^"\\]|\\.)+)"|(-|\?)?(\S+)/g)]
    .map((m) => ({ mod: m[1] ?? m[3] ?? "", v: m[2]?.replace(/\\(.)/g, "$1") ?? m[4] }));
  const any = terms.filter((x) => x.mod === "?"), all = terms.filter((x) => x.mod === ""), none = terms.filter((x) => x.mod === "-");
  return (m) => all.every((x) => m.includes(x.v)) && none.every((x) => !m.includes(x.v)) && (!any.length || any.some((x) => m.includes(x.v)));
}

const eventId = (l: Line) => `${String(l.ts).padStart(16, "0")}${String(l.pos).padStart(20, "0")}${String(strHash(l.stream)).padStart(20, "0")}`;
const fail = (name: string, msg: string) => Object.assign(new Error(`${name}: ${msg}`), { name, $metadata: { httpStatusCode: 400 } });
const invalid = (msg: string) => fail("InvalidParameterException", msg);
const notFound = (what: string) => fail("ResourceNotFoundException", `The specified log ${what} does not exist.`);
export const noSuchGroup = () => notFound("group");

const SCAN_CELLS = 2160; // one FilterLogEvents page looks at 6 hours at most, whether it finds anything or not

// Token: "<f|b>/<position to go on from>/<page number>". The second page of a read is cut short and the third is empty.
export function filterLogs(g: SimGroup, o: FilterLogsQuery, now = Date.now()): FilterLogsPage {
  if (o.newestFirst && o.start < Date.UTC(2024, 0, 1)) throw invalid("startFromHead=false needs a startTime on or after 2024-01-01");
  const t = o.token ? /^([fb])\/(\d+)\/(\d+)$/.exec(o.token) : null;
  if (o.token && !t) throw invalid("The specified nextToken is invalid.");
  const dir = (t ? t[1] === "f" : !o.newestFirst) ? 1 : -1;
  const page = t ? Number(t[3]) : 0;
  const r = reader(g, now);
  const lo = cellOf(Math.max(o.start, r.oldest)), hi = cellOf(Math.min(o.end, now));
  const at = t ? Number(t[2]) : dir === 1 ? lo * PER_CELL : (hi + 1) * PER_CELL;
  const token = (pos: number) => `${dir === 1 ? "f" : "b"}/${pos}/${page + 1}`;
  if (o.start >= o.end || lo > hi) return { events: [] };
  const match = cwPattern(o.pattern);
  const wanted = (l: Line) =>
    l.ts >= o.start && l.ts <= o.end && l.arrives <= now && (dir === 1 ? l.pos >= at : l.pos < at) &&
    (!o.prefix || l.stream.startsWith(o.prefix)) && (!match || match(l.msg));
  if (page % 4 === 2) return { events: [], next: token(at) };
  const limit = page % 4 === 1 ? Math.max(1, Math.ceil(o.limit / 3)) : o.limit;
  const found: Line[] = [];
  const from = dir === 1 ? Math.floor(at / PER_CELL) : Math.floor((at - 1) / PER_CELL);
  const to = dir === 1 ? Math.min(hi, from + SCAN_CELLS) : Math.max(lo, from - SCAN_CELLS);
  const seen = walk(r, from, to, dir, (l) => {
    if (wanted(l)) found.push(l);
    return found.length >= limit;
  });
  const events = found.map((l) => ({ id: eventId(l), ts: l.ts, msg: l.msg, stream: l.stream }));
  const last = found.at(-1);
  if (found.length >= limit) return { events, next: token(dir === 1 ? last!.pos + 1 : last!.pos) };
  // Reached the end of what it looks at. A page that found something still carries a token; the empty one after it ends.
  const done = dir === 1 ? seen > hi : seen < lo;
  return done && !found.length ? { events } : { events, next: token(dir === 1 ? seen * PER_CELL : (seen + 1) * PER_CELL) };
}

// Token: "<f|b>/<position>/<page number>/s". A read of one stream from its end can already come short, a later page can
// be empty, and only a token that comes back unchanged is the end.
export function logEvents(g: SimGroup, stream: string, o: LogEventsQuery, now = Date.now()): EventsPage {
  const w = g.writers.find((x) => x.stream === stream && x.start <= now);
  if (!w) throw notFound("stream");
  const t = o.token ? /^([fb])\/(\d+)\/(\d+)\/s$/.exec(o.token) : null;
  if (o.token && !t) throw invalid("The specified nextToken is invalid.");
  const dir = (t ? t[1] === "f" : o.fromHead) ? 1 : -1;
  const page = t ? Number(t[3]) : 0;
  const r = reader(g, now);
  const first = Math.max(w.start, r.oldest), end = Math.min(w.end ?? now, now);
  const lo = Math.max(first, t ? 0 : (o.start ?? 0)), hi = Math.min(end, t ? Infinity : (o.end ?? Infinity) - 1);
  const at = t ? Number(t[2]) : dir === 1 ? cellOf(lo) * PER_CELL : (cellOf(hi) + 1) * PER_CELL;
  const token = (d: "f" | "b", pos: number) => `${d}/${pos}/${page + 1}/s`;
  const short = page % 4 === 1 || (page === 0 && dir === -1 && h32(strHash(stream) ^ cellOf(hi)) < 0.5);
  const limit = short ? Math.max(1, Math.ceil(o.limit * 0.4)) : o.limit;
  const found: Line[] = [];
  walk(r, dir === 1 ? Math.floor(at / PER_CELL) : Math.floor((at - 1) / PER_CELL), cellOf(dir === 1 ? hi : lo), dir, (l) => {
    // One stream's lines become readable in order, so a forward token never passes one that is still on its way.
    const ahead = dir === 1 ? l.pos >= at : l.pos < at;
    if (l.stream === stream && l.ts >= lo && l.ts <= hi && l.ts <= now - INGEST_MAX / 2 && ahead) found.push(l);
    return found.length >= limit;
  });
  if (!found.length) {
    const other = dir === 1 ? token("b", at) : token("f", at);
    const same = o.token ?? token(dir === 1 ? "f" : "b", at);
    return { events: [], forward: dir === 1 ? same : other, backward: dir === 1 ? other : same };
  }
  if (page % 4 === 2) return { events: [], forward: token("f", at), backward: token("b", at) };
  if (dir === -1) found.reverse();
  return { events: found.map((l) => ({ ts: l.ts, msg: l.msg })), forward: token("f", found.at(-1)!.pos + 1), backward: token("b", found[0].pos) };
}

// Newest first by the last event AWS has heard of; a stream it knows nothing of yet counts from its creation.
export function logStreams(g: SimGroup, prefix: string | undefined, now = Date.now()): StreamInfo[] {
  return g.writers
    .filter((w) => w.start <= now && (w.end ?? now) > now - g.retentionDays * DAY && (!prefix || w.stream.startsWith(prefix)))
    .map((w) => {
      const lag = (8 + h32(strHash(w.stream)) * 14) * MIN;
      return { name: w.stream, lastEventAt: Math.max(w.start, Math.min(w.end ?? now, now - lag)) };
    })
    .sort((a, b) => b.lastEventAt - a.lastEventAt)
    .slice(0, 5);
}

// ---------- Logs Insights ----------

const insightsTime = (t: number) => isoOf(t).replace("T", " ").replace("Z", "");

// A line as a question sees it; its level is only worked out when asked for.
class Asked implements SimLine {
  readonly ts: number;
  readonly msg: string;
  readonly stream: string;
  readonly group: string;
  readonly service?: string;
  readonly log: string; // @log
  readonly pos: number;
  constructor(l: Line, g: SimGroup) {
    this.ts = l.ts;
    this.msg = l.msg;
    this.stream = l.stream;
    this.group = g.name;
    this.service = g.service;
    this.log = `${g.account}:${g.name}`;
    this.pos = l.pos;
  }
  get level(): Level {
    return levelOf(this.msg);
  }
}

// A line's pointer: like the real one a base64 protobuf message, whose field 2 is the line's place in its stream.
function pointer(l: Asked): string {
  const bytes: number[] = [];
  const varint = (n: number) => {
    let v = BigInt(n);
    const more = BigInt(128);
    for (; v >= more; v /= more) bytes.push(Number(v % more) + 128);
    bytes.push(Number(v));
  };
  const name = Buffer.from(l.stream);
  bytes.push(10, name.length, ...name, 16);
  varint(l.pos);
  return Buffer.from(bytes).toString("base64");
}

// The commands the simulation runs. Anything else is refused, as CloudWatch does with a word it doesn't know: an answer that
// left a command out would look like a result.
const RUNS = new Set(["fields", "filter", "stats", "sort", "limit", "parse"]);

type Question = { limit?: number; match: (l: SimLine) => boolean; binMs?: number; rows?: (found: SimLine[]) => Record<string, string>[]; column?: string; count?: string };

// A table's rows by `sort x desc`, numbers as numbers.
function sorted(rows: Record<string, string>[], text: string) {
  const key = /sort\s+([\w.@]+)\s+desc/i.exec(text)?.[1];
  return key ? rows.sort((a, b) => Number(b[key]) - Number(a[key]) || (b[key] > a[key] ? 1 : -1)) : rows;
}

// Query text a person typed, as far as the simulation goes: the page's own filter (the console leaves it in a comment, "# where
// …"), filter @message like /re/ or "text", a level filter, stats count(*) in all, by bin(…) or by a field, chosen fields, and the
// request-performance statistics over Caddy's access log.
function questionOf(whole: string): Question {
  // The commands between the comments say the same for CloudWatch, in patterns only its engine runs.
  const where = /^# where (.*)\n[^]*?^# end of where$/m.exec(whole);
  const text = where ? whole.replace(where[0], "") : whole;
  const commands = commandsIn(text), odd = commands.find((c) => !RUNS.has(c.word));
  if (odd) {
    const before = text.slice(0, odd.start).split("\n");
    throw new Error(`unexpected symbol found ${odd.word} at line ${before.length} and position ${before.at(-1)!.length}`);
  }
  const limit = Number(/^\s*limit\s+(\d+)/i.exec(commands.filter((c) => c.word === "limit").map((c) => text.slice(c.start, c.end)).at(-1) ?? "")?.[1]) || undefined;
  return { ...answerOf(text, where?.[1] ?? ""), limit };
}

function answerOf(text: string, filter: string): Question {
  const parsed = parseQuery(filter);
  const asked = parsed.ok ? parsed.q : null;
  const passes = (l: SimLine) => !asked || asked.test({ msg: l.msg, level: l.level, stream: l.stream, service: l.service });
  const by = /stats\s+count\(\*\)\s+as\s+(\w+)\s+by\s+([\w.]+)(?![\w.(])/i.exec(text);
  const chosen = /^[\s|]*fields\s+([^|\n]+)/i.exec(text)?.[1].split(",").map((f) => f.trim());
  if (by || (chosen && !chosen.includes("@message"))) {
    const field = (l: SimLine, f: string) => (f === "@timestamp" ? insightsTime(l.ts) : f === "@logStream" ? l.stream : extract(l.msg, f));
    const present = /ispresent\(([\w.]+)\)/i.exec(text)?.[1];
    return {
      match: (l) => passes(l) && (!present || extract(l.msg, present) !== undefined),
      rows(found) {
        if (!by) return sorted(found.map((l) => Object.fromEntries(chosen!.flatMap((f) => (field(l, f) === undefined ? [] : [[f, field(l, f)!]])))), text);
        const n = new Map<string, number>();
        for (const l of found) n.set(field(l, by[2]) ?? "", (n.get(field(l, by[2]) ?? "") ?? 0) + 1);
        return sorted([...n].map(([v, k]): Record<string, string> => ({ ...(v ? { [by[2]]: v } : {}), [by[1]]: String(k) })), text);
      },
    };
  }
  const total = /stats\s+count\(\*\)(?:\s+as\s+(\w+))?\s*(?:\||$)/i.exec(text);
  if (total) return { match: passes, rows: (found) => [{ [total[1] ?? "count(*)"]: String(found.length) }] };
  const bin = /by\s+bin\((\d+)([smh])\)/i.exec(text);
  const binMs = bin ? Number(bin[1]) * (bin[2] === "h" ? HOUR : bin[2] === "m" ? MIN : SEC) : undefined;
  const column = bin ? `bin(${bin[1]}${bin[2]})` : undefined;
  const count = /stats\s+count\(\*\)\s+as\s+(\w+)/i.exec(text)?.[1];
  const only5xx = /status\s*>=\s*500/.test(text);
  if (binMs && column && (/pct\(duration/.test(text) || only5xx)) {
    const byHost = /request\.host/.test(text.split(/\bby\b/i)[1] ?? "");
    const field = (l: SimLine, re: RegExp) => re.exec(l.msg)?.[1] ?? "";
    return {
      match: (l) => l.msg.includes("http.log.access") && (!only5xx || Number(field(l, /"status":(\d+)/)) >= 500),
      rows(found) {
        const by = new Map<string, number[]>();
        for (const l of found) {
          const k = `${Math.floor(l.ts / binMs) * binMs}|${byHost ? field(l, /"host":"([^"]+)"/) : ""}`;
          (by.get(k) ?? by.set(k, []).get(k)!).push(Number(field(l, /"duration":([\d.]+)/)));
        }
        const pct = (a: number[], p: number) => String(a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))]);
        return [...by].map(([k, d]) => {
          const [t, host] = k.split("|");
          d.sort((a, b) => a - b);
          return {
            [column]: insightsTime(Number(t)), ...(byHost ? { "request.host": host } : {}),
            ...(only5xx
              ? { e: String(d.length) }
              : { n: String(d.length), avg: String(d.reduce((a, b) => a + b, 0) / d.length), p50: pct(d, 50), p90: pct(d, 90), p95: pct(d, 95), p99: pct(d, 99) }),
          };
        });
      },
    };
  }
  const re = /\/((?:[^/\\]|\\.)+)\/([a-z]*)/.exec(text);
  const levelErr = /level\s*>=?\s*50|level\s*=\s*"?error/i.test(text);
  const lit = /like\s+"([^"]+)"/.exec(text) ?? (levelErr ? null : /"([^"]+)"/.exec(text));
  let test: (m: string) => boolean = lit ? (m) => m.includes(lit[1]) : () => true;
  if (re) {
    const x = new RegExp(re[1], re[2].replace(/[^ims]/g, ""));
    test = (m) => x.test(m);
  }
  return { match: (l) => passes(l) && test(l.msg) && (!levelErr || l.level >= 5), ...(bin && /stats\s+count\(\*\)/i.test(text) ? { binMs, column, count } : {}) };
}

interface Query { readyAt: number; result?: InsightsResult }
const queries = new Map<string, Query>();
const CHUNK = 400; // cells between two pauses, so a month of lines doesn't hold up everyone else's requests

// Lines newest first; within a millisecond, like Insights, in no particular order.
function lineRows(found: Asked[], limit: number): Record<string, string>[] {
  return found
    .sort((a, b) => b.ts - a.ts || h32(a.pos ^ 77) - h32(b.pos ^ 77))
    .slice(0, limit)
    .map((l) => ({ "@timestamp": insightsTime(l.ts), "@message": l.msg, "@logStream": l.stream, "@log": l.log, "@ptr": pointer(l) }));
}

async function run(q: Query, groups: SimGroup[], ask: Question, raw: boolean, start: number, end: number, most: number | undefined, now: number) {
  const limit = most ?? ask.limit ?? 10_000; // the one beside the text goes before the one in it, as with CloudWatch
  const stats = { recordsMatched: 0, recordsScanned: 0, bytesScanned: 0 };
  const kept: Asked[] = [];
  const counts = new Map<string, number>();
  // Seconds, and the last one whole.
  const lo = Math.floor(start / SEC) * SEC, hi = Math.min(Math.floor(end / SEC) * SEC + SEC - 1, now);
  for (const g of groups) {
    const r = reader(g, now);
    let mine = 0;
    const last = cellOf(Math.max(lo, r.oldest));
    for (let c = cellOf(hi); c >= last; c -= CHUNK) {
      walk(r, c, Math.max(last, c - CHUNK + 1), -1, (line) => {
        if (line.ts < lo || line.ts > hi || line.arrives > now) return;
        stats.recordsScanned++;
        stats.bytesScanned += line.msg.length + 26;
        const l = new Asked(line, g);
        if (!ask.match(l)) return;
        stats.recordsMatched++;
        if (ask.binMs && !ask.rows) {
          const k = `${Math.floor(l.ts / ask.binMs) * ask.binMs}|${raw ? "" : (rawLevel(l.msg)?.toLowerCase() ?? "")}`;
          counts.set(k, (counts.get(k) ?? 0) + 1);
        } else if (ask.rows || mine < limit) {
          mine++;
          kept.push(l);
        }
      });
      await new Promise((res) => setImmediate(res));
    }
  }
  let rows: Record<string, string>[];
  if (ask.rows) rows = ask.rows(kept);
  else if (ask.binMs) {
    rows = [...counts].map(([k, n]): Record<string, string> => {
      const [at, lvraw] = k.split("|");
      const t = insightsTime(Number(at));
      return ask.column ? { [ask.column]: t, [ask.count ?? "count(*)"]: String(n) } : { t, ...(lvraw ? { lvraw } : {}), n: String(n) };
    });
    rows.sort((a, b) => (Object.values(a)[0] < Object.values(b)[0] ? 1 : -1));
  } else rows = lineRows(kept, limit);
  q.result = { status: "Complete", rows: rows.slice(0, limit), stats };
}

// A query a person typed. What the console puts in front of it, the services and the window, is not the question.
function asked(text: string): Question {
  const [own, from, to] = /^(?:filter \(@log like [^\n]*\n\| )?filter toMillis\(@timestamp\) >= (\d+) and toMillis\(@timestamp\) <= (\d+)\n\| /.exec(text) ?? [""];
  const q = questionOf(text.slice(own.length));
  return own ? { ...q, match: (l) => l.ts >= Number(from) && l.ts <= Number(to) && q.match(l) } : q;
}

// The query runs on; insightsResults says "Running" until it is done, and for the first 900 ms.
export function insightsStart(groups: SimGroup[], query: InsightsQuery, start: number, end: number, limit?: number, now = Date.now()): string {
  let ask: Question;
  try {
    ask = query.simulate ?? asked(query.text);
  } catch (e) {
    throw fail("MalformedQueryException", (e as Error).message);
  }
  for (const [id, q] of queries) if (now - q.readyAt > HOUR) queries.delete(id);
  const id = `mock-q-${now.toString(36)}-${Math.floor(Math.random() * 1e6)}`;
  const q: Query = { readyAt: now + 900 };
  queries.set(id, q);
  run(q, groups, ask, !query.simulate, start, end, limit, now).catch(() => (q.result = { status: "Failed", rows: [] }));
  return id;
}

export function insightsResults(id: string): InsightsResult {
  const q = queries.get(id);
  if (!q) return { status: "Unknown", rows: [] };
  return q.result && Date.now() >= q.readyAt ? q.result : { status: "Running", rows: [] };
}
