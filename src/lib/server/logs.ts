// Logs: what every log route and operation reads. Three readers, one page shape (LogPage):
// - live, and unfiltered history: FilterLogEvents, newest first, across every task of a service at once;
// - a time range with a filter, a level, or longer than a few hours: Logs Insights (log-insights.ts runs the queries),
//   with the newest moments read directly because Insights sees them late;
// - the lines around one line: GetLogEvents, or FilterLogEvents for the whole service.
// Services never hide each other: one that can't be read is named in `problems`. The rules are pure and live in
// ../logpaging.ts (pages and cursors), ../log-live.ts (following), ../log-targets.ts (what belongs to a service) and
// ../log-range.ts (queries).
import "server-only";
import { LIMITS } from "../config.ts";
import { commandsIn } from "../insights-text.ts";
import { findLine } from "../log-identity.ts";
import { AHEAD_MS, LiveFeed, OVERLAP_MS } from "../log-live.ts";
import {
  cursorKind, decodeLive, decodePage, decodeStream, encodeLive, encodePage, encodeStream, filterQuota, isThrottled, isTimeout, merge, OLDEST, scan,
  targetId, TokenBucket, type Dir, type Event, type LivePosition, type Merged, type PageCursor, type Part, type Position, type ReadEvents,
} from "../logpaging.ts";
import { binFor } from "../logplan.ts";
import { countLines, countRows, countsQuery, emptyBins, linesQuery, planOf, rowsToEvents, type LineFilter } from "../log-range.ts";
import { groupBy, groupTarget, hiddenPlaces, placeKey, scopedQuery, scopeTargets, sourceOf, targetOf, type Target } from "../log-targets.ts";
import { rangeProblem } from "../timerange.ts";
import type { User } from "../rbac.ts";
import type { EnvInfo, EnvName, LogContext, LogHistogram, LogLine, LogPage, LogPending, LogProblem, LogRetention, LogSource, LogWindow } from "../types.ts";
import { outsideCallSignal } from "./aws-limiter.ts";
import { cached, invalidate } from "./cache.ts";
import { onConnectionChange } from "./connection-state.ts";
import { catalog, inventory, type Catalog } from "./discovery.ts";
import { HttpError, accessDeniedOf, errText } from "./errors.ts";
import { runQuery, startRaw } from "./log-insights.ts";
import { getCloud, type FilterLogsPage, type FilterLogsQuery, type SimLine } from "./sources.ts";

// ---------- what to read ----------

export interface LogScope {
  targets: Target[];
  problems: LogProblem[]; // containers whose output isn't in CloudWatch
}

// Where the hidden services of every environment write. One whose services can't be read keeps the places it last had: a failed
// read must not show what is hidden. Before its first read nobody knows them, and then what it decides about (`of`) can't be
// shown.
async function hiddenEverywhere(of: (env: EnvInfo) => boolean): Promise<HiddenPlaces> {
  for (const c of (await inventory()).catalogs.values()) {
    if (!c.unread.services) S.hidden.set(c.env.id, hiddenPlaces([...c.meta.values()], c.env.region));
    else if (!S.hidden.has(c.env.id) && of(c.env)) throw unreadServices(c);
  }
  return [...S.hidden.values()].flat();
}
const unreadServices = (c: Catalog) => new HttpError(503, `The services of ${c.env.label} couldn't be read: ${c.unread.services}`);

const DAY = 86_400_000;
const REREAD_MS = 5_000;
const rereads = new Map<string, Promise<Catalog>>(); // by region

// An environment's catalog, when its services are known. Without that, no service would look like a service that doesn't exist.
// Discovery keeps what it read for a minute, also when ECS didn't answer: one slow call must not stop every log for that
// long, so an unread list is read again after a few seconds, once for everyone who asks.
export async function loggedCatalog(env: EnvName): Promise<Catalog> {
  let cat = await catalog(env);
  if (cat.unread.services && Date.now() - cat.at >= REREAD_MS) {
    const { region } = cat.env;
    if (!rereads.has(region)) {
      invalidate(`discovery:inventory@${region}`);
      rereads.set(region, catalog(env).finally(() => rereads.delete(region)));
    }
    await rereads.get(region);
    cat = await catalog(env);
  }
  if (cat.unread.services) throw unreadServices(cat);
  return cat;
}

// "a,b", "a/container" or "all" of an environment. Nothing outside discovery ever reaches CloudWatch.
export async function servicesScope(env: EnvName, v: string | null | undefined): Promise<LogScope> {
  if (!v) throw new HttpError(400, "services required");
  const cat = await loggedCatalog(env);
  return scopeTargets([...cat.meta.values()], v, cat.env.region, await hiddenEverywhere((e) => e.id === env)); // after it: it may have read the list again
}

// One log group by its key in the inventory (a Lambda function's, a build's): only what the inventory lists can be read.
export async function groupScope(key: string): Promise<LogScope> {
  const { findResource } = await import("./inventory.ts"); // every provider hangs off it: loaded when a group is asked for
  const r = (await findResource(key))?.resource;
  if (r?.kind !== "log-group") throw new HttpError(404, "no such log group in the inventory");
  const infrequent = r.props.some((p) => p.label === "Class" && /infrequent/i.test(String(p.value)));
  return { targets: [groupTarget({ name: r.name, region: r.region, infrequent }, await hiddenEverywhere((e) => e.region === r.region))], problems: [] };
}

// ---------- reading ----------

