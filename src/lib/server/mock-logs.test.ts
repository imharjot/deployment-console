// The simulated account's logs answer like CloudWatch Logs did when measured, so a reader that only works against tidy
// pages fails here first. Everything goes through the Cloud interface, as the console's readers do.
import { test } from "node:test";
import assert from "node:assert/strict";
import { levelOf } from "../loglevel.ts";
import { ptrOffset } from "../logplan.ts";
import { lastMinutes } from "../metric-window.ts";
import { mockCloud } from "./mock.ts";
import type { InsightsQuery } from "./sources.ts";

const c = mockCloud("us-east-1");
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NOW = Date.now();
const API = "/ecs/acme-production/api", WORKER = "/ecs/acme-production/worker";

// Every FilterLogEvents page of a window.
async function filterAll(group: string, o: { start: number; end: number; limit?: number; pattern?: string; newestFirst?: boolean; prefix?: string }) {
  const pages: number[] = [];
  const events: Awaited<ReturnType<typeof c.filterLogs>>["events"] = [];
  let token: string | undefined;
  do {
    const p = await c.filterLogs(group, { limit: 500, ...o, token });
    pages.push(p.events.length);
    events.push(...p.events);
    token = p.next;
  } while (token);
  return { pages, events };
}
async function insights(groups: string[], query: InsightsQuery, start: number, end: number, limit?: number) {
  const id = await c.insightsStart(groups, query, start, end, limit);
  for (;;) {
    const r = await c.insightsResults(id);
    if (r.status !== "Running") return r;
    await new Promise((res) => setTimeout(res, 50));
  }
}
const production = async () => new Map((await c.services("acme-production")).map((s) => [s.name, s]));

test("the shapes that caught readers out: three running tasks and stopped ones, a second container, two containers called app", async () => {
  const svcs = await production();
  const worker = svcs.get("worker")!;
  assert.deepEqual([worker.desired, worker.running], [3, 3]);
  const by = (status: string) => worker.tasks.filter((t) => t.lastStatus === status).map((t) => t.id);
  assert.equal(new Set(by("RUNNING")).size, 3);
  assert.equal(new Set(by("STOPPED")).size, 3);
  const billing = svcs.get("billing")!.taskDef!;
  assert.deepEqual(billing.containers.map((x) => [x.name, x.logGroup]), [
    ["app", "/ecs/acme-production/billing"], ["pdf", "/ecs/acme-production/billing-pdf"],
  ]);
  assert.equal(billing.main, "app");
  assert.equal(svcs.get("deployment-console")!.taskDef!.main, "app");
  // Each running task writes, under the stream name ECS gives it.
  const { events } = await filterAll(WORKER, { start: NOW - 10 * MIN, end: NOW });
  const streams = new Set(events.map((e) => e.stream));
  for (const id of by("RUNNING")) assert.ok(streams.has(`ecs/worker/${id}`));
  const pdf = await filterAll("/ecs/acme-production/billing-pdf", { start: NOW - HOUR, end: NOW });
  assert.ok(pdf.events.length > 10 && pdf.events.every((e) => e.stream.startsWith("ecs/pdf/")));
});

test("FilterLogEvents: short and empty pages with more behind them, newest first is the exact reverse, no line twice or lost", async () => {
  const w = { start: NOW - 2 * HOUR, end: NOW - 10 * MIN };
  const fwd = await filterAll(WORKER, w), back = await filterAll(WORKER, { ...w, newestFirst: true });
  assert.ok(fwd.pages.slice(0, -1).some((n) => n === 0), `an empty page in the middle: ${fwd.pages}`);
  assert.ok(fwd.pages.slice(0, -2).some((n) => n > 0 && n < 500), `a short page in the middle: ${fwd.pages}`);
  assert.equal(new Set(fwd.events.map((e) => e.id)).size, fwd.events.length);
  assert.deepEqual([...back.events].reverse(), fwd.events);
  assert.ok(fwd.events.every((e, i, a) => !i || (a[i - 1].ts <= e.ts && a[i - 1].id < e.id)), "in time order, and ids grow with it");
  // The page size doesn't change what is there; the end is inclusive; an empty range is empty.
  assert.deepEqual((await filterAll(WORKER, { ...w, limit: 73 })).events, fwd.events);
  const some = fwd.events[100];
  assert.ok((await filterAll(WORKER, { start: some.ts - 1, end: some.ts })).events.some((e) => e.id === some.id));
  assert.deepEqual(await c.filterLogs(WORKER, { start: some.ts, end: some.ts, limit: 10 }), { events: [] });
  await assert.rejects(c.filterLogs(WORKER, { start: Date.UTC(2023, 11, 31), end: NOW, limit: 10, newestFirst: true }), /InvalidParameterException/);
});

