import { test } from "node:test";
import assert from "node:assert/strict";
import { cacheState, capacityState, deriveState, shortfallOf, deriveWorkloadState, exitText, failedRollout, parseImage, rdsState, stateHealth, targetGroupsHealth, tgHealthToResource, touchesMigrations } from "./status.ts";
import type { RawBox, RawDeployment, RawEvent, RawService, RawTask, Signals, State } from "./types.ts";
import { LIMITS } from "./config.ts";
import { GAP_MESSAGE } from "./deployments.ts";

const NOW = 1_800_000_000_000;
const task = (o: Partial<RawTask> = {}): RawTask => ({
  id: "t1", taskDefinition: "td:1", lastStatus: "RUNNING", desiredStatus: "RUNNING",
  health: "HEALTHY", hasHealthcheck: true, ...o,
});
const dep = (o: Partial<RawDeployment> = {}): RawDeployment => ({
  id: "d1", status: "PRIMARY", rolloutState: "COMPLETED", taskDefinition: "td:1",
  desired: 1, running: 1, pending: 0, failedTasks: 0, createdAt: NOW - 3600_000, updatedAt: NOW - 3600_000, ...o,
});
const svc = (o: Partial<RawService> = {}): RawService => ({
  name: "api", cluster: "acme-staging", status: "ACTIVE", desired: 1, running: 1, pending: 0,
  launchType: "EC2", deployments: [dep()], tasks: [task()], taskDef: null, targetGroupArns: [], circuitBreaker: true, tags: {}, securityGroups: [], subnets: [], ...o,
});
const sig = (o: Partial<Signals> = {}, s: Partial<RawService> = {}): Signals => ({
  runtime: { ok: true, value: svc(s) },
  probe: { url: "https://x/ready", pass: true, consecutiveFailures: 0, status: 200, ms: 40 },
  fetchedAt: NOW,
  ...o,
});
const state = (s: Signals) => deriveState(s, NOW).state;

test("all green → UP", () => assert.equal(state(sig()), "UP"));

test("desired 0 wins over failing probe → STOPPED", () => {
  assert.equal(state(sig({ probe: { url: "u", pass: false, consecutiveFailures: 5 } }, { desired: 0, running: 0, tasks: [] })), "STOPPED");
});

test("EC2 host not running → BOX_STOPPED (not DOWN)", () => {
  const s = sig({ box: { ok: true, value: { id: "i", name: "acme-staging", state: "stopped", type: "t3a.small", securityGroups: [], tags: {} } } }, { running: 0, tasks: [] });
  assert.equal(state(s), "BOX_STOPPED");
  assert.equal(state(sig({ box: { ok: true, value: null } })), "BOX_STOPPED");
});

test("runtime error → UNKNOWN with reason", () => {
  const d = deriveState(sig({ runtime: { ok: false, error: "AccessDeniedException" } }), NOW);
  assert.equal(d.state, "UNKNOWN");
  assert.match(d.reasons[0], /AccessDenied/);
  assert.equal(state(sig({ box: { ok: false, error: "timeout" } })), "UNKNOWN");
});

test("data older than 30s → UNKNOWN", () => {
  assert.equal(state(sig({ fetchedAt: NOW - 31_000 })), "UNKNOWN");
  assert.equal(state(sig({ fetchedAt: NOW - 29_000 })), "UP");
});

test("unhealthy task → DEGRADED", () => {
  assert.equal(state(sig({}, { tasks: [task({ health: "UNHEALTHY" })] })), "DEGRADED");
});

test("one probe failure is a flap; two consecutive → DEGRADED", () => {
  assert.equal(state(sig({ probe: { url: "u", pass: false, consecutiveFailures: 1, error: "timeout" } })), "UP");
  assert.equal(state(sig({ probe: { url: "u", pass: false, consecutiveFailures: 2, error: "timeout" } })), "DEGRADED");
});

test("a health check that failed once is said as that, never as an answer it didn't get", () => {
  const once = (o: object, s: Partial<RawService> = {}) => deriveState(sig({ probe: { url: "u", pass: false, consecutiveFailures: 1, ...o } }, s), NOW).reasons;
  assert.deepEqual(once({ error: "probe timeout" }), ["1/1 running, healthy", "health check failed once: probe timeout"]);
  assert.deepEqual(once({ status: 503, ms: 6 }), ["1/1 running, healthy", "health check failed once: HTTP 503"]);
  assert.deepEqual(once({ status: 503 }, { tasks: [task({ health: "UNKNOWN", hasHealthcheck: false })] })[0], "1/1 running", "nothing says that it is healthy");
});

test("desired 1, running 0, no rollout → DOWN", () => {
  const d = deriveState(sig({}, { running: 0, tasks: [task({ lastStatus: "STOPPED", stoppedReason: "Essential container exited" })] }), NOW);
  assert.equal(d.state, "DOWN");
  assert.ok(d.reasons.some((r) => r.includes("Essential container exited")));
});

test("rollout 5 min → DEPLOYING; 16 min → DEGRADED stuck", () => {
  const five = [dep({ rolloutState: "IN_PROGRESS", createdAt: NOW - 5 * 60_000 })];
  const sixteen = [dep({ rolloutState: "IN_PROGRESS", createdAt: NOW - 16 * 60_000 })];
  assert.equal(state(sig({}, { deployments: five })), "DEPLOYING");
  const d = deriveState(sig({}, { deployments: sixteen }), NOW);
  assert.equal(d.state, "DEGRADED");
  assert.match(d.reasons.join(), /stuck/);
});

test("stop-then-start rollout with 0 running shows DEPLOYING, not DOWN", () => {
  const s = sig({}, { running: 0, tasks: [], deployments: [dep({ rolloutState: "IN_PROGRESS", createdAt: NOW - 20_000 })] });
  assert.equal(state(s), "DEPLOYING");
});

