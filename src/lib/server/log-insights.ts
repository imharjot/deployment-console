// Logs Insights queries: the ones the console's own readers run, and the ones people write.
//
// The console's own: identical requests share one query and its answer for half a minute. A query is followed here, in the
// background, until AWS says it is over; whoever asked waits a few seconds at a time and may leave. At most
// LIMITS.logQueriesMax run at once for people who wait; the next one waits its turn. One whose page was closed gives up its
// place at once, though AWS works on: LIMITS.logQueriesOpen bounds those too. One that was left before its turn never runs.
// People's: at most LIMITS.logRawQueriesMax run across the console and each person may start a few in five minutes, charged
// only when AWS accepted the query. The id is served to whoever started it (or an admin). When all places are taken, the
// status of those queries is read again first: one whose page was closed is usually long done.
// Nothing is stopped early: that needs logs:StopQuery, which the console's policy doesn't have.
import "server-only";
import { RateLimiter } from "../authn.ts";
import { LIMITS } from "../config.ts";
import { inWrittenOrder } from "../logplan.ts";
import type { User } from "../rbac.ts";
import type { InsightsResult, LogPending } from "../types.ts";
import { outsideCallSignal } from "./aws-limiter.ts";
import { onConnectionChange } from "./connection-state.ts";
import { HttpError, errText } from "./errors.ts";
import { consoleRegions } from "./regions.ts";
import { getCloud, homeRegion, type InsightsQuery } from "./sources.ts";

const KEEP_MS = 60_000; // a finished answer is shared this long: boards ask for windows that end on the minute
const KEEP_ERROR_MS = 5_000; // long enough for everyone who waits to hear it, then the next request tries again
const KEEP_ROWS = 60_000; // in all, over the answers kept
const IN_USE_MS = 30_000; // a search made of several queries collects their answers over several requests, some seconds apart
const LOST_MS = 15 * 60_000; // a query is taken for finished after this, whatever AWS says
const LEFT_MS = 5_000; // someone who waits asks again at once; after this long they are gone
const RAW_KEEP_MS = 30 * 60_000;