test("lines arrive up to three seconds late: a reader that never looks back misses some, one that overlaps doesn't", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const strict = new Set<string>(), overlapping = new Set<string>();
  let since = NOW;
  for (let i = 0; i < 150; i++) {
    t.mock.timers.tick(2_000);
    const now = Date.now();
    for (const e of (await filterAll(WORKER, { start: since, end: now })).events) strict.add(e.id);
    for (const e of (await filterAll(WORKER, { start: now - 30_000, end: now })).events) overlapping.add(e.id);
    since = now;
  }
  t.mock.timers.tick(MIN);
  const all = (await filterAll(WORKER, { start: NOW, end: NOW + 290_000 })).events.map((e) => e.id);
  assert.ok(all.length > 30 && all.every((id) => overlapping.has(id)));
  assert.ok(all.some((id) => !strict.has(id)));
});

test("GetLogEvents: pages come short or empty, only a repeated token is the end, and walking either way finds every line of the stream", async () => {
  const stream = (await filterAll(API, { start: NOW - 5 * MIN, end: NOW })).events[0].stream;
  const task = (await production()).get("api")!.tasks.find((x) => stream.endsWith(x.id))!;
  const end = NOW - MIN;
  const truth = (await filterAll(API, { start: task.startedAt!, end: end - 1, prefix: stream })).events.map((e) => [e.ts, e.msg]);
  for (const dir of ["forward", "backward"] as const) {
    const sizes: number[] = [];
    let lines: (string | number)[][] = [];
    let token: string | undefined;
    for (;;) {
      const p = await c.logEvents(API, stream, token ? { token, limit: 20 } : { fromHead: dir === "forward", end, limit: 20 });
      sizes.push(p.events.length);
      const got = p.events.filter((e) => e.ts < end).map((e) => [e.ts, e.msg]);
      lines = dir === "forward" ? [...lines, ...got] : [...got, ...lines];
      if (p[dir] === token) break;
      token = p[dir];
    }
    assert.deepEqual(lines, truth, dir);
    assert.ok(sizes.slice(0, -1).includes(0) && sizes.slice(0, -2).some((n) => n > 0 && n < 20), `${dir}: ${sizes}`);
  }
  await assert.rejects(c.logEvents(API, "ecs/api/nope", { limit: 1 }), (e: Error) => e.name === "ResourceNotFoundException");
});

test("context finds the exact line among several of one millisecond, and goes on from both ends within the caller's budget", async () => {
  const { events } = await filterAll(WORKER, { start: NOW - DAY, end: NOW - HOUR });
  // The same words twice in the same millisecond on one stream: only the copy's number tells them apart.
  const nth = new Map<string, number>(); // lines of each stream so far
  const line = events.find((e, k) => {
    nth.set(e.stream, (nth.get(e.stream) ?? 0) + 1);
    return nth.get(e.stream)! > 50 && e.ts === events[k - 1].ts && e.msg === events[k - 1].msg && e.stream === events[k - 1].stream;
  })!;
  let reads = 0;
  const r = await c.logAround(WORKER, line.stream, line.ts, 30, (read) => (reads++, read()));
  assert.equal(r.before.length, 30);
  assert.equal(r.after.length, 31);
  assert.ok(reads >= 2);
  const at = r.after.filter((e) => e.ts === line.ts && e.msg === line.msg);
  assert.equal(at.length, 2);
  const mine = events.filter((e) => e.stream === line.stream);
  const k = mine.indexOf(line);
  assert.deepEqual([...r.before, ...r.after].map((e) => e.msg), mine.slice(k - 31, k + 30).map((e) => e.msg));
  const older = await c.logEvents(WORKER, line.stream, { token: r.backward, limit: 5 });
  assert.ok(older.events.every((e) => e.ts <= r.before[0].ts));
});

