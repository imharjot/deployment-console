import assert from "node:assert/strict";
import { test } from "node:test";
import { FACET_FIELDS, facetTerm, facetValue, groupPath, pathPattern } from "./logfields.ts";
import { parseQuery } from "./logquery.ts";
import { forBrowser } from "./logregex.ts";
import { LogStore } from "./logstore.ts";
import type { LogLine } from "./types.ts";

const pathOf = (url: string) => facetValue(JSON.stringify({ req: { url } }), "path");

test("a path facet groups the requests of one route", () => {
  const cases: [string, string][] = [
    ["/api/v2/orders", "/api/v2/orders"],
    ["/api/v2/orders/123/items?x=1", "/api/v2/orders/:n/items"],
    ["/files/3f2504e0-4f89-11d3-9a0c-0305e82c3301.pdf", "/files/:uuid.pdf"],
    ["/users/abcdef0123456789abcdef01", "/users/:id"],
    ["/users/123456789012345678901234", "/users/:id"],
    ["/lots/ABC-123", "/lots/:lot"],
  ];
  for (const [url, want] of cases) assert.equal(pathOf(url), want);
  assert.equal(pathOf("?page=1"), undefined);
});

test("the status facet keeps HTTP codes only", () => {
  for (const o of [{ status: "active" }, { code: "P2002" }, { status: 7 }]) assert.equal(facetValue(JSON.stringify(o), "status"), undefined);
  assert.equal(facetValue('{"res":{"statusCode":404}}', "status"), "404");
  assert.equal(facetValue("GET /health status=200 took=3", "status"), "200");
});

test("a typed path matches with or without its query string, and a typed id only itself", () => {
  const hits = (want: string, raw: string) => new RegExp(forBrowser(pathPattern(want, true)), "i").test(raw);
  assert.ok(hits("/orders", "/orders?page=2") && hits("/orders", "/orders") && !hits("/orders", "/orders/1"));
  assert.ok(hits("/orders/:n", "/orders/12?x=1") && !hits("/orders/:n", "/orders/ab"));
  assert.ok(hits("/orders/12", "/orders/12") && !hits("/orders/12", "/orders/13"));
  assert.ok(hits("/orders?page=2", "/orders?page=2") && !hits("/orders?page=2", "/orders?page=3"));
  assert.ok(hits("*/items", "/orders/1/items?x=1"));
});

// Pieces that are easily taken for one another: ids by length, letter case, literal placeholders, stars and quotes.
const PARTS = ["orders", "Orders", "v2", "7", "42", "12345678901234567890123", "123456789012345678901234", "abcdef0123456789abcdef01",
  "3f2504e0-4f89-11d3-9a0c-0305e82c3301", "x3f2504e0-4f89-11d3-9a0c-0305e82c3301.pdf", "ABC-123", "abc-123", "abcdefab-12345678901234567890",
  "abcdefab-123456789012345678901234567", ":n", ":id", ":uuid", ":lot", "*", 'a"b', "a.b", "(x)", "é", ""];
const SUFFIX = ["", "/", "?page=2", "?a=/orders/7", "?"];

test("a click on a facet selects exactly the lines it counted, for every row", () => {
  let seed = 7;
  const pick = <T,>(a: readonly T[]): T => a[((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >> 12) % a.length];
  const lines: LogLine[] = Array.from({ length: 4000 }, (_, i) => {
    const url = `${pick(["/", "/api/", "", "https://acme.dev/"])}${pick(PARTS)}/${pick(PARTS)}${pick(SUFFIX)}`;
    const o = pick([
      { req: { url, method: pick(["GET", "get", "POST"]) }, res: { statusCode: pick([200, 404, 7]) } },
      { path: url, status: pick(["200", "active"]) },
      { note: `status:200 path:${url}` },
    ]);
    return [i, 0, JSON.stringify(o)];
  });
  const store = new LogStore();
  store.append(lines, ["a"]);
  let rows = 0;
  for (const f of FACET_FIELDS) {
    for (const r of store.facets((m) => facetValue(m, f), lines.length, 10_000)) {
      const p = parseQuery(facetTerm(f, r.value));
      assert.ok(p.ok && p.q, facetTerm(f, r.value));
      const got = lines.filter(([, , msg]) => p.q!.test({ msg, level: 0, stream: "a" })).length;
      assert.equal(got, r.count, facetTerm(f, r.value));
      rows++;
    }
  }
  assert.ok(rows > 300, `${rows} rows checked`);
});

test("grouping a path twice changes nothing", () => {
  for (const a of PARTS) for (const b of PARTS) assert.equal(groupPath(groupPath(`/${a}/${b}`)), groupPath(`/${a}/${b}`));
});
