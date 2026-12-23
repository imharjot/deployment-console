// One look per environment, whoever made it: a page's read, an agent's or the background sync's. What the header, the
// environment list, uptime and the alerts say all comes from it. console.ts imports "server-only", which resolves only
// under the react-server condition, so the scenario runs in a child process on the simulated account with faults.
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const setup = String.raw`
const at = (f) => new URL(f, ${JSON.stringify(new URL("./", import.meta.url).href)}).href;
const { mockCloud } = await import(at("mock.ts"));
const base = mockCloud();
const F = { services: {}, targets: {}, fail: {}, slow: 0, lag: 0, calls: {} };
const count = (k) => (F.calls[k] = (F.calls[k] ?? 0) + 1);
const failing = (k, f) => async (...a) => { count(k); if (F.fail[k]) throw Object.assign(new Error(F.fail[k]), { name: "AccessDeniedException" }); return f(...a); };
globalThis.__consoleCloud = Promise.resolve({
  ...base,
  services: failing("services", async (c) => { if (F.lag) await new Promise((r) => setTimeout(r, F.lag)); return (await base.services(c)).map((s) => ({ ...s, ...F.services[s.name] })); }),
  targetHealth: failing("targetHealth", async (a) => { const wait = F.hold; F.hold = undefined; await wait; return (await base.targetHealth(a)).map((h) => ({ ...h, ...F.targets[h.targetGroupArn] })); }),
  databases: failing("databases", base.databases),
  alarmsFiring: failing("alarmsFiring", async () => F.alarms ?? base.alarmsFiring()),
  imagesExist: failing("imagesExist", (repo, refs) => Promise.all(refs.map((r) => base.imageExists(repo, r)))),
  metrics: failing("metrics", async (...a) => { if (F.slow) await new Promise((r) => setTimeout(r, F.slow)); const d = await base.metrics(...a); if (F.broken) for (const s of a[0]) if (s.metric === "HTTPCode_Target_5XX_Count") d[s.id] = d[s.id.slice(1)].map(([t, v]) => [t, v / 2]); return d; }),
});
const C = await import(at("console.ts"));
const { getDb } = await import(at("db.ts"));
const { invalidate } = await import(at("cache.ts"));
const { envInfo, listEnvs } = await import(at("discovery.ts"));
const db = await getDb();
const out = {};
const told = [];
C.onTransition(({ env, r, previous, alert }) => told.push([env.id, r.key, previous, r.state, alert?.type ?? null]));
const take = () => told.splice(0).filter((t) => t[1] === "service:api");
// Every step is a minute later on a clock that is moved forward; cached reads are dropped, as they would have expired.
const clock = Date.now;
let ahead = 0;
Date.now = () => clock() + ahead;
const look = async (o = {}) => { ahead += o.after ?? 60_000; for (const p of ["svc:", "tgh:", "dbs:", "alarms:", "rates:", "spark:", "probe:"]) invalidate(p); return C.overview(o.env ?? "production", { light: !o.page }); };
const tile = (o, key) => [...o.services, ...o.infra].find((r) => r.key === key);
const issue = async (key) => { const i = (await C.currentIssues()).find((x) => x.key === key && x.env === "production"); return i ? [i.state, i.source, i.since !== undefined] : null; };

const api = (await base.services("acme-production")).find((s) => s.name === "api");
const gone = { running: 0, pending: 0, tasks: [] };
const rolling = () => ({ deployments: [{ ...api.deployments[0], id: "ecs-svc/9", rolloutState: "IN_PROGRESS", createdAt: Date.now() }] });
const settle = () => new Promise((r) => setTimeout(r, 50));
const done = () => { console.log(JSON.stringify(out)); process.exit(0); };
`;