test("DescribeLogStreams is minutes behind and lists five streams at most", async () => {
  const s = await c.logStreams(WORKER);
  assert.equal(s.length, 5);
  const live = new Set((await production()).get("worker")!.tasks.filter((t) => t.lastStatus === "RUNNING").map((t) => `ecs/worker/${t.id}`));
  for (const x of s.filter((y) => live.has(y.name))) assert.ok(Date.now() - x.lastEventAt >= 7 * MIN, "a stream that is being written to looks idle");
});

test("Insights answers the console's question as data: the same lines, the true total, pointers that restore the order", async () => {
  const w = { start: NOW - 6 * HOUR, end: NOW - 10 * MIN };
  const groups = [WORKER, "/ecs/acme-production/billing"];
  const truth = (await Promise.all(groups.map((g) => filterAll(g, w)))).flatMap((r) => r.events).filter((e) => /error/i.test(e.msg));
  const match: NonNullable<InsightsQuery["simulate"]>["match"] = (l) => /error/i.test(l.msg) && l.ts >= w.start && l.ts <= w.end;
  const r = await insights(groups, { text: "(generated)", simulate: { match } }, w.start, w.end);
  assert.equal(r.stats?.recordsMatched, truth.length);
  assert.deepEqual(r.rows.map((x) => x["@message"]).sort(), truth.map((e) => e.msg).sort());
  assert.ok(r.rows.every((x, i, a) => !i || a[i - 1]["@timestamp"] >= x["@timestamp"]), "newest first");
  assert.deepEqual([...new Set(r.rows.map((x) => x["@log"]))].sort(), groups.map((g) => `123456789012:${g}`).sort());
  // A stack trace comes back shuffled; the pointers put it in order.
  const trace = r.rows
    .filter((x) => x["@log"].endsWith("/worker"))
    .sort((a, b) => a["@timestamp"].localeCompare(b["@timestamp"]) || Number(ptrOffset(a["@ptr"])! - ptrOffset(b["@ptr"])!));
  assert.deepEqual(trace.map((x) => x["@message"]), truth.filter((e) => e.stream.startsWith("ecs/worker/")).map((e) => e.msg));
  // Fewer rows than matches: the total still says how many there are.
  const few = await insights(groups, { text: "", simulate: { match } }, w.start, w.end, 3);
  assert.deepEqual([few.rows.length, few.stats?.recordsMatched], [3, truth.length]);
});

test("an Insights histogram adds up to the lines it counts, per raw level", async () => {
  const w = { start: NOW - 6 * HOUR, end: NOW - 10 * MIN };
  const match = (l: { ts: number }) => l.ts >= w.start && l.ts <= w.end;
  const r = await insights([API], { text: "", simulate: { match, binMs: HOUR } }, w.start, w.end);
  assert.equal(r.rows.reduce((a, x) => a + Number(x.n), 0), r.stats?.recordsMatched);
  assert.ok(r.rows.every((x) => /^\d{4}-\d\d-\d\d \d\d:00:00\.000$/.test(x.t)));
  assert.deepEqual([...new Set(r.rows.map((x) => x.lvraw).filter((v) => /^\d+$/.test(v ?? "")))].sort(), ["20", "30", "40", "50"]);
});

test("Insights text a person typed still works", async () => {
  const typed = "fields @timestamp, @message | filter @message like /slow query/ | limit 20";
  const lines = await insights([API], { text: typed }, NOW - 6 * HOUR, NOW, 20);
  assert.ok(lines.rows.length > 0 && lines.rows.every((x) => x["@message"].includes("slow query")));
  const bins = await insights([API], { text: "stats count(*) as n by bin(5m)" }, NOW - HOUR, NOW);
  assert.ok(bins.rows.length >= 12 && Object.keys(bins.rows[0])[0] === "bin(5m)");
  await assert.rejects(c.insightsStart([API], { text: "filter @message like /(/" }, NOW - HOUR, NOW, 10), /MalformedQueryException/);
});

