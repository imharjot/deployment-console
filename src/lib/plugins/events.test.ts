import { test } from "node:test";
import assert from "node:assert/strict";
import { ciFailedEvent, createGate, eventKey, matches, newFailures, parseSubscription, route, type ConsoleEvent, type Subscription } from "./events.ts";

const svc = (type: "service.down" | "service.recovered", env = "staging", prot = false, at = 1): ConsoleEvent => ({
  type, at, url: "u", env, envLabel: env, protected: prot, key: "service:api", name: "api", state: type === "service.down" ? "DOWN" : "UP", previous: type === "service.down" ? "UP" : "DOWN", reasons: [],
});
const ci = (env?: string, prot?: boolean): ConsoleEvent => ({ type: "ci.failed", at: 1, url: "u", repo: "acme/api", branch: "main", workflow: "test", title: "t", sha: "abc", actor: "me", runId: 7, env, protected: prot });
const sub = (types: Subscription["types"], envs: Subscription["envs"] = "all"): Subscription => ({ types, envs });

test("subscription: event types", () => {
  assert.equal(matches(sub(["service.down"]), svc("service.down")), true);
  assert.equal(matches(sub(["service.down"]), svc("service.recovered")), false);
  assert.equal(matches(sub([]), { type: "test", at: 1, url: "u", message: "m" }), true); // tests always go through
});

test("env filter: all / protected / explicit list; CI without an env only matches 'all'", () => {
  const types: Subscription["types"] = ["service.down", "ci.failed"];
  assert.equal(matches(sub(types, "protected"), svc("service.down", "production", true)), true);
  assert.equal(matches(sub(types, "protected"), svc("service.down", "staging", false)), false);
  assert.equal(matches(sub(types, ["staging"]), svc("service.down", "staging")), true);
  assert.equal(matches(sub(types, ["staging"]), svc("service.down", "production", true)), false);
  assert.equal(matches(sub(types, "all"), ci()), true);
  assert.equal(matches(sub(types, "protected"), ci()), false);
  assert.equal(matches(sub(types, "protected"), ci("production", true)), true);
  assert.equal(matches(sub(types, ["staging"]), ci("staging", false)), true);
});

test("route: only enabled, notify-capable, subscribed integrations", () => {
  const list = [
    { id: "slack", enabled: true, capabilities: ["notify"], subscription: sub(["service.down"]) },
    { id: "hook", enabled: false, capabilities: ["notify"], subscription: sub(["service.down"]) },
    { id: "jira", enabled: true, capabilities: ["tickets"], subscription: sub(["service.down"]) },
    { id: "prod-only", enabled: true, capabilities: ["notify"], subscription: sub(["service.down"], "protected") },
  ];
  assert.deepEqual(route(list, svc("service.down")).map((i) => i.id), ["slack"]);
  assert.deepEqual(route(list, svc("service.down", "production", true)).map((i) => i.id), ["slack", "prod-only"]);
});

test("dedupe: same key per integration suppressed for the window, independent across integrations", () => {
  const ask = createGate(60_000);
  const run = { ...ci("staging"), runId: 9 } as ConsoleEvent;
  assert.equal(ask("slack", run, 0), 0);
  assert.equal(ask("slack", run, 30_000), undefined); // a watcher that fires twice
  assert.equal(ask("hook", run, 30_000), 0);
  assert.equal(ask("slack", svc("service.down"), 30_000), 0); // different news
  assert.equal(ask("slack", run, 60_000), 0); // window elapsed
});

test("a state that comes back within the minute waits for its end; the last message always matches the state", () => {
  const [down, up] = [svc("service.down"), svc("service.recovered")];
  const ask = createGate(60_000);
  assert.deepEqual([ask("slack", down, 0), ask("slack", down, 5_000), ask("slack", up, 20_000)], [0, undefined, 0], "said once, then the recovery");
  assert.equal(ask("slack", down, 40_000), 20_000, "down again: at the end of the minute");
  assert.equal(ask("slack", down, 45_000), undefined, "one of them waits already");
  assert.equal(ask("slack", down, 60_000, true), 0, "still down then: said");
  // It flaps on and ends as the last message says: nothing more.
  assert.equal(ask("slack", up, 70_000), 10_000);
  assert.equal(ask("slack", down, 75_000), undefined);
  assert.equal(ask("slack", down, 80_000, true), undefined);
  assert.equal(ask("slack", up, 200_000), 0);
  assert.equal(ask("slack", svc("service.down", "production"), 200_000), 0, "another environment's");
});

