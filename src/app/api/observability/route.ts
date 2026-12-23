import { envOf, handle, json, userOf } from "@/lib/server/http";
import { observability } from "@/lib/server/observe";
import { metricRange } from "@/lib/server/resource-metrics";

// The window: ?range=6h, ?from= and ?to=, or ?minutes=, up to 30 days, an hour without any. The answer carries the `window`
// it was read for (whole buckets) and its `freshness`.
export const GET = handle(async (req) => {
  userOf(req);
  const q = req.nextUrl.searchParams;
  return json(await observability(envOf(q.get("env")), metricRange(q, 60)));
});