test("a typed query's total and limit are honoured, and a command the simulation can't run is refused, not left out", async () => {
  const w = [NOW - 6 * HOUR, NOW - 10 * MIN] as const;
  const all = await insights([API], { text: "stats count(*) as n" }, ...w);
  assert.deepEqual(all.rows, [{ n: String(all.stats!.recordsMatched) }]);
  assert.equal((await insights([API], { text: "fields @timestamp, @message | limit 5" }, ...w)).rows.length, 5);
  assert.equal((await insights([API], { text: "fields @timestamp, @message | limit 5" }, ...w, 9)).rows.length, 9, "a limit beside the text goes first, as with CloudWatch");
  for (const text of ["fields @message | where level:>=error", "fields @message | dedup x", "level:error"])
    await assert.rejects(c.insightsStart([API], { text }, ...w, 10), /MalformedQueryException: unexpected symbol/, text);
});

test("the console's own filter in a typed query, counts by a field and chosen fields", async () => {
  const errors = await insights([API], { text: "# where level:>=error\nfilter @message like /(?iu)x*+/\n# end of where\n| stats count(*) as errors by bin(1h)" }, NOW - 6 * HOUR, NOW);
  const lines = await insights([API], { text: "fields @timestamp, @message\n# where level:>=error\n| parse @message /(?iu)x*+/\n# end of where\n| limit 10000" }, NOW - 6 * HOUR, NOW, 10_000);
  assert.ok(lines.rows.length > 0 && lines.rows.every((x) => levelOf(x["@message"]) >= 5));
  assert.equal(errors.rows.reduce((n, x) => n + Number(x.errors), 0), lines.rows.length);
  const paths = await insights([API], { text: "filter ispresent(req.url)\n| stats count(*) as hits by req.url\n| sort hits desc" }, NOW - HOUR, NOW);
  assert.ok(paths.rows.length > 3 && Number(paths.rows[0].hits) >= Number(paths.rows[1].hits) && paths.rows.every((x) => x["req.url"]));
  const slow = await insights([API], { text: "fields @timestamp, responseTime\n| filter ispresent(responseTime)\n| sort responseTime desc" }, NOW - HOUR, NOW);
  assert.ok(Number(slow.rows[0].responseTime) >= Number(slow.rows[1].responseTime) && !("@message" in slow.rows[0]));
});

test("a month of history, the same every time it is read; staging keeps a week", async () => {
  const at = NOW - 29 * DAY;
  const a = await filterAll(WORKER, { start: at, end: at + HOUR }), b = await filterAll(WORKER, { start: at, end: at + HOUR });
  assert.ok(a.events.length > 100);
  assert.deepEqual(a.events, b.events);
  assert.equal((await filterAll(WORKER, { start: NOW - 32 * DAY, end: NOW - 31 * DAY })).events.length, 0);
  assert.equal((await filterAll("/ecs/acme-staging/api", { start: NOW - 9 * DAY, end: NOW - 8 * DAY })).events.length, 0);
});