test("no healthcheck (caddy) + running → UP", () => {
  assert.equal(state(sig({ probe: undefined }, { name: "caddy", tasks: [task({ health: "UNKNOWN", hasHealthcheck: false })] })), "UP");
});

test("task healthy but ALB target unhealthy → DEGRADED", () => {
  const s = sig({ targets: [{ targetGroupArn: "tg", healthy: 0, unhealthy: 1, reasons: ["Target.FailedHealthChecks"] }] });
  assert.equal(state(s), "DEGRADED");
});

test("probe failing and no healthy task → DOWN", () => {
  const s = sig({ probe: { url: "u", pass: false, consecutiveFailures: 3, status: 502 } }, { tasks: [task({ health: "UNHEALTHY" })] });
  assert.equal(state(s), "DOWN");
});

test("healthcheck pending (UNKNOWN) outside a rollout → DEGRADED, never UP", () => {
  assert.equal(state(sig({}, { tasks: [task({ health: "UNKNOWN" })] })), "DEGRADED");
});

test("image tag parsing never guesses a sha", () => {
  const sha = "f85f3cce8fdefe637149bdea8abea73bd13cf289";
  assert.deepEqual(parseImage(`1.dkr.ecr.us-east-1.amazonaws.com/api:staging-${sha}`), { tag: `staging-${sha}`, sha });
  assert.deepEqual(parseImage(`repo:production-${sha}`), { tag: `production-${sha}`, sha });
  assert.equal(parseImage("host:5000/repo:staging").sha, undefined);
  assert.equal(parseImage("repo:staging-abc").sha, undefined);
  assert.equal(parseImage("repo@sha256:abcd").sha, undefined);
  assert.equal(parseImage("host:5000/repo").tag, "latest");
  assert.equal(parseImage("repo:main-1a2b3c4").sha, "1a2b3c4");
});

test("migration detection", () => {
  assert.equal(touchesMigrations(["prisma/migrations/2026_x/migration.sql", "src/a.ts"], ["prisma/migrations/"]), true);
  assert.equal(touchesMigrations(["src/a.ts"], ["prisma/migrations/"]), false);
  assert.equal(touchesMigrations(["prisma/migrations/x.sql"], []), false);
});

test("fresh box start: no task yet → DEPLOYING for 5 min, then DOWN", () => {
  const box = (ageMin: number) => ({ ok: true as const, value: { id: "i", name: "acme-staging", state: "running", type: "t3a.small", launchedAt: NOW - ageMin * 60_000, securityGroups: [], tags: {} } });
  assert.equal(state(sig({ box: box(1) }, { running: 0, tasks: [] })), "DEPLOYING");
  assert.equal(state(sig({ box: box(6) }, { running: 0, tasks: [] })), "DOWN");
  assert.equal(state(sig({ box: box(1) })), "UP", "running tasks are judged normally");
});

test("a parked host that starts: its services get the time any start gets, unless their tasks crash", () => {
  const at = (hostMin: number, tasks: RawTask[], o: Partial<Signals> = {}) =>
    deriveState(sig({ box: { ok: true, value: { id: "i", name: "acme-staging", state: "running", type: "t3a.small", launchedAt: NOW - hostMin * MIN, securityGroups: [], tags: {} } }, ...o }, { running: tasks.filter((t) => t.lastStatus === "RUNNING").length, tasks }), NOW);
  assert.deepEqual([at(1.5, [newTask(5_000)], { probe: bad }).state, at(1.5, [newTask(5_000)]).state], ["DEPLOYING", "DEPLOYING"], "the check fails, or hasn't reported");
  assert.equal(at(6, [newTask(MIN)], { probe: bad }).state, "DEPLOYING", "ECS took five minutes to place it");
  assert.equal(at(6, [newTask(4 * MIN)], { probe: bad }).state, "DOWN", "it never answered");
  assert.equal(at(600, [newTask(MIN)], { probe: bad }).state, "DOWN", "a host that has run for hours explains nothing");
  assert.equal(at(2, [crash(MIN, { startedAt: NOW - 1.5 * MIN })]).state, "DOWN");
  assert.equal(at(2, [crash(MIN, { startedAt: NOW - 900 * MIN })]).state, "DEPLOYING", "yesterday's task, reported once the host was back");
});

test("fetchedAt ≤ 0 → UNKNOWN 'data freshness unknown' (never a reassuring state from undated data)", () => {
  for (const fetchedAt of [0, -1, Number.NaN]) {
    const d = deriveState(sig({ fetchedAt }), NOW);
    assert.equal(d.state, "UNKNOWN");
    assert.deepEqual(d.reasons, ["data freshness unknown"]);
  }
  // A runtime error still wins with its own reason.
  assert.match(deriveState(sig({ fetchedAt: 0, runtime: { ok: false, error: "AccessDenied" } }), NOW).reasons[0], /AccessDenied/);
});

// F01 — target groups, anonymised from the real account: two serving groups and one group of a scaled-to-0 service.
const TG = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:targetgroup";
test("target groups: two healthy + one idle (desired 0) → UP with the idle note", () => {
  const r = targetGroupsHealth([
    { arn: `${TG}/acme-api/1`, healthy: 1, unhealthy: 0, desired: 1 },
    { arn: `${TG}/acme-web/2`, healthy: 1, unhealthy: 0 },
    { arn: `${TG}/acme-worker/3`, healthy: 0, unhealthy: 0, desired: 0 },
  ]);
  assert.equal(r.state, "UP");
  assert.equal(r.active, 2);
  assert.equal(r.bad, 0);
  assert.deepEqual(r.idle, [{ arn: `${TG}/acme-worker/3` }]);
  assert.equal(r.reason, "2/2 active target groups healthy · acme-worker idle (service scaled to 0)");
  assert.deepEqual(tgHealthToResource(r), { health: "ok", reason: r.reason });
});

