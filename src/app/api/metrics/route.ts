import { envOf, handle, json, userOf } from "@/lib/server/http";
import { metricRange, resourceMetrics } from "@/lib/server/resource-metrics";

// Every CloudWatch series of one resource (?key=service:api). The window: ?range=6h, ?from= and ?to=, or ?minutes=, up to
// 30 days, an hour without any; each series carries the window it was read for.
export const GET = handle(async (req) => {
  userOf(req);
  const q = req.nextUrl.searchParams;
  return json(await resourceMetrics(envOf(q.get("env")), q.get("key") ?? "", metricRange(q, 60)));
});