type HiddenPlaces = ReturnType<typeof hiddenPlaces>;
interface Shared {
  filter: Map<string, TokenBucket>; // FilterLogEvents, per region
  events: Map<string, TokenBucket>; // GetLogEvents, per region
  feeds: Map<string, Followed>;
  infrequent: Set<string>; // groupKey() of the groups that refused a direct read for their class
  hidden: Map<EnvName, HiddenPlaces>; // when the environment's services were last read
  newest: Map<string, { read: Promise<Merged>; lines: number }>; // see newest()
}
// On globalThis: every route is a bundle of its own, and they share the account's quotas and the live feeds.
const g = globalThis as { __consoleLogReads?: Shared };
const S = (g.__consoleLogReads ??= { filter: new Map(), events: new Map(), feeds: new Map(), infrequent: new Set(), hidden: new Map(), newest: new Map() });
// Missing on an object an older version of this module made.
S.infrequent ??= new Set();
S.hidden ??= new Map();
S.newest ??= new Map();
// Another account can have groups of the same names.
onConnectionChange("log-feeds", () => [S.feeds, S.infrequent, S.hidden, S.newest].forEach((x) => x.clear()));

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const busy = () => Object.assign(new Error("log reads are busy"), { name: "ThrottlingException" });

// Runs a read when the account's quota has room; refuses when that is later than `deadline`.
async function inTurn<T>(kind: "filter" | "events", region: string, deadline: number, read: () => Promise<T>): Promise<T> {
  let bucket = S[kind].get(region);
  if (!bucket) {
    const rate = kind === "filter" ? filterQuota(region) * LIMITS.logQuotaShare : LIMITS.logEventsTps;
    S[kind].set(region, (bucket = new TokenBucket(rate, 2 * rate)));
  }
  const wait = bucket.take(Date.now(), Math.max(0, deadline - Date.now()));
  if (wait === null) throw busy();
  if (wait) await sleep(wait);
  return read();
}

// Only Logs Insights reads an Infrequent Access group. The inventory says so for a group opened on its own; ECS doesn't for a
// service's, so there the first refusal does, and it is remembered.
const groupKey = (t: Target) => `${t.region}|${t.group}`;
const isInfrequent = (t: Target) => !!t.infrequent || S.infrequent.has(groupKey(t));
const refusesClass = (e: unknown) => {
  const { name = "", message = "" } = (e ?? {}) as { name?: string; message?: string };
  return name === "InvalidOperationException" || (name === "InvalidParameterException" && /infrequent|log (group )?class/i.test(message));
};

// Every FilterLogEvents call: live, history and the newest minutes of a range.
async function filterLogs(t: Target, o: Omit<FilterLogsQuery, "prefix">): Promise<FilterLogsPage> {
  try {
    return await (await getCloud(t.region)).filterLogs(t.group, { ...o, prefix: t.prefix });
  } catch (e) {
    if (refusesClass(e)) S.infrequent.add(groupKey(t));
    throw e;
  }
}

const filterEvents = (t: Target, w: LogWindow, dir: Dir, deadline: number, pattern?: string) => async (o: { token?: string; limit: number }) =>
  inTurn("filter", t.region, deadline, () =>
    filterLogs(t, {
      start: w.from, end: w.to, newestFirst: dir === "back", token: o.token, limit: o.limit, pattern,
      timeoutMs: Math.max(1_000, Math.min(deadline - Date.now(), LIMITS.logPageBudgetMs / 2)), // a call that hangs is asked again
    }));

const labelOf = (t: Target) => ({ service: t.service, ...(t.container ? { container: t.container } : {}) });
const explain = (e: unknown, t: Target): string => {
  const name = (e as { name?: string })?.name;
  if (name === "ResourceNotFoundException") return `log group ${t.group} doesn't exist (yet)`;
  if (isInfrequent(t) && !(e instanceof HttpError)) return "this Infrequent Access log group can only be read over a time range";
  if (accessDeniedOf(e)) return `${errText(e)} (log group ${t.group})`;
  if (isThrottled(e)) return "CloudWatch is throttling log reads; its newest lines are late";
  return isTimeout(e) ? "CloudWatch isn't answering; its newest lines are late" : errText(e);
};

export const clampLimit = (n: number | undefined, fallback = 2_000) => Math.min(Math.max(1, Math.floor(n || fallback)), LIMITS.logPageMax);

type Place = { target: Target; pos: Position };

// Newest first, a place is read over its last hours, and what is older only once those are read to their end. A read that
// starts before what the group keeps leaves out lines some ten minutes old for minutes at a time (measured: 1 of 3 reads from
// 2024 on, none of those from 1 h to 29 days back), and history has no other start. A token only goes on in the stretch it
// came from, so it carries that: "<from>/<to>/<CloudWatch's token>".
const RECENT_MS = 6 * 60 * 60_000;
function stretchOf(token = ""): (LogWindow & { token?: string }) | undefined {
  const m = /^(\d+)\/(\d+)\/(.*)$/s.exec(token);
  return m ? { from: Number(m[1]), to: Number(m[2]), token: m[3] || undefined } : undefined;
}
function byStretch(w: LogWindow, read: (stretch: LogWindow) => ReadEvents): ReadEvents {
  const split = w.to - w.from > RECENT_MS + 1; // each part needs a width
  return async ({ token, limit }) => {
    const { token: next, ...stretch } = stretchOf(token) ?? { from: split ? w.to - RECENT_MS : w.from, to: w.to };
    const p = await read(stretch)({ token: next, limit });
    if (p.next) return { events: p.events, next: `${stretch.from}/${stretch.to}/${p.next}` };
    return stretch.from > w.from ? { events: p.events, next: `${w.from}/${stretch.from - 1}/` } : { events: p.events };
  };
}