test("target groups: all idle → STOPPED (ok)", () => {
  const r = targetGroupsHealth([
    { arn: `${TG}/a/1`, name: "alpha", healthy: 0, unhealthy: 0, desired: 0 },
    { arn: `${TG}/b/2`, healthy: 0, unhealthy: 0, initial: 0, draining: 0, desired: 0 },
  ]);
  assert.equal(r.state, "STOPPED");
  assert.equal(r.active, 0);
  assert.equal(r.reason, "alpha, b idle (service scaled to 0)");
  assert.equal(tgHealthToResource(r).health, "ok");
  assert.equal(targetGroupsHealth([]).state, "STOPPED");
});

test("target groups: 0/0 with desired 1 is bad", () => {
  const r = targetGroupsHealth([{ arn: `${TG}/a/1`, healthy: 0, unhealthy: 0, desired: 1 }]);
  assert.equal(r.state, "DOWN");
  assert.equal(r.bad, 1);
  assert.deepEqual(tgHealthToResource(r), { health: "error", reason: "0/1 active target group healthy" });
});

test("target groups: one that still has a healthy target serves: never DOWN, and it says how many are missing", () => {
  const nine = { arn: `${TG}/acme-api/1`, healthy: 9, unhealthy: 1, desired: 10 };
  const r = targetGroupsHealth([nine]);
  assert.deepEqual([r.state, r.bad, r.reason], ["DEGRADED", 1, "0/1 active target group healthy · acme-api: 1 of 10 targets unhealthy"]);
  assert.equal(tgHealthToResource(r).health, "warning");
  const dead = { arn: `${TG}/b/2`, healthy: 0, unhealthy: 2, desired: 2 };
  assert.equal(targetGroupsHealth([nine, dead]).state, "DEGRADED", "one of them still serves");
  assert.equal(targetGroupsHealth([dead]).state, "DOWN");
  // A new target that doesn't pass yet beside the old one that serves: a deployment.
  assert.equal(targetGroupsHealth([{ ...nine, healthy: 1, deploying: true }]).state, "DEPLOYING");
});

test("target groups: unhealthy > 0 is bad; one bad of two → DEGRADED (warning)", () => {
  const r = targetGroupsHealth([
    { arn: `${TG}/a/1`, healthy: 2, unhealthy: 1, desired: 3 },
    { arn: `${TG}/b/2`, healthy: 1, unhealthy: 0, desired: 1 },
  ]);
  assert.equal(r.state, "DEGRADED");
  assert.equal(r.bad, 1);
  assert.equal(r.reason, "1/2 active target groups healthy · a: 1 of 3 targets unhealthy");
  assert.equal(tgHealthToResource(r).health, "warning");
});

test("target groups: initial-only with desired 1 is bad (registering is not healthy yet)", () => {
  const r = targetGroupsHealth([{ arn: `${TG}/a/1`, healthy: 0, unhealthy: 0, initial: 1, desired: 1 }]);
  assert.equal(r.state, "DOWN");
});

test("target groups: desired undefined is treated as > 0 (an empty group is bad, not idle)", () => {
  const r = targetGroupsHealth([{ arn: `${TG}/a/1`, healthy: 0, unhealthy: 0 }]);
  assert.equal(r.state, "DOWN");
  assert.deepEqual(r.idle, []);
  // A draining-only group of a scaled-to-0 service is still active (and bad) until the targets are gone.
  assert.equal(targetGroupsHealth([{ arn: `${TG}/a/1`, healthy: 0, unhealthy: 0, draining: 1, desired: 0 }]).state, "DOWN");
});

// R11 — the REVIEW reproduction: desired 5, running 1, pending 4, one healthy task, no rollout returned UP "1/5 running, healthy".
test("capacity: 1/5 running with 4 pending and no rollout → starting within the 5-minute grace, short after", () => {
  const svc = { desired: 5, running: 1, pending: 4, rollout: false };
  const grace = 5 * 60_000;
  assert.deepEqual(capacityState(svc, NOW - 2 * 60_000, NOW, grace), { state: "starting", reason: "starting (1/5 running)" });
  assert.deepEqual(capacityState(svc, undefined, NOW, grace), { state: "starting", reason: "starting (1/5 running)" }, "first sight of a shortfall");
  assert.deepEqual(capacityState(svc, NOW - 7 * 60_000, NOW, grace), { state: "short", reason: "1/5 running · 4 pending for 7 min" });
  assert.equal(capacityState(svc, NOW - grace, NOW, grace).state, "short", "the grace boundary itself is short");
});

test("capacity: full, scaled to 0, over-provisioned and mid-rollout are not short", () => {
  const grace = 5 * 60_000;
  assert.deepEqual(capacityState({ desired: 2, running: 2, pending: 0, rollout: false }, NOW - 3600_000, NOW, grace), { state: "ok" });
  assert.deepEqual(capacityState({ desired: 0, running: 0, pending: 0, rollout: false }, NOW - 3600_000, NOW, grace), { state: "ok" });
  assert.deepEqual(capacityState({ desired: 2, running: 3, pending: 0, rollout: false }, undefined, NOW, grace), { state: "ok" });
  assert.equal(capacityState({ desired: 3, running: 1, pending: 2, rollout: true }, NOW - 3600_000, NOW, grace).state, "starting");
  // No pending tasks: the reason says only what runs.
  assert.equal(capacityState({ desired: 3, running: 1, pending: 0, rollout: false }, NOW - 10 * 60_000, NOW, grace).reason, "1/3 running for 10 min");
});