test("one open incident is said once per level, however often the state changes, and again only after a recovery was said", () => {
  const [down, degraded, up] = [svc("service.down"), { ...svc("service.down"), type: "service.degraded" } as ConsoleEvent, svc("service.recovered")];
  const M = 60_000;
  const [reachedDown, reachedDegraded] = [{ type: "service.down", heard: true }, { type: "service.degraded", heard: true }] as const;
  const ask = createGate(M);
  assert.equal(ask("slack", degraded, 0), 0, "it opens");
  assert.equal(ask("slack", down, 10_000, false, reachedDegraded), 0, "it got worse");
  assert.equal(ask("slack", degraded, 5 * M, false, reachedDown), undefined, "a crash loop goes back and forth");
  assert.equal(ask("slack", down, 10 * M, false, reachedDown), undefined);
  assert.equal(ask("slack", up, 15 * M, false, reachedDown), 0);
  assert.equal(ask("slack", down, 20 * M), 0, "the next incident");
  assert.equal(ask("slack", down, 30 * M), 0, "one after a stop on purpose, which nobody was told about");
  // A recovery that had to wait for the end of its minute, and down once more in what is still the same incident.
  assert.equal(ask("slack", up, 31 * M, false, reachedDown), 0);
  assert.equal(ask("slack", down, 31 * M, false), 0);
  assert.equal(ask("slack", up, 31.5 * M, false, reachedDown), 0.5 * M);
  assert.equal(ask("slack", up, 32 * M, true), 0);
  assert.equal(ask("slack", down, 33 * M, false, reachedDown), 0, "the channel believes that it is fine");
});

test("a recovery is only said to who was told of the problem; after a restart, to who would have been", () => {
  const [down, up] = [svc("service.down"), svc("service.recovered")];
  assert.equal(createGate()("slack", up, 0, false, { type: "service.degraded", heard: false }), undefined, "it was degraded, which this one doesn't get");
  assert.equal(createGate()("slack", up, 0, false, { type: "service.down", heard: true }), 0);
  assert.equal(createGate()("slack", down, 0, false, { type: "service.down", heard: true }), undefined, "still open after a restart: said before it");
  assert.equal(createGate()("slack", down, 0, false, { type: "service.degraded", heard: false }), 0, "the first it hears of it");
  const ask = createGate();
  assert.deepEqual([ask("slack", down, 0), ask("slack", up, 10, false, { type: "service.down", heard: true })], [0, 0]);
  assert.equal(ask("slack", up, 600_000, false, { type: "service.degraded", heard: false }), undefined, "the last it heard was a recovery");
});

test("event keys: service transitions share a key across time; actions and CI attempts don't collide", () => {
  assert.equal(eventKey(svc("service.down", "staging", false, 1)), eventKey(svc("service.down", "staging", false, 999)));
  assert.notEqual(eventKey(svc("service.down", "staging")), eventKey(svc("service.down", "production")));
  const a = { type: "action", at: 1, url: "u", env: "staging", envLabel: "Staging", protected: false, target: "api", action: "restart", actor: "x", result: "ok" } as const;
  assert.notEqual(eventKey(a), eventKey({ ...a, at: 2 }));
  assert.notEqual(eventKey(ci()), eventKey({ ...(ci() as Extract<ConsoleEvent, { type: "ci.failed" }>), attempt: 2 }));
});

test("parseSubscription drops unknown types and malformed env ids", () => {
  assert.deepEqual(parseSubscription({ types: ["service.down", "nope", "service.down", "test"], envs: ["staging", "Bad Env!", 3] }), { types: ["service.down"], envs: ["staging"] });
  assert.deepEqual(parseSubscription({ types: [], envs: "protected" }), { types: [], envs: "protected" });
  assert.equal(parseSubscription(null).envs, "all");
});