// Several places read directly over one window. A place that can stop early does: once another one has stopped at some
// moment, nothing past that moment can be on this page.
async function readDirect(at: Place[], w: LogWindow, dir: Dir, limit: number, budgetMs: number, pattern?: string): Promise<Merged> {
  const deadline = Date.now() + budgetMs, latest = Math.max(deadline, Date.now() + LIMITS.logPageBudgetMs);
  // The busiest place decides how far back a page reaches, and which one that is isn't known: each may fill the page.
  const want = Math.min(limit, Math.max(200, Math.ceil((limit * 8) / at.length)));
  const s = dir === "back" ? 1 : -1;
  let edge = -Infinity;
  const parts = await Promise.all(at.map(async ({ target, pos }): Promise<Part> => {
    const window = dir === "back" ? { from: w.from, to: pos.at } : { from: pos.at, to: w.to };
    if (window.from > window.to) return { target, scan: { events: [], ended: true }, at: pos.at };
    // CloudWatch finds nothing in a window without width.
    if (window.from === window.to) window[dir === "back" ? "from" : "to"] -= s;
    const over = (stretch: LogWindow) => filterEvents(target, stretch, dir, latest, pattern);
    const read = dir === "back" ? byStretch(window, over) : over(window);
    const r = await scan(async (o) => {
      const p = await read(o);
      return window.from >= w.from && window.to <= w.to ? p : { ...p, events: p.events.filter((e) => e.ts >= w.from && e.ts <= w.to) };
    }, { want, deadline, latest, token: pos.token, enough: (ts) => s * ts <= edge });
    if (!r.ended && r.events.length) edge = Math.max(edge, s * r.events.at(-1)!.ts);
    return { target, scan: r, at: pos.at };
  }));
  return merge(parts, { dir, limit, explain });
}

// A page read newest first. Lines take a few seconds to reach CloudWatch, so the very end of a window that ends now is
// never covered yet. Nor is what a place that is still searching hasn't looked at: a slow answer must not read as no lines.
function pageOf(
  m: Merged, w: LogWindow, o: { insights?: boolean; matched?: number; unread?: string[]; problems?: LogProblem[]; to?: number },
): LogPage {
  const problems = [...(o.problems ?? []), ...m.problems];
  const isSearching = (t: Target) => m.searching.some((s) => s.service === t.service && s.container === t.container);
  const unseen = m.rest.filter((r) => isSearching(r.target)).map(({ pos }) => (stretchOf(pos.token)?.to ?? pos.at) + 1);
  const from = Math.max(m.edge === null ? w.from : m.edge + 1, ...unseen);
  const older = encodePage({ window: w, dir: "back", insights: o.insights, matched: o.matched, unread: o.unread, rest: m.rest });
  return {
    lines: m.lines, sources: m.sources, window: w,
    covered: { from, to: Math.max(from, Math.min(o.to ?? w.to, Date.now() - LIMITS.logSettleMs)) },
    complete: !older && !problems.length, older, cursor: null, problems, quiet: m.quiet,
    ...(m.searching.length ? { searching: m.searching } : {}), ...(o.matched === undefined ? {} : { matched: o.matched }),
  };
}

const startAt = (scope: LogScope, at: number): Place[] => scope.targets.map((target) => ({ target, pos: { at } }));

// Every place asked for failed: that is an error, which can be tried again, not an empty page.
function failIfAll(targets: Target[], m: Merged) {
  const failed = new Set(m.problems.map((p) => `${p.service}|${p.container ?? ""}`));
  if (m.lines.length || !targets.every((t) => failed.has(`${t.service}|${t.container ?? ""}`))) return;
  const said = [...new Set(m.problems.map((p) => p.message))];
  throw new HttpError(502, said.slice(0, 3).join("; "));
}

// The newest lines, back to the start of what CloudWatch keeps (`pattern`: a CloudWatch filter pattern, for the API).
export async function readHistory(scope: LogScope, o: { limit: number; window?: LogWindow; pattern?: string; budgetMs?: number }): Promise<LogPage> {
  const w = o.window ?? { from: OLDEST, to: Date.now() };
  const m = await readDirect(startAt(scope, w.to), w, "back", o.limit, o.budgetMs ?? LIMITS.logFirstBudgetMs, o.pattern);
  failIfAll(scope.targets, m);
  return pageOf(m, w, { problems: scope.problems });
}

// ---------- live ----------

interface Followed {
  feed: LiveFeed;
  usedAt: number;
  since: number; // when someone began to look, without a pause until now
  startedAt: number;
  every?: number; // between the last two complete reads, while someone looked
  failures: number;
  problem?: string;
  polling?: Promise<void>;
}

const FORGET_MS = 10 * 60_000;
const AWAY_MS = 5_000; // whoever follows asks every 2 s: after this long nobody did
const PAUSED_MS = 2 * 60_000; // not read for this long: start anew, and each viewer catches up from where it was
const RETRY_MS = 15_000; // after an error that won't pass by itself
let feeds = 0;

function followed(t: Target, now: number): Followed {
  const key = placeKey(t);
  let f = S.feeds.get(key);
  if (!f || (now - f.usedAt > PAUSED_MS && !f.polling)) {
    for (const [k, x] of S.feeds) if (now - x.usedAt > FORGET_MS && !x.polling) S.feeds.delete(k);
    const id = [process.pid, now, feeds++].map((n) => n.toString(36)).join("-"); // no other process or time gives the same
    f = { feed: new LiveFeed(id, now), usedAt: now, since: now, startedAt: 0, failures: 0 };
    S.feeds.set(key, f);
  }
  if (now - f.usedAt > AWAY_MS) {
    f.since = now;
    f.every = undefined;
  }
  f.usedAt = now;
  return f;
}

