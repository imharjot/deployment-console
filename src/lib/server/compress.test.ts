import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { compressed } from "./compress.ts";

const big = { rows: Array.from({ length: 200 }, (_, i) => ({ id: `service-${i}`, state: "UP" })) };
const res = (body: unknown, headers: Record<string, string> = {}, status = 200) => Response.json(body, { status, headers });

test("a JSON answer over 1 KB is gzipped for a client that takes it, everything else about it kept", async () => {
  const out = await compressed("GET", "gzip, deflate, br", res(big, { "Cache-Control": "private, no-cache", ETag: 'W/"7"', Vary: "Cookie, Authorization" }, 203));
  assert.equal(out.status, 203);
  assert.equal(out.headers.get("content-encoding"), "gzip");
  assert.equal(out.headers.get("etag"), 'W/"7"');
  assert.equal(out.headers.get("cache-control"), "private, no-cache");
  assert.equal(out.headers.get("vary"), "Cookie, Authorization, Accept-Encoding");
  const bytes = Buffer.from(await out.arrayBuffer());
  assert.ok(bytes.length < JSON.stringify(big).length / 4, `${bytes.length} bytes`);
  assert.deepEqual(JSON.parse(gunzipSync(bytes).toString()), big);
});

test("a client that doesn't take gzip, and a small answer, get plain JSON that still varies", async () => {
  for (const accept of [null, "", "br", "gzip;q=0", "identity, gzip; q=0.0", "xgzip"]) {
    const out = await compressed("GET", accept, res(big));
    assert.equal(out.headers.get("content-encoding"), null, String(accept));
    assert.equal(out.headers.get("vary"), "Accept-Encoding");
    assert.deepEqual(await out.json(), big);
  }
  const small = await compressed("GET", "gzip", res({ ok: true }, { Vary: "Accept-Encoding" }));
  assert.equal(small.headers.get("content-encoding"), null);
  assert.equal(small.headers.get("vary"), "Accept-Encoding");
  assert.deepEqual(await small.json(), { ok: true });
  for (const accept of ["*", "GZIP", "br;q=1.0, gzip;q=0.8"]) assert.equal((await compressed("GET", accept, res(big))).headers.get("content-encoding"), "gzip", accept);
});

test("streams, downloads, 304s and answers that may carry a secret pass through untouched", async () => {
  const text = JSON.stringify(big);
  const same = async (method: string, r: Response) => assert.equal(await compressed(method, "gzip", r), r);
  await same("GET", new Response(new ReadableStream(), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } }));
  await same("GET", new Response(text, { headers: { "Content-Type": "application/yaml" } }));
  await same("GET", res(big, { "Content-Disposition": 'attachment; filename="lines.json"' }));
  await same("GET", res(big, { "Cache-Control": "no-store, no-transform" }));
  await same("GET", res(big, { "Content-Encoding": "br" }));
  await same("GET", new Response(null, { status: 304, headers: { ETag: 'W/"7"' } }));
  await same("POST", res(big)); // revealed values, new tokens, recovery codes and invite links are only ever POST answers
});

test("cookies set on the answer survive", async () => {
  const r = res(big);
  r.headers.append("Set-Cookie", "a=1");
  r.headers.append("Set-Cookie", "b=2");
  assert.deepEqual((await compressed("GET", "gzip", r)).headers.getSetCookie(), ["a=1", "b=2"]);
});
