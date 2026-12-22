// The log readers run for real against the simulated account, whose CloudWatch pages short, empty and late as the real one
// does. In a child process: server modules need the react-server condition. What a reader returns is compared with every
// line the account holds, read page by page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const prelude = `
// A clock of its own, for the simulated traffic follows the time of day: it starts on a weekday afternoon and can be
// moved. Timers stay real.
const clock = Date.now.bind(Date), began = clock(), real = () => Date.UTC(2026, 11, 15, 15) + clock() - began;
let shift = 0;
Date.now = () => real() + shift;
const src = (p) => new URL(p, ${JSON.stringify(new URL("../../", import.meta.url).href)}).href;
const L = await import(src("lib/server/logs.ts"));
const I = await import(src("lib/server/log-insights.ts"));
const { lineFilter } = await import(src("lib/log-range.ts"));
const { lineHash } = await import(src("lib/log-identity.ts"));
const { LIMITS } = await import(src("lib/config.ts"));
const { getCloud } = await import(src("lib/server/sources.ts"));
const cloud = await getCloud();
const MIN = 60_000, HOUR = 60 * MIN;
const NOW = Date.now();
shift = 5_000; // so that every line up to NOW has arrived
const calls = { filter: 0, insights: 0 };
const filterLogs = cloud.filterLogs.bind(cloud), insightsStart = cloud.insightsStart.bind(cloud);
let broken = {};
cloud.filterLogs = async (g, o) => { calls.filter++; if (broken[g]) throw Object.assign(new Error(broken[g][1]), { name: broken[g][0] }); return filterLogs(g, o); };
cloud.insightsStart = async (g, ...a) => { calls.insights++; for (const x of g) if (broken[x]) throw Object.assign(new Error(broken[x][1]), { name: broken[x][0] }); return insightsStart(g, ...a); };
const unhurried = () => globalThis.__consoleLogReads.filter.clear(); // a full quota for the next scenario
const key = (p) => p.lines.map(([ts, i, msg]) => ts + "|" + p.sources[i].stream + "|" + msg);
async function truth(groups, from, to, test = () => true) {
  const out = [];
  for (const g of groups) for (let token; ; ) {
    const p = await filterLogs(g, { start: from, end: to, limit: 10_000, token });
    out.push(...p.events.filter((e) => test(e.msg, e.stream)).map((e) => e.ts + "|" + e.stream + "|" + e.msg));
    if (!(token = p.next)) break;
  }
  return out.sort();
}
const done = async (ask) => { for (;;) { const p = await ask(); if (!p.pending) return p; } };
async function everything(scope, first, filter, limit) {
  const pages = [first];
  while (pages.at(-1).older) { unhurried(); pages.push(await done(() => L.readOlder(scope, pages.at(-1).older, { filter, limit }))); }
  return pages;
}
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const P = "/ecs/acme-production/";
const out = {};
`;
async function run(code: string) {
  const env = { ...process.env, CONSOLE_SOURCE: "mock", CONSOLE_SQLITE_PATH: ":memory:", AUTH_MODE: "dev" };
  const args = ["--conditions=react-server", "--no-warnings", "--input-type=module", "-e", `${prelude}\n${code}\nconsole.log(JSON.stringify(out)); process.exit(0);`];
  const { stdout } = await promisify(execFile)(process.execPath, args, { env, timeout: 180_000, maxBuffer: 1 << 26 });
  return JSON.parse(stdout.trim().split("\n").pop()!);
}

test("one window read directly and with Logs Insights, page by page: the same lines, and exactly those the account holds", async () => {
  const o = await run(`
    const scope = await L.servicesScope("production", "worker,billing");
    out.places = scope.targets.map((t) => [t.service, t.container, t.prefix]);
    const w = { from: NOW - 3 * HOUR, to: NOW };
    const want = await truth([P + "worker", P + "billing", P + "billing-pdf"], w.from, w.to);
    const direct = await everything(scope, await L.readRange(scope, { window: w, limit: 900 }), undefined, 900);
    out.queriesForDirect = calls.insights;
    LIMITS.logDirectMaxMs = 0;
    const asked = await everything(scope, await done(() => L.readRange(scope, { window: w, limit: 900 })), undefined, 900);
    out.want = want.length;
    out.pages = [direct.length, asked.length];
    out.direct = same(direct.flatMap(key).sort(), want);
    out.asked = same(asked.flatMap(key).sort(), want);
    out.matched = asked.map((p) => p.matched);
    out.newestFirst = [direct, asked].every((ps) => ps.every((p, i) => !i || !p.lines.length || p.lines.at(-1)[0] < ps[i - 1].lines[0][0]));
    out.tasks = new Set(direct.flatMap((p) => p.sources.filter((s) => s.service === "worker").map((s) => s.task))).size;
    out.last = [direct.at(-1).complete, asked.at(-1).complete];
  `);
  assert.deepEqual(o.places, [["worker", "worker", "ecs/worker/"], ["billing", "app", "ecs/app/"], ["billing", "pdf", "ecs/pdf/"]]);
  assert.equal(o.queriesForDirect, 0);
  assert.ok(o.want > 5_000 && o.pages.every((n: number) => n > 3), JSON.stringify(o));
  assert.ok(o.direct && o.asked && o.newestFirst);
  assert.ok(o.matched.every((n: number) => n === o.want), "the true count, on every page");
  assert.ok(o.tasks >= 3, "every task");
  assert.deepEqual(o.last, [true, true]);
});

test("a filtered range ending now: the lines, the count and the bars agree with the filter applied to every line", async () => {
  const o = await run(`
    const scope = await L.servicesScope("production", "api,worker");
    const w = { from: NOW - 5 * HOUR, to: NOW };
    out.r = {};
    for (const [q, level] of [["", "warn"], ["order", ""], ["service:worker level:>=error", ""]]) {
      const f = lineFilter(q, level);
      const svc = (s) => s.split("/")[1];
      const want = await truth([P + "api", P + "worker"], w.from, w.to, (m, s) => f.test(m, s, svc(s)));
      const ask = { window: w, filter: f, limit: 10_000 };
      const [page, bars] = await Promise.all([done(() => L.readRange(scope, ask)), done(() => L.readHistogram(scope, ask))]);
      out.r[q + level] = [want.length, same(key(page).sort(), want), page.matched, bars.matched, bars.bins.length, page.lines.filter((l) => l[0] > NOW - 2 * MIN).length, !!page.note];
    }
    const before = calls.insights;
    await Promise.all([1, 2, 3].map(() => done(() => L.readRange(scope, { window: w, filter: lineFilter("payment", ""), limit: 500 }))));
    out.shared = calls.insights - before;
    const gone = new AbortController();
    const t = real();
    setTimeout(() => gone.abort(), 100);
    out.left = (await L.readRange(scope, { window: w, filter: lineFilter("slow", ""), limit: 500, signal: gone.signal })).pending.elapsedMs >= 0 && real() - t < 800;
  `);
  for (const [name, [want, sameLines, matched, bars, bins]] of Object.entries(o.r as Record<string, number[]>)) {
    assert.ok(want > 5 && sameLines, name);
    assert.deepEqual([matched, bars], [want, want], name);
    assert.ok(bins >= 60 && bins <= 121);
  }
  assert.ok(o.r.warn[6] && !o.r.order[6], "a result chosen by level says what it leaves out");
  assert.ok(o.r.order[5] > 0, "the newest two minutes are in it");
  assert.equal(o.shared, 1, "three people asking the same share one query");
  assert.ok(o.left, "closing the request ends the wait at once");
});

test("live: two viewers over a rollout get every line of old and new tasks once, for the price of one", async () => {
  const o = await run(`
    const scope = await L.servicesScope("production", "worker");
    const viewers = [];
    for (let i = 0; i < 2; i++) { const first = await L.logTail(scope, null, 2000); viewers.push({ cursor: first.cursor, page: first, had: new Set(key(first)), twice: [] }); }
    const since = NOW - 20_000;
    const start = calls.filter;
    const old = new Set((await cloud.services("acme-production")).find((s) => s.name === "worker").tasks.filter((t) => t.lastStatus === "RUNNING").map((t) => t.id));
    for (let i = 0; i < 45; i++) {
      if (i === 5) await cloud.updateService("acme-production", "worker", { force: true });
      shift += 2_000;
      for (const v of viewers) {
        const p = await L.logTail(scope, v.cursor, 10_000);
        v.cursor = p.cursor;
        for (const k of key(p)) { if (i > 0 && v.had.has(k)) v.twice.push(k); v.had.add(k); }
      }
    }
    out.calls = (calls.filter - start) / 45;
    const until = Date.now() - 6_000;
    const held = await truth([P + "worker"], since, until), want = [...new Set(held)];
    const all = await truth([P + "worker"], since - HOUR, Date.now());
    const copies = new Set(all.filter((k, i) => k === all[i - 1])); // identical lines of one millisecond come together, so that they can be counted
    out.want = want.length;
    out.which = want.filter((k) => !viewers[0].had.has(k)).map((k) => [Number(k.split('|')[0]) - NOW, k]);
    out.missing = viewers.map((v) => want.filter((k) => !v.had.has(k)).length);
    out.twice = viewers.map((v) => v.twice.filter((k) => !copies.has(k)).length);
    out.newTasks = new Set(want.map((k) => k.split("|")[1].split("/")[2]).filter((t) => !old.has(t))).size;
    // Another process answers next, or the page was away: it goes on by time, and what doesn't fit is a gap.
    globalThis.__consoleLogReads.feeds.clear();
    shift += 10 * MIN;
    const away = Date.now();
    const back = await L.logTail(scope, viewers[0].cursor, 10_000);
    const missed = [...new Set(await truth([P + "worker"], until, away - 6_000))];
    out.caughtUp = [missed.length, missed.filter((k) => !key(back).includes(k) && !viewers[0].had.has(k)).length, back.gap ?? null];
    globalThis.__consoleLogReads.feeds.clear();
    shift += 60 * MIN;
    const short = await L.logTail(scope, back.cursor, 200);
    out.gap = [short.gap?.from <= away, short.gap?.to < short.lines[0][0], short.lines.length <= 200];
  `);
  assert.ok(o.want > 60, JSON.stringify(o));
  assert.deepEqual(o.missing, [0, 0], JSON.stringify(o.which));
  assert.deepEqual(o.twice, [0, 0]);
  assert.equal(o.newTasks, 3);
  assert.ok(o.calls <= 4.5, `${o.calls} calls per round for two viewers`); // the simulation pages every read in three or four
  assert.ok(o.caughtUp[0] > 100);
  assert.deepEqual(o.caughtUp.slice(1), [0, null]);
  assert.deepEqual(o.gap, [true, true, true]);
});

test("one service that can't be read is named; the others stay, live and over a range, and a request fails only when all do", async () => {
  const o = await run(`
    broken = { [P + "worker"]: ["AccessDeniedException", "User: arn:aws:sts::1:assumed-role/x/y is not authorized to perform: logs:FilterLogEvents on resource: arn:aws:logs:x"], [P + "billing-pdf"]: ["ResourceNotFoundException", "no"] };
    const scope = await L.servicesScope("production", "api,worker,billing");
    const w = { from: NOW - HOUR, to: NOW };
    const live = await L.logTail(scope, null, 500);
    const next = await L.logTail(scope, live.cursor, 500);
    const range = await done(() => L.readRange(scope, { window: w, filter: lineFilter("", "info"), limit: 500 }));
    for (const [k, p] of Object.entries({ live, next, range })) out[k] = [p.problems.map((x) => x.service + "/" + x.container), new Set(p.sources.map((s) => s.service)).has("api"), p.complete];
    out.text = live.problems.map((p) => p.message);
    const only = await L.servicesScope("production", "worker");
    out.alone = await L.logTail(only, null, 500).then(() => "ok", (e) => e.status);
  `);
  for (const k of ["live", "next", "range"]) {
    assert.deepEqual(o[k][0].sort(), ["billing/pdf", "worker/worker"], k);
    assert.equal(o[k][2], false);
  }
  assert.ok(o.live[1] && o.range[1]);
  assert.match(o.text.join(), /can't logs:FilterLogEvents/);
  assert.match(o.text.join(), /billing-pdf doesn't exist/);
  assert.equal(o.alone, 502);
});

test("two services whose containers are both called app keep their own lines", async () => {
  const o = await run(`
    const scope = await L.servicesScope("production", "billing,deployment-console");
    const p = await L.readHistory(scope, { limit: 2000 });
    out.ok = p.lines.every(([, i]) => p.sources[i].group === P + p.sources[i].service || p.sources[i].container === "pdf");
    out.services = [...new Set(p.sources.map((s) => s.service))].sort();
    out.containers = [...new Set(p.sources.map((s) => s.container))].sort();
    const quiet = await L.readHistory(await L.servicesScope("production", "api,deployment-console"), { limit: 60 });
    out.quiet = quiet.quiet.map((q) => [q.service, q.lastAt < quiet.covered.from]);
  `);
  assert.ok(o.ok);
  assert.deepEqual([o.services, o.containers], [["billing", "deployment-console"], ["app", "pdf"]]);
  for (const [s, earlier] of o.quiet) assert.ok(s === "deployment-console" && earlier);
});

test("a log group by its inventory key: a Lambda function's lines; nothing the inventory doesn't list", async () => {
  const o = await run(`
    const { getInventory } = await import(src("lib/server/inventory.ts"));
    const r = (await getInventory()).resources.find((x) => x.kind === "log-group" && x.name === "/aws/lambda/acme-production-thumbnailer");
    const scope = await L.groupScope(r.key);
    const w = { from: NOW - 20 * HOUR, to: NOW };
    const f = lineFilter("REPORT", "");
    const page = await done(() => L.readRange(scope, { window: w, filter: f, limit: 10_000 }));
    out.same = same(key(page).sort(), await truth([r.name], w.from, w.to, (m, s) => f.test(m, s, "")));
    out.n = page.lines.length;
    out.source = page.sources[0];
    out.live = (await L.logTail(scope, null, 100)).lines.length;
    const st = (k) => L.groupScope(k).then(() => "ok", (e) => e.status);
    out.refused = [await st(r.key + "x"), await st("/aws/lambda/acme-production-thumbnailer"), await st("ecs:service/acme-production/api")];
  `);
  assert.ok(o.same && o.n > 10 && o.live > 0, JSON.stringify(o));
  assert.deepEqual([o.source.service, o.source.task], ["/aws/lambda/acme-production-thumbnailer", undefined]);
  assert.deepEqual(o.refused, [404, 404, 404]);
});

test("context: the exact line among identical ones, further both ways without a gap, and the service's other tasks", async () => {
  const o = await run(`
    const scope = await L.servicesScope("production", "worker");
    const lines = [];
    for (let token; ; ) { const p = await filterLogs(P + "worker", { start: NOW - 24 * HOUR, end: NOW - HOUR, limit: 10_000, token }); lines.push(...p.events); if (!(token = p.next)) break; }
    const i = lines.findIndex((e, k) => k > 2000 && k < lines.length - 2000 && e.ts === lines[k - 1].ts && e.msg === lines[k - 1].msg && e.stream === lines[k - 1].stream);
    const x = lines[i], ask = { stream: x.stream, ts: x.ts, hash: lineHash(x.msg), limit: 40 };
    const mine = lines.filter((e) => e.stream === x.stream);
    for (const whole of [false, true]) {
      const list = whole ? lines : mine, at = list.indexOf(x);
      const c = await L.logContext(scope, { ...ask, copy: 1, whole });
      let all = c.lines, before = 0;
      const add = async (dir) => {
        let cur = c[dir];
        for (let n = 0; n < 4 && cur; n++) { unhurried(); const m = await L.moreContext(scope, cur, 40); all = dir === "older" ? [...m.lines, ...all] : [...all, ...m.lines]; if (dir === "older") before += m.lines.length; cur = m[dir]; }
      };
      await add("older"); await add("newer");
      const from = at - c.anchor - before;
      out[whole] = [c.lines[c.anchor][2] === x.msg, c.lines[c.anchor - 1][2] === x.msg, same(all.map((l) => l[0] + l[2]), list.slice(from, from + all.length).map((e) => e.ts + e.msg)), all.length > 150, c.sources.length];
      out["first" + whole] = c.anchor - (await L.logContext(scope, { ...ask, copy: 0, whole })).anchor;
    }
    out.missing = (await L.logContext(scope, { ...ask, hash: "nope", whole: false })).anchor;
    out.foreign = await L.logContext(scope, { ...ask, stream: "ecs/api/1", whole: false }).then(() => "ok", (e) => e.status);
  `);
  assert.deepEqual(o.false, [true, true, true, true, 1]);
  assert.deepEqual(o.true.slice(0, 4), [true, true, true, true]);
  assert.ok(o.true[4] >= 2, "several tasks");
  assert.deepEqual([o.firstfalse, o.firsttrue, o.missing, o.foreign], [1, 1, null, 400]);
});

test("queries people write: an id is theirs alone, abandoned ones free their place, and only started ones count", async () => {
  const o = await run(`
    const scope = await L.servicesScope("production", "api");
    const w = { from: NOW - HOUR, to: NOW };
    const alice = { id: "alice", role: "viewer" }, st = (p) => p.then(() => "ok", (e) => e.status);
    const start = (q, who, win = w) => L.startQuery(scope, q, win, 1000, { id: who });
    const { id } = await start("fields @message | limit 5", "alice");
    out.own = (await I.rawResults(id, alice)).status;
    out.others = [await st(I.rawResults(id, { id: "bob", role: "developer" })), await st(I.rawResults(id, { id: "root", role: "admin" })), await st(I.rawResults("mock-q-forged", alice)), await st(I.rawResults("../etc", alice))];
    const many = await Promise.all(Array.from({ length: 8 }, (_, i) => st(start("fields @message", "u" + i))));
    out.atOnce = many.filter((x) => x === "ok").length + 1;
    await new Promise((r) => setTimeout(r, 1500));
    out.afterwards = await st(start("fields @message", "carol")); // nobody read the results of the others
    const bad = [];
    for (let i = 0; i < 12; i++) bad.push(await st(start("filter @message like /(/", "dave")));
    out.bad = [...new Set(bad)];
    let n = 0;
    for (let r = "ok"; n < 20; n++) { r = await st(start("fields @message", "erin")); if (r !== "ok") { await new Promise((x) => setTimeout(x, 1200)); r = await st(start("fields @message", "erin")); if (r !== "ok") break; } }
    out.perPerson = n;
    out.month = await st(start("fields @message", "f1", { from: NOW - 30 * 24 * HOUR, to: NOW }));
    out.longer = await st(start("fields @message", "f1", { from: NOW - 40 * 24 * HOUR, to: NOW }));
  `);
  assert.equal(o.own, "Running");
  assert.deepEqual(o.others, [403, "ok", 404, 400]);
  assert.equal(o.atOnce, 5);
  assert.equal(o.afterwards, "ok");
  assert.deepEqual(o.bad, [400], "a refused query costs nothing");
  assert.equal(o.perPerson, 10);
  assert.deepEqual([o.month, o.longer], ["ok", 400]);
});

test("the logs operations return the newest matches with the true count and the time they cover, up to 30 days back", async () => {
  const o = await run(`
    const { ops } = await import(src("lib/server/ops/core.ts"));
    const call = (name, input) => ops.find((x) => x.name === name).run({ env: "production", ...input }, {});
    const iso = (t) => new Date(t).toISOString(), get = (m) => m.toLowerCase().includes("get");
    const w = { from: NOW - 26 * HOUR, to: NOW - 2 * HOUR };
    const want = (await truth([P + "api"], w.from, w.to, get)).map((k) => Number(k.split("|")[0])).sort((a, b) => a - b);
    const r = await call("logs.search", { services: ["api"], query: "GET", from: iso(w.from), to: iso(w.to), limit: 3 });
    out.newest = same(r.lines.map((l) => Date.parse(l.at)), want.slice(-3));
    out.count = r.matched === want.length;
    out.r = { ...r, lines: r.lines.length };
    out.spans = r.from <= r.lines[0].at && r.to >= r.lines[2].at;
    const errors = await call("logs.search", { query: "level:error", minutes: 43_200, limit: 5 });
    out.month = [errors.lines.length, errors.matched > 50, errors.truncated];
    const text = await call("logs.search", { services: ["api"], query: '"level":50', mode: "text", minutes: 1440 });
    out.text = text.returned > 0 && text.lines.every((l) => l.message.includes('"level":50'));
    const pattern = await call("logs.search", { services: ["worker"], query: "?ERROR ?WARN", mode: "pattern", minutes: 720, limit: 5 });
    out.pattern = [pattern.returned, pattern.lines.every((l) => /ERROR|WARN/.test(l.message)), pattern.matched ?? null];
    const recent = await call("logs.recent", { limit: 20 });
    out.recent = [recent.returned, Date.parse(recent.lines.at(-1).at) > NOW - 5 * MIN];
    const contains = await call("logs.recent", { services: ["api"], contains: "zzzz" });
    out.contains = [contains.returned, contains.matched, Date.parse(contains.to) - Date.parse(contains.from) > 23 * HOUR];
    out.bad = await call("logs.search", { query: "(a" }).then(() => "ok", (e) => e.status);
  `);
  assert.ok(o.newest && o.count && o.spans, JSON.stringify(o.r));
  assert.equal(o.r.truncated, true);
  assert.deepEqual(o.month, [5, true, true]);
  assert.ok(o.text);
  assert.deepEqual(o.pattern, [5, true, null]);
  assert.deepEqual(o.recent, [20, true]);
  assert.deepEqual(o.contains, [0, 0, true], "nothing found, and it says over how long");
  assert.equal(o.bad, 400);
});

test("services that couldn't be read are an error with its reason, never an environment without services", async () => {
  const o = await run(`
    const { catalog } = await import(src("lib/server/discovery.ts"));
    const services = cloud.services.bind(cloud);
    let down = true, reads = 0;
    cloud.services = async (c) => { if (c === "acme-production") reads++; if (down && c === "acme-production") throw Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" }); return services(c); };
    const say = (p) => p.then((x) => x.targets.length, (e) => [e.status, e.message]);
    out.down = [await say(L.servicesScope("production", "api")), await say(L.servicesScope("production", "all"))];
    out.other = await say(L.servicesScope("staging", "api"));
    out.empty = (await catalog("production")).meta.size;
    // Seconds later, not a minute: read again, once for all who ask.
    down = false; reads = 0; shift += 6_000;
    out.back = await Promise.all([1, 2, 3, 4].map(() => say(L.servicesScope("production", "api"))));
    out.reads = reads;
  `);
  for (const [status, message] of o.down) {
    assert.equal(status, 503);
    assert.match(message, /services of Production couldn't be read: .*Rate exceeded/);
  }
  assert.equal(o.other, 1, "the other environment is unaffected");
  assert.equal(o.empty, 0);
  assert.deepEqual([o.back, o.reads], [[1, 1, 1, 1], 1]);
});

test("a line is found in the group it came from, also when two services share a container name and a stream prefix", async () => {
  const o = await run(`
    const scope = await L.servicesScope("production", "billing,deployment-console");
    const page = await L.readHistory(scope, { limit: 3000 });
    out.r = [];
    for (const service of ["billing", "deployment-console"]) {
      const [ts, i, msg] = page.lines.find((l) => page.sources[l[1]].service === service && page.sources[l[1]].container === "app");
      const { stream, group } = page.sources[i];
      for (const named of [{ group }, {}]) for (const whole of [false, true]) {
        const c = await L.logContext(scope, { stream, ...named, ts, hash: lineHash(msg), limit: 5, whole });
        out.r.push(c.anchor !== null && c.lines[c.anchor][2] === msg && c.sources[c.lines[c.anchor][1]].group === group);
        if (!whole) out.r.push((await L.moreContext(scope, c.older, 5)).sources[0].group === group);
      }
    }
    const st = (o) => L.logContext(scope, { ts: NOW, limit: 5, whole: false, ...o }).then(() => "ok", (e) => e.status);
    out.refused = [await st({ stream: "ecs/app/gone" }), await st({ stream: "ecs/app/gone", group: P + "billing" }), await st({ stream: "ecs/app/x", group: P + "api" })];
  `);
  assert.deepEqual(o.r, Array(12).fill(true));
  assert.deepEqual(o.refused, [404, 404, 400], "gone only when no group has it; a group outside the scope is never asked");
});

test("a service whose read fails once is read by the next page; one that can't be read stays named to the last page", async () => {
  const o = await run(`
    const scope = await L.servicesScope("production", "api,worker");
    const w = { from: NOW - 2 * HOUR, to: NOW - MIN };
    const want = await truth([P + "api", P + "worker"], w.from, w.to);
    const down = ["ServiceUnavailableException", "The service is unavailable"], denied = ["AccessDeniedException", "not authorized to perform: logs:FilterLogEvents"];
    const pages = async (error, heal) => {
      unhurried();
      broken = { [P + "worker"]: error };
      const first = await L.readRange(scope, { window: w, limit: 2000 });
      if (heal) broken = {};
      return everything(scope, first, undefined, 2000);
    };
    const once = await pages(down, true);
    out.once = [same(once.flatMap(key).sort(), want), once.map((p) => p.problems.length), once.at(-1).complete];
    const never = await pages(denied, false);
    out.never = [never.length > 1, never.every((p) => p.problems[0]?.service === "worker"), never.at(-1).complete, never.at(-1).older];
    // Nothing is left but a service that fails for now: an error that can be tried again, not an end.
    unhurried();
    broken = { [P + "worker"]: down };
    let p = await L.readRange(scope, { window: w, limit: 10_000 }), status;
    for (let i = 0; i < 10 && !status; i++) { unhurried(); await L.readOlder(scope, p.older, { limit: 10_000 }).then((x) => (p = x), (e) => (status = e.status)); }
    broken = {};
    out.later = [status, (await everything(scope, p, undefined, 10_000)).flatMap(key).filter((k) => k.includes("ecs/worker/")).length > 5000];
    // Live, back after a pause: what couldn't be caught up on is a gap.
    const live = await L.logTail(scope, null, 100);
    globalThis.__consoleLogReads.feeds.clear();
    shift += 5 * MIN; unhurried();
    broken = { [P + "worker"]: down };
    const back = await L.logTail(scope, live.cursor, 10_000);
    out.gap = [back.gap?.from <= NOW, back.gap?.to >= NOW + 5 * MIN];
  `);
  assert.equal(o.once[0], true, "every line once");
  assert.equal(o.once[1][0], 1);
  assert.ok(o.once[1].slice(1).every((n: number) => n === 0), JSON.stringify(o.once));
  assert.equal(o.once[2], true);
  assert.deepEqual(o.never, [true, true, false, null]);
  assert.deepEqual(o.later, [502, true]);
  assert.deepEqual(o.gap, [true, true]);
});

test("the newest two minutes that couldn't be read are said, for the lines, the bars and every older page", async () => {
  const o = await run(`
    const scope = await L.servicesScope("production", "api,worker");
    const w = { from: NOW - HOUR, to: NOW }, filter = lineFilter("", "info");
    const line = (p) => p.problems.map((x) => x.service + ": " + x.message);
    broken = { [P + "worker"]: ["ServiceUnavailableException", "down"] };
    cloud.insightsStart = insightsStart; // Logs Insights still answers
    const page = await done(() => L.readRange(scope, { window: w, filter, limit: 5000 }));
    const bars = await done(() => L.readHistogram(scope, { window: w, filter }));
    out.said = [line(page), line(bars), page.complete];
    const rest = await everything(scope, page, filter, 5000);
    out.last = [rest.length > 1, rest.at(-1).complete, line(rest.at(-1))];
    broken = {};
    shift += 3_000; // a failure is remembered for two seconds, so that a broken CloudWatch isn't hammered
    const again = await done(() => L.readRange(scope, { window: w, filter, limit: 10_000 }));
    out.again = [again.problems.length, same((await everything(scope, again, filter, 10_000)).flatMap(key).sort(), await truth([P + "api", P + "worker"], w.from, w.to, (m) => filter.test(m, "", "")))];
  `);
  for (const said of o.said.slice(0, 2)) {
    assert.equal(said.length, 1);
    assert.match(said[0], /^worker: .*newest two minutes.*down/);
  }
  assert.equal(o.said[2], false);
  assert.deepEqual(o.last.slice(0, 2), [true, false]);
  assert.match(o.last[2][0], /^worker: .*newest two minutes/);
  assert.deepEqual(o.again, [0, true], "a failed read isn't kept");
});

test("searches nobody waits for don't hold up the next one, and its minute starts when CloudWatch gets it", async () => {
  const o = await run(`
    // The clock runs 20 times faster.
    const t0 = real(), wait = globalThis.setTimeout;
    Date.now = () => t0 + (real() - t0) * 20;
    globalThis.setTimeout = (f, ms, ...a) => wait(f, ms / 20, ...a);
    const sent = [], ends = new Map();
    let slow = 5 * MIN;
    cloud.insightsStart = async (g, q) => { const id = "q" + sent.length; sent.push(q.text.includes("needle") ? "small" : "long"); ends.set(id, Date.now() + (q.text.includes("needle") ? 2_000 : slow)); return id; };
    cloud.insightsResults = async (id) => ({ status: Date.now() < ends.get(id) ? "Running" : "Complete", rows: [], stats: { recordsMatched: 0, recordsScanned: 0, bytesScanned: 0 } });
    const scope = await L.servicesScope("production", "worker");
    const now = Date.now(), w = { from: now - 20 * 24 * HOUR, to: now - 24 * HOUR };
    const search = (q, signal) => L.readRange(scope, { window: w, filter: lineFilter(q, ""), limit: 100, signal });
    const until = async (q) => { for (const pending = []; ; ) try { const p = await search(q); if (!p.pending) return [Math.round((Date.now() - now) / 1000), pending]; pending.push(p.pending); } catch (e) { return [e.status, e.message]; } };
    for (let i = 0; i < LIMITS.logQueriesMax; i++) { const c = new AbortController(); wait(() => c.abort(), 10); await search("long" + i, c.signal); }
    out.after = await until("needle");
    // All places taken by people who wait: the next one waits its turn, says so, and still gets its minute.
    slow = 40_000;
    const others = Array.from({ length: LIMITS.logQueriesMax }, (_, i) => until("wanted" + i));
    await new Promise((r) => setTimeout(r, 1_000));
    const [, turns] = await until("other needle");
    out.turns = turns.some?.((p) => p.queued) ?? turns;
    out.others = (await Promise.all(others)).every(([, p]) => Array.isArray(p));
    // Left while it waited for its turn: never sent.
    const busy = Array.from({ length: LIMITS.logQueriesMax }, (_, i) => until("more" + i));
    await new Promise((r) => setTimeout(r, 1_000));
    const gone = new AbortController(), before = sent.length;
    wait(() => gone.abort(), 20);
    await search("needle left", gone.signal);
    await Promise.all(busy);
    await new Promise((r) => setTimeout(r, 5_000));
    out.neverSent = sent.length - before;
  `);
  assert.ok(Array.isArray(o.after[1]) && o.after[0] < 60, JSON.stringify(o.after));
  assert.equal(o.turns, true, JSON.stringify(o.turns));
  assert.equal(o.others, true);
  assert.equal(o.neverSent, 0);
});

test("a service on an Infrequent Access log group is read with Logs Insights over any range, and Live says why it can't be", async () => {
  const o = await run(`
    broken = { [P + "worker"]: ["InvalidOperationException", "FilterLogEvents is not supported for log groups in the Infrequent Access class"] };
    cloud.insightsStart = async (g, ...a) => (calls.insights++, insightsStart(g, ...a)); // which does support it
    const w = { from: NOW - 2 * HOUR, to: NOW - 10 * MIN };
    for (const ids of ["worker", "api,worker"]) {
      const scope = await L.servicesScope("production", ids);
      const pages = await everything(scope, await done(() => L.readRange(scope, { window: w, limit: 10_000 })), undefined, 10_000);
      out[ids] = [same(pages.flatMap(key).sort(), await truth(ids.split(",").map((s) => P + s), w.from, w.to)), pages.at(-1).problems, pages.at(-1).complete];
    }
    const both = await L.servicesScope("production", "api,worker");
    const now = await done(() => L.readRange(both, { window: { from: NOW - HOUR, to: NOW }, limit: 1000 }));
    out.now = [now.problems.length, now.note];
    const live = await L.logTail(both, null, 200);
    out.live = [live.lines.length > 0, live.problems.map((p) => p.service + ": " + p.message)];
  `);
  assert.deepEqual(o.worker, [true, [], true]);
  assert.deepEqual(o["api,worker"], [true, [], true]);
  assert.equal(o.now[0], 0);
  assert.match(o.now[1], /newest two minutes may be incomplete/);
  assert.equal(o.live[0], true);
  assert.match(o.live[1].join(), /^worker: .*only be read over a time range/);
});

test("lines from before 2024 are read with Logs Insights; the range isn't cut", async () => {
  const o = await run(`
    const asked = [], at = Date.UTC(2023, 0, 5);
    cloud.insightsStart = async (g, q, from, to) => { asked.push([from, to, q.text]); return "old"; };
    cloud.insightsResults = async () => ({ status: "Complete", rows: [{ "@timestamp": "2023-01-05 00:00:00.000", "@message": "old", "@logStream": "ecs/api/1", "@log": "1:" + P + "api" }], stats: { recordsMatched: 1, recordsScanned: 1, bytesScanned: 1 } });
    cloud.logAround = async () => ({ before: [], after: [{ ts: at, msg: "old" }], backward: "", forward: "" });
    const scope = await L.servicesScope("production", "api");
    const w = { from: Date.UTC(2023, 11, 20), to: Date.UTC(2024, 0, 5) }, old = { from: Date.UTC(2023, 0, 1), to: Date.UTC(2023, 0, 10) };
    const page = await done(() => L.readRange(scope, { window: old, limit: 100 }));
    out.page = [page.lines, page.covered, page.complete];
    await done(() => L.readRange(scope, { window: w, limit: 100 }));
    await done(() => L.readHistogram(scope, { window: { from: old.from, to: old.from + HOUR } }));
    out.asked = asked.map(([f, t, q]) => [f, t, q.includes(String(f))]);
    out.around = (await L.logContext(scope, { stream: "ecs/api/1", ts: at, hash: lineHash("old"), limit: 5, whole: false })).anchor;
    out.whole = await L.logContext(scope, { stream: "ecs/api/1", ts: at, limit: 5, whole: true }).then(() => "ok", (e) => [e.status, e.message]);
  `);
  const old = [Date.UTC(2023, 0, 1), Date.UTC(2023, 0, 10)];
  assert.deepEqual(o.page, [[[Date.UTC(2023, 0, 5), 0, "old"]], { from: old[0], to: old[1] }, true]);
  assert.deepEqual(o.asked, [[...old, true], [Date.UTC(2023, 11, 20), Date.UTC(2024, 0, 5), true], [old[0], old[0] + 3_600_000, true]]);
  assert.equal(o.around, 0);
  assert.equal(o.whole[0], 400);
  assert.match(o.whole[1], /2024/);
});

test("a range that ends before a log group began, or beyond its retention, has no lines of it; that is no error", async () => {
  const o = await run(`
    const old = "Query's end date and time is either before the log groups creation time or exceeds the log groups log retention settings ([0,83])";
    const start = insightsStart;
    cloud.insightsStart = async (g, ...a) => { if (g.includes(P + "worker")) throw Object.assign(new Error(old), { name: "MalformedQueryException" }); return start(g, ...a); };
    const w = { from: NOW - 30 * HOUR, to: NOW - 20 * HOUR }, filter = lineFilter("", "warn");
    for (const ids of ["worker", "api,worker"]) {
      const scope = await L.servicesScope("production", ids);
      const page = await done(() => L.readRange(scope, { window: w, filter, limit: 10_000 })), bars = await done(() => L.readHistogram(scope, { window: w, filter }));
      out[ids] = [page.lines.length > 0, page.matched === page.lines.length && bars.matched === page.matched, page.problems, bars.problems, page.complete, page.quiet.map((q) => q.service)];
    }
  `);
  assert.deepEqual(o.worker, [false, true, [], [], true, ["worker"]]);
  assert.deepEqual(o["api,worker"], [true, true, [], [], true, ["worker"]]);
});

test("an hour whose lines were deleted is not one without lines: the services and how long they keep them are named", async () => {
  const o = await run(`
    const scope = await L.servicesScope("staging", "billing,api"), DAY = 24 * HOUR;
    const ask = async (from, to) => { const p = await done(() => L.readRange(scope, { window: { from, to }, limit: 1000 })); return [p.lines.length, p.kept?.map((k) => [k.service, k.days, Math.round((Date.now() - k.from) / DAY)])]; };
    out.gone = await ask(NOW - 8 * DAY, NOW - 8 * DAY + HOUR);
    out.there = await ask(NOW - 2 * DAY, NOW - 2 * DAY + HOUR);
    out.op = await (await import(src("lib/server/ops/index.ts"))).OPERATIONS.find((x) => x.name === "logs.search").run({ env: "staging", services: ["billing"], query: "zzz", minutes: 8 * 1440 }, {});
  `);
  assert.deepEqual(o.gone, [0, [["billing", 7, 7], ["api", 7, 7]]]);
  assert.ok(o.there[0] > 0 && !o.there[1], JSON.stringify(o.there));
  assert.match(o.op.deleted[0], /^billing.*keeps 7 days, nothing before 2026-/);
});

test("the pace of Live leaves out the time nobody looked", async () => {
  const o = await run(`
    const scope = await L.servicesScope("production", "api");
    let p = await L.logTail(scope, null, 100);
    const follow = async (n) => { const every = []; for (let i = 0; i < n; i++) { shift += 2_000; p = await L.logTail(scope, p.cursor, 100); every.push(p.everyMs ?? null); } return every; };
    out.before = await follow(3);
    shift += 60_000;
    p = await L.logTail(scope, null, 100);
    out.after = await follow(3);
    // Many services ahead of it in the quota's queue: that is the pace.
    const { TokenBucket } = await import(src("lib/logpaging.ts"));
    const region = scope.targets[0].region;
    globalThis.__consoleLogReads.filter.set(region, { take: () => (shift += 9_000, 0) });
    out.slow = (await follow(3)).at(-1);
  `);
  assert.deepEqual([o.before, o.after], [[null, null, null], [null, null, null]]);
  assert.ok(o.slow > 8_000, `${o.slow}`);
});

test("history is whole although CloudWatch leaves out recent lines for a read that starts before the retention", async () => {
  const o = await run(`
    // What CloudWatch does for a few minutes at a time: lines a little over ten minutes old are missing from such a read.
    const answer = cloud.filterLogs;
    cloud.filterLogs = async (g, o) => {
      const p = await answer(g, o);
      return o.newestFirst && o.start < Date.now() - 31 * 24 * HOUR ? { ...p, events: p.events.filter((e) => e.ts > NOW - 10 * MIN || e.ts < NOW - 14 * MIN) } : p;
    };
    const scope = await L.servicesScope("production", "worker,billing");
    const back = async (page) => { const pages = [page]; while (pages.at(-1).covered.from > NOW - 20 * MIN) { unhurried(); pages.push(await L.readOlder(scope, pages.at(-1).older, { limit: 2000 })); } return pages; };
    const pages = await back(await L.logTail(scope, null, 300));
    const from = pages.at(-1).covered.from, held = pages.flatMap(key);
    out.live = [(await truth([P + "worker", P + "billing", P + "billing-pdf"], from, NOW)).filter((k) => !held.includes(k)).length, held.length > 300];
    const at = pages.flatMap((p) => p.lines.map((l) => ({ ts: l[0], stream: p.sources[l[1]].stream }))).find((l) => l.ts > NOW - 9 * MIN && l.ts < NOW - 8 * MIN);
    let c = await L.logContext(scope, { ...at, limit: 1000, whole: true });
    const around = key(c);
    while (c.lines[0][0] > NOW - 15 * MIN) { unhurried(); c = await L.moreContext(scope, c.older, 1000); around.push(...key(c)); }
    out.around = (await truth([P + "worker", P + "billing", P + "billing-pdf"], NOW - 15 * MIN, NOW - 9 * MIN)).filter((k) => !around.includes(k)).length;
    // A service that has been silent for longer than the first stretch is still read to its last line, over several requests.
    unhurried();
    LIMITS.logFirstBudgetMs = LIMITS.logPageBudgetMs = 0;
    const last = NOW - 9 * 24 * HOUR;
    cloud.filterLogs = async (g, o) => {
      const [at] = o.token ? [Number(o.token)] : [o.end];
      if (o.token && o.token !== String(at)) throw new Error("not CloudWatch's token");
      if (at > last && at - 24 * HOUR > o.start) return { events: [], next: String(at - 24 * HOUR) };
      return { events: last >= o.start && last <= o.end ? [{ id: "1", ts: last, msg: "the last line", stream: "ecs/worker/1" }] : [] };
    };
    const quiet = await L.servicesScope("production", "worker");
    let p = await L.readHistory(quiet, { limit: 100 }), asked = 1;
    for (; p.older && !p.lines.length && asked < 30; asked++) p = await L.readOlder(quiet, p.older, { limit: 100 });
    out.quiet = [p.lines.map((l) => l[2]), asked > 3 && asked < 20, p.older];
  `);
  assert.deepEqual(o.live, [0, true]);
  assert.equal(o.around, 0);
  assert.deepEqual(o.quiet, [["the last line"], true, null]);
});

test("a query someone writes covers exactly its range, keeps the order of each stream, and is cut only where it says", async () => {
  const o = await run(`
    const { linesOf } = await import(src("components/logs/insights.ts"));
    const scope = await L.servicesScope("production", "worker,billing"), alice = { id: "alice", role: "viewer" };
    const w = { from: NOW - 40 * MIN + 137, to: NOW - 10 * MIN - 400 };
    const groups = [P + "worker", P + "billing", P + "billing-pdf"];
    const limits = [], start = cloud.insightsStart;
    cloud.insightsStart = (g, q, from, to, limit) => { limits.push(limit ?? null); return start(g, q, from, to, limit); };
    const ask = async (text) => { const { id } = await L.startQuery(scope, text, w, undefined, alice); for (;;) { const r = await I.rawResults(id, alice); if (r.status === "Complete") return r; await new Promise((x) => setTimeout(x, 200)); } };
    const want = [];
    for (const g of groups) for (let token; ; ) { const p = await filterLogs(g, { start: w.from, end: w.to, limit: 10_000, token }); want.push(...p.events); if (!(token = p.next)) break; }
    const byStream = (list) => { const m = {}; for (const [s, ts, msg] of list) (m[s] ??= []).push(ts + msg); return Object.entries(m).sort(([a], [b]) => (a < b ? -1 : 1)); };
    const r = await ask("fields @timestamp, @message, @logStream | sort @timestamp desc | limit 9000"), got = linesOf(r.rows);
    out.lines = [got.lines.length, want.length, r.stats.recordsMatched];
    out.order = JSON.stringify(byStream(got.lines.map(([ts, i, msg]) => [got.streams[i], ts, msg]))) === JSON.stringify(byStream(want.map((e) => [e.stream, e.ts, e.msg])));
    out.pointer = r.rows.some((x) => "@ptr" in x);
    out.n = Number((await ask("stats count(*) as n")).rows[0].n);
    const few = await ask("fields @timestamp, @message, @logStream | sort @timestamp desc | limit 20 # of them");
    out.few = [few.rows.length, few.stats.recordsMatched];
    await L.startQuery(scope, "fields @message | limit 90000", w, undefined, alice);
    await L.startQuery(scope, "fields @message | limit 90", w, 50, alice);
    out.limits = limits;
  `);
  assert.ok(o.lines[1] > 1_000, JSON.stringify(o.lines));
  assert.deepEqual([o.lines[0], o.lines[2], o.n], [o.lines[1], o.lines[1], o.lines[1]]);
  assert.equal(o.order, true);
  assert.equal(o.pointer, false);
  assert.deepEqual(o.few, [20, o.lines[1]]);
  assert.deepEqual(o.limits, [null, 1_000, null, 10_000, 50], "CloudWatch would take a limit sent beside the text over the one in it");
});

test("while an environment's services can't be read, its hidden ones stay hidden", async () => {
  const o = await run(`
    const { getInventory } = await import(src("lib/server/inventory.ts"));
    const services = cloud.services.bind(cloud);
    let down = false;
    // billing is hidden, and api writes to its log group without a prefix.
    cloud.services = async (c) => {
      if (down && c === "acme-production") throw Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" });
      return (await services(c)).map((s) => c !== "acme-production" ? s
        : s.name === "billing" ? { ...s, tags: { ...s.tags, "console:hidden": "true" } }
        : s.name === "api" ? { ...s, taskDef: { ...s.taskDef, containers: s.taskDef.containers.map((x) => ({ ...x, logGroup: P + "billing", logStreamPrefix: undefined })) } } : s);
    };
    const group = (await getInventory()).resources.find((x) => x.kind === "log-group" && x.name === P + "billing").key;
    const say = (p) => p.then(() => "ok", (e) => e.status);
    const both = async () => [await say(L.groupScope(group)), await say(L.servicesScope("production", "api"))];
    const first = down = true;
    shift += 7 * MIN; // past what discovery keeps of its last answer
    out.unknown = [await say(L.groupScope(group)), await say(L.servicesScope("staging", "api"))];
    down = false; shift += 6_000;
    out.again = [await say(L.servicesScope("production", "api")), await say(L.servicesScope("production", "api"))];
    out.known = await both();
    down = true; shift += 7 * MIN;
    out.down = await both();
    down = false; shift += 6_000;
    out.back = await say(L.servicesScope("production", "api"));
  `);
  assert.deepEqual(o.unknown, [503, "ok"], "nobody knows yet whose group it is; another environment goes on");
  assert.deepEqual(o.again, [400, 400], "the first request after it, too");
  assert.deepEqual(o.known, [403, 400]);
  assert.deepEqual(o.down, [403, 503]);
  assert.equal(o.back, 400);
});

test("one missing log group among many services costs a few more queries, not one per service, and the search ends", async () => {
  const o = await run(`
    // The clock runs 20 times faster.
    const t0 = real(), wait = globalThis.setTimeout;
    Date.now = () => t0 + (real() - t0) * 20;
    globalThis.setTimeout = (f, ms, ...a) => wait(f, ms / 20, ...a);
    const targets = Array.from({ length: 24 }, (_, i) => ({ service: "svc" + i, container: "app", region: "us-east-1", group: "/ecs/svc" + i, prefix: "ecs/app/" }));
    const w = { from: Date.now() - 72 * HOUR, to: Date.now() - 24 * HOUR };
    const sent = new Map();
    let missing = ["/ecs/svc3"];
    cloud.insightsStart = async (g, q, from, to, limit) => {
      if (g.some((x) => missing.includes(x))) throw Object.assign(new Error("Log group does not exist"), { name: "ResourceNotFoundException" });
      const id = "q" + sent.size;
      sent.set(id, { at: Date.now(), g, limit });
      return id;
    };
    cloud.insightsResults = async (id) => {
      const x = sent.get(id);
      if (Date.now() - x.at < 10_000) return { status: "Running", rows: [] };
      const rows = Array.from({ length: x.limit }, (_, i) => ({ "@timestamp": new Date(w.to - i * 1000).toISOString().replace("T", " ").replace("Z", ""), "@message": "ERROR " + i, "@logStream": "ecs/app/1", "@log": "1:" + x.g[i % x.g.length] }));
      return { status: "Complete", rows, stats: { recordsMatched: x.limit, recordsScanned: 1, bytesScanned: 1 } };
    };
    const search = async (level) => { for (let asked = 1; ; asked++) { const p = await L.readRange({ targets, problems: [] }, { window: w, filter: lineFilter("", level), limit: 5000 }); if (!p.pending || asked > 40) return [!!p.pending, p.problems.map((x) => x.service)]; } };
    out.one = [...(await search("error")), sent.size];
    // Every second group is missing: each of the others is asked on its own, and none twice.
    sent.clear();
    missing = targets.filter((_, i) => i % 2).map((t) => t.group);
    const many = await search("fatal");
    out.many = [many[0], many[1].length, sent.size];
  `);
  assert.deepEqual(o.one.slice(0, 2), [false, ["svc3"]]);
  assert.ok(o.one[2] <= 5, `${o.one[2]} queries`);
  assert.deepEqual(o.many, [false, 12, 12]);
});

test("the newest lines read for filtered searches are given back: a bounded number of them, for as long as a search takes", async () => {
  const o = await run(`
    const scope = { targets: [{ service: "api", region: "us-east-1", group: "/ecs/api", prefix: "ecs/app/" }], problems: [] };
    let reads = 0;
    const wait = globalThis.setTimeout, later = [];
    globalThis.setTimeout = (f, ms, ...a) => (ms === 90_000 ? (later.push(f), { unref() {} }) : wait(f, ms, ...a));
    cloud.filterLogs = async (_, o) => (reads++, { events: Array.from({ length: 9_000 }, (_, i) => ({ id: "e" + i, ts: o.end - i * 12, stream: "ecs/app/1", msg: "ERROR " + i })) });
    cloud.insightsStart = async () => "q";
    cloud.insightsResults = async () => ({ status: "Complete", rows: [] });
    const search = (to) => done(() => L.readRange(scope, { window: { from: to - HOUR, to }, filter: lineFilter("", "error"), limit: 10 }));
    const now = Date.now();
    await Promise.all([search(now), search(now), L.readHistogram(scope, { window: { from: now - HOUR, to: now }, filter: lineFilter("", "error") })]);
    out.shared = reads;
    for (let i = 1; i <= 20; i++) { shift += 1_000; unhurried(); await search(Date.now()); }
    const held = () => [...globalThis.__consoleLogReads.newest.values()].reduce((a, x) => a + x.lines, 0);
    out.held = held();
    out.elsewhere = [...globalThis.__consoleCache.keys()].filter((k) => k.startsWith("logs:newest")).length;
    for (const f of later) f();
    out.after = held();
  `);
  assert.equal(o.shared, 1, "people who search the same window share one read");
  assert.ok(o.held > 0 && o.held <= 60_000, `${o.held} lines`);
  assert.equal(o.elsewhere, 0);
  assert.equal(o.after, 0, "a minute and a half later none is held");
});

test("the pace of Live is that of the services that can be read; one that can't be is named, not called slow", async () => {
  const o = await run(`
    broken = { [P + "worker"]: ["AccessDeniedException", "not authorized to perform: logs:FilterLogEvents"] };
    const scope = await L.servicesScope("production", "api,worker");
    let p = await L.logTail(scope, null, 100);
    const every = [];
    const follow = async (n) => { for (let i = 0; i < n; i++) { shift += 2_000; unhurried(); p = await L.logTail(scope, p.cursor, 100); every.push(p.everyMs ?? null); } };
    await follow(30);
    out.named = p.problems.map((x) => x.service);
    broken = {};
    await follow(12);
    out.after = p.problems.length;
    out.every = [...new Set(every)];
  `);
  assert.deepEqual([o.named, o.after], [["worker"], 0]);
  assert.deepEqual(o.every, [null]);
});

test("another AWS account starts anew: a log group of the same name can be of another class there", async () => {
  const o = await run(`
    const { bumpGeneration } = await import(src("lib/server/connection-state.ts"));
    broken = { [P + "worker"]: ["InvalidOperationException", "not supported for the log group class"] };
    cloud.insightsStart = insightsStart;
    const w = { from: NOW - 30 * MIN, to: NOW - 10 * MIN };
    await done(async () => L.readRange(await L.servicesScope("production", "worker"), { window: w, limit: 100 }));
    bumpGeneration();
    const next = await getCloud(), ask = next.insightsStart;
    let queries = 0;
    next.insightsStart = (...a) => (queries++, ask(...a));
    const p = await done(async () => L.readRange(await L.servicesScope("production", "worker"), { window: w, limit: 100 }));
    out.r = [next !== cloud, p.lines.length > 0, queries];
  `);
  assert.deepEqual(o.r, [true, true, 0]);
});

test("a page never claims a stretch in which a service hasn't answered yet; the next ones bring its lines", async () => {
  const o = await run(`
    const scope = await L.servicesScope("production", "api,worker");
    const w = { from: NOW - 5 * HOUR, to: NOW - MIN }, held = [];
    let slow = [P + "api", P + "worker"];
    const answer = cloud.filterLogs;
    cloud.filterLogs = async (g, o) => { if (slow.includes(g)) { await new Promise((r) => setTimeout(r, 50)); throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); } return answer(g, o); };
    LIMITS.logPageBudgetMs = LIMITS.logFirstBudgetMs = 300;
    const lacks = async (p) => { held.push(...key(p)); return (await truth(scope.targets.map((t) => t.group), p.covered.from, w.to)).filter((k) => !held.includes(k)).length; };
    let p = await L.readRange(scope, { window: w, limit: 1000 });
    out.none = [p.lines.length, p.searching.length, p.covered.from >= w.to, await lacks(p)];
    slow = [P + "worker"];
    unhurried();
    p = await L.readOlder(scope, p.older, { limit: 1000 });
    out.one = [p.lines.length > 0, p.searching.map((s) => s.service), await lacks(p)];
    slow = [];
    const rest = [];
    for (let i = 0; i < 4; i++) { unhurried(); p = await L.readOlder(scope, p.older, { limit: 1000 }); rest.push(await lacks(p)); }
    out.rest = [rest, p.covered.from < w.to - 10 * MIN];
  `);
  assert.deepEqual(o.none, [0, 2, true, 0]);
  assert.deepEqual(o.one, [true, ["worker"], 0]);
  assert.deepEqual(o.rest, [[0, 0, 0, 0], true]);
});