// One read for everyone who follows this place, started by whoever asks when the last one is old enough. Nobody asking
// means nothing is read. Each place has one read under way at most and takes its turn in the quota's queue, so many
// services slow each other down evenly.
function poll(t: Target, f: Followed, now: number): Promise<void> | undefined {
  if (f.polling) return f.polling;
  if (now - f.startedAt < (cantBeRead(f) ? RETRY_MS : LIMITS.logLiveEveryMs)) return undefined;
  f.startedAt = now;
  f.polling = outsideCallSignal(() => readFeed(t, f)).finally(() => (f.polling = undefined));
  return f.polling;
}

// Its problem won't pass by itself, and says why its lines are missing.
const cantBeRead = (f: Followed) => !!f.problem && f.failures === 0;

// The moment the pace is measured from. The time nobody looked is no delay.
const lastRead = (f: Followed) => Math.max(f.feed.read, f.since);

async function readFeed(t: Target, f: Followed) {
  const deadline = Date.now() + 60_000; // behind many services a turn can take a while
  let began = 0, token: string | undefined;
  try {
    for (;;) {
      const p = await inTurn("filter", t.region, deadline, async () => {
        const now = Date.now();
        began ||= now;
        const w = f.feed.window(began);
        return filterLogs(t, { start: w.from, end: w.to, token, limit: LIMITS.logPageMax });
      });
      token = p.next;
      if (!token) {
        f.every = cantBeRead(f) ? undefined : began - lastRead(f); // the time it couldn't be read is no pace
        f.feed.add(p.events, began, true);
        break;
      }
      f.feed.add(p.events, began, false);
    }
    f.failures = 0;
    f.problem = undefined;
  } catch (e) {
    const passing = isThrottled(e) || isTimeout(e);
    f.failures = passing ? f.failures + 1 : 0;
    if (!passing || f.failures >= 3) f.problem = explain(e, t);
  }
}

// Without a cursor: the newest lines of every service. With one: what came since, the same lines to every viewer.
export async function logTail(scope: LogScope, cursor: string | null, limit: number): Promise<LogPage> {
  const now = Date.now();
  const live = scope.targets.map((target) => ({ target, id: targetId(target), f: followed(target, now) }));
  const next = new Map<string, LivePosition>();
  if (!cursor) {
    for (const { target, f } of live) void poll(target, f, now);
    const page = await readHistory(scope, { limit });
    // Lines that arrive late, from here on: the next request reads the overlap, and the browser knows what it has.
    for (const { id } of live) next.set(id, { feed: "", seq: 0, read: now });
    return { ...page, cursor: encodeLive(next) };
  }

  const at = decodeLive(cursor);
  await Promise.race([Promise.all(live.map(({ target, f }) => poll(target, f, now))), sleep(1_500)]);
  const parts: { target: Target; events: Event[] }[] = [];
  const problems = [...scope.problems];
  const behind: { target: Target; from: number }[] = [];
  const share = Math.max(500, Math.floor(limit / live.length));
  let more = false, everyMs = 0;
  for (const { target, id, f } of live) {
    if (f.problem) problems.push({ ...labelOf(target), message: f.problem });
    if (!cantBeRead(f)) everyMs = Math.max(everyMs, f.every ?? 0, now - lastRead(f));
    const was = at.get(id) ?? { feed: "", seq: 0, read: now };
    if (was.feed === f.feed.id && f.feed.has(was.seq)) {
      const got = f.feed.after(was.seq, share);
      parts.push({ target, events: got.events });
      more ||= got.more;
      next.set(id, { feed: f.feed.id, seq: got.seq, read: f.feed.read });
      continue;
    }
    // Another process served the last request, or it is too long ago: take up by time, with an overlap. What the feed
    // doesn't reach back to is read for this viewer alone, as far as the feed reads, which includes all it has.
    const from = was.read - OVERLAP_MS;
    if (f.feed.from > from) behind.push({ target, from });
    else parts.push({ target, events: f.feed.since(from) });
    next.set(id, { feed: f.feed.id, seq: f.feed.last, read: f.feed.read });
  }
  let gap: LogWindow | undefined;
  if (behind.length) {
    const from = Math.max(OLDEST, Math.min(...behind.map((b) => b.from)));
    const to = now + AHEAD_MS;
    const m = await readDirect(behind.map(({ target }) => ({ target, pos: { at: to } })), { from, to }, "back", limit, LIMITS.logFirstBudgetMs);
    problems.push(...m.problems);
    parts.push(...partsOf(m, behind.map((b) => b.target)));
    // A place that failed or found nothing yet may have lines up to now.
    if (m.problems.length || m.searching.length) gap = { from, to: now };
    else if (m.edge !== null) gap = { from, to: Math.min(m.edge, now) };
  }
  const w = { from: now, to: now };
  return {
    ...together(parts), window: w, covered: w, complete: false, older: null, cursor: encodeLive(next), problems, quiet: [],
    ...(more ? { more } : {}), ...(gap ? { gap } : {}), ...(everyMs > 5_000 ? { everyMs } : {}),
  };
}

// A merged page taken apart by place again, and places put together in time order.
const partsOf = (m: Pick<LogPage, "lines" | "sources">, targets: Target[]) =>
  [...groupBy(m.lines, ([, i]) => targetOf(targets, m.sources[i].group, m.sources[i].stream)!)]
    .map(([target, lines]) => ({ target, events: lines.map(([ts, i, msg]): Event => ({ id: "", ts, msg, stream: m.sources[i].stream })) }));

