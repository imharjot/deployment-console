import { currentIssues } from "@/lib/server/console";
import { handle, json, userOf } from "@/lib/server/http";

// Everything that needs attention in any environment (Issue[], src/lib/issues.ts): resources that are down, degraded or
// unreadable, firing alarms, failing requests, hosts that never joined. From the newest look at each environment, the
// same one the overview shows; one nobody has looked at for three sync intervals is a single UNKNOWN entry.
export const GET = handle(async (req) => {
  userOf(req);
  return json(await currentIssues());
});