test("CI watcher: only completed failures newer than the mark; the mark advances past everything seen", () => {
  const runs = [
    { id: 1, status: "completed", conclusion: "failure", updatedAt: "2026-09-26T10:00:00Z" },
    { id: 2, status: "completed", conclusion: "success", updatedAt: "2026-09-26T10:05:00Z" },
    { id: 3, status: "in_progress", conclusion: null, updatedAt: "2026-09-26T10:06:00Z" },
    { id: 4, status: "completed", conclusion: "timed_out", updatedAt: "2026-09-26T10:07:00Z" },
    { id: 5, status: "completed", conclusion: "cancelled", updatedAt: "2026-09-26T10:08:00Z" },
  ];
  const mark = Date.parse("2026-09-26T10:01:00Z");
  const r = newFailures(runs, mark);
  assert.deepEqual(r.failed.map((x) => x.id), [4]);
  assert.equal(r.hwm, Date.parse("2026-09-26T10:08:00Z"));
  // A restart with the persisted mark re-announces nothing.
  assert.deepEqual(newFailures(runs, r.hwm).failed, []);
  assert.equal(newFailures(runs, r.hwm).hwm, r.hwm);
});

test("ciFailedEvent maps the branch to the env that deploys it", () => {
  const run = { id: 9, status: "completed", conclusion: "failure", updatedAt: "2026-09-26T10:00:00Z", repo: "acme/api", branch: "master", workflow: "deploy", title: "ship", sha: "abc", actor: "me", attempt: 2, url: "https://gh/run/9" };
  const envs = [{ id: "staging", protected: false, branch: "staging" }, { id: "production", protected: true, branch: "master" }];
  const e = ciFailedEvent(run, envs, "https://c/ci");
  assert.equal(e.type, "ci.failed");
  assert.deepEqual(e.type === "ci.failed" && [e.env, e.protected, e.runId, e.attempt, e.runUrl, e.url], ["production", true, 9, 2, "https://gh/run/9", "https://c/ci"]);
  const other = ciFailedEvent({ ...run, branch: "feature/x" }, envs, "https://c/ci");
  assert.equal(other.type === "ci.failed" && other.env, undefined);
});

// Wave C (C2): agent notifications, delivered through the agent outbox.
test("agent events: subscribable, keyed per request / run, rendered without secrets, env filters apply to approvals", async () => {
  const { EVENT_TYPES, describe } = await import("./events.ts");
  for (const t of ["agent.approval_needed", "agent.run_finished", "agent.run_failed"]) assert.ok((EVENT_TYPES as readonly string[]).includes(t), t);
  const ask: ConsoleEvent = { type: "agent.approval_needed", at: 1, url: "u", runId: "r1", op: "services.restart", summary: "Restart api in Production (protected)", env: "production", envLabel: "Production", protected: true, approvalId: "a1", requestedFor: "alice@acme.test" };
  assert.equal(eventKey(ask), "agent.approval_needed:a1");
  assert.equal(matches(sub(["agent.approval_needed"], "protected"), ask), true);
  assert.equal(matches(sub(["agent.approval_needed"], ["staging"]), ask), false);
  const d = describe(ask);
  assert.equal(d.tone, "warn");
  assert.match(d.title, /An agent asks to: Restart api/);
  assert.ok(d.fields.some(([k, v]) => k === "Agent acts for" && v === "alice@acme.test"));
  assert.ok(d.fields.some(([k, v]) => k === "Environment" && v === "Production (protected)"));
  assert.equal(d.fields.some(([k]) => k === "Expires"), false, "no expiry given, none shown");
  assert.deepEqual(describe({ ...ask, expiresAt: Date.UTC(2026, 9, 5, 14, 7, 30) }).fields.find(([k]) => k === "Expires"), ["Expires", "2026-10-05 14:07 UTC"]);
  assert.deepEqual(d.links, [{ label: "Review in console", url: "u" }]);
  const failed: ConsoleEvent = { type: "agent.run_failed", at: 1, url: "u", runId: "r1", title: "Investigate api", kind: "assistant", error: "deadline exceeded" };
  assert.equal(eventKey(failed), "agent.run_failed:r1");
  assert.equal(describe(failed).tone, "bad");
  assert.equal(matches(sub(["agent.run_failed"], "protected"), failed), false, "a run has no environment: only 'all' wants it");
  assert.deepEqual(parseSubscription({ types: ["agent.run_finished", "nope"] }).types, ["agent.run_finished"]);
});