function together(parts: { target: Target; events: Event[] }[]): Pick<LogPage, "lines" | "sources"> {
  const sources: LogSource[] = [];
  const index = new Map<string, number>();
  const lines: LogLine[] = [];
  for (const { target, events } of parts) {
    for (const e of events) {
      const k = `${placeKey(target)}|${e.stream}`;
      let i = index.get(k);
      if (i === undefined) index.set(k, (i = sources.push(sourceOf(target, e.stream)) - 1));
      lines.push([e.ts, i, e.msg]);
    }
  }
  lines.sort((a, b) => a[0] - b[0]);
  return { lines, sources };
}

// ---------- a time range ----------

export interface RangeAsk {
  window: LogWindow;
  filter?: LineFilter;
  limit: number;
  waitMs?: number; // how long to wait for a query before answering "still working on it"
  signal?: AbortSignal;
}

function checked(w: LogWindow): LogWindow {
  const problem = rangeProblem(w.from, w.to);
  if (problem) throw new HttpError(400, problem);
  return { from: Math.floor(w.from), to: Math.min(Math.floor(w.to), Date.now()) };
}

// The places whose log group deletes lines from before a moment in the range (its retention). Without it, an hour that was
// deleted reads like one in which nothing was written. A group whose retention can't be read isn't mentioned.
async function keptOf(targets: Target[], from: number): Promise<LogRetention[]> {
  const now = Date.now();
  if (now - from < DAY) return []; // the shortest retention
  const all = await Promise.all(targets.map(async (t) => {
    const read = async () => (await getCloud(t.region)).logGroup(t.group);
    const days = await cached(`logs:retention|${groupKey(t)}`, 10 * 60_000, read).then((r) => r.value.retentionDays, () => undefined);
    return days && now - days * DAY > from ? [{ ...labelOf(t), days, from: now - days * DAY }] : [];
  }));
  return all.flat();
}

// A time range's lines, newest first page. Filtered or long ones are queries, and so is what can't be read directly: before
// 2024, or an Infrequent Access group. `pending` says to ask again.
export async function readRange(scope: LogScope, ask: RangeAsk): Promise<LogPage> {
  const w = checked(ask.window);
  const [page, kept] = await Promise.all([rangePage(scope, ask, w), keptOf(scope.targets, w.from)]);
  return kept.length ? { ...page, kept } : page;
}

async function rangePage(scope: LogScope, ask: RangeAsk, w: LogWindow): Promise<LogPage> {
  const direct = () => !scope.targets.some(isInfrequent);
  if (!ask.filter && w.to - w.from <= LIMITS.logDirectMaxMs && w.from >= OLDEST && direct()) {
    const page = await readHistory(scope, { limit: ask.limit, window: w, budgetMs: LIMITS.logPageBudgetMs }).catch((e: unknown) => {
      if (direct()) throw e;
    });
    if (page && direct()) return page;
  }
  return queryPage(scope, { ...ask, window: w }, w.to);
}

// Where a cursor goes on, among the places this request may read.
function placesOf(scope: LogScope, c: PageCursor): Place[] {
  const at = scope.targets.flatMap((target) => {
    const pos = c.at.get(targetId(target));
    return pos ? [{ target, pos }] : [];
  });
  if (!at.length) throw new HttpError(400, "this cursor belongs to other services");
  return at;
}

// The next page of a page's `older`, from the same reader.
export async function readOlder(scope: LogScope, cursor: string | null, ask: Omit<RangeAsk, "window">): Promise<LogPage> {
  const c = decodePage(cursor);
  const at = placesOf(scope, c);
  if (c.dir !== "back") throw new HttpError(400, "bad cursor");
  const to = Math.max(...at.map((x) => x.pos.at)), targets = at.map((x) => x.target);
  if (c.insights) return queryPage({ ...scope, targets }, { ...ask, window: checked(c.window) }, to, c);
  if (ask.filter) throw new HttpError(400, "these older lines are unfiltered; use a time range to filter them");
  const w = { from: Math.max(OLDEST, c.window.from), to: c.window.to };
  const m = await readDirect(at, w, "back", ask.limit, LIMITS.logPageBudgetMs);
  failIfAll(targets, m);
  return pageOf(m, w, { problems: scope.problems, to });
}

const lineTest = (f: LineFilter | undefined, t: Target) => (e: Event) => !f || f.test(e.msg, e.stream, t.service);

interface Newest {
  from: number;
  events: Map<Target, Event[]>;
  problems: LogProblem[]; // the places that couldn't be read
  unread: string[]; // the same by targetId, for the cursor
}
const UNREAD = "the newest two minutes, which couldn't be read"; // after "worker is missing:"

// The newest moments of a window that ends about now, read directly. undefined: not needed. "late": left to the query,
// because CloudWatch is too busy or one of the groups can't be read directly. Kept as long as a query may run, so that asking
// again asks for the same query; an answer with a place missing isn't kept, so that asking again can find it. Each can hold
// logPageMax lines, so the oldest ones go when all together hold more than a few searches need.
const NEWEST_MS = 90_000, NEWEST_LINES = 60_000;
// A function of its own: a timer made inside newest() would hold on to the lines after they were let go.
const forgetLater = (key: string) => void setTimeout(() => S.newest.delete(key), NEWEST_MS).unref();
async function newest(targets: Target[], w: LogWindow): Promise<Newest | "late" | undefined> {
  if (w.to < Date.now() - LIMITS.logInsightsLagMs - LIMITS.logQueryMs) return undefined;
  if (targets.some(isInfrequent)) return "late";
  const from = Math.max(w.from, w.to - LIMITS.logInsightsLagMs);
  const key = `logs:newest|${from}|${w.to}|${targets.map(placeKey).join(",")}`;
  if (!S.newest.has(key)) {
    const at = startAt({ targets, problems: [] }, w.to);
    const mine = { lines: 0, read: outsideCallSignal(() => readDirect(at, { from, to: w.to }, "back", LIMITS.logPageMax, LIMITS.logFirstBudgetMs)) };
    S.newest.set(key, mine);
    const forget = () => void (S.newest.get(key) === mine && S.newest.delete(key));
    mine.read.then((r) => {
      if (r.searching.length || r.problems.length) return forget();
      mine.lines = r.lines.length;
      let held = 0;
      for (const [k, x] of [...S.newest].reverse()) if ((held += x.lines) > NEWEST_LINES) S.newest.delete(k);
      forgetLater(key);
    }, forget);
  }
  const m: Merged = await S.newest.get(key)!.read;
  if (m.searching.length || targets.some(isInfrequent)) return "late";
  const missing = m.rest.filter((r) => m.problems.some((p) => p.service === r.target.service && p.container === r.target.container));
  return {
    from: m.edge === null ? from : m.edge + 1, events: new Map(partsOf(m, targets).map((p) => [p.target, p.events])),
    problems: m.problems.map((p) => ({ ...p, message: `${UNREAD}: ${p.message}` })), unread: missing.map((r) => targetId(r.target)),
  };
}
const LATE_NOTE = "Logs Insights sees new lines late: the newest two minutes may be incomplete.";

