import { test } from "node:test";
import assert from "node:assert/strict";
import type { Edge, Resource, ResourceKind } from "../../lib/inventory/types.ts";
import { logLinks } from "./log-links.ts";

const r = (key: string, kind: ResourceKind, env?: string): Resource => ({ key, kind, env, name: key, provider: "t", region: "us-east-1", tags: {}, health: "ok", props: [] });
const e = (from: string, to: string, extra: Partial<Edge> = {}): Edge => ({ id: `${from}->${to}`, from, to, kind: "logs", evidence: [], confidence: "config", ...extra });

const GROUP = "arn:aws:logs:us-east-1:123456789012:log-group:/ecs/acme-production/api";
const RES = [r("api", "ecs-service", "production"), r("fn", "lambda", "staging"), r("db", "rds", "production"), r("bucket", "s3"), r(GROUP, "log-group", "production"), r("sidecar", "log-group", "production"), r("/aws/lambda/fn", "log-group")];
const byKey = new Map(RES.map((x) => [x.key, x]));
const EDGES = [
  e("api", "sidecar", { label: "container envoy", confidence: "mentioned" }), e("api", GROUP, { label: "container api" }), e("api", "bucket"), e("api", "gone"), e("api", "/aws/lambda/fn", { kind: "uses" }),
  e("fn", "/aws/lambda/fn", { label: "logs (naming convention)" }), e("db", GROUP),
];
const of = (key: string) => logLinks(byKey.get(key)!, EDGES, byKey);

test("a service, function or build links to the log groups it writes to, by inventory key and environment", () => {
  assert.deepEqual(of("api").map((l) => l.label), ["container api", "container envoy"], "log groups only, the surest first");
  const u = new URL(of("api")[0].href, "http://localhost");
  assert.deepEqual([u.pathname, u.searchParams.get("group"), u.searchParams.get("env")], ["/logs", GROUP, "production"]);
  assert.deepEqual(of("fn"), [{ href: "/logs?group=%2Faws%2Flambda%2Ffn&env=staging", label: "/aws/lambda/fn" }], "a shared group opens with its writer's environment");
  assert.deepEqual(of("/aws/lambda/fn"), [{ href: "/logs?group=%2Faws%2Flambda%2Ffn", label: "/aws/lambda/fn" }], "the group itself, without an environment when none claims it");
  assert.deepEqual(of("db"), [], "a database's logs open from its own page");
});