const scenario = String.raw`

await look();
out.first = { told: take(), api: await issue("service:api") };
// A page finds the outage: the header and the alert follow it, no background sync involved.
F.services.api = gone;
const down = await look({ page: true });
out.down = { told: take(), api: await issue("service:api"), latest: tile(C.latestOverview("production"), "service:api").state, page: tile(down, "service:api").state, sampledAt: Date.now() - C.samplerStatus("production").sampledAt < 5_000, synced: C.samplerHealth().lastTickAt ?? null };
// Two reads that finish together.
await Promise.all([look({ after: 0, page: true }), look({ after: 0 })]);
out.overlap = { told: take() };
F.services.api = { ...gone, ...rolling() }; await look();
out.deploying = take();
F.services.api = {}; await look();
out.recovered = take();
// A read that began in an outage and finishes after a newer one saw it was over.
let release;
F.hold = new Promise((r) => (release = r));
F.services.api = gone;
const old = look();
await new Promise((r) => setTimeout(r, 20));
F.services.api = {}; await look();
release(); await old;
out.old = { told: take(), latest: tile(C.latestOverview("production"), "service:api").state };
// Stopped on purpose, then started: no outage in between.
F.services.api = { ...gone, desired: 0 }; await look();
F.services.api = gone; await look();
F.services.api = {}; await look();
out.start = take();
// One failed read of the services, then a second.
F.fail.services = "timeout"; const unread = await look();
out.unread1 = { told: take(), tiles: unread.services.map((s) => [s.key, s.state]), complete: unread.freshness.completeness };
F.fail = {}; await look(); out.back1 = take();
F.fail.targetHealth = "timeout"; await look(); out.tg1 = { told: take(), api: await issue("service:api") };
await look(); out.tg2 = take();
F.fail = {}; await look(); out.tgBack = take();
// The database list is denied after discovery: the tile stays, as unknown.
F.fail.databases = "User is not authorized to perform: rds:DescribeDBInstances";
const denied = await look();
out.denied = [tile(denied, "database:acme-production-pg").state, tile(denied, "database:acme-production-pg").reasons[0], denied.freshness.completeness];
// … and at discovery too: one tile says so.
invalidate("discovery:");
const never = await look();
out.never = [tile(never, "database:?")?.state, tile(never, "database:?")?.reasons[0], never.infra.some((r) => r.key === "database:acme-production-pg")];
F.fail = {}; invalidate("discovery:");
// The database's CPU alarm fires while it is up; the scaling alarm on api doesn't count.
const alarmed = await look();
out.alarm = { state: tile(alarmed, "database:acme-production-pg").state, signals: tile(alarmed, "database:acme-production-pg").signals?.map((s) => [s.source, s.text, s.since > 0]), issue: await issue("database:acme-production-pg"), api: await issue("service:api") };
// The alarms can't be read: nothing says they fire, and nothing says they are on something else.
F.fail.alarmsFiring = "User is not authorized to perform: cloudwatch:DescribeAlarms";
const blind = await look();
for (const e of await listEnvs()) if (e.id !== "production") await C.overview(e.id, { light: true }); // an alarm belongs nowhere only once every environment was looked at
out.blind = { issue: await issue("database:acme-production-pg"), nowhere: (await C.currentIssues()).filter((i) => !i.env).map((i) => i.name), complete: blind.freshness.completeness, notes: blind.freshness.notes };
F.fail = {}; await look();
// Ten minutes in which the services can't be read, looked at every minute: watched, but nobody knows how they were.
await new Promise((r) => setTimeout(r, 50));
const before = await C.stateHistory("production", "service:api", 24);
F.fail.services = "timeout";
for (let i = 0; i < 10; i++) await look();
F.fail = {}; await look();
await new Promise((r) => setTimeout(r, 50));
const after = await C.stateHistory("production", "service:api", 24);
out.unreadable = { covered: Math.round((after.coveredMs - before.coveredMs) / 60_000), told: take() };
// CloudWatch takes 4 s: the page doesn't.
F.slow = 4_000; for (const p of ["svc:", "rates:", "spark:"]) invalidate(p);
const t0 = performance.now();
const slow = await C.overview("production");
out.slow = { ms: Math.round(performance.now() - t0), known: slow.services.length > 0 && slow.services.every((s) => s.state !== "UNKNOWN"), trends: slow.services.some((s) => s.trends) };
F.slow = 0;
// All revisions, one question.
F.calls = {}; invalidate("img:");
const revs = await C.revisions("production", "api");
out.images = { revisions: revs.length, calls: F.calls.imagesExist };
out.diffs = [revs.filter((r) => !r.live && !r.diff).length, revs.find((r) => r.live).diff ?? null];
{ // One more revision of the same code, with a variable changed.
  const { taskDef } = await C.liveService(await envInfo("staging"), "worker");
  const [main] = await base.containerEnv(taskDef.arn);
  const environment = main.environment.map((e) => (e.name === "LOG_LEVEL" ? { ...e, value: "SENTINEL" } : e));
  const to = await base.registerWithEnv(taskDef.arn, [{ container: main.container, environment }]);
  invalidate("revs:");
  const added = (await C.revisions("staging", "worker")).find((r) => r.arn === to);
  out.variable = [added.diff, JSON.stringify(added).includes("SENTINEL")];
}
// A plain restart that stops the old task before it starts the new one, looked at every 2 s.
const restarted = async (drop) => {
  told.splice(0);
  await C.act("staging", "billing", { action: "restart", confirm: "yes", reason: "test" }, "dev@example.com");
  const states = [];
  for (let i = 0; i < 20; i++) {
    ahead += 2_000; for (const p of drop) invalidate(p);
    const s = (await C.overview("staging", { light: true })).services.find((r) => r.id === "billing").state;
    if (states.at(-1) !== s) states.push(s);
  }
  return { states, alerts: told.filter((t) => t[4]) };
};
out.restart = await restarted(["svc:", "tgh:"]);
// The same with the service list as the cache keeps it: older than the health check, it still shows the task that is gone.
F.lag = 20;
out.cachedRestart = await restarted([]);
F.lag = 0;
await new Promise((r) => setTimeout(r, 50));
out.rows = (await db.all("SELECT state, exact FROM state_changes WHERE env = 'production' AND rkey = 'service:api' ORDER BY at")).map((r) => [r.state, Number(r.exact)]);
const h = await C.stateHistory("production", "service:api", 24);
out.history = { changes: h.changes.length, covered: h.coveredMs > 0 };
done();
`;