test("lines come in the shapes real loggers write", async () => {
  const w = { start: NOW - 3 * DAY, end: NOW };
  const has = async (group: string, what: string, re: RegExp) =>
    assert.ok((await filterAll(group, { ...w, limit: 10_000 })).events.some((e) => re.test(e.msg)), what);
  const esc = String.fromCharCode(27);
  await has(API, "pino: a numeric level", /^\{"level":50,/);
  await has(API, "an uncaught Node error, line by line", /^ {4}at CartService\.total/);
  await has(WORKER, "slog JSON: a string level and a string err", /"level":"ERROR".*"err":"/);
  await has(WORKER, "a Go panic", /^goroutine \d+ \[running\]:/);
  await has("/ecs/acme-production/billing", "zap JSON", /"level":"error".*"stacktrace":/);
  await has("/ecs/acme-production/billing-pdf", "a Python traceback", /^Traceback \(most recent call last\):$/);
  await has("/ecs/acme-staging/billing", "ANSI colours around the level", new RegExp(`${esc}\\[31mERROR${esc}\\[0m`));
  await has("/ecs/acme-staging/worker", "logfmt", /^time=\S+ level=ERROR msg=/);
});

test("Lambda functions have log groups of their own, one stream per instance", async () => {
  const { events } = await filterAll("/aws/lambda/acme-production-thumbnailer", { start: NOW - DAY, end: NOW });
  assert.ok(events.some((e) => e.msg.startsWith("REPORT RequestId:")));
  assert.ok(events.every((e) => /^\d{4}\/\d\d\/\d\d\/\[\$LATEST\][0-9a-f]{32}$/.test(e.stream)));
  assert.deepEqual((await filterAll("/aws/lambda/legacy-cron-cleanup", { start: NOW - DAY, end: NOW })).events, [], "a group nothing writes to");
  await assert.rejects(c.filterLogs("/aws/lambda/nope", { start: NOW - DAY, end: NOW, limit: 1 }), { name: "ResourceNotFoundException" });
});

test("a failed deployment leaves the list within minutes; the events keep the whole story", async (t) => {
  const billing = (await production()).get("billing")!;
  assert.deepEqual(billing.deployments.map((d) => d.rolloutState), ["COMPLETED"]);
  const primary = billing.deployments[0].id;
  assert.deepEqual(billing.events!.filter((e) => !/steady state/.test(e.message)).slice(0, 3).map((e) => e.message), [
    `(service billing) (deployment ${primary}) deployment completed.`, `(service billing) rolling back to deployment ${primary}.`,
    "(service billing) (deployment ecs-svc/failed-rollout) deployment failed: tasks failed to start.",
  ]);
  // The same for one that fails now: staging api's third revision has lost its image.
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const api = async () => (await c.services("acme-staging")).find((s) => s.name === "api")!;
  const bad = (await c.revisions((await api()).taskDef!.family)).find((r) => r.revision === 102)!;
  await c.updateService("acme-staging", "api", { taskDefinition: bad.arn });
  t.mock.timers.tick(30_000);
  assert.deepEqual((await api()).deployments.map((d) => d.rolloutState), ["FAILED", "COMPLETED"]);
  t.mock.timers.tick(4 * MIN);
  const after = await api();
  assert.deepEqual(after.deployments.map((d) => d.rolloutState), ["COMPLETED"]);
  assert.equal(after.events!.filter((e) => /deployment failed|rolling back/.test(e.message)).length, 2);
});

// ---------- lines and tasks while a service changes ----------

test("a restart: the live tail ends up with exactly the lines that are there, and the tasks listed are the ones that wrote them", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const worker = async () => (await c.services("acme-production")).find((s) => s.name === "worker")!;
  const ids = (s: Awaited<ReturnType<typeof worker>>, status: string) => s.tasks.filter((x) => x.lastStatus === status).map((x) => x.id).sort();
  const old = ids(await worker(), "RUNNING");
  const shown = new Map<string, string>();
  let running: string[] = [];
  for (let i = 0; i < 40; i++) {
    if (i === 5) await c.updateService("acme-production", "worker", { force: true });
    t.mock.timers.tick(2_000);
    if (i === 6) assert.deepEqual(ids(await worker(), "RUNNING"), old, "the old tasks serve until they are stopped");
    if (i === 13) running = ids(await worker(), "RUNNING"); // 18 s in: the new tasks run, the rollout isn't over
    const now = Date.now();
    for (const e of (await filterAll(WORKER, { start: now - 30_000, end: now })).events) shown.set(e.id, e.stream);
  }
  t.mock.timers.tick(10_000);
  const there = (await filterAll(WORKER, { start: NOW - 28_000, end: NOW + 80_000 })).events;
  const wrote = new Set(there.map((e) => e.id));
  assert.deepEqual([...shown.keys()].filter((id) => !wrote.has(id)), [], "no line changes its stream or goes away");
  const after = await worker();
  assert.deepEqual(ids(after, "RUNNING"), running);
  assert.equal(new Set([...old, ...running]).size, 6);
  assert.deepEqual(ids(after, "STOPPED"), old);
  const streams = new Set(there.map((e) => e.stream));
  for (const id of [...old, ...running]) assert.ok(streams.has(`ecs/worker/${id}`), `${id} wrote lines`);
});

test("scaling up and down, restarting, stopping and starting never change what was logged before", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW + HOUR });
  const API_STAGING = "/ecs/acme-staging/api";
  const from = NOW - 2 * HOUR;
  const api = async () => (await c.services("acme-staging")).find((s) => s.name === "api")!;
  let known: { until: number; ids: string[] } | undefined;
  const steps: Parameters<typeof c.updateService>[2][] = [{ desired: 4 }, { desired: 3 }, { desired: 4 }, { desired: 2 }, { force: true }, { desired: 0 }, { desired: 2 }, { desired: 1, force: true }];
  for (const step of steps) {
    await c.updateService("acme-staging", "api", step);
    t.mock.timers.tick(MIN);
    const s = await api();
    const running = s.tasks.filter((x) => x.lastStatus === "RUNNING").map((x) => x.id);
    assert.equal(new Set(running).size, step.desired ?? s.desired, JSON.stringify(step));
    assert.equal(s.running, running.length);
    const until = Date.now() - 10_000;
    const { events } = await filterAll(API_STAGING, { start: from, end: until, limit: 5000 });
    if (known) assert.deepEqual(events.filter((e) => e.ts <= known!.until).map((e) => e.id), known.ids, `after ${JSON.stringify(step)}`);
    known = { until, ids: events.map((e) => e.id) };
    // Every stream a line names can be opened.
    for (const stream of new Set(events.map((e) => e.stream))) await c.logEvents(API_STAGING, stream, { limit: 1 });
  }
});

