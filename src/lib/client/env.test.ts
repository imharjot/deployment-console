// What the shared requests of the pages keep on screen: never another environment's overview, and the last list of
// environments when one refresh fails; and how soon they recover. The hooks run in react-dom on the few parts of a document they touch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderChild, srcUrl } from "../render-tsx.ts";
import { retryAfter } from "./retry.ts";

const o = renderChild(`
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createElement: h, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: useSWR, SWRConfig } = await import("swr");
const { useOverview } = await import(${srcUrl("lib/client/env.tsx")});
const waiting = new Map();
globalThis.fetch = (url) => new Promise((done) => waiting.set(url, (body) => done(new Response(JSON.stringify(body)))));
const answer = (env) => act(async () => { waiting.get("/api/overview?env=" + env)({ env, services: [], infra: [] }); await new Promise((r) => setTimeout(r, 20)); });
const doc = { nodeType: 9, addEventListener() {}, removeEventListener() {}, createElement: () => ({}) };
const box = { nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, addEventListener() {}, removeEventListener() {}, textContent: "" };
doc.documentElement = doc.body = doc.activeElement = box; doc.defaultView = null;
globalThis.window = { event: undefined, document: doc, HTMLIFrameElement: class {} };
const root = createRoot(box);
let seen;
const Page = ({ env }) => { seen = useOverview(env).data?.env ?? null; return null; };
const cache = new Map();
const show = (env) => act(async () => { root.render(h(SWRConfig, { value: { provider: () => cache, dedupingInterval: 0 } }, h(Page, { env }))); await new Promise((r) => setTimeout(r, 20)); });
const out = [];
await show("staging"); await answer("staging"); out.push(seen);
await show("production"); out.push(seen);
await answer("production"); out.push(seen);
await show("staging"); out.push(seen);
// The server is away for six answers of a view that asks every 40 ms, then back. Waits are cut to a hundredth.
const { retrySoon } = await import(${srcUrl("lib/client/retry.ts")});
const later = globalThis.setTimeout;
globalThis.setTimeout = (f, ms, ...a) => later(f, ms >= 1000 ? ms / 100 : ms, ...a);
let asked = 0, now;
const Poll = () => { const { data, error } = useSWR("poll", async () => { if (++asked < 7) throw new Error("HTTP 502"); return asked; }, { refreshInterval: 40, dedupingInterval: 0 }); now = { back: data, error: !!error }; return null; };
await act(async () => { root.render(h(SWRConfig, { value: { provider: () => new Map(), onErrorRetry: retrySoon } }, h(Poll))); });
for (let i = 0; i < 100; i++) await act(() => new Promise((r) => later(r, 15)));
console.log(JSON.stringify({ envs: out, asked, ...now }));
process.exit(0);`) as { envs: (string | null)[]; asked: number; back?: number; error: boolean };

test("an environment that is still loading shows no overview, not the one of the environment before it", () => {
  assert.deepEqual(o.envs, ["staging", null, "production", "staging"], "one seen before is there at once");
});

test("a view recovers within seconds of the server, however long that was away, and polls again", () => {
  assert.ok(o.back! >= 7 && !o.error && o.asked > 9, JSON.stringify(o));
  assert.deepEqual([1, 2, 3, 40].map((n) => retryAfter(n, 0)), [5_000, 10_000, 15_000, 15_000]);
  assert.equal(retryAfter(40, 1), 12_000, "not every tab at once");
});
