import { test } from "node:test";
import assert from "node:assert/strict";
import { keepSecretsPlain } from "./compress.ts";

const cacheOf = (method: string, headers: Record<string, string> = {}) => keepSecretsPlain(method, Response.json({ value: "x" }, { headers })).headers.get("cache-control");

test("an answer to anything but a GET says no-transform, so Next never gzips a revealed secret", () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal(cacheOf(method), "no-transform", method);
    assert.equal(cacheOf(method, { "Cache-Control": "no-store" }), "no-store, no-transform", method);
  }
  assert.equal(cacheOf("POST", { "Cache-Control": "no-store, no-transform" }), "no-store, no-transform", "not twice");
});

test("a GET is left as it is, for Next to compress", () => {
  assert.equal(cacheOf("GET"), null);
  assert.equal(cacheOf("GET", { "Cache-Control": "private, no-cache" }), "private, no-cache");
});

test("status, body and cookies are kept", async () => {
  const r = Response.json({ token: "t" }, { status: 201 });
  r.headers.append("Set-Cookie", "a=1");
  r.headers.append("Set-Cookie", "b=2");
  const out = keepSecretsPlain("POST", r);
  assert.equal(out.status, 201);
  assert.deepEqual(out.headers.getSetCookie(), ["a=1", "b=2"]);
  assert.deepEqual(await out.json(), { token: "t" });
});
