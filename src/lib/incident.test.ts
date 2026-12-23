import { test } from "node:test";
import assert from "node:assert/strict";
import { deployDays, deploymentsAround, errorWindow, momentWindow, noIssuesText, readsLogs, requestEnvs, stoppedTask } from "./incident.ts";
import { deriveState } from "./status.ts";
import type { ActivityItem, Issue, ResourceView, Signals } from "./types.ts";

const MIN = 60_000;
const now = Date.parse("2026-10-05T12:00:00Z");
const issue = (o: Partial<Issue> = {}): Issue => ({
  env: "production", envLabel: "Production", protected: true, key: "service:api", kind: "service", name: "API", state: "DOWN", source: "state", reasons: [], ...o,
});
const deploy = (id: string, at: number, o: Partial<ActivityItem> = {}): ActivityItem => ({ id, at, kind: "deploy", tone: "ok", title: id, service: "API", ...o });

const started = (at: number) => ({ events: [{ id: "e", at, message: "has started 1 tasks" }] });

test("deployments around an issue: the newest one, and the newest that had begun when it did", () => {
  const began = now - 30 * MIN;
  const items = [
    deploy("after", now - 5 * MIN),
    // It failed after the issue began, but it began before it: this is the one that caused it.
    deploy("cause", now - 20 * MIN, { tone: "bad", ...started(now - 31 * MIN) }),
    deploy("other service", now - 2 * MIN, { service: "Worker" }),
    deploy("older", now - 300 * MIN),
    { ...deploy("a problem", now - MIN), kind: "problem" as const },
  ];
  const ids = (list: ActivityItem[], i: Issue) => {
    const { last, before, failed } = deploymentsAround(list, i, now);
    return [last?.id, before?.id, failed?.id];
  };
  assert.deepEqual(ids(items, issue({ since: began })), ["after", "cause", "cause"]);
  assert.deepEqual(ids(items.slice(0, 1), issue({ since: began })), ["after", undefined, undefined]);
  assert.deepEqual(ids(items, issue({ seenSince: now - 200 * MIN })), ["after", "older", undefined]);
  assert.deepEqual(ids(items, issue()), ["after", "after", undefined], "nobody knows when it began: the newest one");
  assert.deepEqual(ids([], issue({ since: began })), [undefined, undefined, undefined]);
});

test("an issue that goes on through a later failed rollout: that rollout is the last deployment, and what the links open", () => {
  const items = [deploy("rolled back", now - 13 * MIN, { tone: "bad", ...started(now - 18 * MIN) }), deploy("good", now - 181 * MIN)];
  for (const i of [issue({ seenSince: now - 180 * MIN }), issue({ since: now - 180 * MIN })]) {
    const { last, before, failed } = deploymentsAround(items, i, now);
    assert.deepEqual([last?.id, before?.id, failed?.id], ["rolled back", "good", "rolled back"]);
    assert.deepEqual(momentWindow(i, now, failed), { from: now - 28 * MIN, to: now });
    assert.deepEqual(errorWindow(i, now, failed), { from: now - 190 * MIN, to: now }, "error lines still go back to its start");
  }
});

test("an issue older than the console's own look at it began with a rollout that failed shortly before, not one of days ago", () => {
  const failed = (agoMin: number) => deploy("failed", now - agoMin * MIN, { tone: "bad", ...started(now - (agoMin + 5) * MIN) });
  const of = (i: Issue, d: ActivityItem) => deploymentsAround([d], i, now).failed?.id;
  const seen = issue({ seenSince: now - 8 * MIN });
  assert.equal(of(seen, failed(20)), "failed");
  assert.deepEqual(errorWindow(seen, now, failed(20)).from, now - 35 * MIN, "the failure itself is in the window");
  assert.equal(of(seen, failed(5 * 1440)), undefined, "five days ago: another matter");
  assert.equal(of(seen, deploy("fine", now - 20 * MIN)), undefined, "a deployment that went well began nothing");
  assert.equal(of(issue({ since: now - 8 * MIN }), failed(20)), undefined, "a known start stays");
  assert.equal(of(issue(), failed(20)), "failed");
  assert.equal(of(issue(), failed(5 * 1440)), undefined);
});

