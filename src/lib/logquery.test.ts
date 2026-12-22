import { test } from "node:test";
import assert from "node:assert/strict";
import type { Level } from "./loglevel.ts";
import { andTerms, barIn, parseQuery, type LineCtx } from "./logquery.ts";

const pino = (o: Record<string, unknown>, level: Level = 3, stream = "ecs/api/abc"): LineCtx => ({ msg: JSON.stringify(o), level, stream });
const text = (msg: string, level: Level = 0, stream = "ecs/worker/def"): LineCtx => ({ msg, level, stream });
const q = (s: string) => {
  const r = parseQuery(s);
  if (!r.ok) throw new Error(`${s}: ${r.error}`);
  return r.q!;
};

const GET200 = pino({ level: 30, req: { method: "GET", url: "/api/v2/products?page=3" }, res: { statusCode: 200 }, responseTime: 42.5, msg: "request completed" });
const POST500 = pino({ level: 50, req: { method: "POST", url: "/api/v2/orders" }, res: { statusCode: 503 }, responseTime: 1840, msg: "order create failed" }, 5);
const GO = text('time=2026-09-25T14:38:41Z level=WARN msg="smtp rate limited" retry_in=2s took=38ms', 4);

test("plain terms are case-insensitive substrings; implicit AND", () => {
  assert.ok(q("request completed").test(GET200));
  assert.ok(!q("request failed").test(GET200));
  assert.ok(q("SMTP").test(GO));
});

test('"phrases", -negation, NOT, OR and parentheses', () => {
  assert.ok(q('"order create"').test(POST500));
  assert.ok(!q('"create order"').test(POST500));
  assert.ok(q("-health").test(GET200));
  assert.ok(!q("NOT products").test(GET200));
  assert.ok(q("smtp OR prisma").test(GO));
  assert.ok(q("(smtp OR prisma) level:warn").test(GO));
  assert.ok(!q("(smtp OR prisma) level:error").test(GO));
});

test("level names and comparisons use the sniffed level", () => {
  assert.ok(q("level:error").test(POST500));
  assert.ok(q("@level:>=warn").test(GO));
  assert.ok(!q("level:>=warn").test(GET200));
  const bad = parseQuery("level:loud");
  assert.ok(!bad.ok && /unknown level/.test(bad.error), "unknown level is reported, not silently empty");
});

test("JSON field aliases: status, method, path, duration; ranges and wildcards", () => {
  assert.ok(q("status:200").test(GET200));
  assert.ok(q("status:>=500").test(POST500));
  assert.ok(q("status:500..599").test(POST500));
  assert.ok(!q("status:500..599").test(GET200));
  assert.ok(q("method:post").test(POST500));
  assert.ok(q("path:/api/v2/orders*").test(POST500));
  assert.ok(q('path:"/api/v2/products*"').test(GET200));
  assert.ok(q("duration:>1000").test(POST500));
  assert.ok(!q("duration:>1000").test(GET200));
  assert.ok(q("req.url:/api/v2/orders").test(POST500), "a dotted key walks into the object");
});

test("logfmt fields with unit suffixes", () => {
  assert.ok(q("took:<100").test(GO));
  assert.ok(q("retry_in:>=2000").test(GO), "2s → 2000ms");
  assert.ok(q('msg:"smtp rate limited"').test(GO));
});

test("service / stream filter for merged multi-service logs", () => {
  assert.ok(q("service:worker").test(GO));
  assert.ok(!q("service:worker").test(GET200));
  assert.ok(q("service:*api*").test(GET200));
});

test("/regex/flags and word wildcards", () => {
  assert.ok(q("/order (create|update) failed/").test(POST500));
  assert.ok(q("/SMTP/i").test(GO));
  assert.ok(!q("/SMTP/").test(GO));
  assert.ok(q("prod*cts").test(GET200));
});

test("missing field is false, so -field:x keeps lines without it", () => {
  assert.ok(!q("status:200").test(GO));
  assert.ok(q("-status:200").test(GO));
});

test("errors carry a position; empty query is null", () => {
  const r1 = parseQuery('"unclosed');
  assert.equal(r1.ok, false);
  const r2 = parseQuery("(a OR b");
  assert.ok(!r2.ok && /missing \)/.test(r2.error));
  const r3 = parseQuery("/[/");
  assert.ok(!r3.ok && /regex/.test(r3.error));
  assert.deepEqual(parseQuery("   "), { ok: true, q: null });
});

