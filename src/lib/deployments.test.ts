// One row per deployment, whatever order and however many events ECS split it into.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GAP_MESSAGE, buildDeployments, deployMarkers, deploymentFacts, deploymentTitle, isProblem, mergeRuns, tookMs, type DeploymentFact } from "./deployments.ts";
import type { RawService } from "./types.ts";

const MIN = 60_000;
const T = Date.parse("2026-10-05T10:00:00Z");
let n = 0;
const ev = (at: number, text: string) => ({ id: `e${n++}`, at, message: `(service api) ${text}` });
const TG = "(target-group arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/acme-api/0123456789abcdef)";

// What ECS says during one rolling deployment, and the steady state it ends on in the same instant.
const rollout = (at: number, id: string) => [
  ev(at, "has started 1 tasks: (task 0123456789abcdef0123456789abcdef)."),
  ev(at + 40_000, `registered 1 targets in ${TG}`),
  ev(at + 70_000, "has stopped 1 running tasks: (task fedcba9876543210fedcba9876543210)."),
  ev(at + 80_000, `deregistered 1 targets in ${TG}`),
  ev(at + 80_000, "has begun draining connections on 1 tasks."),
  ev(at + 134_000, "has reached a steady state."),
  ev(at + 134_000, `(deployment ecs-svc/${id}) deployment completed.`),
];
const steady = (at: number) => ev(at, "has reached a steady state.");
const fact = (id: string, startedAt: number, o: Partial<DeploymentFact> = {}): DeploymentFact => ({ id: `ecs-svc/${id}`, startedAt, updatedAt: startedAt + 2 * MIN, state: "completed", ...o });

test("the events of a rollout are one deployment, however they are ordered; steady states and quiet days are none", () => {
  const events = [steady(T - 60 * MIN), ...rollout(T, "1"), steady(T + 360 * MIN), ...rollout(T + 400 * MIN, "2")];
  const { deployments, problems } = buildDeployments("api", events.toReversed(), []);
  assert.deepEqual(deployments.map((d) => [d.id, d.outcome, d.at - T, tookMs(d), d.events.length, d.revision ?? null, !!d.startExact]), [
    ["ecs-svc/2", "completed", 400 * MIN + 134_000, 134_000, 6, null, false],
    ["ecs-svc/1", "completed", 134_000, 134_000, 6, null, false],
  ]);
  assert.deepEqual(problems, []);
});

test("without the event that began it there is no duration; the listing's own start and revision are used when known", () => {
  const events = rollout(T, "1");
  assert.equal(tookMs(buildDeployments("api", events, []).deployments[0]), undefined, "the first event kept may not be the first there was");
  assert.equal(tookMs(buildDeployments("api", [{ id: "gap", at: T, message: GAP_MESSAGE }, ...events], []).deployments[0]), undefined);
  const [d] = buildDeployments("api", events, [fact("1", T - 16_000, { revision: 60, sha: "1a2b3c4" })]).deployments;
  assert.deepEqual([tookMs(d), d.startExact, deploymentTitle(d)], [150_000, true, "Deployed · revision 60 · 1a2b3c4"]);
});

test("a rollback is one row on the deployment that failed; going back to the old one is not another deployment", () => {
  const events = [
    ...rollout(T, "111"), steady(T + 30 * MIN),
    ev(T + 60 * MIN, "has started 1 tasks: (task aa)."),
    ev(T + 62 * MIN, "(deployment ecs-svc/222) deployment failed: tasks failed to start."),
    ev(T + 62 * MIN + 500, "rolling back to deployment ecs-svc/111."),
    ev(T + 63 * MIN, "has started 1 tasks: (task bb)."),
    ev(T + 65 * MIN, "(deployment ecs-svc/111) deployment completed."), steady(T + 65 * MIN),
  ];
  const { deployments: [back, first, ...none] } = buildDeployments("api", events, [fact("222", T + 60 * MIN, { state: "failed", revision: 41, reason: "tasks failed to start" })]);
  assert.deepEqual(none, []);
  assert.deepEqual([back.id, back.outcome, back.at - T, back.revision, back.reason, back.events.length, back.endedAt! - T], ["ecs-svc/222", "rolled back", 62 * MIN, 41, "tasks failed to start", 5, 65 * MIN]);
  assert.deepEqual([first.id, first.outcome], ["ecs-svc/111", "completed"]);

  // One message that names no target: the next completion is the rollback finishing, a later one is a deployment.
  const one = buildDeployments("api", [
    ev(T, "(deployment ecs-svc/1) deployment failed: tasks failed to start. Rolling back."),
    ev(T + MIN, "(deployment ecs-svc/0) deployment completed."),
    ev(T + 60 * MIN, "(deployment ecs-svc/2) deployment completed."),
  ], []).deployments;
  assert.deepEqual(one.map((d) => [d.id, d.outcome, d.reason ?? null]), [["ecs-svc/2", "completed", null], ["ecs-svc/1", "rolled back", "tasks failed to start"]]);
  // ECS may go back with a new deployment of the old revision, which the listing then shows as the current one.
  const anew = buildDeployments("api", [
    ev(T, "(deployment ecs-svc/1) deployment failed: tasks failed to start."), ev(T, "rolling back to deployment ecs-svc/9."), ev(T + MIN, "(deployment ecs-svc/9) deployment completed."),
  ], [fact("9", T + 200, { revision: 40 })]).deployments;
  assert.deepEqual(anew.map((d) => d.id), ["ecs-svc/1"]);
  // Failed, with rollback turned off: it is not claimed to have gone back.
  const off = buildDeployments("api", [ev(T, "(deployment ecs-svc/1) deployment failed: ECS deployment circuit breaker: tasks failed to start.")], []).deployments;
  assert.deepEqual(off.map((d) => d.outcome), ["failed"]);
});