// A health-check URL that fails: the background sync finds it, then someone opens the console because of the alert. A
// second process on the same database is the console after a restart.
const probed = String.raw`
const { createServer } = await import("node:http");
(await globalThis.__consoleCloud).probe = undefined; // asked for real: production tags no other health-check URL
let status = Number(process.env.TEST_STATUS);
const srv = createServer((q, r) => r.writeHead(status).end());
await new Promise((r) => srv.listen(Number(process.env.TEST_PORT ?? 0), "127.0.0.1", r));
F.services.api = { tags: { ...api.tags, "console:healthcheck": "http://127.0.0.1:" + srv.address().port + "/healthz" } };
const step = async (o) => { const v = await look(o); return [tile(v, "service:api").state, take().map((t) => t[4])]; };
if (status === 200) {
  out.port = srv.address().port;
  out.sync = [await step(), (status = 503, await step({ after: 300_000 }))];
  out.pages = [await step({ page: true, after: 120_000 }), await step({ page: true, after: 10_000 }), await step({ after: 300_000 }), await step({ page: true, after: 90_000 })];
} else {
  ahead = 20 * 60_000;
  out.pages = [await step({ page: true }), await step({ page: true, after: 10_000 })];
  status = 200;
  out.over = await step({ page: true });
}
await settle();
done();
`;

