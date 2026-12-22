import { test } from "node:test";
import assert from "node:assert/strict";
import { parseQuery } from "../../lib/logquery.ts";
import { levelOf } from "../../lib/loglevel.ts";
import { addTerm, fieldsOf, requestOf } from "./detail.ts";

const finds = (q: string, msg: string) => {
  const p = parseQuery(q);
  assert.ok(p.ok, q);
  return p.q!.test({ msg, level: levelOf(msg), stream: "" });
};
const PINO = '{"level":50,"time":1766325600000,"req":{"id":"b7c1e2d4-aaaa","method":"GET","url":"/orders/123?page=2","headers":{"x-a":"1"}},"err":{"type":"Error","message":"a \\"b\\""},"n":1.50,"ok":true,"none":null,"tags":["a","b"],"msg":"failed"}';
const LINES = [PINO, 'app-1 | {"level":"error","requestId":"r-1234567","took":45}', 'time=2026-12-21T14:00:00Z level=WARN msg="slow query" took=1.2s user.id=42', "plain text"];

test("fields: nested keys are dotted, logfmt is read, plain text has none", () => {
  const f = Object.fromEntries(fieldsOf(PINO).map((x) => [x.key, x.value]));
  assert.equal(f["req.method"], "GET");
  assert.equal(f["req.headers.x-a"], "1");
  assert.equal(f["err.message"], 'a "b"');
  assert.equal(f.tags, '["a","b"]');
  assert.deepEqual(fieldsOf(LINES[2]).map((x) => x.key), ["time", "level", "msg", "took", "user.id"]);
  assert.deepEqual(fieldsOf(LINES[3]), []);
  assert.equal(fieldsOf(LINES[1]).length, 3, "behind a collector's prefix");
});

test("every term offered finds its own line, and with a minus leaves it out", () => {
  for (const msg of LINES) for (const f of fieldsOf(msg)) if (f.term) {
    assert.ok(finds(f.term, msg), f.term);
    assert.ok(!finds(`-${f.term}`, msg), `-${f.term}`);
  }
  const terms = Object.fromEntries(fieldsOf(PINO).map((x) => [x.key, x.term]));
  assert.equal(terms.level, "level:error");
  assert.ok(terms["req.url"]?.startsWith("req.url:="));
});

test("the id of a request: known names in any spelling, long ones as text across services", () => {
  assert.deepEqual(requestOf(fieldsOf(PINO)), { key: "req.id", value: "b7c1e2d4-aaaa", term: '"b7c1e2d4-aaaa"' });
  assert.equal(requestOf(fieldsOf(LINES[1]))?.key, "requestId");
  assert.equal(requestOf(fieldsOf('{"trace_id":"0af7651916cd43dd","request_id":"abcdefgh"}'))?.key, "trace_id", "the widest id first");
  assert.equal(requestOf(fieldsOf('{"reqId":12,"msg":"x"}'))?.term, "reqId:=12", "a short id stays with its field");
  assert.equal(requestOf(fieldsOf('{"requestId":null,"user":{"id":7}}')), null);
});

test("an id without a digit but zero is no request: tracers write it when nothing is traced", () => {
  assert.equal(requestOf(fieldsOf('{"msg":"started","trace_id":"00000000000000000000000000000000"}')), null);
  assert.equal(requestOf(fieldsOf('{"trace_id":"00000000-0000-0000-0000-000000000000","requestId":"r-1234567"}'))?.key, "requestId");
});

test("a number longer than a double holds keeps its digits, and its term finds the line", () => {
  const line = '{"msg":"order paid","orderId":7215489345123456789,"trace_id":12345678901234567890,"items":[7215489345123456789]}';
  const f = fieldsOf(line);
  assert.deepEqual(f.map((x) => x.value), ["order paid", "7215489345123456789", "12345678901234567890", "[7215489345123456789]"]);
  for (const x of f.slice(1, 3)) assert.ok(x.term && finds(x.term, line), x.key);
  assert.equal(requestOf(f)?.term, '"12345678901234567890"');
});

test("a term joins the filter as one more condition", () => {
  assert.equal(addTerm("", "a:=1"), "a:=1");
  assert.equal(addTerm("x", "a:=1"), "x a:=1");
  assert.equal(addTerm("x a:=1", "a:=1"), "x a:=1");
  assert.equal(addTerm('x AND a:="1"', "a:=1"), 'x AND a:="1"', "the same condition in other words");
  const q = addTerm("timeout OR slow", "level:error");
  assert.ok(!finds(q, "INFO timeout"), "the OR is kept together");
  assert.ok(finds(q, "ERROR slow"));
  assert.equal(addTerm("(timeout OR slow)", "a:=1"), "(timeout OR slow) a:=1");
  assert.equal(addTerm("(a OR b) OR (c)", "x"), "((a OR b) OR (c)) x");
});

test("a value that is one side of an OR can still be asked for alone", () => {
  const get = '{"method":"GET"}', slow = '{"method":"POST","msg":"slow"}';
  const q = addTerm("slow OR method:=GET", "method:=GET");
  assert.ok(finds(q, get) && !finds(q, slow), q);
  assert.equal(addTerm("(slow OR method:=GET)", "method:=GET"), "(slow OR method:=GET) method:=GET");
});

test("only these after leave these out, and the other way round, turns the condition over", () => {
  assert.equal(addTerm("method:=GET", "-method:=GET"), "-method:=GET");
  assert.equal(addTerm("timeout -method:=GET slow", "method:=GET"), "timeout method:=GET slow");
  assert.equal(addTerm('a NOT method:="GET"', "method:=GET"), "a method:=GET");
  assert.equal(addTerm("(slow OR -method:=GET) x", "method:=GET"), "(slow OR -method:=GET) x method:=GET", "inside an OR it stays");
});