// One problem per place, the first one said.
const distinct = (list: LogProblem[]) => [...new Map([...list].reverse().map((p) => [`${p.service}|${p.container ?? ""}`, p])).values()].reverse();

// One query can read 50 log groups of one region.
const batches = (targets: Target[]): Target[][] =>
  [...groupBy(targets, (t) => t.region).values()].flatMap((list) => {
    const groups = [...groupBy(list, (t) => t.group).values()];
    return Array.from({ length: Math.ceil(groups.length / 50) }, (_, i) => groups.slice(i * 50, i * 50 + 50).flat());
  });

// CloudWatch refuses a query that ends before a group was made, or before what it still keeps: there are no lines then.
const isBeforeGroup = (e: unknown) => /before the log groups? creation time or exceeds/i.test((e as { message?: string })?.message ?? "");

type Answer = { targets: Target[]; rows: Record<string, string>[]; matched: number; scanned: number };

// Asks CloudWatch about every place. A query fails as a whole, at no cost, when one of its groups is missing or refused. Then
// each half is asked on its own, and so on until only the one at fault is left out: a few queries, not one per service.
async function query(
  targets: Target[], w: LogWindow, o: Omit<RangeAsk, "window"> & { binMs?: number }, text: (t: Target[]) => string,
): Promise<{ answers: Answer[]; problems: LogProblem[]; pending?: LogPending }> {
  const answers: Answer[] = [], problems: LogProblem[] = [];
  let pending: LogPending | undefined, first: unknown;
  const run = async (list: Target[]): Promise<void> => {
    const match = (l: SimLine) => {
      const t = l.ts >= w.from && l.ts <= w.to ? targetOf(list, l.group, l.stream) : undefined;
      return !!t && (!o.filter || o.filter.test(l.msg, l.stream, t.service));
    };
    try {
      const r = await runQuery({
        region: list[0].region, groups: [...new Set(list.map((t) => t.group))], from: w.from, to: w.to, limit: o.limit,
        query: { text: text(list), simulate: { match, binMs: o.binMs } },
      }, o.waitMs ?? 8_000, o.signal);
      if ("result" in r) {
        const { rows, stats } = r.result;
        answers.push({ targets: list, rows, matched: stats?.recordsMatched ?? 0, scanned: stats?.bytesScanned ?? 0 });
      } else {
        const sum = (a?: number, b?: number) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
        const queued = r.pending.queued && (pending?.queued ?? !pending);
        pending = {
          elapsedMs: Math.max(pending?.elapsedMs ?? 0, r.pending.elapsedMs), ...(queued ? { queued } : {}),
          scannedRecords: sum(pending?.scannedRecords, r.pending.scannedRecords), scannedBytes: sum(pending?.scannedBytes, r.pending.scannedBytes),
        };
      }
    } catch (e) {
      const groups = [...groupBy(list, (t) => t.group).values()];
      if (groups.length === 1 && isBeforeGroup(e)) return void answers.push({ targets: list, rows: [], matched: 0, scanned: 0 });
      const fault = accessDeniedOf(e) || (e instanceof HttpError && e.status === 400);
      if (!fault || targets.length === 1) throw e;
      first ??= e;
      const half = Math.ceil(groups.length / 2);
      if (groups.length > 1) await Promise.all([groups.slice(0, half), groups.slice(half)].map((x) => run(x.flat())));
      else problems.push(...list.map((t) => ({ ...labelOf(t), message: explain(e, t) })));
    }
  };
  await Promise.all(batches(targets).map(run));
  if (!answers.length && !pending && problems.length) throw first;
  return { answers, problems, ...(pending ? { pending } : {}) };
}