// What the alerts and the issues list say while things start, deploy, fail and flap.
const alerts = String.raw`
const alb = () => told.splice(0).filter((t) => t[0] === "production" && /api|alb/.test(t[1]) && t[4]);
const arn = api.targetGroupArns[0];
const targets = (healthy, unhealthy = 0, initial = 0) => (F.targets[arn] = { healthy, unhealthy, initial, draining: 0, targets: [] });
const states = (o) => [tile(o, "service:api").state, tile(o, "loadbalancer:alb").state];
await look();
// Stopped, then started: it runs, but its target registers for half a minute, as behind a real load balancer.
F.services.api = { ...gone, desired: 0 }; targets(0); await look(); take();
F.services.api = { ...gone, desired: 1 }; out.starting = [states(await look({ after: 10_000 }))];
F.services.api = { desired: 1, running: 1, pending: 0, tasks: [{ ...api.tasks[0], startedAt: Date.now() + 10_000 }] }; targets(0, 0, 1);
out.starting.push(states(await look({ after: 10_000 })), states(await look({ after: 20_000 })));
targets(1); out.starting.push(states(await look({ after: 10_000 })));
out.startAlerts = alb();
targets(0, 1); out.broken = [states(await look({ after: 10_000 })), alb().map((t) => [t[1], t[4]])];
targets(1); await look(); alb();
// A rolling deployment whose new target doesn't pass yet.
F.services.api = { running: 3, tasks: [...api.tasks, { ...api.tasks[0], id: "new", startedAt: Date.now() }], ...rolling() }; targets(2, 1);
out.rolling = [states(await look()), alb()];
F.services.api = {}; F.targets = {}; await look(); alb();
// A rolled-back deployment is an issue beside a service that is up; when that stops answering, it is told.
const events = (m, at = Date.now() - m * 60_000) => [
  { id: "f", at, message: "(service api) (deployment ecs-svc/8) deployment failed: tasks failed to start." },
  { id: "b", at, message: "(service api) rolling back to deployment " + api.deployments[0].id + "." },
  { id: "d", at: at + 60_000, message: "(service api) (deployment " + api.deployments[0].id + ") deployment completed." },
];
F.services.api = { events: events(30) };
const back = await look();
out.rolledBack = [states(back)[0], tile(back, "service:api").signals.map((s) => s.source), await issue("service:api"), alb()];
targets(0, 2); out.thenBroken = [states(await look())[0], alb().filter((t) => t[1] === "service:api").map((t) => t[4])];
F.services.api = {}; F.targets = {}; await look(); alb();

// ---- failing requests that can't be read
const failing5xx = async () => (await C.currentIssues()).filter((i) => i.env === "production" && i.source === "requests").map((i) => i.reasons[0]);
const read = (o) => [o.freshness.completeness, o.freshness.notes ?? []];
F.broken = true; await look(); out.requests = [await failing5xx()];
F.slow = 2_500; const late = await look({ page: true }); F.slow = 0; out.requests.push(await failing5xx()); out.late = read(late);
F.fail.metrics = "User is not authorized to perform: cloudwatch:GetMetricData"; const denied = await look({ after: 600_000 }); out.requests.push(await failing5xx()); out.unread = read(denied);
F.fail = {}; F.broken = false; out.answered = read(await look()); out.requests.push(await failing5xx());

// ---- an alarm on the database of an environment nobody has open
const other = (await listEnvs()).find((e) => e.region === "us-east-1" && e.id !== "production").id;
F.alarms = { metric: [], composite: [] }; await look(); await look({ env: other });
F.alarms = undefined; await look({ env: other, page: true });
out.alarm = (await C.currentIssues()).filter((i) => i.source === "alarm").map((i) => [i.env, i.key]);

// ---- what an integration is told while a service flaps
await import(at("notify.ts")).then((n) => n.startNotifications());
const later = globalThis.setTimeout; // the minute's end comes at once, on the clock that is moved forward
let fire;
globalThis.setTimeout = (f, ms, ...a) => (ms > 5_000 && ms <= 60_000 ? ((fire = () => { ahead += ms; fire = undefined; f(); }), { unref() {} }) : later(f, ms, ...a));
const sent = [];
globalThis.__consoleEvents.targets = { at: Infinity, list: Promise.resolve([{ id: "hook", enabled: true, capabilities: ["notify"], subscription: { types: ["service.down", "service.recovered"], envs: "all" }, cfg: {}, plugin: { notify: async (c, e) => void sent.push([e.type, e.state, e.reasons.at(-1)]) } }]) };
const flap = async (list) => { for (const s of list) { F.services.api = s ? {} : gone; await look({ after: 10_000 }); await settle(); } };
await look({ after: 120_000 });
await flap([0, 1, 0]); out.flapping = sent.splice(0);
fire?.(); await settle(); out.held = sent.splice(0);
await flap([1, 0, 1, 0, 1]); fire?.(); await settle(); out.quiet = sent.at(-1);
// Told that a rollout is being rolled back, then that the service is fine: with what became of the new version.
ahead += 120_000;
F.services.api = gone; await look(); sent.splice(0);
F.services.api = { events: events(3) }; await look(); await settle(); out.afterRollback = sent.splice(0);
globalThis.setTimeout = later;
// A crash loop: down, up for a moment as "degraded", down again, without ever recovering.
const { stoppedAt, ...task0 } = api.tasks[0];
const dead = () => [1, 2].map((i) => ({ ...task0, id: "d" + i, lastStatus: "STOPPED", desiredStatus: "STOPPED", stopCode: "EssentialContainerExited", stoppedReason: "Essential container in task exited", exitCode: 1, stoppedAt: Date.now() - i * 20_000 }));
F.services.api = {}; await look({ after: 1_000_000 }); await settle(); sent.splice(0);
const loop = [];
for (let i = 0; i < 6; i++) {
  F.services.api = i % 2 ? { desired: 1, running: 1, tasks: [task0, ...dead()] } : { desired: 1, running: 0, pending: 1, tasks: dead() };
  loop.push(tile(await look({ after: 70_000 }), "service:api").state); await settle();
}
F.services.api = {}; await look({ after: 1_000_000 }); await settle();
out.loop = [loop, sent.splice(0)];
// Degraded, which this integration doesn't get, then up.
F.services.api = { tasks: [{ ...task0, health: "UNHEALTHY" }] }; const sick = tile(await look(), "service:api").state; F.services.api = {}; await look({ after: 120_000 }); await settle();
out.unheard = [sick, sent.splice(0)];
// Several hosts, a new one listed first, and a service whose tasks crash.
const c = await globalThis.__consoleCloud;
const host = (id, min) => ({ id, name: id, state: "running", type: "m6i.large", launchedAt: Date.now() - min * 60_000, agentConnected: true, securityGroups: [], tags: {} });
c.hosts = async () => [host("i-new", 2), host("i-old", 40_000)]; invalidate("hosts:");
F.services.api = { desired: 1, running: 0, pending: 0, tasks: [] };
out.hosts = tile(await look({ env: "staging" }), "service:api").state;
// More revisions than are listed.
const all = await base.revisions(api.taskDef.family);
c.revisions = async () => all.map((r, i) => (i === all.length - 1 ? { ...r, older: true } : r)); invalidate("revs:");
F.services.api = {}; out.older = (await C.revisions("production", "api")).map((r) => r.older ?? false);
done();
`;