interface Job {
  askedAt: number;
  usedAt: number; // when someone last asked for its answer
  sentAt?: number; // when it got its turn; none = still in the queue
  waiting: number; // requests waiting for it now
  wantedUntil: number; // and until when someone who was just answered "not yet" counts as waiting
  finishedAt?: number;
  stats?: InsightsResult["stats"];
  result?: InsightsResult;
  error?: unknown;
  done: Promise<void>;
}
interface RawQuery {
  userId: string;
  region: string;
  startedAt: number;
  done?: boolean;
}
interface State {
  jobs: Map<string, Job>;
  queue: Job[]; // those that wait for their turn, first come first served
  raw: Map<string, RawQuery>;
  perUser: RateLimiter;
}
// On globalThis: every route is a bundle of its own.
const g = globalThis as { __consoleLogSearches?: State };
const I: State = (g.__consoleLogSearches ??= {
  jobs: new Map(), queue: [], raw: new Map(), perUser: new RateLimiter(LIMITS.logRawQueriesPerUser, 5 * 60_000),
});
// Query ids belong to the account that ran them.
onConnectionChange("logs", () => {
  I.jobs.clear();
  I.raw.clear();
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isOver = (r: InsightsResult) => r.status !== "Running" && r.status !== "Scheduled";

const isWanted = (j: Job) => j.waiting > 0 || Date.now() < j.wantedUntil;

// Waits for a place; false when everyone who asked has left meanwhile. The queue is looked at again and again rather than
// woken: a place also comes free when somebody just stops asking.
async function turn(job: Job): Promise<boolean> {
  const free = () => {
    const open = [...I.jobs.values()].filter((j) => j.sentAt !== undefined && !j.finishedAt);
    return open.length < LIMITS.logQueriesOpen && open.filter(isWanted).length < LIMITS.logQueriesMax;
  };
  I.queue.push(job);
  try {
    while (I.queue[0] !== job || !free()) {
      await sleep(200);
      if (!isWanted(job)) return false;
    }
    job.sentAt = Date.now();
    return true;
  } finally {
    I.queue.splice(I.queue.indexOf(job), 1);
  }
}

// Follows one query until it is over. After LIMITS.logQueryMs nobody waits for it any more; it is still looked at now and
// then, because AWS counts it until it is done.
async function follow(job: Job, region: string, groups: string[], query: InsightsQuery, start: number, end: number, limit: number) {
  const cloud = await getCloud(region);
  const id = await cloud.insightsStart(groups, query, start, end, limit);
  const sentAt = (job.sentAt = Date.now());
  let pause = 250, failures = 0;
  for (;;) {
    const waited = Date.now() - sentAt;
    await sleep(waited > LIMITS.logQueryMs ? 5_000 : pause);
    pause = Math.min(1_000, pause * 1.5);
    try {
      const r = await cloud.insightsResults(id);
      failures = 0;
      job.stats = r.stats;
      if (isOver(r)) {
        if (r.status === "Complete") job.result = r;
        else job.error = new HttpError(502, `CloudWatch ended the query: ${r.status.toLowerCase()}`);
        return;
      }
    } catch (e) {
      if (++failures >= 5) throw e;
    }
    if (Date.now() - sentAt > LOST_MS) throw new HttpError(504, "CloudWatch never finished the query");
  }
}

// Never an answer that a search still collects: it would be asked again, and billed again, without an end.
function sweep(now: number) {
  let rows = 0;
  for (const [k, j] of [...I.jobs].reverse()) {
    if (!j.finishedAt) continue;
    rows += j.result?.rows.length ?? 0;
    if (j.result && now - j.usedAt < IN_USE_MS && now - j.finishedAt < LOST_MS) continue;
    if (now - j.finishedAt > (j.error === undefined ? KEEP_MS : KEEP_ERROR_MS) || rows > KEEP_ROWS) I.jobs.delete(k);
  }
}

export interface ReaderQuery {
  region: string;
  groups: string[];
  query: InsightsQuery;
  from: number;
  to: number;
  limit: number;
}

// The answer to a reader's query, or how far it is after `waitMs`: the caller asks again with the same query. `signal`
// ends the wait, not the query, which others may share.
export async function runQuery(q: ReaderQuery, waitMs: number, signal?: AbortSignal): Promise<{ result: InsightsResult } | { pending: LogPending }> {
  const now = Date.now();
  sweep(now);
  const key = [q.region, q.groups.join(","), q.from, q.to, q.limit, q.query.text].join("\n");
  let job = I.jobs.get(key);
  if (!job) {
    const mine: Job = (job = { askedAt: now, usedAt: now, waiting: 0, wantedUntil: 0, done: Promise.resolve() });
    I.jobs.set(key, mine);
    mine.done = outsideCallSignal(async () => {
      if (await turn(mine)) return follow(mine, q.region, q.groups, q.query, q.from, q.to, q.limit);
      if (I.jobs.get(key) === mine) I.jobs.delete(key);
    })
      .catch((e: unknown) => void (mine.error = e))
      .finally(() => {
        mine.finishedAt = Date.now();
      });
  }
  job.usedAt = now;
  let left: (() => void) | undefined;
  const gone = new Promise<void>((r) => signal?.addEventListener("abort", (left = () => r()), { once: true }));
  job.waiting++;
  await Promise.race([job.done, sleep(waitMs), gone]);
  job.waiting--;
  if (left) signal?.removeEventListener("abort", left);
  if (job.error !== undefined) throw refused(job.error);
  if (job.result) return { result: job.result };
  if (job.sentAt === undefined) {
    if (!signal?.aborted) job.wantedUntil = Date.now() + LEFT_MS;
    return { pending: { elapsedMs: Date.now() - job.askedAt, queued: true } };
  }
  const elapsedMs = Date.now() - job.sentAt;
  if (elapsedMs > LIMITS.logQueryMs) {
    const waited = LIMITS.logQueryMs / 1000;
    throw new HttpError(504, `CloudWatch is still searching after ${waited} s. Choose a shorter range, fewer services or a simpler filter.`);
  }
  if (!signal?.aborted) job.wantedUntil = Date.now() + LEFT_MS;
  return { pending: { elapsedMs, ...(job.stats ? { scannedRecords: job.stats.recordsScanned, scannedBytes: job.stats.bytesScanned } : {}) } };
}

// AWS refuses a query it can't read, or a group it doesn't have: the request's fault, in AWS's words.
const refused = (e: unknown) =>
  /^(MalformedQuery|InvalidParameter|ResourceNotFound)/.test((e as { name?: string })?.name ?? "") ? new HttpError(400, errText(e)) : e;

// ---------- queries people write ----------

const running = (now: number) => [...I.raw].filter(([, q]) => !q.done && now - q.startedAt < LOST_MS);

let starts = 0;
const readRaw = async (id: string, q: RawQuery): Promise<InsightsResult> => {
  const r = await (await getCloud(q.region)).insightsResults(id.split("@")[0]);
  if (isOver(r)) q.done = true;
  return r;
};

// Outside the home region the id handed out is "<id>@<region>".
export async function startRaw(q: Omit<ReaderQuery, "query" | "limit"> & { text: string; limit?: number }, user: Pick<User, "id">): Promise<{ id: string }> {
  const now = Date.now();
  for (const [id, x] of I.raw) if (now - x.startedAt > RAW_KEEP_MS) I.raw.delete(id);
  const wait = I.perUser.retryIn(user.id, now);
  if (wait > 0) {
    const s = Math.ceil(wait / 1000);
    throw new HttpError(429, `${LIMITS.logRawQueriesPerUser} Insights queries in 5 minutes is the limit — try again in ${s} s`, wait);
  }
  if (running(now).length >= LIMITS.logRawQueriesMax) {
    await Promise.all(running(now).filter(([id]) => !id.startsWith("starting ")).map(([id, x]) => readRaw(id, x).catch(() => undefined)));
    if (running(now).length >= LIMITS.logRawQueriesMax)
      throw new HttpError(429, `${LIMITS.logRawQueriesMax} Insights queries are already running — try again in a moment`, 5_000);
  }
  // Holds a place while AWS answers, so requests sent together can't pass the limits together.
  const entry: RawQuery = { userId: user.id, region: q.region, startedAt: now };
  const place = `starting ${++starts}`;
  I.raw.set(place, entry);
  try {
    const cloud = await getCloud(q.region);
    const raw = await cloud.insightsStart(q.groups, { text: q.text }, q.from, q.to, q.limit);
    I.perUser.fail(user.id, now);
    const id = cloud.region === homeRegion() ? raw : `${raw}@${cloud.region}`;
    I.raw.set(id, entry);
    return { id };
  } catch (e) {
    throw refused(e);
  } finally {
    I.raw.delete(place);
  }
}

export async function rawResults(id: string, user: Pick<User, "id" | "role">): Promise<InsightsResult> {
  if (!/^[\w-]{1,100}(?:@[a-z0-9-]{1,30})?$/.test(id)) throw new HttpError(400, "bad query id");
  const q = I.raw.get(id);
  if (!q) throw new HttpError(404, "unknown query — it wasn't started here, or it expired");
  if (q.userId !== user.id && user.role !== "admin") throw new HttpError(403, "this query was started by someone else");
  if (!(await consoleRegions()).regions.includes(q.region)) throw new HttpError(400, "bad query id");
  const r = await readRaw(id, q);
  return { ...r, rows: inWrittenOrder(r.rows).map(({ "@ptr": _ptr, ...row }) => (void _ptr, row)) }; // a pointer means nothing to a reader
}
