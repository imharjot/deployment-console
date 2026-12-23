import { test } from "node:test";
import assert from "node:assert/strict";
import { coverageText, keptText, namesOf, quietText, widerHelps, windowText } from "./coverage.ts";

const at = (s: string) => Date.parse(`2026-12-${s}Z`);
const NOW = at("22T10:00:00");
const text = (c: Parameters<typeof coverageText>[0]) => coverageText(c, NOW, "utc").join(" · ");

test("a window names its day once, and seconds only when it is short", () => {
  assert.equal(windowText({ from: at("21T14:00:00"), to: at("21T15:00:00") }, NOW, "utc"), "21 Dec 14:00 to 15:00 UTC");
  assert.equal(windowText({ from: at("22T08:00:00"), to: at("22T09:30:00") }, NOW, "utc"), "08:00 to 09:30 UTC");
  assert.equal(windowText({ from: at("20T22:00:00"), to: at("21T02:00:00") }, NOW, "utc"), "20 Dec 22:00 to 21 Dec 02:00 UTC");
  assert.equal(windowText({ from: at("21T14:00:05"), to: at("21T14:00:40") }, NOW, "utc"), "21 Dec 14:00:05 to 14:00:40 UTC");
});

test("a window that ends today and began on another day says so", () => {
  assert.equal(windowText({ from: at("21T10:00:00"), to: NOW }, NOW, "utc"), "21 Dec 10:00 to today 10:00 UTC");
  assert.equal(windowText({ from: at("21T23:59:30"), to: at("22T00:00:20") }, NOW, "utc"), "21 Dec 23:59:30 to today 00:00:20 UTC");
  assert.equal(windowText({ from: NOW - 30 * 86_400_000, to: NOW }, NOW, "utc"), "22 Nov 10:00 to today 10:00 UTC");
  assert.equal(windowText({ from: at("14T10:00:00"), to: at("21T10:00:00") }, NOW, "utc"), "14 Dec 10:00 to 21 Dec 10:00 UTC");
});

test("the status line says what is covered and never claims more", () => {
  const window = { from: at("21T14:00:00"), to: at("21T15:00:00") };
  const range = { live: false, services: 1, loaded: 12_431, matched: 48_220, window, older: "more", failed: 0 } as const;
  assert.equal(text(range), "12,431 of 48,220 lines · 21 Dec 14:00 to 15:00 UTC · older lines load as you scroll up");
  assert.equal(text({ ...range, loaded: 48_220, older: "none" }), "48,220 lines · 21 Dec 14:00 to 15:00 UTC · all read");
  assert.match(text({ ...range, older: "none", failed: 1 }), /incomplete: 1 source not read$/);
  assert.match(text({ ...range, older: "full" }), /shorter range/);
  assert.match(text({ ...range, loaded: 0, matched: 0, older: "none", deleted: true }), /^0 lines · .* · all that is still kept$/, "deleted lines are not read ones");
  assert.equal(text({ live: true, services: 3, loaded: 2_000, covered: { from: at("22T09:02:00"), to: NOW }, older: "more", failed: 0 }), "Live · 3 services · all lines since 09:02 UTC · 2,000 lines loaded");
});

test("quiet services are named with their last line", () => {
  assert.equal(quietText([{ service: "worker", lastAt: at("22T07:00:00") }, { service: "api", container: "pdf" }], namesOf([]), {}, NOW, "utc"), "worker: no lines, last one 07:00 UTC · api / pdf: no lines");
  assert.equal(quietText([{ service: "worker", lastAt: at("22T07:00:00") }], namesOf([]), { since: at("22T08:00:00") }, NOW, "utc"), "worker: no lines since 08:00 UTC, last one 07:00 UTC");
  assert.equal(quietText([{ service: "worker", container: "worker", lastAt: NOW }], namesOf([]), { filtered: true }, NOW, "utc"), "worker: no matching lines");
});

test("a container named like its service is told apart from the service's other containers", () => {
  const names = namesOf([{ id: "console", name: "Console", containers: [{ name: "console" }, { name: "mcp" }] }, { id: "api", name: "API", containers: [{ name: "api" }] }]);
  const quiet = [{ service: "console", container: "console" }, { service: "console", container: "mcp" }, { service: "api", container: "api" }, { service: "gone", container: "gone" }];
  assert.equal(quietText(quiet, names, {}, NOW, "utc"), "Console / console: no lines · Console / mcp: no lines · API: no lines · gone: no lines");
  assert.match(keptText([{ service: "console", container: "console", days: 7, from: at("15T10:00:00") }], names, NOW, "utc")[0], /^Console \/ console keeps 7 days/);
});

test("a range that begins before what the log groups keep says so, and isn't widened further into nothing", () => {
  const from = at("15T10:00:00"), name = namesOf(["billing", "api", "worker"].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1) })));
  const kept = [{ service: "billing", container: "billing", days: 7, from }, { service: "api", days: 7, from }, { service: "worker", days: 1, from: at("21T10:00:00") }];
  assert.deepEqual(keptText(kept, name, NOW, "utc"), ["Billing, Api keep 7 days of logs: nothing before 15 Dec 10:00 UTC", "Worker keeps 1 day of logs: nothing before 21 Dec 10:00 UTC"]);
  const two = kept.slice(0, 2), quiet = two.map(({ service, container }) => ({ service, container }));
  const hour = (d: number) => ({ kind: "between", from: at(`${d}T08:00:00`), to: at(`${d}T12:00:00`) }) as const;
  assert.equal(widerHelps(hour(14), two, quiet), false);
  assert.equal(widerHelps(hour(15), two, quiet), true, "it reaches what is kept");
  assert.equal(widerHelps({ kind: "last", minutes: 43_200 }, two, quiet), false, "it only begins earlier");
  assert.equal(widerHelps(hour(14), two, [...quiet, { service: "caddy" }]), true, "one that keeps more may have lines there");
  assert.equal(widerHelps(hour(14), undefined, quiet), true);
});
