import { test } from "node:test";
import assert from "node:assert/strict";
import { KIND_INFO, SUPPORT_ORDER, type Resource, type ResourceKind } from "../../lib/inventory/types.ts";
import { DEFAULT_FILTERS, SHARED, applyFilters, filtersFromParams, type MapFilters } from "./filter.ts";
import { acmeFixture } from "./fixture.ts";
import { DEFAULT_TABLE, kindKeyOf, kindOptions, mapSearch, sourceOf, tableFromParams, tableRows as rowsOf, tableSearch, tableToParams, toCsv, type TableFilters } from "./table-rules.ts";

const r = (key: string, kind: ResourceKind, extra: Partial<Resource> = {}): Resource => ({ key, kind, name: key, provider: "t", region: "us-east-1", tags: {}, health: "ok", props: [], ...extra });
const RES = [
  r("api", "ecs-service", { env: "production", health: "warning", healthReason: "1 of 2 tasks unhealthy" }),
  r("db", "rds", { env: "production", region: "eu-west-1" }),
  r("key", "kms-key", { hidden: true, slim: true }),
  r("sm", "aws-resource", { resourceType: "sagemaker:endpoint", service: "SageMaker", category: "compute", source: "resource-explorer", slim: true }),
  r("ext", "aws-resource", { resourceType: "s3:bucket", service: "S3", category: "storage", source: "reference", facts: { remote: true }, account: "210987654321" }),
  r("=cmd", "lambda", { health: "error", healthReason: 'said "no"' }),
];
const keys = (x: Resource[]) => x.map((y) => y.key);
const tableRows = (list: Resource[], f: TableFilters) => rowsOf(list, [], f);

test("All resources: hidden rows only on request; filters by kind (generic → type), service, category, region, env, health, source", () => {
  assert.deepEqual(keys(tableRows(RES, DEFAULT_TABLE)).sort(), ["=cmd", "api", "db", "ext", "sm"]);
  assert.ok(keys(tableRows(RES, { ...DEFAULT_TABLE, hidden: true })).includes("key"));
  assert.equal(kindKeyOf(RES[3]), "sagemaker:endpoint");
  assert.deepEqual(keys(tableRows(RES, { ...DEFAULT_TABLE, kind: "sagemaker:endpoint" })), ["sm"]);
  assert.deepEqual(keys(tableRows(RES, { ...DEFAULT_TABLE, service: "S3" })), ["ext"]);
  assert.deepEqual(keys(tableRows(RES, { ...DEFAULT_TABLE, category: "compute" })).sort(), ["=cmd", "api", "sm"]);
  assert.deepEqual(keys(tableRows(RES, { ...DEFAULT_TABLE, region: "eu-west-1" })), ["db"]);
  assert.deepEqual(keys(tableRows(RES, { ...DEFAULT_TABLE, env: "__shared" })).sort(), ["=cmd", "ext", "sm"]);
  assert.deepEqual(keys(tableRows(RES, { ...DEFAULT_TABLE, health: "problems" })), ["=cmd", "api"], "problems: error first (default sort is health)");
  assert.deepEqual(keys(tableRows(RES, { ...DEFAULT_TABLE, source: "reference" })), ["ext"]);
  assert.equal(sourceOf(RES[0]), "provider");
  assert.deepEqual(keys(tableRows(RES, { ...DEFAULT_TABLE, q: "sagemaker" })), ["sm"], "search covers the service");
});

test("sorting: any column, both directions, ties by name", () => {
  const byName = keys(tableRows(RES, { ...DEFAULT_TABLE, sort: "name", dir: 1 }));
  assert.deepEqual(byName, ["=cmd", "api", "db", "ext", "sm"]);
  assert.deepEqual(keys(tableRows(RES, { ...DEFAULT_TABLE, sort: "name", dir: -1 })), [...byName].reverse());
  assert.equal(keys(tableRows(RES, { ...DEFAULT_TABLE, sort: "region", dir: 1 }))[0], "db", "eu-west-1 before us-east-1");
});

test("CSV: quoted, quotes doubled, formula-looking cells defused, remote rows say so", () => {
  const csv = toCsv(tableRows(RES, { ...DEFAULT_TABLE, sort: "name" }));
  const lines = csv.split("\r\n");
  assert.equal(lines[0], '"name","key","kind","service","category","environment","region","health","reason","source","hidden","idle","account"');
  assert.ok(lines[1].startsWith(`"'=cmd","'=cmd","Lambda function"`), "a leading = can't run in a spreadsheet");
  assert.ok(lines[1].includes('"said ""no"""'));
  assert.ok(csv.includes("referenced — not in this account/region"));
});

test("URL: round trip, defaults left out; the map's filters carry over", () => {
  assert.equal(tableToParams(DEFAULT_TABLE).toString(), "");
  const f = { ...DEFAULT_TABLE, q: "orders", kind: "sqs", region: "eu-west-1", env: "production", health: "problems", source: "provider", hidden: true, idle: true, sort: "name" as const, dir: -1 as const };
  assert.deepEqual(tableFromParams(tableToParams(f)), f);
  const fromMap = tableFromParams(new URLSearchParams("view=table&q=x&kinds=lambda&problems=1&region=eu-west-1"));
  assert.equal(fromMap.kind, "lambda");
  assert.equal(fromMap.health, "problems");
  assert.equal(fromMap.region, "eu-west-1");
  assert.equal(tableFromParams(new URLSearchParams("sort=bogus")).sort, DEFAULT_TABLE.sort);
});