// ---------- metrics ----------

const LB = { LoadBalancer: "app/acme-production/5f2c1a9d3e7b4c60" };
const elb = (id: string, metric: string, stat: "Sum" | "p99" = "Sum") => ({ id, namespace: "AWS/ApplicationELB", metric, dims: LB, stat });

test("metrics: load balancer errors exist only for buckets that had some, and add up the same at every bucket size", async () => {
  const hour = Math.floor(NOW / HOUR) * HOUR;
  const days = { start: hour - 3 * DAY, end: hour - HOUR, period: 300 };
  const specs = ["500", "502", "503", "504", "5XX", "4XX"].map((x) => elb(`e${x.toLowerCase()}`, `HTTPCode_ELB_${x}_Count`));
  const r = await c.metrics(specs, days);
  const sum = (p: [number, number][]) => p.reduce((a, [, v]) => a + v, 0);
  assert.deepEqual(r.e500, [], "never happened: no datapoint, not zeros");
  for (const k of ["e502", "e503", "e504"]) assert.ok(r[k].length > 0 && r[k].length < 450 && r[k].every(([, v]) => v > 0), k);
  assert.equal(sum(r.e5xx), sum(r.e502) + sum(r.e503) + sum(r.e504));
  assert.ok(r.e4xx.length > 800);
  // One hour as 60 minutes and as twelve 5-minute buckets.
  const from = Math.floor((NOW - 5 * HOUR) / HOUR) * HOUR;
  const total = async (period: number) => sum((await c.metrics([elb("r", "RequestCount")], { start: from, end: from + HOUR, period })).r);
  assert.ok(Math.abs((await total(60)) - (await total(300))) < 1e-6 && Math.abs((await total(60)) - (await total(3600))) < 1e-6);
});

test("metrics: an hourly average hides the CPU peak its maximum shows", async () => {
  const dims = { ClusterName: "acme-production", ServiceName: "api" };
  const cpu = (id: string, stat: "Average" | "Maximum") => ({ id, namespace: "AWS/ECS", metric: "CPUUtilization", dims, stat });
  const r = await c.metrics([cpu("avg", "Average"), cpu("max", "Maximum")], lastMinutes(7 * 1440));
  assert.equal(r.avg.length, r.max.length);
  assert.ok(Math.max(...r.avg.map((p) => p[1])) < 50 && Math.max(...r.max.map((p) => p[1])) > 85);
});

test("metrics: buckets sit on the window, and the minutes CloudWatch hasn't published are missing", async () => {
  const now = Date.now();
  const w = { start: Math.floor(now / MIN) * MIN - 10 * MIN, end: Math.floor(now / MIN) * MIN + MIN, period: 60 };
  const { r } = await c.metrics([elb("r", "RequestCount")], w);
  assert.equal(r[0][0], w.start);
  assert.ok(r.length >= 8 && r.length < 11);
});
