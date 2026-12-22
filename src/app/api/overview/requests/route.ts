import { envOf, handle, json, userOf } from "@/lib/server/http";
import { overviewRequests } from "@/lib/server/observe";

// GET ?env=: requests a minute, 5xx share and p99 of each service over the last hour, for the Overview's table. Asking
// often costs nothing: AWS is read once per environment and 5 minutes.
export const GET = handle(async (req) => {
  userOf(req);
  return json(await overviewRequests(envOf(req.nextUrl.searchParams.get("env"))));
});
