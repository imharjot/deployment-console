import assert from "node:assert/strict";
import { test } from "node:test";
import { searchPalette, type PaletteEntry } from "./palette.ts";

const items: PaletteEntry[] = [
  { label: "Automation", hint: "page · g t" },
  { label: "Approvals", hint: "automation" },
  { label: "AWS permissions", hint: "settings" },
  { label: "Switch to Production", hint: "environment" },
  { label: "Billing", hint: "Staging · billing:42" },
  { label: "Logs · Billing", hint: "Staging live tail" },
  { label: "Stop Billing", hint: "Staging · asks first", after: 1 },
  { label: "Start Billing", hint: "Staging · already started", after: 2 },
  { label: "Billing", hint: "Production · billing:42" },
  { label: "Logs · Billing", hint: "Production live tail" },
  { label: "acme-production-billing-task", hint: "IAM role · cloud map" },
  { label: "Restart Billing", hint: "Production · asks first", after: 1 },
  { label: "Switch revision of Billing", hint: "Production", also: "roll back rollback deploy", after: 1 },
];
const find = (q: string, limit = 40) => searchPalette(items, q, limit).map((i) => `${i.label} | ${i.hint}`);

test("words match in any order", () => {
  assert.deepEqual(find("production billing"), find("billing production"));
  assert.equal(find("production billing")[0], "Billing | Production · billing:42");
  assert.deepEqual(find("restart billing"), ["Restart Billing | Production · asks first"]);
  assert.deepEqual(find("billing nowhere"), []);
});

test("settings sections and automation tabs are found by their own name", () => {
  assert.equal(find("approvals")[0], "Approvals | automation");
  assert.equal(find("permissions")[0], "AWS permissions | settings");
});

test("the start of the name ranks first, and actions rank below every place to go", () => {
  const r = find("billing");
  assert.deepEqual(r.slice(0, 2), ["Billing | Staging · billing:42", "Billing | Production · billing:42"]);
  assert.ok(r.indexOf("Logs · Billing | Production live tail") < r.indexOf("Stop Billing | Staging · asks first"));
  assert.equal(r.at(-1), "Start Billing | Staging · already started", "what can't run now is last");
  assert.equal(find("st billing").findIndex((x) => x.startsWith("Stop")) > 0, true, "Enter lands on a place, not on Stop");
  assert.equal(find("rollback")[0], "Switch revision of Billing | Production");
});

test("the list is cut after ranking", () => {
  const many = [...Array.from({ length: 60 }, (_, n) => ({ label: `queue-${n}-api`, hint: "SQS" })), { label: "API", hint: "Production" }];
  assert.equal(searchPalette(many, "api", 40)[0].label, "API");
  assert.equal(searchPalette(many, "api", 40).length, 40);
});

test("an environment's name finds its services, however many resources are named after it", () => {
  const rows: PaletteEntry[] = [
    { label: "Switch to Production", hint: "environment", env: "Production" },
    { label: "Billing", hint: "Production · billing:42", env: "Production" },
    { label: "Logs · Billing", hint: "Production live tail", env: "Production" },
    { label: "Production mailer", hint: "Staging · mailer:3", env: "Staging" },
    { label: "Stop Billing", hint: "Production · asks first", env: "Production", after: 1 },
    ...Array.from({ length: 60 }, (_, n) => ({ label: `acme-production-${n}`, hint: "Security group · cloud map" })),
    ...Array.from({ length: 60 }, (_, n) => ({ label: `production-${n}`, hint: "S3 bucket · cloud map" })),
  ];
  const top = (q: string) => searchPalette(rows, q, 40).map((i) => i.label);
  assert.deepEqual(top("production").slice(0, 4), ["Switch to Production", "Billing", "Logs · Billing", "Production mailer"]);
  assert.equal(top("production billing")[0], "Billing");
  // The start of a name still beats the start of an environment's.
  assert.equal(searchPalette([{ label: "Billing", hint: "", env: "Production" }, { label: "Promotions", hint: "", env: "Staging" }], "pro", 40)[0].label, "Promotions");
  // …and the environment doesn't stand in for the start of the name.
  assert.equal(searchPalette([{ label: "Billing", hint: "Production · acme/api", env: "Production" }, { label: "api-gateway", hint: "production · cloud map" }], "api production", 40)[0].label, "api-gateway");
});

test("nothing typed keeps the order, actions last", () => {
  assert.deepEqual(find("", 3), ["Automation | page · g t", "Approvals | automation", "AWS permissions | settings"]);
});