test("an issue about a failed rollout opens that rollout, however long ago it was", () => {
  const at = now - 3 * 1440 * MIN;
  const items = [deploy("the fix", now - 2 * MIN, { tone: "info" }), deploy("failed", at, { tone: "bad", ...started(at - 40 * MIN) })];
  // In the words deriveState() gives it: as a reason of the state, and as what stands beside it.
  const dep = { id: "ecs-svc/2", status: "PRIMARY", rolloutState: "FAILED", taskDefinition: "td:1", desired: 1, running: 1, pending: 0, failedTasks: 0, createdAt: at, updatedAt: at };
  const service = {
    name: "api", cluster: "acme", status: "ACTIVE", desired: 1, running: 1, pending: 0, launchType: "EC2", deployments: [dep], tasks: [], taskDef: null,
    targetGroupArns: [], circuitBreaker: true, tags: {}, securityGroups: [], subnets: [],
  };
  const { reasons } = deriveState({ runtime: { ok: true, value: service }, fetchedAt: now } as unknown as Signals, now);
  for (const i of [issue({ seenSince: now - 8 * MIN, reasons }), issue({ source: "rollout", since: at + MIN })]) {
    const { failed } = deploymentsAround(items, i, now);
    assert.equal(failed?.id, "failed", i.reasons.join());
    assert.deepEqual(momentWindow(i, now, failed), { from: at - 50 * MIN, to: at + 20 * MIN }, "a slow rollout is in the window to its end");
  }
});

test("deployments are read back to a week before the issue began, 30 days at most", () => {
  const days = (o: Partial<Issue>) => deployDays(issue(o), now);
  assert.deepEqual([{}, { since: now - 5 * MIN }, { seenSince: now - 6.5 * 1440 * MIN }, { since: now - 90 * 1440 * MIN }].map(days), [7, 8, 14, 30]);
});

test("the stopped task: the newest that died, never one a deployment or a person stopped", () => {
  const view = (items: ResourceView["properties"][number]["items"]) => ({ properties: [{ title: "Health", items: [] }, { title: "Tasks", items }] });
  const died = { label: "Stopped 1a2b", value: "Essential container in task exited · out of memory (exit 137)", at: now - 3 * MIN, tone: "bad" as const, href: "/logs?x" };
  assert.equal(stoppedTask(view([{ label: "Task 9", value: "RUNNING", tone: "warn" }, { ...died, at: now - 9 * MIN }, died, { label: "Stopped 3c", value: "Scaling", at: now, tone: "muted" }])), died);
  assert.equal(stoppedTask(view([{ label: "Stopped 3c", value: "Scaling", at: now, tone: "muted" }])), undefined);
  assert.equal(stoppedTask(undefined), undefined);
});

test("windows: error lines from just before it began until now, at most six hours; the moment itself for the Logs link", () => {
  assert.deepEqual(errorWindow(issue({ since: now - 30 * MIN }), now), { from: now - 40 * MIN, to: now });
  assert.deepEqual(errorWindow(issue({ since: now - 3 * 24 * 60 * MIN }), now), { from: now - 360 * MIN, to: now });
  assert.deepEqual(errorWindow(issue(), now), { from: now - 60 * MIN, to: now }, "unknown start: the last hour");
  assert.deepEqual(momentWindow(issue({ since: now - 90 * MIN }), now), { from: now - 100 * MIN, to: now - 70 * MIN });
  assert.deepEqual(momentWindow(issue({ since: now - 5 * MIN }), now), { from: now - 15 * MIN, to: now }, "never past now");
});

test("log queries are billed: only the first few services that are really broken are read", () => {
  const many = Array.from({ length: 8 }, (_, i) => issue({ key: `service:s${i}` }));
  const list = [issue({ key: "database:pg", kind: "database" }), issue({ key: "service:blind", state: "UNKNOWN" }), ...many];
  assert.deepEqual([...readsLogs(list)], ["production/service:s0", "production/service:s1", "production/service:s2", "production/service:s3", "production/service:s4"]);
});

test("request charts: the environments with issues, worst first; the protected ones when nothing is wrong", () => {
  const envs = [{ id: "staging", protected: false }, { id: "production", protected: true }, { id: "eu", protected: true }];
  assert.deepEqual(requestEnvs([issue({ env: "staging" }), issue({ env: "" }), issue(), issue({ env: "staging" })], envs), ["staging", "production"]);
  assert.deepEqual(requestEnvs([], envs), ["production", "eu"]);
  assert.deepEqual(requestEnvs([], [{ id: "staging", protected: false }]), ["staging"], "without a protected one: the first");
  assert.deepEqual(requestEnvs([], []), []);
});

test("an empty list is only 'no issues' when everything was read", () => {
  assert.match(noIssuesText("clear"), /^No open issues/);
  for (const s of ["partial", "nothing", "checking", "unknown"] as const) assert.doesNotMatch(noIssuesText(s), /^No open issues/, s);
});
