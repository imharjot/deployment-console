import { handle, json, userOf } from "@/lib/server/http";
import { rawResults } from "@/lib/server/log-insights";

// Only a query this console started, to the person who started it or an admin.
export const GET = handle<RouteContext<"/api/logs/insights/[id]">>(async (req, ctx) => {
  return json(await rawResults((await ctx.params).id, userOf(req)));
});