test("the kind filter always has a name for what it filters by", () => {
  const options: [string, string][] = [["sqs", "SQS queue"], ["sagemaker:endpoint", "SageMaker endpoint"]];
  assert.deepEqual(kindOptions(options, ""), options);
  assert.deepEqual(kindOptions(options, "sqs"), options);
  assert.deepEqual(kindOptions(options, "aws-resource")[0], ["aws-resource", KIND_INFO["aws-resource"].label], "the map's one kind for generic rows");
  assert.deepEqual(kindOptions(options, "lambda,sqs")[0], ["lambda,sqs", "2 kinds"]);
  assert.deepEqual(kindOptions(options, "none")[0], ["none", "0 kinds"]);
  assert.deepEqual(kindOptions(options, "gone:type")[0], ["gone:type", "gone:type"]);
});

test("a search covers hidden rows; idle only keeps what is idle", () => {
  assert.deepEqual(keys(tableRows(RES, { ...DEFAULT_TABLE, q: "kms" })), ["key"], "no 'nothing matches' for a row that is only hidden");
  const idle = [...RES, r("old-queue", "sqs", { idle: { why: "no messages in 30 days" } })];
  assert.deepEqual(keys(tableRows(idle, { ...DEFAULT_TABLE, idle: true })), ["old-queue"]);
});

const isKind = (k: string): k is ResourceKind => Object.hasOwn(KIND_INFO, k);

test("map and table: the same filter gives the same resources, whichever page it is set on", () => {
  const v = acmeFixture(0);
  const every: Partial<MapFilters>[] = [];
  const envs = ["all", SHARED, ...v.envs.map((e) => e.id)];
  const narrow: Partial<MapFilters>[] = [
    { layers: new Set(SUPPORT_ORDER) }, // no filter: the map with every layer on
    { problems: true }, { idle: true }, { problems: true, idle: true }, { q: "acme" }, { q: "production pg" }, { q: "orders", problems: true },
    { kinds: new Set(["iam-role", "lambda"]) }, { kinds: new Set(["sqs"]), problems: true }, { kinds: new Set() },
    { kinds: new Set(["cloudwatch-alarm"]) }, { kinds: new Set(["security-group"]) },
  ];
  for (const env of envs) for (const region of ["all", "eu-west-1"]) for (const n of narrow) every.push({ ...n, env, region });
  let compared = 0;
  const listed = (f: MapFilters) => {
    const map = applyFilters(v.resources, v.edges, f);
    return { drawn: (map.matches ? [...map.matches] : map.listed.map((y) => y.key)).sort(), hidden: map.hiddenMatches };
  };
  for (const x of every) {
    const search = tableSearch({ ...DEFAULT_FILTERS, ...x }).toString();
    const table = tableFromParams(new URLSearchParams(search));
    const { drawn, hidden } = listed({ ...DEFAULT_FILTERS, ...x }); // as set on the map, without a trip through the URL
    const linked = { ...filtersFromParams(mapSearch(table), isKind), ...(x.layers ? { layers: x.layers } : {}) }; // the table's own "Map" link
    assert.deepEqual(listed(linked).drawn, drawn, search);
    const rows = rowsOf(v.resources, v.edges, table);
    assert.deepEqual(keys(rows.filter((y) => !y.hidden)).sort(), drawn, search || "no filter");
    assert.equal(rows.length, drawn.length + hidden, search);
    compared += drawn.length;
  }
  assert.ok(compared > 300, `${compared} rows compared`);
});

test("map → table → map keeps every filter both pages have, and the open resource", () => {
  const f: MapFilters = { ...DEFAULT_FILTERS, q: "orders", env: "production", region: "eu-west-1", kinds: new Set(["sqs", "lambda"]), idle: true, problems: true };
  const there = tableSearch(f, "rds:acme-pg");
  assert.equal(there.toString(), "q=orders&kind=lambda%2Csqs&region=eu-west-1&env=production&health=problems&idle=1&r=rds%3Aacme-pg");
  const back = mapSearch(tableFromParams(there), there.get("r"));
  assert.equal(back.get("r"), "rds:acme-pg");
  const g = filtersFromParams(back, isKind);
  assert.deepEqual({ ...g, kinds: [...g.kinds!].sort() }, { ...f, kinds: ["lambda", "sqs"] });
  assert.equal(mapSearch(DEFAULT_TABLE, null).toString(), "");
  // "All regions" said in a link wins over a saved region, so it is carried on.
  assert.equal(tableToParams(DEFAULT_TABLE, new URLSearchParams("region=all")).toString(), "region=all");
  assert.equal(mapSearch(tableFromParams(new URLSearchParams("region=all")), null).toString(), "region=all");
  assert.equal(mapSearch({ ...DEFAULT_TABLE, kind: "sagemaker:endpoint" }, null).get("kinds"), "aws-resource", "the map draws generic types as one kind");
});