// A second region that stops answering, with a service there that is down.
const regions = String.raw`
const { getCloud } = await import(at("sources.ts"));
const { issuesStatus } = await import(at("../issues-status.ts"));
const eu = await getCloud("eu-west-1"); const X = { fail: process.env.TEST_FAIL === "1" };
const answer = (f) => async (...a) => { if (X.fail) throw Object.assign(new Error("connection timed out"), { name: "TimeoutError" }); return f(...a); };
globalThis.__consoleClouds.set("eu-west-1", Promise.resolve({ ...eu, clusters: answer(() => eu.clusters()), services: answer(async (c) => (await eu.services(c)).map((s) => (s.name === "api" ? { ...s, ...gone } : s))) }));
F.alarms = { metric: [], composite: [] }; F.services.billing = { events: [] };
const all = async () => { ahead += 60_000; for (const p of ["svc:", "alarms:", "rates:", "tgh:"]) invalidate(p); for (const e of await listEnvs()) await C.overview(e.id, { light: true }); };
const header = async () => {
  const issues = await C.currentIssues();
  const envs = (await listEnvs()).map((e) => ({ sampledAt: C.samplerStatus(e.id).sampledAt, unread: C.latestOverview(e.id)?.freshness?.notes }));
  return [issuesStatus({ issues, at: Date.now(), failed: false, envs }, Date.now()), envs.length, issues.filter((i) => /eu-west-1/.test(i.env + i.name)).map((i) => [i.env, i.state])];
};
await all(); out.before = await header();
X.fail = true; invalidate("discovery:"); await all(); out.refreshed = await header();
for (let i = 0; i < 7; i++) await all();
out.later = await header();
X.fail = false; await all(); out.back = await header();
done();
`;

