// End-to-end API smoke test against a running console (mock source, AUTH_MODE=dev). It refuses any other account.
//   CONSOLE_SOURCE=mock npm run dev   # in another terminal
//   npm run smoke                     # BASE=http://localhost:3200 by default
// Exercises every route and every server-side guard. Mutating calls only touch staging, and only restart
// a service that is running (it comes back by itself); production calls must all be refused.
import { lineHash } from "../src/lib/log-identity.ts";

const BASE = process.env.BASE ?? "http://localhost:3200";
const H = { "content-type": "application/json", "x-console-csrf": "1", origin: BASE };
let failed = 0;

async function call(method, path, body, headers = H) {
  const t = performance.now();
  const send = () => fetch(BASE + path, { method, headers: method === "GET" ? {} : headers, body: body === undefined ? undefined : JSON.stringify(body) });
  // A dev server recompiling can drop a kept-alive socket ("fetch failed: other side closed"). A GET is safe to send
  // again; anything else could act twice, so it fails as it is.
  const r = await send().catch((e) => (method === "GET" ? send() : Promise.reject(e)));
  const text = await r.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: r.status, json, ms: Math.round(performance.now() - t) };
}

function check(name, cond, detail = "") {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const get = (p) => call("GET", p);
const post = (p, b, h) => call("POST", p, b, h);
const enc = encodeURIComponent;

// A read over a time range answers `pending` until CloudWatch is done: the same question again, with the window the first
// answer fixed.
async function settled(path, q) {
  let r = await get(`${path}?${q}`);
  for (const until = Date.now() + 60_000; r.json?.pending && Date.now() < until; ) {
    await new Promise((res) => setTimeout(res, 700));
    q.set("from", r.json.window.from);
    q.set("to", r.json.window.to);
    r = await get(`${path}?${q}`);
  }
  return r;
}

// The suite restarts services, scales them and writes variables. Run it only against the simulated account
// (CONSOLE_SOURCE=mock): a console on the same port with CONSOLE_SOURCE=aws would get those actions for real.
const DEMO_ACCOUNT = "123456789012";
const account = (await get("/api/inventory").catch(() => ({ json: {} }))).json?.accountId;
if (account !== DEMO_ACCOUNT) {
  console.error(`Refusing to run: ${BASE} is account ${account ?? "unknown"}, not the simulated ${DEMO_ACCOUNT}. Start the console with CONSOLE_SOURCE=mock.`);
  process.exit(2);
}

// --- health, identity, auth guards
check("healthz", (await get("/api/healthz")).status === 200);
const me = await get("/api/me");
check("me", me.status === 200 && typeof me.json.email === "string", me.json.email);
check("POST without CSRF header is refused", (await post("/api/infra/box", { action: "start", confirm: "yes" }, { "content-type": "application/json", origin: BASE })).status === 403);
check("POST from another origin is refused", (await post("/api/infra/box", { action: "start", confirm: "yes" }, { ...H, origin: "https://evil.example" })).status === 403);
check("unknown env is 404, malformed env is 400", (await get("/api/overview?env=dev")).status === 404 && (await get("/api/overview?env=../x")).status === 400);

// --- discovery
const envs = (await get("/api/envs")).json;
check("envs discovered from clusters", Array.isArray(envs) && envs.length >= 2, envs.map?.((e) => `${e.id}${e.protected ? "(protected)" : ""}:${e.kind}`).join(" "));
check("production-like env is protected", envs.some((e) => e.id === "production" && e.protected) && envs.some((e) => e.id === "staging" && !e.protected));
check("envs: each says when the sampler last read it, and none is stale (R21)", envs.every?.((e) => e.sampledAt > 0 && e.stale === false), envs.filter?.((e) => !(e.sampledAt > 0) || e.stale !== false).map((e) => `${e.id}:${e.staleReason ?? "unsampled"}`).join(" "));
check("envs: every part of each could be read", envs.every?.((e) => !e.unread), envs.filter?.((e) => e.unread).map((e) => `${e.id}: ${JSON.stringify(e.unread)}`).join(" "));
const disc = (await get("/api/discovery")).json;
const prodEdges = disc.envs?.find((e) => e.id === "production")?.edges ?? [];
const stgEdges = disc.envs?.find((e) => e.id === "staging")?.edges ?? [];
check("connections inferred from security groups", prodEdges.some((e) => e.source.includes("security group")), `${prodEdges.length} edges in production`);
check("connections inferred from connection strings", stgEdges.some((e) => e.source.includes("task definition env") && e.to.startsWith("database:")), `${stgEdges.length} edges in staging`);
// Each env's Postgres, plus production's Aurora members (DescribeDBInstances lists them; they fold under their cluster on the map).
check("databases and caches attributed to envs", disc.envs?.every((e) => e.databases.some((d) => /-pg$/.test(d.id ?? d))) && disc.envs?.find((e) => e.id === "production")?.caches.length === 1, disc.envs?.map((e) => `${e.id}:${e.databases.map((d) => d.id ?? d).join("+")}`).join(" "));
check("discovery re-scan is admin-only and works", (await post("/api/discovery", {})).status === 200);
check("resources for the palette span every env", new Set((await get("/api/resources")).json.map((r) => r.env)).size >= 2);
check("CI repos come from discovery", (await get("/api/ci/repos")).json.includes("acme/jobs"));

// --- overview (both envs)
const ov = {};
for (const env of ["staging", "production"]) {
  const r = await get(`/api/overview?env=${env}`);
  ov[env] = r.json;
  const d = r.json;
  check(`overview ${env}`, r.status === 200 && d.services.length > 0, `${d.services.length} services, ${d.infra.length} infra, ${d.topology.nodes.length} nodes / ${d.topology.edges.length} edges, ${r.ms}ms`);
  check(`overview ${env}: every edge joins two nodes`, d.topology.edges.every((e) => d.topology.nodes.some((n) => n.id === e.from) && d.topology.nodes.some((n) => n.id === e.to)));
  check(`overview ${env}: every clickable node resolves to a resource`, d.topology.nodes.filter((n) => n.resourceKey).every((n) => [...d.services, ...d.infra].some((x) => x.key === n.resourceKey)));
}
const issues = (await get("/api/issues")).json;
const rolledBack = issues.find?.((i) => i.env === "production" && i.key === "service:billing" && i.source === "rollout");
const billing = ov.production.services.find((s) => s.id === "billing");
check("issues: a rollout that was rolled back stays one, though its service is up", /^last rollout failed and was rolled back/.test(rolledBack?.reasons[0] ?? "") && billing?.state === "UP" && billing.signals?.length === 1 && billing.signals[0].source === "rollout", `${billing?.state} · ${rolledBack?.reasons[0]}`);
check("issues: a failed rollout says when, as a time and not as an age that stands still", issues.filter?.((i) => i.source === "rollout").every((i) => typeof i.since === "number" && !/\bago\b/.test(i.reasons.join())));
const alarmed = issues.find?.((i) => i.env === "production" && i.source === "alarm");
check("issues: a firing alarm is one, on a database that is up", /cpu-high/.test(alarmed?.reasons?.join() ?? "") && ov.production.infra.find((x) => x.key === alarmed.key)?.state === "UP", alarmed?.reasons?.join());
check("issues: a scaling alarm is none", !issues.some?.((i) => i.env === "production" && i.key === "service:api" && i.source === "alarm"));
check("overview: cards carry the trend behind their numbers", ov.staging.services.find((s) => s.id === "api")?.trends?.map((t) => t.label).join() === "CPU,Memory" && ov.production.infra.find((x) => x.kind === "database")?.trends?.map((t) => t.label).join() === "CPU,Connections");
const HISTORY = "/api/overview/history?env=production";
const past = await get(`${HISTORY}&key=service:api&hours=24`);
check("overview history: state changes of one resource", past.status === 200 && Array.isArray(past.json.changes));
check("overview history: unknown ranges, keys and resources are refused", (await get(`${HISTORY}&key=service:api&hours=5`)).status === 400 && (await get(`${HISTORY}&key=bad&hours=24`)).status === 400 && (await get(`${HISTORY}&key=service:nope&hours=24`)).status === 404);
const sync = (await get("/api/sync")).json;
check("sync: says whether monitoring is paused, and when it last was", typeof sync.paused === "boolean" && "lastPause" in sync, JSON.stringify(sync));
const reqs = (await get("/api/overview/requests?env=production")).json;
check("overview requests: an hour of whole buckets, per service and for the load balancer", reqs.source === "alb" && reqs.window.end - reqs.window.start === 3600e3 && reqs.window.end % 300e3 === 0 && ["service:api", "loadbalancer:alb"].every((k) => reqs.resources[k]?.perMin > 0));
const lbReqs = reqs.resources?.["loadbalancer:alb"];
check("overview requests: errors the load balancer answered itself stand on its row only", lbReqs?.elb5xx >= 0 && lbReqs.elb5xx <= lbReqs.errors && Object.entries(reqs.resources).every(([k, v]) => k === "loadbalancer:alb" || v.elb5xx === undefined), `${lbReqs?.elb5xx} of ${lbReqs?.errors}`);
const caddyReqs = (await get("/api/overview/requests?env=staging")).json;
check("overview requests: from the access log where there is no load balancer", caddyReqs.source === "access-logs" && !caddyReqs.resources["loadbalancer:alb"] && caddyReqs.resources["service:api"]?.perMin > 0);
check("overview requests: unknown env is 404, malformed env is 400", (await get("/api/overview/requests?env=dev")).status === 404 && (await get("/api/overview/requests?env=../x")).status === 400);
const lb = ov.production.infra.find((x) => x.kind === "loadbalancer");
check("production has a load balancer view", !!lb, lb && lb.stats.map((s) => `${s.label} ${s.value}`).join(", "));
check("LB view lists routing, target groups and targets", !!lb && ["Routing", "Target groups", "Targets"].every((g) => lb.properties.some((x) => x.title.startsWith(g))));
check("staging has no load balancer view", !ov.staging.infra.some((x) => x.kind === "loadbalancer"));
const caddy = ov.staging.services.find((s) => s.id === "caddy") ?? ov.staging.infra.find((s) => s.id === "caddy");
check("Caddy shows its routing", !!caddy && caddy.properties.some((g) => g.title.startsWith("Routing")));

// --- metrics per resource
const svc = ov.staging.services.find((s) => s.id === "api");
// Error counts are sparse and a quiet hour has no latency, so only the series that always has points must have them.
for (const [env, key, sure] of [["staging", svc.key, "cpu"], ["production", lb.key, "rps"], ["production", "cache:acme-production-valkey", "cpu"]]) {
  const r = await get(`/api/metrics?env=${env}&key=${enc(key)}&minutes=60`);
  check(`metrics ${env} ${key}`, r.status === 200 && r.json.find?.((c) => c.id === sure)?.points.length > 0, r.json.map?.((c) => c.id).join(","));
}
check("metrics: the load balancer's own 4xx responses", (await get(`/api/metrics?env=production&key=${enc(lb.key)}&range=24h`)).json.some?.((c) => c.id === "e4xx"));
check("metrics with an unknown key is 404", (await get("/api/metrics?env=staging&key=service:nope")).status === 404 && (await get("/api/metrics?env=production&key=loadbalancer:other")).status === 404);

// --- observability, performance, activity, releases, audit
for (const env of ["staging", "production"]) {
  const o = await get(`/api/observability?env=${env}&minutes=60`);
  check(`observability ${env}`, o.status === 200 && o.json.sections.length > 0, `${o.json.sections.reduce((a, s) => a + s.charts.length, 0)} charts`);
  const p = await get(`/api/performance?env=${env}&minutes=60`);
  const t = p.json.total;
  check(`performance ${env}`, p.status === 200 && p.json.source !== "none" && t && t.rps > 0 && t.p50 <= t.p90 && t.p90 <= t.p99, `source ${p.json.source}, rps ${t?.rps}, avg ${t?.avg}, p50 ${t?.p50}, p90 ${t?.p90}, p99 ${t?.p99}, 5xx ${t?.errPct}%, ${p.ms}ms`);
  const svcRps = (p.json.targets ?? []).reduce((a, v) => a + (v.rps ?? 0), 0);
  check(`performance ${env}: services add up to the total`, Math.abs(svcRps - t?.rps) <= Math.max(1, t?.rps * 0.05), `${svcRps.toFixed(1)} vs ${t?.rps}`);
  const a = await get(`/api/activity?env=${env}`);
  check(`activity ${env}`, a.status === 200 && a.json.items?.length > 0 && !a.json.items.some((i) => i.kind === "ecs"), `${a.json.items?.length} items`);
  if (env === "production") check("activity: the rolled-back deployment is one row", a.json.items.some((i) => i.kind === "deploy" && i.title.startsWith("Rolled back")));
}
check("activity: every ECS event on request", (await get("/api/activity?env=production&events=all")).json.items?.some((i) => i.kind === "ecs"));
check("activity: nothing is missing from the history of a quiet week", (await get("/api/activity?env=staging&range=7d")).json.history?.length === 0);
const week = (await get("/api/activity?env=staging&range=7d")).json.items ?? [];
check("activity: every deploy run of the simulated account has its ECS deployment", !week.some((i) => /no matching ECS deployment/.test(i.title)));
// A range nobody can answer is refused, never replaced by another one.
const badRanges = ["minutes=999999", `from=${new Date(Date.now() - 1000).toISOString()}&to=${new Date(Date.now() - 3600e3).toISOString()}`];
for (const path of ["/api/performance?env=production", "/api/observability?env=production", `/api/metrics?env=production&key=${enc(lb.key)}`, "/api/activity?env=production"])
  check(`${path.split("?")[0]}: over 30 days, or an end before its start, is refused`, (await Promise.all(badRanges.map((r) => get(`${path}&${r}`)))).every((r) => r.status === 400));
const month = await get("/api/performance?env=production&minutes=43200");
check("performance: 30 days by the hour", month.status === 200 && month.json.window?.period === 3600, `${month.ms}ms`);
const shares = (await get("/api/performance?env=production&range=24h")).json.total;
check("performance: the share of 4xx responses is one", shares?.err4xxPct >= 0 && shares.err4xxPct <= 100, `${shares?.err4xxPct}%`);
const caddyMonth = (await get("/api/performance?env=staging&range=30d")).json;
check("performance: a log kept for less than the range says so, and from when it counts", caddyMonth.freshness?.completeness === "partial" && /keeps 7 days/.test(caddyMonth.freshness.notes?.join() ?? "") && caddyMonth.since > caddyMonth.window.start, JSON.stringify(caddyMonth.freshness));
const caddyDay = (await get("/api/performance?env=staging&range=6h")).json;
check("performance: a range the log covers is complete", caddyDay.freshness?.completeness === "complete" && caddyDay.since === undefined, JSON.stringify(caddyDay.freshness));
const rel = await get("/api/releases");
check("releases: promotion chain per service", rel.status === 200 && rel.json.items?.length > 0 && rel.json.items.every((r) => r.stages.length >= 1 && r.steps.length === Math.max(0, r.stages.length - 1)), rel.json.items?.map((r) => `${r.service}:${r.stages.map((s) => s.env).join("→")}:${r.steps.map((x) => x.aheadBy ?? "?").join(",")}`).join(" "));

check("releases: every environment could be read", rel.json.unread?.length === 0 && rel.json.freshness?.completeness === "complete", JSON.stringify(rel.json.freshness));

// --- logs
const tail = await get("/api/logs/tail?env=staging&services=api,worker&limit=2000");
check("logs tail (2 services merged)", tail.status === 200 && tail.json.lines.length > 0 && tail.json.cursor && new Set(tail.json.sources.map((x) => x.service)).size === 2, `${tail.json.lines.length} lines, ${tail.json.sources.length} sources, ${tail.ms}ms`);
check("logs tail is time-ordered", tail.json.lines.every((l, i, a) => i === 0 || a[i - 1][0] <= l[0]));
const next = await get(`/api/logs/tail?env=staging&services=api,worker&cursor=${enc(tail.json.cursor)}`);
// The last half minute is read again on purpose, for lines that reached CloudWatch late; the page drops what it has.
check("logs tail follows its cursor", next.status === 200 && next.json.cursor && next.json.lines.every((l) => l[0] >= tail.json.lines.at(-1)[0] - 60e3), `${next.json.lines.length} lines`);
check("logs tail has an older cursor", !!tail.json.older);
let oldest = tail.json.lines[0][0], cur = tail.json.older, pages = 0, gapFree = true;
for (; cur && pages < 3; pages++) {
  const older = await get(`/api/logs/older?env=staging&services=api,worker&cursor=${enc(cur)}&limit=2000`);
  const ls = older.json.lines;
  // A page without lines is fine as long as it says where to go on.
  if (older.status !== 200 || (!ls.length && !older.json.older) || !ls.every((l, i) => l[0] < oldest && (i === 0 || ls[i - 1][0] <= l[0]))) gapFree = false;
  if (ls.length) oldest = ls[0][0];
  cur = older.json.older;
}
check("logs older: 3 pages, each strictly older and time-ordered", gapFree && pages === 3, `back to ${new Date(oldest).toISOString()}`);
const logged = (await get("/api/logs/services?env=production")).json;
check("the Logs page's services come with a name and a state, and the console's own is marked", logged.some((s) => s.id === "api" && s.name && s.state) && logged.filter((s) => s.self).length === 1, JSON.stringify(logged).slice(0, 200));
check("log services name the containers of a service with several", logged.find((s) => s.id === "billing")?.containers?.map((c) => c.name).sort().join() === "app,pdf");
check("log services of an unknown env is 404", (await get("/api/logs/services?env=dev")).status === 404);
check("logs for an unknown service is 400", (await get("/api/logs/tail?env=staging&services=../../etc")).status === 400);
const now = Date.now();
const asked = () => new URLSearchParams({ env: "staging", services: "worker", q: '"batch committed"', from: now - 3600e3, to: now });
const found = await settled("/api/logs/range", asked());
check("logs over a range: the newest matches and how many there are", found.status === 200 && found.json.lines?.length > 0 && found.json.matched >= found.json.lines.length && found.json.lines.every((l) => l[2].includes("batch committed")), `${found.json.lines?.length} of ${found.json.matched} lines`);
const bars = await settled("/api/logs/histogram", asked());
check("logs histogram counts the same lines", bars.status === 200 && bars.json.matched === found.json.matched && bars.json.bins.flatMap((b) => b[1]).reduce((a, n) => a + n, 0) === bars.json.matched, `${bars.json.bins?.length} bars, ${bars.json.matched} lines`);
check("logs over a range: a broken filter and a range over 30 days are refused", (await get("/api/logs/range?env=staging&services=worker&q=(a")).status === 400 && (await get("/api/logs/range?env=staging&services=worker&range=90d")).status === 400);
const pat = await post("/api/ops/logs.search", { input: { env: "staging", services: ["worker"], query: "?ERROR ?WARN", mode: "pattern" } });
check("ops logs.search takes a CloudWatch pattern", pat.status === 200 && pat.json.result?.lines?.length > 0, pat.json.error ?? `${pat.json.result?.lines?.length} lines`);
const lambdaLogs = (await get("/api/inventory")).json.resources?.find((r) => r.name === "/aws/lambda/acme-production-thumbnailer")?.key;
const ofGroup = await get(`/api/logs/tail?group=${enc(lambdaLogs)}`);
check("logs of any log group in the inventory", ofGroup.status === 200 && ofGroup.json.lines?.length > 0, ofGroup.json.error ?? `${ofGroup.json.lines?.length} lines`);
check("logs of a log group that isn't in the inventory is 404", (await get(`/api/logs/tail?group=${enc(`${lambdaLogs}-nope`)}`)).status === 404);
const at = tail.json.lines.findLastIndex((l) => tail.json.sources[l[1]].service === "api");
const [ts, from, text] = tail.json.lines[at];
const copy = tail.json.lines.slice(0, at).filter((l) => l[0] === ts && l[1] === from && l[2] === text).length;
const ctx = await get(`/api/logs/context?env=staging&service=api&stream=${enc(tail.json.sources[from].stream)}&ts=${ts}&hash=${lineHash(text)}&copy=${copy}`);
const anchored = ctx.json.lines?.[ctx.json.anchor];
check("logs context starts from the exact line", ctx.status === 200 && anchored?.[0] === ts && anchored[2] === text && ctx.json.lines.length > 1, `${ctx.json.lines?.length} lines around`);
const ins = await post("/api/logs/insights", { env: "staging", services: ["api"], query: "stats count(*) as n by bin(5m)", start: now - 3600e3, end: now });
check("insights start", ins.status === 200 && ins.json.id, ins.json.id);
let res;
for (let i = 0; i < 20; i++) {
  res = await get(`/api/logs/insights/${ins.json.id}`);
  if (!["Scheduled", "Running"].includes(res.json.status)) break;
  await new Promise((r) => setTimeout(r, 500));
}
check("insights results", res.json.status === "Complete" && res.json.rows.length > 0, `${res.json.rows.length} rows`);
const insDays = (n) => post("/api/logs/insights", { env: "staging", services: ["api"], query: "stats count(*) as n", start: now - n * 86400e3, end: now });
check("insights: 8 days are fine, over 30 are refused", (await insDays(8)).status === 200 && (await insDays(31)).status === 400);
check("insights: a query CloudWatch refuses is a 400 that says why", await post("/api/logs/insights", { env: "staging", services: ["api"], query: "fields @message | dedup x", start: now - 3600e3, end: now }).then((r) => r.status === 400 && typeof r.json.error === "string"));

// --- revisions, events, actions
const revs = (await get("/api/services/production/api/revisions")).json;
check("revisions", revs.length > 1 && revs.filter((r) => r.live).length === 1, `${revs.length} revisions`);
check("revisions: each but the live one says what differs from it", revs.every((r) => (r.live ? r.diff === undefined : typeof r.diff?.image === "boolean" && ["otherImages", "added", "removed", "changed"].every((k) => Array.isArray(r.diff[k])))));
check("revisions: only the last of a cut list says there are older ones", revs.length <= 30 && revs.slice(0, -1).every((r) => !r.older));
check("events", (await get("/api/services/staging/api/events")).status === 200);
const A = (env, s, b) => post(`/api/services/${env}/${s}/actions`, b);
check("action: unknown field refused", (await A("staging", "api", { action: "restart", confirm: "yes", desiredCount: 5 })).status === 400);
check("action: wrong confirm refused", (await A("staging", "api", { action: "restart", confirm: "no" })).status === 400);
check("action: production restart needs the service name", (await A("production", "api", { action: "restart", confirm: "yes", reason: "smoke" })).status === 400);
check("action: production restart needs a reason", (await A("production", "api", { action: "restart", confirm: "api" })).status === 400);
check("action: console never acts on itself", (await A("production", "deployment-console", { action: "restart", confirm: "deployment-console", reason: "smoke" })).status === 403);
const expired = revs.find((r) => !r.imagePresent);
if (expired) check("action: expired image cannot be selected", (await A("production", "api", { action: "switch", revisionArn: expired.arn, confirm: expired.sha?.slice(0, 7), reason: "smoke" })).status >= 400);
const mig = revs.find((r) => !r.live && r.imagePresent && r.migrations);
if (mig) check("action: migration rollback needs acknowledgement", (await A("production", "api", { action: "switch", revisionArn: mig.arn, confirm: mig.sha?.slice(0, 7), reason: "smoke" })).status === 400);
const restartable = ov.staging.services.find((s) => s.state === "UP" && s.id !== "deployment-console" && s.actions?.some((x) => x.name === "restart" && x.enabled));
if (restartable) {
  const r = await A("staging", restartable.id, { action: "restart", confirm: "yes" });
  check(`action: staging restart ${restartable.id} accepted`, r.status === 202 && r.json.operationId && r.json.verification === "accepted", JSON.stringify(r.json));
  check("action: second restart while rolling out is refused", (await A("staging", restartable.id, { action: "restart", confirm: "yes" })).status === 409);
  // "AWS accepted" is not done: the sampler marks the operation verified once the service is steady again (~1 min).
  let verification;
  const states = new Set();
  for (const until = Date.now() + 150_000; Date.now() < until; await new Promise((res) => setTimeout(res, 3000))) {
    const now = (await get("/api/overview?env=staging")).json.services?.find((s) => s.id === restartable.id);
    if (now) states.add(now.state);
    const op = now?.operations?.find((o) => o.id === r.json.operationId);
    verification = op?.verification;
    if (verification === "verified" || verification === "failed") break;
  }
  check("action: the staging restart is verified by the sampler", verification === "verified", String(verification));
  const named = (await get("/api/activity?env=staging&range=7d")).json.items?.filter((i) => i.kind === "action") ?? [];
  check("activity: actions are named in the words of the buttons", named.length > 0 && !named.some((i) => /^(services|env|provision)\./.test(i.title)), named[0]?.title);
  check("action: a restart that goes well never shows as a problem", ![...states].some((x) => x === "DOWN" || x === "DEGRADED"), [...states].join(" "));
}
const hostId = ov.staging.infra.find((x) => x.kind === "box")?.id;
check("power: wrong confirm refused", (await post("/api/infra/box", { env: "staging", kind: "host", id: hostId, action: "stop", confirm: "nope" })).status === 400);
check("power: disabled on a protected env", (await post("/api/infra/box", { env: "production", kind: "database", id: "acme-production-pg", action: "stop", confirm: "yes" })).status === 403);
check("power: database outside the env is 404", (await post("/api/infra/box", { env: "staging", kind: "database", id: "acme-production-pg", action: "stop", confirm: "yes" })).status === 404);

// Mutating checks need a service at rest: a rollout from an earlier run (or someone else) makes guards answer 409.
async function atRest(env, id, ms = 120_000) {
  for (const until = Date.now() + ms; Date.now() < until; await new Promise((r) => setTimeout(r, 2000))) {
    const s = (await get(`/api/overview?env=${env}`)).json.services?.find((x) => x.id === id);
    if (s && s.state !== "DEPLOYING") return true;
  }
  return false;
}

// --- environment variables
await atRest("staging", "worker");
const VURL = (env, svc) => `/api/services/${env}/${svc}/variables`;
const vl = await get(VURL("staging", "worker"));
check("variables: list has names + sources, no values", vl.status === 200 && vl.json.vars.length > 0 && !JSON.stringify(vl.json).includes("pg-worker-staging-pass"), `${vl.json.vars?.length} vars, sources ${[...new Set(vl.json.vars?.map((v) => v.source))].join("/")}`);
const vr = await post(`${VURL("staging", "worker")}/reveal`, {});
check("variables: reveal returns values (audited)", vr.status === 200 && vr.json.values.some((v) => v.name === "DATABASE_URL" && v.value?.startsWith("postgres://")));
const vput = (env, svc, b) => call("PUT", VURL(env, svc), b);
check("variables: stale revision refused", (await vput("staging", "worker", { revision: "arn:stale", confirm: "yes", changes: { plain: [{ container: "worker", set: { X: "1" } }] } })).status === 409);
check("variables: invalid name refused", (await vput("staging", "worker", { revision: vl.json.revision, confirm: "yes", changes: { plain: [{ container: "worker", set: { "1BAD": "x" } }] } })).status === 400);
const pv = await get(VURL("production", "worker"));
check("variables: protected env needs a reason", (await vput("production", "worker", { revision: pv.json.revision, confirm: "worker", changes: { plain: [{ container: "worker", set: { SMOKE: "1" } }] } })).status === 400);
check("variables: the console never edits itself", (await vput("production", "deployment-console", { revision: (await get(VURL("production", "deployment-console"))).json.revision, confirm: "deployment-console", reason: "smoke", changes: { plain: [{ container: "deployment-console", set: { X: "1" } }] } })).status === 409);
check("variables: the console never reveals its own variables", (await post(`${VURL("production", "deployment-console")}/reveal`, {})).status === 403);
const flag = `on-${now}`; // another one each run, so the revision before always differs
const sv = await vput("staging", "worker", { revision: vl.json.revision, confirm: "yes", changes: { plain: [{ container: "worker", set: { SMOKE_FLAG: flag } }] } });
check("variables: plain change registers a new revision and deploys", sv.status === 202 && /:\d+$/.test(sv.json.revision ?? "") && sv.json.revision !== vl.json.revision, sv.json.revision?.split("/").pop());
check("variables: a second change during the rollout is refused", (await vput("staging", "worker", { revision: sv.json.revision, confirm: "yes", changes: { plain: [{ container: "worker", set: { Y: "1" } }] } })).status === 409);
const saved = async () => (await get("/api/overview?env=staging")).json.services?.find((s) => s.id === "worker")?.operations?.find((o) => o.id === sv.json.operationId);
let save;
for (const until = Date.now() + 150_000; Date.now() < until; await new Promise((r) => setTimeout(r, 3000))) {
  save = await saved();
  if (save?.verification === "verified" || save?.verification === "failed") break;
}
check("variables: the save is followed until its revision runs", save?.action === "env.update" && save.verification === "verified", `${save?.action} ${save?.verification}`);
const after = (await get("/api/services/staging/worker/revisions")).json;
const before = after.find?.((r) => r.arn === vl.json.revision)?.diff;
check("revisions: the one before the save names the variable, and no value leaves the server", [...(before?.changed ?? []), ...(before?.removed ?? [])].includes("SMOKE_FLAG") && !JSON.stringify(after).includes(flag), JSON.stringify(before ?? null));

// --- CI
const repo = "acme/jobs";
const runs = await get(`/api/ci/runs?repo=${enc(repo)}`);
check("ci runs", runs.status === 200 && runs.json.length > 0, `${runs.json.length} runs`);
check("ci runs: by status", (await get(`/api/ci/runs?repo=${enc(repo)}&status=failure`)).json.every?.((r) => r.conclusion === "failure") && (await get(`/api/ci/runs?repo=${enc(repo)}&status=nope`)).status === 400);
check("ci: unknown repo refused", (await get("/api/ci/runs?repo=someone/else")).status === 400);
const done = runs.json.find((r) => r.status === "completed");
const det = await get(`/api/ci/runs/${done.id}?repo=${enc(repo)}`);
check("ci run detail", det.status === 200 && det.json.jobs.length > 0 && det.json.jobs[0].steps.length > 0, `${det.json.jobs.length} jobs, tests ${det.json.tests ? `${det.json.tests.total} (${det.json.tests.failed} failed)` : "none"}`);
const log = await get(`/api/ci/jobs/${det.json.jobs[0].id}/log?repo=${enc(repo)}`);
check("ci job log", log.status === 200 && (log.json.text ?? log.json.lines ?? "").length > 0);
check("ci rerun: wrong confirm refused", (await post(`/api/ci/runs/${done.id}/rerun?repo=${enc(repo)}`, { confirm: "nah" })).status === 400);
const prodDeploy = runs.json.find((r) => r.status === "completed" && r.workflow === "deploy" && r.branch === "main");
if (prodDeploy) check("ci rerun: main-branch deploy needs 'production' + reason", (await post(`/api/ci/runs/${prodDeploy.id}/rerun?repo=${enc(repo)}`, { confirm: "production" })).status === 400);

// --- audit: the accepted restart is one row (its intent and its result)
const audit = await get("/api/audit?limit=50");
check("audit", audit.status === 200 && (!restartable || audit.json.rows.some((o) => o.target?.includes(restartable.id) && o.entries.some((e) => e.phase === "intent"))), `${audit.json.rows?.length} actions`);
check("audit: a cursor nobody issued is refused", (await get("/api/audit?cursor=nope")).status === 400);

// --- costs (operator+): Cost Explorer snapshot (simulated) + list-price estimate
const costs = await get("/api/costs");
check("costs: spend + estimate", costs.status === 200 && costs.json.actual?.status === "ok" && costs.json.estimate?.envs?.length >= 2, `MTD ${costs.json.actual?.monthToDate?.toFixed?.(0) ?? "?"}, ${costs.json.actual?.anomalies?.length ?? 0} anomalies`);
await post("/api/costs/refresh", {});
check("costs: refresh is rate-limited", (await post("/api/costs/refresh", {})).status === 429);

// --- create & scale: dry runs, refusals, then a full create → delete round trip on staging (0 tasks)
await atRest("staging", "api");
const P = (action, b) => post(`/api/provision/${action}`, b);
const cloneBody = { env: "staging", sourceEnv: "staging", source: "api", name: "smoke-copy", desired: 0 };
const plan = await P("clone", { ...cloneBody, dryRun: true });
check("provision: clone dry run returns a plan", plan.status === 200 && plan.json.summary && plan.json.confirm?.expected, plan.json.summary);
check("provision: nothing created by a dry run", !(await get("/api/overview?env=staging")).json.services.some((x) => x.id === "smoke-copy"));
check("provision: never copies out of a protected env", [400, 403, 409].includes((await P("clone", { ...cloneBody, sourceEnv: "production", dryRun: true })).status));
check("provision: never deletes what it didn't create", [403, 409].includes((await P("delete-service", { env: "staging", service: "api", confirm: "api", reason: "smoke" })).status));
check("provision: scale above the cap refused", (await P("scale", { env: "staging", service: "api", desired: 999, dryRun: true })).status === 400);
const made = await P("clone", { ...cloneBody, confirm: plan.json.confirm?.expected, reason: "smoke" });
check("provision: clone creates the service", made.status === 202 && typeof made.json.operationId === "string", made.json.error ?? "");
check("provision: the copy shows in the overview", (await get("/api/overview?env=staging")).json.services.some((x) => x.id === "smoke-copy"));
const del = await P("delete-service", { env: "staging", service: "smoke-copy", confirm: "smoke-copy", reason: "smoke cleanup" });
check("provision: console-created service can be deleted", del.status === 202, del.json.error ?? "");

// --- a new service from an image: staging is host-networked (nothing to borrow subnets from), and production is only
// ever planned or refused here. The full create → delete round trip runs in src/lib/provision.test.ts.
const imgs = (await get("/api/provision/images?env=production")).json;
check("provision: the new-service form lists the region's ECR repositories", imgs.repositories?.length > 0, `${imgs.repositories?.length ?? 0} repositories`);
const repo0 = imgs.repositories?.find((x) => x.name.endsWith("storefront-api")) ?? imgs.repositories?.[0];
const tags0 = repo0 ? (await get(`/api/provision/images?env=production&repository=${enc(repo0.name)}`)).json : {};
check("provision: and a repository's newest tags", tags0.tags?.length > 0 && tags0.tags.every((t, i, a) => !i || (a[i - 1].pushedAt ?? 0) >= (t.pushedAt ?? 0)), `${tags0.tags?.length ?? 0} tags, newest ${tags0.tags?.[0]?.tag}`);
check("provision: an ECR repository that isn't there is refused", (await get("/api/provision/images?env=production&repository=acme/nothing-here")).status === 404);
const newBody = { env: "production", name: "smoke-new", image: `${repo0?.uri}:${tags0.tags?.[0]?.tag}`, port: 8080, desired: 0 };
const np = await P("create", { ...newBody, dryRun: true });
check(
  "provision: a new service's plan has its own security group, a borrowed network and a typed confirmation",
  np.status === 200 && np.json.changes?.some((c) => c.startsWith("Create security group acme-production-smoke-new")) && np.json.changes?.some((c) => /No task role/.test(c)) && np.json.confirm?.expected === "smoke-new" && np.json.confirm?.needReason === true,
  np.json.error ?? np.json.summary,
);
check("provision: a new service in production without a reason is refused", (await P("create", { ...newBody, confirm: "smoke-new" })).status === 400);
check("provision: nothing created by refused or planned new services", !(await get("/api/overview?env=production")).json.services.some((x) => x.id === "smoke-new"));
check("provision: a new service needs a service with awsvpc networking to borrow from", (await P("create", { ...newBody, env: "staging", dryRun: true })).status === 409);
check("provision: unknown fields in a new service are refused", (await P("create", { ...newBody, taskRoleArn: "arn:aws:iam::123456789012:role/admin", dryRun: true })).status === 400);
const pinfo = (await get("/api/provision?env=production&groups=1")).json;
check("provision: info says where a new service borrows from, and lists left-behind groups", pinfo.donor?.ok === true && Array.isArray(pinfo.groups), `donor ${pinfo.donor?.donor}, ${pinfo.groups?.length} left`);
check("provision: a security group the console didn't make is never deleted", [403, 404].includes((await P("delete-security-group", { env: "staging", id: "sg-0123456789abcdef0", confirm: "sg-0123456789abcdef0", reason: "smoke" })).status));

// --- agents & API: operations, tokens, approvals, MCP
const opsList = await get("/api/ops");
check("ops: catalog", opsList.status === 200 && opsList.json.operations.length >= 30, `${opsList.json.operations?.length} operations`);
check("ops: tool definitions for Anthropic", (await get("/api/ops?format=anthropic")).json.tools?.every((t) => t.name && t.input_schema));
const st = await post("/api/ops/envs.status", { input: { env: "staging" } });
check("ops: envs.status for a person", st.status === 200 && st.json.result, "");
check("ops: invalid input lists problems", (await post("/api/ops/envs.status", { input: {} })).json.problems?.length > 0);
const tok = await post("/api/tokens", { name: "smoke", mode: "propose", role: "operator", expiresInDays: 7 });
check("tokens: create (shown once)", tok.status === 201 && tok.json.token?.startsWith("dc_"));
const B = { "content-type": "application/json", authorization: `Bearer ${tok.json.token}` };
const bearer = (method, path, body) => call(method, path, body, B).then((r) => r);
const bget = (path) => fetch(BASE + path, { headers: { authorization: B.authorization } }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
check("tokens: bearer reaches the operations API", (await bget("/api/ops")).status === 200);
check("tokens: bearer can't reach other routes", (await bget("/api/overview?env=staging")).status === 403 && (await bget("/api/tokens")).status === 403);
if (restartable) {
  const ask = await bearer("POST", "/api/ops/services.restart", { input: { env: "staging", service: restartable.id, confirm: "yes" } });
  check("tokens: propose mode turns a change into an approval", ask.status === 202 && ask.json.approval?.status === "pending");
  check("tokens: a token can't decide approvals", (await bearer("POST", `/api/approvals/${ask.json.approval?.id}`, { decision: "approve" })).status === 403);
  const rej = await post(`/api/approvals/${ask.json.approval?.id}`, { decision: "reject", reason: "smoke" });
  check("approvals: a person rejects", rej.status === 200 && rej.json.approval?.status === "rejected", rej.json.error ?? "");
}
const init = await bearer("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } });
check("mcp: initialize", init.status === 200 && init.json.result?.capabilities?.tools !== undefined, init.json.result?.protocolVersion);
const tl = await bearer("POST", "/api/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
check("mcp: tools/list", tl.json.result?.tools?.length > 10, `${tl.json.result?.tools?.length} tools`);
const big = Array.from({ length: 21 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" }));
check("mcp: batches over 20 messages are refused", (await bearer("POST", "/api/mcp", big)).status === 400);
const cmd = await bearer("POST", "/api/ops/tasks.run", { input: { env: "staging", service: "worker", command: ["echo", "hi"], confirm: "yes" } });
check("tokens: a one-off task with a command always waits for a person", cmd.status === 202 && cmd.json.approval?.risk === "danger", cmd.json.error ?? "");
if (cmd.json.approval?.id) await post(`/api/approvals/${cmd.json.approval.id}`, { decision: "reject", reason: "smoke" });
if (restartable) {
  await atRest("staging", restartable.id);
  const ask2 = await bearer("POST", "/api/ops/services.restart", { input: { env: "staging", service: restartable.id, confirm: "yes" } });
  const ok2 = await post(`/api/approvals/${ask2.json.approval?.id}`, { decision: "approve", confirm: "not-the-text" });
  check("approvals: a stray confirmation on a one-click request doesn't use it up", ok2.status === 200 && ok2.json.approval?.status === "done", ok2.json.error ?? ok2.json.approval?.status);
}
check("tokens: revoke", (await call("DELETE", `/api/tokens/${tok.json.item?.id}`)).status === 200);
check("tokens: revoked token is refused", (await bget("/api/ops")).status === 401);

// --- hardening regressions
check("unknown API routes answer JSON 404", await fetch(BASE + "/api/nope").then(async (r) => r.status === 404 && (await r.json()).error));
check("audit limit is clamped, not a 502", (await get("/api/audit?limit=1.5")).status === 200 && (await get("/api/audit?limit=-5")).json.rows.length <= 200);
check("responses carry a Content-Security-Policy", (await fetch(BASE + "/login")).headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));
check("integrations never reach cloud metadata", /link-local/.test((await post("/api/integrations/webhook/test", { config: { url: "http://169.254.169.254/latest/meta-data/", secret: "smoke" } })).json.error ?? ""));
check("ci rerun: failedOnly must be a boolean", (await post(`/api/ci/runs/${done.id}/rerun?repo=${enc(repo)}`, { failedOnly: "false", confirm: "yes" })).status === 400);
const vfile = (await get(VURL("staging", "api"))).json;
const fileRef = vfile.files?.[0];
if (fileRef) check("variables: a line break in an env-file value is refused", (await vput("staging", "api", { revision: vfile.revision, confirm: "yes", changes: { files: [{ container: fileRef.container, file: fileRef.file, set: { SMOKE_X: "a\nECS_EVIL=1" } }] } })).status === 400);
check("variables: two entries for one container are refused", (await vput("staging", "api", { revision: vfile.revision, confirm: "yes", changes: { plain: [{ container: "api", set: { A: "1" } }, { container: "api", set: { B: "2" } }] } })).status === 400);
check("provision: any dryRun value but false plans instead of running", (await P("clone", { ...cloneBody, name: "smoke-dry", dryRun: "yes", confirm: "yes" })).status === 200 && !(await get("/api/overview?env=staging")).json.services.some((x) => x.id === "smoke-dry"));

// --- feature suites: each scripts/smoke.d/<area>.mjs exports `default async ({ get, post, call, check, BASE, atRest, settled })`
import { readdir } from "node:fs/promises";
for (const f of (await readdir(new URL("./smoke.d/", import.meta.url)).catch(() => [])).filter((x) => x.endsWith(".mjs")).sort()) {
  const suite = (await import(new URL(`./smoke.d/${f}`, import.meta.url).href)).default;
  await suite({ get, post, call, check, BASE, atRest, settled });
}

// --- pages render
// /map?view=table answers 200 too: it redirects to /resources in the browser, after hydration.
for (const p of ["/", "/map", "/notes", "/docs", "/metrics", "/logs", "/ci", "/activity", "/releases", "/costs", "/audit", "/automation", "/assistant", "/resources", "/map?view=table", "/settings", "/settings/aws", "/settings/interface", "/settings/account", "/settings/environments", "/settings/permissions", "/settings/users", "/settings/integrations"]) {
  const r = await fetch(BASE + p);
  check(`page ${p}`, r.status === 200);
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
