// What the console keeps of ECS's own short memory, and that the activity feed and the chart markers are the same
// deployments. On the simulated account, in a child process ("server-only" resolves under the react-server condition);
// again on Postgres with PG_TEST_URL.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const at = (m: string) => JSON.stringify(new URL(m, import.meta.url).href);
const scenario = `
const { getDb } = await import(${at("./db.ts")});
const C = await import(${at("./changes.ts")});
const { catalog, envInfo } = await import(${at("./discovery.ts")});
const db = await getDb();
const now = Date.now(), MIN = 60000, DAY = 864e5;
const out = {};
const env = await envInfo("production"), cat = await catalog("production");
const week = { from: now - 7 * DAY, to: Date.now() + 1000 };

// The feed and the markers, from the same rows.
const feed = await C.activity("production", week);
const { deploys } = await C.markers(env, cat, week);
const rows = feed.items.filter((i) => i.kind === "deploy");
const shown = rows.filter((i) => !/^(Deploying|Replaced)/.test(i.title)).map((i) => i.at + i.service).sort();
out.same = [shown.length > 0, JSON.stringify(shown) === JSON.stringify(deploys.map((d) => d.at + d.service).sort())];
out.unmatched = [...feed.items, ...(await C.activity("staging", week)).items].filter((i) => /no matching ECS/.test(i.title)).map((i) => i.service + " " + i.title);
out.rollback = rows.filter((i) => i.title.startsWith("Rolled back")).map((i) => [i.service, i.tone, i.events.map((e) => e.message.replace(/^\\(service [^)]+\\) /, "").replace(/ecs-svc\\/[\\w-]+/g, "ID"))]);
out.markers = deploys.filter((d) => d.kind !== "deploy").map((d) => [d.service, d.kind]);
out.raw = [feed.items.some((i) => i.kind === "ecs"), (await C.activity("production", week, { events: true })).items.some((i) => i.kind === "ecs" && /steady state/.test(i.title))];
out.notes = feed.freshness.notes ?? [];
// ECS lists every event these services ever had: nothing is missing, so nothing is said to be.
out.whole = [feed.history, (await C.markers(await envInfo("staging"), await catalog("staging"), week)).deploysNote ?? null];

// A service ECS lists 100 events of. The next time the console looks, 100 other ones: the first are still known.
const fake = { ...env, id: "fake", cluster: "acme-fake", clusterArn: "arn:aws:ecs:us-east-1:123456789012:cluster/acme-fake" };
const svc = (from, id, revision) => ({
  name: "api", deployments: [{ id: "ecs-svc/" + id, status: "PRIMARY", rolloutState: "COMPLETED", taskDefinition: "arn:aws:ecs:us-east-1:123456789012:task-definition/api:" + revision, createdAt: from, updatedAt: from + 2 * MIN }],
  taskDef: { arn: "arn:aws:ecs:us-east-1:123456789012:task-definition/api:" + revision, image: "acme/api:1a2b3c" + revision },
  events: [...Array.from({ length: 98 }, (_, i) => ({ id: id + "-" + i, at: from + (200 - i) * MIN, message: "(service api) has reached a steady state." })),
    { id: id + "-done", at: from + 2 * MIN, message: "(service api) (deployment ecs-svc/" + id + ") deployment completed." }, { id: id + "-start", at: from + 1000, message: "(service api) has started 1 tasks: (task aa)." }],
});
await C.recordServices(fake, [svc(now - 3 * DAY, "1", 7)]);
await C.recordServices(fake, [svc(now - 3 * DAY, "1", 7)]); // unchanged
const count = async () => Number((await db.get("SELECT COUNT(*) AS n FROM ecs_events WHERE cluster = ?", [fake.clusterArn])).n);
out.first = await count();
await C.recordServices(fake, [svc(now - DAY, "2", 8)]);
out.second = await count();
out.kept = (await db.all("SELECT id, revision, sha, state FROM ecs_deployments WHERE cluster = ? ORDER BY started_at", [fake.clusterArn])).map((r) => [r.id, Number(r.revision), r.sha, r.state]);
out.gap = (await db.all("SELECT id, at FROM ecs_events WHERE cluster = ? AND id LIKE 'gap:%'", [fake.clusterArn])).map((r) => Number(r.at) - now).sort((a, b) => a - b);

// A busy branch: a CI run every 40 minutes for ever, newest first, as GitHub lists them.
const { getCi } = await import(${at("./sources.ts")});
const ci = await getCi();
const runs = ci.runs;
let asked = 0;
ci.runs = async (repo, branch, limit, { to = Infinity } = {}) => {
  asked++;
  const first = Math.max(0, Math.ceil((now - to) / (40 * MIN)));
  return Array.from({ length: limit }, (_, i) => first + i).map((i) => {
    const at = new Date(now - i * 40 * MIN).toISOString();
    return { id: 1000 + i, repo, workflow: "CI", branch, sha: "abcdef0123", title: "t", actor: "bob", event: "push", status: "completed", conclusion: "success", attempt: 1, createdAt: at, updatedAt: at, url: "u" };
  });
};
const busy = async (from, to) => {
  const { items, freshness, omitted } = await C.activity("production", { from, to });
  const list = items.filter((i) => i.kind === "ci");
  return { days: (to - Math.min(...list.map((i) => i.at))) / DAY, notes: freshness.notes ?? [], omitted, deploys: items.filter((i) => i.kind === "deploy").length };
};
const { invalidate } = await import(${at("./cache.ts")});
invalidate("runs:");
out.days3 = await busy(now - 3 * DAY, now + 1000);
asked = 0;
await busy(now - 3 * DAY, now + 1000);
out.again = asked;
out.days30 = await busy(now - 30 * DAY, now + 1000);
out.past = await busy(now - 25 * DAY, now - 24 * DAY);
ci.runs = runs;
invalidate("runs:");

// History older than anything ECS still has, on a service of the environment.
await db.run("INSERT INTO ecs_events (cluster, service, id, at, message) VALUES (?, 'api', 'old', ?, '(service api) (deployment ecs-svc/old) deployment completed.')", [env.clusterArn, now - 5 * DAY + 77]);
const back = await C.activity("production", { from: now - 5 * DAY, to: now - 5 * DAY + 1000 });
out.old = back.items.filter((i) => i.id.endsWith("ecs-svc/old")).map((i) => [i.title, i.detail ?? null]);

// The database can't answer: what ECS says now is still there, and the answer says what is missing.
await db.run("DROP TABLE ecs_events");
const without = await C.activity("production", week);
out.live = without.items.filter((i) => i.kind === "deploy" && i.service === out.rollback[0][0]).length > 0;
out.partial = [without.freshness.completeness, (without.freshness.notes ?? []).some((n) => n.startsWith("older history unreadable"))];

const rel = await C.releases();
out.releases = rel.items.some((r) => r.stages.some((s) => s.deployedAt && s.revision)) && rel.items.every((r) => r.steps.length === Math.max(0, r.stages.length - 1));
await db.close?.();
console.log(JSON.stringify(out));
process.exit(0);
`;

