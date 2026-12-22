import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultLogServices, pagesOwnChoice, type LogService } from "./log-services.ts";

const list: LogService[] = [
  { id: "console", name: "Admin console", state: "DEGRADED", self: true },
  { id: "api", name: "API", state: "UP" },
  { id: "billing", name: "Billing", state: "DEGRADED" },
  { id: "worker", name: "Jobs", state: "DOWN" },
];

test("the services read last win, minus those that are gone", () => {
  assert.deepEqual(defaultLogServices(list, ["api", "old"]), ["api"]);
  assert.deepEqual(defaultLogServices(list, ["api", "worker"]), ["api", "worker"]);
});

test("otherwise the worst broken service, then the first one", () => {
  assert.deepEqual(defaultLogServices(list, []), ["worker"]);
  assert.deepEqual(defaultLogServices(list, ["old"]), ["worker"]);
  assert.deepEqual(defaultLogServices(list.map((s) => ({ ...s, state: "UP" })), []), ["api"]);
  assert.deepEqual(defaultLogServices(list.map((s) => ({ ...s, state: undefined })), []), ["api"], "before the sampler's first pass");
});

test("the console's own service is only a last resort", () => {
  assert.deepEqual(defaultLogServices(list.slice(0, 1), []), ["console"]);
  assert.deepEqual(defaultLogServices(list, ["console"]), ["console"], "unless it was chosen");
  assert.deepEqual(defaultLogServices([], ["api"]), []);
});

test("the page's own choice isn't remembered, until a person makes it theirs", () => {
  const remembered: string[] = [];
  let own = "";
  for (const [key, chosen] of [["billing", false], ["billing", true], ["worker", true], ["billing", true]] as const) {
    own = pagesOwnChoice(own, key, chosen);
    if (own !== key) remembered.push(key);
  }
  assert.deepEqual(remembered, ["worker", "billing"]);
});