test("a shortfall lasts from when it was first seen, unless the service was full in between or nobody looked", () => {
  const MAX = 5.5 * MIN;
  const s = (running: number, desired: number, events?: RawEvent[]) => ({ running, desired, deployments: [dep()], events });
  const first = shortfallOf(undefined, s(2, 3), 0, MAX)!;
  assert.deepEqual(first, { since: 0, desired: 3, at: 0 });
  assert.equal(shortfallOf(first, s(2, 3), 5 * MIN, MAX)!.since, 0, "still the same one");
  assert.equal(shortfallOf(first, s(2, 6), 5 * MIN, MAX)!.since, 0, "asked for more before it had the first three");
  assert.equal(shortfallOf(first, s(5, 6), 5 * MIN, MAX)!.since, 5 * MIN, "it had them: this is another scale-out");
  const steady = { id: "e", at: 2 * MIN, message: "(service api) has reached a steady state." };
  assert.equal(shortfallOf(first, s(2, 3, [steady]), 5 * MIN, MAX)!.since, 5 * MIN, "ECS says that it was full");
  assert.equal(shortfallOf(first, s(2, 3), 60 * MIN, MAX)!.since, 60 * MIN, "nobody looked for an hour");
  assert.equal(shortfallOf({ since: 0, desired: 3, at: 6 * MIN }, s(2, 3), 600 * MIN, MAX)!.since, 0, "one that was already reported isn't over because nobody looked");
  assert.deepEqual([shortfallOf(first, s(3, 3), MIN, MAX), shortfallOf(first, s(0, 0), MIN, MAX), shortfallOf(first, { ...s(2, 3), deployments: rollout(MIN) }, MIN, MAX)], [undefined, undefined, undefined]);
});

// R11 wired into deriveState: the REVIEW shape (desired 5, running 1, pending 4, one healthy task, no rollout).
test("deriveState: a capacity shortfall keeps UP with 'starting' inside the grace period, then degrades", () => {
  const short = { desired: 5, running: 1, pending: 4, deployments: [dep({ desired: 5, running: 1, pending: 4 })] };
  const first = deriveState(sig({ probe: undefined }, short), NOW);
  assert.equal(first.state, "UP", "first sight of a shortfall is still within the grace period");
  assert.deepEqual(first.reasons, ["starting (1/5 running)"], "never '1/5 running, healthy'");
  const within = deriveState(sig({ probe: undefined }, short), NOW, { shortfallSince: NOW - 4 * 60_000 });
  assert.deepEqual([within.state, within.reasons[0]], ["UP", "starting (1/5 running)"]);
  const after = deriveState(sig({ probe: undefined }, short), NOW, { shortfallSince: NOW - 7 * 60_000 });
  assert.equal(after.state, "DEGRADED");
  assert.deepEqual(after.reasons, ["1/5 running · 4 pending for 7 min"]);
  // A custom grace period is honoured.
  assert.equal(deriveState(sig({ probe: undefined }, short), NOW, { shortfallSince: NOW - 61_000, graceMs: 60_000 }).state, "DEGRADED");
});

test("deriveState: full capacity ignores a stale shortfallSince; other faults keep the starting note", () => {
  assert.equal(deriveState(sig(), NOW, { shortfallSince: NOW - 3600_000 }).state, "UP");
  const d = deriveState(sig({}, { desired: 2, running: 1, tasks: [task({ health: "UNHEALTHY" })] }), NOW, { shortfallSince: NOW - 60_000 });
  assert.equal(d.state, "DEGRADED");
  assert.deepEqual(d.reasons, ["container health check UNHEALTHY", "starting (1/2 running)"]);
});

// F29 hardening: ECS says a task runs but DescribeTasks returned no task details.
test("deriveState: running > 0 without task details is never DOWN 'no running task'", () => {
  const d = deriveState(sig({ probe: undefined }, { running: 1, tasks: [] }), NOW);
  assert.equal(d.state, "UP");
  assert.deepEqual(d.reasons, ["1/1 running (task details unavailable)"]);
  // A failing probe without task details degrades (it can't prove that no task is healthy).
  const p = deriveState(sig({ probe: { url: "u", pass: false, consecutiveFailures: 3, status: 502 } }, { running: 1, tasks: [] }), NOW);
  assert.equal(p.state, "DEGRADED");
  assert.match(p.reasons.join(), /probe failing/);
  // Nothing running at all is still DOWN.
  assert.equal(deriveState(sig({}, { running: 0, tasks: [] }), NOW).state, "DOWN");
});

// R13: a partial task listing (the RUNNING listing hit its page cap) can't prove that no task is healthy.
test("deriveState: a failing probe with an incomplete task list degrades instead of DOWN", () => {
  const probe = { url: "u", pass: false, consecutiveFailures: 3, status: 502 };
  assert.equal(state(sig({ probe }, { running: 3, tasks: [task({ health: "UNHEALTHY" })], tasksComplete: false })), "DEGRADED");
  assert.equal(state(sig({ probe }, { running: 3, tasks: [task({ health: "UNHEALTHY" })], tasksComplete: true })), "DOWN");
});

test("compose workloads: the box decides first, then the health check; never UP on a failing probe", () => {
  const box = (state: string): { ok: true; value: RawBox } => ({ ok: true, value: { id: "i-0123456789abcdef0", name: "stg", state, type: "t3a.small", securityGroups: [], tags: {} } });
  const probe = (pass: boolean, consecutiveFailures = 0) => ({ url: "https://api.example.com/ready", pass, consecutiveFailures, status: pass ? 200 : 502, ms: 40 });
  assert.equal(deriveWorkloadState({ ok: false, error: "AccessDenied" }, probe(true)).state, "UNKNOWN");
  assert.deepEqual(deriveWorkloadState({ ok: true, value: null }), { state: "BOX_STOPPED", reasons: ["box is missing"] });
  assert.equal(deriveWorkloadState(box("stopped"), probe(false, 9)).state, "BOX_STOPPED", "a parked box isn't an outage");
  assert.equal(deriveWorkloadState(box("running"), probe(true)).state, "UP");
  assert.deepEqual(deriveWorkloadState(box("running"), probe(false, 1)), { state: "UP", reasons: ["health check failed once: HTTP 502"] }, "one failure is a flap, as for a service");
  assert.equal(deriveWorkloadState(box("running"), probe(false, LIMITS.probeFailuresToFail)).state, "DOWN");
  assert.match(deriveWorkloadState(box("running")).reasons[0], /no health check/);
  const started = (min: number) => ({ ok: true as const, value: { ...box("running").value, launchedAt: NOW - min * 60_000 } });
  assert.deepEqual(deriveWorkloadState(started(1), probe(false, 2), NOW), { state: "DEPLOYING", serving: false, reasons: ["box started 1m ago — doesn't answer yet"] });
  assert.equal(deriveWorkloadState(started(6), probe(false, 9), NOW).state, "DOWN");
});

