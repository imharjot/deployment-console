import { test } from "node:test";
import assert from "node:assert/strict";
import { parseQuery } from "../../lib/logquery.ts";
import { levelOf, passesMin, type Level } from "../../lib/loglevel.ts";
import { last } from "../../lib/timerange.ts";
import { groupName, lineLink, lineParam, lineParams, lineRef, logsLink, parseLine, readView, requestRange, savedPatch, savedPayload, shortNames, viewPatch, withLevel, type LogView } from "./view.ts";

const NOW = Date.parse("2026-12-21T15:00:00Z");
const read = (url: string) => readView(new URL(url, "http://x").searchParams, NOW);

test("a URL without a range is Live; with one it is that range", () => {
  assert.equal(read("/logs").range, null);
  assert.deepEqual(read("/logs?range=6h").range, { kind: "last", minutes: 360 });
  assert.deepEqual(read("/logs?minutes=1440").range, { kind: "last", minutes: 1440 }, "older links and saved queries");
  const r = read("/logs?from=2026-12-21T14:00:00Z&to=2026-12-21T15:00:00Z").range;
  assert.deepEqual(r, { kind: "between", from: NOW - 3_600_000, to: NOW });
});

test("a range that can't be used says why, and isn't silently Live", () => {
  const v = read("/logs?range=90d");
  assert.ok(v.problem);
  assert.deepEqual(v.range, { kind: "last", minutes: 60 });
});

test("every part of a view survives the URL, one hour included", () => {
  const line = lineRef({ ts: NOW, stream: "ecs/api/0a1b.2", group: "/ecs/acme.staging/api", msg: "boom", copy: 1 });
  const views: Partial<LogView>[] = [
    { q: 'status:>=500 "a b" /x\\/y/i', level: 5, range: { kind: "last", minutes: 60 }, line, query: "stats count(*)\n| limit 5" },
    { q: "", level: 0, range: null, line: null, query: null },
    { q: "x", level: 3, range: { kind: "between", from: NOW - 60_000, to: NOW }, line: null, query: "" },
  ];
  for (const v of views) assert.deepEqual(read(logsLink({ env: "staging", services: ["api", "worker"] }, v)), v);
});

test("a change touches only its own parameters", () => {
  assert.deepEqual(viewPatch({ level: 4 }), { level: "warn" });
  assert.deepEqual(viewPatch({ range: null }), { range: null, from: null, to: null, minutes: null });
  assert.deepEqual(Object.keys(viewPatch({ q: "a" })), ["q"]);
});

test("a line is named by time, copy, text, log group and stream; a link without the group still works; anything else is no line", () => {
  const l = lineRef({ ts: 5, stream: "2026/12/21/[$LATEST]ab.cd", group: "/aws/lambda/health.checks", msg: "text", copy: 0 });
  assert.deepEqual(parseLine(lineParam(l)), l);
  assert.deepEqual(lineParams(l), { stream: l.stream, logGroup: l.group, ts: "5", hash: l.hash, copy: "0" });
  const { group: _group, ...older } = l;
  void _group;
  assert.deepEqual(parseLine(`5.0.${l.hash}.${l.stream}`), older);
  assert.ok(!("logGroup" in lineParams(older)));
  for (const bad of [null, "", "x", "1.2.3", "1.2..s", "1.2.a.g:", "1.2.a.a:b:c"]) assert.equal(parseLine(bad), null);
});

test("a link to a line has fixed moments around it and no filter", () => {
  const v = read(lineLink({ env: "staging", services: ["api"] }, lineRef({ ts: NOW - 9e6, stream: "s", msg: "m", copy: 0 })));
  assert.equal(v.q, "");
  assert.ok(v.range?.kind === "between" && v.range.from < NOW - 9e6 && v.range.to > NOW - 9e6);
});

test("the level written into the filter selects what the level buttons select", () => {
  const lines = ['{"level":"debug","msg":"timeout"}', '{"level":30,"msg":"timeout"}', "timeout without a level", '{"level":"warn","msg":"timeout"}', '{"level":50,"msg":"x"}', "ERROR timeout"];
  for (const q of ["", "timeout", "timeout OR x"]) {
    for (const min of [0, 3, 4, 5] as Level[]) {
      const base = parseQuery(q), folded = parseQuery(withLevel(q, min));
      assert.ok(base.ok && folded.ok);
      const ctx = (msg: string) => ({ msg, level: levelOf(msg), stream: "" });
      const want = lines.filter((l) => (!min || passesMin(levelOf(l), min)) && (base.q?.test(ctx(l)) ?? true));
      assert.deepEqual(lines.filter((l) => folded.q?.test(ctx(l)) ?? true), want, `${q} ${min}`);
    }
  }
});

test("a request is looked for in the chosen range, or around the line when Live", () => {
  const r = { kind: "last", minutes: 60 } as const;
  assert.equal(requestRange(r, NOW, NOW), r);
  assert.deepEqual(requestRange(null, NOW - 60_000, NOW), { kind: "between", from: NOW - 16 * 60_000, to: NOW });
});

test("a log group is called by its name", () => {
  assert.equal(groupName("arn:aws:logs:us-east-1:123456789012:log-group:/aws/lambda/health-checks"), "/aws/lambda/health-checks");
});

test("names in a narrow column lose only the words they share", () => {
  assert.deepEqual(shortNames(["acme-orders", "acme-order-worker"]), ["orders", "order-worker"]);
  assert.deepEqual(shortNames(["api", "api-worker"]), ["api", "api-worker"]);
  assert.deepEqual(shortNames(["Jobs", "Storefront API"]), ["Jobs", "Storefront API"]);
  assert.deepEqual(shortNames(["acme-orders"]), ["acme-orders"]);
});

test("a filter saved for all services is one for all services, also for those that come later", () => {
  const all = savedPayload({ env: "production", services: ["all"] }, { q: "invoice", level: 5, range: null })!;
  assert.deepEqual(all, { env: "production", query: "(invoice) level:>=error", minutes: 60 });
  const { service, group, q, env } = savedPatch(all);
  assert.deepEqual([env, service, group, q], ["production", "all", null, "(invoice) level:>=error"]);
  const one = savedPayload({ env: "production", services: ["billing/pdf"] }, { q: "x", level: 0, range: last(360) })!;
  assert.deepEqual([one.services, one.minutes, savedPatch(one).service], [["billing/pdf"], 360, "billing/pdf"]);
  assert.ok(!("service" in savedPatch({ query: "x", minutes: 60 })), "kept in this browser, without a place: the services chosen now");
  assert.equal(savedPayload({ group: "g" }, { q: "x", level: 0, range: null }), undefined);
});
