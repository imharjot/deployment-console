import { test } from "node:test";
import assert from "node:assert/strict";
import { ALWAYS, NEVER } from "./logplan.ts";
import { groupTarget, hiddenPlaces, insightsScope, scopedQuery, scopeTargets, serviceClause, serviceLogs, sourceOf, targetOf, type LoggedService, type Target } from "./log-targets.ts";
import type { RawContainer } from "./types.ts";

const R = "us-east-1";
const c = (name: string, o: Partial<RawContainer> = {}): RawContainer => ({ name, image: "acme/x", essential: true, ports: [], envHosts: [], ...o });
const svc = (id: string, group: string, prefix: string | undefined, o: Partial<LoggedService> = {}): LoggedService => ({ id, logs: [{ container: id, group, prefix }], ...o });
const scope = (list: LoggedService[], v: string) => scopeTargets(list, v, R, hiddenPlaces(list, R));

test("every awslogs container of a service is read, the main one first; one on another driver is named with the reason", () => {
  const { logs, unread } = serviceLogs([
    c("proxy", { logDriver: "awsfirelens" }), c("pdf", { logGroup: "/acme/pdf", logStreamPrefix: "ecs", logRegion: "eu-west-1" }), c("app", { logGroup: "/acme/app", logStreamPrefix: "ecs" }), c("init"),
  ], "app");
  assert.deepEqual(logs, [{ container: "app", group: "/acme/app", prefix: "ecs/app/" }, { container: "pdf", group: "/acme/pdf", prefix: "ecs/pdf/", region: "eu-west-1" }]);
  assert.deepEqual(unread?.map((u) => u.container), ["proxy", "init"]);
  assert.match(unread![0].why, /awsfirelens/);
  assert.match(unread![1].why, /awslogs/);
  assert.deepEqual(serviceLogs([]), {});

  const s: LoggedService[] = [{ id: "billing", logs, unread }];
  const all = scope(s, "billing");
  assert.deepEqual(all.targets.map((t) => [t.container, t.region]), [["app", R], ["pdf", "eu-west-1"]]);
  assert.deepEqual(all.problems.map((p) => p.container), ["proxy", "init"]);
  assert.deepEqual(scope(s, "billing/pdf").targets.map((t) => t.container), ["pdf"]);
  assert.throws(() => scope(s, "billing/proxy"), /awsfirelens/);
  assert.throws(() => scope(s, "nope"), /unknown service/);
  assert.throws(() => scope(s, ""), /unknown service/);
});

test("a hidden service's lines are never read: by name, through a shared group, or through a shared prefix", () => {
  const list = [
    svc("api", "/shared", "ecs/api/"), svc("secret", "/shared", "ecs/secret/", { hidden: true }), svc("loose", "/shared", undefined),
    svc("twin", "/other", "ecs/app/"), svc("ghost", "/other", "ecs/app/", { hidden: true }),
  ];
  assert.throws(() => scope(list, "secret"), /unknown service/);
  assert.throws(() => scope(list, "loose"), /hidden service/);
  assert.throws(() => scope(list, "twin"), /hidden service/, "same group and same prefix: their lines can't be told apart");
  const all = scope(list, "all");
  assert.deepEqual(all.targets.map((t) => t.service), ["api"]);
  assert.deepEqual(all.problems.map((p) => [p.service, /hidden service writes to the same log group/.test(p.message)]), [["loose", true], ["twin", true]], "what is left out is named");
  const hidden = hiddenPlaces(list, R);
  assert.throws(() => groupTarget({ name: "/shared", region: R }, hidden), /hidden/);
  assert.equal(groupTarget({ name: "/shared", region: "eu-west-1" }, hidden).group, "/shared", "another region's group of that name");
});

test("two services that write to one place are read once, under both names", () => {
  const { targets } = scope([svc("api", "/app", undefined), svc("worker", "/app", undefined)], "all");
  assert.deepEqual(targets, [{ service: "api, worker", region: R, group: "/app", prefix: undefined }]);
});

test("lines belong to the service whose place they came from, also when both containers are called app", () => {
  const targets: Target[] = [
    { service: "billing", container: "app", region: R, group: "/billing", prefix: "ecs/app/" }, { service: "console", container: "app", region: R, group: "/console", prefix: "ecs/app/" },
  ];
  assert.equal(targetOf(targets, "/console", "ecs/app/abc")?.service, "console");
  assert.equal(targetOf(targets, "/console", "cron/abc"), undefined);
  assert.deepEqual(sourceOf(targets[0], "ecs/app/0123"), { service: "billing", container: "app", task: "0123", group: "/billing", stream: "ecs/app/0123" });
});

test("a query is kept to each group's own streams, and skips that only when it reads whole groups", () => {
  const a: Target = { service: "a", region: R, group: "/ecs/a.b", prefix: "ecs/a/" }, b: Target = { service: "b", region: R, group: "/b" };
  assert.equal(insightsScope([b]), undefined);
  assert.equal(insightsScope([a]), "(@log like /:\\/ecs\\/a\\.b$/ and @logStream like /^ecs\\/a\\//)");
  assert.equal(insightsScope([a, b]), "(@log like /:\\/ecs\\/a\\.b$/ and @logStream like /^ecs\\/a\\//) or @log like /:\\/b$/");
  assert.match(insightsScope([a, { ...a, service: "c", prefix: "ecs/c/" }])!, /\^\(ecs\\\/a\\\/\|ecs\\\/c\\\/\)/);
  assert.equal(serviceClause([a, b])(() => true), ALWAYS);
  assert.equal(serviceClause([a, b])(() => false), NEVER);
  assert.match(serviceClause([a, b])((s) => s === "b"), /^\(@log like/);
});

test("a query someone writes is kept to the chosen log groups and to the millisecond of the range", () => {
  const a: Target = { service: "a", region: R, group: "/ecs/a", prefix: "ecs/a/" }, b: Target = { service: "b", region: R, group: "/b" };
  const w = { from: 1_000, to: 61_500 }, bound = "filter toMillis(@timestamp) >= 1000 and toMillis(@timestamp) <= 61500";
  assert.equal(scopedQuery([b], "stats count(*)", w), `${bound}\n| stats count(*)`);
  assert.match(scopedQuery([a], "stats count(*)", w), /^filter \(@log .*\n\| filter toMillis.*\n\| stats count/);
  for (const q of [
    "SOURCE logGroups(namePrefix: ['/'])", "SOURCE # x\n logGroups(namePrefix: ['/'])", "SOURCE anything", "# x\nsource\t`/secret`", "source#x\r'/secret'",
    "filter x in (source '/secret' | fields y)", "filter x in (SOURCE # a\n# b\n \"/secret\" | fields y)", "filter x in ( # a\n SOURCE\n arn(1) | fields y)",
    "filter level = 30 | join type=inner left=a right=b where a.level=b.level (SOURCE # x\n '/secret') | fields b.@message",
    "fields @message\n| # x\n JOIN type=left left=a right=b where a.x=b.x (fields y)",
  ]) assert.throws(() => scopedQuery([b], q, w), { status: 400 }, q);
  for (const q of ["filter source = 'x'", "fields source, x | sort source desc", "filter (source like /x/) or (source)", "stats count(source) by source", "fields source # where it's from", "filter @message like /join source code/"])
    assert.ok(scopedQuery([b], q, w).endsWith(q), `a field may be called source: ${q}`);
});