// `before`: the cursor of the page before this one.
async function queryPage(scope: LogScope, ask: RangeAsk, to: number, before?: PageCursor): Promise<LogPage> {
  const { window: w, filter } = ask;
  const plan = planOf(scope.targets, filter); // refuses what can't be said, before anything is read
  const fresh = await newest(scope.targets, w);
  const head = fresh && fresh !== "late" ? fresh : undefined;
  const until = Math.min(to, head ? head.from - 1 : to);
  const limit = Math.max(ask.limit, 1_000); // enough to get past a burst within one millisecond
  const q = until < w.from ? { answers: [], problems: [] } : await query(scope.targets, { from: w.from, to: until }, { ...ask, limit },
    (list) => linesQuery(list, planOf(list, filter), { from: w.from, to: until }, limit));
  const note = [plan.note, fresh === "late" ? LATE_NOTE : undefined].filter(Boolean).join(" ");
  const extras = { ...(note ? { note } : {}), scannedBytes: q.answers.reduce((a, x) => a + x.scanned, 0) };
  // The first page says why the newest minutes of a place are missing; they still are on every page after it.
  const unread = before ? (before.unread ?? []) : (head?.unread ?? []);
  const still = scope.targets.filter((t) => unread.includes(targetId(t))).map((t) => ({ ...labelOf(t), message: UNREAD }));
  const skipped = before ? still : (head?.problems ?? []);
  const problems = distinct([...scope.problems, ...q.problems, ...skipped]);
  if (q.pending) {
    return {
      lines: [], sources: [], window: w, covered: { from: to, to }, complete: false, older: null, cursor: null,
      problems, quiet: [], ...extras, pending: q.pending,
    };
  }
  const found = new Map<Target, Event[]>(scope.targets.map((t) => [t, []]));
  let stop: number | undefined;
  const oldest = (events: Iterable<Event[]>) => Math.min(...[...events].flatMap((l) => l.slice(-1).map((e) => e.ts)));
  for (const a of q.answers) {
    const rows = rowsToEvents(a.targets, a.rows);
    if (a.rows.length >= limit) stop = Math.max(stop ?? -Infinity, oldest(rows.values()));
    for (const [t, list] of rows) found.get(t)!.push(...list);
  }
  let direct = 0;
  for (const [t, list] of head?.events ?? []) {
    const mine = list.filter(lineTest(filter, t));
    direct += mine.length;
    found.get(t)!.unshift(...mine.filter((e) => e.ts <= to).reverse());
  }
  const m = merge([...found].map(([target, events]) => ({ target, at: to, scan: { events, ended: true } })), { dir: "back", limit: ask.limit, stop });
  m.rest = m.edge === null ? [] : startAt(scope, m.edge);
  const matched = before?.matched ?? q.answers.reduce((a, x) => a + x.matched, direct);
  return { ...pageOf(m, w, { insights: true, matched, unread, problems, to }), ...extras };
}

// How many lines match over a range, by time and level.
export async function readHistogram(scope: LogScope, ask: Omit<RangeAsk, "limit">): Promise<LogHistogram> {
  const w = checked(ask.window);
  const { filter } = ask;
  const plan = planOf(scope.targets, filter);
  const bin = binFor(w.to - w.from);
  const fresh = await newest(scope.targets, w);
  const head = fresh && fresh !== "late" ? fresh : undefined;
  const part = { from: w.from, to: head ? head.from - 1 : w.to };
  const text = (list: Target[]) => countsQuery(list, planOf(list, filter), part, bin.text);
  const asked = { ...ask, limit: LIMITS.logPageMax, binMs: bin.ms };
  const q = part.to < part.from ? { answers: [], problems: [] } : await query(scope.targets, part, asked, text);
  const bins = emptyBins(w, bin.ms);
  if (!q.pending) {
    for (const a of q.answers) countRows(bins, a.rows);
    for (const [t, list] of head?.events ?? []) countLines(bins, bin.ms, list.filter(lineTest(filter, t)));
  }
  const note = [plan.note, fresh === "late" ? LATE_NOTE : undefined].filter(Boolean).join(" ");
  return {
    window: w, binMs: bin.ms, bins: [...bins], matched: [...bins.values()].flat().reduce((a, b) => a + b, 0),
    problems: distinct([...scope.problems, ...q.problems, ...(head?.problems ?? [])]),
    ...(note ? { note } : {}), ...(q.pending ? { pending: q.pending } : {}), scannedBytes: q.answers.reduce((a, x) => a + x.scanned, 0),
  };
}