// One environment's ECS can't be read, then none's.
const unreadable = `
const { getCloud } = await import(${at("./sources.ts")});
const C = await import(${at("./changes.ts")});
const { invalidate } = await import(${at("./cache.ts")});
const { listEnvs } = await import(${at("./discovery.ts")});
const real = new Map();
const deny = async (which) => {
  for (const region of new Set((await listEnvs()).map((e) => e.region))) {
    const cloud = await getCloud(region);
    if (!real.has(region)) real.set(region, cloud.services.bind(cloud));
    cloud.services = async (cluster, ...rest) => {
      if (which.test(cluster)) throw new Error("AccessDenied: ecs:DescribeServices");
      return real.get(region)(cluster, ...rest);
    };
  }
};
const out = {};
await deny(/production/);
const r = await C.releases();
out.one = { unread: r.unread, completeness: r.freshness.completeness, notes: r.freshness.notes, rows: r.items.map((x) => [x.stages.map((s) => s.env), x.note ?? null, x.recent?.length ?? 0]) };
await deny(/./);
invalidate("");
out.none = await C.releases().then(() => "answered", (e) => e.status + " " + e.message);
console.log(JSON.stringify(out));
process.exit(0);
`;

const run = (code: string, databaseUrl = "") => {
  const env: NodeJS.ProcessEnv = { ...process.env, CONSOLE_SOURCE: "mock", CONSOLE_SQLITE_PATH: ":memory:", DATABASE_URL: databaseUrl, CONSOLE_CONFIG: "", AUTH_MODE: "dev" };
  return JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--no-warnings", "--input-type=module", "-e", code], { encoding: "utf8", env, timeout: 120_000 }).trim().split("\n").pop()!);
};