test("the fields a query reads are listed", () => {
  assert.deepEqual(q('smtp -health "rate limited" status:200').fields, ["status"]);
});

const finds = (query: string, msg: string) => q(query).test(text(msg));

test("a pasted path is text: a regex needs its closing slash at the end of the term", () => {
  assert.ok(finds("/health", "GET /health 200"));
  assert.ok(!finds("/api/users", "POST /api/orders headers=1"));
  assert.ok(finds("/api/users", "GET /api/users 200"));
  assert.ok(finds("/api/gigs", "GET /api/gigs"), "gigs is not a set of flags");
  assert.ok(finds("-/health", "GET /ready"));
  assert.ok(finds("(/a.c/i OR /health)", "ABC"));
});

test("addresses and code are text: host:port, URLs, file:line and calls with parentheses", () => {
  assert.ok(finds("localhost:5432", "dial tcp localhost:5432: refused"));
  assert.ok(!finds("localhost:5432", "dial tcp localhost:6379: refused"));
  assert.ok(finds("http://x.com/a", "GET http://x.com/a"));
  assert.ok(!finds("http://x.com/a", '{"http":"//x.com/a"}'), "an address is never a field");
  assert.ok(finds("orders.ts:42", "at orders.ts:42"));
  assert.ok(finds("handler()", "in handler() x"));
  assert.ok(!finds("handler()", "in handler x"));
  assert.ok(finds("handler(ctx, req)", "handler(ctx, req) failed"));
  assert.ok(finds("(foo() OR bar)", "foo()"));
  assert.ok(finds("NOT(a OR b)", "c"), "operators may touch their group");
});

test("key:value reads the field, and is text only on lines without that field", () => {
  assert.ok(finds("status:200", "plain status:200 text"));
  assert.ok(!finds("status:200", '{"status":500,"msg":"was status:200"}'));
  assert.ok(!finds("status:=200", "plain status:200 text"), ":= is the field's value and nothing else");
  assert.ok(finds("status:=200", '{"status":200}'));
});

test("a dotted key finds that object's own value", () => {
  const line = '{"id":1,"user":{"tags":[{"id":7}],"id":42},"account":{"id":43}}';
  assert.ok(finds("user.id:42", line));
  assert.ok(!finds("user.id:43", line));
  assert.ok(!finds("user.id:7", line));
  assert.ok(finds("user.id:42", '{"user.id":42}'));
  assert.ok(finds("a.b.c:deep", '{"a":{"x":1,"b":{"c":"deep"}}}'));
  assert.ok(!finds("a.c:deep", '{"a":{"b":{"c":"deep"}}}'));
});

test("values are compared as text, so long ids and leading zeros count", () => {
  assert.ok(!finds("orderId:1234567890123456890", '{"orderId":1234567890123456891}'));
  assert.ok(finds("orderId:1234567890123456891", '{"orderId":1234567890123456891}'));
  assert.ok(!finds("orderId:7", '{"orderId":"007"}'));
});

test("msg: finds any part of the message", () => {
  assert.ok(finds("msg:timeout", '{"msg":"db timeout after 3s"}'));
  assert.ok(finds("msg:time*after", '{"msg":"db timeout after 3s"}'));
  assert.ok(!finds("msg:=timeout", '{"msg":"db timeout after 3s"}'));
});

test("lowercase and / or stay words, with a hint", () => {
  assert.ok(finds("error or warn", "error or warn"));
  assert.ok(!finds("error or warn", "error only"));
  const r = parseQuery("error or warn");
  assert.ok(r.ok && /OR in capitals/.test(r.hint ?? ""));
  for (const s of ["error OR warn", "or", "in order"]) {
    const x = parseQuery(s);
    assert.ok(x.ok && x.hint === undefined, s);
  }
});