// A query someone wrote, over the same places; its rows come from rawResults() in log-insights.ts. Without a limit, neither
// asked for nor in the text, the first 1,000 rows.
export async function startQuery(scope: LogScope, text: string, window: LogWindow, limit: number | undefined, user: Pick<User, "id">): Promise<{ id: string }> {
  if (!text.trim() || text.length > 10_000) throw new HttpError(400, "query required (≤ 10,000 chars)");
  const w = checked(window);
  const lists = batches(scope.targets);
  if (lists.length > 1) throw new HttpError(400, "a query can read up to 50 log groups of one region; choose fewer services");
  const [list] = lists;
  // CloudWatch takes a limit beside the text over the one in it, also when that is smaller: sent only where the text has none, or
  // one above what is allowed here.
  const last = commandsIn(text).filter((c) => c.word === "limit").at(-1);
  const own = last && Number(text.slice(last.start + "limit".length, last.end).replace(/#.*/g, ""));
  const most = clampLimit(limit, own === undefined ? 1_000 : LIMITS.logPageMax);
  return startRaw({ region: list[0].region, groups: [...new Set(list.map((t) => t.group))], text: scopedQuery(list, text, w), ...w, limit: own !== undefined && own <= most ? undefined : most }, user);
}

// ---------- around one line ----------

export interface ContextAsk {
  stream: string;
  group?: string; // its log group: services can share a container name and a prefix. Without it every group that fits is asked
  ts: number;
  hash?: string; // lineHash() of its text, and which of several identical lines it is; without it, the first line of that time
  copy?: number;
  limit: number; // lines on each side
  whole: boolean; // the service's other tasks and containers too
}

export async function logContext(scope: LogScope, o: ContextAsk): Promise<LogContext> {
  if (!o.stream || o.stream.length > 512 || !Number.isFinite(o.ts) || o.ts < 0) throw new HttpError(400, "stream and ts required");
  const groups = [...groupBy(scope.targets.filter((t) => !o.group || t.group === o.group), groupKey).values()];
  const fitting = groups.flatMap((list) => targetOf(list, list[0].group, o.stream) ?? []);
  if (!fitting.length) throw new HttpError(400, "stream does not belong to this service");
  const now = Date.now();
  let page: Pick<LogPage, "lines" | "sources" | "problems">, older: string | null, newer: string | null;
  if (o.whole) {
    if (o.ts < OLDEST) throw new HttpError(400, "lines from before 2024 can only be shown with those of their own task");
    const before = { from: OLDEST, to: o.ts - 1 }, after = { from: o.ts, to: Math.max(now, o.ts + 1) };
    const [b, a] = await Promise.all([
      readDirect(startAt(scope, before.to), before, "back", o.limit, LIMITS.logPageBudgetMs),
      readDirect(startAt(scope, after.from), after, "forward", o.limit, LIMITS.logPageBudgetMs),
    ]);
    const joined = together([...partsOf(b, scope.targets), ...partsOf(a, scope.targets)]);
    page = { ...joined, problems: [...scope.problems, ...b.problems, ...a.problems] };
    older = encodePage({ window: before, dir: "back", rest: b.rest });
    newer = encodePage({ window: after, dir: "forward", rest: a.rest });
  } else {
    const deadline = now + LIMITS.logPageBudgetMs;
    const { target, r } = await firstOf(fitting, async (target) => {
      const cloud = await getCloud(target.region);
      return { target, r: await cloud.logAround(target.group, o.stream, o.ts, o.limit, (read) => inTurn("events", target.region, deadline, read)) };
    }).catch(gone);
    page = { lines: [...r.before, ...r.after].map((e): LogLine => [e.ts, 0, e.msg]), sources: [sourceOf(target, o.stream)], problems: [] };
    const at = { target: targetId(target), stream: o.stream };
    older = r.backward ? encodeStream({ ...at, dir: "back", token: r.backward }) : null;
    newer = r.forward ? encodeStream({ ...at, dir: "forward", token: r.forward }) : null;
  }
  const { lines, sources } = page;
  const streamOf = (i: number) => (!o.group || sources[i].group === o.group ? sources[i].stream : "");
  const anchor = o.hash
    ? findLine(lines, ([ts, i, msg]) => ({ ts, stream: streamOf(i), msg }), { ts: o.ts, stream: o.stream, hash: o.hash, copy: o.copy ?? 0 })
    : lines.findIndex(([ts, i]) => ts === o.ts && streamOf(i) === o.stream);
  return contextPage(page, { older, newer, anchor: anchor < 0 ? null : anchor });
}

const isMissing = (e: unknown) => (e as { name?: string })?.name === "ResourceNotFoundException";
// The answer of the first place that has the stream; when none has, the last one's error.
async function firstOf<T>(targets: Target[], read: (t: Target) => Promise<T>): Promise<T> {
  for (const [i, t] of targets.entries()) {
    try {
      return await read(t);
    } catch (e) {
      if (!isMissing(e) || i === targets.length - 1) throw e;
    }
  }
  throw new Error("no place to read");
}

const gone = (e: unknown): never => {
  if (isMissing(e)) throw new HttpError(404, "this log stream is gone: CloudWatch no longer keeps it");
  throw isThrottled(e) ? new HttpError(429, "log reads are busy — try again in a moment", 2_000) : e;
};

function contextPage(p: Pick<LogPage, "lines" | "sources" | "problems">, o: Pick<LogContext, "older" | "newer" | "anchor">): LogContext {
  const w = { from: p.lines[0]?.[0] ?? 0, to: p.lines.at(-1)?.[0] ?? 0 };
  return { ...p, window: w, covered: w, complete: !o.older && !o.newer && !p.problems.length, cursor: null, quiet: [], ...o };
}

const EMPTY_PAGES_MAX = 8; // in a row, before a further page is answered without lines

// Further from either end: `older` and `newer` of the page before.
export async function moreContext(scope: LogScope, cursor: string, limit: number): Promise<LogContext> {
  if (cursorKind(cursor) === "p") {
    const c = decodePage(cursor);
    const at = placesOf(scope, c);
    const m = await readDirect(at, c.window, c.dir, limit, LIMITS.logPageBudgetMs);
    failIfAll(at.map((x) => x.target), m);
    const next = encodePage({ window: c.window, dir: c.dir, rest: m.rest });
    return contextPage(m, { older: c.dir === "back" ? next : null, newer: c.dir === "forward" ? next : null, anchor: null });
  }
  const c = decodeStream(cursor);
  const target = scope.targets.find((t) => targetId(t) === c.target);
  if (!target || (target.prefix && !c.stream.startsWith(target.prefix))) throw new HttpError(400, "stream does not belong to this service");
  const cloud = await getCloud(target.region);
  const deadline = Date.now() + LIMITS.logPageBudgetMs;
  let token = c.token, ended = false;
  let events: { ts: number; msg: string }[] = [];
  for (let i = 0; i < EMPTY_PAGES_MAX && !events.length && !ended; i++) {
    const read = () => cloud.logEvents(target.group, c.stream, { token, fromHead: c.dir === "forward", limit });
    const p = await inTurn("events", target.region, deadline, read).catch(gone);
    const next = c.dir === "forward" ? p.forward : p.backward;
    ended = next === token; // the only sign of the end
    token = next;
    events = p.events;
  }
  const next = ended ? null : encodeStream({ ...c, token });
  const lines = events.map((e): LogLine => [e.ts, 0, e.msg]);
  const page = { lines, sources: [sourceOf(target, c.stream)], problems: [] };
  return contextPage(page, { older: c.dir === "back" ? next : null, newer: c.dir === "forward" ? next : null, anchor: null });
}