test("a deployment ECS still lists: running with its events so far, or replaced before it finished", () => {
  const events = [steady(T - 60 * MIN), ev(T + 10_000, "has started 1 tasks: (task aa).")];
  const facts = [fact("1", T - 10 * MIN, { state: "running", revision: 7 }), fact("2", T, { state: "running", revision: 8 })];
  const seen = buildDeployments("api", events, facts, new Set(["ecs-svc/2"])).deployments;
  assert.deepEqual(seen.map((d) => [d.id, d.outcome, d.events.length]), [["ecs-svc/2", "running", 1], ["ecs-svc/1", "superseded", 0]]);
  assert.equal(buildDeployments("api", [], [facts[1]], new Set()).deployments[0].outcome, "superseded", "no longer listed");
  assert.equal(deployMarkers(seen).length, 0, "neither has changed what runs");
});

test("problems outside a deployment are one row per spell; before a deployment's start they stay their own", () => {
  const cannot = "was unable to place a task because no container instance met all of its requirements.";
  const events = [steady(T), ev(T + 10 * MIN, cannot), ev(T + 20 * MIN, cannot), ev(T + 25 * MIN, "has started 1 tasks: (task aa)."), steady(T + 26 * MIN), ev(T + 90 * MIN, cannot), ...rollout(T + 100 * MIN, "5")];
  const { deployments, problems } = buildDeployments("api", events, [fact("5", T + 100 * MIN - 10_000)]);
  assert.deepEqual(problems.map((p) => [p.since - T, p.at - T, p.count, p.events.length]), [[90 * MIN, 90 * MIN, 1, 1], [10 * MIN, 20 * MIN, 2, 3]]);
  assert.match(problems[0].message, /^was unable to place a task/);
  assert.deepEqual(deployments.map((d) => [d.problems, tookMs(d)]), [[0, 144_000]]);
  // Without the start, the deployment can't be told from what went wrong before it: it says so and gives no duration.
  const [d] = buildDeployments("api", events, []).deployments;
  assert.deepEqual([d.problems, tookMs(d)], [1, undefined]);
});

test("a GitHub run lends its commit to the deployment it caused, and is a deployment of its own only when there is none", () => {
  const { deployments } = buildDeployments("api", [ev(T, "(deployment ecs-svc/a) deployment completed."), ev(T + 60 * MIN, "(deployment ecs-svc/b) deployment completed.")], [fact("b", T + 58 * MIN, { sha: "bbbbbb1" })]);
  const run = (id: string, at: number, sha: string, services: string[], repo = "shop", ok = true) => ({ id, ok, at, sha, services, repo, title: `Change ${id}`, url: `https://github.com/acme/${repo}/actions/runs/${id}` });
  const merged = mergeRuns(deployments, [
    run("1", T - 4 * MIN, "aaaaaaa0000", ["api", "worker"]),
    run("2", T + 61 * MIN, "ccccccc0000", ["api"]), // near, but the image carries another commit
    run("3", T + 300 * MIN, "ddddddd0000", ["pdf", "mail"], "tools"),
  ]);
  assert.deepEqual(merged.map((d) => [d.id, d.service, d.sha?.slice(0, 7) ?? null, d.source, d.run?.title ?? null]), [
    ["3", "tools", "ddddddd", "github", "Change 3"],
    ["2", "api", "ccccccc", "github", "Change 2"],
    ["ecs-svc/b", "api", "bbbbbb1", "ecs", null],
    ["ecs-svc/a", "api", "aaaaaaa", "ecs", "Change 1"],
  ]);
  assert.deepEqual(deployMarkers(merged, (s) => (s === "api" ? "Storefront API" : s)).map((m) => [m.at - T, m.service, m.kind, !!m.url]), [
    [0, "Storefront API", "deploy", true], [60 * MIN, "Storefront API", "deploy", false], [61 * MIN, "Storefront API", "deploy", true], [300 * MIN, "tools", "deploy", true],
  ]);
});

