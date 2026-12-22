import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultLogServices, pagesOwnChoice, shownServices, type LogService } from "./log-services.ts";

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

test("the link's services are shown when they exist, else the ones read last, else the default", () => {
  const with2 = [...list, { id: "pay", name: "Pay", containers: [{ name: "app" }, { name: "proxy", why: "another log driver" }] }];
  const last = () => ["api"];
  assert.deepEqual(shownServices(with2, ["pay/app", "old", "pay/proxy"], last), { ids: ["pay/app"], gone: ["old", "pay/proxy"], chosen: true });
  assert.deepEqual(shownServices(with2, ["old"], last), { ids: ["api"], gone: ["old"], chosen: false });
  assert.deepEqual(shownServices(with2, [], () => ["old"]), { ids: ["worker"], gone: [], chosen: false });
});

test("no list, or an empty one, never takes away the services a link names", () => {
  for (const none of [undefined, []]) {
    assert.deepEqual(shownServices(none, ["api"], () => ["worker"]), { ids: ["api"], gone: [], chosen: true });
    assert.deepEqual(shownServices(none, [], () => ["worker"]), { ids: [], gone: [], chosen: false });
  }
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