function check(databaseUrl = "") {
  const o = run(scenario, databaseUrl);
  assert.deepEqual(o.same, [true, true], "every deployment in the feed is a marker, and the other way round");
  assert.deepEqual(o.unmatched, [], "every simulated deploy run has its ECS deployment");
  assert.equal(o.rollback.length, 1);
  assert.equal(o.rollback[0][1], "bad");
  assert.deepEqual(o.rollback[0][2].slice(-3), ["(deployment ID) deployment failed: tasks failed to start.", "rolling back to deployment ID.", "(deployment ID) deployment completed."]);
  assert.deepEqual(o.markers, [[o.rollback[0][0], "rollback"]]);
  assert.deepEqual(o.raw, [false, true], "every event only when asked for");
  assert.deepEqual(o.notes, []);
  assert.deepEqual(o.whole, [[], null]);
  assert.equal(o.first, 101, "a full list: ECS may have dropped older ones");
  assert.equal(o.second, 202, "both hundreds, and the gap between them");
  assert.deepEqual(o.kept, [["ecs-svc/1", 7, "1a2b3c7", "completed"], ["ecs-svc/2", 8, "1a2b3c8", "completed"]]);
  assert.deepEqual(o.gap, [999 - 3 * 864e5, 999 - 864e5], "just before the oldest event ECS still had, each time");
  assert.deepEqual([Math.round(o.days3.days), o.days3.notes], [3, []], "past the newest 50 runs, to the start of the range");
  assert.equal(o.again, 0, "from the cache");
  assert.ok(o.days30.notes.length > 0);
  for (const n of o.days30.notes) {
    const from = /^GitHub runs of \S+ are listed from (\d{4}-\d\d-\d\d \d\d:\d\d) UTC only$/.exec(n)?.[1];
    assert.equal(Math.round((Date.now() - Date.parse(`${from}Z`)) / 864e5), 10, `350 runs back: ${n}`);
  }
  assert.ok(o.days30.omitted > 0 && o.days30.deploys >= o.days3.deploys, "CI runs never push a deployment out of the answer");
  assert.deepEqual([Math.round(o.past.days), o.past.notes], [1, []], "a day long past is read as itself");
  assert.deepEqual(o.old, [["Deployed", null]], "nothing is claimed about a revision nobody saw");
  assert.equal(o.live, true);
  assert.deepEqual(o.partial, ["partial", true]);
  assert.equal(o.releases, true);
}

test("deployments outlive ECS's list, feed and markers agree, and a lost database costs only the history", () => check());

test("releases: an environment that can't be read is said to be, never taken for one a service doesn't run in", () => {
  const { one, none } = run(unreadable);
  assert.ok(one.unread.includes("Production"), String(one.unread));
  assert.equal(one.completeness, "partial");
  assert.ok(one.notes.some((n: string) => /^Production couldn't be read: .*AccessDenied/.test(n)), String(one.notes));
  assert.ok(one.rows.length > 0);
  for (const [stages, note, recent] of one.rows) {
    assert.ok(!stages.includes("production"));
    assert.match(note, /couldn't be read|declared workload/);
    assert.equal(recent, 0);
  }
  assert.match(none, /^502 .*AccessDenied/);
});

if (process.env.PG_TEST_URL) {
  test("the same on Postgres", async () => {
    const pg = (await import("pg")).default;
    const admin = new pg.Client({ connectionString: process.env.PG_TEST_URL });
    await admin.connect();
    const name = `changes_${process.pid}_${Date.now()}`;
    await admin.query(`CREATE DATABASE ${name}`);
    try {
      const url = new URL(process.env.PG_TEST_URL!);
      url.pathname = `/${name}`;
      check(url.href);
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    }
  });
}