test("a failed GitHub run explains a rollback, or is a failed deployment that never reached ECS", () => {
  const { deployments } = buildDeployments("api", [ev(T, "(deployment ecs-svc/a) deployment completed."), ev(T + 60 * MIN, "(deployment ecs-svc/b) deployment failed: tasks failed to start. Rolling back.")], []);
  const run = (id: string, at: number) => ({ id, ok: false, at, sha: "aaaaaaa0000", services: ["api"], repo: "shop", title: `Change ${id}`, url: "https://github.com/acme/shop/actions/runs/1" });
  const merged = mergeRuns(deployments, [run("1", T + MIN), run("2", T + 62 * MIN)]);
  assert.deepEqual(merged.map((d) => [d.id, d.outcome, d.run?.title ?? null]), [["ecs-svc/b", "rolled back", "Change 2"], ["1", "failed", "Change 1"], ["ecs-svc/a", "completed", null]]);
  assert.deepEqual(deployMarkers(merged).map((m) => [m.at - T, m.kind]), [[0, "deploy"], [60 * MIN, "rollback"]]);
});

test("a run that doesn't wait for ECS and the rollout it started are one deployment, and it isn't done before ECS says so", () => {
  const run = (o: object = {}) => ({ id: "9", ok: true, at: T + MIN, sha: "1a2b3c4d5e", services: ["api"], repo: "shop", title: "Add x", url: "https://github.com/acme/shop/actions/runs/9", ...o });
  const started = ev(T + 30_000, "has started 1 tasks: (task aa).");
  const show = (list: ReturnType<typeof mergeRuns>) => [list.map((d) => [d.id, deploymentTitle(d), d.run?.title ?? null]), deployMarkers(list).length];
  const going = buildDeployments("api", [started], [fact("1", T, { state: "running", revision: 8, sha: "1a2b3c4" })], new Set(["ecs-svc/1"])).deployments;
  assert.deepEqual(show(mergeRuns(going, [run()])), [[["ecs-svc/1", "Deploying · revision 8 · 1a2b3c4", "Add x"]], 0]);
  // The rollout took far longer than the run, and a restart of the same commit followed: the run belongs to the first.
  const slow = buildDeployments("api", [
    started, ev(T + 14 * MIN, "(deployment ecs-svc/1) deployment completed."), ev(T + 18 * MIN, "(deployment ecs-svc/2) deployment completed."),
  ], [fact("1", T, { revision: 8, sha: "1a2b3c4" }), fact("2", T + 16 * MIN, { revision: 8, sha: "1a2b3c4" })]).deployments;
  assert.deepEqual(show(mergeRuns(slow, [run()])), [[["ecs-svc/2", "Deployed · revision 8 · 1a2b3c4", null], ["ecs-svc/1", "Deployed · revision 8 · 1a2b3c4", "Add x"]], 2]);
  // A run that gave up waiting, or failed after the deployment, reached ECS all the same: the commit says so.
  for (const list of [going, slow]) assert.equal(mergeRuns(list, [run({ ok: false })]).length, list.length);
  // Another commit's run in the same minutes is not it, and one long before a rollout isn't either.
  assert.equal(mergeRuns(going, [run({ sha: "ffffff0" })]).length, 2);
  assert.equal(mergeRuns(going, [run({ at: T - 60 * MIN })]).length, 2);
});