const env = { ...process.env, CONSOLE_SOURCE: "mock", CONSOLE_SQLITE_PATH: ":memory:", DATABASE_URL: "", CONSOLE_REGIONS: "", CONSOLE_SELF: "", CONSOLE_SYNC_MINUTES: "", ECS_CONTAINER_METADATA_URI_V4: "", CONSOLE_CONFIG: "", NODE_NO_WARNINGS: "1" };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (body: string, more: Record<string, string> = {}): Record<string, any> =>
  JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--no-warnings", "--input-type=module", "-e", setup + body], { encoding: "utf8", env: { ...env, ...more }, timeout: 120_000 }).trim().split("\n").pop()!);
const o = run(scenario);

test("a page's read is the published one: the header, the environment list and the alert follow it without a background sync", () => {
  assert.deepEqual(o.first, { told: [], api: null }, "the first look alerts nobody");
  assert.deepEqual(o.down, { told: [["production", "service:api", "UP", "DOWN", "down"]], api: ["DOWN", "state", true], latest: "DOWN", page: "DOWN", sampledAt: true, synced: null });
});

test("overlapping reads don't repeat a change", () => assert.deepEqual(o.overlap.told, []));

test("a read that began earlier and finishes last is dropped: no outage out of the past", () => assert.deepEqual(o.old, { told: [], latest: "UP" }));

test("a fix that is a deployment still ends in a recovery", () => {
  assert.deepEqual(o.deploying, [["production", "service:api", "DOWN", "DEPLOYING", null]]);
  assert.deepEqual(o.recovered, [["production", "service:api", "DEPLOYING", "UP", "recovered"]]);
});

test("starting a stopped service is not an outage", () => {
  assert.deepEqual(o.start.map((t: unknown[]) => t.slice(2)), [["UP", "STOPPED", null], ["STOPPED", "DEPLOYING", null], ["DEPLOYING", "UP", null]]);
});

test("an ordinary restart is a deployment from its first moment to its last, and alerts nobody", () => {
  assert.deepEqual(o.restart, { states: ["DEPLOYING", "UP"], alerts: [] });
  assert.deepEqual(o.cachedRestart, { states: ["DEPLOYING", "UP"], alerts: [] }, "from a cached service list");
});

test("one failed read is shown at once and told to nobody; the second is a change", () => {
  assert.deepEqual(o.unread1, { told: [], tiles: [["service:?", "UNKNOWN"]], complete: "unknown" });
  assert.deepEqual(o.back1, []);
  assert.deepEqual(o.tg1, { told: [], api: ["UNKNOWN", "state", true] });
  assert.deepEqual(o.tg2.map((t: unknown[]) => t.slice(2)), [["UP", "UNKNOWN", null]]);
  assert.deepEqual(o.tgBack.map((t: unknown[]) => t.slice(2)), [["UNKNOWN", "UP", null]]);
});

