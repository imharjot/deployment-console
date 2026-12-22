// The Overview when the list of environments can't be read: a page that was there stays, and who didn't answer is named.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderChild, srcUrl } from "../../lib/render-tsx.ts";

const o = renderChild(`
const { createElement: h } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { SWRConfig } = await import("swr");
const { SearchParamsContext } = await import("next/dist/shared/lib/hooks-client-context.shared-runtime.js");
const { ApiError } = await import(${srcUrl("lib/client/api.ts")});
const { Overview } = await import(${srcUrl("components/overview/overview.tsx")});
const list = [{ id: "staging", label: "Staging", protected: false, region: "us-east-1", cluster: "acme-staging" }];
const page = (envs) => renderToStaticMarkup(h(SWRConfig, { value: { provider: () => new Map([["/api/envs", envs]]) } }, h(SearchParamsContext.Provider, { value: new URLSearchParams() }, h(Overview))))
  .replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\\s+/g, " ");
const proxy = new ApiError(502, "HTTP 502");
console.log(JSON.stringify({
  kept: page({ data: list, error: proxy }),
  proxy: page({ error: proxy }),
  network: page({ error: new TypeError("Failed to fetch") }),
  aws: page({ error: new ApiError(502, "ExpiredTokenException: the security token is expired", { answered: true }) }),
}));`) as Record<"kept" | "proxy" | "network" | "aws", string>;

test("one failed refresh of the environments leaves the page, and what is open on it, alone", () => {
  assert.match(o.kept, /Dashboards.*Services.*Map/);
  assert.doesNotMatch(o.kept, /Can't reach AWS|didn't answer/);
});

test("without a list, a console that didn't answer is not blamed on AWS", () => {
  for (const x of [o.proxy, o.network]) {
    assert.match(x, /The console didn't answer/);
    assert.doesNotMatch(x, /AWS_REGION|Can't reach AWS/);
  }
  assert.match(o.aws, /Can't reach AWS ExpiredTokenException/);
  assert.match(o.aws, /AWS_REGION/);
});
