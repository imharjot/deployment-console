// The Insights side of the log query language. Whether both engines select the same lines can only be shown against
// CloudWatch itself; these tests pin the rules that were learnt there.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ALWAYS, binFor, LEVEL_NOTE, NEVER, PlanError, planQuery, ptrOffset } from "./logplan.ts";
import { parseQuery } from "./logquery.ts";
import type { Level } from "./loglevel.ts";

const plan = (q: string, min: Level = 0, service = "api") => {
  const p = parseQuery(q);
  if (!p.ok) throw new Error(p.error);
  return planQuery(p.q?.node, min, (match) => (match(service) ? ALWAYS : NEVER));
};
const matches = (q: string, msg: string, level: Level = 0) => {
  const p = parseQuery(q);
  if (!p.ok) throw new Error(p.error);
  return p.q!.test({ msg, level, stream: "ecs/api/1", service: "api" });
};

test("an empty query needs no commands and no filter", () => {
  assert.deepEqual(plan(""), { pre: [] });
});

test("text is a case-insensitive literal, with slashes and regex characters escaped", () => {
  assert.equal(plan("a/b.c").filter, "@message like /(?iu)a\\/b\\.c/");
});

test("coalesce never takes more than the 10 arguments Insights allows", () => {
  for (const q of ["status:200", "requestid:*a*", "duration:>100"]) {
    for (const cmd of plan(q).pre.filter((c) => c.includes("coalesce("))) {
      const inner = [...cmd.matchAll(/coalesce\(([^()]*)\)/g)].map((m) => m[1].split(",").length);
      assert.ok(inner.length > 0 && inner.every((n) => n <= 10), cmd);
    }
  }
});

test("a service term is a real expression: Insights refuses 1 = 1 and matches nothing for true", () => {
  assert.equal(plan("service:api").filter, ALWAYS);
  assert.equal(plan("service:other").filter, NEVER);
  assert.equal(plan("service:ap").filter, NEVER);
});

test("a parse name is defined once, however often its field is used", () => {
  const names = plan("status:>=400 OR status:200 OR level:error -level:info", 3).pre.flatMap((c) => [...c.matchAll(/\(\?<(\w+)>/g)].map((m) => m[1]));
  assert.equal(new Set(names).size, names.length);
});

test("what CloudWatch can't run is refused with a sentence, not approximated", () => {
  assert.throws(() => plan("/(?<=a)b/"), PlanError);
  assert.throws(() => plan("/(a)\\1/"), PlanError);
});

test("level ranges and durations with units work, and a comparison without a number is an error", () => {
  assert.equal(matches("level:warn..error", "x", 4), true);
  assert.equal(matches("level:warn..error", "x", 6), false);
  assert.equal(matches("duration:>2s", '{"duration":2500}'), true);
  assert.equal(matches("duration:>2s", '{"duration":1500}'), false);
  assert.match(plan("duration:>2s").filter!, /> 2000/);
  const bad = parseQuery("status:>abc");
  assert.ok(!bad.ok && /needs a number/.test(bad.error));
});

test("no pattern is parsed twice, even when two fields share a name: CloudWatch can't compile that", () => {
  const cmds = plan("duration:>1s took:>5ms responsetime:<9 path:/a url:/b").pre.filter((c) => c.startsWith("parse @message"));
  const shapes = cmds.map((c) => c.replace(/\(\?<\w+>/g, "("));
  assert.equal(new Set(shapes).size, shapes.length);
});

test("ispresent only ever takes a field: CloudWatch can't compile it around a function", () => {
  for (const q of ["duration:>1s", "status:>=500", "a:b"]) assert.doesNotMatch(plan(q).filter!, /ispresent\(\w+\(/);
});

test("loops over alternatives are possessive: Java overflows its stack on them, and the query never ends", () => {
  for (const q of ["msg:x", "user.id:1", "duration:>1s", "level:error"]) {
    for (const cmd of plan(q).pre) assert.doesNotMatch(cmd, /"\]\*\+\)\*(?!\+)/, cmd);
  }
});

test("equality is a pattern, because CloudWatch finds the texts 10 and 10.0 equal", () => {
  assert.doesNotMatch(plan("amount:10").filter!, / = /);
  assert.match(plan("amount:=10").filter!, /like \/\(\?iu\)\^10\\z\//);
});

test("lines without a level pass down to info: what is left out is named", () => {
  assert.equal(plan("", 1).filter, undefined);
  assert.match(plan("", 3).filter!, /^not \(lvraw in \[.*"debug".*\]\)$/);
  assert.doesNotMatch(plan("", 3).filter!, /"info"/);
  assert.match(plan("", 4).filter!, /^lvraw in \[.*"warn".*\]$/);
});

test("a result chosen by level says that stack traces are not in it", () => {
  assert.equal(plan("level:error").note, LEVEL_NOTE);
  assert.equal(plan("", 4).note, LEVEL_NOTE);
  // Lines without a level are in these.
  for (const [q, min] of [["timeout", 0], ["-level:info", 0], ["", 3]] as const) assert.equal(plan(q, min).note, undefined, q);
});

test("a term that ends in a backslash doesn't run on into the next one", () => {
  for (const q of ["C:\\logs\\ done", "C:\\logs\\ OR /health", "/logs\\\\/ /done/", "path:*\\ msg:x\\"]) {
    const p = plan(q);
    for (const text of [...p.pre, p.filter!]) assert.doesNotMatch(text, /\\\\\/(?:[ ),]|$)/, q);
  }
});

test("a filter too long for CloudWatch is refused before it is sent", () => {
  assert.throws(() => plan(Array.from({ length: 40 }, (_, i) => `field${i}:>5`).join(" ")), /too long/);
  assert.doesNotThrow(() => plan("status:>=500 duration:>1s level:error method:GET"));
});

test("a histogram stays within its bar count from five minutes to thirty days", () => {
  for (const ms of [300_000, 3_600_000, 86_400_000, 7 * 86_400_000, 30 * 86_400_000]) assert.ok(ms / binFor(ms).ms <= 120);
  assert.equal(binFor(3_600_000).text, "30s");
});

test("the line pointer gives a position, and anything unexpected gives none", () => {
  const ptr = (b: number[]) => btoa(String.fromCharCode(...b));
  assert.equal(ptrOffset(ptr([0x0a, 0x02, 0x61, 0x62, 0x10, 0xac, 0x02])), BigInt(300));
  for (const p of [undefined, "", "not base64!", ptr([0x0a, 0x7f]), ptr([0x07])]) assert.equal(ptrOffset(p), undefined);
});