test("durations compare across units, and a comparison that can't be read is an error", () => {
  const slog = (took: unknown) => `{"time":"2026-01-02T03:04:05.1Z","level":"INFO","msg":"q","took":${JSON.stringify(took)}}`;
  assert.ok(!finds("duration:>1000", slog(44879)), "45 µs in slog's nanoseconds is not slow");
  assert.ok(finds("duration:>1s", slog(1_500_000_000)));
  assert.ok(finds("duration:>1m", slog("1m30.5s")));
  assert.ok(finds("duration:<1ms", slog("350µs")));
  assert.ok(finds("duration:>2s", '{"logger":"http.log.access","duration":2.4}'));
  assert.ok(finds("duration:50ms..2s", '{"responseTime":1840}'));
  assert.ok(!finds("duration:50ms..2s", '{"responseTime":2400}'));
  assert.ok(!finds("duration:>0", slog("soon")));
  for (const bad of ["duration:>soon", "status:>abc"]) {
    const r = parseQuery(bad);
    assert.ok(!r.ok && /needs a number or a duration/.test(r.error), bad);
  }
});

test("a term with spaces matches across terminal colours", () => {
  assert.ok(finds('"ERROR payment failed"', "\x1b[31mERROR\x1b[0m payment failed"));
  assert.ok(finds("method=GET", "\x1b[2mmethod=\x1b[0mGET"));
});

test("a group after key: is refused with the way to write it, not read as a value", () => {
  for (const [query, at] of [["status:(500 OR 502)", 0], ["error @level:(warn)", 6], ["status:=(500)", 0]] as const) {
    const r = parseQuery(query);
    assert.ok(!r.ok, query);
    assert.match(r.error, /takes one value\. Write \(\w+:a OR \w+:b\)/);
    assert.equal(r.at, at);
  }
  assert.ok(finds('"status:(500"', "status:(500 OR 502)"));
  assert.ok(finds("(status:500 OR status:502)", '{"status":502}'));
});

test("match ranges keep the text exact, whatever groups a regex has, and every term keeps its own flags", () => {
  const marks = (query: string, line: string) => q(query).matchRanges(line).map(([a, b]) => line.slice(a, b));
  assert.deepEqual(marks("/(db) (time)out/", "db timeout here"), ["db timeout"]);
  assert.deepEqual(marks("/timeout/", "a TIMEOUT"), []);
  assert.deepEqual(marks("/timeout/ a", "a TIMEOUT"), ["a"]);
  assert.deepEqual(marks("time timeout out", "timeout"), ["timeout"], "overlaps are joined");
  assert.deepEqual(marks("/x*/ -health", "health"), [], "empty matches and excluded terms mark nothing");
  assert.deepEqual(marks("msg:slow localhost:5432", "slow query on localhost:5432"), ["slow", "localhost:5432"]);
  const line = "GET /a GET /b";
  let at = 0, out = "";
  for (const [a, b] of q("get").matchRanges(line)) {
    out += line.slice(at, a) + line.slice(a, b);
    at = b;
  }
  assert.equal(out + line.slice(at), line);
});

test("200k lines filter in well under a second", () => {
  const c = q("status:>=500 OR level:error");
  const lines = Array.from({ length: 200_000 }, (_, i) => (i % 97 ? GET200 : POST500));
  const t0 = performance.now();
  let n = 0;
  for (const l of lines) if (c.test(l)) n++;
  const ms = performance.now() - t0;
  assert.ok(n > 2000);
  assert.ok(ms < 1500, `took ${ms}ms`);
});

test("the conditions of a filter, as they were typed; alternatives are one", () => {
  assert.deepEqual(andTerms('a "b c" -d NOT (e OR f)  AND path:/x|y  -"g h"'), ["a", '"b c"', "-d", "NOT (e OR f)", "path:/x|y", '-"g h"']);
  assert.deepEqual(andTerms(" a OR b "), ["(a OR b)"]);
  assert.deepEqual(andTerms("(a OR b)"), ["(a OR b)"]);
  assert.deepEqual(andTerms("((a) b) handler(ctx)"), ["((a) b)", "handler(ctx)"]);
});

test("a filter ends at the first bar outside quotes and regular expressions", () => {
  const end = (s: string) => (barIn(s) < 0 ? s : s.slice(0, barIn(s)));
  assert.equal(end('"a | b" msg:"c | d" /e | f/i handler(a) | stats'), '"a | b" msg:"c | d" /e | f/i handler(a) ');
  assert.equal(end("level:>=error|stats"), "level:>=error");
  assert.equal(end("/health | stats"), "/health ");
  for (const s of ["a b", '"open | quote']) assert.equal(barIn(s), -1);
});