// ---------- what serves is judged before the rollout ----------

const MIN = 60_000;
const bad = { url: "u", pass: false, consecutiveFailures: 9, status: 503 };
const tg = (healthy: number, unhealthy = 0) => [{ targetGroupArn: "tg", healthy, unhealthy, reasons: [] }];
const rollout = (ageMs: number, o: Partial<RawDeployment> = {}) => [dep({ id: "ecs-svc/2", rolloutState: "IN_PROGRESS", createdAt: NOW - ageMs, updatedAt: NOW, ...o }), dep({ id: "ecs-svc/1", status: "ACTIVE" })];
const oldTask = task({ id: "old", startedAt: NOW - 60 * MIN, startedBy: "ecs-svc/1" });
const newTask = (ageMs: number, o: Partial<RawTask> = {}) => task({ id: "new", startedAt: NOW - ageMs, startedBy: "ecs-svc/2", health: "UNKNOWN", ...o });
const stopped = (agoMs: number, o: Partial<RawTask> = {}): RawTask =>
  task({ id: `s${agoMs}`, lastStatus: "STOPPED", desiredStatus: "STOPPED", health: "UNKNOWN", stoppedAt: NOW - agoMs, stopCode: "ServiceSchedulerInitiated", stoppedReason: "Scaling activity initiated by (deployment ecs-svc/2)", ...o });
// It ended by itself. NEW: one of the version being rolled out.
const crash = (agoMs: number, o: Partial<RawTask> = {}) => stopped(agoMs, { stopCode: "EssentialContainerExited", stoppedReason: "Essential container in task exited", exitCode: 137, startedBy: "ecs-svc/1", ...o });
const NEW = { startedBy: "ecs-svc/2", exitCode: 1 };

