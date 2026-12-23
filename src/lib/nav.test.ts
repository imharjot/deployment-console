import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { ownEnvFilter } from "./env-choice.ts";
import { MENU, PAGES, entryOf, menuFor, pageOf, pathShown } from "./nav.ts";

const names = (path: string) => [entryOf(path)?.label, pageOf(path)?.label];

test("every page people had a shortcut to keeps its address, its key and its title", () => {
  const before = {
    o: ["/?view=overview", "Overview"], h: ["/dashboards", "Dashboards"], g: ["/map", "Cloud map"], e: ["/resources", "Resources"],
    m: ["/metrics", "Metrics"], l: ["/logs", "Logs"], c: ["/ci", "CI"], a: ["/activity", "Activity"], r: ["/releases", "Releases"],
    n: ["/notes", "Notes"], b: ["/costs", "Costs"], u: ["/audit", "Audit"], i: ["/assistant", "Assistant"], t: ["/automation", "Automation"],
    s: ["/settings", "Settings"], d: ["/docs", "Docs"],
  };
  assert.deepEqual(Object.fromEntries(PAGES.filter((p) => p.key).map((p) => [p.key, [p.href, p.label]])), before);
  assert.equal(new Set(PAGES.map((p) => p.href)).size, PAGES.length);
});

test("the menu is short, and a page keeps its entry marked wherever it is reached from", () => {
  assert.deepEqual(MENU.map((e) => e.label), ["Overview", "Logs", "Metrics", "Changes", "Resources", "Costs", "Settings", "Automation"]);
  assert.deepEqual(names("/"), ["Overview", "Overview"]);
  assert.deepEqual(names("/dashboards/abc"), ["Overview", "Dashboards"]);
  assert.deepEqual(names("/incident"), ["Overview", "Incident view"]);
  assert.deepEqual(names("/releases"), ["Changes", "Releases"]);
  assert.deepEqual(names("/map"), ["Resources", "Cloud map"]);
  assert.deepEqual(names("/settings/users"), ["Settings", "Settings"]);
  assert.deepEqual(names("/docs/metrics"), [undefined, "Docs"]);
  assert.deepEqual(names("/mapping"), [undefined, undefined], "only whole path segments count");
  const tabs = (label: string) => MENU.find((e) => e.label === label)?.pages.map((p) => p.tab ?? p.label);
  assert.deepEqual(tabs("Changes"), ["Timeline", "Releases", "CI", "Audit"]);
  assert.deepEqual(tabs("Resources"), ["Table", "Map", "Notes"]);
});

test("automation is in the menu of whoever may decide an approval, and of nobody else until they open it", () => {
  const has = (perms: Parameters<typeof menuFor>[0], path = "/") => menuFor(perms, path).some((e) => e.label === "Automation");
  assert.ok(has(["view", "act"]));
  assert.ok(!has(["view"]));
  assert.ok(!has(undefined), "not known yet");
  assert.ok(has(["view"], "/assistant"));
  assert.equal(menuFor(["view"], "/").length, MENU.length - 1);
});

test("the header's environment switch is there only on pages that show the environment it chooses", () => {
  assert.deepEqual(PAGES.filter((p) => p.env).map((p) => p.href), ["/?view=overview", "/logs", "/metrics", "/activity", "/ci"]);
  for (const p of PAGES) if (ownEnvFilter(p.href)) assert.ok(!p.env, `${p.href} has an environment filter of its own`);
});

test("with another home page, / has the title and the switches of what it shows", () => {
  const at = (path: string, home?: Parameters<typeof pathShown>[1]) => { const p = pageOf(pathShown(path, home)); return [p?.label, !!p?.env, !!p?.regions]; };
  assert.deepEqual(at("/"), ["Overview", true, false]);
  assert.deepEqual(at("/", "overview"), ["Overview", true, false]);
  assert.deepEqual(at("/", "incident"), ["Incident view", false, true]);
  assert.deepEqual(at("/", "dashboard"), ["Dashboards", false, true]);
  assert.deepEqual(at("/logs", "incident"), ["Logs", true, false], "only the home page depends on the choice");
  assert.equal(entryOf(pathShown("/", "incident"))?.label, "Overview");
});

test("every page of the app has a place in the table", () => {
  const app = fileURLToPath(new URL("../app/", import.meta.url));
  const routes = readdirSync(app, { recursive: true, encoding: "utf8" })
    .filter((f) => /(^|\/)page\.tsx$/.test(f)).map((f) => `/${f.replace(/\/?page\.tsx$/, "")}`);
  const outside = /^\/(login|setup|invite|account)(\/|$)/; // signed out, or only a redirect
  assert.deepEqual(routes.filter((r) => !outside.test(r) && !pageOf(r)), []);
});
