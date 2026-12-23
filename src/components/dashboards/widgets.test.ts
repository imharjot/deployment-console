// What a widget says in the states that mislead when they are wrong: a query that can't run, one that found nothing, one
// that wasn't read to the end, a metric with a single point. Rendered from the answers in SWR's cache.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderChild, srcUrl } from "../../lib/render-tsx.ts";

const o = renderChild(`
const { createElement: h } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { SWRConfig, unstable_serialize } = await import("swr");
const { FrameCtx } = await import(${srcUrl("components/dashboards/frame.tsx")});
const { WIDGET_VIEWS } = await import(${srcUrl("components/dashboards/widgets.tsx")});
const win = { from: Date.UTC(2026, 9, 5, 11), to: Date.UTC(2026, 9, 5, 12) };
const page = (over) => ({ page: { lines: [], sources: [], window: win, covered: win, complete: true, older: null, cursor: null, problems: [], quiet: [], matched: 0, ...over }, at: Date.now() });
const render = (type, config, state, over = {}) => {
  const cache = new Map(Object.entries(state).map(([k, v]) => [k, v]));
  const widget = { id: "w", type, config, w: 6, h: 2, ...over.widget };
  const html = renderToStaticMarkup(h(SWRConfig, { value: { provider: () => cache } }, h(FrameCtx.Provider, { value: { widget, region: over.region ?? "all", range: over.range, toolbar: over.toolbar } }, h(WIDGET_VIEWS[type].View))));
  return { line: html.includes("data-line"), text: html.replace(/<title>.*?<\\/title>/g, "").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\\s+/g, " ").trim(), html };
};
const logs = { env: "staging", services: ["api"], query: "level:error", minutes: 60 };
const logKey = (id = "range=1h") => unstable_serialize(["dash-logs", "staging", "api", "level:error", id]);
const dash = (url) => unstable_serialize(["dash", url]);
const metric = { env: "production", key: "cache:valkey", metric: "evictions", minutes: 360 };
const metricUrl = "/api/metrics?env=production&key=cache%3Avalkey&range=6h";
const w = { start: win.from, end: win.to, period: 300 };
const one = { value: [{ id: "evictions", label: "Evictions", unit: "/5 min", window: w, points: [[win.from + 300000, 26]] }], at: Date.now() };
const today = Date.now();
const feed = (env, items) => ({ env, items: items.map((i) => ({ kind: "deploy", tone: "ok", service: "API", at: today, title: "Deployed", ...i, env })), history: [], omitted: 0, freshness: {} });
const deploys = (config, envs, feeds) => render("activity", { hours: 6, ...config }, {
  "/api/envs": { data: envs.map((id) => ({ id, label: id.toUpperCase() })) },
  [unstable_serialize(["dash-activity", (config.env ? [config.env] : envs).join(","), "range=6h"])]: { data: { items: feeds.flatMap((f) => f.items), at: today, notes: [], short: [] } },
});
const out = {
  foundToday: render("log-query", logs, { [logKey()]: { data: page({ lines: [[today, 0, "charge failed"]] }) } }),
  deploys: deploys({}, ["staging", "production"], [feed("staging", [{ id: "a" }]), feed("production", [{ id: "b", at: today - 60000, tone: "bad", title: "Rolled back", service: "Billing" }])]),
  oneEnv: deploys({ env: "staging" }, ["staging", "production"], [feed("staging", [{ id: "a" }])]),
  failed: render("log-query", logs, { [logKey()]: { error: new Error("the filter can't be read: status: takes one value") } }),
  none: render("log-query", logs, { [logKey()]: { data: page({}) } }),
  partly: render("log-query", logs, { [logKey()]: { data: page({ complete: false, problems: [{ service: "api", message: "access denied" }] }) } }),
  found: render("log-query", logs, { [logKey()]: { data: page({ lines: [[win.to - 5, 0, '{"level":50,"msg":"charge failed","orderId":7}']], matched: 1234 }) } }),
  everyService: render("log-query", { ...logs, services: undefined }, { [unstable_serialize(["dash-logs", "staging", "all", "level:error", "range=1h"])]: { data: page({}) } }),
  board: render("log-query", logs, { [logKey("range=7d")]: { data: page({}) } }, { range: { kind: "last", minutes: 10080 } }),
  editing: render("log-query", logs, { [logKey()]: { data: page({}) } }, { toolbar: h("i") }),
  onePoint: render("metric-chart", metric, { [dash(metricUrl)]: { data: one } }),
  month: render("metric-chart", { ...metric, minutes: 43200 }, { [dash("/api/metrics?env=production&key=cache%3Avalkey&range=30d")]: { data: one } }),
  away: render("metric-chart", metric, { "/api/envs": { data: [{ id: "production", region: "eu-west-1" }] }, [dash(metricUrl)]: { data: one } }, { region: "us-east-1" }),
  unmeasured: render("requests", { env: "staging", minutes: 360 }, { [dash("/api/performance?env=staging&range=6h")]: { data: { value: { source: "none", note: "No load balancer here.", total: { errPct: null } }, at: Date.now() } } }),
};
console.log(JSON.stringify(out));`) as Record<string, { line: boolean; text: string; html: string }>;