test("a database list that can't be read is unknown, never up and never simply absent", () => {
  assert.equal(o.denied[0], "UNKNOWN");
  assert.match(o.denied[1], /couldn't be read: .*rds:DescribeDBInstances/);
  assert.equal(o.denied[2], "partial");
  assert.deepEqual([o.never[0], o.never[2]], ["UNKNOWN", false]);
  assert.match(o.never[1], /rds:DescribeDBInstances/);
});

test("a firing alarm is an issue of what it watches, which stays up; a scaling alarm is none", () => {
  assert.equal(o.alarm.state, "UP");
  assert.deepEqual(o.alarm.signals, [["alarm", "alarm acme-production-pg-cpu-high: CPUUtilization > 80", true]]);
  assert.deepEqual(o.alarm.issue, ["DEGRADED", "alarm", true]);
  assert.equal(o.alarm.api, null);
});

test("alarms that can't be read are said to be unread, not moved to nowhere", () => {
  assert.deepEqual([o.blind.issue, o.blind.nowhere, o.blind.complete], [["DEGRADED", "alarm", true], [], "partial"]);
  assert.match(o.blind.notes.join(), /alarms: .*cloudwatch:DescribeAlarms/);
});

test("time in which the services couldn't be read is no good uptime, and no change of state", () => {
  assert.ok(o.unreadable.covered <= 2, `${o.unreadable.covered} of 10 unreadable minutes counted as known`);
  assert.deepEqual(o.unreadable.told, []);
});

test("a slow CloudWatch holds up the charts, not the health", () => {
  assert.ok(o.slow.ms < 2_500, `${o.slow.ms} ms with CloudWatch taking 4 s, once for the charts and once for the rates`);
  assert.deepEqual([o.slow.known, o.slow.trends], [true, false]);
});

test("every revision's image is checked with one question per repository", () => {
  assert.ok(o.images.revisions > 3);
  assert.deepEqual(o.diffs, [0, null], "every revision says what differs from the live one");
  assert.deepEqual(o.variable, [{ image: false, otherImages: [], added: [], removed: [], changed: ["LOG_LEVEL"] }, false], "a changed variable by name, without its value");
  assert.equal(o.images.calls, 1);
});

test("changes are kept with whether the console saw them happen, and read back as history", () => {
  assert.deepEqual(o.rows[0], ["UP", 0], "a first look");
  assert.deepEqual(o.rows[1], ["DOWN", 1]);
  assert.ok(o.history.changes >= 4 && o.history.covered);
});

test("a health check that fails keeps failing until it passes, also when a page asks once, minutes later, or after a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "console-published-"));
  try {
    const db = { CONSOLE_SQLITE_PATH: join(dir, "c.db") };
    const first = run(probed, { ...db, TEST_STATUS: "200" });
    assert.deepEqual(first.sync, [["UP", []], ["DEGRADED", ["degraded"]]]);
    assert.deepEqual(first.pages, Array(4).fill(["DEGRADED", []]), "no 'recovered', and no second 'degraded'");
    const again = run(probed, { ...db, TEST_STATUS: "503", TEST_PORT: String(first.port) });
    assert.deepEqual(again.pages, Array(2).fill(["DEGRADED", []]));
    assert.deepEqual(again.over, ["UP", ["recovered"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const a = run(alerts);

test("a stopped service that starts is deploying until it answers, and so is its load balancer: nobody is alerted", () => {
  assert.deepEqual(a.starting, [["DEPLOYING", "DEPLOYING"], ["DEPLOYING", "DEPLOYING"], ["DEPLOYING", "DEPLOYING"], ["UP", "UP"]]);
  assert.deepEqual(a.startAlerts, []);
  assert.deepEqual(a.broken, [["DEGRADED", "DEGRADED"], [["service:api", "degraded"], ["loadbalancer:alb", "degraded"]]], "the start is over once it answered");
});

test("a rolling deployment whose new target doesn't pass yet alerts nobody", () => {
  assert.deepEqual(a.rolling, [["DEPLOYING", "DEPLOYING"], []]);
});

test("a rolled-back deployment is an issue beside a service that is up, and hides nothing that happens to it later", () => {
  assert.deepEqual(a.rolledBack, ["UP", ["rollout"], ["DEGRADED", "rollout", true], []], "with the moment it failed");
  assert.deepEqual(a.thenBroken, ["DEGRADED", ["degraded"]]);
});

test("failing requests stay an issue until CloudWatch answers otherwise, and what it didn't answer is said", () => {
  const [found, late, denied, over] = a.requests;
  assert.ok(found.length >= 3 && found.every((t: string) => /^50% of \d+ requests answered 5xx \(5 min\)$/.test(t)), found.join());
  assert.deepEqual(late, found);
  assert.deepEqual(a.late, ["complete", []], "the last answer is a minute old: as good as a cached one");
  assert.deepEqual(denied, found.map((t: string) => `${t}, read 11m ago`));
  assert.equal(a.unread[0], "partial");
  assert.match(a.unread[1].join(), /^failing requests: .*cloudwatch:GetMetricData/);
  assert.deepEqual([over, a.answered], [[], ["complete", []]]);
});

test("an alarm on the database of an environment nobody has open is that database's, not nobody's", () => {
  assert.deepEqual(a.alarm, [["production", "database:acme-production-pg"]]);
});

test("a flapping service: what comes back within the minute is sent at its end, and the last message matches the state", () => {
  const what = (list: string[][]) => list.map((x) => x.slice(0, 2).join(" "));
  assert.deepEqual(what(a.flapping), ["service.down DOWN", "service.recovered UP"]);
  assert.deepEqual(what(a.held), ["service.down DOWN"]);
  assert.deepEqual(what([a.quiet]), ["service.recovered UP"]);
});

test("a crash loop is one incident: down once, recovered once, however often a task runs for a moment", () => {
  assert.deepEqual(a.loop[0], ["DOWN", "DEGRADED", "DOWN", "DEGRADED", "DOWN", "DEGRADED"]);
  assert.deepEqual(a.loop[1].map((x: string[]) => x[0]), ["service.down", "service.recovered"]);
});

test("nobody hears of the end of a problem they weren't told of", () => assert.deepEqual(a.unheard, ["DEGRADED", []]));

test("a new host beside old ones is no reason for nothing to run, whatever order they are listed in", () => assert.equal(a.hosts, "DOWN"));

test("a cut list of revisions says so on its last one", () => {
  assert.ok(a.older.length > 1);
  assert.deepEqual(a.older, a.older.map((_: boolean, i: number) => i === a.older.length - 1));
});

test("a region that stops answering keeps its environments, as unread: never all clear", () => {
  const o = run(regions, { CONSOLE_REGIONS: "us-east-1,eu-west-1" });
  assert.deepEqual(o.before, ["issues", 3, [["production-eu-west-1", "DOWN"]]]);
  assert.deepEqual(o.refreshed, ["unread", 3, [["production-eu-west-1", "UNKNOWN"]]]);
  assert.deepEqual(o.later, o.refreshed, "minutes later too");
  assert.deepEqual(o.back, o.before);
  const never = run(regions, { CONSOLE_REGIONS: "us-east-1,eu-west-1", TEST_FAIL: "1" });
  assert.deepEqual(never.before, ["unread", 2, [["", "UNKNOWN"]]], "one that never answered is named");
});

test("a recovery that is a rollback says that the new version failed", () => {
  assert.deepEqual(a.afterRollback, [["service.recovered", "UP", "last rollout failed and was rolled back: tasks failed to start"]]);
});
