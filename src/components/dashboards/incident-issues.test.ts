// A block of the incident view, from what the APIs answer: the cause is on it, and a part that couldn't be read says so
// without taking the rest along.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderChild, srcUrl } from "../../lib/render-tsx.ts";

const o = renderChild(`
const { createElement: h } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { SWRConfig, unstable_serialize } = await import("swr");
const { IssueBlocks } = await import(${srcUrl("components/dashboards/incident-issues.tsx")});
const now = Date.now(), MIN = 60_000, DAY = 1440 * MIN, dash = (url) => unstable_serialize(["dash", url]);
const at = { env: "production", envLabel: "Production", protected: true };
const api = { ...at, key: "service:api", kind: "service", name: "API", state: "DOWN", source: "state", reasons: ["0 of 2 running"], since: now - 9 * MIN };
const disk = { ...at, key: "database:pg", kind: "database", name: "pg", state: "DEGRADED", source: "alarm", reasons: ["alarm pg-disk: FreeStorageSpace < 5 GB"], since: now - 60 * MIN };
const tasks = [{ label: "Stopped 1a2b", value: "Essential container in task exited · out of memory (exit 137)", at: now - 8 * MIN, tone: "bad", href: "/logs?task" }];
const restart = { name: "restart", label: "Restart", enabled: false, why: "needs developer" };
const overview = { services: [{ key: "service:api", properties: [{ title: "Tasks", items: tasks }], actions: [restart] }], infra: [] };
const deploy = { id: "d", at: now - 12 * MIN, kind: "deploy", tone: "ok", title: "Deployed · revision 60", service: "API" };
const feed = { items: [deploy], history: [], from: now - 8 * DAY, omitted: 0, freshness: {} };
const changes = (days) => dash("/api/activity?env=production&range=" + days + "d");
const loaded = { [dash("/api/overview?env=production")]: { data: { value: overview, at: now } }, [changes(8)]: { data: { value: feed, at: now } } };
const failed = { ...loaded, [changes(8)]: { error: new Error("database is locked") } };
const rolledBack = { ...deploy, id: "r", at: now - 13 * MIN, tone: "bad", title: "Rolled back · revision 62", events: [{ id: "e", at: now - 18 * MIN, message: "started" }] };
const goesOn = { ...api, since: undefined, seenSince: now - 180 * MIN };
const later = { ...loaded, [changes(8)]: { data: { value: { ...feed, items: [rolledBack, { ...deploy, at: now - 181 * MIN }] }, at: now } } };
const alarm = { ...api, source: "alarm", since: now - 7.5 * DAY };
const rolled = { ...api, state: "DEGRADED", source: "rollout", reasons: ["last rollout failed and was rolled back"], since: now - 60 * MIN };
const quiet = { ...loaded, [changes(15)]: { data: { value: { ...feed, items: [], from: now - 15 * DAY }, at: now } } };
const cut = { ...quiet, [changes(15)]: { data: { value: { ...feed, items: [{ ...deploy, service: "Worker", at: now - 2 * DAY }], from: now - 15 * DAY, omitted: 90 }, at: now } } };
const html = (issues, state) => renderToStaticMarkup(h(SWRConfig, { value: { provider: () => new Map(Object.entries(state)) } }, h(IssueBlocks, { issues })));
const text = (x) => x.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\\s+/g, " ");
console.log(JSON.stringify({
  all: text(html([api, disk], loaded)), failed: text(html([api], failed)), later: html([goesOn], later), laterText: text(html([goesOn], later)),
  rolled: text(html([rolled], loaded)),
  quiet: html([alarm], quiet), cut: html([alarm], cut), now,
}));`) as Record<"all" | "failed" | "later" | "laterText" | "rolled" | "quiet" | "cut", string> & { now: number };

test("a block names the reason, the deployment before it and why its task stopped, and offers what to do", () => {
  for (const x of [/0 of 2 running/, /Deployed · revision 60/, /out of memory \(exit 137\)/, /Newest errors/, /Logs at that time/, /Compare or switch revision/, /Restart/])
    assert.match(o.all, x);
});

test("a block is marked by what raised it, in the words of the strip and the drawer: only a resource's own state is called one", () => {
  assert.match(o.all, /^ Down API Production down since/);
  assert.match(o.all, / Alarm pg Production firing since/);
  assert.match(o.rolled, /^ Failed rollout API Production failed /);
  assert.doesNotMatch(o.rolled, /Degraded/i);
});

test("a firing alarm on a database is a block like any other, without the rows of a service", () => {
  assert.match(o.all, /alarm pg-disk: FreeStorageSpace < 5 GB|alarm pg-disk: FreeStorageSpace &lt; 5 GB/);
  assert.equal(o.all.match(/Stopped task/g)?.length, 1);
});

test("a source that can't be read says so; the rest of the block stays", () => {
  assert.match(o.failed, /Last deployment Couldn't be read: database is locked/);
  assert.match(o.failed, /out of memory/);
  assert.match(o.failed, /Newest errors/);
});

test("a rollout that failed while the issue went on is the last deployment, and the links open it", () => {
  assert.match(o.laterText, /Last deployment Rolled back · revision 62.*Last before it began Deployed · revision 60/);
  assert.match(o.laterText, /Logs of the failed rollout Metrics of the failed rollout/);
  const from = new Date(o.now - 28 * 60_000).toISOString(); // ten minutes before it began
  assert.ok(o.later.replaceAll("%3A", ":").includes(`from=${from}`), from);
  assert.match(o.all, /Logs at that time/, "a deployment that went well leaves the links at the issue's start");
  assert.equal(o.all.match(/Last before it began/g), null, "one row when it is the same deployment");
});

test("no deployment is only claimed for the time that was read", () => {
  const since = (html: string) => /None known since <time[^>]*dateTime="([^"]+)"/i.exec(html)?.[1];
  const ago = (days: number) => new Date(o.now - days * 86_400_000).toISOString();
  assert.equal(since(o.quiet), ago(15), "a week before the alarm began");
  assert.equal(since(o.cut), ago(2), "older entries were left out of the answer");
});
