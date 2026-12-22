import { envOf, handle, json, readJson, userOf } from "@/lib/server/http";
import { groupScope, servicesScope, startQuery } from "@/lib/server/logs";

// A query someone wrote, in Logs Insights' own language. Read-only; POST only because the text can be long. The log groups
// follow from the services (or ?group's key), never from the text. Limited per person and across the console; the id it
// returns is readable only by whoever started it (or an admin).
export const POST = handle(async (req) => {
  const user = userOf(req);
  const b = await readJson(req, 20_000);
  const services = Array.isArray(b.services) ? b.services.join(",") : typeof b.services === "string" ? b.services : null;
  const scope = await (typeof b.group === "string" && b.group ? groupScope(b.group) : servicesScope(envOf(b.env), services));
  return json(await startQuery(scope, String(b.query ?? ""), { from: Number(b.start), to: Number(b.end) }, Number(b.limit) || undefined, user));
});