const cases: [name: string, signals: Partial<Signals>, service: Partial<RawService>, state: State, reason: RegExp, serving?: false][] = [
  ["the outage that read DEPLOYING: nothing runs 12 min into a rollout, 9 tasks failed", { probe: bad, targets: tg(0, 2) }, { desired: 2, running: 0, tasks: [], deployments: rollout(12 * MIN, { failedTasks: 9 }) }, "DOWN", /no running task during a rollout \(12m\), 9 tasks failed to start/],
  ["one failed task is enough when nothing runs", {}, { running: 0, tasks: [], deployments: rollout(40_000, { failedTasks: 1 }) }, "DOWN", /1 task failed to start/],
  ["stop-then-start: 2 min without a task is expected, and not good uptime", { targets: tg(0) }, { running: 0, tasks: [stopped(2 * MIN)], deployments: rollout(2.5 * MIN) }, "DEPLOYING", /no task running \(stop-then-start\)/, false],
  ["the gap counts from the last stop, not from a rollout that waited before it", {}, { running: 0, tasks: [stopped(MIN)], deployments: rollout(6 * MIN) }, "DEPLOYING", /stop-then-start/, false],
  ["nothing has run for longer than the grace", {}, { running: 0, tasks: [stopped(3 * MIN)], deployments: rollout(4 * MIN) }, "DOWN", /no running task during a rollout \(4m\)/],
  ["stop-then-start: the new task runs, its checks have not answered yet", { probe: bad, targets: tg(0) }, { tasks: [newTask(MIN), stopped(3 * MIN)], deployments: rollout(4 * MIN) }, "DEPLOYING", /doesn't answer yet/, false],
  ["the new task never answers", { probe: bad, targets: tg(0, 1) }, { tasks: [newTask(4 * MIN), stopped(6 * MIN)], deployments: rollout(7 * MIN) }, "DOWN", /probe failing: HTTP 503/],
  ["the load balancer still has no healthy target", { targets: tg(0, 1) }, { tasks: [newTask(4 * MIN, { health: "HEALTHY" })], deployments: rollout(7 * MIN) }, "DEGRADED", /0 healthy \/ 1 unhealthy/],
  ["old tasks serve, the new ones fail", { targets: tg(1) }, { tasks: [oldTask], deployments: rollout(5 * MIN, { failedTasks: 9 }) }, "DEGRADED", /rollout failing: 9 tasks failed to start/],
  ["old tasks serve, the new ones start and then crash: ECS stops counting failures once a task has run", { targets: tg(1) }, { tasks: [oldTask, crash(MIN, NEW), crash(3 * MIN, NEW)], deployments: rollout(5 * MIN) }, "DEGRADED", /rollout failing: 2 new tasks crashed, last: exit 1/],
  ["stop-then-start: the new task started and crashed, however recently", {}, { running: 0, tasks: [crash(10_000, NEW), stopped(4 * MIN)], deployments: rollout(5 * MIN) }, "DOWN", /no running task during a rollout \(5m\), 1 new task crashed, last: exit 1/],
  ["… and between two crashes it is not 'about to answer'", { probe: bad, targets: tg(0, 1) }, { tasks: [newTask(10_000), crash(30_000, NEW), stopped(4 * MIN)], deployments: rollout(5 * MIN) }, "DOWN", /probe failing: HTTP 503/],
  ["the version being replaced crashed: that is no failure of the rollout", { targets: tg(0) }, { running: 0, tasks: [crash(MIN, { startedBy: "ecs-svc/1" })], deployments: rollout(2 * MIN) }, "DEPLOYING", /stop-then-start/, false],
  ["stop-first, and tasks that keep arriving don't renew the grace", { probe: bad }, { desired: 8, running: 3, tasks: [newTask(4.5 * MIN, { id: "a", hasHealthcheck: false }), newTask(2.5 * MIN, { id: "b", hasHealthcheck: false }), newTask(MIN / 2, { id: "c", hasHealthcheck: false })], deployments: rollout(5 * MIN), minHealthyPercent: 0 }, "DEGRADED", /probe failing: HTTP 503/],
  ["a healthy rolling deployment", { targets: tg(1) }, { desired: 1, running: 2, tasks: [oldTask, newTask(20_000)], deployments: rollout(MIN) }, "DEPLOYING", /rollout in progress \(1m\)/],
  ["a rolling deployment whose public check fails has no grace: old tasks should serve", { probe: bad }, { running: 2, tasks: [oldTask, newTask(20_000)], deployments: rollout(MIN) }, "DEGRADED", /probe failing/],
  ["the old task of a service that stops first is still listed when its check already fails", { probe: { ...bad, status: 502 }, targets: tg(0) }, { tasks: [oldTask], deployments: rollout(6_000), minHealthyPercent: 0 }, "DEPLOYING", /doesn't answer while its task is replaced \(stop-then-start\)/, false],
  ["… for as long as the grace, not longer", { probe: { ...bad, status: 502 } }, { tasks: [oldTask], deployments: rollout(4 * MIN), minHealthyPercent: 0 }, "DEGRADED", /probe failing: HTTP 502/],
  ["… and not when the new tasks fail", { probe: bad }, { tasks: [oldTask], deployments: rollout(MIN, { failedTasks: 1 }), minHealthyPercent: 0 }, "DEGRADED", /rollout failing: 1 task failed/],
  ["scaling out: a new task that has not reported yet is no fault while another is healthy", {}, { desired: 2, running: 2, deployments: [dep()], tasks: [oldTask, newTask(30_000)] }, "UP", /2\/2 running/],
  ["… but one that never reports is", {}, { desired: 2, running: 2, deployments: [dep()], tasks: [oldTask, newTask(6 * MIN)] }, "DEGRADED", /health check not reported yet/],
  ["nothing checks it: up, without the word healthy", { probe: undefined }, { tasks: [task({ health: "UNKNOWN", hasHealthcheck: false })] }, "UP", /^1\/1 running \(no health check\)$/],
];
for (const [name, signals, service, want, reason, serving] of cases) {
  test(`rollouts: ${name}`, () => {
    const d = deriveState(sig(signals, service), NOW);
    assert.equal(d.state, want, d.reasons.join(" · "));
    assert.ok(d.reasons.some((r) => reason.test(r)), d.reasons.join(" · "));
    assert.equal(d.serving, serving);
  });
}

test("started again after a stop: a few minutes to come up, unless its tasks crash", () => {
  const s = (tasks: RawTask[] = []) => sig({}, { running: 0, tasks });
  const at = (ago: number, tasks?: RawTask[]) => deriveState(s(tasks), NOW, { startedAt: NOW - ago });
  assert.deepEqual([at(MIN).state, at(MIN).reasons[0], at(MIN).serving], ["DEPLOYING", "starting (0/1 running)", false]);
  assert.equal(at(3 * MIN).state, "DOWN");
  assert.equal(at(MIN, [stopped(20_000, { stopCode: "EssentialContainerExited" })]).state, "DOWN");
  assert.equal(at(MIN, [stopped(2 * MIN, { stopCode: "EssentialContainerExited" })]).state, "DEPLOYING", "that was before the stop");
});

test("started again after a stop: running but not answering yet is part of the start, for the same few minutes", () => {
  const at = (sinceTask: number, signals: Partial<Signals>, o: Partial<RawTask> = {}, more: RawTask[] = []) =>
    deriveState(sig(signals, { tasks: [newTask(sinceTask, o), ...more] }), NOW, { startedAt: NOW - sinceTask - 30_000 });
  const first = at(5_000, {});
  assert.deepEqual([first.state, first.serving, first.reasons], ["DEPLOYING", false, ["starting: the new task doesn't answer yet"]], "the container check has not reported");
  assert.equal(at(5_000, { targets: [{ targetGroupArn: "tg", healthy: 0, unhealthy: 0, initial: 1, reasons: [] }] }, { health: "HEALTHY" }).state, "DEPLOYING", "its target is registering");
  assert.equal(at(5_000, { probe: bad }, { health: "HEALTHY" }).state, "DEPLOYING", "the public check fails until it does");
  assert.equal(at(5_000, {}, { health: "HEALTHY" }).state, "UP");
  assert.equal(at(4 * MIN, { targets: tg(0, 1) }, { health: "HEALTHY" }).state, "DEGRADED", "it never answered");
  assert.equal(at(5_000, { probe: bad }, {}, [crash(2_000)]).state, "DOWN", "its tasks crash");
  // The look that first saw it running came after the task had started.
  assert.equal(deriveState(sig({ targets: tg(0) }, { tasks: [newTask(MIN)] }), NOW, { startedAt: NOW }).state, "DEPLOYING");
  // Long after a start that never worked, a replaced task is no new start.
  assert.equal(deriveState(sig({ targets: tg(0) }, { tasks: [newTask(5_000)] }), NOW, { startedAt: NOW - 60 * MIN }).state, "DEGRADED");
});

// ---------- tasks that keep dying ----------

const restartCases: [name: string, tasks: RawTask[], state: State, reason: RegExp][] = [
  ["three kills in 6 min", [crash(MIN), crash(3 * MIN), crash(6 * MIN)], "DEGRADED", /^restarted 3 times in 6 min, last: killed \(exit 137\)$/],
  ["out of memory only when ECS says so", [crash(MIN, { containerReason: "OutOfMemoryError: Container killed due to memory usage" }), crash(6 * MIN)], "DEGRADED", /last: out of memory \(exit 137\)/],
  ["failed health checks count, whoever stopped the task", [MIN, 2 * MIN].map((t) => stopped(t, { stoppedReason: "Task failed container health checks", startedBy: "ecs-svc/1" })), "DEGRADED", /last: Task failed container health checks/],
  ["one crash is not a loop", [crash(MIN)], "UP", /1\/1 running/],
  ["old crashes are history", [crash(16 * MIN), crash(20 * MIN)], "UP", /1\/1 running/],
  ["scaling, deployments and people stop tasks too", [stopped(MIN), stopped(2 * MIN), crash(3 * MIN, { stopCode: "UserInitiated", stoppedReason: "Task stopped by user" })], "UP", /1\/1 running/],
  ["a replaced deployment's crashes don't follow the new one", [crash(MIN, { startedBy: "ecs-svc/0" }), crash(2 * MIN, { startedBy: "ecs-svc/0" })], "UP", /1\/1 running/],
];
for (const [name, tasks, want, reason] of restartCases) {
  test(`restarts: ${name}`, () => {
    const d = deriveState(sig({}, { tasks: [task({ startedAt: NOW - 20_000 }), ...tasks], deployments: [dep({ id: "ecs-svc/1" })] }), NOW);
    assert.equal(d.state, want, d.reasons.join(" · "));
    assert.match(d.reasons[0], reason);
  });
}

test("exit codes in words", () => {
  const e = (exitCode?: number, containerReason?: string) => exitText({ exitCode, containerReason });
  assert.deepEqual([e(137), e(139), e(143), e(1), e(0), e(), e(undefined, "CannotPullContainerError")], ["killed (exit 137)", "crashed, segmentation fault (exit 139)", "terminated (exit 143)", "exit 1", "exit 0", undefined, "CannotPullContainerError"]);
});

// ---------- the last rollout's outcome, from ECS's events ----------

const ev = (agoMin: number, message: string): RawEvent => ({ id: `${agoMin}${message}`, at: NOW - agoMin * MIN, message: `(service api) ${message}` });
const failed = ev(20, "(deployment ecs-svc/2) deployment failed: tasks failed to start.");
const back = ev(19.9, "rolling back to deployment ecs-svc/1.");
const restored = ev(17, "(deployment ecs-svc/1) deployment completed.");
const first = ev(600, "(deployment ecs-svc/1) deployment completed.");
const one = [dep({ id: "ecs-svc/1", createdAt: NOW - 601 * MIN })];
const fix = (ageMin: number) => [dep({ id: "ecs-svc/3", rolloutState: "IN_PROGRESS", createdAt: NOW - ageMin * MIN, updatedAt: NOW }), dep({ id: "ecs-svc/1", status: "ACTIVE", createdAt: NOW - 601 * MIN })];
const failedAt = (min: number) => ev(min, "(deployment ecs-svc/2) deployment failed: tasks failed to start.");
// `signal`: what stands beside the state, as a firing alarm does. A rollout that is over doesn't decide how the service is.
const outcomes: [name: string, service: Partial<RawService>, state: State, reasons: string[], signal?: string][] = [
  ["rolled back, and gone from ECS's list", { deployments: one, events: [restored, back, failed, first] }, "UP", ["1/1 running, healthy", "probe 200 in 40ms"], "last rollout failed and was rolled back: tasks failed to start"],
  ["rolling back now: the old deployment's age is not a stuck rollout", { deployments: [dep({ id: "ecs-svc/1", rolloutState: "IN_PROGRESS", createdAt: NOW - 601 * MIN })], tasks: [oldTask], events: [ev(1.9, "rolling back to deployment ecs-svc/1."), ev(2, "(deployment ecs-svc/2) deployment failed: tasks failed to start."), first] }, "DEGRADED", ["rollout failed, rolling back: tasks failed to start"]],
  ["a newer deployment completed", { deployments: [dep({ id: "ecs-svc/3", createdAt: NOW - 9 * MIN })], events: [ev(5, "(deployment ecs-svc/3) deployment completed."), restored, back, failed, first] }, "UP", ["1/1 running, healthy", "probe 200 in 40ms"]],
  ["days later it still says so", { deployments: one, events: [restored, back, failed].map((e) => ({ ...e, at: e.at - 3 * 1440 * MIN })) }, "UP", ["1/1 running, healthy", "probe 200 in 40ms"], "last rollout failed and was rolled back: tasks failed to start"],
  ["rollback is off: a failed current deployment stays failed", { deployments: [dep({ id: "ecs-svc/2", rolloutState: "FAILED", rolloutReason: "ECS deployment circuit breaker: tasks failed to start.", updatedAt: NOW - 61 * MIN }), dep({ id: "ecs-svc/1", status: "ACTIVE", createdAt: NOW - 601 * MIN })] }, "DEGRADED", ["last rollout failed and was not rolled back: ECS deployment circuit breaker: tasks failed to start"]],
  ["only the list knows", { deployments: [dep({ id: "ecs-svc/1", createdAt: NOW - 601 * MIN }), dep({ id: "ecs-svc/2", status: "INACTIVE", rolloutState: "FAILED", createdAt: NOW - 30 * MIN, updatedAt: NOW - 20 * MIN, rolloutReason: "circuit breaker" })] }, "UP", ["1/1 running, healthy", "probe 200 in 40ms"], "last rollout failed and was rolled back: circuit breaker"],
  ["no rollback, and the fix rolls out: a new deployment with its own clock", { running: 2, tasks: [oldTask, newTask(20_000)], deployments: fix(1), events: [failedAt(60), first] }, "DEPLOYING", ["rollout in progress (1m)"], "last rollout failed and was not rolled back: tasks failed to start"],
  ["… between its two tasks", { running: 0, tasks: [stopped(30_000)], deployments: fix(1), events: [failedAt(60), first] }, "DEPLOYING", ["no task running (stop-then-start)", "rollout in progress (1m)"], "last rollout failed and was not rolled back: tasks failed to start"],
  ["… begun a moment before ECS gave up on the failed one", { running: 2, tasks: [oldTask, newTask(20_000)], deployments: [...fix(2), dep({ id: "ecs-svc/2", status: "ACTIVE", rolloutState: "FAILED", createdAt: NOW - 9 * MIN, updatedAt: NOW - 1.9 * MIN })], events: [failedAt(1.9), first] }, "DEPLOYING", ["rollout in progress (2m)"], "last rollout failed and was not rolled back: tasks failed to start"],
  ["the fix after a finished rollback", { running: 2, tasks: [oldTask, newTask(20_000)], deployments: fix(1), events: [restored, back, failed, first] }, "DEPLOYING", ["rollout in progress (1m)"], "last rollout failed and was rolled back: tasks failed to start"],
];
for (const [name, service, want, reasons, signal] of outcomes) {
  test(`last rollout: ${name}`, () => {
    const d = deriveState(sig({}, service), NOW);
    assert.deepEqual([d.state, d.reasons], [want, reasons]);
    assert.deepEqual(d.signals, signal ? [{ source: "rollout", text: signal, since: failedRollout(svc(service))!.at }] : undefined);
  });
}
test("last rollout: once rolled back, a service that stops answering is a change of state again", () => {
  const s = { deployments: one, events: [restored, back, failed, first] };
  assert.equal(deriveState(sig({ probe: bad, targets: tg(0, 1) }, s), NOW).state, "DEGRADED");
  assert.equal(deriveState(sig({}, { ...s, desired: 0, running: 0, tasks: [] }), NOW).signals, undefined, "nobody waits for a stopped one");
});
test("last rollout: one whose outcome nobody saw is not called a failure", () => {
  const two = [dep({ id: "ecs-svc/4", rolloutState: "IN_PROGRESS", createdAt: NOW - MIN }), dep({ id: "ecs-svc/3", status: "ACTIVE", rolloutState: "IN_PROGRESS", createdAt: NOW - 3 * MIN })];
  assert.equal(failedRollout(svc({ deployments: two, events: [{ id: "gap", at: NOW - 2 * MIN, message: GAP_MESSAGE }] })), undefined);
});
test("last rollout: no events and nothing failed", () => assert.equal(failedRollout(svc()), undefined));

// ---------- load balancer during a stop-then-start rollout ----------

test("target groups: one between two tasks is deploying, not failing; a real failure beside it still counts", () => {
  const gap = { arn: `${TG}/a/1`, healthy: 0, unhealthy: 0, desired: 1, deploying: true };
  const fine = { arn: `${TG}/b/2`, healthy: 1, unhealthy: 0, desired: 1 };
  const r = targetGroupsHealth([gap, fine]);
  assert.deepEqual([r.state, r.bad, r.reason], ["DEPLOYING", 0, "1/2 active target groups healthy · a: no new target answers yet"]);
  assert.equal(targetGroupsHealth([gap]).state, "DEPLOYING");
  assert.equal(targetGroupsHealth([gap, { ...fine, healthy: 0 }]).state, "DEGRADED");
  assert.equal(targetGroupsHealth([{ ...gap, healthy: 1 }, fine]).state, "UP", "it answers again");
});

// ---------- RDS and ElastiCache ----------

const RDS: Record<State, string[]> = {
  UP: ["available", "backing-up", "storage-optimization", "storage-config-upgrade", "storage-initialization", "configuring-enhanced-monitoring", "configuring-iam-database-auth", "configuring-log-exports"],
  DEPLOYING: ["creating", "modifying", "rebooting", "renaming", "upgrading", "starting", "stopping", "maintenance", "converting-to-vpc", "moving-to-vpc", "resetting-master-credentials"],
  STOPPED: ["stopped", "deleting", "delete-precheck"],
  DOWN: ["failed", "storage-full", "restore-error", "insufficient-capacity", "upgrade-failed", "incompatible-create", "incompatible-network", "incompatible-option-group", "incompatible-parameters", "incompatible-restore", "inaccessible-encryption-credentials", "inaccessible-encryption-credentials-recoverable"],
  UNKNOWN: ["unknown", "something-new", ""],
  DEGRADED: [], BOX_STOPPED: [],
};
test("RDS: every status in AWS's table has one state, the same on the overview and the map; a new one is unknown", () => {
  for (const [want, list] of Object.entries(RDS)) for (const status of list) assert.equal(rdsState(status).state, want, status);
  assert.deepEqual(stateHealth(rdsState("available")), { health: "ok" });
  assert.deepEqual(stateHealth(rdsState("storage-optimization")), { health: "ok", healthReason: "status storage-optimization" });
  assert.deepEqual([stateHealth(rdsState("maintenance")).health, stateHealth(rdsState("storage-full")).health, stateHealth(rdsState("deleting")).health, stateHealth(rdsState("x")).health], ["warning", "error", "stopped", "unknown"]);
});
test("ElastiCache: a snapshot is not an outage, a failed restore is, a new status is unknown", () => {
  const want: [string, State][] = [["available", "UP"], ["snapshotting", "UP"], ["creating", "DEPLOYING"], ["modifying", "DEPLOYING"], ["rebooting cluster nodes", "DEPLOYING"], ["deleting", "STOPPED"], ["create-failed", "DOWN"], ["restore-failed", "DOWN"], ["incompatible-network", "DOWN"], ["new", "UNKNOWN"]];
  for (const [status, state] of want) assert.equal(cacheState(status).state, state, status);
});
