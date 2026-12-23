// The summary of a line, on the shapes common loggers write. What a line says is shown or counted, never dropped.
import assert from "node:assert/strict";
import { test } from "node:test";
import { prettyLine } from "./logpretty.ts";

test("pino: message, request, status, time, then the other fields", () => {
  const line = {
    level: 30, time: 1, pid: 1, hostname: "h", reqId: "r1",
    req: { method: "GET", url: "/api/v2/cart" }, res: { statusCode: 200 }, responseTime: 12.5, msg: "request completed",
  };
  assert.equal(prettyLine(JSON.stringify(line)), "request completed  GET /api/v2/cart  → 200  12.5ms  reqId=r1");
  const failed = '{"level":50,"msg":"cart add failed","err":{"type":"PrismaError","message":"boom"}}';
  assert.equal(prettyLine(failed), "cart add failed  PrismaError: boom");
});

test("slog: an error that is a text is shown right after the message, and nanoseconds get their unit", () => {
  const line = '{"time":"2026-01-02T03:04:05.1Z","level":"ERROR","msg":"query failed","queue":"orders","took":1397832,"err":"dial tcp: refused"}';
  assert.equal(prettyLine(line), "query failed  dial tcp: refused  queue=orders  took=1.4ms");
});

test("zap: the error field and the caller", () => {
  const line = '{"level":"error","ts":1700000000.1,"caller":"jobs/run.go:42","msg":"job failed","error":"timeout","attempt":3}';
  assert.equal(prettyLine(line), "job failed  timeout  caller=jobs/run.go:42  attempt=3");
});

test("Caddy: seconds are shown as seconds", () => {
  const line = {
    level: "info", ts: 1700000000.1, logger: "http.log.access.log0", msg: "handled request",
    request: { method: "GET", host: "api.acme.dev", uri: "/a" }, duration: 2.4, size: 10, status: 200,
  };
  assert.equal(prettyLine(JSON.stringify(line)), "handled request  GET /a  → 200  duration=2.4s  size=10");
});

test("a field that can't be summarised is shown as it is", () => {
  const line = '{"msg":"x","req":{"id":"r1"},"request":"r-99","responseTime":"12ms","status":"active","err":{},"error":null}';
  assert.equal(prettyLine(line), 'x  req={"id":"r1"}  request=r-99  responseTime=12ms  status=active  err={}  error=null');
  assert.equal(prettyLine('{"level":"high","msg":{"a":1}}'), 'level=high  msg={"a":1}');
  assert.equal(prettyLine('{"level":30}'), '{"level":30}', "nothing to say but the envelope: the line itself");
});

test("the logger's name is shown, except the one every access log line has", () => {
  assert.equal(prettyLine('{"level":30,"logger":"payments","msg":"x"}'), "x  logger=payments");
  assert.equal(prettyLine('{"level":"info","logger":"http.log.access","msg":"x"}'), "x");
});

test("fields that don't fit are counted", () => {
  const o = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, i]));
  assert.equal(prettyLine(JSON.stringify({ msg: "x", ...o })), "x  k0=0  k1=1  k2=2  k3=3  k4=4  k5=5  +3 fields");
});

test("plain text passes through without terminal colours", () => {
  assert.equal(prettyLine("time=x level=INFO msg=ok"), "time=x level=INFO msg=ok");
  assert.equal(prettyLine("{not json"), "{not json");
  assert.equal(prettyLine("\x1b[31mERROR\x1b[0m boom"), "ERROR boom");
  assert.equal(prettyLine('{"msg":"\\u001b[32mready\\u001b[0m"}'), "ready");
});

test("a number longer than a double holds is shown with the line's digits, also inside an object", () => {
  assert.equal(prettyLine('{"msg":"order paid","orderId":7215489345123456789,"o":{"id":-7215489345123456789}}'), 'order paid  orderId=7215489345123456789  o={"id":-7215489345123456789}');
});
