import { stateHistory } from "@/lib/server/console";
import { HttpError } from "@/lib/server/errors";
import { envOf, handle, json, userOf } from "@/lib/server/http";

const HOURS = [24, 168, 336];

// GET ?env=&key=service:api&hours=24|168|336: one resource's state over that time, as far as the console watched it, and
// every change. State changes are kept for 14 days.
export const GET = handle(async (req) => {
  userOf(req);
  const q = req.nextUrl.searchParams;
  const key = q.get("key") ?? "";
  const hours = Number(q.get("hours") ?? 24);
  if (!/^[a-z]+:[^\s]{1,300}$/.test(key)) throw new HttpError(400, "key must be a resource's key, such as service:api");
  if (!HOURS.includes(hours)) throw new HttpError(400, `hours must be one of ${HOURS.join(", ")}`);
  return json(await stateHistory(envOf(q.get("env")), key, hours));
});