test("a log query that can't run is an error with its reason, never 'no matches'", () => {
  assert.equal(o.failed.line, false);
  assert.match(o.failed.text, /status: takes one value/);
  assert.doesNotMatch(o.failed.text, /No matches/i);
});

test("nothing found takes one line, but only when the whole window was read", () => {
  assert.equal(o.none.line, true);
  assert.match(o.none.text, /No matches in the last hour/);
  assert.equal(o.partly.line, false);
  assert.match(o.partly.text, /Not everything could be read: api: access denied/);
  assert.equal(o.editing.line, false, "in edit mode the card keeps its size and its toolbar");
});

test("a log widget shows readable lines, CloudWatch's count, and links to the window it read", () => {
  assert.match(o.found.text, /1,234 matches/);
  assert.match(o.found.text, /charge failed/);
  assert.doesNotMatch(o.found.text, /"level":50/);
  assert.match(o.found.html, /href="\/logs\?env=staging&amp;service=api&amp;q=level%3Aerror&amp;from=2026-10-05T11%3A00%3A00\.000Z&amp;to=2026-10-05T12%3A00%3A00\.000Z"/);
});

test("a log line that isn't from today shows its day, as on the Logs page", () => {
  assert.match(o.found.text, /0[45] Oct \d\d:\d\d:\d\d|05 Oct/);
  assert.match(o.foundToday.text, /matches? .*?\d\d:\d\d:\d\d charge failed/);
  assert.doesNotMatch(o.foundToday.text, /\d\d [A-Z][a-z]{2} \d\d:\d\d:\d\d/);
});

test("deployments of several environments: each opens its own environment's activity, the card the one that failed", () => {
  assert.match(o.deploys.html, /href="\/activity\?env=production&amp;kind=deploy&amp;service=Billing&amp;range=6h"/);
  assert.match(o.deploys.html, /href="\/activity\?env=staging&amp;kind=deploy&amp;service=API&amp;range=6h"/);
  assert.match(o.deploys.html, /href="\/activity\?env=production&amp;kind=deploy&amp;range=6h"[^>]*title="Open activity of PRODUCTION"|title="Open activity of PRODUCTION"[^>]*href="\/activity\?env=production&amp;kind=deploy&amp;range=6h"/);
  assert.match(o.oneEnv.html, /title="Open activity"/);
});

test("a query over every service says so in its link, because the Logs page would pick one", () => {
  assert.match(o.everyService.html, /href="\/logs\?env=staging&amp;service=all&amp;q=/);
});

test("the board's time range wins over the widget's own", () => assert.match(o.board.text, /No matches in the last 7 days/));

test("a metric with one point draws it and says when it was; 30 days can be saved", () => {
  assert.doesNotMatch(o.onePoint.text, /no data ?points/i);
  assert.match(o.onePoint.text, /26 \/5 min as of/);
  assert.match(o.month.text, /30d/);
});

test("out of the region, or not measured: one line that says so", () => {
  assert.deepEqual([o.away.line, o.unmeasured.line], [true, true]);
  assert.match(o.away.text, /hidden by the region filter/);
  assert.match(o.unmeasured.text, /No load balancer here/);
});