test("a GitHub run that ended green deployed nothing unless ECS says so, wherever ECS would have said it", () => {
  const { deployments } = buildDeployments("api", rollout(T, "1"), [fact("1", T, { revision: 8, sha: "1a2b3c4" })]);
  const green = (o: object = {}) => ({ id: "9", ok: true, at: T + 60 * MIN, sha: "ffffff0123", services: ["api"], repo: "shop", title: "Add x", url: "https://github.com/acme/shop/actions/runs/9", ...o });
  const seen = (o: object, since: [string, number][]) => {
    const list = mergeRuns(deployments, [green(o)], new Map(since));
    return [deploymentTitle(list[0]), deployMarkers(list).length];
  };
  const nothing = ["GitHub deploy succeeded, no matching ECS deployment seen · ffffff0", 1]; // the marker of the one ECS did run
  assert.deepEqual(seen({}, [["api", 0]]), nothing);
  assert.deepEqual(seen({ services: ["api", "worker"] }, [["api", 0], ["worker", T]]), nothing);
  // Nobody can tell: ECS had dropped its events of then, or one of the repository's services doesn't run on ECS.
  for (const [o, since] of [[{}, [["api", T + 59 * MIN]]], [{ services: ["api", "mail"] }, [["api", 0]]], [{}, []]] as [object, [string, number][]][])
    assert.deepEqual(seen(o, since), ["Deployed · ffffff0", 2]);
  assert.equal(seen({ ok: false }, [["api", 0]])[0], "Deployment failed · ffffff0");
});

test("a deployment last seen running has no outcome when ECS had dropped the events that would tell", () => {
  const facts = [fact("1", T, { state: "running", revision: 8 }), fact("2", T + 398 * MIN)];
  const gap = (at: number) => ({ id: "gap", at, message: GAP_MESSAGE });
  const build = (events: Parameters<typeof buildDeployments>[1]) => buildDeployments("api", events, facts, new Set(["ecs-svc/2"])).deployments;
  const done = ev(T + 400 * MIN, "(deployment ecs-svc/2) deployment completed.");
  const lost = build([steady(T - MIN), gap(T + 300 * MIN), done]);
  assert.deepEqual(lost.map(deploymentTitle), ["Deployed", "Deployment, outcome not seen · revision 8"]);
  assert.equal(deployMarkers(lost).length, 1);
  assert.equal(build([steady(T - MIN), steady(T + 300 * MIN), done])[1].outcome, "superseded", "nothing is missing: it never completed");
  assert.equal(build([gap(T - 5 * MIN), steady(T - MIN), done])[1].outcome, "superseded", "what is missing is from before it");
  assert.equal(build([steady(T - MIN), done, gap(T + 900 * MIN)])[1].outcome, "superseded", "or from after the next one");
});

test("a service's or a target group's own name is not a problem", () => {
  const f = (at: number, text: string) => ({ id: `f${at}`, at, message: `(service failover) ${text}` });
  const tg = "(target-group arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/acme-failover/0123456789abcdef)";
  const events = [
    f(T - MIN, "has reached a steady state."), f(T, "has started 1 tasks: (task aa)."), f(T + MIN, `registered 1 targets in ${tg}`),
    f(T + 2 * MIN, "(deployment ecs-svc/1) deployment completed."), f(T + 60 * MIN, "has started 1 tasks: (task bb)."), f(T + 61 * MIN, "has reached a steady state."),
  ];
  const { deployments, problems } = buildDeployments("failover", events, []);
  assert.deepEqual([deployments.map((d) => [d.problems, tookMs(d)]), problems], [[[0, 2 * MIN]], []]);
  assert.ok(isProblem(`(service failover) (port 8080) is unhealthy in ${tg} due to (reason Health checks failed with these codes: [502]).`));
});

test("the listing gives revision, state and reason; the commit only for the image that runs now", () => {
  const arn = "arn:aws:ecs:us-east-1:123456789012:task-definition/acme-api";
  const d = (id: string, rev: number, rolloutState: "IN_PROGRESS" | "COMPLETED" | "FAILED", rolloutReason?: string) => ({ id, status: "ACTIVE" as const, rolloutState, rolloutReason, taskDefinition: `${arn}:${rev}`, desired: 1, running: 1, pending: 0, failedTasks: 0, createdAt: T, updatedAt: T + 1 });
  const s = { deployments: [d("a", 41, "FAILED", "tasks failed to start"), d("b", 40, "COMPLETED", "completed")], taskDef: { arn: `${arn}:40`, image: "123456789012.dkr.ecr.us-east-1.amazonaws.com/api:main-1a2b3c4" } } as unknown as RawService;
  assert.deepEqual(deploymentFacts(s), [
    { id: "a", startedAt: T, updatedAt: T + 1, state: "failed", revision: 41, reason: "tasks failed to start" },
    { id: "b", startedAt: T, updatedAt: T + 1, state: "completed", revision: 40, sha: "1a2b3c4" },
  ]);
});
